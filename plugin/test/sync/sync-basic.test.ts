import { test } from "node:test";
import assert from "node:assert/strict";
import { canvasFileText, createTestProject, fakePng, fileNode, sameBytesAll, textNode } from "../../src/core/testing/harness.ts";
import { parseCanvasJson } from "../../../shared/canvas-data.ts";

const MD_A = "# Hello\n\nworld with ünïcode and emoji 😀\n";
const MD_B = "second note\r\nwith CRLF\r\n";

const quiet = async (p: ReturnType<typeof createTestProject>) => {
	await p.settle();
	for (const u of p.users.values()) u.host.resetCounts();
	const before = p.net.stats.updateBytes;
	await p.clock.advance(125_000); // two periodic safety rescans
	await p.settle();
	return { before, after: p.net.stats.updateBytes };
};

test("canvas file nodes resolve for users who mount the project at different folders", async () => {
	const p = createTestProject();
	try {
		const board = canvasFileText({ nodes: [textNode("n1", "card"), fileNode("f1", "attachments/pic.png", 300, 0)], edges: [] });
		await p.addUser("alice", { role: "owner", files: { "board.canvas": board, "attachments/pic.png": fakePng(7) } });
		await p.settle();
		const bob = await p.addUser("bob", { rootPath: "Shared/Proj" });
		const carol = await p.addUser("carol", { rootPath: "Other/Deep/Place" });
		await p.settle();
		for (const [user, root] of [[bob, "Shared/Proj"], [carol, "Other/Deep/Place"]] as const) {
			const data = parseCanvasJson(user.text("board.canvas") as string);
			const file = data?.nodes.find((n) => n.id === "f1")?.file;
			assert.equal(file, `${root}/attachments/pic.png`, `${user.name}: file node uses the local vault path`);
			assert.ok(user.host.has(file as string), `${user.name}: the referenced image exists`);
		}
		// bob adds a card that points at another image in his own vault form; alice sees the root-relative path
		const bobBoard = parseCanvasJson(bob.text("board.canvas") as string)!;
		bobBoard.nodes.push(fileNode("f2", "Shared/Proj/attachments/two.png", 0, 400));
		bob.host.external.write("Shared/Proj/attachments/two.png", fakePng(8));
		bob.host.external.write("Shared/Proj/board.canvas", canvasFileText(bobBoard));
		await p.settle();
		const alice = p.users.get("alice")!;
		const aliceBoard = parseCanvasJson(alice.text("board.canvas") as string)!;
		assert.equal(aliceBoard.nodes.find((n) => n.id === "f2")?.file, "attachments/two.png");
		const carolBoard = parseCanvasJson(carol.text("board.canvas") as string)!;
		assert.equal(carolBoard.nodes.find((n) => n.id === "f2")?.file, "Other/Deep/Place/attachments/two.png");
		assert.ok(carol.host.has("Other/Deep/Place/attachments/two.png"), "the new image reached carol too");
	} finally {
		await p.close();
	}
});

test("echo suppression: nothing is written or sent after the system is quiet", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "a.md": "alpha\n", "n/b.md": "beta\n", "x.canvas": canvasFileText({ nodes: [textNode("t", "text")], edges: [] }), "img.png": fakePng(2) } });
		const bob = await p.addUser("bob", { files: { "bob-local.md": "bob note\n" } });
		await p.settle();
		alice.host.external.write("a.md", "alpha changed\n");
		bob.host.external.write("n/b.md", "beta changed by bob\n");
		await p.settle();
		assert.equal(alice.text("n/b.md"), "beta changed by bob\n");
		assert.equal(bob.text("a.md"), "alpha changed\n");
		const { before, after } = await quiet(p);
		for (const u of p.users.values()) {
			assert.equal(u.host.totalWrites(), 0, `${u.name}: no writes after quiescence`);
			assert.equal(u.host.counts.rename + u.host.counts.remove, 0);
		}
		assert.equal(after, before, "no document updates are produced by rescans");
	} finally {
		await p.close();
	}
});

test("a project root at the vault root and at a nested folder behave the same", async () => {
	const p = createTestProject();
	try {
		const files = { "one.md": "1\n", "dir/two.md": "2\n" };
		const rootUser = await p.addUser("rooty", { role: "owner", files });
		await p.settle();
		const nested = await p.addUser("nesty", { rootPath: "A/B" });
		await p.settle();
		assert.equal(nested.host.text("A/B/dir/two.md"), "2\n");
		nested.host.external.write("A/B/three.md", "3\n");
		await p.settle();
		assert.equal(rootUser.text("three.md"), "3\n");
		assert.equal(rootUser.sync.owns("three.md"), true);
		assert.equal(nested.sync.owns("A/B/three.md"), true);
		assert.equal(nested.sync.owns("A/three.md"), false);
		assert.equal(nested.sync.owns("A/Bx/three.md"), false);
		assert.equal(nested.sync.toProjectPath("A/B/dir/two.md"), "dir/two.md");
		assert.equal(nested.sync.toProjectPath("elsewhere/x.md"), null);
		assert.ok([...nested.host.accessed].every((path) => path === "A/B" || path.startsWith("A/B/")), "the nested user never touched anything outside A/B");
	} finally {
		await p.close();
	}
});

