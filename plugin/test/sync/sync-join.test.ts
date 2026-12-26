import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCanvasJson } from "../../../shared/canvas-data.ts";
import { canvasFileText, createTestProject, fakePng, sameBytesAll, textNode } from "../../src/core/testing/harness.ts";

test("joining with a copy of the same folder adopts identical files, keeps different ones losslessly and publishes extras", async () => {
	const p = createTestProject();
	try {
		const same = "# Same\n\nidentical on both sides\n";
		const board = canvasFileText({ nodes: [textNode("c1", "shared card"), textNode("c2", "second")], edges: [] });
		const alice = await p.addUser("alice", { role: "owner", files: { "same.md": same, "differs.md": "alice's version\n", "board.canvas": board, "pic.png": fakePng(1) } });
		await p.settle();
		const localBoard = canvasFileText({ nodes: [textNode("c1", "shared card"), textNode("mine", "only on bob's copy")], edges: [] });
		const bob = await p.addUser("bob", {
			files: { "same.md": same, "differs.md": "bob's older copy\n", "board.canvas": localBoard, "pic.png": fakePng(1), "extra.md": "only bob has this\n" },
		});
		bob.host.resetCounts();
		await p.settle();
		assert.equal(bob.host.writesTo("same.md"), 0, "identical files are not rewritten");
		assert.equal(bob.host.writesTo("pic.png"), 0);
		assert.equal(bob.text("differs.md"), "alice's version\n", "the shared version wins on first contact");
		assert.ok(bob.backups().some((b) => bob.host.text(b) === "bob's older copy\n"), "bob's own version is kept in the backup folder");
		const merged = parseCanvasJson(bob.text("board.canvas") as string)!;
		assert.deepEqual(merged.nodes.map((n) => n.id).sort(), ["c1", "c2", "mine"], "canvases are combined, nothing is lost");
		assert.ok(bob.backups().some((b) => bob.host.text(b)?.includes("only on bob's copy")), "and bob's previous canvas file is kept");
		assert.equal(alice.text("extra.md"), "only bob has this\n");
		assert.deepEqual(parseCanvasJson(alice.text("board.canvas") as string)!.nodes.map((n) => n.id).sort(), ["c1", "c2", "mine"]);
		assert.equal(alice.sync.index.list().length, 5, "no duplicate entries for the files both had");
		assert.deepEqual(sameBytesAll(alice.tree(), bob.tree()), []);
	} finally {
		await p.close();
	}
});

test("two users who create the same path while apart end up with two files, nothing lost", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner" });
		const bob = await p.addUser("bob");
		await p.settle();
		alice.disconnect();
		bob.disconnect();
		alice.host.external.write("Ideas.md", "alice's ideas\n");
		bob.host.external.write("Ideas.md", "bob's ideas\n");
		await p.settle();
		alice.reconnect();
		bob.reconnect();
		await p.settle();
		assert.deepEqual(sameBytesAll(alice.tree(), bob.tree()), []);
		const texts = [...alice.tree().values()].map((v) => new TextDecoder().decode(v)).sort();
		assert.deepEqual(texts, ["alice's ideas\n", "bob's ideas\n"]);
		assert.equal(alice.sync.index.list().length, 2);
		assert.ok([...alice.tree().keys()].some((k) => /Ideas \(conflict \w+\)\.md/.test(k)));
	} finally {
		await p.close();
	}
});

test("empty files, empty canvases and Obsidian's initial `{}` canvas sync without write loops", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "empty.md": "", "fresh.canvas": "{}", "blank.canvas": "" } });
		const bob = await p.addUser("bob");
		await p.settle();
		assert.equal(bob.text("empty.md"), "");
		assert.deepEqual(parseCanvasJson(bob.text("fresh.canvas") as string), { nodes: [], edges: [] });
		assert.deepEqual(parseCanvasJson(bob.text("blank.canvas") as string), { nodes: [], edges: [] });
		for (const u of [alice, bob]) u.host.resetCounts();
		await p.clock.advance(125_000);
		await p.settle();
		assert.equal(alice.host.totalWrites() + bob.host.totalWrites(), 0);
		// typing into the empty note and the empty canvas works
		bob.host.external.write("empty.md", "first words\n");
		const canvas = parseCanvasJson(bob.text("fresh.canvas") as string)!;
		canvas.nodes.push(textNode("n", "first card"));
		bob.host.external.write("fresh.canvas", canvasFileText(canvas));
		await p.settle();
		assert.equal(alice.text("empty.md"), "first words\n");
		assert.equal(parseCanvasJson(alice.text("fresh.canvas") as string)!.nodes.length, 1);
	} finally {
		await p.close();
	}
});

test("moving a file out of the project folder deletes it for everybody, moving one in publishes it", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", rootPath: "Proj", files: { "a.md": "a\n", "b.md": "b\n" } });
		const bob = await p.addUser("bob");
		await p.settle();
		alice.host.external.rename("Proj/a.md", "Elsewhere/a.md");
		alice.host.external.write("Outside/c.md", "created outside, not shared\n");
		await p.settle();
		assert.equal(bob.text("a.md"), null);
		assert.ok(bob.host.trashed.some((t) => t.path === "a.md"));
		assert.equal(bob.text("c.md"), null);
		alice.host.external.rename("Outside/c.md", "Proj/c.md");
		await p.settle();
		assert.equal(bob.text("c.md"), "created outside, not shared\n");
		assert.equal(alice.host.text("Elsewhere/a.md"), "a\n", "the moved-out file is untouched");
		assert.ok([...alice.host.accessed].every((path) => path === "Proj" || path.startsWith("Proj/")), "paths outside the root are never read");
	} finally {
		await p.close();
	}
});

test("a one megabyte note takes a one line edit quickly and writes minimal CRDT updates", async () => {
	const p = createTestProject();
	try {
		const lines = Array.from({ length: 20000 }, (_, i) => `line ${i} of a long note with some words in it`);
		const alice = await p.addUser("alice", { role: "owner", files: { "big.md": lines.join("\n") + "\n" } });
		const bob = await p.addUser("bob");
		await p.settle();
		assert.equal(bob.text("big.md")?.length, alice.text("big.md")?.length);
		const before = p.net.stats.updateBytes;
		const started = performance.now();
		const edited = [...lines];
		edited[12000] = "line 12000 EDITED";
		alice.host.external.write("big.md", edited.join("\n") + "\n");
		await p.settle();
		const took = performance.now() - started;
		assert.equal(bob.text("big.md"), edited.join("\n") + "\n");
		assert.ok(p.net.stats.updateBytes - before < 2000, `a one-line edit sent ${p.net.stats.updateBytes - before} bytes`);
		assert.ok(took < 5000, `took ${took.toFixed(0)} ms`);
	} finally {
		await p.close();
	}
});
