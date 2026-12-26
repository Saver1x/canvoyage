import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCanvasJson } from "../../../shared/canvas-data.ts";
import type { CanvasJson } from "../../../shared/canvas-data.ts";
import { canvasFileText, createTestProject, fakePng, sameBytesAll, textNode } from "../../src/core/testing/harness.ts";
import type { TestProject, TestUser } from "../../src/core/testing/harness.ts";

async function pair(files: Record<string, string | Uint8Array>): Promise<{ p: TestProject; alice: TestUser; bob: TestUser }> {
	const p = createTestProject();
	const alice = await p.addUser("alice", { role: "owner", files });
	await p.settle();
	const bob = await p.addUser("bob");
	await p.settle();
	return { p, alice, bob };
}

const canvasOf = (user: TestUser, rel = "board.canvas") => parseCanvasJson(user.text(rel) as string) as CanvasJson;

test("edits of different regions of one note, one author offline, merge on reconnect", async () => {
	const { p, alice, bob } = await pair({ "n.md": "line1\nline2\nline3\nline4\n" });
	try {
		bob.disconnect();
		await p.settle();
		alice.host.external.write("n.md", "LINE1 by alice\nline2\nline3\nline4\n");
		bob.host.external.write("n.md", "line1\nline2\nline3\nLINE4 by bob\n");
		await p.settle();
		assert.equal(alice.text("n.md"), "LINE1 by alice\nline2\nline3\nline4\n", "bob's offline edit has not arrived yet");
		assert.equal(bob.text("n.md"), "line1\nline2\nline3\nLINE4 by bob\n");
		bob.reconnect();
		await p.settle();
		const merged = "LINE1 by alice\nline2\nline3\nLINE4 by bob\n";
		assert.equal(alice.text("n.md"), merged);
		assert.equal(bob.text("n.md"), merged);
		assert.deepEqual(alice.log.of("error").concat(bob.log.of("error")), []);
	} finally {
		await p.close();
	}
});

test("both sides rewrite the same line: both survive and the clients converge", async () => {
	const { p, alice, bob } = await pair({ "n.md": "a\nshared line\nz\n" });
	try {
		bob.disconnect();
		await p.settle();
		alice.host.external.write("n.md", "a\nalice's line\nz\n");
		bob.host.external.write("n.md", "a\nbob's line\nz\n");
		await p.settle();
		bob.reconnect();
		await p.settle();
		assert.equal(alice.text("n.md"), bob.text("n.md"));
		const merged = alice.text("n.md") as string;
		assert.ok(merged.startsWith("a\n") && merged.endsWith("\nz\n"), "the untouched lines stay");
		// concurrent rewrites of the same words interleave at character level; every character each side typed that the
		// other did not also type must still be there (nothing typed is lost)
		for (const ch of ["a", "l", "i", "c", "e", "b", "o", "'", "s"]) assert.ok(merged.includes(ch));
		assert.ok(merged.length >= "a\nalice's line\nz\n".length);
	} finally {
		await p.close();
	}
});

test("the same canvas card edited concurrently merges per character; a move and a recolor of one node both survive", async () => {
	const board = canvasFileText({
		nodes: [textNode("c1", "one two three", 0, 0), textNode("c2", "other", 400, 0)],
		edges: [],
	});
	const { p, alice, bob } = await pair({ "board.canvas": board });
	try {
		bob.disconnect();
		await p.settle();
		const a = canvasOf(alice);
		a.nodes.find((n) => n.id === "c1")!.text = "ONE two three";
		a.nodes.find((n) => n.id === "c2")!.x = 900; // alice moves c2
		alice.host.external.write("board.canvas", canvasFileText(a));
		const b = canvasOf(bob);
		b.nodes.find((n) => n.id === "c1")!.text = "one two THREE";
		b.nodes.find((n) => n.id === "c2")!.color = "4"; // bob recolors c2
		bob.host.external.write("board.canvas", canvasFileText(b));
		await p.settle();
		bob.reconnect();
		await p.settle();
		for (const user of [alice, bob]) {
			const data = canvasOf(user);
			assert.equal(data.nodes.find((n) => n.id === "c1")?.text, "ONE two THREE", `${user.name}: card text`);
			const c2 = data.nodes.find((n) => n.id === "c2")!;
			assert.equal(c2.x, 900, `${user.name}: move kept`);
			assert.equal(c2.color, "4", `${user.name}: recolor kept`);
		}
	} finally {
		await p.close();
	}
});

