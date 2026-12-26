import { test } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { applyCanvasData, exportCanvas, parseCanvasJson } from "../../../shared/canvas-data.ts";
import type { CanvasJson } from "../../../shared/canvas-data.ts";
import { createCanvasSync } from "../../src/core/sync/canvas-sync.ts";
import { createUnitEnv } from "../../src/core/testing/fake-doc.ts";
import { canvasFileText, fileNode, textNode } from "../../src/core/testing/harness.ts";
import { ORIGIN_REMOTE } from "../../src/core/types.ts";
import type { CanvasChange } from "../../src/core/types.ts";

function setup(options: { synced?: boolean; writable?: boolean; rootPath?: string } = {}) {
	const unit = createUnitEnv({ ...(options.writable === undefined ? {} : { writable: options.writable }), ...(options.rootPath !== undefined ? { rootPath: options.rootPath } : {}) });
	const doc = unit.doc("c1", { synced: options.synced ?? true });
	const vaultPath = options.rootPath ? `${options.rootPath}/board.canvas` : "board.canvas";
	const ctl = createCanvasSync(unit.env, "c1", vaultPath);
	return { unit, doc, ctl, vaultPath };
}

async function finish(s: ReturnType<typeof setup>): Promise<void> {
	await s.ctl.core.dispose(false);
	s.unit.destroy();
}

const base: CanvasJson = {
	nodes: [textNode("n1", "one two three", 0, 0), textNode("n2", "second", 400, 0), fileNode("f1", "attachments/p.png", 0, 300)],
	edges: [{ id: "e1", fromNode: "n1", fromSide: "right", toNode: "n2", toSide: "left" }],
};

function seedDoc(s: ReturnType<typeof setup>, data: CanvasJson = base): void {
	applyCanvasData(s.doc.ydoc, data, "seed", { by: "dev:seed", now: 1 });
}

function remoteEdit(s: ReturnType<typeof setup>, change: (data: CanvasJson) => void): void {
	const remote = new Y.Doc();
	Y.applyUpdate(remote, Y.encodeStateAsUpdate(s.doc.ydoc));
	const data = exportCanvas(remote);
	change(data);
	applyCanvasData(remote, data, "remote-user", { by: "dev:remote", now: 2 });
	Y.applyUpdate(s.doc.ydoc, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(s.doc.ydoc)), ORIGIN_REMOTE);
}

test("materialise writes Obsidian-formatted JSON with vault paths and records the baseline", async () => {
	const s = setup({ rootPath: "Shared/Proj" });
	try {
		seedDoc(s);
		await s.ctl.materialise();
		const text = s.unit.host.text("Shared/Proj/board.canvas") as string;
		assert.ok(text.startsWith('{\n\t"nodes":[\n\t\t{'), "tabs and one object per line like Obsidian");
		const written = parseCanvasJson(text) as CanvasJson;
		assert.equal(written.nodes.find((n) => n.id === "f1")?.file, "Shared/Proj/attachments/p.png");
		assert.ok(s.unit.baselines.get("c1")?.text?.includes("attachments/p.png"));
		assert.ok(!s.unit.baselines.get("c1")?.text?.includes("Shared/Proj"), "baselines are root independent");
	} finally {
		await finish(s);
	}
});

test("a disk edit is merged into the doc; a remote change is written back", async () => {
	const s = setup();
	try {
		seedDoc(s);
		await s.ctl.materialise();
		const onDisk = parseCanvasJson(s.unit.host.text("board.canvas") as string) as CanvasJson;
		onDisk.nodes.find((n) => n.id === "n2")!.x = 999;
		onDisk.nodes.push(textNode("n3", "added on disk", 10, 10));
		s.unit.host.external.write("board.canvas", canvasFileText(onDisk));
		await s.ctl.core.sync("event");
		const doc = exportCanvas(s.doc.ydoc);
		assert.equal(doc.nodes.find((n) => n.id === "n2")?.x, 999);
		assert.equal(doc.nodes.find((n) => n.id === "n3")?.text, "added on disk");
		assert.equal(s.doc.ydoc.getMap("authors").get("n3") !== undefined, true, "authors map records the editor");
		assert.deepEqual((s.doc.ydoc.getMap("authors").get("n3") as { u: string }).u, "dev:alice");
		remoteEdit(s, (d) => {
			d.nodes.find((n) => n.id === "n1")!.color = "4";
		});
		await s.unit.clock.advance(600);
		await s.ctl.core.idle();
		const after = parseCanvasJson(s.unit.host.text("board.canvas") as string) as CanvasJson;
		assert.equal(after.nodes.find((n) => n.id === "n1")?.color, "4");
		assert.equal(after.nodes.find((n) => n.id === "n2")?.x, 999);
	} finally {
		await finish(s);
	}
});

