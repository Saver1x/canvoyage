import { test } from "node:test";
import assert from "node:assert/strict";
import {
	STATE_CLASSES,
	emptyNativeCanvasPresence,
	fromCanvasPresence,
	interactionKey,
	readOnlyNativeCanvasPresence,
	toCanvasPresence,
	type NativeCanvasPresenceState,
} from "../../src/vendor/relay/canvas-presence/nativeState.ts";
import {
	emptyCanvasPresence,
	readCanvasPresence,
	type CanvasPresenceState,
} from "../../src/vendor/relay/canvas-presence/types.ts";

function native(overrides: Partial<NativeCanvasPresenceState> = {}): NativeCanvasPresenceState {
	return { ...emptyNativeCanvasPresence(), ...overrides };
}

/** What a peer's awareness field looks like after crossing the wire. */
function viaJson<T>(value: T): unknown {
	return JSON.parse(JSON.stringify(value));
}

const GEOMETRY_A = { x: 1, y: 2, width: 30, height: 40 };
const GEOMETRY_B = { x: -5, y: 6, width: 70, height: 80 };

test("Obsidian's whole vocabulary of node and edge states is four classes", () => {
	assert.deepEqual([...STATE_CLASSES], ["is-focused", "is-selected", "is-editing", "is-dragging"]);
});

test("the empty native state is attached, has no cursor, and is a fresh object each time", () => {
	const a = emptyNativeCanvasPresence();
	assert.deepEqual(a, {
		interactionId: null,
		mode: "attached",
		viewport: null,
		cursor: null,
		shape: "default",
		anchor: null,
		items: {},
		edge: null,
	});
	assert.notEqual(a.items, emptyNativeCanvasPresence().items);
	assert.deepEqual(toCanvasPresence(a), emptyCanvasPresence());
});

// ---------------------------------------------------------------------------------------------
// toCanvasPresence
// ---------------------------------------------------------------------------------------------

test("the pointer and the viewport go on the wire, with the zoom exponent turned into a scale", () => {
	const wire = toCanvasPresence(native({
		mode: "active",
		cursor: { x: 5, y: 6 },
		shape: "grab",
		viewport: { minX: 0, minY: -10, maxX: 100, maxY: 50, zoom: 2 },
	}));
	assert.deepEqual(wire.pointer, { x: 5, y: 6, shape: "grab" });
	assert.deepEqual(wire.viewport, { minX: 0, minY: -10, maxX: 100, maxY: 50, scale: 4 });
	for (const [zoom, scale] of [[0, 1], [-1, 0.5], [3, 8], [-2, 0.25]]) {
		const out = toCanvasPresence(native({ viewport: { minX: 0, minY: 0, maxX: 1, maxY: 1, zoom } }));
		assert.equal(out.viewport?.scale, scale);
		assert.ok(!("zoom" in (out.viewport ?? {})), "the exponent never crosses the wire");
	}
});

test("selected nodes and edges become the selection; the focused item becomes the focus", () => {
	const wire = toCanvasPresence(native({
		items: {
			n1: { kind: "node", classes: ["is-selected"] },
			n2: { kind: "node", classes: ["is-focused", "is-selected"] },
			e1: { kind: "edge", classes: ["is-selected"] },
			n3: { kind: "node", classes: ["is-editing"] },
		},
	}));
	assert.deepEqual(wire.selection, { nodes: ["n1", "n2"], edges: ["e1"] });
	assert.deepEqual(wire.focus, { kind: "node", id: "n2" });
	assert.equal(wire.interaction, null, "without an interaction id there is no gesture to publish");
	assert.deepEqual(toCanvasPresence(native({ items: { e: { kind: "edge", classes: ["is-focused"] } } })).focus, { kind: "edge", id: "e" });
});