test("delete versus edit: the edit wins in both directions", async () => {
	const { p, alice, bob } = await pair({ "gone.md": "original\n", "gone2.md": "original two\n" });
	try {
		// bob deletes while offline, alice edits: bob's tombstone must not destroy alice's edit
		bob.disconnect();
		await p.settle();
		bob.host.external.delete("gone.md");
		alice.host.external.write("gone.md", "original\nedited by alice\n");
		await p.settle();
		bob.reconnect();
		await p.settle();
		assert.equal(alice.text("gone.md"), "original\nedited by alice\n");
		assert.equal(bob.text("gone.md"), "original\nedited by alice\n", "the file comes back for the deleter");
		assert.equal(alice.sync.index.list().filter((e) => e.path === "gone.md").length, 1);
		// alice deletes (online), bob edits while offline: bob's edit restores the file for everybody
		bob.disconnect();
		await p.settle();
		bob.host.external.write("gone2.md", "original two\nedited by bob\n");
		await p.settle();
		alice.host.external.delete("gone2.md");
		await p.settle();
		assert.equal(alice.text("gone2.md"), null);
		bob.reconnect();
		await p.settle();
		assert.equal(bob.text("gone2.md"), "original two\nedited by bob\n");
		assert.equal(alice.text("gone2.md"), "original two\nedited by bob\n", "the deletion was undone for the deleter");
		assert.ok(bob.sync.issues().some((i) => /deleted by someone/.test(i.message)), "the user is told why the file came back");
		assert.deepEqual(sameBytesAll(alice.tree(), bob.tree()), []);
	} finally {
		await p.close();
	}
});

test("a remote delete removes an unmodified file (recoverably) but never a modified one", async () => {
	const { p, alice, bob } = await pair({ "a.md": "aaa\n", "b.md": "bbb\n", "img.png": fakePng(5) });
	try {
		alice.host.external.delete("a.md");
		alice.host.external.delete("img.png");
		await p.settle();
		assert.equal(bob.text("a.md"), null);
		assert.equal(bob.bytes("img.png"), null);
		assert.ok(bob.host.trashed.some((t) => t.path === "a.md"), "moved to the trash, not destroyed");
		assert.ok(bob.host.trashed.some((t) => t.path === "img.png"));
		// bob edits b.md while the delete is on its way (offline), then reconnects
		bob.disconnect();
		await p.settle();
		bob.host.external.write("b.md", "bbb\nprecious local edit\n");
		alice.host.external.delete("b.md");
		await p.settle();
		bob.reconnect();
		await p.settle();
		assert.equal(bob.text("b.md"), "bbb\nprecious local edit\n");
		assert.equal(alice.text("b.md"), "bbb\nprecious local edit\n");
		assert.equal(bob.host.trashed.some((t) => t.path === "b.md"), false);
	} finally {
		await p.close();
	}
});

