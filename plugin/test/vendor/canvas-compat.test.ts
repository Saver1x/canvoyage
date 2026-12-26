import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCanvasInternals } from "../../src/vendor/relay/canvas-compat.ts";
import { FakeEdge, FakeWindow, makeFakeCanvas, nodeEnd } from "./fake-dom.ts";

/** A fake canvas shaped like Obsidian's, with two nodes and an edge, as a loose record a test can damage. */
function canvasRecord(withEdge = true): Record<string, unknown> {
	const win = new FakeWindow(() => 0);
	const fake = makeFakeCanvas(win, [
		{ id: "a", x: 0, y: 0, width: 10, height: 10 },
		{ id: "b", x: 50, y: 0, width: 10, height: 10 },
	]);
	if (withEdge) {
		const a = fake.nodes.get("a");
		const b = fake.nodes.get("b");
		assert.ok(a && b);
		fake.edges.set("e", new FakeEdge(fake, "e", nodeEnd(a, "right"), nodeEnd(b, "left")));
	}
	return fake.canvas as unknown as Record<string, unknown>;
}

test("a complete canvas reports nothing missing, with or without nodes and edges", () => {
	assert.deepEqual(checkCanvasInternals(canvasRecord()), { fatal: [], degraded: [] });
	assert.deepEqual(checkCanvasInternals(canvasRecord(false)), { fatal: [], degraded: [] });
	const empty = canvasRecord(false);
	(empty.nodes as Map<string, unknown>).clear();
	assert.deepEqual(checkCanvasInternals(empty), { fatal: [], degraded: [] });
});

test("something that is not a canvas object is fatal, whatever it is", () => {
	for (const bad of [undefined, null, 0, "canvas", true, () => {}]) {
		assert.deepEqual(checkCanvasInternals(bad), { fatal: ["the canvas view has no canvas object"], degraded: [] }, String(bad));
	}
});

test("a missing member without which presence cannot work is fatal and named", () => {
	for (const name of ["wrapperEl", "canvasEl", "nodes", "edges", "posFromClient", "getViewportBBox", "x", "y", "zoom", "scale"]) {
		const canvas = canvasRecord();
		Object.defineProperty(canvas, name, { value: undefined, configurable: true });
		const report = checkCanvasInternals(canvas);
		// (The fake's scale is derived from its zoom, so losing the zoom loses the scale with it.)
		assert.equal(report.fatal.length, name === "zoom" ? 2 : 1, `${name}: ${report.fatal.join("; ")}`);
		assert.ok(report.fatal[0].includes(name), report.fatal[0]);
		assert.deepEqual(report.degraded, []);
	}
});

test("a missing member that only costs a feature is degraded, and says which", () => {
	const features: Record<string, RegExp> = {
		markViewportChanged: /pan and zoom/,
		onResize: /resized/,
		markMoved: /moved by others/,
		markDirty: /edits/,
		setDragging: /drag/,
		addEdge: /connection/,
		getEdgesForNode: /edges do not follow/,
		zoomToBbox: /locate user/,
	};
	for (const [name, pattern] of Object.entries(features)) {
		const canvas = canvasRecord();
		Object.defineProperty(canvas, name, { value: undefined, configurable: true });
		const report = checkCanvasInternals(canvas);
		assert.deepEqual(report.fatal, [], name);
		assert.equal(report.degraded.length, 1, name);
		assert.ok(report.degraded[0].includes(`canvas.${name} `) && pattern.test(report.degraded[0]), report.degraded[0]);
	}
});

test("the view's measured rectangle may be absent but not malformed", () => {
	const canvas = canvasRecord();
	Object.defineProperty(canvas, "canvasRect", { value: undefined, configurable: true });
	assert.deepEqual(checkCanvasInternals(canvas), { fatal: [], degraded: [] });
	Object.defineProperty(canvas, "canvasRect", { value: { width: "800" }, configurable: true });
	assert.equal(checkCanvasInternals(canvas).degraded.length, 1);
});

test("maps are recognized by shape, so a Map from another window counts and a plain object does not", () => {
	const canvas = canvasRecord();
	const foreign = { get: () => undefined, has: () => false, values: () => [][Symbol.iterator]() };
	Object.defineProperty(canvas, "nodes", { value: foreign, configurable: true });
	assert.deepEqual(checkCanvasInternals(canvas), { fatal: [], degraded: [] });
	Object.defineProperty(canvas, "nodes", { value: {}, configurable: true });
	assert.deepEqual(checkCanvasInternals(canvas).fatal, ["canvas.nodes is not a Map"]);
});

test("the first node and the first edge are checked for the members the presence code reads", () => {
	for (const [member, expected] of [
		["nodeEl", /nodeEl/], ["getBBox", /getBBox/], ["x", /\.x /], ["width", /\.width /], ["id", /\.id /],
	] as const) {
		const canvas = canvasRecord();
		const node = (canvas.nodes as Map<string, Record<string, unknown>>).get("a");
		assert.ok(node);
		Object.defineProperty(node, member, { value: undefined, configurable: true });
		const report = checkCanvasInternals(canvas);
		assert.equal(report.fatal.length, 1, `${member}: ${report.fatal.join("; ")}`);
		assert.match(report.fatal[0], expected);
	}
	for (const [member, list, expected] of [
		["lineGroupEl", "fatal", /lineGroupEl/], ["id", "fatal", /\.id /],
		["lineEndGroupEl", "degraded", /lineEndGroupEl/], ["render", "degraded", /render/], ["attach", "degraded", /attach/], ["destroy", "degraded", /destroy/],
	] as const) {
		const canvas = canvasRecord();
		const edge = (canvas.edges as Map<string, Record<string, unknown>>).get("e");
		assert.ok(edge);
		Object.defineProperty(edge, member, { value: undefined, configurable: true });
		const report = checkCanvasInternals(canvas);
		assert.equal(report[list].length, 1, `${member}: ${JSON.stringify(report)}`);
		assert.match(report[list][0], expected);
	}
	const canvas = canvasRecord();
	const edge = (canvas.edges as Map<string, Record<string, unknown>>).get("e");
	assert.ok(edge);
	edge.to = {};
	assert.deepEqual(checkCanvasInternals(canvas).fatal, ["a canvas edge's .to.node is missing"]);
});

test("a canvas that throws when it is inspected is reported, not thrown", () => {
	const hostile = new Proxy({}, {
		get() {
			throw new Error("boom");
		},
	});
	const report = checkCanvasInternals(hostile);
	assert.equal(report.fatal.length, 1);
	assert.match(report.fatal[0], /boom/);
});
