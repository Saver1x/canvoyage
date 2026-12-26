import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as Y from "yjs";
import { frameSyncUpdate } from "../../shared/protocol.ts";
import { addIndexEntry, makeProject, type ProjectFixture } from "./helpers/fixtures.ts";
import { ManualClock, startTestServer, type TestServer } from "./helpers/server.ts";
import { eventually, sleep as settle } from "./helpers/wait.ts";
import { WsClient } from "./helpers/ws-client.ts";

function rowCount(ts: TestServer, projectId: string, docId: string): number {
	return ts.srv.app.db.value<number>("SELECT COUNT(*) FROM doc_updates WHERE project_id = ? AND doc_id = ?", projectId, docId) ?? 0;
}

function storedText(ts: TestServer, projectId: string, docId: string): string {
	const doc = new Y.Doc();
	for (const row of ts.srv.app.db.all<{ data: Uint8Array }>("SELECT data FROM doc_updates WHERE project_id = ? AND doc_id = ? ORDER BY seq", projectId, docId)) {
		Y.applyUpdate(doc, row.data);
	}
	return doc.getText("contents").toString();
}

describe("persistence across restarts", () => {
	let ts: TestServer;
	before(async () => {
		ts = await startTestServer();
	});
	after(async () => ts.cleanup());

	it("documents survive a restart of the server on the same data directory", async () => {
		const f = await makeProject(ts);
		const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
		const note = await client.openDoc("note-restart");
		const index = await client.openDoc("index");
		for (let i = 0; i < 12; i++) note.text.insert(note.text.length, `paragraph ${i}\n`);
		index.ydoc.getMap("meta").set("name", "Restarted project");
		await settle(200);
		await client.close();

		const token = f.owner.token;
		await ts.restart();
		assert.equal(ts.srv.app.docs.loadedCount, 0, "nothing is loaded in a fresh process");
		const again = await WsClient.open(ts.srv.wsUrl, token, f.projectId);
		try {
			const [n2, i2] = [await again.openDoc("note-restart"), await again.openDoc("index")];
			assert.equal(n2.text.toString(), Array.from({ length: 12 }, (_, i) => `paragraph ${i}\n`).join(""));
			assert.equal(i2.ydoc.getMap("meta").get("name"), "Restarted project");
		} finally {
			await again.close();
		}
		assert.ok((await ts.api.get(`/api/projects/${f.projectId}`, token)).status === 200, "accounts, projects and tokens survive too");
	});

	it("survives several restarts in a row without growing or losing anything", async () => {
		const f = await makeProject(ts);
		let expected = "";
		for (let round = 0; round < 4; round++) {
			const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			const doc = await client.openDoc("note-rounds");
			assert.equal(doc.text.toString(), expected);
			expected += `round ${round};`;
			doc.text.insert(doc.text.length, `round ${round};`);
			await settle(150);
			await client.close();
			await ts.restart();
			assert.equal(rowCount(ts, f.projectId, "note-rounds"), 1, "compacted to one row at shutdown");
		}
	});
});