test("a node with live geometry and an interaction id is a transform; the anchor must name one of its nodes", () => {
	const items = {
		a: { kind: "node" as const, classes: ["is-dragging" as const], geometry: GEOMETRY_A },
		b: { kind: "node" as const, classes: ["is-dragging" as const, "is-selected" as const], geometry: GEOMETRY_B },
		c: { kind: "node" as const, classes: ["is-selected" as const] },
	};
	const wire = toCanvasPresence(native({ interactionId: "g1", items, anchor: { node: "a", dx: 5, dy: 6 } }));
	assert.equal(wire.interaction?.kind, "transform");
	assert.ok(wire.interaction?.kind === "transform");
	assert.deepEqual({ ...wire.interaction.nodes }, { a: GEOMETRY_A, b: GEOMETRY_B });
	assert.equal(wire.interaction.id, "g1");
	assert.deepEqual(wire.interaction.anchor, { node: "a", dx: 5, dy: 6 });
	assert.deepEqual(wire.selection, { nodes: ["b", "c"], edges: [] });

	const elsewhere = toCanvasPresence(native({ interactionId: "g1", items, anchor: { node: "c", dx: 1, dy: 1 } }));
	assert.ok(elsewhere.interaction?.kind === "transform");
	assert.equal(elsewhere.interaction.anchor, null, "c is not being moved");
	const floating = toCanvasPresence(native({ interactionId: "g1", items, anchor: { edge: true, dx: 1, dy: 1 } }));
	assert.ok(floating.interaction?.kind === "transform");
	assert.equal(floating.interaction.anchor, null, "an edge anchor does not belong to a transform");
	const free = toCanvasPresence(native({ interactionId: "g1", items }));
	assert.ok(free.interaction?.kind === "transform");
	assert.equal(free.interaction.anchor, null);
});

test("the wire geometry is a copy, so a later drag step cannot change a published snapshot", () => {
	const geometry = { ...GEOMETRY_A };
	const wire = toCanvasPresence(native({
		interactionId: "g",
		items: { a: { kind: "node", classes: ["is-dragging"], geometry } },
	}));
	geometry.x = 999;
	assert.ok(wire.interaction?.kind === "transform");
	assert.equal(wire.interaction.nodes.a.x, GEOMETRY_A.x);
});

test("geometry on an edge item is not a transform", () => {
	const wire = toCanvasPresence(native({
		interactionId: "g",
		items: { e: { kind: "edge", classes: ["is-dragging"], geometry: GEOMETRY_A } },
	}));
	assert.equal(wire.interaction, null);
});

test("a connection being drawn: the floating end carries the pointer's offset", () => {
	const nodeEnd = { node: "a", side: "right" as const };
	const pointEnd = { x: 10, y: 20 };
	const toPoint = toCanvasPresence(native({
		interactionId: "g2",
		edge: { id: "e1", from: nodeEnd, to: pointEnd },
		anchor: { edge: true, dx: 1, dy: 2 },
	}));
	assert.deepEqual(toPoint.interaction, {
		id: "g2",
		kind: "connect",
		edge: { id: "e1", from: { kind: "node", node: "a", side: "right" }, to: { kind: "point", x: 10, y: 20 } },
		anchor: { end: "to", dx: 1, dy: 2 },
	});
	const fromPoint = toCanvasPresence(native({
		interactionId: "g2",
		edge: { from: pointEnd, to: { node: "b", side: "left" } },
		anchor: { edge: true, dx: -3, dy: 4 },
	}));
	assert.ok(fromPoint.interaction?.kind === "connect");
	assert.deepEqual(fromPoint.interaction.edge, { from: { kind: "point", x: 10, y: 20 }, to: { kind: "node", node: "b", side: "left" } });
	assert.ok(!("id" in fromPoint.interaction.edge), "a new connection has no id yet");
	assert.deepEqual(fromPoint.interaction.anchor, { end: "from", dx: -3, dy: 4 });
});

test("a connection between two nodes has no floating end to anchor", () => {
	const wire = toCanvasPresence(native({
		interactionId: "g",
		edge: { id: "e", from: { node: "a", side: "right" }, to: { node: "b", side: "left" } },
		anchor: { edge: true, dx: 1, dy: 2 },
	}));
	assert.ok(wire.interaction?.kind === "connect");
	assert.equal(wire.interaction.anchor, null);
	const nodeAnchor = toCanvasPresence(native({
		interactionId: "g",
		edge: { from: { node: "a", side: "right" }, to: { x: 1, y: 2 } },
		anchor: { node: "a", dx: 1, dy: 2 },
	}));
	assert.ok(nodeAnchor.interaction?.kind === "connect");
	assert.equal(nodeAnchor.interaction.anchor, null, "a node anchor does not belong to a connection");
});

