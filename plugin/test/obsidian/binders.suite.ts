// The Obsidian-layer binders run against the REAL sync engine (loopback network) with a fake canvas and a fake editor.
// This file is bundled by binders.test.ts (obsidian module replaced by a stub) and executed there; it registers node:test tests.
import { describe, test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { formatCanvasData, parseCanvasJson, type CanvasJson } from "../../../shared/canvas-data.ts";
import { createTestProject, fakePng } from "../../src/core/testing/harness.ts";
import type { TestProject, TestUser } from "../../src/core/testing/harness.ts";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ySyncAnnotation, ySyncFacet } from "y-codemirror.next";
import { CanvasViewBinding, MarkdownBinder, MarkdownView, Notice, ObsidianHost, TFile, notices } from "./entry.ts";

// ---- fake environment -----------------------------------------------------------------------------------

(globalThis as unknown as { window: unknown }).window = {
	setTimeout: (fn: () => void, ms: number) => {
		const t = setTimeout(fn, ms);
		t.unref();
		return t;
	},
	clearTimeout,
	setInterval: (fn: () => void, ms: number) => {
		const t = setInterval(fn, ms);
		t.unref();
		return t;
	},
	clearInterval,
};

function fakeElement(): Record<string, unknown> {
	const el: Record<string, unknown> = {
		listeners: {} as Record<string, unknown[]>,
		addEventListener(type: string, fn: unknown) {
			const map = el.listeners as Record<string, unknown[]>;
			(map[type] ??= []).push(fn);
		},
		removeEventListener() {},
		createDiv() {
			return { style: { setProperty() {} }, remove() {} };
		},
		classList: { add() {}, remove() {} },
		style: { setProperty() {} },
	};
	return el;
}

interface FakeNodeData {
	id: string;
	type: string;
	x: number;
	y: number;
	width: number;
	height: number;
	text?: string;
	file?: string;
	color?: string;
}

class FakeNode {
	id: string;
	type: string;
	x: number;
	y: number;
	width: number;
	height: number;
	text: string;
	file?: string;
	color?: string;
	isEditing = false;
	nodeEl = fakeElement();
	setTextCalls = 0;
	private canvas: FakeCanvas;
	constructor(canvas: FakeCanvas, data: FakeNodeData) {
		this.canvas = canvas;
		this.id = data.id;
		this.type = data.type;
		this.x = data.x;
		this.y = data.y;
		this.width = data.width;
		this.height = data.height;
		this.text = data.text ?? "";
		this.file = data.file;
		this.color = data.color;
	}
	getData(): FakeNodeData {
		const d: FakeNodeData = { id: this.id, type: this.type, x: this.x, y: this.y, width: this.width, height: this.height };
		if (this.type === "text") d.text = this.text;
		if (this.file !== undefined) d.file = this.file;
		if (this.color !== undefined) d.color = this.color;
		return d;
	}
	setText(text: string): void {
		this.setTextCalls++;
		this.text = text;
		this.canvas.requestSave();
	}
	getBBox() {
		return { minX: this.x, minY: this.y, maxX: this.x + this.width, maxY: this.y + this.height };
	}
}

class FakeCanvas {
	nodes = new Map<string, FakeNode>();
	edges = new Map<string, Record<string, unknown>>();
	readonly = false;
	saves = 0;
	imports: CanvasJson[] = [];
	wrapperEl = fakeElement();
	canvasEl = fakeElement();
	getData(): CanvasJson {
		return { nodes: [...this.nodes.values()].map((n) => n.getData()) as never, edges: [...this.edges.values()].map((e) => ({ ...e })) as never };
	}
	setData(data: CanvasJson): void {
		for (const node of [...this.nodes.values()]) this.removeNode(node);
		this.edges.clear();
		for (const n of data.nodes) this.addNode(new FakeNode(this, n as never));
		for (const e of data.edges) this.edges.set(e.id, { ...e });
	}
	/** Id-preserving import, like Obsidian's: existing nodes are updated in place, missing ones removed, new ones added. */
	importData(data: CanvasJson): void {
		this.imports.push(JSON.parse(JSON.stringify(data)));
		const seen = new Set<string>();
		for (const n of data.nodes) {
			seen.add(n.id);
			const existing = this.nodes.get(n.id);
			if (existing) {
				existing.x = n.x;
				existing.y = n.y;
				existing.width = n.width;
				existing.height = n.height;
				existing.color = n.color as string | undefined;
				if (n.type === "text" && !existing.isEditing) existing.text = n.text as string;
				if (n.file !== undefined) existing.file = n.file as string;
			} else this.addNode(new FakeNode(this, n as never));
		}
		for (const node of [...this.nodes.values()]) if (!seen.has(node.id)) this.removeNode(node);
		this.edges.clear();
		for (const e of data.edges) this.edges.set(e.id, { ...e });
	}
	/** Obsidian's canvas history: a whole snapshot per save; undo goes back to the previous one. */
	history = {
		data: [] as CanvasJson[],
		current: -1,
		canUndo(): boolean {
			return this.current > 0;
		},
		canRedo(): boolean {
			return this.current < this.data.length - 1;
		},
	};
	buttons = { undo: false, redo: false };
	requestSave(): void {
		this.saves++;
		this.history.data.splice(this.history.current + 1);
		this.history.data.push(JSON.parse(JSON.stringify(this.getData())) as CanvasJson);
		this.history.current = this.history.data.length - 1;
		this.updateHistoryUI();
	}
	undo(): void {
		if (this.history.canUndo()) this.applyHistory(this.history.data[--this.history.current]);
	}
	redo(): void {
		if (this.history.canRedo()) this.applyHistory(this.history.data[++this.history.current]);
	}
	updateHistoryUI(): void {
		this.buttons = { undo: this.history.canUndo(), redo: this.history.canRedo() };
	}
	/** A click or the start of a drag on the canvas. */
	press(): void {
		for (const fn of (this.wrapperEl.listeners as Record<string, Array<() => void>>).pointerdown ?? []) fn();
	}
	markMoved(): void {}
	markDirty(): void {}
	setReadonly(readOnly: boolean): void {
		this.readonly = readOnly;
	}
	posFromEvt(e: { clientX: number; clientY: number }) {
		return { x: e.clientX, y: e.clientY };
	}
	applyHistory(data: CanvasJson): void {
		this.importData(data);
	}
	addNode(node: FakeNode): void {
		this.nodes.set(node.id, node);
	}
	removeNode(node: FakeNode): void {
		this.nodes.delete(node.id);
	}
}

