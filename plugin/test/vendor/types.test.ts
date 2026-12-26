import { test } from "node:test";
import assert from "node:assert/strict";
import {
	CANVAS_PING_FIELD,
	CANVAS_PRESENCE_FIELD,
	CANVAS_PRESENCE_VERSION,
	DEFAULT_CURSOR_SHAPE,
	emptyCanvasPresence,
	isCanvasSide,
	isCursorKeyword,
	readCanvasPing,
	readCanvasPoint,
	readCanvasPresence,
	readCanvasPresenceUser,
	readOnlyCanvasPresence,
	type CanvasPresenceGeometry,
	type CanvasPresenceInteraction,
	type CanvasPresenceState,
} from "../../src/vendor/relay/canvas-presence/types.ts";

/** An awareness state carrying one presence field, the way a peer's would arrive. */
function peer(canvas: unknown): unknown {
	return { user: { id: "u1", name: "Ann" }, [CANVAS_PRESENCE_FIELD]: canvas };
}

function interactionOf(canvas: unknown): CanvasPresenceInteraction | null {
	return readCanvasPresence(peer(canvas))?.interaction ?? null;
}

const FULL: CanvasPresenceState = {
	version: 1,
	pointer: { x: 10, y: -20.5, shape: "grab" },
	viewport: { minX: -100, minY: -50, maxX: 900, maxY: 550, scale: 1.5 },
	selection: { nodes: ["a", "b"], edges: ["e1"] },
	focus: { kind: "node", id: "a" },
	interaction: {
		id: "gesture:1",
		kind: "transform",
		nodes: { a: { x: 1, y: 2, width: 300, height: 100 }, b: { x: 5, y: 6, width: 10, height: 20 } },
		anchor: { node: "a", dx: 12, dy: 8 },
	},
};

// ---------------------------------------------------------------------------------------------
// readCanvasPresence: accepted input
// ---------------------------------------------------------------------------------------------

test("a field with only a version is an empty presence", () => {
	assert.deepEqual(readCanvasPresence(peer({ version: CANVAS_PRESENCE_VERSION })), emptyCanvasPresence());
});

test("a full snapshot survives the JSON a real awareness message goes through", () => {
	const wire = JSON.parse(JSON.stringify(peer(FULL))) as unknown;
	assert.deepEqual(readCanvasPresence(wire), FULL);
});

test("every interaction kind is read back as sent", () => {
	const transform = FULL.interaction;
	const connect: CanvasPresenceInteraction = {
		id: "g2",
		kind: "connect",
		edge: { id: "e9", from: { kind: "node", node: "a", side: "right" }, to: { kind: "point", x: 3, y: 4 } },
		anchor: { end: "to", dx: -1, dy: 2 },
	};
	const edit: CanvasPresenceInteraction = { id: "g3", kind: "edit", node: "n1" };
	for (const interaction of [transform, connect, edit]) {
		assert.deepEqual(interactionOf({ version: 1, interaction }), interaction);
	}
});

test("additive fields inside a supported version are ignored, and omitted fields mean null", () => {
	const state = readCanvasPresence(peer({
		version: 1,
		future: { anything: true },
		pointer: { x: 1, y: 2, shape: "text", tint: "red" },
		focus: { kind: "edge", id: "e", label: "x" },
	}));
	assert.deepEqual(state, {
		version: 1,
		pointer: { x: 1, y: 2, shape: "text" },
		viewport: null,
		selection: { nodes: [], edges: [] },
		focus: { kind: "edge", id: "e" },
		interaction: null,
	});
});

test("selection ids are de-duplicated, sorted, and stripped of anything that is not a non-empty string", () => {
	const state = readCanvasPresence(peer({
		version: 1,
		selection: { nodes: ["b", "a", "b", "", 7, null, ["x"], { id: "y" }], edges: [1, "e2", "e1", "e1"] },
	}));
	assert.deepEqual(state?.selection, { nodes: ["a", "b"], edges: ["e1", "e2"] });
});