test("an open card editor is an edit interaction, and a drag or a connection takes precedence over it", () => {
	const editing = { n: { kind: "node" as const, classes: ["is-editing" as const] } };
	assert.deepEqual(toCanvasPresence(native({ interactionId: "g3", items: editing })).interaction, { id: "g3", kind: "edit", node: "n" });
	assert.equal(toCanvasPresence(native({ interactionId: "g3", items: { e: { kind: "edge", classes: ["is-editing"] } } })).interaction, null);
	const dragging = { ...editing, d: { kind: "node" as const, classes: ["is-dragging" as const], geometry: GEOMETRY_A } };
	assert.equal(toCanvasPresence(native({ interactionId: "g3", items: dragging })).interaction?.kind, "transform");
	const both = native({ interactionId: "g3", items: dragging, edge: { from: { node: "n", side: "top" }, to: { x: 0, y: 0 } } });
	assert.equal(toCanvasPresence(both).interaction?.kind, "connect");
});

// ---------------------------------------------------------------------------------------------
// fromCanvasPresence
// ---------------------------------------------------------------------------------------------

const WIRE_FULL: CanvasPresenceState = {
	version: 1,
	pointer: { x: 10, y: 20, shape: "pointer" },
	viewport: { minX: -100, minY: -50, maxX: 900, maxY: 550, scale: 2 },
	selection: { nodes: ["a", "b"], edges: ["e1"] },
	focus: { kind: "node", id: "a" },
	interaction: {
		id: "g",
		kind: "transform",
		nodes: { a: GEOMETRY_A, c: GEOMETRY_B },
		anchor: { node: "a", dx: 3, dy: 4 },
	},
};

test("a wire snapshot becomes native state: an active pointer, a zoom exponent, and classes on items", () => {
	const state = fromCanvasPresence(WIRE_FULL);
	assert.equal(state.mode, "active");
	assert.deepEqual(state.cursor, { x: 10, y: 20 });
	assert.equal(state.shape, "pointer");
	assert.deepEqual(state.viewport, { minX: -100, minY: -50, maxX: 900, maxY: 550, zoom: 1 });
	assert.ok(!("scale" in (state.viewport ?? {})));
	assert.equal(state.interactionId, "g");
	assert.deepEqual(state.anchor, { node: "a", dx: 3, dy: 4 });
	assert.equal(state.edge, null);
	assert.deepEqual(state.items.a, { kind: "node", classes: ["is-selected", "is-focused", "is-dragging"], geometry: GEOMETRY_A });
	assert.deepEqual(state.items.b, { kind: "node", classes: ["is-selected"] });
	assert.deepEqual(state.items.c, { kind: "node", classes: ["is-dragging"], geometry: GEOMETRY_B });
	assert.deepEqual(state.items.e1, { kind: "edge", classes: ["is-selected"] });
});

test("without a pointer the viewer is attached but not active", () => {
	const state = fromCanvasPresence({ ...emptyCanvasPresence(), viewport: { minX: 0, minY: 0, maxX: 4, maxY: 4, scale: 0.5 } });
	assert.equal(state.mode, "attached");
	assert.equal(state.cursor, null);
	assert.equal(state.shape, "default");
	assert.equal(state.viewport?.zoom, -1);
	assert.deepEqual({ ...state.items }, {});
	assert.equal(state.interactionId, null);
});

test("native geometry is copied from the wire, so a peer's snapshot is never aliased", () => {
	const wire: CanvasPresenceState = { ...emptyCanvasPresence(), interaction: { id: "g", kind: "transform", nodes: { a: { ...GEOMETRY_A } }, anchor: null } };
	const state = fromCanvasPresence(wire);
	assert.ok(state.items.a.geometry);
	state.items.a.geometry.x = 12345;
	assert.ok(wire.interaction?.kind === "transform");
	assert.equal(wire.interaction.nodes.a.x, GEOMETRY_A.x);
});

test("a connection snapshot becomes a native edge with an edge anchor", () => {
	const state = fromCanvasPresence({
		...emptyCanvasPresence(),
		interaction: {
			id: "g",
			kind: "connect",
			edge: { id: "e7", from: { kind: "point", x: 1, y: 2 }, to: { kind: "node", node: "n", side: "top" } },
			anchor: { end: "from", dx: 5, dy: 6 },
		},
	});
	assert.equal(state.interactionId, "g");
	assert.deepEqual(state.edge, { id: "e7", from: { x: 1, y: 2 }, to: { node: "n", side: "top" } });
	assert.deepEqual(state.anchor, { edge: true, dx: 5, dy: 6 });
	const fresh = fromCanvasPresence({
		...emptyCanvasPresence(),
		interaction: { id: "g", kind: "connect", edge: { from: { kind: "node", node: "n", side: "top" }, to: { kind: "point", x: 1, y: 2 } }, anchor: null },
	});
	assert.ok(fresh.edge && !("id" in fresh.edge));
	assert.equal(fresh.anchor, null);
});

