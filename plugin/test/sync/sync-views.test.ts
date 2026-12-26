import { test } from "node:test";
import assert from "node:assert/strict";
import { exportCanvas, parseCanvasJson } from "../../../shared/canvas-data.ts";
import type { CanvasJson } from "../../../shared/canvas-data.ts";
import { canvasFileText, createTestProject, fakePng, fileNode, textNode } from "../../src/core/testing/harness.ts";
import type { CanvasChange } from "../../src/core/types.ts";

test("sync objects exist for synchronised files only", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "n.md": "x\n", "b.canvas": canvasFileText({ nodes: [], edges: [] }), "i.png": fakePng(1) } });
		await p.settle();
		assert.ok(alice.sync.markdown("n.md"));
		assert.ok(alice.sync.canvas("b.canvas"));
		assert.equal(alice.sync.markdown("b.canvas"), null);
		assert.equal(alice.sync.canvas("n.md"), null);
		assert.equal(alice.sync.markdown("i.png"), null, "blobs have no document");
		assert.equal(alice.sync.markdown("missing.md"), null);
		assert.equal(alice.sync.markdown("../outside.md"), null);
		assert.equal(alice.sync.markdown("n.md")!.path, "n.md");
		assert.equal(alice.sync.markdown("n.md")!.fileId, alice.sync.index.findByPath("n.md")!.id);
	} finally {
		await p.close();
	}
});

test("an editor owns the file: remote edits flow into the doc, the engine writes nothing, detaching reconciles", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "n.md": "line one\nline two\n" } });
		const bob = await p.addUser("bob");
		await p.settle();
		const md = bob.sync.markdown("n.md")!;
		const shown = await md.attachView("line one\nline two\n");
		assert.equal(shown, "line one\nline two\n");
		bob.host.resetCounts();
		alice.host.external.write("n.md", "line one\nline two\nline three from alice\n");
		await p.settle();
		assert.equal(md.ytext.toString(), "line one\nline two\nline three from alice\n", "the doc has the remote edit");
		assert.equal(bob.host.counts.writeText, 0, "the engine leaves the file to the editor");
		assert.equal(bob.text("n.md"), "line one\nline two\n");
		// the editor (y-codemirror) edits the doc and Obsidian saves the same text a moment later
		md.ytext.insert(0, "typed in bob's editor\n");
		bob.host.external.write("n.md", md.ytext.toString());
		await p.settle();
		assert.equal(alice.text("n.md"), "typed in bob's editor\nline one\nline two\nline three from alice\n", "local editor edits reach the other user");
		assert.equal(bob.host.counts.writeText, 0, "still no engine writes while owned");
		// more remote text arrives, then the editor closes before saving
		alice.host.external.write("n.md", alice.text("n.md") + "last line\n");
		await p.settle();
		md.detachView();
		await p.settle();
		assert.equal(bob.text("n.md"), alice.text("n.md"));
		assert.ok(bob.text("n.md")!.endsWith("last line\n"));
	} finally {
		await p.close();
	}
});

test("an external tool edits a note: merged when the engine owns the file, only noted while an editor owns it", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "n.md": "a\nb\nc\n" } });
		const bob = await p.addUser("bob");
		await p.settle();
		// not owned: git pull style change on bob's disk reaches alice
		bob.host.external.write("n.md", "a\nb changed by a tool\nc\n");
		await p.settle();
		assert.equal(alice.text("n.md"), "a\nb changed by a tool\nc\n");
		// owned: the tool's change is not applied by the engine (Obsidian reloads it into the editor, which then edits the doc)
		const md = bob.sync.markdown("n.md")!;
		await md.attachView(bob.text("n.md") as string);
		bob.host.external.write("n.md", "a\nb changed by a tool\nc\nappended by another tool\n");
		await p.settle();
		assert.equal(alice.text("n.md"), "a\nb changed by a tool\nc\n", "not published by the engine while the editor owns the file");
		// the editor takes the tool's text over (what Obsidian does when it notices the change)
		md.ytext.insert(md.ytext.length, "appended by another tool\n");
		await p.settle();
		assert.equal(alice.text("n.md"), "a\nb changed by a tool\nc\nappended by another tool\n");
		md.detachView();
		await p.settle();
		assert.equal(bob.text("n.md"), "a\nb changed by a tool\nc\nappended by another tool\n");
	} finally {
		await p.close();
	}
});