// ---- scenario -------------------------------------------------------------------------------------------

const board = (prefix: string): CanvasJson => ({
	nodes: [
		{ id: "n1", type: "text", text: "one", x: 0, y: 0, width: 200, height: 60 },
		{ id: "n2", type: "text", text: "two", x: 300, y: 0, width: 200, height: 60 },
		{ id: "img", type: "file", file: `${prefix}attachments/pic.png`, x: 0, y: 200, width: 200, height: 150 },
	],
	edges: [{ id: "e1", fromNode: "n1", fromSide: "right", toNode: "n2", toSide: "left" }],
});

interface Rig {
	project: TestProject;
	alice: TestUser;
	bob: TestUser;
	canvas: FakeCanvas;
	view: { file: TFile; canvas: FakeCanvas; setViewData(data: string, clear: boolean): void; getViewType(): string };
	binding: InstanceType<typeof CanvasViewBinding>;
	trashed: string[];
	files: Map<string, TFile>;
	settings: { showCursors: boolean; canvasMode: string };
	deps: unknown;
	runtime: unknown;
	sync: unknown;
	refreshRequests: { count: number };
}

let rig: Rig | null = null;

async function makeRig(role: "editor" | "viewer" = "editor"): Promise<Rig> {
	const project = createTestProject();
	const alice = await project.addUser("alice", { rootPath: "P", files: { "board.canvas": formatCanvasData(board("P/")), "attachments/pic.png": fakePng(1) } });
	await project.settle();
	const bob = await project.addUser("bob", { rootPath: "Q", role });
	await project.settle();
	assert.ok(bob.host.has("Q/board.canvas"), "bob received the board");

	const canvas = new FakeCanvas();
	const view = {
		file: new TFile("Q/board.canvas"),
		canvas,
		getViewType: () => "canvas",
		setViewData(data: string, _clear: boolean) {
			canvas.setData(parseCanvasJson(data) as CanvasJson);
		},
	};
	view.setViewData(bob.text("board.canvas") as string, true); // Obsidian loaded the file before the plugin attached

	const trashed: string[] = [];
	const files = new Map<string, TFile>();
	const settings = { showCursors: false, canvasMode: "live" };
	const refreshRequests = { count: 0 };
	const sync = bob.sync.canvas("Q/board.canvas");
	assert.ok(sync, "the engine knows the canvas");
	const deps = {
		app: {
			vault: {
				cachedRead: async (f: TFile) => bob.host.readText(f.path),
				getAbstractFileByPath: (p: string) => files.get(p) ?? null,
			},
			metadataCache: { resolvedLinks: {} as Record<string, Record<string, number>> },
			fileManager: {
				trashFile: async (f: TFile) => {
					trashed.push(f.path);
					await bob.host.remove(f.path);
				},
			},
			workspace: {},
		},
		host: bob.host,
		log: bob.log,
		settings: () => settings,
		presenceUser: () => bob.user,
		runtimeForPath: () => null,
		requestRefresh: () => {
			refreshRequests.count++;
		},
	};
	const runtime = {
		link: { rootPath: "Q" },
		conn: { get role() { return bob.conn.role; }, roster: [], limits: null, onRoster: () => () => {} },
		onChange: () => () => {},
		sync: bob.sync,
	};
	const binding = new CanvasViewBinding(deps as never, runtime as never, view as never, sync as never);
	binding.install();
	rig = { project, alice, bob, canvas, view, binding, trashed, files, settings, deps, runtime, sync, refreshRequests };
	await project.settle();
	return rig;
}

afterEach(async () => {
	if (rig) {
		rig.binding.destroy();
		await rig.project.close();
		rig = null;
	}
});

function aliceBoard(r: Rig): CanvasJson {
	return parseCanvasJson(r.alice.text("board.canvas") as string) as CanvasJson;
}