describe("compaction and eviction", () => {
	it("compacts to one full-state row after 200 appended updates", async () => {
		const ts = await startTestServer();
		try {
			const f = await makeProject(ts);
			const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			const doc = await client.openDoc("note-200");
			for (let i = 0; i < 199; i++) doc.text.insert(doc.text.length, "a");
			await eventually(() => rowCount(ts, f.projectId, "note-200") === 199, 4000, "199 stored rows");
			assert.equal(rowCount(ts, f.projectId, "note-200"), 199, "no compaction yet");
			doc.text.insert(doc.text.length, "b");
			await eventually(() => rowCount(ts, f.projectId, "note-200") === 1, 4000, "compaction at the 200th update");
			for (let i = 0; i < 5; i++) doc.text.insert(doc.text.length, "c");
			await eventually(() => rowCount(ts, f.projectId, "note-200") === 6, 4000, "five more rows");
			assert.equal(storedText(ts, f.projectId, "note-200"), "a".repeat(199) + "b" + "c".repeat(5));
			await client.close();
		} finally {
			await ts.cleanup();
		}
	});

	it("compacts when the document is evicted after 60 seconds without subscribers", async () => {
		const clock = new ManualClock();
		const ts = await startTestServer({ clock });
		try {
			const f = await makeProject(ts);
			const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			const doc = await client.openDoc("note-evict");
			for (let i = 0; i < 7; i++) doc.text.insert(doc.text.length, `${i}`);
			await eventually(() => rowCount(ts, f.projectId, "note-evict") === 7, 4000, "seven stored rows");
			ts.srv.app.docs.evictIdle(clock.now() + 3_600_000);
			assert.ok(ts.srv.app.docs.peek(f.projectId, "note-evict"), "a subscribed document is never evicted");
			await client.close();
			await settle(100);
			const docs = ts.srv.app.docs;
			assert.ok(docs.peek(f.projectId, "note-evict"), "still in memory right after the last client left");
			clock.advance(59_000);
			assert.equal(docs.evictIdle(), 0);
			clock.advance(2_000);
			assert.ok(docs.evictIdle() >= 1);
			assert.equal(docs.peek(f.projectId, "note-evict"), undefined);
			assert.equal(rowCount(ts, f.projectId, "note-evict"), 1);
			assert.equal(storedText(ts, f.projectId, "note-evict"), "0123456");
			// It loads again on the next subscription.
			const back = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			const again = await back.openDoc("note-evict");
			assert.equal(again.text.toString(), "0123456");
			await back.close();
		} finally {
			await ts.cleanup();
		}
	});

	it("the idle timer evicts on its own", async () => {
		const ts = await startTestServer({ tuning: { docEvictAfterMs: 120 } });
		try {
			const f = await makeProject(ts);
			const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			const doc = await client.openDoc("note-timer");
			doc.text.insert(0, "hi");
			await settle(100);
			await client.close();
			await ts.srv.app.docs.settled();
			await settle(400);
			assert.equal(ts.srv.app.docs.peek(f.projectId, "note-timer"), undefined);
			assert.equal(storedText(ts, f.projectId, "note-timer"), "hi");
		} finally {
			await ts.cleanup();
		}
	});

	it("a client that reconnects before the timeout keeps the loaded document", async () => {
		const ts = await startTestServer({ tuning: { docEvictAfterMs: 400 } });
		try {
			const f = await makeProject(ts);
			const a = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			const da = await a.openDoc("note-keep");
			da.text.insert(0, "kept");
			await settle(100);
			await a.close();
			await settle(150);
			const b = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			await b.openDoc("note-keep");
			await settle(600);
			assert.ok(ts.srv.app.docs.peek(f.projectId, "note-keep"), "re-subscribing cancelled the eviction");
			await b.close();
		} finally {
			await ts.cleanup();
		}
	});
});

describe("damaged stored data", () => {
	let ts: TestServer;
	let f: ProjectFixture;
	before(async () => {
		ts = await startTestServer();
		f = await makeProject(ts);
	});
	after(async () => ts.cleanup());

	const insertRow = (docId: string, data: Uint8Array): void => {
		ts.srv.app.db.run("INSERT INTO doc_updates (project_id, doc_id, data, created_at) VALUES (?, ?, ?, ?)", f.projectId, docId, data, Date.now());
	};

	it("skips corrupt rows, keeps the valid ones and carries on", async () => {
		const good = new Y.Doc();
		good.getText("contents").insert(0, "the good part");
		insertRow("note-corrupt", Y.encodeStateAsUpdate(good));
		insertRow("note-corrupt", new Uint8Array([1, 2, 3, 4, 5, 250, 250, 250]));
		insertRow("note-corrupt", new Uint8Array([]));
		const more = new Y.Doc();
		Y.applyUpdate(more, Y.encodeStateAsUpdate(good));
		more.getText("contents").insert(13, " and a later edit");
		insertRow("note-corrupt", Y.encodeStateAsUpdate(more, Y.encodeStateVector(good)));

		const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
		try {
			const doc = await client.openDoc("note-corrupt");
			assert.equal(doc.text.toString(), "the good part and a later edit");
			assert.ok(ts.logs.some((l) => l.includes("skipped corrupt stored document updates")), "the damage is logged");
			doc.text.insert(0, ">> ");
			await settle(150);
		} finally {
			await client.close();
		}
		await settle(150);
		// Eviction rewrites the document from its healthy state.
		const live = ts.srv.app.docs.peek(f.projectId, "note-corrupt")!;
		ts.srv.app.docs.evict(live);
		assert.equal(rowCount(ts, f.projectId, "note-corrupt"), 1);
		assert.equal(storedText(ts, f.projectId, "note-corrupt"), ">> the good part and a later edit");
	});

	it("a document with nothing but garbage loads as an empty one", async () => {
		insertRow("note-garbage-only", new Uint8Array([9, 9, 9, 9]));
		insertRow("note-garbage-only", new Uint8Array(500).fill(255));
		const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
		try {
			const doc = await client.openDoc("note-garbage-only");
			assert.equal(doc.text.length, 0);
			doc.text.insert(0, "fresh start");
			await settle(150);
			assert.equal(client.closed, null);
		} finally {
			await client.close();
		}
	});

	it("never compacts away updates that could not be placed (they stay in the log)", async () => {
		const base = new Y.Doc();
		base.getText("contents").insert(0, "base");
		const baseUpdate = Y.encodeStateAsUpdate(base);
		const next = new Y.Doc();
		Y.applyUpdate(next, baseUpdate);
		next.getText("contents").insert(4, "-next");
		const dependent = Y.encodeStateAsUpdate(next, Y.encodeStateVector(base));
		// The first update is missing: only the dependent one is stored.
		insertRow("note-pending", dependent);
		const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
		await client.openDoc("note-pending");
		await client.close();
		const live = ts.srv.app.docs.peek(f.projectId, "note-pending")!;
		assert.equal(ts.srv.app.docs.compact(live), false, "refuses to compact");
		ts.srv.app.docs.evict(live);
		assert.equal(rowCount(ts, f.projectId, "note-pending"), 1, "the dependent update is still stored");
		assert.ok(ts.logs.some((l) => l.includes("unresolved updates")));
	});

	it("when a write fails the client is told and the state is saved again by the next compaction", async () => {
		const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
		try {
			const doc = await client.openDoc("note-dbfail");
			doc.text.insert(0, "first ");
			await eventually(() => rowCount(ts, f.projectId, "note-dbfail") === 1, 4000, "the first row");
			const db = ts.srv.app.db;
			db.exec("ALTER TABLE doc_updates RENAME TO doc_updates_away");
			try {
				doc.text.insert(doc.text.length, "while the table is gone");
				const error = await client.waitForControl("doc-error");
				assert.equal(error.code, "server_error");
			} finally {
				db.exec("ALTER TABLE doc_updates_away RENAME TO doc_updates");
			}
			const live = ts.srv.app.docs.peek(f.projectId, "note-dbfail")!;
			assert.equal(ts.srv.app.docs.compact(live), true);
			assert.equal(storedText(ts, f.projectId, "note-dbfail"), "first while the table is gone", "nothing was lost");
		} finally {
			await client.close();
		}
	});
});

