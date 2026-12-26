import { test } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { createProjectIndex } from "../../src/core/sync/project-index.ts";
import type { ProjectIndexImpl } from "../../src/core/sync/project-index.ts";
import { ORIGIN_REMOTE } from "../../src/core/types.ts";
import { createManualClock } from "../../src/core/testing/manual-clock.ts";

const DAY = 24 * 60 * 60 * 1000;
const HASH = "a".repeat(64);

function makeIndex(clock = createManualClock(), ydoc = new Y.Doc()): { index: ProjectIndexImpl; clock: ReturnType<typeof createManualClock>; ydoc: Y.Doc } {
	const index = createProjectIndex(ydoc, { now: () => clock.now(), retentionMs: 30 * DAY });
	return { index, clock, ydoc };
}

function plant(ydoc: Y.Doc, id: string, fields: Record<string, unknown>): void {
	const files = ydoc.getMap<Y.Map<unknown>>("files");
	const entry = new Y.Map<unknown>();
	for (const [key, value] of Object.entries(fields)) entry.set(key, value);
	files.set(id, entry);
}

test("create, list, get, rename, delete, restore and trash", () => {
	const { index, clock } = makeIndex();
	const a = index.create({ kind: "md", path: "notes/a.md" }, "u1");
	const b = index.create({ kind: "blob", path: "attachments/p.png", hash: HASH, size: 5, mime: "image/png" }, "u1");
	assert.match(a.id, /^f_[0-9a-f]{24}$/);
	assert.deepEqual(index.list().map((e) => e.path).sort(), ["attachments/p.png", "notes/a.md"]);
	assert.equal(index.findByPath("notes/a.md")?.id, a.id);
	assert.equal(index.get(b.id)?.hash, HASH);
	clock.set(clock.now() + 1000);
	index.rename(a.id, "notes/renamed.md", "u2");
	assert.equal(index.get(a.id)?.path, "notes/renamed.md");
	assert.equal(index.get(a.id)?.by, "u2");
	assert.equal(index.findByPath("notes/a.md"), null);
	index.markDeleted(a.id, "u2");
	assert.equal(index.list().length, 1);
	assert.equal(index.trash().length, 1);
	assert.equal(index.get(a.id)?.del !== undefined, true, "tombstones stay readable through get()");
	index.restore(a.id, "u1");
	assert.equal(index.list().length, 2);
	assert.equal(index.trash().length, 0);
	index.markDeleted(a.id, "u1");
	clock.set(clock.now() + 31 * DAY);
	assert.equal(index.trash().length, 0, "tombstones older than the retention window leave the trash view");
	assert.ok(index.get(a.id), "but the entry itself is still known");
	index.setBlob(b.id, { hash: "b".repeat(64), size: 9, mime: "image/png" }, "u1");
	assert.equal(index.get(b.id)?.hash, "b".repeat(64));
	assert.equal(index.get(b.id)?.size, 9);
});

test("create validates its input and never accepts unsafe paths", () => {
	const { index } = makeIndex();
	for (const path of ["../x.md", "/abs.md", "a\\b.md", ".hidden/x.md", "CON.md", "a/b.exe", "x".repeat(500) + ".md", "a//b.md"]) {
		assert.throws(() => index.create({ kind: "md", path }, "u"), Error, path);
	}
	assert.throws(() => index.create({ kind: "blob", path: "a.png" }, "u"), /hash/);
	assert.throws(() => index.create({ kind: "md", path: "a.png" }, "u"), /extension/);
	assert.equal(index.list().length, 0);
});

