// A smoke test of the three classes that need a browser: CanvasPresenceInput, CanvasPresenceOverlay and CanvasPresencePlugin.
// They run here against a hand-made DOM and canvas (fake-dom.ts) and real y-protocols Awareness instances, so what is checked is the wiring:
// the PresenceHost contract, the awareness field, the patched canvas methods, what is drawn for a peer, and that destroy() leaves nothing behind.
// It cannot say anything about Obsidian's own behavior. The code is bundled with esbuild first (the way the plugin is built), because
// Node cannot strip the parameter properties these classes use.
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { Awareness } from "y-protocols/awareness";
import type { CanvasView } from "../../src/vendor/relay/CanvasView.ts";
import { emptyCanvasPresence, readCanvasPresence, type CanvasPresenceState } from "../../src/vendor/relay/canvas-presence/types.ts";
import type { PresenceHost } from "../../src/vendor/relay/presence-host.ts";
import { closePeer, link, peer } from "./awareness-helpers.ts";
import {
	FakeEdge,
	FakeMutationObserver,
	FakeWindow,
	installDomGlobals,
	makeFakeCanvas,
	nodeEnd,
	type FakeCanvasParts,
	type FakeElement,
} from "./fake-dom.ts";
import { FakeTimeProvider } from "./fake-time.ts";

// The shapes this test uses of the bundled classes. They are described here instead of imported as types, because the
// classes use parameter properties and a type import would pull them into the erasable-syntax check (tsconfig.erasable.json).
interface PluginHandle {
	locateUser(userId: string): boolean;
	destroy(): void;
}
type PluginConstructor = new (
	view: CanvasView,
	host: PresenceHost,
	options: { resolveName: (user: { id?: string; name?: string } | undefined) => string },
) => PluginHandle;
/** What the overlay leaves on its surface for inspection (a subset of its DrawnCursor). */
interface DrawnCursor {
	clientId: number;
	label: string;
	color: string;
	shape: string;
	glyph: boolean;
	visible: boolean;
	x: number | null;
	y: number | null;
	sx: number | null;
	sy: number | null;
	alpha: number;
}