describe("canvas binder with a fake canvas against the real engine", () => {
	test("the view takes ownership of the file: the engine stops writing it to disk while the view is open", async () => {
		const r = await makeRig();
		const before = r.bob.host.writesTo("Q/board.canvas");
		const board = aliceBoard(r);
		board.nodes.find((n) => n.id === "n1")!.text = "changed by alice";
		r.alice.host.external.write("P/board.canvas", formatCanvasData(board));
		await r.project.settle();
		assert.equal(r.bob.host.writesTo("Q/board.canvas"), before, "no engine write while the view owns the file");
		assert.equal(r.canvas.nodes.get("n1")!.text, "changed by alice", "the change reached the view instead");
	});

	/** Alice adds a card to the board; it reaches Bob's open canvas. */
	async function aliceAddsCard(r: Rig, id: string): Promise<void> {
		const board = aliceBoard(r);
		board.nodes.push({ id, type: "text", text: "from alice", x: 600, y: 0, width: 200, height: 60 });
		r.alice.host.external.write("P/board.canvas", formatCanvasData(board));
		await r.project.settle();
		assert.ok(r.canvas.nodes.has(id), "alice's card reached bob's canvas");
	}

	test("Ctrl+Z on a shared canvas takes back only this person's changes, never the others'", async () => {
		const r = await makeRig();
		r.canvas.press();
		r.canvas.nodes.get("n1")!.x = 777;
		r.canvas.requestSave();
		await r.project.settle();
		await aliceAddsCard(r, "a1");

		r.canvas.undo();
		await r.project.settle();
		assert.equal(r.canvas.nodes.get("n1")!.x, 0, "bob's move is taken back");
		assert.ok(r.canvas.nodes.has("a1"), "alice's card stays on bob's canvas");
		assert.equal(aliceBoard(r).nodes.find((n) => n.id === "n1")!.x, 0);
		assert.ok(aliceBoard(r).nodes.some((n) => n.id === "a1"), "and in alice's file");
		assert.equal(r.canvas.buttons.undo, false, "nothing of bob's is left to take back");
		assert.equal(r.canvas.buttons.redo, true);

		r.canvas.redo();
		await r.project.settle();
		assert.equal(r.canvas.nodes.get("n1")!.x, 777);
		assert.equal(aliceBoard(r).nodes.find((n) => n.id === "n1")!.x, 777);
		assert.ok(r.canvas.nodes.has("a1"));
	});

	test("what only arrived from the others is nothing to undo, and saving it does not throw away redo", async () => {
		const r = await makeRig();
		await aliceAddsCard(r, "a1");
		assert.equal(r.canvas.buttons.undo, false);
		r.canvas.undo();
		await r.project.settle();
		assert.ok(aliceBoard(r).nodes.some((n) => n.id === "a1"), "alice's card was not undone");

		r.canvas.press();
		r.canvas.nodes.get("n2")!.color = "3";
		r.canvas.requestSave();
		await r.project.settle();
		r.canvas.undo();
		await r.project.settle();
		r.canvas.requestSave(); // a save that changes nothing, as Obsidian does now and then
		await aliceAddsCard(r, "a2");
		assert.equal(r.canvas.buttons.redo, true, "redo survived");
		r.canvas.redo();
		await r.project.settle();
		assert.equal(aliceBoard(r).nodes.find((n) => n.id === "n2")!.color, "3");
		assert.ok(aliceBoard(r).nodes.some((n) => n.id === "a2"));
	});

	test("each press on the canvas is its own undo step, and removing the binding gives Obsidian's undo back", async () => {
		const r = await makeRig();
		r.canvas.press();
		r.canvas.nodes.get("n1")!.x = 50;
		r.canvas.requestSave();
		r.canvas.press();
		r.canvas.nodes.get("n2")!.x = 350;
		r.canvas.requestSave();
		await r.project.settle();
		r.canvas.undo();
		await r.project.settle();
		assert.equal(r.canvas.nodes.get("n2")!.x, 300, "the last step only");
		assert.equal(r.canvas.nodes.get("n1")!.x, 50);
		r.binding.destroy();
		assert.equal(Object.hasOwn(r.canvas, "undo"), false, "the canvas has its own undo again");
		r.canvas.history.current = 0;
		assert.equal(r.canvas.history.canUndo(), false, "and its own idea of what can be undone");
	});

	test("a viewer cannot change the canvas with Ctrl+Z", async () => {
		const r = await makeRig("viewer");
		r.canvas.nodes.get("n1")!.x = 5;
		r.canvas.requestSave();
		await aliceAddsCard(r, "a1");
		r.canvas.undo();
		await r.project.settle();
		assert.ok(r.canvas.nodes.has("a1"));
		assert.equal(aliceBoard(r).nodes.find((n) => n.id === "n1")!.x, 0, "nothing was published");
	});

	test("a colour taken off a card disappears for the others too, and their next save does not bring it back", async () => {
		const r = await makeRig();
		const painted = aliceBoard(r);
		painted.nodes.find((n) => n.id === "n1")!.color = "3";
		r.alice.host.external.write("P/board.canvas", formatCanvasData(painted));
		await r.project.settle();
		assert.equal(r.canvas.nodes.get("n1")!.color, "3");

		const plain = aliceBoard(r);
		delete plain.nodes.find((n) => n.id === "n1")!.color;
		r.alice.host.external.write("P/board.canvas", formatCanvasData(plain));
		await r.project.settle();
		assert.equal(r.canvas.nodes.get("n1")!.color, undefined, "bob's card lost the colour as well");

		r.canvas.requestSave();
		await r.project.settle();
		assert.equal(aliceBoard(r).nodes.find((n) => n.id === "n1")!.color, undefined);
	});

	test("a save in the view reaches the other person's file", async () => {
		const r = await makeRig();
		r.canvas.nodes.get("n1")!.x = 777;
		r.canvas.nodes.get("n1")!.color = "4";
		r.canvas.requestSave();
		await r.project.settle();
		const n1 = aliceBoard(r).nodes.find((n) => n.id === "n1")!;
		assert.equal(n1.x, 777);
		assert.equal(n1.color, "4");
	});

	test("somebody typing in a card updates only that card (no full re-import), a move re-imports and re-points nodes", async () => {
		const r = await makeRig();
		const importsBefore = r.canvas.imports.length;
		const typed = aliceBoard(r);
		typed.nodes.find((n) => n.id === "n2")!.text = "two, typed by alice";
		r.alice.host.external.write("P/board.canvas", formatCanvasData(typed));
		await r.project.settle();
		assert.equal(r.canvas.nodes.get("n2")!.text, "two, typed by alice");
		assert.ok(r.canvas.nodes.get("n2")!.setTextCalls >= 1, "the card was updated through setText");
		assert.equal(r.canvas.imports.length, importsBefore, "a text-only change must not rebuild the canvas");

		const moved = aliceBoard(r);
		moved.nodes.find((n) => n.id === "n1")!.x = 999;
		r.alice.host.external.write("P/board.canvas", formatCanvasData(moved));
		await r.project.settle();
		assert.equal(r.canvas.nodes.get("n1")!.x, 999);
		assert.ok(r.canvas.imports.length > importsBefore, "a geometry change goes through importData");
		assert.equal(r.canvas.nodes.get("img")!.file, "Q/attachments/pic.png", "the image path stays in bob's folder");
	});

	test("a card whose editor is open is not overwritten by a remote change", async () => {
		const r = await makeRig();
		const node = r.canvas.nodes.get("n1")!;
		node.isEditing = true;
		const typed = aliceBoard(r);
		typed.nodes.find((n) => n.id === "n1")!.text = "remote text";
		r.alice.host.external.write("P/board.canvas", formatCanvasData(typed));
		await r.project.settle();
		assert.equal(node.setTextCalls, 0, "setText would replace what the person is typing");
		assert.equal(node.text, "remote text", "the node's own buffer follows the shared value");
	});

	test("a viewer's canvas is forced read-only and stays so", async () => {
		const r = await makeRig("viewer");
		assert.equal(r.canvas.readonly, true);
		r.canvas.setReadonly(false);
		assert.equal(r.canvas.readonly, true, "Obsidian cannot unlock it");
		r.canvas.nodes.get("n1")!.x = 5;
		r.canvas.requestSave();
		await r.project.settle();
		assert.notEqual(aliceBoard(r).nodes.find((n) => n.id === "n1")!.x, 5, "a viewer's change is never published");
	});

	test("an image pasted outside the shared folder is copied into attachments, the card is re-pointed, and the fresh paste is trashed", async () => {
		const r = await makeRig();
		const name = "Pasted image 20261222120000.png";
		const bytes = fakePng(42, 400);
		r.bob.host.seed(name, bytes);
		r.files.set(name, new TFile(name, Date.now()));
		r.canvas.addNode(new FakeNode(r.canvas, { id: "pasted", type: "file", file: name, x: 50, y: 400, width: 300, height: 200 }));
		r.canvas.requestSave();
		await r.project.settle();
		await new Promise((resolve) => setTimeout(resolve, 50));
		await r.project.settle();
		assert.equal(r.canvas.nodes.get("pasted")!.file, `Q/attachments/${name}`, "the card points inside the shared folder now");
		assert.ok(r.bob.host.has(`Q/attachments/${name}`));
		assert.deepEqual([...(r.bob.host.bytes(`Q/attachments/${name}`) as Uint8Array)], [...bytes]);
		assert.deepEqual(r.trashed, [name], "the original paste was moved away");
		assert.ok(r.alice.host.has(`P/attachments/${name}`), "the other person receives the image");
		const mine = aliceBoard(r).nodes.find((n) => n.id === "pasted");
		assert.equal(mine?.file, `P/attachments/${name}`);
	});

	test("an outside file that other notes also use is copied but not trashed; unsupported files are refused with a notice", async () => {
		const r = await makeRig();
		const shared = "Pasted image 20261222120001.png";
		r.bob.host.seed(shared, fakePng(43));
		r.files.set(shared, new TFile(shared, Date.now()));
		(r.binding as unknown as { deps: { app: { metadataCache: { resolvedLinks: Record<string, Record<string, number>> } } } }).deps.app.metadataCache.resolvedLinks["Notes/other.md"] = { [shared]: 1 };
		const exe = "evil.png";
		r.bob.host.seed(exe, new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0, 1, 2, 3]));
		r.files.set(exe, new TFile(exe, Date.now()));
		r.canvas.addNode(new FakeNode(r.canvas, { id: "a", type: "file", file: shared, x: 0, y: 500, width: 100, height: 100 }));
		r.canvas.addNode(new FakeNode(r.canvas, { id: "b", type: "file", file: exe, x: 200, y: 500, width: 100, height: 100 }));
		const noticesBefore = notices.length;
		r.canvas.requestSave();
		await r.project.settle();
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(r.canvas.nodes.get("a")!.file, `Q/attachments/${shared}`);
		assert.deepEqual(r.trashed, [], "a file that something else links to is never moved away");
		assert.equal(r.canvas.nodes.get("b")!.file, exe, "an unsupported file stays where it was");
		assert.ok(notices.length > noticesBefore, "the person is told that it cannot be shared");
		assert.ok(!r.bob.host.has("Q/attachments/evil.png"));
	});

	test("destroying the binding removes every patch and hands the file back to the engine", async () => {
		const r = await makeRig();
		r.binding.destroy();
		const savesBefore = r.canvas.saves;
		r.canvas.nodes.get("n1")!.x = 4242;
		r.canvas.requestSave();
		assert.equal(r.canvas.saves, savesBefore + 1, "the original requestSave still works");
		await r.project.settle();
		assert.notEqual(aliceBoard(r).nodes.find((n) => n.id === "n1")!.x, 4242, "no hook pushes the view any more");
		const board = aliceBoard(r);
		board.nodes.find((n) => n.id === "n2")!.text = "engine writes again";
		r.alice.host.external.write("P/board.canvas", formatCanvasData(board));
		await r.project.settle();
		assert.ok((parseCanvasJson(r.bob.text("board.canvas") as string)!.nodes.find((n) => n.id === "n2")!.text ?? "").includes("engine writes again"), "after detaching, the engine updates bob's file again");
	});
});


