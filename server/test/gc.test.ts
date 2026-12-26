import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import * as Y from "yjs";
import { addIndexEntry, makeProject, pngBytes, putBlob, setNoteText, sha256, type ProjectFixture } from "./helpers/fixtures.ts";
import { ManualClock, startTestServer, type TestServer } from "./helpers/server.ts";
import { eventually, sleep } from "./helpers/wait.ts";
import { WsClient } from "./helpers/ws-client.ts";

const DAY = 86_400_000;

// The jobs take the time to judge by as an argument, so tests look into the future without moving the server's own
// clock (session tokens last 30 days and must stay valid).
const blobPath = (ts: TestServer, hash: string): string => path.join(ts.srv.config.dataDir, "blobs", hash.slice(0, 2), hash);
const refs = (ts: TestServer, projectId: string, hash: string): number => ts.srv.app.db.value<number>("SELECT COUNT(*) FROM project_blobs WHERE project_id = ? AND hash = ?", projectId, hash) ?? 0;
const blobRow = (ts: TestServer, hash: string): number => ts.srv.app.db.value<number>("SELECT COUNT(*) FROM blobs WHERE hash = ?", hash) ?? 0;
const docRows = (ts: TestServer, projectId: string, docId: string): number => ts.srv.app.db.value<number>("SELECT COUNT(*) FROM doc_updates WHERE project_id = ? AND doc_id = ?", projectId, docId) ?? 0;

async function upload(ts: TestServer, f: ProjectFixture, seed: string): Promise<{ hash: string; bytes: Buffer }> {
	const bytes = pngBytes(seed, 64);
	const r = await putBlob(f.owner, ts.api, f.projectId, bytes, `${seed}.png`);
	assert.ok(r.status === 201 || r.status === 200, r.text);
	return { hash: sha256(bytes), bytes };
}