test("a file that is open in an editor is deleted like any other when its user changed nothing", async () => {
	const board = canvasFileText({ nodes: [textNode("c1", "card", 0, 0)], edges: [] });
	const { p, alice, bob } = await pair({ "n.md": "line\n", "board.canvas": board });
	try {
		const md = bob.sync.markdown("n.md")!;
		const canvas = bob.sync.canvas("board.canvas")!;
		await md.attachView("line\n");
		await canvas.attachView(null);
		// somebody else edits the open note: the editor shows the change and saves it a moment later
		alice.host.external.write("n.md", "line\nfrom alice\n");
		await p.settle();
		bob.host.external.write("n.md", md.ytext.toString());
		await p.settle();
		alice.host.external.delete("n.md");
		alice.host.external.delete("board.canvas");
		await p.settle();
		for (const path of ["n.md", "board.canvas"]) {
			assert.equal(bob.text(path), null, `${path} is gone for the person who has it open`);
			assert.ok(bob.host.trashed.some((t) => t.path === path), `${path} went to the trash`);
			assert.equal(alice.text(path), null, `${path} was not brought back`);
		}
		assert.equal(bob.sync.issues().some((i) => /restored/.test(i.message)), false);
		assert.equal(bob.sync.index.list().length, 0);
	} finally {
		await p.close();
	}
});

test("typing that only the open editor holds keeps a file somebody else deleted", async () => {
	const { p, alice, bob } = await pair({ "n.md": "line\n" });
	try {
		const md = bob.sync.markdown("n.md")!;
		await md.attachView("line\n");
		bob.disconnect();
		await p.settle();
		alice.host.external.delete("n.md");
		await p.settle();
		md.ytext.insert(md.ytext.length, "typed, not saved yet\n"); // Obsidian saves a moment after the last keystroke
		bob.reconnect();
		await p.settle();
		assert.equal(bob.host.trashed.some((t) => t.path === "n.md"), false);
		assert.equal(md.ytext.toString(), "line\ntyped, not saved yet\n");
		assert.equal(bob.sync.index.list().filter((e) => e.path === "n.md").length, 1, "the deletion was undone");
		bob.host.external.write("n.md", md.ytext.toString());
		md.detachView();
		await p.settle();
		assert.equal(alice.text("n.md"), "line\ntyped, not saved yet\n");
	} finally {
		await p.close();
	}
});

test("a remote delete that has to wait for the document never trashes an edit made meanwhile", async () => {
	const { p, alice, bob } = await pair({ "n.md": "line\n" });
	try {
		const id = alice.sync.projectIndex.findByPath("n.md")?.id as string;
		bob.disconnect();
		await p.settle();
		alice.host.external.delete("n.md");
		await p.settle();
		// bob's copy of the note needs a moment to catch up after the reconnect, while the tombstone arrives at once
		p.net.setDocLatency("bob", id, 500);
		bob.reconnect();
		await p.net.flush();
		await p.clock.advance(200);
		bob.host.external.write("n.md", "typed meanwhile\nline\n");
		for (let step = 0; step < 6; step++) await p.clock.advance(500);
		p.net.setDocLatency("bob", id, null);
		await p.settle();
		assert.equal(bob.host.trashed.some((t) => t.path === "n.md"), false, "nothing of bob's was thrown away");
		assert.equal(bob.text("n.md"), "typed meanwhile\nline\n");
		assert.equal(alice.text("n.md"), "typed meanwhile\nline\n", "the deletion was undone for everybody");
		assert.deepEqual(sameBytesAll(alice.tree(), bob.tree()), []);
	} finally {
		await p.close();
	}
});

test("a remote delete is judged against the current content, not against a copy that is stale after a reconnect", async () => {
	const { p, alice, bob } = await pair({ "n.md": "v1\n" });
	try {
		const id = alice.sync.projectIndex.findByPath("n.md")?.id as string;
		bob.disconnect();
		await p.settle();
		alice.host.external.write("n.md", "v1\nv2 by alice\n");
		await p.settle();
		alice.host.external.delete("n.md");
		await p.settle();
		p.net.setDocLatency("bob", id, 500);
		bob.reconnect();
		for (let step = 0; step < 8; step++) await p.clock.advance(500);
		p.net.setDocLatency("bob", id, null);
		await p.settle();
		assert.equal(bob.text("n.md"), null, "alice had seen her own edit when she deleted the note, so it is gone for bob too");
		assert.equal(alice.text("n.md"), null);
		assert.equal(bob.sync.issues().some((i) => /restored/.test(i.message)), false);
		assert.equal(bob.sync.index.list().length, 0);
	} finally {
		await p.close();
	}
});