describe("canvas binder: views that are reused or shared", () => {
	test("when the pane is given another canvas the binding stops touching the shared one", async () => {
		const r = await makeRig();
		const requestsBefore = r.refreshRequests.count;
		// Obsidian loads the next file into the SAME view object: the file pointer moves first, then setViewData(data, true).
		(r.view as { file: TFile }).file = new TFile("Private/secret.canvas");
		const secret: CanvasJson = { nodes: [{ id: "s1", type: "text", text: "private thing", x: 0, y: 0, width: 100, height: 50 }], edges: [] };
		r.view.setViewData(formatCanvasData(secret), true);
		r.canvas.requestSave();
		await r.project.settle();
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.ok(!aliceBoard(r).nodes.some((n) => n.id === "s1"), "the other canvas never reached the other participant");
		assert.ok(!(r.sync as { exportData(): CanvasJson }).exportData().nodes.some((n: { id: string }) => n.id === "s1"), "nor the shared document");
		assert.ok(r.refreshRequests.count > requestsBefore, "the binder was asked to re-evaluate the view at once");
	});

	test("two views of one canvas: closing one does not hand the file back while the other is open", async () => {
		const r = await makeRig();
		const canvas2 = new FakeCanvas();
		const view2 = {
			file: new TFile("Q/board.canvas"),
			canvas: canvas2,
			getViewType: () => "canvas",
			setViewData(data: string, _clear: boolean) {
				canvas2.setData(parseCanvasJson(data) as CanvasJson);
			},
		};
		view2.setViewData(r.bob.text("board.canvas") as string, true);
		const second = new CanvasViewBinding(r.deps as never, r.runtime as never, view2 as never, r.sync as never);
		second.install();
		await r.project.settle();

		r.binding.destroy(); // one pane closes
		const writes = r.bob.host.writesTo("Q/board.canvas");
		const edited = aliceBoard(r);
		edited.nodes.find((n) => n.id === "n1")!.text = "edited while one pane is still open";
		r.alice.host.external.write("P/board.canvas", formatCanvasData(edited));
		await r.project.settle();
		assert.equal(r.bob.host.writesTo("Q/board.canvas"), writes, "the file still belongs to the open view");
		assert.equal(canvas2.nodes.get("n1")!.text, "edited while one pane is still open", "the open view keeps receiving changes");

		second.destroy(); // the last pane closes
		const again = aliceBoard(r);
		again.nodes.find((n) => n.id === "n1")!.text = "after the last pane closed";
		r.alice.host.external.write("P/board.canvas", formatCanvasData(again));
		await r.project.settle();
		assert.ok((parseCanvasJson(r.bob.text("board.canvas") as string)!.nodes.find((n) => n.id === "n1")!.text ?? "").includes("after the last pane closed"), "the engine writes again");
	});
});