test("concurrent move and recolor of one node both survive, card text merges per character", async () => {
	const s = setup();
	try {
		seedDoc(s);
		await s.ctl.materialise();
		const onDisk = parseCanvasJson(s.unit.host.text("board.canvas") as string) as CanvasJson;
		const n1 = onDisk.nodes.find((n) => n.id === "n1")!;
		n1.x = 123;
		n1.text = "ONE two three";
		s.unit.host.external.write("board.canvas", canvasFileText(onDisk));
		remoteEdit(s, (d) => {
			const node = d.nodes.find((n) => n.id === "n1")!;
			node.color = "5";
			node.text = "one two THREE";
		});
		await s.ctl.core.sync("event");
		const merged = exportCanvas(s.doc.ydoc).nodes.find((n) => n.id === "n1")!;
		assert.equal(merged.x, 123);
		assert.equal(merged.color, "5");
		assert.equal(merged.text, "ONE two THREE");
		const disk = (parseCanvasJson(s.unit.host.text("board.canvas") as string) as CanvasJson).nodes.find((n) => n.id === "n1")!;
		assert.deepEqual({ x: disk.x, color: disk.color, text: disk.text }, { x: 123, color: "5", text: "ONE two THREE" });
	} finally {
		await finish(s);
	}
});

test("delete versus edit: an edited card survives a deletion on the other side, an untouched one is deleted", async () => {
	const s = setup();
	try {
		seedDoc(s);
		await s.ctl.materialise();
		const onDisk = parseCanvasJson(s.unit.host.text("board.canvas") as string) as CanvasJson;
		onDisk.nodes = onDisk.nodes.filter((n) => n.id !== "n1" && n.id !== "n2");
		onDisk.edges = [];
		s.unit.host.external.write("board.canvas", canvasFileText(onDisk));
		remoteEdit(s, (d) => {
			d.nodes.find((n) => n.id === "n1")!.text = "one two three, edited remotely";
		});
		await s.ctl.core.sync("event");
		const doc = exportCanvas(s.doc.ydoc);
		assert.equal(doc.nodes.find((n) => n.id === "n1")?.text, "one two three, edited remotely", "edit beats delete");
		assert.equal(doc.nodes.some((n) => n.id === "n2"), false, "unchanged card deleted on disk is deleted");
		assert.equal(doc.edges.length, 0);
	} finally {
		await finish(s);
	}
});

test("first contact combines both canvases and keeps the previous local file", async () => {
	const s = setup();
	try {
		seedDoc(s);
		const local: CanvasJson = { nodes: [textNode("n1", "LOCAL version of the shared id"), textNode("loc", "only local", 5, 5)], edges: [] };
		s.unit.host.seed("board.canvas", canvasFileText(local));
		await s.ctl.materialise();
		const doc = exportCanvas(s.doc.ydoc);
		assert.equal(doc.nodes.find((n) => n.id === "n1")?.text, "one two three", "the shared version wins for ids both have");
		assert.equal(doc.nodes.find((n) => n.id === "loc")?.text, "only local", "local-only cards are added, never lost");
		assert.equal(doc.nodes.some((n) => n.id === "n2"), true);
		assert.equal([...s.unit.backups.values()].length, 1);
		assert.ok(String([...s.unit.backups.values()][0]).includes("LOCAL version"));
		const disk = parseCanvasJson(s.unit.host.text("board.canvas") as string) as CanvasJson;
		assert.equal(disk.nodes.length, doc.nodes.length);
	} finally {
		await finish(s);
	}
});

test("invalid JSON on disk is reported and never overwritten or imported", async () => {
	const s = setup();
	try {
		seedDoc(s);
		await s.ctl.materialise();
		s.unit.host.external.write("board.canvas", "{ this is not json");
		await s.ctl.core.sync("event");
		assert.equal(s.unit.host.text("board.canvas"), "{ this is not json");
		assert.equal(exportCanvas(s.doc.ydoc).nodes.length, 3);
		assert.ok(s.unit.issues.some((i) => /not valid canvas JSON/.test(i.message)));
		assert.equal(s.unit.lastStatus("board.canvas"), "error");
		s.unit.host.external.write("board.canvas", canvasFileText(base));
		await s.ctl.core.sync("event");
		assert.equal(s.unit.lastStatus("board.canvas"), "synced");
	} finally {
		await finish(s);
	}
});

test("a viewer's local canvas edits are reverted with a backup", async () => {
	const s = setup({ writable: false });
	try {
		seedDoc(s);
		await s.ctl.materialise();
		const edited = parseCanvasJson(s.unit.host.text("board.canvas") as string) as CanvasJson;
		edited.nodes.push(textNode("sneaky", "viewer card"));
		s.unit.host.external.write("board.canvas", canvasFileText(edited));
		await s.ctl.core.sync("event");
		assert.equal(exportCanvas(s.doc.ydoc).nodes.some((n) => n.id === "sneaky"), false);
		assert.equal((parseCanvasJson(s.unit.host.text("board.canvas") as string) as CanvasJson).nodes.some((n) => n.id === "sneaky"), false);
		assert.ok([...s.unit.backups.values()].some((b) => String(b).includes("viewer card")));
		assert.equal(s.ctl.applyViewData({ nodes: [textNode("x", "y")], edges: [] }), false, "applyViewData is a no-op for viewers");
		assert.equal(exportCanvas(s.doc.ydoc).nodes.some((n) => n.id === "x"), false);
	} finally {
		await finish(s);
	}
});