test("an unknown cursor shape is shown as the default arrow; known CSS keywords pass", () => {
	const shapeOf = (shape: unknown) => readCanvasPresence(peer({ version: 1, pointer: { x: 0, y: 0, shape } }))?.pointer?.shape;
	assert.equal(shapeOf("grabbing"), "grabbing");
	assert.equal(shapeOf("nwse-resize"), "nwse-resize");
	assert.equal(shapeOf(undefined), DEFAULT_CURSOR_SHAPE);
	for (const bad of ["url(http://evil/x.png), auto", "pointer; color: red", "POINTER", 5, null, {}, [], "__proto__", "toString"]) {
		assert.equal(shapeOf(bad), DEFAULT_CURSOR_SHAPE, JSON.stringify(bad));
	}
});

// ---------------------------------------------------------------------------------------------
// readCanvasPresence: rejected input
// ---------------------------------------------------------------------------------------------

test("anything that is not a record carrying a version-1 canvas field withdraws presence", () => {
	for (const bad of [null, undefined, 0, 1, "canvas", true, [], [{ canvas: { version: 1 } }], {}]) {
		assert.equal(readCanvasPresence(bad), null, JSON.stringify(bad));
	}
	for (const field of [null, undefined, 0, "x", true, [], [1], { version: 2 }, { version: "1" }, { version: 1.5 }, { version: null }, {}]) {
		assert.equal(readCanvasPresence({ [CANVAS_PRESENCE_FIELD]: field }), null, JSON.stringify(field));
	}
});

test("a malformed pointer clears the pointer and nothing else", () => {
	const bad: unknown[] = [null, 5, "1,2", [], [1, 2], {}, { x: 1 }, { y: 1 }, { x: "1", y: 2 }, { x: NaN, y: 0 }, { x: 0, y: Infinity }, { x: -Infinity, y: 0 }];
	for (const pointer of bad) {
		const state = readCanvasPresence(peer({ ...FULL, pointer }));
		assert.ok(state, JSON.stringify(pointer));
		assert.equal(state.pointer, null, JSON.stringify(pointer));
		assert.deepEqual(state.selection, FULL.selection);
	}
});

test("a malformed viewport is cleared: empty or inverted bounds, no scale, non-finite numbers", () => {
	const ok = { minX: 0, minY: 0, maxX: 100, maxY: 50, scale: 2 };
	assert.deepEqual(readCanvasPresence(peer({ version: 1, viewport: ok }))?.viewport, ok);
	const bad: unknown[] = [
		null, 5, [], {},
		{ ...ok, maxX: 0 }, { ...ok, maxX: -1 }, { ...ok, maxY: 0 }, { ...ok, maxY: -5 },
		{ ...ok, scale: 0 }, { ...ok, scale: -2 }, { ...ok, scale: undefined }, { ...ok, scale: "2" },
		{ ...ok, minX: NaN }, { ...ok, minY: Infinity }, { ...ok, maxX: -Infinity }, { ...ok, maxY: NaN }, { ...ok, scale: Infinity },
	];
	for (const viewport of bad) {
		assert.equal(readCanvasPresence(peer({ version: 1, viewport }))?.viewport, null, JSON.stringify(viewport));
	}
});

test("a selection that is not a record, or whose lists are not arrays, selects nothing", () => {
	for (const selection of [null, "a", 5, ["a"], { nodes: "a", edges: 3 }, { nodes: { 0: "a" } }]) {
		assert.deepEqual(readCanvasPresence(peer({ version: 1, selection }))?.selection, { nodes: [], edges: [] }, JSON.stringify(selection));
	}
});

test("a focus needs a node or edge kind and a non-empty id", () => {
	for (const focus of [null, "n", [], {}, { kind: "node" }, { kind: "node", id: "" }, { kind: "group", id: "g" }, { kind: "Node", id: "n" }, { kind: "edge", id: 4 }]) {
		assert.equal(readCanvasPresence(peer({ version: 1, focus }))?.focus, null, JSON.stringify(focus));
	}
});

test("a transform keeps its valid node geometries and drops the rest", () => {
	const interaction = interactionOf({
		version: 1,
		interaction: {
			id: "g",
			kind: "transform",
			nodes: {
				good: { x: 0, y: 0, width: 5, height: 5 },
				flat: { x: 0, y: 0, width: 0, height: 5 },
				inverted: { x: 0, y: 0, width: 5, height: -5 },
				nan: { x: NaN, y: 0, width: 5, height: 5 },
				text: { x: "0", y: 0, width: 5, height: 5 },
				missing: { x: 0, y: 0, width: 5 },
				null: null,
			},
			anchor: { node: "good", dx: 1, dy: 2 },
		},
	});
	assert.deepEqual(interaction, {
		id: "g",
		kind: "transform",
		nodes: { good: { x: 0, y: 0, width: 5, height: 5 } },
		anchor: { node: "good", dx: 1, dy: 2 },
	});
});