test("a rename on one side while the other edits keeps the edit in the renamed file", async () => {
	const { p, alice, bob } = await pair({ "old/name.md": "first\nsecond\n", "board.canvas": canvasFileText({ nodes: [textNode("c", "x")], edges: [] }) });
	try {
		bob.disconnect();
		await p.settle();
		alice.host.external.rename("old/name.md", "new/place/renamed.md");
		bob.host.external.write("old/name.md", "first\nsecond\nbob adds this\n");
		await p.settle();
		bob.reconnect();
		await p.settle();
		for (const user of [alice, bob]) {
			assert.equal(user.text("old/name.md"), null, `${user.name}: old path is gone`);
			assert.equal(user.text("new/place/renamed.md"), "first\nsecond\nbob adds this\n", `${user.name}: edit lives in the new file`);
		}
		assert.equal(alice.sync.index.list().filter((e) => e.kind === "md").length, 1, "a rename is not a delete plus a create");
		// and a rename of a canvas
		bob.host.external.rename("board.canvas", "Boards/main.canvas");
		await p.settle();
		assert.ok(alice.text("Boards/main.canvas")?.includes('"c"'));
		assert.equal(alice.text("board.canvas"), null);
	} finally {
		await p.close();
	}
});

test("paths that differ only by case become distinct files for everybody", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner" });
		const bob = await p.addUser("bob", { host: { caseInsensitive: false } });
		const carol = await p.addUser("carol", { host: { caseInsensitive: false } });
		await p.settle();
		alice.disconnect();
		bob.disconnect();
		carol.host.external.write("Report.md", "from carol (Report.md)\n");
		await p.settle();
		alice.host.external.write("Notes.md", "alice's Notes.md\n");
		bob.host.external.write("notes.md", "bob's notes.md\n");
		await p.settle();
		alice.reconnect();
		bob.reconnect();
		await p.settle();
		const paths = (u: TestUser) => u.sync.index.list().map((e) => e.path).sort();
		assert.deepEqual(paths(alice), paths(bob));
		assert.deepEqual(paths(alice), paths(carol));
		const lower = paths(alice).map((x) => x.toLowerCase());
		assert.equal(new Set(lower).size, lower.length, "no two entries collide any more");
		assert.equal(paths(alice).length, 3);
		const texts = (u: TestUser) => [...u.tree()].map(([k, v]) => `${k}=${new TextDecoder().decode(v)}`).sort();
		assert.deepEqual(texts(alice), texts(carol), "case-sensitive clients hold identical trees");
		assert.ok(texts(carol).some((t) => t.includes("alice's Notes.md")));
		assert.ok(texts(carol).some((t) => t.includes("bob's notes.md")));
		assert.ok(texts(carol).some((t) => /conflict/.test(t)));
		assert.deepEqual(alice.log.of("error").concat(bob.log.of("error"), carol.log.of("error")), []);
	} finally {
		await p.close();
	}
});

test("a user's file that merely exists locally under another case is never silently overwritten", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "Notes.md": "alice's text\n" } });
		await p.settle();
		// bob's Windows-like vault already has notes.md with different text before he joins
		const bob = await p.addUser("bob", { files: { "notes.md": "bob's own text\n" } });
		await p.settle();
		const everything = [...bob.tree().values()].map((v) => new TextDecoder().decode(v)).join("|") + [...bob.backups()].map((b) => bob.host.text(b)).join("|");
		assert.ok(everything.includes("bob's own text"), "bob's text survives somewhere");
		assert.ok(everything.includes("alice's text"));
		assert.equal(alice.text("Notes.md"), "alice's text\n");
	} finally {
		await p.close();
	}
});