describe("garbage collection: index tombstones", () => {
	let ts: TestServer;
	const clock = new ManualClock();
	before(async () => {
		ts = await startTestServer({ clock });
	});
	after(async () => ts.cleanup());

	it("removes tombstones older than the trash period, tells subscribers, and purges the deleted documents", async () => {
		const f = await makeProject(ts);
		const t0 = clock.now();
		const live = addIndexEntry(ts, f.projectId, { path: "keep.md", kind: "md" });
		const dead = addIndexEntry(ts, f.projectId, { path: "old.md", kind: "md", del: t0 });
		const young = addIndexEntry(ts, f.projectId, { path: "recent.md", kind: "md", del: t0 + 25 * DAY });
		setNoteText(ts, f.projectId, live, "alive");
		setNoteText(ts, f.projectId, dead, "deleted long ago");
		await ts.srv.app.docs.snapshot(ts.srv.app.docs.get(f.projectId, dead), { label: "last words" });
		const gcTime = t0 + 31 * DAY; // dead: 31 days old, young: 6 days old

		const client = await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId);
		try {
			const index = await client.openDoc("index");
			const files = index.ydoc.getMap<Y.Map<unknown>>("files");
			// (the fixture project already has one live note, f.docId)
			assert.deepEqual([...files.keys()].sort(), [dead, live, young, f.docId].sort(), "all entries before");
			const report = await ts.srv.app.jobs.gc(gcTime);
			assert.equal(report.tombstonesRemoved, 1);
			await client.waitUntil(() => (files.has(dead) ? undefined : true));
			assert.deepEqual([...files.keys()].sort(), [live, young, f.docId].sort(), "the subscriber got the removal");
			assert.equal(report.docsPurged, 1);
		} finally {
			await client.close();
		}
		assert.equal(docRows(ts, f.projectId, dead), 0, "the deleted document's data is purged");
		assert.equal(ts.srv.app.db.value<number>("SELECT COUNT(*) FROM history_versions WHERE project_id = ? AND doc_id = ?", f.projectId, dead), 0, "and its history");
		assert.ok(docRows(ts, f.projectId, live) > 0, "live documents are untouched");

		// The change is stored: it is still gone after a restart, and a second run finds nothing to do.
		await ts.restart();
		const again = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
		try {
			const index = await again.openDoc("index");
			assert.deepEqual([...index.ydoc.getMap("files").keys()].sort(), [live, young, f.docId].sort());
		} finally {
			await again.close();
		}
		assert.equal((await ts.srv.app.jobs.gc(gcTime)).tombstonesRemoved, 0);
	});

	it("keeps the content of a deleted document that somebody still has open until the next run", async () => {
		const f = await makeProject(ts);
		const t0 = clock.now();
		const dead = addIndexEntry(ts, f.projectId, { path: "open.md", kind: "md", del: t0 });
		setNoteText(ts, f.projectId, dead, "still open somewhere");
		const client = await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId);
		try {
			await client.openDoc(dead);
			const first = await ts.srv.app.jobs.gc(t0 + 31 * DAY);
			assert.equal(first.tombstonesRemoved, 1);
			assert.equal(first.docsPurged, 0, "somebody has it open");
			assert.ok(docRows(ts, f.projectId, dead) > 0);
		} finally {
			await client.close();
		}
		await sleep(100);
		const second = await ts.srv.app.jobs.gc(t0 + 31 * DAY);
		assert.equal(second.docsPurged, 1, "the orphaned document goes on the next run");
		assert.equal(docRows(ts, f.projectId, dead), 0);
	});

	it("purges documents that no index entry refers to, but only after the trash period", async () => {
		const f = await makeProject(ts);
		const t0 = clock.now();
		const stray = "f_" + "a".repeat(24);
		setNoteText(ts, f.projectId, stray, "stray document");
		const early = await ts.srv.app.jobs.gc(t0 + DAY);
		assert.ok(docRows(ts, f.projectId, stray) > 0, "a document without an entry may just be waiting for its entry to sync");
		assert.equal(early.docsPurged, 0);
		const late = await ts.srv.app.jobs.gc(t0 + 31 * DAY);
		assert.ok(late.docsPurged >= 1);
		assert.equal(docRows(ts, f.projectId, stray), 0);
		assert.ok(docRows(ts, f.projectId, "index") > 0, "the index itself is never purged");
	});
});