test("a transform with no valid node, or with nodes that are not a record, is dropped", () => {
	const nodeOk = { x: 0, y: 0, width: 1, height: 1 };
	const cases: unknown[] = [
		{ nodes: {} }, { nodes: [] }, { nodes: [nodeOk] }, { nodes: "a" }, { nodes: null }, {},
		{ nodes: { a: { ...nodeOk, width: 0 } } }, { nodes: { "": nodeOk } },
	];
	for (const extra of cases) {
		assert.equal(interactionOf({ version: 1, interaction: { id: "g", kind: "transform", ...(extra as object) } }), null, JSON.stringify(extra));
	}
});

test("a transform anchor must name one of its nodes and carry finite offsets", () => {
	const nodes = { a: { x: 0, y: 0, width: 1, height: 1 } };
	const anchorOf = (anchor: unknown) => {
		const interaction = interactionOf({ version: 1, interaction: { id: "g", kind: "transform", nodes, anchor } });
		return interaction?.kind === "transform" ? interaction.anchor : "no interaction";
	};
	assert.deepEqual(anchorOf({ node: "a", dx: 0, dy: -3 }), { node: "a", dx: 0, dy: -3 });
	for (const anchor of [undefined, null, 5, "a", [], {}, { node: "zzz", dx: 1, dy: 1 }, { node: "a", dx: NaN, dy: 1 }, { node: "a", dx: 1 }, { node: "a", dx: "1", dy: 1 }, { dx: 1, dy: 1 }, { node: "toString", dx: 1, dy: 1 }, { node: "constructor", dx: 1, dy: 1 }]) {
		assert.equal(anchorOf(anchor), null, JSON.stringify(anchor));
	}
});

test("a connection needs two readable ends, at most one of them a free point", () => {
	const node = { kind: "node", node: "a", side: "left" };
	const other = { kind: "node", node: "b", side: "right" };
	const point = { kind: "point", x: 1, y: 2 };
	const connect = (edge: unknown, anchor?: unknown) => interactionOf({ version: 1, interaction: { id: "g", kind: "connect", edge, anchor } });
	assert.equal(connect({ from: node, to: point })?.kind, "connect");
	assert.equal(connect({ from: point, to: node })?.kind, "connect");
	assert.equal(connect({ from: node, to: other })?.kind, "connect");
	for (const edge of [
		null, [], {}, { from: node }, { to: node },
		{ from: point, to: point },
		{ from: node, to: { kind: "node", node: "b", side: "middle" } },
		{ from: node, to: { kind: "node", node: "", side: "left" } },
		{ from: node, to: { kind: "point", x: NaN, y: 0 } },
		{ from: node, to: { kind: "point", x: 1 } },
		{ from: node, to: { kind: "other", x: 1, y: 2 } },
		{ from: node, to: "b" },
	]) {
		assert.equal(connect(edge), null, JSON.stringify(edge));
	}
});

test("a connection's edge id is optional but never empty, and its anchor must follow a free point", () => {
	const node = { kind: "node", node: "a", side: "left" };
	const point = { kind: "point", x: 1, y: 2 };
	const read = (edge: unknown, anchor?: unknown) => {
		const interaction = interactionOf({ version: 1, interaction: { id: "g", kind: "connect", edge, anchor } });
		return interaction?.kind === "connect" ? interaction : null;
	};
	assert.equal(read({ id: "e1", from: node, to: point })?.edge.id, "e1");
	assert.ok(!("id" in (read({ from: node, to: point })?.edge ?? { id: 1 })));
	assert.ok(!("id" in (read({ id: "", from: node, to: point })?.edge ?? { id: 1 })));
	assert.ok(!("id" in (read({ id: 5, from: node, to: point })?.edge ?? { id: 1 })));
	assert.deepEqual(read({ from: node, to: point }, { end: "to", dx: 1, dy: 2 })?.anchor, { end: "to", dx: 1, dy: 2 });
	assert.equal(read({ from: node, to: point }, { end: "from", dx: 1, dy: 2 })?.anchor, null, "anchor on the end that is a node");
	assert.equal(read({ from: node, to: point }, { end: "middle", dx: 1, dy: 2 })?.anchor, null);
	assert.equal(read({ from: node, to: point }, { end: "to", dx: 1 })?.anchor, null);
	assert.equal(read({ from: node, to: { ...node, node: "b" } }, { end: "to", dx: 1, dy: 2 })?.anchor, null, "both ends are nodes");
});

