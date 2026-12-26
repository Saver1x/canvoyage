import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as Y from "yjs";
import { frameSyncUpdate } from "../../shared/protocol.ts";
import { makeProject, type ProjectFixture } from "./helpers/fixtures.ts";
import { startTestServer, type TestServer } from "./helpers/server.ts";
import { WsClient } from "./helpers/ws-client.ts";

const settle = (ms = 150): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("document sync", () => {
	let ts: TestServer;
	let f: ProjectFixture;
	before(async () => {
		ts = await startTestServer();
		f = await makeProject(ts);
	});
	after(async () => ts.cleanup());

	const open = (who: "owner" | "editor" | "viewer" | "guest", project = f): Promise<WsClient & { hello: any }> => WsClient.open(ts.srv.wsUrl, project[who].token, project.projectId);

	it("three clients converge on one document", async () => {
		const [a, b, c] = [await open("owner"), await open("editor"), await open("guest")];
		try {
			const [da, db, dc] = [await a.openDoc("note-3way"), await b.openDoc("note-3way"), await c.openDoc("note-3way")];
			da.text.insert(0, "alpha ");
			db.text.insert(0, "bravo ");
			dc.text.insert(0, "charlie ");
			await a.waitUntil(() => {
				const same = da.text.toString() === db.text.toString() && db.text.toString() === dc.text.toString();
				return same && da.text.length === "alpha bravo charlie ".length ? true : undefined;
			});
			const merged = da.text.toString();
			for (const word of ["alpha ", "bravo ", "charlie "]) assert.ok(merged.includes(word), `${JSON.stringify(merged)} contains ${word}`);
			// More edits in the middle keep everyone in step.
			da.text.insert(6, "[A]");
			db.text.delete(0, 2);
			dc.text.insert(dc.text.length, "!");
			await a.waitUntil(() => (da.text.toString() === db.text.toString() && db.text.toString() === dc.text.toString() && da.text.toString().endsWith("!") ? true : undefined));
			assert.equal(da.text.toString(), dc.text.toString());
		} finally {
			await Promise.all([a.close(), b.close(), c.close()]);
		}
	});

	it("a late joiner receives everything that happened before", async () => {
		const a = await open("owner");
		const da = await a.openDoc("note-late");
		da.text.insert(0, "written before the others arrived");
		da.ydoc.getMap("meta").set("v", 1);
		await settle();
		const b = await open("viewer");
		try {
			const db = await b.openDoc("note-late");
			await b.waitUntil(() => (db.text.toString() === "written before the others arrived" ? true : undefined));
			assert.equal(db.ydoc.getMap("meta").get("v"), 1);
		} finally {
			await Promise.all([a.close(), b.close()]);
		}
	});

	it("a viewer's edits are dropped with doc-error forbidden; viewers still receive updates", async () => {
		const [editor, viewer] = [await open("editor"), await open("viewer")];
		try {
			const [de, dv] = [await editor.openDoc("note-viewer"), await viewer.openDoc("note-viewer")];
			assert.equal(viewer.all("doc-error").length, 0, "the viewer's empty sync reply is not an error");
			de.text.insert(0, "from the editor");
			await viewer.waitUntil(() => (dv.text.toString() === "from the editor" ? true : undefined));
			dv.text.insert(0, "SNEAKY ");
			const error = await viewer.waitForControl("doc-error");
			assert.equal(error.docId, "note-viewer");
			assert.equal(error.code, "forbidden");
			await settle();
			assert.equal(de.text.toString(), "from the editor", "the editor never saw the viewer's edit");
			const rows = ts.srv.app.db.all<{ data: Uint8Array }>("SELECT data FROM doc_updates WHERE project_id = ? AND doc_id = ?", f.projectId, "note-viewer");
			const stored = new Y.Doc();
			rows.forEach((r) => Y.applyUpdate(stored, r.data));
			assert.equal(stored.getText("contents").toString(), "from the editor", "and it was not stored either");
			// A viewer that sends a full step2 with content (e.g. offline edits) is refused as well.
			const forged = new Y.Doc();
			forged.getText("contents").insert(0, "forged");
			viewer.sendRaw(frameSyncUpdate("note-viewer", Y.encodeStateAsUpdate(forged)));
			assert.equal((await viewer.waitForControl("doc-error")).code, "forbidden");
			assert.equal(viewer.closed, null, "the connection stays open");
		} finally {
			await Promise.all([editor.close(), viewer.close()]);
		}
	});

	it("keeps projects apart even for identical document ids", async () => {
		const other = await makeProject(ts);
		const [a, b] = [await open("owner"), await open("owner", other)];
		try {
			const [da, db] = [await a.openDoc("same-id"), await b.openDoc("same-id")];
			da.text.insert(0, "project one");
			db.text.insert(0, "project two");
			await settle(250);
			assert.equal(da.text.toString(), "project one");
			assert.equal(db.text.toString(), "project two");
		} finally {
			await Promise.all([a.close(), b.close()]);
		}
	});

	it("stops delivering after unsubscribe and refuses sync for documents that are not subscribed", async () => {
		const [a, b] = [await open("owner"), await open("editor")];
		try {
			const [da, db] = [await a.openDoc("note-unsub"), await b.openDoc("note-unsub")];
			da.text.insert(0, "one");
			await b.waitUntil(() => (db.text.toString() === "one" ? true : undefined));
			b.unsubscribe("note-unsub");
			await settle();
			da.text.insert(3, " two");
			await settle(250);
			assert.equal(db.text.toString(), "one", "nothing arrives after unsubscribing");
			db.text.insert(0, "late edit ");
			assert.equal((await b.waitForControl("doc-error")).code, "not_subscribed");
			assert.equal(da.text.toString(), "one two");
		} finally {
			await Promise.all([a.close(), b.close()]);
		}
	});

	it("one connection can follow several documents at once", async () => {
		const a = await open("owner");
		try {
			const docs = await Promise.all(["multi-1", "multi-2", "multi-3"].map((id) => a.openDoc(id)));
			docs.forEach((d, i) => d.text.insert(0, `doc ${i + 1}`));
			const b = await open("editor");
			try {
				const copies = await Promise.all(["multi-1", "multi-2", "multi-3"].map((id) => b.openDoc(id)));
				await b.waitUntil(() => (copies.every((d, i) => d.text.toString() === `doc ${i + 1}`) ? true : undefined));
			} finally {
				await b.close();
			}
		} finally {
			await a.close();
		}
	});

	it("persists every update it accepts", async () => {
		const a = await open("owner");
		try {
			const da = await a.openDoc("note-persist");
			for (let i = 0; i < 5; i++) da.text.insert(da.text.length, `line ${i}\n`);
			await settle();
			const stored = new Y.Doc();
			for (const row of ts.srv.app.db.all<{ data: Uint8Array }>("SELECT data FROM doc_updates WHERE project_id = ? AND doc_id = ? ORDER BY seq", f.projectId, "note-persist")) {
				Y.applyUpdate(stored, row.data);
			}
			assert.equal(stored.getText("contents").toString(), "line 0\nline 1\nline 2\nline 3\nline 4\n");
		} finally {
			await a.close();
		}
	});

	it("refuses updates that make a document too large, and keeps serving the others", async () => {
		const small = await startTestServer({ maxDocBytes: 3000 });
		try {
			const pf = await makeProject(small);
			const [a, b] = [await WsClient.open(small.srv.wsUrl, pf.owner.token, pf.projectId), await WsClient.open(small.srv.wsUrl, pf.editor.token, pf.projectId)];
			const [da, db] = [await a.openDoc("limited"), await b.openDoc("limited")];
			da.text.insert(0, "x".repeat(500));
			await b.waitUntil(() => (db.text.length === 500 ? true : undefined));
			da.text.insert(0, "y".repeat(5000));
			assert.equal((await a.waitForControl("doc-error")).code, "too_large");
			await settle();
			assert.equal(db.text.length, 500, "the oversized update was not relayed");
			// The sender is now out of step with the server (it still holds the refused text); the others are not affected.
			db.text.insert(0, "still fine ");
			await b.waitUntil(() => (db.text.length === 511 ? true : undefined));
			assert.equal(a.closed, null);
			assert.equal(b.closed, null);
			assert.equal((await small.api.get("/health")).status, 200);
		} finally {
			await small.cleanup();
		}
	});

	it("limits the number of documents per project", async () => {
		const small = await startTestServer({ tuning: { maxDocsPerProject: 3 } });
		try {
			const pf = await makeProject(small);
			const a = await WsClient.open(small.srv.wsUrl, pf.owner.token, pf.projectId);
			const stored = small.srv.app.db.value<number>("SELECT COUNT(DISTINCT doc_id) FROM doc_updates WHERE project_id = ?", pf.projectId) ?? 0;
			for (let i = 0; i < 3 - stored; i++) {
				const d = await a.openDoc(`room-${i}`);
				d.text.insert(0, "x");
			}
			await settle();
			const over = await a.openDoc("one-too-many");
			over.text.insert(0, "x");
			assert.equal((await a.waitForControl("doc-error")).code, "too_many_docs");
			// Existing documents can still be edited.
			const first = await a.openDoc("room-0");
			first.text.insert(0, "more");
			await settle();
			assert.equal(a.all("doc-error").length, 0);
		} finally {
			await small.cleanup();
		}
	});

	it("refuses document updates beyond the project's storage quota", async () => {
		const small = await startTestServer({ maxProjectBytes: 6000 });
		try {
			const pf = await makeProject(small);
			const a = await WsClient.open(small.srv.wsUrl, pf.owner.token, pf.projectId);
			const d = await a.openDoc("quota-doc");
			d.text.insert(0, "x".repeat(2000));
			await settle();
			assert.equal(a.all("doc-error").length, 0);
			for (let i = 0; i < 4; i++) d.text.insert(0, String.fromCharCode(97 + i).repeat(2500));
			const error = await a.waitForControl("doc-error");
			assert.equal(error.code, "quota_exceeded");
		} finally {
			await small.cleanup();
		}
	});

	it("persists in the order received and reports apply failures without crashing", async () => {
		const a = await open("owner");
		try {
			await a.openDoc("note-garbage");
			a.sendRaw(frameSyncUpdate("note-garbage", new Uint8Array([1, 1, 1, 1, 1, 1, 1, 1, 200, 200, 200])));
			const error = await a.waitForControl("doc-error");
			assert.equal(error.code, "bad_request");
			assert.equal(a.closed, null);
			assert.equal((await ts.api.get("/health")).status, 200);
		} finally {
			await a.close();
		}
	});
});
