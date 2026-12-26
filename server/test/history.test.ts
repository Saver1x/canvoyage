import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { applyCanvasData, exportCanvas, type CanvasJson } from "../../shared/canvas-data.ts";
import { saveVersion, DAY_MS, listVersions, pruneHistory } from "../src/services/history.ts";
import { addIndexEntry, makeProject, setNoteText, type ProjectFixture } from "./helpers/fixtures.ts";
import { ManualClock, startTestServer, type TestServer } from "./helpers/server.ts";
import { eventually, sleep } from "./helpers/wait.ts";
import { WsClient } from "./helpers/ws-client.ts";

const MINUTE = 60_000;

describe("history snapshots", () => {
	let ts: TestServer;
	let f: ProjectFixture;
	const clock = new ManualClock();
	before(async () => {
		ts = await startTestServer({ clock });
		f = await makeProject(ts);
	});
	after(async () => ts.cleanup());

	const versions = async (docId: string): Promise<any[]> => (await f.owner.get(`/api/projects/${f.projectId}/history/${docId}`)).json.versions;

	it("snapshots a changed document every 10 minutes while it is being edited", async () => {
		const docId = addIndexEntry(ts, f.projectId, { path: "n/timed.md", kind: "md" });
		const client = await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId);
		try {
			const doc = await client.openDoc(docId);
			doc.text.insert(0, "version one");
			await eventually(() => ts.srv.app.docs.peek(f.projectId, docId)?.dirty, 2000, "the server saw the edit");
			clock.advance(5 * MINUTE);
			assert.equal(await ts.srv.app.docs.sweepSnapshots(clock.now()), 0, "too early");
			assert.deepEqual(await versions(docId), []);
			clock.advance(6 * MINUTE);
			assert.equal(await ts.srv.app.docs.sweepSnapshots(clock.now()), 1);
			let list = await versions(docId);
			assert.equal(list.length, 1);
			assert.equal(list[0].size, "version one".length);
			assert.equal(list[0].by.id, f.editor.user.id, "the last editor is recorded");
			assert.equal(list[0].createdAt, clock.now());
			assert.equal(list[0].label, undefined);
			// Nothing changed: no new snapshot, even much later.
			clock.advance(30 * MINUTE);
			assert.equal(await ts.srv.app.docs.sweepSnapshots(clock.now()), 0);
			doc.text.insert(doc.text.length, " and two");
			await eventually(() => ts.srv.app.docs.peek(f.projectId, docId)?.dirty, 2000, "the server saw the second edit");
			clock.advance(11 * MINUTE);
			assert.equal(await ts.srv.app.docs.sweepSnapshots(clock.now()), 1);
			list = await versions(docId);
			assert.equal(list.length, 2);
			assert.ok(list[0].createdAt > list[1].createdAt, "newest first");
			const newest = (await f.viewer.get(`/api/projects/${f.projectId}/history/${docId}/${list[0].id}`)).json;
			assert.deepEqual(newest, { id: list[0].id, createdAt: list[0].createdAt, kind: "md", text: "version one and two" });
			const oldest = (await f.viewer.get(`/api/projects/${f.projectId}/history/${docId}/${list[1].id}`)).json;
			assert.equal(oldest.text, "version one");
		} finally {
			await client.close();
		}
	});

	it("also snapshots when the last client leaves", async () => {
		const docId = addIndexEntry(ts, f.projectId, { path: "n/leave.md", kind: "md" });
		const [a, b] = [await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId), await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId)];
		const da = await a.openDoc(docId);
		await b.openDoc(docId);
		da.text.insert(0, "left behind");
		await sleep(100);
		await a.close();
		await sleep(150);
		assert.deepEqual(await versions(docId), [], "one client is still there");
		await b.close();
		await eventually(async () => (await versions(docId)).length === 1, 3000, "a snapshot when the last client left");
		const [only] = await versions(docId);
		assert.equal(only.by.id, f.editor.user.id);
		const body = (await f.owner.get(`/api/projects/${f.projectId}/history/${docId}/${only.id}`)).json;
		assert.equal(body.text, "left behind");
	});

	it("takes manual labelled snapshots (editors and owners only) and does not duplicate unchanged content", async () => {
		const docId = addIndexEntry(ts, f.projectId, { path: "n/manual.md", kind: "md" });
		setNoteText(ts, f.projectId, docId, "draft text");
		const url = `/api/projects/${f.projectId}/history/${docId}`;
		assert.equal((await f.viewer.post(url, { label: "nope" })).status, 403);
		const first = await f.editor.post(url, { label: "before the big change" });
		assert.equal(first.status, 200);
		assert.equal(first.json.version.label, "before the big change");
		assert.equal(first.json.version.by.id, f.editor.user.id);
		assert.equal(first.json.version.size, "draft text".length);
		// Same content again: the existing version is returned, nothing new is stored.
		const again = await f.owner.post(url, { label: "second label" });
		assert.equal(again.json.version.id, first.json.version.id);
		assert.equal((await versions(docId)).length, 1);
		// A label on identical unlabelled content is attached to that version.
		const docB = addIndexEntry(ts, f.projectId, { path: "n/manual2.md", kind: "md" });
		setNoteText(ts, f.projectId, docB, "automatic");
		const auto = await ts.srv.app.docs.snapshot(ts.srv.app.docs.get(f.projectId, docB), { by: f.owner.user.id });
		const labelled = await f.owner.post(`/api/projects/${f.projectId}/history/${docB}`, { label: "named later" });
		assert.equal(labelled.json.version.id, auto!.id);
		assert.equal(labelled.json.version.label, "named later");
		// Changed content makes a new version; the label is optional.
		setNoteText(ts, f.projectId, docId, "draft text, revised");
		const next = await f.editor.post(url, {});
		assert.equal(next.status, 200);
		assert.notEqual(next.json.version.id, first.json.version.id);
		assert.equal(next.json.version.label, undefined);
		assert.equal((await versions(docId)).length, 2);
		for (const bad of [{ label: "" }, { label: 5 }, { label: "x".repeat(200) }]) assert.equal((await f.editor.post(url, bad)).status, 400, JSON.stringify(bad));
	});

	it("materialises canvases with project-relative paths", async () => {
		const docId = addIndexEntry(ts, f.projectId, { path: "boards/main.canvas", kind: "canvas" });
		const data: CanvasJson = {
			nodes: [
				{ id: "n1", type: "text", x: 10, y: 20, width: 200, height: 80, text: "Hello board" },
				{ id: "n2", type: "file", x: 300, y: 20, width: 240, height: 240, file: "attachments/photo.png" },
				{ id: "g1", type: "group", x: 0, y: 0, width: 600, height: 400, label: "Group" },
			],
			edges: [{ id: "e1", fromNode: "n1", fromSide: "right", toNode: "n2", toSide: "left" }],
		};
		ts.srv.app.docs.transact(f.projectId, docId, (ydoc) => {
			applyCanvasData(ydoc, data);
		});
		const made = await f.owner.post(`/api/projects/${f.projectId}/history/${docId}`, { label: "canvas v1" });
		assert.equal(made.status, 200);
		const body = (await f.viewer.get(`/api/projects/${f.projectId}/history/${docId}/${made.json.version.id}`)).json;
		assert.equal(body.kind, "canvas");
		assert.deepEqual(Object.keys(body.data).sort(), ["edges", "nodes"]);
		assert.deepEqual(
			body.data.nodes.map((n: any) => n.id),
			["g1", "n1", "n2"],
			"groups first, then by position",
		);
		assert.equal(body.data.nodes.find((n: any) => n.id === "n2").file, "attachments/photo.png");
		assert.equal(body.data.nodes.find((n: any) => n.id === "n1").text, "Hello board");
		assert.deepEqual(body.data.edges, [{ id: "e1", fromNode: "n1", fromSide: "right", toNode: "n2", toSide: "left" }]);
		// It is exactly what the shared export produces.
		const live = exportCanvas(ts.srv.app.docs.get(f.projectId, docId).ydoc);
		assert.deepEqual(body.data, JSON.parse(JSON.stringify(live)));
	});

	it("tolerates malformed documents: no crash, no snapshot", async () => {
		const brokenCanvas = addIndexEntry(ts, f.projectId, { path: "boards/broken.canvas", kind: "canvas" });
		ts.srv.app.docs.transact(f.projectId, brokenCanvas, (ydoc) => {
			ydoc.getArray("nodes").push(["not a map"]); // `nodes` must be a map
		});
		const r = await f.owner.post(`/api/projects/${f.projectId}/history/${brokenCanvas}`, {});
		assert.equal(r.status, 400);
		const brokenNote = addIndexEntry(ts, f.projectId, { path: "n/broken.md", kind: "md" });
		ts.srv.app.docs.transact(f.projectId, brokenNote, (ydoc) => {
			ydoc.getMap("contents").set("x", 1); // `contents` must be text
		});
		assert.equal((await f.owner.post(`/api/projects/${f.projectId}/history/${brokenNote}`, {})).status, 400);
		const noise = addIndexEntry(ts, f.projectId, { path: "n/noise.md", kind: "md" });
		ts.srv.app.docs.transact(f.projectId, noise, (ydoc) => {
			ydoc.getMap("something-else").set("x", 1);
		});
		assert.equal((await f.owner.post(`/api/projects/${f.projectId}/history/${noise}`, {})).status, 400, "nothing recognisable to save");
		clock.advance(30 * MINUTE);
		await assert.doesNotReject(() => ts.srv.app.docs.sweepSnapshots(clock.now()));
		assert.equal((await ts.api.get("/health")).status, 200);
	});

	it("the index document and unknown documents have no history", async () => {
		assert.equal((await f.owner.post(`/api/projects/${f.projectId}/history/index`, {})).status, 400);
		assert.deepEqual(await versions("index"), []);
		assert.deepEqual(await versions("f_" + "0".repeat(24)), []);
	});

	it("validates ids and keeps versions inside their document and project", async () => {
		const docA = addIndexEntry(ts, f.projectId, { path: "n/a.md", kind: "md" });
		const docB = addIndexEntry(ts, f.projectId, { path: "n/b.md", kind: "md" });
		setNoteText(ts, f.projectId, docA, "A");
		const v = await f.owner.post(`/api/projects/${f.projectId}/history/${docA}`, { label: "a" });
		const id = v.json.version.id;
		assert.equal((await f.owner.get(`/api/projects/${f.projectId}/history/${docB}/${id}`)).status, 404, "a version belongs to its document");
		assert.equal((await f.owner.get(`/api/projects/${f.projectId}/history/${docA}/v_${"0".repeat(24)}`)).status, 404);
		assert.equal((await f.owner.get(`/api/projects/${f.projectId}/history/${docA}/${encodeURIComponent("' OR 1=1 --")}`)).status, 404);
		assert.equal((await f.owner.get(`/api/projects/${f.projectId}/history/${encodeURIComponent("../x")}`)).status, 400);
		const other = await makeProject(ts);
		assert.equal((await other.owner.get(`/api/projects/${other.projectId}/history/${docA}/${id}`)).status, 404, "nor visible from another project");
	});

	it("keeps only the newest unlabelled versions beyond the per-document cap", async () => {
		const small = await startTestServer({ tuning: { historyMaxVersionsPerDoc: 3 } });
		try {
			const pf = await makeProject(small);
			const docId = addIndexEntry(small, pf.projectId, { path: "n/cap.md", kind: "md" });
			for (let i = 0; i < 6; i++) {
				setNoteText(small, pf.projectId, docId, `revision ${i}`);
				await small.srv.app.docs.snapshot(small.srv.app.docs.get(pf.projectId, docId), { label: i === 1 ? "keep me" : null });
				await sleep(2);
			}
			const list = (await pf.owner.get(`/api/projects/${pf.projectId}/history/${docId}`)).json.versions;
			const texts = await Promise.all(list.map(async (v: any) => (await pf.owner.get(`/api/projects/${pf.projectId}/history/${docId}/${v.id}`)).json.text));
			assert.ok(texts.includes("revision 1"), "labelled versions are never trimmed by the cap");
			assert.ok(texts.includes("revision 5") && texts.includes("revision 4"), "the newest are kept");
			assert.ok(!texts.includes("revision 0") && !texts.includes("revision 2"), JSON.stringify(texts));
		} finally {
			await small.cleanup();
		}
	});

	it("snapshots are stored compressed", async () => {
		const docId = addIndexEntry(ts, f.projectId, { path: "n/compress.md", kind: "md" });
		const text = "the same words again and again. ".repeat(2000);
		setNoteText(ts, f.projectId, docId, text);
		const v = await f.owner.post(`/api/projects/${f.projectId}/history/${docId}`, {});
		assert.equal(v.json.version.size, text.length);
		const stored = ts.srv.app.db.value<number>("SELECT LENGTH(data) FROM history_versions WHERE id = ?", v.json.version.id)!;
		assert.ok(stored < text.length / 10, `${stored} bytes stored for ${text.length}`);
	});
});