test("an interaction needs a non-empty id and a known kind", () => {
	const edit = { kind: "edit", node: "n" };
	assert.equal(interactionOf({ version: 1, interaction: { id: "g", ...edit } })?.kind, "edit");
	for (const interaction of [
		null, "edit", [], {},
		{ ...edit }, { id: "", ...edit }, { id: 5, ...edit },
		{ id: "g", kind: "resize", node: "n" }, { id: "g", kind: "Edit", node: "n" }, { id: "g", node: "n" },
		{ id: "g", kind: "edit" }, { id: "g", kind: "edit", node: "" }, { id: "g", kind: "edit", node: 5 },
	]) {
		assert.equal(interactionOf({ version: 1, interaction }), null, JSON.stringify(interaction));
	}
});

// ---------------------------------------------------------------------------------------------
// readCanvasPresence: hostile input
// ---------------------------------------------------------------------------------------------

test("ids that are prototype property names stay plain data and pollute nothing", () => {
	// JSON.parse makes "__proto__" an own property, exactly as it arrives off the wire.
	const wire = JSON.parse(`{"user":{"id":"u","name":"x"},"canvas":{"version":1,
		"selection":{"nodes":["__proto__","constructor","toString"],"edges":["hasOwnProperty"]},
		"focus":{"kind":"node","id":"__proto__"},
		"interaction":{"id":"g","kind":"transform","nodes":{
			"__proto__":{"x":1,"y":2,"width":3,"height":4},
			"constructor":{"x":0,"y":0,"width":1,"height":1}},
			"anchor":{"node":"__proto__","dx":1,"dy":2}}}}`) as unknown;
	const state = readCanvasPresence(wire);
	assert.ok(state?.interaction?.kind === "transform");
	assert.deepEqual(state.selection, { nodes: ["__proto__", "constructor", "toString"], edges: ["hasOwnProperty"] });
	assert.deepEqual(state.focus, { kind: "node", id: "__proto__" });
	const nodes = state.interaction.nodes;
	assert.equal(Object.getPrototypeOf(nodes), Object.prototype);
	assert.deepEqual(Object.keys(nodes), ["__proto__", "constructor"]);
	assert.deepEqual(Object.getOwnPropertyDescriptor(nodes, "__proto__")?.value, { x: 1, y: 2, width: 3, height: 4 });
	assert.deepEqual(state.interaction.anchor, { node: "__proto__", dx: 1, dy: 2 });
	assert.equal(({} as Record<string, unknown>).width, undefined);
	assert.equal(({} as Record<string, unknown>).x, undefined);
});

test("the readers never change their input", () => {
	const deepFreeze = <T>(value: T): T => {
		if (typeof value === "object" && value !== null) {
			for (const child of Object.values(value)) deepFreeze(child);
			Object.freeze(value);
		}
		return value;
	};
	const frozen = deepFreeze(JSON.parse(JSON.stringify({ ...(peer(FULL) as object), ping: { id: "p", x: 1, y: 2, t: 3 } })) as unknown);
	assert.deepEqual(readCanvasPresence(frozen), FULL);
	assert.ok(readCanvasPresenceUser(frozen));
	assert.ok(readCanvasPing(frozen));
});

test("a huge or deeply nested payload is read without trouble", () => {
	const ids = Array.from({ length: 50_000 }, (_, i) => `n${i % 40_000}`);
	const state = readCanvasPresence(peer({ version: 1, selection: { nodes: ids, edges: [] } }));
	assert.equal(state?.selection.nodes.length, 40_000);
	let nested: unknown = { deep: true };
	for (let i = 0; i < 2_000; i++) nested = { next: nested };
	assert.deepEqual(readCanvasPresence(peer({ version: 1, pointer: nested, interaction: nested, focus: nested })), emptyCanvasPresence());
});