test("an edit snapshot marks the node as being edited", () => {
	const state = fromCanvasPresence({ ...emptyCanvasPresence(), selection: { nodes: ["n"], edges: [] }, interaction: { id: "g", kind: "edit", node: "n" } });
	assert.deepEqual(state.items.n, { kind: "node", classes: ["is-selected", "is-editing"] });
	assert.equal(state.interactionId, "g");
});

test("ids that are prototype property names are plain keys on both sides of the conversion", () => {
	const wire = readCanvasPresence(JSON.parse(`{"canvas":{"version":1,
		"selection":{"nodes":["__proto__"],"edges":["constructor"]},
		"interaction":{"id":"g","kind":"transform","nodes":{"__proto__":{"x":1,"y":2,"width":3,"height":4}},"anchor":{"node":"__proto__","dx":1,"dy":2}}}}`));
	assert.ok(wire);
	const state = fromCanvasPresence(wire);
	assert.equal(Object.getPrototypeOf(state.items), null);
	assert.deepEqual(Object.keys(state.items).sort(), ["__proto__", "constructor"]);
	assert.deepEqual(state.items["__proto__"].classes, ["is-selected", "is-dragging"]);
	assert.deepEqual(state.items["__proto__"].geometry, { x: 1, y: 2, width: 3, height: 4 });
	assert.deepEqual(state.items["constructor"], { kind: "edge", classes: ["is-selected"] });
	assert.equal(({} as Record<string, unknown>).classes, undefined);
	const back = toCanvasPresence(state);
	assert.deepEqual(back.selection, { nodes: ["__proto__"], edges: ["constructor"] });
	assert.ok(back.interaction?.kind === "transform");
	assert.deepEqual(Object.keys(back.interaction.nodes), ["__proto__"]);
	// And across the JSON that carries it: the key survives as data and nothing is polluted.
	const again = readCanvasPresence({ canvas: viaJson(back) });
	assert.deepEqual(again?.selection, { nodes: ["__proto__"], edges: ["constructor"] });
	assert.equal(({} as Record<string, unknown>).width, undefined);
});

// ---------------------------------------------------------------------------------------------
// wire -> native -> wire
// ---------------------------------------------------------------------------------------------

const ROUND_TRIPS: Array<[string, CanvasPresenceState]> = [
	["empty", emptyCanvasPresence()],
	["pointer only", { ...emptyCanvasPresence(), pointer: { x: 1.5, y: -2, shape: "text" } }],
	["viewport, selection, focus", { ...emptyCanvasPresence(), viewport: { minX: 0, minY: 0, maxX: 10, maxY: 10, scale: 2 }, selection: { nodes: ["a", "b"], edges: ["e"] }, focus: { kind: "edge", id: "e" } }],
	["transform", WIRE_FULL],
	["transform without anchor", { ...WIRE_FULL, interaction: { id: "g", kind: "transform", nodes: { a: GEOMETRY_A }, anchor: null } }],
	["connection to a point", { ...emptyCanvasPresence(), interaction: { id: "g", kind: "connect", edge: { id: "e1", from: { kind: "node", node: "a", side: "right" }, to: { kind: "point", x: 4, y: 5 } }, anchor: { end: "to", dx: 1, dy: 2 } } }],
	["connection from a point", { ...emptyCanvasPresence(), interaction: { id: "g", kind: "connect", edge: { from: { kind: "point", x: 4, y: 5 }, to: { kind: "node", node: "a", side: "left" } }, anchor: { end: "from", dx: 1, dy: 2 } } }],
	["connection between nodes", { ...emptyCanvasPresence(), interaction: { id: "g", kind: "connect", edge: { id: "e", from: { kind: "node", node: "a", side: "top" }, to: { kind: "node", node: "b", side: "bottom" } }, anchor: null } }],
	["edit", { ...emptyCanvasPresence(), selection: { nodes: ["n"], edges: [] }, focus: { kind: "node", id: "n" }, interaction: { id: "g", kind: "edit", node: "n" } }],
];

for (const [name, wire] of ROUND_TRIPS) {
	test(`wire -> native -> wire is lossless: ${name}`, () => {
		const sent = viaJson(toCanvasPresence(fromCanvasPresence(wire)));
		assert.deepEqual(sent, viaJson(wire));
		// And what arrives is readable and equals the original.
		assert.deepEqual(readCanvasPresence({ canvas: sent }), wire);
	});
}