describe("canvas binder: copying outside files is safe", () => {
	test("a card written by somebody else is never acted on, even when its path is a real fresh file here", async () => {
		const r = await makeRig();
		// Alice (another participant) makes a card that points at a file outside the project; bob happens to have a fresh file of that name.
		const secret = "Private/passport.png";
		r.bob.host.seed(secret, fakePng(77));
		r.files.set(secret, new TFile(secret, Date.now()));
		const withCard = aliceBoard(r);
		withCard.nodes.push({ id: "bait", type: "file", file: secret, x: 0, y: 900, width: 100, height: 100 });
		r.alice.host.external.write("P/board.canvas", formatCanvasData(withCard));
		await r.project.settle();
		assert.ok(r.canvas.nodes.has("bait"), "the card arrived in the view");
		r.canvas.requestSave();
		r.canvas.requestSave();
		await r.project.settle();
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.ok(!r.bob.host.has("Q/attachments/passport.png"), "the local file was not copied into the project");
		assert.ok(!r.alice.host.has("P/attachments/passport.png"), "and was not published");
		assert.deepEqual(r.trashed, []);
	});

	test("old files are only gathered by the explicit command, and only for cards this person made", async () => {
		const r = await makeRig();
		const old = "Holiday photo.png";
		r.bob.host.seed(old, fakePng(55));
		r.files.set(old, new TFile(old, Date.now() - 60 * 60 * 1000)); // an hour old: not a paste
		r.canvas.addNode(new FakeNode(r.canvas, { id: "mine", type: "file", file: old, x: 0, y: 700, width: 100, height: 100 }));
		r.canvas.requestSave();
		await r.project.settle();
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.ok(!r.bob.host.has(`Q/attachments/${old}`), "an old file is not copied automatically");
		assert.equal(r.binding.countOutsideFiles(), 1);
		await r.binding.adoptAllOutsideFiles();
		await r.project.settle();
		await new Promise((resolve) => setTimeout(resolve, 30));
		await r.project.settle();
		assert.ok(r.bob.host.has(`Q/attachments/${old}`), "the command gathers it");
		assert.equal(r.canvas.nodes.get("mine")!.file, `Q/attachments/${old}`);
		assert.deepEqual(r.trashed, [], "an old file is never moved away");
	});

	test("a file card that arrives from the shared canvas is not a card made here: nothing is copied for it, whatever the shared authors map says", async () => {
		const r = await makeRig();
		const secret = "Pasted image 20261222140000.png";
		r.bob.host.seed(secret, fakePng(91));
		r.files.set(secret, new TFile(secret, Date.now())); // fresh, on this machine, and exactly the name the card asks for
		const withCard = aliceBoard(r);
		withCard.nodes.push({ id: "forged", type: "file", file: secret, x: 0, y: 950, width: 100, height: 100 });
		r.alice.host.external.write("P/board.canvas", formatCanvasData(withCard));
		await r.project.settle();
		assert.ok(r.canvas.nodes.has("forged"), "the card reached the view");
		// A card that was not made in this view never triggers a copy (the shared `authors` map can be written by any editor, so it is not evidence).
		r.canvas.requestSave();
		await r.project.settle();
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.ok(!r.bob.host.has("Q/attachments/" + secret), "nothing was copied into the project");
		assert.deepEqual(r.trashed, []);
		assert.deepEqual((r.binding as unknown as { listOutsideFiles(): string[] }).listOutsideFiles(), [], "and the command does not offer it either (the author is not recorded as this person)");
	});

	test("the explicit command lists exactly the files it would copy", async () => {
		const r = await makeRig();
		const old = "Old holiday photo.png";
		r.bob.host.seed(old, fakePng(66));
		r.files.set(old, new TFile(old, Date.now() - 3 * 60 * 60 * 1000));
		r.canvas.addNode(new FakeNode(r.canvas, { id: "mine2", type: "file", file: old, x: 0, y: 600, width: 100, height: 100 }));
		assert.deepEqual((r.binding as unknown as { listOutsideFiles(): string[] }).listOutsideFiles(), [old]);
		assert.equal(r.binding.countOutsideFiles(), 1);
	});

	test("a card that was only loaded with the file is not a card made here (loading is not pasting)", async () => {
		const r = await makeRig();
		const name = "Pasted image 20261222141500.png";
		r.bob.host.seed(name, fakePng(92));
		r.files.set(name, new TFile(name, Date.now()));
		// Obsidian loads a canvas that already has this card (a switch of files in the pane back to this canvas).
		const loaded: CanvasJson = { nodes: [{ id: "old-card", type: "file", file: name, x: 0, y: 0, width: 100, height: 100 }], edges: [] };
		r.view.setViewData(formatCanvasData(loaded), true);
		r.canvas.requestSave();
		await r.project.settle();
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.ok(!r.bob.host.has("Q/attachments/" + name), "loading a file never copies anything");
	});

	test("a file that cannot be shared is refused once, not on every save", async () => {
		const r = await makeRig();
		const exe = "Pasted image 20261222130000.png";
		r.bob.host.seed(exe, new Uint8Array([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0, 9, 9, 9]));
		r.files.set(exe, new TFile(exe, Date.now()));
		r.canvas.addNode(new FakeNode(r.canvas, { id: "bad", type: "file", file: exe, x: 0, y: 800, width: 100, height: 100 }));
		const before = notices.length;
		for (let i = 0; i < 5; i++) {
			r.canvas.requestSave();
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		await r.project.settle();
		assert.equal(notices.length - before, 1, "one notice, not one per save");
	});
});

// ---- markdown binder ------------------------------------------------------------------------------------

interface FakeCm {
	state: EditorState;
	dispatched: unknown[];
	dispatch(spec: unknown): void;
}

function makeCm(initial: string, extensions: Extension): FakeCm {
	const cm: FakeCm = {
		state: EditorState.create({ doc: initial, extensions }),
		dispatched: [],
		dispatch(spec) {
			cm.dispatched.push(spec);
			cm.state = cm.state.update(spec as never).state;
		},
	};
	return cm;
}

describe("markdown binder with a real editor state against the real engine", () => {
	async function mdRig(initialEditorText: string | null, role: "editor" | "viewer" = "editor", hostExtensions: Extension = []) {
		const project = createTestProject();
		const alice = await project.addUser("alice", { rootPath: "P", files: { "n.md": "alpha\nbeta\n", "other.md": "a completely different note\n" } });
		await project.settle();
		const bob = await project.addUser("bob", { rootPath: "Q", role });
		await project.settle();
		assert.equal(bob.text("n.md"), "alpha\nbeta\n");
		const file = new TFile("Q/n.md");
		let mounted = true;
		let mv: InstanceType<typeof MarkdownView> | null = null;
		const app = {
			workspace: {
				iterateAllLeaves(cb: (leaf: { view: unknown }) => void) {
					if (mounted && mv) cb({ view: mv });
				},
			},
			vault: { read: async (f: TFile) => bob.host.readText(f.path) },
		};
		const runtime = { sync: bob.sync, conn: { role: "editor" } };
		const refreshRequests = { count: 0 };
		const binder = new MarkdownBinder({
			app: app as never,
			log: bob.log,
			presenceUser: () => bob.user,
			runtimeForPath: () => runtime as never,
			requestRefresh: () => {
				refreshRequests.count++;
			},
		});
		// Obsidian's own extensions come first in the configuration, like in the real editor.
		const cm = makeCm(initialEditorText ?? "alpha\nbeta\n", [hostExtensions, binder.extension]);
		mv = new MarkdownView(file, cm);
		return { project, alice, bob, binder, cm, mv, file, refreshRequests, unmount: () => (mounted = false) };
	}

	test("opening a note attaches it, installs the live binding, and closing detaches and reconciles", async () => {
		const m = await mdRig(null);
		try {
			m.binder.refresh();
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 30));
			assert.ok(m.cm.state.facet(ySyncFacet), "the live binding is installed in the editor");

			// The owner edits on disk: the shared text follows, bob's disk is left to Obsidian while the editor owns the note.
			const writes = m.bob.host.writesTo("Q/n.md");
			m.alice.host.external.write("P/n.md", "ALPHA\nbeta\n");
			await m.project.settle();
			assert.equal(m.bob.sync.markdown("Q/n.md")!.ytext.toString(), "ALPHA\nbeta\n");
			assert.equal(m.bob.host.writesTo("Q/n.md"), writes, "no engine write while the editor owns the file");

			m.unmount(); // the tab was closed
			m.binder.refresh();
			await m.project.settle();
			assert.equal(m.bob.text("n.md"), "ALPHA\nbeta\n", "closing the editor hands the file back and the disk catches up");
			assert.ok(!m.cm.state.facet(ySyncFacet), "the live binding is removed from the editor");
		} finally {
			m.binder.destroyAll();
			await m.project.close();
		}
	});

	test("an editor that does not hold the file's text yet (the pane switched files, the load is pending) is not bound", async () => {
		const m = await mdRig("the previous note's text, still in the editor\n");
		try {
			m.binder.refresh();
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 30));
			assert.ok(!m.cm.state.facet(ySyncFacet), "no binding on a stale editor");
			assert.equal(m.bob.sync.markdown("Q/n.md")!.ytext.toString(), "alpha\nbeta\n", "the shared note was not touched");
			// The load completes: the next refresh binds.
			m.cm.dispatch({ changes: { from: 0, to: m.cm.state.doc.length, insert: "alpha\nbeta\n" } });
			m.binder.refresh();
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 30));
			assert.ok(m.cm.state.facet(ySyncFacet), "bound once the editor holds the file");
		} finally {
			m.binder.destroyAll();
			await m.project.close();
		}
	});

	test("navigating the pane to another note drops the binding inside the very transaction that loads it", async () => {
		const m = await mdRig(null);
		try {
			m.binder.refresh();
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 30));
			assert.ok(m.cm.state.facet(ySyncFacet));
			// Obsidian: view.file moves to the other note, then the new text replaces the document of the same editor.
			(m.mv as { file: TFile }).file = new TFile("Q/other.md");
			const tr = m.cm.state.update({ changes: { from: 0, to: m.cm.state.doc.length, insert: "a completely different note\n" } });
			assert.ok(tr.annotation(ySyncAnnotation) !== undefined, "tagged as the binding's own, so the mirror ignores it");
			assert.ok(!tr.state.facet(ySyncFacet), "the binding is gone in the resulting state");
			assert.equal(m.bob.sync.markdown("Q/n.md")!.ytext.toString(), "alpha\nbeta\n", "the shared note was not touched");
		} finally {
			m.binder.destroyAll();
			await m.project.close();
		}
	});

	test("an editor whose state Obsidian rebuilt from scratch (setState) loses the binding silently and is bound again at the next refresh", async () => {
		const m = await mdRig(null);
		try {
			m.binder.refresh();
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 30));
			assert.ok(m.cm.state.facet(ySyncFacet), "bound");
			const firstConf = m.cm.state.facet(ySyncFacet);

			// What Obsidian does when it (re)loads a file into the pane: a brand-new state, no transaction at all.
			m.cm.state = EditorState.create({ doc: m.cm.state.doc.toString(), extensions: m.binder.extension });
			assert.ok(!m.cm.state.facet(ySyncFacet), "the new state carries no binding");

			m.binder.refresh();
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 60));
			const again = m.cm.state.facet(ySyncFacet);
			assert.ok(again, "the binding is back");
			assert.equal(again.ytext, m.bob.sync.markdown("Q/n.md")!.ytext, "and it is for this note");
			assert.notEqual(again, firstConf, "a fresh binding, not the old record");

			// The note is still correctly owned: a remote edit reaches the editor through the live binding.
			m.alice.host.external.write("P/n.md", "alpha\nbeta\ngamma\n");
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 60));
			assert.equal(m.bob.sync.markdown("Q/n.md")!.ytext.toString(), "alpha\nbeta\ngamma\n");
		} finally {
			m.binder.destroyAll();
			await m.project.close();
		}
	});

	test("a viewer's editor is locked even though Obsidian's own configuration says the editor is writable", async () => {
		// Obsidian provides its own readOnly/editable values; the first provider wins, so the lock has to outrank them.
		const m = await mdRig(null, "viewer", [EditorState.readOnly.of(false), EditorView.editable.of(true)]);
		try {
			m.binder.refresh();
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 60));
			assert.ok(m.cm.state.facet(ySyncFacet), "bound");
			assert.equal(m.cm.state.readOnly, true, "the viewer cannot type");
			assert.equal(m.cm.state.facet(EditorView.editable), false);
		} finally {
			m.binder.destroyAll();
			await m.project.close();
		}
	});

	test("an editor's own read-only state is never overridden by the binding", async () => {
		const m = await mdRig(null, "editor", [EditorState.readOnly.of(true)]);
		try {
			m.binder.refresh();
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 60));
			assert.ok(m.cm.state.facet(ySyncFacet), "bound");
			assert.equal(m.cm.state.readOnly, true, "Obsidian's lock stays");
		} finally {
			m.binder.destroyAll();
			await m.project.close();
		}
	});

	test("Obsidian putting an older file text into the buffer (userEvent set) is never mirrored as typing: the binding steps aside and binds again through the merge", async () => {
		const m = await mdRig(null);
		try {
			m.binder.refresh();
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 40));
			assert.ok(m.cm.state.facet(ySyncFacet), "bound");

			// The shared text moves on (a remote edit reaches the editor through the binding) ...
			m.alice.host.external.write("P/n.md", "alpha\nbeta\nNEWEST\n");
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 40));
			const ytext = m.bob.sync.markdown("Q/n.md")!.ytext;
			assert.equal(ytext.toString(), "alpha\nbeta\nNEWEST\n");
			// (There is no DOM here, so yCollab's own plugin does not run: do what it does and bring the editor to the shared text.)
			m.cm.dispatch({ changes: { from: 0, to: m.cm.state.doc.length, insert: ytext.toString() }, annotations: ySyncAnnotation.of(m.cm.state.facet(ySyncFacet) as never) });
			assert.equal(m.cm.state.doc.toString(), "alpha\nbeta\nNEWEST\n");

			// ... then a reload of the OLDER saved file text arrives, the way Obsidian applies it: a minimal diff tagged "set".
			const older = "alpha\nbeta\n";
			const tr = m.cm.state.update({ changes: { from: 0, to: m.cm.state.doc.length, insert: older }, userEvent: "set" });
			assert.ok(tr.annotation(ySyncAnnotation) !== undefined, "tagged so the mirror ignores it");
			assert.ok(!tr.state.facet(ySyncFacet), "and the binding is removed in the same transaction");
			m.cm.state = tr.state;
			assert.equal(ytext.toString(), "alpha\nbeta\nNEWEST\n", "the shared text did not lose the newest line");

			// The editor reported the loss; the next refresh binds again and the newest text comes back into the editor.
			(m.binder as unknown as { onEditorUpdate(update: unknown): void }).onEditorUpdate({ docChanged: true, view: m.cm, state: m.cm.state });
			assert.equal(m.refreshRequests.count, 1, "a prompt refresh was requested");
			m.binder.refresh();
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 80));
			assert.ok(m.cm.state.facet(ySyncFacet), "bound again");
			assert.equal(m.cm.state.doc.toString(), "alpha\nbeta\nNEWEST\n", "the editor shows the newest text again");
			assert.equal(ytext.toString(), "alpha\nbeta\nNEWEST\n");
		} finally {
			m.binder.destroyAll();
			await m.project.close();
		}
	});

	test("a reload that changes nothing (userEvent set, identical text) is ignored and the binding stays", async () => {
		const m = await mdRig(null);
		try {
			m.binder.refresh();
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 40));
			const before = m.cm.state.facet(ySyncFacet);
			const text = m.cm.state.doc.toString();
			const tr = m.cm.state.update({ changes: { from: 0, to: 1, insert: text.slice(0, 1) }, userEvent: "set" });
			assert.ok(tr.annotation(ySyncAnnotation) !== undefined);
			assert.equal(tr.state.facet(ySyncFacet), before, "the binding is untouched");
			m.cm.state = tr.state;
			assert.equal(m.bob.sync.markdown("Q/n.md")!.ytext.toString(), "alpha\nbeta\n", "the shared text is not rewritten");
		} finally {
			m.binder.destroyAll();
			await m.project.close();
		}
	});

	test("a change of role flips the lock without rebuilding the live binding (undo keeps working, nothing leaks)", async () => {
		const m = await mdRig(null);
		try {
			m.binder.refresh();
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 40));
			const conf = m.cm.state.facet(ySyncFacet);
			assert.ok(conf);
			assert.equal(m.cm.state.readOnly, false);

			m.project.net.setRole("bob", "viewer");
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 40));
			assert.equal(m.cm.state.readOnly, true, "locked");
			assert.equal(m.cm.state.facet(ySyncFacet), conf, "the same live binding, not a new one");

			m.project.net.setRole("bob", "editor");
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 40));
			assert.equal(m.cm.state.readOnly, false, "unlocked again");
			assert.equal(m.cm.state.facet(ySyncFacet), conf, "still the same live binding");
		} finally {
			m.binder.destroyAll();
			await m.project.close();
		}
	});

	test("closing the editor clears the caret it published, so nobody sees a ghost", async () => {
		const m = await mdRig(null);
		try {
			m.binder.refresh();
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 40));
			const sync = m.bob.sync.markdown("Q/n.md")!;
			sync.awareness.setLocalStateField("cursor", { anchor: { tname: "contents", assoc: 0 }, head: { tname: "contents", assoc: 0 } });
			m.unmount();
			m.binder.refresh();
			await m.project.settle();
			assert.equal((sync.awareness.getLocalState() as { cursor?: unknown } | null)?.cursor ?? null, null);
		} finally {
			m.binder.destroyAll();
			await m.project.close();
		}
	});

	test("typing in the editor that is still bound passes through untouched", async () => {
		const m = await mdRig(null);
		try {
			m.binder.refresh();
			await m.project.settle();
			await new Promise((resolve) => setTimeout(resolve, 30));
			const tr = m.cm.state.update({ changes: { from: 0, insert: "typed " } });
			assert.equal(tr.annotation(ySyncAnnotation), undefined, "a normal edit is not tagged");
			assert.ok(tr.state.facet(ySyncFacet), "and keeps the binding");
		} finally {
			m.binder.destroyAll();
			await m.project.close();
		}
	});
});