test("restarting with the same store resumes without duplicating or losing files", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "a.md": "alpha\n", "b.md": "beta\n", "img.png": fakePng(3), "c.canvas": canvasFileText({ nodes: [textNode("t", "x")], edges: [] }) } });
		const bob = await p.addUser("bob");
		await p.settle();
		const idsBefore = alice.sync.index.list().map((e) => e.id).sort();
		await bob.stop();
		await bob.conn.stop();
		bob.host.external.write("a.md", "alpha edited while the app was closed\n");
		bob.host.external.delete("b.md");
		bob.host.seed("new-offline.md", "created while closed\n");
		alice.host.external.write("b.md", "beta edited by alice\n");
		await p.settle();
		await bob.restart();
		await p.settle();
		assert.deepEqual(alice.sync.index.list().filter((e) => e.path !== "new-offline.md").map((e) => e.id).sort(), idsBefore, "no duplicates, no losses");
		assert.equal(alice.text("a.md"), "alpha edited while the app was closed\n");
		assert.equal(alice.text("new-offline.md"), "created while closed\n");
		assert.equal(alice.sync.index.list().filter((e) => e.path === "a.md").length, 1);
		// bob deleted b.md while alice edited it: the edit wins and the file comes back for bob
		assert.equal(bob.text("b.md"), "beta edited by alice\n");
		assert.equal(alice.text("b.md"), "beta edited by alice\n");
		assert.deepEqual(sameBytesAll(alice.tree(), bob.tree()), []);
	} finally {
		await p.close();
	}
});

test("a large project (500 notes, 50 images) syncs with exactly one write per file", async () => {
	const p = createTestProject();
	try {
		const files: Record<string, string | Uint8Array> = {};
		for (let i = 0; i < 500; i++) files[`notes/${i % 10}/note-${i}.md`] = `# Note ${i}\n\n${"line of text\n".repeat(20)}`;
		for (let i = 0; i < 50; i++) files[`attachments/img-${i}.png`] = fakePng(100 + i, 500);
		const started = performance.now();
		const alice = await p.addUser("alice", { role: "owner", files });
		await p.settle();
		const published = performance.now() - started;
		assert.equal(alice.sync.index.list().length, 550);
		const bob = await p.addUser("bob");
		await p.settle();
		const total = performance.now() - started;
		assert.equal(bob.host.counts.writeText, 500);
		assert.equal(bob.host.counts.writeBinary, 50);
		assert.equal(alice.host.totalWrites(), 0, "the creator's files are never rewritten");
		assert.deepEqual(sameBytesAll(alice.tree(), bob.tree()), []);
		assert.ok(p.blobs.callsOf("put").length === 50, "each image uploaded once");
		assert.ok(p.blobs.peakConcurrency <= 3 + 1, `blob concurrency stays small (${p.blobs.peakConcurrency})`);
		console.log(`    550 files: published in ${Math.round(published)} ms, joined in ${Math.round(total - published)} ms`);
	} finally {
		await p.close();
	}
});

test("a project is created from an existing folder and a second user materialises everything", async () => {
	const p = createTestProject();
	try {
		const png = fakePng(1);
		const board = canvasFileText({ nodes: [textNode("n1", "hello card"), fileNode("f1", "attachments/pic.png", 300, 0)], edges: [] });
		const alice = await p.addUser("alice", {
			role: "owner",
			files: { "notes/a.md": MD_A, "b.md": MD_B, "attachments/pic.png": png, "board.canvas": board },
		});
		await p.settle();
		assert.equal(alice.sync.index.list().length, 4, "all four files are published");
		const bob = await p.addUser("bob");
		await p.settle();
		assert.equal(bob.text("notes/a.md"), MD_A);
		assert.equal(bob.text("b.md"), "second note\nwith CRLF\n", "the CRDT keeps LF");
		assert.deepEqual([...(bob.bytes("attachments/pic.png") as Uint8Array)], [...png]);
		const canvas = parseCanvasJson(bob.text("board.canvas") as string);
		assert.equal(canvas?.nodes.length, 2);
		assert.equal(canvas?.nodes.find((n) => n.id === "n1")?.text, "hello card");
		const a = alice.tree();
		a.set("b.md", new TextEncoder().encode("second note\nwith CRLF\n"));
		assert.deepEqual(sameBytesAll(a, bob.tree()), []);
		assert.deepEqual(alice.log.of("error"), []);
		assert.deepEqual(bob.log.of("error"), []);
	} finally {
		await p.close();
	}
});