describe("history retention", () => {
	let ts: TestServer;
	let f: ProjectFixture;
	const clock = new ManualClock(Date.UTC(2027, 0, 15, 13, 30, 0));
	before(async () => {
		ts = await startTestServer({ clock });
		f = await makeProject(ts);
	});
	after(async () => ts.cleanup());

	async function seed(docId: string, ageMs: number, label: string | null, n: number): Promise<string> {
		const row = await saveVersion(ts.srv.app.db, {
			projectId: f.projectId,
			docId,
			content: { kind: "md", text: `content ${docId} ${n} ${ageMs}` },
			by: f.owner.user.id,
			label,
			now: clock.now() - ageMs,
			maxPerDoc: 10_000,
		});
		return row!.id;
	}

	it("keeps everything for 7 days, then one per day for 30 days, labelled ones for 30 days, and always the newest", async () => {
		const docId = "f_" + "1".repeat(24);
		let n = 0;
		const ids: Array<{ id: string; age: number; label: string | null }> = [];
		// Every 2 hours for 50 days; labelled snapshots at 10, 25 and 33 days.
		const labelled = new Set([10 * DAY_MS, 25 * DAY_MS, 33 * DAY_MS]);
		for (let age = 2 * 3_600_000; age <= 50 * DAY_MS; age += 2 * 3_600_000) {
			const label = labelled.has(age) ? `label ${age / DAY_MS}` : null;
			ids.push({ id: await seed(docId, age, label, n++), age, label });
		}
		const removed = pruneHistory(ts.srv.app.db, clock.now());
		assert.ok(removed > 0);
		const remaining = new Map(listVersions(ts.srv.app.db, f.projectId, docId, 10_000).map((v) => [v.id, v]));

		for (const entry of ids) {
			const present = remaining.has(entry.id);
			if (entry.age < 7 * DAY_MS) assert.ok(present, `${entry.age / DAY_MS} d old: all snapshots of the last 7 days are kept`);
			if (entry.age >= 37 * DAY_MS && entry.label === null) assert.ok(!present, `${entry.age / DAY_MS} d old: older than 37 days is gone`);
			if (entry.label !== null && entry.age < 30 * DAY_MS) assert.ok(present, `labelled ${entry.age / DAY_MS} d old is kept for 30 days`);
		}
		// Between 7 and 37 days: one unlabelled snapshot per UTC day.
		const perDay = new Map<number, number>();
		for (const v of remaining.values()) {
			const age = clock.now() - v.created_at;
			if (age >= 7 * DAY_MS && age < 37 * DAY_MS && v.label === null) {
				const day = Math.floor(v.created_at / DAY_MS);
				perDay.set(day, (perDay.get(day) ?? 0) + 1);
			}
		}
		assert.ok(perDay.size >= 28, `${perDay.size} days covered`);
		for (const [day, count] of perDay) assert.ok(count <= 1, `day ${day} keeps ${count}`);
		// A label does not protect a snapshot beyond 30 days: the one at 33 days is only kept if it is its day's newest.
		const at33 = ids.find((e) => e.age === 33 * DAY_MS)!;
		const sameDay = ids.filter((e) => Math.floor((clock.now() - e.age) / DAY_MS) === Math.floor((clock.now() - at33.age) / DAY_MS));
		const newestOfDay = sameDay.reduce((a, b) => (a.age < b.age ? a : b));
		assert.equal(remaining.has(at33.id), newestOfDay.id === at33.id);
		// Running it again changes nothing.
		assert.equal(pruneHistory(ts.srv.app.db, clock.now()), 0);
	});

	it("always keeps the newest version of a document, however old", async () => {
		const docId = "f_" + "2".repeat(24);
		await seed(docId, 400 * DAY_MS, null, 1);
		const newest = await seed(docId, 300 * DAY_MS, null, 2);
		pruneHistory(ts.srv.app.db, clock.now());
		const left = listVersions(ts.srv.app.db, f.projectId, docId, 100);
		assert.deepEqual(
			left.map((v) => v.id),
			[newest],
		);
	});

	it("is run by the hourly job with the injected clock", async () => {
		const docId = "f_" + "3".repeat(24);
		for (let i = 0; i < 4; i++) await seed(docId, (40 + i) * DAY_MS, null, i);
		const newest = await seed(docId, 1 * DAY_MS, null, 99);
		assert.ok(ts.srv.app.jobs.pruneHistory(clock.now()) >= 4);
		assert.deepEqual(
			listVersions(ts.srv.app.db, f.projectId, docId, 100).map((v) => v.id),
			[newest],
		);
	});
});