test("hostile or malformed entries in the doc are ignored, never thrown on, and reported", () => {
	const { index, ydoc } = makeIndex();
	const ok = index.create({ kind: "md", path: "ok.md" }, "u");
	const hostile: Array<[string, Record<string, unknown>]> = [
		["f_000000000000000000000001", { path: "../x.md", kind: "md" }],
		["f_000000000000000000000002", { path: "/etc/passwd.md", kind: "md" }],
		["f_000000000000000000000003", { path: "a\\b.md", kind: "md" }],
		["f_000000000000000000000004", { path: ".obsidian/app.md", kind: "md" }],
		["f_000000000000000000000005", { path: "NUL.md", kind: "md" }],
		["f_000000000000000000000006", { path: "x".repeat(900) + ".md", kind: "md" }],
		["f_000000000000000000000007", { path: "a.md", kind: "bogus" }],
		["f_000000000000000000000008", { path: "a.png", kind: "blob" }],
		["f_000000000000000000000009", { path: "a.png", kind: "blob", hash: "XYZ" }],
		["f_00000000000000000000000a", { path: "run.exe", kind: "blob", hash: HASH }],
		["f_00000000000000000000000b", { path: "a.png", kind: "md" }],
		["f_00000000000000000000000c", { path: 42, kind: "md" }],
		["index", { path: "x.md", kind: "md" }],
		["bad id with spaces", { path: "x.md", kind: "md" }],
	];
	for (const [id, fields] of hostile) plant(ydoc, id, fields);
	ydoc.getMap("files").set("f_00000000000000000000000d", "not a map");
	ydoc.getMap("files").set("f_00000000000000000000000e", null);
	assert.deepEqual(index.list().map((e) => e.id), [ok.id]);
	assert.equal(index.rejected().length, hostile.length + 2);
	assert.ok(index.rejected().every((r) => r.reason.length > 0));
	assert.equal(index.get("index"), null);
	assert.equal(index.findByPath("../x.md"), null);
});

test("case-insensitive collisions resolve identically on every client and stay stable", () => {
	const clockA = createManualClock();
	const a = makeIndex(clockA);
	const clockB = createManualClock();
	const b = makeIndex(clockB);
	clockA.set(1_000);
	const first = a.index.create({ kind: "md", path: "Notes.md" }, "gh:111");
	clockB.set(2_000);
	const second = b.index.create({ kind: "md", path: "notes.md" }, "dev:bob");
	// both create "Report.md" at the same time as well: the entry id breaks the tie
	clockA.set(3_000);
	a.index.create({ kind: "md", path: "Report.md" }, "gh:111");
	clockB.set(3_000);
	b.index.create({ kind: "md", path: "REPORT.md" }, "dev:bob");
	Y.applyUpdate(a.ydoc, Y.encodeStateAsUpdate(b.ydoc));
	Y.applyUpdate(b.ydoc, Y.encodeStateAsUpdate(a.ydoc));
	const paths = (i: ProjectIndexImpl) => i.list().map((e) => `${e.id}=${e.path}`).sort();
	assert.deepEqual(paths(a.index), paths(b.index), "deterministic on both clients");
	assert.equal(a.index.get(first.id)?.path, "Notes.md", "the older entry keeps its name");
	assert.equal(a.index.get(second.id)?.path, "notes (conflict bob).md");
	const keys = new Set(a.index.list().map((e) => e.path.toLowerCase()));
	assert.equal(keys.size, a.index.list().length, "no two live entries collide any more");
	// editing the winner later must not flip the outcome
	clockA.set(9_000_000);
	a.index.touch(first.id, "gh:111");
	assert.equal(a.index.get(first.id)?.path, "Notes.md");
	assert.equal(a.index.get(second.id)?.path, "notes (conflict bob).md");
	// once the winner is deleted the other entry gets its own name back
	a.index.markDeleted(first.id, "gh:111");
	assert.equal(a.index.get(second.id)?.path, "notes.md");
	assert.equal(a.index.storedPath(second.id), "notes.md");
});

test("an entry that arrives later and takes a name from another one is reported together with the one it moved", () => {
	const mine = makeIndex(createManualClock());
	const theirs = makeIndex(createManualClock());
	mine.clock.set(5_000);
	const late = mine.index.create({ kind: "md", path: "plan.md" }, "dev:carol");
	theirs.clock.set(1_000);
	const early = theirs.index.create({ kind: "md", path: "Plan.md" }, "gh:1");
	const seen: string[][] = [];
	mine.index.onChange((change) => seen.push([...change.ids].sort()));
	assert.equal(mine.index.get(late.id)?.path, "plan.md");
	Y.applyUpdate(mine.ydoc, Y.encodeStateAsUpdate(theirs.ydoc));
	assert.deepEqual(seen, [[early.id, late.id].sort()], "the loser's raw entry did not change, but its path did");
	assert.equal(mine.index.get(late.id)?.path, "plan (conflict carol).md");
	// the reverse: when the winner goes away the loser gets its own name back, and that is reported as well
	seen.length = 0;
	Y.applyUpdate(theirs.ydoc, Y.encodeStateAsUpdate(mine.ydoc));
	theirs.index.markDeleted(early.id, "gh:1");
	Y.applyUpdate(mine.ydoc, Y.encodeStateAsUpdate(theirs.ydoc));
	assert.deepEqual(seen, [[early.id, late.id].sort()]);
	assert.equal(mine.index.get(late.id)?.path, "plan.md");
});