test("attachView returns what the view must import; applyViewData publishes; remote changes reach onChange", async () => {
	const s = setup({ rootPath: "P" });
	try {
		seedDoc(s);
		await s.ctl.materialise();
		// the doc moved on (a remote card) while the view shows the older state (vault paths) plus one card of its own
		remoteEdit(s, (d) => {
			d.nodes.push(textNode("remote-early", "arrived before the view opened"));
		});
		const view: CanvasJson = s.ctl.exportData();
		view.nodes = view.nodes.filter((n) => n.id !== "remote-early");
		view.nodes.push(textNode("mine", "view only", 9, 9));
		const toImport = await s.ctl.attachView(view);
		assert.ok(toImport, "the view lacks a shared card and must import the merged data");
		assert.deepEqual(toImport!.nodes.map((n) => n.id).sort(), ["f1", "mine", "n1", "n2", "remote-early"]);
		assert.equal(toImport!.nodes.find((n) => n.id === "f1")?.file, "P/attachments/p.png", "vault paths for the view");
		assert.equal(exportCanvas(s.doc.ydoc).nodes.some((n) => n.id === "mine"), true, "view-only cards are kept");
		// a view that already shows everything gets null
		s.ctl.detachView();
		await s.ctl.core.idle();
		const again = await s.ctl.attachView(s.ctl.exportData());
		assert.equal(again, null);
		s.unit.host.resetCounts();

		const changes: CanvasChange[] = [];
		s.ctl.onChange((c) => changes.push(c));
		const next = s.ctl.exportData();
		next.nodes.find((n) => n.id === "n2")!.x = 777;
		assert.equal(s.ctl.applyViewData(next), true);
		assert.equal(s.ctl.applyViewData(next), false, "same data again changes nothing");
		await Promise.resolve();
		assert.equal(changes.length, 0, "changes caused by applyViewData are not echoed to the view");
		remoteEdit(s, (d) => {
			d.nodes.push(textNode("remote-card", "new from far away"));
		});
		await Promise.resolve();
		assert.equal(changes.length, 1);
		assert.equal(changes[0].remote, true);
		assert.deepEqual(changes[0].nodeIds, ["remote-card"]);
		assert.ok(changes[0].data.nodes.some((n) => n.id === "remote-card"));
		await s.unit.clock.advance(5000);
		await s.ctl.core.idle();
		assert.equal(s.unit.host.counts.writeText, 0, "view-owned: the engine does not write the file");
	} finally {
		await finish(s);
	}
});

test("a view that has not imported a remote card yet cannot delete it by saving", async () => {
	const s = setup();
	try {
		seedDoc(s);
		await s.ctl.materialise();
		const known = s.ctl.exportData();
		await s.ctl.attachView(known);
		remoteEdit(s, (d) => {
			d.nodes.push(textNode("fresh", "arrived while the view saved"));
		});
		// the view saves its own (older) data before the binder imported "fresh"
		const saved = { nodes: known.nodes.map((n) => ({ ...n })), edges: known.edges };
		saved.nodes.find((n) => n.id === "n2")!.y = 50;
		assert.equal(s.ctl.applyViewData(saved), true);
		const doc = exportCanvas(s.doc.ydoc);
		assert.equal(doc.nodes.some((n) => n.id === "fresh"), true, "unknown to the view, therefore not deleted by it");
		assert.equal(doc.nodes.find((n) => n.id === "n2")?.y, 50);
		// but a card the view knew and removed is deleted
		const trimmed = { nodes: saved.nodes.filter((n) => n.id !== "n1"), edges: [] };
		assert.equal(s.ctl.applyViewData(trimmed), true);
		assert.equal(exportCanvas(s.doc.ydoc).nodes.some((n) => n.id === "n1"), false);
		assert.equal(exportCanvas(s.doc.ydoc).nodes.some((n) => n.id === "fresh"), true);
	} finally {
		await finish(s);
	}
});

test("textOf gives the shared Y.Text of a card and authorOf the last editor", async () => {
	const s = setup();
	try {
		seedDoc(s);
		await s.ctl.materialise();
		const text = s.ctl.textOf("n1");
		assert.equal(text.toString(), "one two three");
		assert.equal(s.ctl.authorOf("n1")?.userId, "dev:seed");
		assert.equal(s.ctl.authorOf("nope"), null);
		assert.equal(s.ctl.awareness, s.doc.handle.awareness);
	} finally {
		await finish(s);
	}
});