test("a scale that is not a power of two survives the exponent round trip to within floating-point error", () => {
	const wire: CanvasPresenceState = { ...emptyCanvasPresence(), viewport: { minX: 0, minY: 0, maxX: 1, maxY: 1, scale: 1.37 } };
	const back = toCanvasPresence(fromCanvasPresence(wire));
	assert.ok(back.viewport);
	assert.ok(Math.abs(back.viewport.scale - 1.37) < 1e-12);
});

// ---------------------------------------------------------------------------------------------
// readOnlyNativeCanvasPresence and interactionKey
// ---------------------------------------------------------------------------------------------

test("a reader shares where it looks and what it selects, never an edit", () => {
	const input = native({
		interactionId: "g",
		mode: "active",
		cursor: { x: 1, y: 2 },
		shape: "grab",
		viewport: { minX: 0, minY: 0, maxX: 5, maxY: 5, zoom: 0 },
		anchor: { node: "a", dx: 1, dy: 1 },
		edge: { from: { node: "a", side: "top" }, to: { x: 0, y: 0 } },
		items: {
			a: { kind: "node", classes: ["is-selected", "is-dragging"], geometry: GEOMETRY_A },
			b: { kind: "node", classes: ["is-editing"] },
			c: { kind: "edge", classes: ["is-focused", "is-editing"] },
			d: { kind: "node", classes: ["is-dragging"], geometry: GEOMETRY_B },
		},
	});
	const before = JSON.stringify(input);
	const out = readOnlyNativeCanvasPresence(input);
	assert.equal(out.interactionId, null);
	assert.equal(out.anchor, null);
	assert.equal(out.edge, null);
	assert.deepEqual(out.items, {
		a: { kind: "node", classes: ["is-selected"] },
		c: { kind: "edge", classes: ["is-focused"] },
	});
	assert.equal(out.mode, "active");
	assert.deepEqual(out.cursor, { x: 1, y: 2 });
	assert.equal(out.shape, "grab");
	assert.deepEqual(out.viewport, input.viewport);
	assert.equal(JSON.stringify(input), before, "the input is not modified");
	assert.equal(toCanvasPresence(out).interaction, null);
});

test("interactionKey names the kind and targets of the gesture, not its geometry", () => {
	assert.equal(interactionKey(native()), null);
	assert.equal(interactionKey(native({ items: { a: { kind: "node", classes: ["is-selected"] } } })), null);
	assert.equal(interactionKey(native({ edge: { id: "e1", from: { node: "a", side: "top" }, to: { x: 0, y: 0 } } })), '["connect","e1"]');
	assert.equal(interactionKey(native({ edge: { from: { node: "a", side: "top" }, to: { x: 0, y: 0 } } })), '["connect",null]');
	const drag = (x: number) => native({
		items: {
			b: { kind: "node", classes: ["is-dragging"], geometry: { ...GEOMETRY_B, x } },
			a: { kind: "node", classes: ["is-dragging"], geometry: { ...GEOMETRY_A, x } },
			s: { kind: "node", classes: ["is-selected"] },
			e: { kind: "edge", classes: ["is-dragging"], geometry: GEOMETRY_A },
		},
	});
	assert.equal(interactionKey(drag(0)), '["transform","a","b"]');
	assert.equal(interactionKey(drag(100)), interactionKey(drag(0)), "moving does not start a new gesture");
	assert.equal(interactionKey(native({ items: { n: { kind: "node", classes: ["is-editing"] } } })), '["edit","n"]');
	assert.equal(interactionKey(native({ items: { e: { kind: "edge", classes: ["is-editing"] } } })), null);
});

test("interactionKey ranks a connection above a drag above an edit", () => {
	const items = {
		d: { kind: "node" as const, classes: ["is-dragging" as const], geometry: GEOMETRY_A },
		n: { kind: "node" as const, classes: ["is-editing" as const] },
	};
	const edge = { id: "e", from: { node: "d", side: "top" as const }, to: { x: 0, y: 0 } };
	assert.equal(interactionKey(native({ items, edge })), '["connect","e"]');
	assert.equal(interactionKey(native({ items })), '["transform","d"]');
	assert.equal(interactionKey(native({ items: { n: items.n } })), '["edit","n"]');
});