// ---- the bridge to the real vault ---------------------------------------------------------------------------

/** Just enough of Obsidian's Vault and DataAdapter to check how ObsidianHost uses them. */
function fakeVaultApp() {
	const disk = new Map<string, string>();
	const folders = new Set<string>([""]);
	const indexed = new Map<string, TFile>();
	const calls: string[] = [];
	const parent = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
	const adapter = {
		exists: async (p: string) => disk.has(p) || folders.has(p),
		read: async (p: string) => {
			if (!disk.has(p)) throw new Error(`ENOENT ${p}`);
			return disk.get(p)!;
		},
		write: async (p: string, text: string) => {
			calls.push(`adapter.write ${p}`);
			if (!folders.has(parent(p))) throw new Error(`ENOENT folder ${parent(p)}`);
			disk.set(p, text);
		},
		mkdir: async (p: string) => {
			calls.push(`adapter.mkdir ${p}`);
			folders.add(p);
		},
		process: async (p: string, fn: (data: string) => string) => {
			calls.push(`adapter.process ${p}`);
			const next = fn(disk.get(p)!);
			disk.set(p, next);
			return next;
		},
		stat: async (p: string) => (disk.has(p) ? { type: "file", size: disk.get(p)!.length, mtime: 1 } : null),
	};
	const vault = {
		adapter,
		getAbstractFileByPath: (p: string) => indexed.get(p) ?? null,
		read: async (f: TFile) => disk.get(f.path)!,
		modify: async (f: TFile, text: string) => {
			calls.push(`vault.modify ${f.path}`);
			disk.set(f.path, text);
		},
		create: async (p: string, text: string) => {
			calls.push(`vault.create ${p}`);
			if (disk.has(p)) throw new Error("File already exists.");
			if (!folders.has(parent(p))) throw new Error(`ENOENT folder ${parent(p)}`);
			disk.set(p, text);
			const f = new TFile(p);
			indexed.set(p, f);
			return f;
		},
		createFolder: async (p: string) => {
			calls.push(`vault.createFolder ${p}`);
			if (folders.has(p)) throw new Error("Folder already exists.");
			folders.add(p);
		},
		process: async (f: TFile, fn: (data: string) => string) => {
			calls.push(`vault.process ${f.path}`);
			const next = fn(disk.get(f.path)!);
			disk.set(f.path, next);
			return next;
		},
	};
	const seed = (p: string, text: string, isIndexed = true) => {
		disk.set(p, text);
		for (let dir = parent(p); dir !== ""; dir = parent(dir)) folders.add(dir);
		if (isIndexed) indexed.set(p, new TFile(p));
	};
	return { app: { vault } as never, disk, folders, calls, seed };
}