test("an open note takes in a write that is not the editor's own (links updated after a rename)", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "n.md": "intro\n![[sea.png]]\n" } });
		const bob = await p.addUser("bob");
		await p.settle();
		const md = alice.sync.markdown("n.md")!;
		md.trackViewWrites();
		await md.attachView(alice.text("n.md") as string);
		md.ytext.insert(0, "typed, saved by the editor\n");
		const saved = md.ytext.toString();
		md.noteViewWrite(saved);
		alice.host.external.write("n.md", saved);
		await p.settle();
		md.ytext.insert(md.ytext.length, "not saved yet\n");
		// Obsidian rewrites the link in the file; the editor has not heard of it
		alice.host.external.write("n.md", saved.replace("sea.png", "ocean.png"));
		await p.settle();
		const want = "typed, saved by the editor\nintro\n![[ocean.png]]\nnot saved yet\n";
		assert.equal(md.ytext.toString(), want, "the link and the unsaved typing are both there");
		assert.equal(bob.text("n.md"), want);
		// Obsidian then reloads the editor, which saves again: nothing is doubled and nothing comes back
		md.noteViewWrite(md.ytext.toString());
		alice.host.external.write("n.md", md.ytext.toString());
		await p.settle();
		md.noteViewWrite(saved);
		alice.host.external.write("n.md", saved); // an older write of the editor read back late
		await p.settle();
		assert.equal(md.ytext.toString(), want);
		md.detachView();
		await p.settle();
		assert.equal(alice.text("n.md"), want);
		assert.equal(bob.text("n.md"), want);
	} finally {
		await p.close();
	}
});

test("a canvas view attaches, saves, receives remote changes and edits card text live", async () => {
	const p = createTestProject();
	try {
		const board: CanvasJson = { nodes: [textNode("n1", "first card", 0, 0), textNode("n2", "second", 400, 0)], edges: [] };
		const alice = await p.addUser("alice", { role: "owner", files: { "b.canvas": canvasFileText(board) } });
		const bob = await p.addUser("bob");
		await p.settle();
		const canvas = bob.sync.canvas("b.canvas")!;
		const view = parseCanvasJson(bob.text("b.canvas") as string)!;
		assert.equal(await canvas.attachView(view), null, "the view already shows the merged canvas");
		const changes: CanvasChange[] = [];
		canvas.onChange((c) => changes.push(c));
		bob.host.resetCounts();
		// bob drags a card in the view and Obsidian saves the file itself
		view.nodes.find((n) => n.id === "n2")!.x = 640;
		assert.equal(canvas.applyViewData(view), true);
		bob.host.external.write("b.canvas", canvasFileText(view));
		await p.settle();
		assert.equal(parseCanvasJson(alice.text("b.canvas") as string)!.nodes.find((n) => n.id === "n2")!.x, 640);
		assert.equal(bob.host.counts.writeText, 0);
		assert.equal(changes.length, 0, "applyViewData is not echoed");
		// alice edits a card's text on disk: bob's view is told, with vault data
		const fromAlice = parseCanvasJson(alice.text("b.canvas") as string)!;
		fromAlice.nodes.find((n) => n.id === "n1")!.text = "first card, edited by alice";
		alice.host.external.write("b.canvas", canvasFileText(fromAlice));
		await p.settle();
		assert.ok(changes.length >= 1);
		const last = changes.at(-1)!;
		assert.equal(last.remote, true);
		assert.ok(last.nodeIds.includes("n1"));
		assert.equal(last.data.nodes.find((n) => n.id === "n1")?.text, "first card, edited by alice");
		assert.equal(canvas.textOf("n1").toString(), "first card, edited by alice");
		assert.equal(bob.host.counts.writeText, 0, "the view-owned file is not written by the engine");
		// live card editing through the shared Y.Text (what y-codemirror does) reaches alice's file
		const text = canvas.textOf("n1");
		text.insert(text.length, " + bob typing");
		await p.settle();
		assert.equal(parseCanvasJson(alice.text("b.canvas") as string)!.nodes.find((n) => n.id === "n1")!.text, "first card, edited by alice + bob typing");
		assert.equal(canvas.authorOf("n2")?.userId, "dev:bob");
		canvas.detachView();
		await p.settle();
		assert.equal(parseCanvasJson(bob.text("b.canvas") as string)!.nodes.find((n) => n.id === "n1")!.text, "first card, edited by alice + bob typing", "detaching writes what the view did not");
	} finally {
		await p.close();
	}
});