describe("document bookkeeping", () => {
	it("an empty document leaves no rows behind and the project's stored size is reported", async () => {
		const ts = await startTestServer();
		try {
			const f = await makeProject(ts);
			const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			await client.openDoc("note-empty");
			await client.close();
			ts.srv.app.docs.evict(ts.srv.app.docs.peek(f.projectId, "note-empty")!);
			assert.equal(rowCount(ts, f.projectId, "note-empty"), 0);
			const before = (await f.owner.get("/api/projects")).json.projects.find((p: any) => p.id === f.projectId).bytes;
			const writer = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			const doc = await writer.openDoc("note-size");
			doc.text.insert(0, "x".repeat(5000));
			await settle(150);
			await writer.close();
			const after = (await f.owner.get("/api/projects")).json.projects.find((p: any) => p.id === f.projectId).bytes;
			assert.ok(after >= before + 5000, `bytes grew from ${before} to ${after}`);
		} finally {
			await ts.cleanup();
		}
	});

	it("index documents get their file entries stored like any other document", async () => {
		const ts = await startTestServer();
		try {
			const f = await makeProject(ts);
			const id = addIndexEntry(ts, f.projectId, { path: "x/y.md", kind: "md" });
			const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			const index = await client.openDoc("index");
			const files = index.ydoc.getMap<Y.Map<unknown>>("files");
			assert.equal(files.get(id)?.get("path"), "x/y.md");
			await client.close();
		} finally {
			await ts.cleanup();
		}
	});

	it("update frames for a viewer's doc are still stored in order for editors", async () => {
		const ts = await startTestServer();
		try {
			const f = await makeProject(ts);
			const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			await client.openDoc("note-order");
			const local = new Y.Doc();
			const expected: string[] = [];
			local.on("update", (u: Uint8Array) => client.sendRaw(frameSyncUpdate("note-order", u)));
			for (let i = 0; i < 30; i++) {
				local.getText("contents").insert(local.getText("contents").length, `${i},`);
				expected.push(`${i},`);
			}
			await eventually(() => rowCount(ts, f.projectId, "note-order") === 30, 4000, "thirty stored rows");
			const seqs = ts.srv.app.db.all<{ seq: number }>("SELECT seq FROM doc_updates WHERE project_id = ? AND doc_id = ? ORDER BY seq", f.projectId, "note-order");
			assert.deepEqual(
				seqs.map((r) => r.seq),
				[...seqs.map((r) => r.seq)].sort((a, b) => a - b),
			);
			assert.equal(storedText(ts, f.projectId, "note-order"), expected.join(""));
			await client.close();
		} finally {
			await ts.cleanup();
		}
	});
});