describe("garbage collection: attachments", () => {
	let ts: TestServer;
	const clock = new ManualClock();
	before(async () => {
		ts = await startTestServer({ clock });
	});
	after(async () => ts.cleanup());

	it("deletes only what nothing references: live entries, young tombstones and young uploads are safe", async () => {
		const [p1, p2, p3] = [await makeProject(ts), await makeProject(ts), await makeProject(ts)];
		const t0 = clock.now();
		const X = await upload(ts, p1, "x-live");
		const Y1 = await upload(ts, p1, "y1-old-tombstone");
		const Y2 = await upload(ts, p1, "y2-young-tombstone");
		const W = await upload(ts, p1, "w-unreferenced-old");
		const S = await upload(ts, p1, "s-shared");
		const Z = await upload(ts, p1, "z-fresh-upload-not-yet-referenced");
		await putBlob(p2.owner, ts.api, p2.projectId, S.bytes);
		const H = await upload(ts, p2, "h-referenced-elsewhere");
		const entry = (f: ProjectFixture, name: string, b: { hash: string; bytes: Buffer }, del?: number) =>
			addIndexEntry(ts, f.projectId, { path: `img/${name}.png`, kind: "blob", hash: b.hash, size: b.bytes.length, mime: "image/png", del });
		entry(p1, "x", X);
		entry(p1, "y1", Y1, t0);
		entry(p1, "y2", Y2, t0 + 25 * DAY);
		entry(p1, "s", S);
		// P3's index points at H although P3 never uploaded it (a client bug or a hostile index): H must survive.
		entry(p3, "h", H);
		// Z was uploaded 25 days into the future of the other blobs, i.e. it is 6 days old when garbage collection runs.
		ts.srv.app.db.run("UPDATE project_blobs SET created_at = ? WHERE project_id = ? AND hash = ?", t0 + 25 * DAY, p1.projectId, Z.hash);

		const report = await ts.srv.app.jobs.gc(t0 + 31 * DAY);
		assert.deepEqual(report.skippedProjects, []);
		assert.equal(report.tombstonesRemoved, 1);

		assert.ok(fs.existsSync(blobPath(ts, X.hash)) && refs(ts, p1.projectId, X.hash) === 1, "referenced by a live entry");
		assert.ok(!fs.existsSync(blobPath(ts, Y1.hash)) && blobRow(ts, Y1.hash) === 0, "its tombstone expired, so it is gone");
		assert.ok(fs.existsSync(blobPath(ts, Y2.hash)) && refs(ts, p1.projectId, Y2.hash) === 1, "a young tombstone still counts as a reference");
		assert.ok(!fs.existsSync(blobPath(ts, W.hash)) && blobRow(ts, W.hash) === 0, "old and unreferenced");
		assert.ok(fs.existsSync(blobPath(ts, Z.hash)) && refs(ts, p1.projectId, Z.hash) === 1, "a fresh upload gets time to be referenced");
		assert.ok(fs.existsSync(blobPath(ts, S.hash)), "still used by project one");
		assert.equal(refs(ts, p1.projectId, S.hash), 1);
		assert.equal(refs(ts, p2.projectId, S.hash), 0, "project two's unused reference was dropped");
		assert.ok(fs.existsSync(blobPath(ts, H.hash)) && blobRow(ts, H.hash) === 1, "some index still names it: never deleted");
		assert.equal(refs(ts, p2.projectId, H.hash), 0);
		assert.ok(report.blobFilesDeleted >= 2);
		// Members still read what is referenced; project two no longer holds S.
		assert.deepEqual(Buffer.from((await p1.viewer.get(`/api/projects/${p1.projectId}/blobs/${X.hash}`)).bytes), X.bytes);
		assert.equal((await p2.viewer.get(`/api/projects/${p2.projectId}/blobs/${S.hash}`)).status, 404);
		// A second run changes nothing.
		const again = await ts.srv.app.jobs.gc(t0 + 31 * DAY);
		assert.equal(again.blobFilesDeleted, 0);
		assert.equal(again.blobRefsDropped, 0);
	});

	it("skips a project whose index cannot be read and then deletes nothing at all", async () => {
		const [good, broken] = [await makeProject(ts), await makeProject(ts)];
		const t0 = clock.now();
		const orphan = await upload(ts, good, "orphan-without-any-reference");
		const keep = await upload(ts, broken, "inside-the-broken-project");
		ts.srv.app.db.run("DELETE FROM project_blobs WHERE hash = ?", orphan.hash); // nobody references it any more
		// A damaged row in the broken project's index log.
		ts.srv.app.db.run("INSERT INTO doc_updates (project_id, doc_id, data, created_at) VALUES (?, 'index', ?, ?)", broken.projectId, new Uint8Array([9, 9, 9, 9]), t0);
		ts.srv.app.docs.dropProject(broken.projectId);

		const report = await ts.srv.app.jobs.gc(t0 + 40 * DAY);
		assert.deepEqual(report.skippedProjects, [broken.projectId]);
		assert.ok(fs.existsSync(blobPath(ts, keep.hash)) && refs(ts, broken.projectId, keep.hash) === 1, "the unreadable project's attachments are untouched");
		assert.ok(fs.existsSync(blobPath(ts, orphan.hash)), "and no orphan is deleted while a project could not be examined");
		assert.ok(ts.logs.some((l) => l.includes("garbage collection skipped a project")));

		// Repair the index and try again.
		ts.srv.app.db.run("DELETE FROM doc_updates WHERE project_id = ? AND doc_id = 'index' AND length(data) = 4", broken.projectId);
		ts.srv.app.docs.dropProject(broken.projectId);
		const fixed = await ts.srv.app.jobs.gc(t0 + 40 * DAY);
		assert.deepEqual(fixed.skippedProjects, []);
		assert.ok(!fs.existsSync(blobPath(ts, orphan.hash)), "now the orphan goes");
		assert.ok(!fs.existsSync(blobPath(ts, keep.hash)), "and the unreferenced old attachment of the repaired project too");
	});

	it("removes stray files and old partial uploads, never young ones", async () => {
		const now = clock.now();
		const blobsDir = path.join(ts.srv.config.dataDir, "blobs");
		const strayOld = sha256("stray-old");
		const strayYoung = sha256("stray-young");
		fs.mkdirSync(path.join(blobsDir, strayOld.slice(0, 2)), { recursive: true });
		fs.mkdirSync(path.join(blobsDir, strayYoung.slice(0, 2)), { recursive: true });
		const touch = (file: string, ageMs: number): void => {
			fs.writeFileSync(file, "x");
			const t = (now - ageMs) / 1000;
			fs.utimesSync(file, t, t);
		};
		touch(blobPath(ts, strayOld), 3 * 3_600_000);
		touch(blobPath(ts, strayYoung), 10 * 60_000);
		touch(path.join(blobsDir, "tmp", "left-over-old.part"), 2 * 3_600_000);
		touch(path.join(blobsDir, "tmp", "left-over-young.part"), 5 * 60_000);
		touch(path.join(blobsDir, "tmp", "not-ours.txt"), 5 * 3_600_000);
		const report = await ts.srv.app.jobs.gc(now);
		assert.ok(report.strayFilesDeleted >= 1);
		assert.ok(!fs.existsSync(blobPath(ts, strayOld)));
		assert.ok(fs.existsSync(blobPath(ts, strayYoung)));
		assert.ok(!fs.existsSync(path.join(blobsDir, "tmp", "left-over-old.part")));
		assert.ok(fs.existsSync(path.join(blobsDir, "tmp", "left-over-young.part")));
		assert.ok(fs.existsSync(path.join(blobsDir, "tmp", "not-ours.txt")), "only .part files are touched");
	});
});