test("three entries with one name get distinct conflict names", () => {
	const { index, ydoc } = makeIndex();
	plant(ydoc, "f_000000000000000000000001", { path: "x.md", kind: "md", mtime: 1, ctime: 1, by: "dev:a" });
	plant(ydoc, "f_000000000000000000000002", { path: "X.md", kind: "md", mtime: 2, ctime: 2, by: "dev:a" });
	plant(ydoc, "f_000000000000000000000003", { path: "x.MD", kind: "md", mtime: 3, ctime: 3, by: "dev:a" });
	const paths = index.list().map((e) => e.path);
	assert.deepEqual(paths, ["x.md", "X (conflict a).md", "x (conflict a 2).MD"]);
});

test("activity log: caps at 500 and throttles edit entries per user and file", () => {
	const { index, clock } = makeIndex();
	const e = index.create({ kind: "md", path: "a.md" }, "u1");
	index.appendActivity({ t: clock.now(), u: "u1", a: "edit", p: "a.md" });
	index.appendActivity({ t: clock.now() + 1000, u: "u1", a: "edit", p: "a.md" });
	assert.equal(index.activity().filter((x) => x.a === "edit").length, 1, "second edit within 5 minutes is skipped");
	index.appendActivity({ t: clock.now() + 1000, u: "u2", a: "edit", p: "a.md" });
	index.appendActivity({ t: clock.now() + 1000, u: "u1", a: "edit", p: "b.md" });
	assert.equal(index.activity().filter((x) => x.a === "edit").length, 3, "other user or other file is logged");
	index.appendActivity({ t: clock.now() + 6 * 60 * 1000, u: "u1", a: "edit", p: "a.md" });
	assert.equal(index.activity().filter((x) => x.a === "edit").length, 4, "after five minutes it is logged again");
	for (let i = 0; i < 700; i++) index.appendActivity({ t: clock.now() + i, u: "u1", a: "create", p: `n${i}.md` });
	const log = index.activity();
	assert.equal(log.length, 500);
	assert.equal(log[log.length - 1].p, "n699.md", "newest last");
	assert.ok(index.get(e.id));
	// touch logs an edit too, throttled
	clock.set(clock.now() + 10 * 60 * 1000);
	index.touch(e.id, "u3");
	index.touch(e.id, "u3");
	assert.equal(index.activity().filter((x) => x.u === "u3").length, 1);
});

test("onChange reports ids and whether the change came from the network", () => {
	const a = makeIndex();
	const b = makeIndex();
	const seenA: Array<{ ids: string[]; remote: boolean }> = [];
	const seenB: Array<{ ids: string[]; remote: boolean }> = [];
	const offA = a.index.onChange((c) => seenA.push(c));
	b.index.onChange((c) => seenB.push(c));
	const entry = a.index.create({ kind: "md", path: "a.md" }, "u1");
	assert.deepEqual(seenA, [{ ids: [entry.id], remote: false }]);
	a.index.rename(entry.id, "b.md", "u1");
	assert.deepEqual(seenA[1], { ids: [entry.id], remote: false }, "nested field change reports the file id");
	Y.applyUpdate(b.ydoc, Y.encodeStateAsUpdate(a.ydoc), ORIGIN_REMOTE);
	assert.deepEqual(seenB, [{ ids: [entry.id], remote: true }]);
	offA();
	a.index.markDeleted(entry.id, "u1");
	assert.equal(seenA.length, 2, "unsubscribed listeners are not called");
	a.index.onChange(() => {
		throw new Error("listener failure");
	});
	assert.doesNotThrow(() => a.index.restore(entry.id, "u1"));
});

test("header is written once and a failing read of a half-written entry does not throw", () => {
	const { index, ydoc } = makeIndex();
	index.ensureHeader("Demo");
	index.ensureHeader("Other");
	assert.equal(ydoc.getMap("meta").get("v"), 1);
	assert.equal(ydoc.getMap("meta").get("name"), "Demo");
	plant(ydoc, "f_0000000000000000000000ff", {});
	assert.doesNotThrow(() => index.list());
	assert.equal(index.rejected().length, 1);
});