// A tiny seeded generator so a failure can be replayed.
function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const HOSTILE: unknown[] = [
	null, undefined, NaN, Infinity, -Infinity, 0, -1, 1, 1e308, 5e-324, "", "x", "__proto__", "constructor", "edge", "node", "left",
	[], [1, "a", null], {}, { x: 1 }, { kind: "node", id: "a" }, true, false, [[]], { __proto__: null },
];

function valuePaths(value: unknown, prefix: string[] = [], out: string[][] = []): string[][] {
	if (typeof value === "object" && value !== null) {
		for (const key of Object.keys(value)) {
			out.push([...prefix, key]);
			valuePaths((value as Record<string, unknown>)[key], [...prefix, key], out);
		}
	}
	return out;
}

function mutate(root: unknown, rand: () => number): void {
	const paths = valuePaths(root);
	if (paths.length === 0) return;
	const path = paths[Math.floor(rand() * paths.length)];
	let holder = root as Record<string, unknown>;
	for (const key of path.slice(0, -1)) holder = holder[key] as Record<string, unknown>;
	const last = path[path.length - 1];
	if (rand() < 0.15) delete holder[last];
	else holder[last] = structuredClone(HOSTILE[Math.floor(rand() * HOSTILE.length)]);
}

function fuzzTemplate(rand: () => number): Record<string, unknown> {
	const kinds = [
		{ id: "g", kind: "transform", nodes: { a: { x: 1, y: 2, width: 3, height: 4 }, b: { x: 0, y: 0, width: 9, height: 9 } }, anchor: { node: "a", dx: 1, dy: 2 } },
		{ id: "g", kind: "connect", edge: { id: "e", from: { kind: "node", node: "a", side: "top" }, to: { kind: "point", x: 3, y: 4 } }, anchor: { end: "to", dx: 1, dy: 1 } },
		{ id: "g", kind: "edit", node: "a" },
	];
	return {
		user: { id: "u", name: "n", color: "#fff", colorLight: "#eee" },
		canvas: {
			version: 1,
			pointer: { x: 1, y: 2, shape: "pointer" },
			viewport: { minX: 0, minY: 0, maxX: 10, maxY: 10, scale: 1 },
			selection: { nodes: ["a", "b"], edges: ["e"] },
			focus: { kind: "node", id: "a" },
			interaction: kinds[Math.floor(rand() * kinds.length)],
		},
		ping: { id: "p", x: 1, y: 2, t: 3 },
	};
}

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isNonEmpty = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function assertWellFormed(state: CanvasPresenceState): void {
	assert.equal(state.version, 1);
	if (state.pointer) {
		assert.ok(isFiniteNumber(state.pointer.x) && isFiniteNumber(state.pointer.y));
		assert.ok(isCursorKeyword(state.pointer.shape));
	}
	if (state.viewport) {
		const v = state.viewport;
		assert.ok([v.minX, v.minY, v.maxX, v.maxY, v.scale].every(isFiniteNumber));
		assert.ok(v.maxX > v.minX && v.maxY > v.minY && v.scale > 0);
	}
	for (const list of [state.selection.nodes, state.selection.edges]) {
		assert.ok(list.every(isNonEmpty));
		assert.deepEqual(list, [...new Set(list)].sort());
	}
	if (state.focus) assert.ok((state.focus.kind === "node" || state.focus.kind === "edge") && isNonEmpty(state.focus.id));
	const interaction = state.interaction;
	if (!interaction) return;
	assert.ok(isNonEmpty(interaction.id));
	if (interaction.kind === "transform") {
		const ids = Object.keys(interaction.nodes);
		assert.ok(ids.length > 0);
		for (const id of ids) {
			const g: CanvasPresenceGeometry = interaction.nodes[id];
			assert.ok(isNonEmpty(id) && [g.x, g.y, g.width, g.height].every(isFiniteNumber) && g.width > 0 && g.height > 0);
		}
		if (interaction.anchor) {
			assert.ok(ids.includes(interaction.anchor.node));
			assert.ok(isFiniteNumber(interaction.anchor.dx) && isFiniteNumber(interaction.anchor.dy));
		}
	} else if (interaction.kind === "connect") {
		const { from, to } = interaction.edge;
		for (const end of [from, to]) {
			if (end.kind === "node") assert.ok(isNonEmpty(end.node) && isCanvasSide(end.side));
			else assert.ok(isFiniteNumber(end.x) && isFiniteNumber(end.y));
		}
		assert.ok(!(from.kind === "point" && to.kind === "point"));
		if (interaction.edge.id !== undefined) assert.ok(isNonEmpty(interaction.edge.id));
		if (interaction.anchor) {
			assert.ok(interaction.edge[interaction.anchor.end].kind === "point");
			assert.ok(isFiniteNumber(interaction.anchor.dx) && isFiniteNumber(interaction.anchor.dy));
		}
	} else {
		assert.equal(interaction.kind, "edit");
		assert.ok(isNonEmpty(interaction.node));
	}
}