describe("garbage collection: projects and housekeeping", () => {
	let ts: TestServer;
	const clock = new ManualClock();
	before(async () => {
		ts = await startTestServer({ clock });
	});
	after(async () => ts.cleanup());

	it("purges a deleted project only after the trash period, with everything that belongs to it", async () => {
		const f = await makeProject(ts);
		const t0 = clock.now();
		const { hash } = await upload(ts, f, "doomed-attachment");
		const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
		const doc = await client.openDoc("note-doomed");
		doc.text.insert(0, "doomed note");
		await sleep(150);
		await client.close();
		assert.equal((await f.owner.del(`/api/projects/${f.projectId}`)).status, 204);

		await ts.srv.app.jobs.gc(t0 + 29 * DAY);
		assert.equal(ts.srv.app.db.value<number>("SELECT COUNT(*) FROM projects WHERE id = ?", f.projectId), 1, "still in the trash after 29 days");
		assert.ok(fs.existsSync(blobPath(ts, hash)));
		assert.ok(docRows(ts, f.projectId, "note-doomed") > 0);

		const report = await ts.srv.app.jobs.gc(t0 + 31 * DAY);
		assert.equal(report.projectsPurged, 1);
		for (const table of ["projects", "members", "doc_updates", "history_versions", "project_blobs", "invitations", "link_invites"]) {
			const column = table === "projects" ? "id" : "project_id";
			assert.equal(ts.srv.app.db.value<number>(`SELECT COUNT(*) FROM ${table} WHERE ${column} = ?`, f.projectId), 0, table);
		}
		assert.ok(!fs.existsSync(blobPath(ts, hash)), "the attachment files go with it");
		assert.equal(blobRow(ts, hash), 0);
		assert.equal(ts.srv.app.db.value<number>("SELECT COUNT(*) FROM audit_log WHERE action = 'project.purge'"), 1);
		assert.equal((await f.owner.get("/api/me")).status, 200, "the members' accounts are not touched");
	});

	it("removes expired guests and old invitation links, but not links that are still valid", async () => {
		const owner = await ts.login("gc-owner");
		const projectId = await owner.createProject("Guests");
		const t0 = clock.now();
		const link = (await owner.post(`/api/projects/${projectId}/links`, { role: "viewer", guestAllowed: true, ttlHours: 2 })).json.link;
		const guest = (await ts.api.post("/api/auth/guest", { code: link.code, name: "Gone soon" })).json;
		const stillValid = (await owner.post(`/api/projects/${projectId}/links`, { role: "viewer" })).json.link;
		await ts.srv.app.jobs.gc(t0 + 3 * 3_600_000);
		assert.equal(ts.srv.app.db.value<number>("SELECT COUNT(*) FROM users WHERE id = ?", guest.user.id), 1, "within a day of its expiry the guest is still listed");
		const report = await ts.srv.app.jobs.gc(t0 + 2 * DAY + 3 * 3_600_000);
		assert.equal(report.guestsRemoved, 1);
		assert.equal(ts.srv.app.db.value<number>("SELECT COUNT(*) FROM users WHERE id = ?", guest.user.id), 0);
		assert.equal(ts.srv.app.db.value<number>("SELECT COUNT(*) FROM members WHERE user_id = ?", guest.user.id), 0);
		assert.equal(ts.srv.app.db.value<number>("SELECT COUNT(*) FROM link_invites WHERE code = ?", link.code), 0, "the expired link is gone");
		assert.equal(ts.srv.app.db.value<number>("SELECT COUNT(*) FROM link_invites WHERE code = ?", stillValid.code), 1, "the 7-day link is still valid");
	});

	it("prunes old audit entries but keeps recent ones", async () => {
		const db = ts.srv.app.db;
		const now = clock.now();
		db.run("INSERT INTO audit_log (at, actor, action) VALUES (?, 'x', 'old-entry')", now - 200 * DAY);
		db.run("INSERT INTO audit_log (at, actor, action) VALUES (?, 'x', 'recent-entry')", now - 10 * DAY);
		const report = await ts.srv.app.jobs.gc(now);
		assert.ok(report.auditPruned >= 1);
		assert.equal(db.value<number>("SELECT COUNT(*) FROM audit_log WHERE action = 'old-entry'"), 0);
		assert.equal(db.value<number>("SELECT COUNT(*) FROM audit_log WHERE action = 'recent-entry'"), 1);
	});

	it("the hourly timer runs garbage collection on its own", async () => {
		// The clock starts at the real time: garbage collection removes upload leftovers (.part files) that are older than an hour by
		// this clock, and the files' own modification times are real. A clock hours ahead of real time (the ManualClock default)
		// made the timer delete an upload that was still in progress, depending on the time of day.
		const ownClock = new ManualClock(Date.now());
		const own = await startTestServer({ clock: ownClock, jobs: true, tuning: { gcIntervalMs: 50, sweepIntervalMs: 50 } });
		try {
			const f = await makeProject(own);
			const dead = addIndexEntry(own, f.projectId, { path: "old.md", kind: "md", del: ownClock.now() - 40 * DAY });
			// The timer may be rewriting or unloading the very document being looked at while the check runs: a failed look is "not yet".
			await eventually(
				() => {
					try {
						return own.srv.app.docs.get(f.projectId, "index").ydoc.getMap("files").has(dead) ? undefined : true;
					} catch {
						return undefined;
					}
				},
				6000,
				"the timer-driven garbage collection",
			);
		} finally {
			await own.cleanup();
		}
	});

	it("a failing job is logged, not thrown into the timer", async () => {
		const own = await startTestServer({ jobs: true, tuning: { gcIntervalMs: 40 } });
		try {
			// Break garbage collection by dropping a table it needs.
			own.srv.app.db.exec("DROP TABLE audit_log");
			await eventually(() => own.logs.some((l) => l.includes("job hourly failed")), 3000, "the failure log line");
			assert.equal((await own.api.get("/health")).status, 200);
		} finally {
			await own.cleanup();
		}
	});
});