installDomGlobals();
const bundled = await build({
	stdin: {
		contents: [
			'export { CanvasPresencePlugin } from "./plugin/src/vendor/relay/canvas-presence/CanvasPresencePlugin.ts";',
			'export { Patcher, getPatcher } from "./plugin/src/vendor/relay/Patcher.ts";',
		].join("\n"),
		resolveDir: fileURLToPath(new URL("../../../", import.meta.url)),
		sourcefile: "presence-smoke-entry.ts",
		loader: "ts",
	},
	tsconfig: fileURLToPath(new URL("../../../tsconfig.json", import.meta.url)),
	alias: { obsidian: fileURLToPath(new URL("./obsidian-stub.ts", import.meta.url)) },
	bundle: true,
	write: false,
	format: "esm",
	platform: "node",
	target: "es2022",
	logLevel: "silent",
});
const code = bundled.outputFiles[0].text;
const { CanvasPresencePlugin, Patcher, getPatcher } = (await import(
	`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
)) as {
	CanvasPresencePlugin: PluginConstructor;
	Patcher: { destroy(): void };
	getPatcher(): { getCount(): number };
};

const USER_ANN = { id: "ann", name: "Ann", color: "#e03131", colorLight: "#e0313133" };
const USER_BOB = { id: "bob", name: "Bob", color: "#0a0", colorLight: "#0a03" };

/** The application side of the contract: what the Obsidian layer will implement once per open canvas. */
class TestHost implements PresenceHost {
	readonly path = "Board.canvas";
	readonly guid = "guid-1";
	readonly timeProvider: FakeTimeProvider;
	canPublishContent = true;
	awareness: Awareness | null;
	writers = new Set<string>(["bob"]);
	readyError: Error | null = null;
	private readonly connection = new Map<object, () => void>();
	private readonly own = new Set<() => void>();
	private readonly peers = new Set<() => void>();

	constructor(timeProvider: FakeTimeProvider, awareness: Awareness | null) {
		this.timeProvider = timeProvider;
		this.awareness = awareness;
	}
	getAwareness(): Awareness | null {
		return this.awareness;
	}
	subscribe(owner: object, callback: () => void): () => void {
		this.connection.set(owner, callback);
		return () => {
			this.connection.delete(owner);
		};
	}
	whenReady(): Promise<unknown> {
		return this.readyError ? Promise.reject(this.readyError) : Promise.resolve("ready");
	}
	canUserWriteContent(userId?: string): boolean {
		return userId !== undefined && this.writers.has(userId);
	}
	subscribeToPermissionChanges(callback: () => void): () => void {
		this.own.add(callback);
		return () => {
			this.own.delete(callback);
		};
	}
	subscribeToPeerPermissionChanges(callback: () => void): () => void {
		this.peers.add(callback);
		return () => {
			this.peers.delete(callback);
		};
	}
	/** The provider's state changed: what the callbacks given to subscribe() hear. */
	connectionChanged(): void {
		for (const callback of [...this.connection.values()]) callback();
	}
	/** Roles changed: what the permission subscribers hear. */
	permissionsChanged(): void {
		for (const callback of [...this.own, ...this.peers]) callback();
	}
	get subscriptions(): number {
		return this.connection.size + this.own.size + this.peers.size;
	}
}

interface RigOptions {
	/** Start without a connection: the host has no awareness yet. */
	disconnected?: boolean;
	readyError?: Error;
}

async function createRig(t: TestContext, options: RigOptions = {}) {
	Patcher.destroy();
	const time = new FakeTimeProvider();
	const win = new FakeWindow(() => time.now());
	const fake: FakeCanvasParts = makeFakeCanvas(win, [
		{ id: "n1", x: 100, y: 100, width: 120, height: 60 },
		{ id: "n2", x: 400, y: 200, width: 120, height: 60 },
	]);
	const n1 = fake.nodes.get("n1");
	const n2 = fake.nodes.get("n2");
	assert.ok(n1 && n2);
	// The canvas already holds one edge, which is where the overlay borrows Obsidian's edge class from.
	const existing = new FakeEdge(fake, "e0", nodeEnd(n1, "right"), nodeEnd(n2, "left"));
	fake.edges.set("e0", existing);

	const ann = peer();
	const bob = peer();
	link(ann.awareness, bob.awareness);
	link(bob.awareness, ann.awareness);
	ann.awareness.setLocalState({ user: USER_ANN });

	const host = new TestHost(time, options.disconnected ? null : ann.awareness);
	host.readyError = options.readyError ?? null;
	const view = { canvas: fake.canvas } as unknown as CanvasView;
	const plugin = new CanvasPresencePlugin(view, host, { resolveName: (user) => user?.name ?? "anonymous" });
	t.after(() => {
		plugin.destroy();
		Patcher.destroy();
		closePeer(ann);
		closePeer(bob);
	});

	const surface = fake.wrapperEl.children.find((child) => child.tagName === "canvas");
	assert.ok(surface, "the overlay lays its surface over the wrapper");
	const observer = FakeMutationObserver.instances.findLast((o) => o.observed === fake.canvasEl);
	assert.ok(observer, "the input watches the canvas element's classes");

	return {
		time,
		win,
		fake,
		n1,
		n2,
		existing,
		ann,
		bob,
		host,
		plugin,
		surface,
		observer,
		/** One tick of everything: timers first, then one animation frame. */
		step(ms = 16): void {
			time.advance(ms);
			win.frame();
		},
		drawn(): DrawnCursor[] {
			return (surface as unknown as { relayPresenceCursors?: DrawnCursor[] }).relayPresenceCursors ?? [];
		},
		/** The presence Ann has published, as a peer would read it. */
		published(): CanvasPresenceState | null {
			return readCanvasPresence(ann.awareness.getLocalState());
		},
		/** Bob (another viewer of the same canvas) publishes this presence. */
		bobSays(overrides: Partial<CanvasPresenceState> | null): void {
			bob.awareness.setLocalState(overrides === null ? { user: USER_BOB } : { user: USER_BOB, canvas: { ...emptyCanvasPresence(), ...overrides } });
		},
		/** The mouse moves over the canvas at this client position. */
		pointerMove(clientX: number, clientY: number, target: FakeElement = fake.wrapperEl): void {
			fake.wrapperEl.dispatch("pointermove", { pointerType: "mouse", clientX, clientY, buttons: 0, target, targetNode: null });
		},
	};
}

type Rig = Awaited<ReturnType<typeof createRig>>;

const sleepTick = () => new Promise<void>((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------------------------------
// What this viewer publishes
// ---------------------------------------------------------------------------------------------

test("attaching publishes the viewport and nothing else", async (t) => {
	const rig = await createRig(t);
	rig.step(0);
	const state = rig.published();
	assert.ok(state, "the presence field is on Ann's awareness state");
	assert.deepEqual(state.viewport, { minX: -400, minY: -300, maxX: 400, maxY: 300, scale: 1 });
	assert.equal(state.pointer, null);
	assert.deepEqual(state.selection, { nodes: [], edges: [] });
	assert.equal(state.interaction, null);
	assert.deepEqual(rig.ann.awareness.getLocalState()?.user, USER_ANN, "the profile is untouched");
});

test("the pointer is published in canvas space with the CSS cursor under it, and withdrawn when it leaves", async (t) => {
	const rig = await createRig(t);
	rig.fake.wrapperEl.cssCursor = "pointer";
	rig.pointerMove(500, 350);
	rig.step(30);
	assert.deepEqual(rig.published()?.pointer, { x: 100, y: 50, shape: "pointer" });

	rig.fake.wrapperEl.dispatch("pointerleave", { relatedTarget: null, clientX: 900, clientY: 350 });
	rig.step(30);
	assert.equal(rig.published()?.pointer, null);

	// A touch is not a pointer to share.
	rig.fake.wrapperEl.dispatch("pointermove", { pointerType: "touch", clientX: 10, clientY: 10, buttons: 0, target: rig.fake.wrapperEl, targetNode: null });
	rig.step(30);
	assert.equal(rig.published()?.pointer, null);
});

test("the pointer stays where it is on screen while the canvas pans under it", async (t) => {
	const rig = await createRig(t);
	rig.pointerMove(500, 350);
	rig.step(30);
	assert.deepEqual(rig.published()?.pointer, { x: 100, y: 50, shape: "default" });
	rig.fake.setViewport(50, 0, 1);
	rig.fake.canvas.markViewportChanged();
	rig.step(250);
	const state = rig.published();
	assert.deepEqual(state?.viewport, { minX: -150, minY: -150, maxX: 250, maxY: 150, scale: 2 });
	// Screen (500, 350) is 100 right of and 50 below the center; at scale 2 that is 50 and 25 canvas units from (50, 0).
	assert.deepEqual(state?.pointer, { x: 100, y: 25, shape: "default" });
	assert.ok(rig.fake.calls.includes("markViewportChanged"), "Obsidian's own method still ran");
});

test("a selection and a focus are read off the state classes Obsidian puts on elements", async (t) => {
	const rig = await createRig(t);
	rig.n1.nodeEl.classList.add("is-selected", "is-focused");
	rig.observer.trigger(rig.n1.nodeEl);
	await sleepTick();
	rig.step(100);
	assert.deepEqual(rig.published()?.selection, { nodes: ["n1"], edges: [] });
	assert.deepEqual(rig.published()?.focus, { kind: "node", id: "n1" });

	rig.existing.lineGroupEl.classList.add("is-selected");
	rig.observer.trigger(rig.existing.lineGroupEl);
	await sleepTick();
	rig.step(100);
	assert.deepEqual(rig.published()?.selection, { nodes: ["n1"], edges: ["e0"] });

	rig.n1.nodeEl.classList.remove("is-selected", "is-focused");
	rig.existing.lineGroupEl.classList.remove("is-selected");
	rig.observer.trigger(rig.n1.nodeEl, rig.existing.lineGroupEl);
	await sleepTick();
	rig.step(100);
	assert.deepEqual(rig.published()?.selection, { nodes: [], edges: [] });
	assert.equal(rig.published()?.focus, null);
});

test("a card being dragged is published with its live geometry and the pointer's offset in it", async (t) => {
	const rig = await createRig(t);
	rig.fake.canvas.setDragging(true);
	rig.n1.nodeEl.classList.add("is-dragging", "is-selected");
	rig.n1.x = 310.4;
	rig.n1.y = 220.6;
	rig.pointerMove(400 + 330, 300 + 240); // canvas (330, 240): 19.6 and 19.4 into the card
	await sleepTick();
	rig.step(60);
	const interaction = rig.published()?.interaction;
	assert.ok(interaction?.kind === "transform");
	assert.deepEqual(interaction.nodes, { n1: { x: 310, y: 221, width: 120, height: 60 } });
	assert.deepEqual(interaction.anchor, { node: "n1", dx: 20, dy: 19 });
	assert.ok(rig.fake.calls.includes("setDragging:true"));

	rig.fake.canvas.setDragging(false);
	rig.n1.nodeEl.classList.remove("is-dragging");
	await sleepTick(); // Obsidian's setDragging is patched; the input reads the items again in a microtask
	rig.step(60);
	assert.equal(rig.published()?.interaction, null, "dropping ends the gesture");
	assert.deepEqual(rig.published()?.selection, { nodes: ["n1"], edges: [] });
});

test("a connection being drawn is published once its far end is a placeholder that follows the pointer", async (t) => {
	const rig = await createRig(t);
	const placeholder = { id: "placeholder", x: 250.4, y: 120.6, width: 0, height: 0, getBBox: () => ({ minX: 250.4, minY: 120.6, maxX: 250.4, maxY: 120.6 }) };
	const pending = new FakeEdge(rig.fake, "pending", nodeEnd(rig.n1, "right"), { node: placeholder, side: "left" } as never);
	rig.fake.edges.set("pending", pending);
	rig.fake.canvasEl.classList.add("is-connecting");
	rig.observer.trigger(rig.fake.canvasEl);
	rig.step(120);
	const interaction = rig.published()?.interaction;
	assert.ok(interaction?.kind === "connect");
	assert.deepEqual(interaction.edge, { id: "pending", from: { kind: "node", node: "n1", side: "right" }, to: { kind: "point", x: 250, y: 121 } });
	assert.ok(rig.time.pending > 0, "the connection is sampled on a timer while it lasts");

	rig.fake.edges.delete("pending");
	rig.fake.canvasEl.classList.remove("is-connecting");
	rig.observer.trigger(rig.fake.canvasEl);
	rig.step(120);
	assert.equal(rig.published()?.interaction, null);
	// Only the viewport-settle and publish timers may remain; the connection's own interval is gone.
	rig.step(500);
	assert.equal(rig.time.pending, 0);
});

test("a viewer who may not edit publishes where they look but never an edit", async (t) => {
	const rig = await createRig(t);
	rig.host.canPublishContent = false;
	rig.host.permissionsChanged();
	rig.fake.canvas.setDragging(true);
	rig.n1.nodeEl.classList.add("is-dragging", "is-selected");
	rig.pointerMove(500, 350);
	await sleepTick();
	rig.step(60);
	const state = rig.published();
	assert.deepEqual(state?.pointer, { x: 100, y: 50, shape: "default" });
	assert.deepEqual(state?.selection, { nodes: ["n1"], edges: [] });
	assert.equal(state?.interaction, null);
});

// ---------------------------------------------------------------------------------------------
// What a peer's presence looks like here
// ---------------------------------------------------------------------------------------------

test("a peer's cursor, name, selection and viewport are drawn and applied, and gone when the peer leaves", async (t) => {
	const rig = await createRig(t);
	rig.bobSays({
		pointer: { x: 100, y: 50, shape: "pointer" },
		viewport: { minX: -500, minY: -200, maxX: 700, maxY: 400, scale: 1 },
		selection: { nodes: ["n1"], edges: [] },
	});
	rig.step(16);
	const [cursor] = rig.drawn();
	assert.equal(rig.drawn().length, 1);
	assert.equal(cursor.label, "Bob");
	assert.equal(cursor.color, "#0a0");
	assert.equal(cursor.shape, "pointer");
	assert.equal(cursor.visible, true);
	assert.deepEqual([cursor.x, cursor.y], [100, 50]);
	assert.deepEqual([cursor.sx, cursor.sy], [500, 350], "the wrapper's center is canvas (0, 0); one canvas unit is one pixel at zoom 0");
	assert.equal(cursor.glyph, true);
	const ctx = rig.surface.context;
	assert.ok(ctx?.calls.some(([name, args]) => name === "fillText" && args[0] === "Bob"), "the name label was drawn");
	assert.ok(ctx?.calls.some(([name]) => name === "stroke"), "the glyph was drawn");
	assert.ok(rig.n1.nodeEl.classList.contains("relay-peer-is-selected"));
	assert.equal(rig.n1.nodeEl.style.getPropertyValue("--relay-presence-color"), "#0a0");
	assert.ok(!rig.n2.nodeEl.classList.contains("relay-peer-is-selected"));

	rig.bob.awareness.setLocalState(null);
	rig.step(16);
	assert.deepEqual(rig.drawn(), []);
	assert.ok(!rig.n1.nodeEl.classList.contains("relay-peer-is-selected"));
	assert.equal(rig.n1.nodeEl.style.getPropertyValue("--relay-presence-color"), "");
	assert.equal(rig.time.pending, 0, "the peer's stale timer is gone with the peer");
});

test("a cursor that stops moving fades after thirty seconds and returns when it moves", async (t) => {
	const rig = await createRig(t);
	rig.bobSays({ pointer: { x: 10, y: 10, shape: "default" } });
	rig.step(16);
	assert.equal(rig.drawn()[0].alpha, 1);
	rig.time.advance(30_000);
	rig.win.frame();
	rig.time.advance(1_000);
	rig.win.frame();
	assert.equal(rig.drawn()[0].visible, false, "faded out");
	rig.bobSays({ pointer: { x: 20, y: 20, shape: "default" } });
	rig.step(16);
	assert.equal(rig.drawn()[0].visible, true);
	assert.equal(rig.drawn()[0].alpha, 1);
});

test("locateUser brings the view to the peer's viewport, and says no for someone with none", async (t) => {
	const rig = await createRig(t);
	rig.bobSays({ pointer: { x: 0, y: 0, shape: "default" }, viewport: { minX: -500, minY: -200, maxX: 700, maxY: 400, scale: 2 } });
	rig.step(16);
	assert.equal(rig.plugin.locateUser("bob"), true);
	assert.equal(rig.fake.zoomed.length, 1);
	assert.equal(rig.fake.zoomed[0].minX, -500);
	assert.equal(rig.fake.zoomed[0].maxY, 400);
	assert.equal(rig.plugin.locateUser("nobody"), false);
	rig.bobSays({ pointer: { x: 0, y: 0, shape: "default" } }); // no viewport now
	rig.step(16);
	assert.equal(rig.plugin.locateUser("bob"), false);
	assert.equal(rig.fake.zoomed.length, 1);
});

test("a writer's drag moves the local card element, is held after the drop, and is then handed back to Obsidian", async (t) => {
	const rig = await createRig(t);
	const drag = (x: number, y: number): Partial<CanvasPresenceState> => ({
		pointer: { x: x + 60, y: y + 30, shape: "grabbing" },
		selection: { nodes: ["n1"], edges: [] },
		interaction: { id: "g1", kind: "transform", nodes: { n1: { x, y, width: 120, height: 60 } }, anchor: { node: "n1", dx: 60, dy: 30 } },
	});
	rig.bobSays(drag(300, 400));
	assert.equal(rig.n1.nodeEl.style.transform, "translate(300px, 400px)");
	assert.equal(rig.n1.nodeEl.style.width, "120px");
	assert.equal(rig.n1.nodeEl.style.getPropertyValue("--canvas-node-width"), "120px");
	assert.ok(rig.n1.nodeEl.classList.contains("relay-peer-is-dragging"));
	rig.step(16);
	assert.deepEqual([rig.drawn()[0].x, rig.drawn()[0].y], [360, 430], "the cursor rides the card");

	rig.time.advance(50);
	rig.bobSays(drag(340, 420));
	rig.step(200);
	assert.equal(rig.n1.nodeEl.style.transform, "translate(340px, 420px)", "the card has played out to the newest sample");
	assert.deepEqual([rig.drawn()[0].x, rig.drawn()[0].y], [400, 450]);

	// The drop: the item stays selected but loses its geometry; the element holds its last place for the model to catch up.
	rig.bobSays({ pointer: { x: 400, y: 450, shape: "default" }, selection: { nodes: ["n1"], edges: [] } });
	rig.step(16);
	assert.ok(!rig.n1.nodeEl.classList.contains("relay-peer-is-dragging"));
	assert.equal(rig.n1.nodeEl.style.transform, "translate(340px, 420px)");
	assert.ok(!rig.fake.calls.includes("markMoved:n1"));
	rig.time.advance(1_500);
	assert.ok(rig.fake.calls.includes("markMoved:n1"), "after the hold Obsidian is asked to render the node from its model");
});

test("a peer without the right to edit cannot move cards on this screen until the right is granted", async (t) => {
	const rig = await createRig(t);
	rig.host.writers.delete("bob");
	const dragging: Partial<CanvasPresenceState> = {
		selection: { nodes: ["n1"], edges: [] },
		interaction: { id: "g1", kind: "transform", nodes: { n1: { x: 300, y: 400, width: 120, height: 60 } }, anchor: null },
	};
	rig.bobSays(dragging);
	rig.step(16);
	assert.ok(rig.n1.nodeEl.classList.contains("relay-peer-is-selected"), "where a reader looks is still shown");
	assert.ok(!rig.n1.nodeEl.classList.contains("relay-peer-is-dragging"));
	assert.equal(rig.n1.nodeEl.style.transform, "");

	rig.host.writers.add("bob");
	rig.host.permissionsChanged();
	rig.step(16);
	assert.equal(rig.n1.nodeEl.style.transform, "translate(300px, 400px)");
	assert.ok(rig.n1.nodeEl.classList.contains("relay-peer-is-dragging"));

	rig.host.writers.delete("bob");
	rig.host.permissionsChanged();
	rig.step(16);
	assert.ok(!rig.n1.nodeEl.classList.contains("relay-peer-is-dragging"));
	assert.ok(rig.fake.calls.includes("markMoved:n1"), "the card was handed back at once");
});

test("a connection a peer is drawing is rendered with Obsidian's own edge class, in the peer's color, and removed at the end", async (t) => {
	const rig = await createRig(t);
	const before = FakeEdge.instances.length;
	const connect = (x: number, y: number): Partial<CanvasPresenceState> => ({
		pointer: { x, y, shape: "crosshair" },
		interaction: {
			id: "g2",
			kind: "connect",
			edge: { from: { kind: "node", node: "n1", side: "right" }, to: { kind: "point", x, y } },
			anchor: { end: "to", dx: 2, dy: 3 },
		},
	});
	rig.bobSays(connect(300, 200));
	assert.equal(FakeEdge.instances.length, before + 1);
	const edge = FakeEdge.instances[before];
	assert.match(edge.id, /^relay-presence-\d+$/);
	assert.equal(edge.attached, true);
	assert.equal(edge.color, "#0a0");
	assert.ok(edge.lineGroupEl.classList.contains("relay-presence-edge"), "the pointer-events guard class is on the borrowed edge");
	assert.equal((edge.from.node as unknown as { id: string }).id, "n1");
	assert.equal(edge.from.end, "none");
	assert.equal(edge.to.end, "arrow");
	assert.equal(edge.to.side, "left");
	assert.equal(edge.to.node.x, 300);
	assert.ok(!rig.fake.edges.has(edge.id), "the borrowed edge never enters the canvas's own edge map");

	rig.time.advance(50);
	rig.bobSays(connect(340, 230));
	rig.step(200);
	assert.equal(edge.to.node.x, 340);
	assert.equal(edge.to.node.y, 230);
	assert.deepEqual([rig.drawn()[0].x, rig.drawn()[0].y], [342, 233], "the cursor rides the floating end");

	rig.bobSays({ pointer: { x: 340, y: 230, shape: "default" } });
	rig.step(16);
	assert.equal(edge.destroyed, true);
});

// ---------------------------------------------------------------------------------------------
// Connection, awareness and lifetime
// ---------------------------------------------------------------------------------------------

test("a profile reset drops the presence field and the plugin puts it back; no local state means silence", async (t) => {
	const rig = await createRig(t);
	rig.pointerMove(500, 350);
	rig.step(30);
	assert.ok(rig.published()?.pointer);

	// Taking the lock again resets the state to the bare profile.
	rig.ann.awareness.setLocalState({ user: USER_ANN });
	assert.ok(!("canvas" in (rig.ann.awareness.getLocalState() ?? {})));
	rig.step(30);
	assert.ok(rig.published(), "the field is back");
	assert.deepEqual(rig.published()?.pointer, { x: 100, y: 50, shape: "default" });

	// Without local state (the lock is not held) nothing is published, not even on movement.
	rig.ann.awareness.setLocalState(null);
	rig.pointerMove(600, 400);
	rig.step(100);
	assert.equal(rig.ann.awareness.getLocalState(), null);
	// Holding it again restores the presence.
	rig.ann.awareness.setLocalState({ user: USER_ANN });
	rig.step(100);
	assert.deepEqual(rig.published()?.pointer, { x: 200, y: 100, shape: "default" });
});

test("a connection that appears or is rebuilt later is picked up through the host's state callback", async (t) => {
	const rig = await createRig(t, { disconnected: true });
	rig.step(100);
	assert.equal(rig.published(), null, "nothing to publish into yet");
	assert.equal(rig.ann.awareness.getLocalState()?.canvas, undefined);

	rig.host.awareness = rig.ann.awareness;
	rig.host.connectionChanged();
	rig.step(100);
	assert.ok(rig.published(), "published once the awareness appeared");
	rig.bobSays({ pointer: { x: 5, y: 5, shape: "default" } });
	rig.step(16);
	assert.equal(rig.drawn().length, 1, "and the overlay follows the new awareness");

	// The provider is rebuilt: a second awareness instance replaces the first.
	const second = peer();
	t.after(() => closePeer(second));
	second.awareness.setLocalState({ user: USER_ANN });
	rig.host.awareness = second.awareness;
	rig.host.connectionChanged();
	rig.pointerMove(500, 350);
	rig.step(100);
	assert.deepEqual(readCanvasPresence(second.awareness.getLocalState())?.pointer, { x: 100, y: 50, shape: "default" });
	assert.equal(rig.drawn().length, 0, "the first awareness's peers are not carried over");
	assert.equal(rig.published()?.pointer, null, "the old awareness no longer receives updates");
});

test("a readiness promise that rejects is tolerated", async (t) => {
	const rig = await createRig(t, { readyError: new Error("not ready") });
	await sleepTick();
	await sleepTick();
	rig.step(50);
	assert.ok(rig.published(), "presence works regardless");
});

test("destroy withdraws the field and leaves no listener, timer, patch, element or subscription behind", async (t) => {
	const rig = await createRig(t);
	rig.pointerMove(500, 350);
	rig.fake.canvas.markViewportChanged();
	rig.bobSays({
		pointer: { x: 5, y: 5, shape: "default" },
		selection: { nodes: ["n1"], edges: [] },
		interaction: { id: "g", kind: "transform", nodes: { n1: { x: 1, y: 2, width: 120, height: 60 } }, anchor: null },
	});
	rig.step(50);
	assert.ok(rig.published());
	assert.ok(rig.fake.wrapperEl.listenerCount > 0 && rig.win.listenerCount > 0 && rig.win.document.listenerCount > 0);
	assert.ok(rig.host.subscriptions >= 3);
	assert.ok(getPatcher().getCount() >= 1);
	assert.notEqual(rig.fake.canvas.markMoved, rig.fake.originalMarkMoved, "the canvas's method is patched while attached");

	rig.plugin.destroy();
	assert.equal(readCanvasPresence(rig.ann.awareness.getLocalState()), null, "the field is withdrawn so peers drop this viewer at once");
	assert.deepEqual(rig.ann.awareness.getLocalState()?.user, USER_ANN, "the profile stays");
	assert.equal(rig.fake.wrapperEl.listenerCount, 0);
	assert.equal(rig.win.listenerCount, 0);
	assert.equal(rig.win.document.listenerCount, 0);
	assert.equal(rig.surface.removed, true);
	assert.equal(rig.observer.disconnected, true);
	assert.equal(rig.host.subscriptions, 0);
	assert.equal(getPatcher().getCount(), 0);
	assert.equal(rig.fake.canvas.markMoved, rig.fake.originalMarkMoved, "the canvas's own method is back");
	assert.ok(!rig.n1.nodeEl.classList.contains("relay-peer-is-selected"));
	assert.equal(rig.time.pending, 0);
	assert.equal(rig.win.queuedFrames, 0, "no animation frame is left pending");

	// Nothing reacts any more, and nothing throws.
	rig.bobSays({ pointer: { x: 9, y: 9, shape: "default" } });
	rig.pointerMove(600, 400);
	rig.fake.canvas.markViewportChanged();
	rig.host.connectionChanged();
	rig.host.permissionsChanged();
	rig.step(500);
	assert.equal(readCanvasPresence(rig.ann.awareness.getLocalState()), null);
	assert.equal(rig.time.pending, 0);
	rig.plugin.destroy(); // twice is fine
});

test("two plugins on one canvas do not stack their patches: the second does not receive the canvas hooks", async (t) => {
	const rig = await createRig(t);
	const warnings: string[] = [];
	t.mock.method(console, "warn", (...args: unknown[]) => {
		warnings.push(args.join(" "));
	});
	const view = { canvas: rig.fake.canvas } as unknown as CanvasView;
	const second = new CanvasPresencePlugin(view, rig.host, { resolveName: () => "x" });
	t.after(() => second.destroy());
	assert.ok(warnings.some((line) => /already patched/.test(line)), `warnings: ${warnings.join(" | ")}`);
	second.destroy();
	// The first plugin's patches survive the second one's cleanup.
	rig.fake.setViewport(10, 0, 0);
	rig.fake.canvas.markViewportChanged();
	rig.step(250);
	assert.equal(rig.published()?.viewport?.minX, -390);
});