describe("ObsidianHost against a fake vault", () => {
	test("writeTextIfUnchanged swaps only when the file still holds what the engine read (CRLF counts as LF)", async () => {
		const v = fakeVaultApp();
		const host = new ObsidianHost(v.app);
		v.seed("P/a.md", "line one\r\nline two\r\n");
		assert.equal(await host.writeTextIfUnchanged("P/a.md", "line one\nline two\n", "new text\n"), true);
		assert.equal(v.disk.get("P/a.md"), "new text\n");
		assert.ok(v.calls.includes("vault.process P/a.md"), "one atomic step inside Obsidian");

		// The user saved something else in the meantime: nothing is overwritten.
		v.seed("P/b.md", "what the user just typed\n");
		assert.equal(await host.writeTextIfUnchanged("P/b.md", "what the engine read\n", "engine text\n"), false);
		assert.equal(v.disk.get("P/b.md"), "what the user just typed\n");
	});

	test("writeTextIfUnchanged with null expects no file: creates it, and loses gracefully to a file that appeared", async () => {
		const v = fakeVaultApp();
		const host = new ObsidianHost(v.app);
		assert.equal(await host.writeTextIfUnchanged("P/sub/new.md", null, "hello\n"), true);
		assert.equal(v.disk.get("P/sub/new.md"), "hello\n");
		assert.ok(v.folders.has("P") && v.folders.has("P/sub"), "parent folders were made");
		assert.equal(await host.writeTextIfUnchanged("P/sub/new.md", null, "again\n"), false, "it exists now");
		assert.equal(v.disk.get("P/sub/new.md"), "hello\n");
		// A file that exists on disk but is not in the vault index yet counts as existing.
		v.seed("P/late.md", "from disk\n", false);
		assert.equal(await host.writeTextIfUnchanged("P/late.md", null, "x"), false);
		assert.equal(v.disk.get("P/late.md"), "from disk\n");
	});

	test("writeTextIfUnchanged for a file that is gone returns false instead of inventing it", async () => {
		const v = fakeVaultApp();
		const host = new ObsidianHost(v.app);
		assert.equal(await host.writeTextIfUnchanged("P/gone.md", "was here\n", "x"), false);
		assert.equal(v.disk.has("P/gone.md"), false);
	});

	test("a failure other than 'already exists' is reported, not mistaken for a conflict", async () => {
		const v = fakeVaultApp();
		const host = new ObsidianHost(v.app);
		(v.app as unknown as { vault: { create: () => Promise<never> } }).vault.create = async () => {
			throw new Error("disk full");
		};
		await assert.rejects(() => host.writeTextIfUnchanged("P/x.md", null, "x"), /disk full/);
	});

	test("hidden folders (the lossless backup folder) go straight to the disk adapter and are created there", async () => {
		const v = fakeVaultApp();
		const host = new ObsidianHost(v.app);
		v.seed("P/note.md", "text");
		await host.writeText("P/.canvoyage-backup/2026-note.md", "saved copy");
		assert.equal(v.disk.get("P/.canvoyage-backup/2026-note.md"), "saved copy");
		assert.ok(v.calls.includes("adapter.mkdir P/.canvoyage-backup"), "folder made on disk");
		assert.ok(!v.calls.some((c) => c.startsWith("vault.create") && c.includes(".canvoyage-backup")), "the vault index is not involved");
		assert.equal(await host.readText("P/.canvoyage-backup/2026-note.md"), "saved copy");
	});

	test("writeText creates missing folders and falls back to the adapter when the vault has not indexed the file yet", async () => {
		const v = fakeVaultApp();
		const host = new ObsidianHost(v.app);
		await host.writeText("A/B/c.md", "one");
		assert.equal(v.disk.get("A/B/c.md"), "one");
		await host.writeText("A/B/c.md", "two"); // now indexed: modify
		assert.equal(v.disk.get("A/B/c.md"), "two");
		assert.ok(v.calls.includes("vault.modify A/B/c.md"));
		v.seed("A/B/unindexed.md", "disk", false); // on disk, unknown to the vault index
		await host.writeText("A/B/unindexed.md", "overwritten");
		assert.equal(v.disk.get("A/B/unindexed.md"), "overwritten");
	});
});

void Notice;