test("fuzz: whatever a peer sends, the readers do not throw and return only well-formed data", () => {
	const rand = mulberry32(0xc0ffee);
	let withPresence = 0;
	let withInteraction = 0;
	let withPing = 0;
	for (let i = 0; i < 20_000; i++) {
		const state = fuzzTemplate(rand);
		const mutations = 1 + Math.floor(rand() * 3);
		for (let m = 0; m < mutations; m++) mutate(state, rand);
		const presence = readCanvasPresence(state);
		if (presence) {
			withPresence++;
			assertWellFormed(presence);
			if (presence.interaction) withInteraction++;
		}
		const user = readCanvasPresenceUser(state);
		if (user) for (const value of Object.values(user)) assert.ok(value === undefined || typeof value === "string");
		const ping = readCanvasPing(state);
		if (ping) {
			withPing++;
			assert.ok(isNonEmpty(ping.id) && isFiniteNumber(ping.x) && isFiniteNumber(ping.y) && isFiniteNumber(ping.t) && ping.t >= 0);
		}
	}
	// The mutations are mild enough that the interesting branches are reached, and harsh enough that some inputs are rejected.
	assert.ok(withPresence > 10_000 && withPresence < 20_000, `withPresence=${withPresence}`);
	assert.ok(withInteraction > 5_000, `withInteraction=${withInteraction}`);
	assert.ok(withPing > 10_000 && withPing < 20_000, `withPing=${withPing}`);
});

// ---------------------------------------------------------------------------------------------
// The other readers and helpers
// ---------------------------------------------------------------------------------------------

test("readCanvasPresenceUser reads the profile fields that are strings and nothing else", () => {
	assert.deepEqual(
		readCanvasPresenceUser({ user: { id: "u", name: "Ann", color: "#abc", colorLight: "#abc3", admin: true } }),
		{ id: "u", name: "Ann", color: "#abc", colorLight: "#abc3" },
	);
	assert.deepEqual(readCanvasPresenceUser({ user: { id: 1, name: null, color: {}, colorLight: [] } }), {
		id: undefined,
		name: undefined,
		color: undefined,
		colorLight: undefined,
	});
	assert.deepEqual(readCanvasPresenceUser({ user: {} }), { id: undefined, name: undefined, color: undefined, colorLight: undefined });
	for (const bad of [null, undefined, 5, "u", [], {}, { user: null }, { user: "ann" }, { user: [] }, { user: 5 }]) {
		assert.equal(readCanvasPresenceUser(bad), undefined, JSON.stringify(bad));
	}
});

test("readCanvasPoint needs two finite numbers and returns just them", () => {
	assert.deepEqual(readCanvasPoint({ x: 1, y: -2, z: 3 }), { x: 1, y: -2 });
	assert.deepEqual(readCanvasPoint({ x: 0, y: 0 }), { x: 0, y: 0 });
	for (const bad of [null, undefined, 1, "x", [], [1, 2], {}, { x: 1 }, { x: 1, y: "2" }, { x: NaN, y: 1 }, { x: 1, y: Infinity }, { x: null, y: null }]) {
		assert.equal(readCanvasPoint(bad), null, JSON.stringify(bad));
	}
});

test("isCanvasSide and isCursorKeyword accept only their own vocabularies", () => {
	for (const side of ["top", "right", "bottom", "left"]) assert.ok(isCanvasSide(side));
	for (const bad of ["Top", "middle", "", null, undefined, 1, [], "toString"]) assert.ok(!isCanvasSide(bad), String(bad));
	for (const keyword of ["auto", "default", "pointer", "text", "grab", "grabbing", "nwse-resize", "zoom-in", "not-allowed"]) assert.ok(isCursorKeyword(keyword));
	for (const bad of ["", "Pointer", "url(x)", "pointer ", "__proto__", "constructor", null, undefined, 1, {}]) assert.ok(!isCursorKeyword(bad), String(bad));
});