test("an open canvas takes in a write that is not the view's own (links updated after a rename)", async () => {
	const p = createTestProject();
	try {
		const board: CanvasJson = { nodes: [fileNode("img", "sea.png", 0, 0), textNode("t", "see [[sea]]", 500, 0)], edges: [] };
		const alice = await p.addUser("alice", { role: "owner", files: { "b.canvas": canvasFileText(board), "sea.png": fakePng(1) } });
		const bob = await p.addUser("bob");
		await p.settle();
		const canvas = alice.sync.canvas("b.canvas")!;
		canvas.trackViewWrites();
		const view = parseCanvasJson(alice.text("b.canvas") as string)!;
		await canvas.attachView(view);
		const changes: CanvasChange[] = [];
		canvas.onChange((c) => changes.push(c));
		// Obsidian renames the image and rewrites the canvas file itself: the view has not heard of it
		alice.host.external.rename("sea.png", "ocean.png");
		const rewritten = parseCanvasJson(alice.text("b.canvas") as string)!;
		rewritten.nodes.find((n) => n.id === "img")!.file = "ocean.png";
		rewritten.nodes.find((n) => n.id === "t")!.text = "see [[ocean]]";
		alice.host.external.write("b.canvas", canvasFileText(rewritten));
		await p.settle();
		const seen = () => parseCanvasJson(bob.text("b.canvas") as string)!.nodes;
		assert.equal(seen().find((n) => n.id === "img")!.file, "ocean.png", "the other user gets the new link");
		assert.equal(seen().find((n) => n.id === "t")!.text, "see [[ocean]]");
		assert.equal(changes.at(-1)!.data.nodes.find((n) => n.id === "img")!.file, "ocean.png", "and the open view is told");
		assert.ok(bob.bytes("ocean.png"));

		// the view's own writes, also one that arrives late, never take anything back
		const older = canvasFileText(rewritten);
		rewritten.nodes.find((n) => n.id === "t")!.x = 800;
		canvas.applyViewData(rewritten);
		canvas.noteViewWrite(older);
		canvas.noteViewWrite(canvasFileText(rewritten));
		alice.host.external.write("b.canvas", older);
		await p.settle();
		assert.equal(seen().find((n) => n.id === "t")!.x, 800);
		alice.host.external.write("b.canvas", canvasFileText(rewritten));
		await p.settle();
		assert.equal(seen().find((n) => n.id === "t")!.x, 800);
		canvas.detachView();
		await p.settle();
		assert.deepEqual(parseCanvasJson(alice.text("b.canvas") as string), parseCanvasJson(bob.text("b.canvas") as string));
	} finally {
		await p.close();
	}
});

test("two users editing 30 canvas cards at the same time converge to identical files", async () => {
	const p = createTestProject();
	try {
		const nodes = Array.from({ length: 30 }, (_, i) => textNode(`n${i}`, `card number ${i}`, (i % 6) * 300, Math.floor(i / 6) * 150));
		const alice = await p.addUser("alice", { role: "owner", files: { "b.canvas": canvasFileText({ nodes, edges: [] }) } });
		const bob = await p.addUser("bob");
		await p.settle();
		alice.disconnect();
		bob.disconnect();
		await p.settle();
		const a = parseCanvasJson(alice.text("b.canvas") as string)!;
		const b = parseCanvasJson(bob.text("b.canvas") as string)!;
		for (let i = 0; i < 30; i++) {
			if (i % 3 === 0) a.nodes.find((n) => n.id === `n${i}`)!.x += 17; // alice moves
			if (i % 3 === 1) b.nodes.find((n) => n.id === `n${i}`)!.text += " (bob)"; // bob edits text
			if (i % 3 === 2) {
				a.nodes.find((n) => n.id === `n${i}`)!.color = "2"; // both change different fields
				b.nodes.find((n) => n.id === `n${i}`)!.y += 5;
			}
		}
		a.nodes.push(textNode("only-alice", "added by alice", 2000, 0));
		b.nodes.push(textNode("only-bob", "added by bob", 2000, 300));
		b.nodes = b.nodes.filter((n) => n.id !== "n29"); // bob deletes an untouched-by-alice card... n29 is index 2 mod 3, alice recolored it
		alice.host.external.write("b.canvas", canvasFileText(a));
		bob.host.external.write("b.canvas", canvasFileText(b));
		await p.settle();
		alice.reconnect();
		bob.reconnect();
		await p.settle();
		const fa = parseCanvasJson(alice.text("b.canvas") as string)!;
		const fb = parseCanvasJson(bob.text("b.canvas") as string)!;
		assert.equal(alice.text("b.canvas"), bob.text("b.canvas"), "byte-identical files");
		assert.equal(fa.nodes.length, 31, "n29 survives (alice edited it), plus two new cards, minus nothing");
		assert.deepEqual(fa, fb);
		assert.equal(fa.nodes.find((n) => n.id === "n0")!.x, 17);
		assert.equal(fa.nodes.find((n) => n.id === "n1")!.text, "card number 1 (bob)");
		assert.equal(fa.nodes.find((n) => n.id === "n2")!.color, "2");
		assert.equal(fa.nodes.find((n) => n.id === "n2")!.y, 5);
		const docA = exportCanvas(alice.sync.canvas("b.canvas")!.ydoc);
		const docB = exportCanvas(bob.sync.canvas("b.canvas")!.ydoc);
		assert.deepEqual(docA, docB, "the shared docs are identical");
	} finally {
		await p.close();
	}
});

test("images next to cards: a file node whose image arrives later resolves, and a pasted image is shared", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner" });
		const bob = await p.addUser("bob", { rootPath: "Team/Board" });
		await p.settle();
		// Ctrl+V on alice's canvas: the image is written first, then the card
		alice.host.external.write("attachments/Pasted image 20261222.png", fakePng(77));
		alice.host.external.write("b.canvas", canvasFileText({ nodes: [fileNode("pic", "attachments/Pasted image 20261222.png", 0, 0)], edges: [] }));
		await p.settle();
		const node = parseCanvasJson(bob.text("b.canvas") as string)!.nodes[0];
		assert.equal(node.file, "Team/Board/attachments/Pasted image 20261222.png");
		assert.deepEqual([...(bob.host.bytes(node.file as string) as Uint8Array)], [...fakePng(77)]);
	} finally {
		await p.close();
	}
});