test("emptyCanvasPresence is a fresh, empty snapshot each time", () => {
	const a = emptyCanvasPresence();
	const b = emptyCanvasPresence();
	assert.deepEqual(a, { version: 1, pointer: null, viewport: null, selection: { nodes: [], edges: [] }, focus: null, interaction: null });
	assert.notEqual(a, b);
	assert.notEqual(a.selection, b.selection);
	a.selection.nodes.push("x");
	assert.deepEqual(b.selection.nodes, []);
});

test("readOnlyCanvasPresence withdraws the editing preview and keeps where the viewer looks", () => {
	const readOnly = readOnlyCanvasPresence(FULL);
	assert.equal(readOnly.interaction, null);
	assert.deepEqual({ ...readOnly, interaction: FULL.interaction }, FULL);
	assert.notEqual(readOnly, FULL);
	assert.ok(FULL.interaction, "the input is untouched");
});

// ---------------------------------------------------------------------------------------------
// The ping field
// ---------------------------------------------------------------------------------------------

test("the ping lives in its own awareness field", () => {
	assert.equal(CANVAS_PING_FIELD, "ping");
	assert.notEqual(CANVAS_PING_FIELD, CANVAS_PRESENCE_FIELD);
});

test("readCanvasPing reads a well-formed ping and nothing but its four fields", () => {
	assert.deepEqual(
		readCanvasPing({ [CANVAS_PING_FIELD]: { id: "p-1", x: 12.5, y: -3, t: 1_700_000_000_000, extra: "ignored" } }),
		{ id: "p-1", x: 12.5, y: -3, t: 1_700_000_000_000 },
	);
	assert.deepEqual(readCanvasPing({ [CANVAS_PING_FIELD]: { id: "p", x: 0, y: 0, t: 0 } }), { id: "p", x: 0, y: 0, t: 0 });
	// A ping sits beside the other fields without disturbing them.
	const state = { ...(peer(FULL) as object), [CANVAS_PING_FIELD]: { id: "p", x: 1, y: 2, t: 3 } };
	assert.deepEqual(readCanvasPing(state), { id: "p", x: 1, y: 2, t: 3 });
	assert.deepEqual(readCanvasPresence(state), FULL);
});

test("readCanvasPing is strict: any missing, mistyped, non-finite or negative part rejects the ping", () => {
	const ok = { id: "p", x: 1, y: 2, t: 3 };
	const withPing = (ping: unknown) => ({ user: { id: "u" }, [CANVAS_PING_FIELD]: ping });
	assert.ok(readCanvasPing(withPing(ok)));
	const bad: unknown[] = [
		null, undefined, 0, "p", true, [], [ok], {},
		{ ...ok, id: "" }, { ...ok, id: 7 }, { ...ok, id: null }, { ...ok, id: undefined }, { ...ok, id: ["p"] },
		{ ...ok, x: "1" }, { ...ok, x: NaN }, { ...ok, x: Infinity }, { ...ok, x: null }, { ...ok, x: undefined },
		{ ...ok, y: "2" }, { ...ok, y: -Infinity }, { ...ok, y: NaN }, { ...ok, y: undefined },
		{ ...ok, t: "3" }, { ...ok, t: NaN }, { ...ok, t: Infinity }, { ...ok, t: -1 }, { ...ok, t: -0.001 }, { ...ok, t: undefined },
	];
	for (const ping of bad) assert.equal(readCanvasPing(withPing(ping)), null, JSON.stringify(ping));
	for (const state of [null, undefined, 0, "ping", true, [], [{ ping: ok }], {}, { user: {} }, { Ping: ok }]) {
		assert.equal(readCanvasPing(state), null, JSON.stringify(state));
	}
});

test("readCanvasPing copes with hostile ids and does not alias its input", () => {
	const wire = JSON.parse('{"ping":{"id":"__proto__","x":1,"y":2,"t":5,"__proto__":{"polluted":true}}}') as unknown;
	const ping = readCanvasPing(wire);
	assert.deepEqual(ping, { id: "__proto__", x: 1, y: 2, t: 5 });
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
	const input = { ping: { id: "p", x: 1, y: 2, t: 3 } };
	const out = readCanvasPing(input);
	assert.ok(out);
	out.x = 99;
	assert.equal(input.ping.x, 1);
});
