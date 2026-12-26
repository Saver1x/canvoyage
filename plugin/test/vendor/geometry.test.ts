import { test } from "node:test";
import assert from "node:assert/strict";
import {
	pointsEqual,
	roundPoint,
	roundViewport,
	viewportsEqual,
} from "../../src/vendor/relay/canvas-presence/geometry.ts";

test("roundPoint rounds each axis to the nearest integer", () => {
	assert.deepEqual(roundPoint({ x: 1.4, y: 1.5 }), { x: 1, y: 2 });
	assert.deepEqual(roundPoint({ x: -3.6, y: 1000.49 }), { x: -4, y: 1000 });
	assert.deepEqual(roundPoint({ x: 7, y: 8 }), { x: 7, y: 8 });
});

test("roundPoint returns a new object and leaves its input alone", () => {
	const input = { x: 1.6, y: 2.6 };
	const out = roundPoint(input);
	assert.notEqual(out, input);
	assert.deepEqual(input, { x: 1.6, y: 2.6 });
});

test("roundViewport keeps integer bounds and a two-decimal zoom", () => {
	assert.deepEqual(
		roundViewport({ minX: -10.4, minY: 0.5, maxX: 1919.6, maxY: 1080.2, zoom: 0.333 }),
		{ minX: -10, minY: 1, maxX: 1920, maxY: 1080, zoom: 0.33 },
	);
	assert.equal(roundViewport({ minX: 0, minY: 0, maxX: 1, maxY: 1, zoom: -0.666 }).zoom, -0.67);
	assert.equal(roundViewport({ minX: 0, minY: 0, maxX: 1, maxY: 1, zoom: 2 }).zoom, 2);
});

test("sub-pixel motion rounds to an equal viewport, so it is not a change", () => {
	const a = roundViewport({ minX: 100.1, minY: 200.2, maxX: 900.3, maxY: 700.4, zoom: 1.001 });
	const b = roundViewport({ minX: 99.9, minY: 199.8, maxX: 899.7, maxY: 699.6, zoom: 0.999 });
	assert.ok(viewportsEqual(a, b));
	const moved = roundViewport({ minX: 102, minY: 200.2, maxX: 900.3, maxY: 700.4, zoom: 1.001 });
	assert.ok(!viewportsEqual(a, moved));
});

test("pointsEqual treats null as equal only to null and compares values, not identity", () => {
	assert.ok(pointsEqual(null, null));
	assert.ok(!pointsEqual(null, { x: 0, y: 0 }));
	assert.ok(!pointsEqual({ x: 0, y: 0 }, null));
	const p = { x: 1, y: 2 };
	assert.ok(pointsEqual(p, p));
	assert.ok(pointsEqual({ x: 1, y: 2 }, { x: 1, y: 2 }));
	assert.ok(!pointsEqual({ x: 1, y: 2 }, { x: 1, y: 3 }));
	assert.ok(!pointsEqual({ x: 1, y: 2 }, { x: 2, y: 2 }));
});

test("viewportsEqual compares every field", () => {
	const base = { minX: 0, minY: 0, maxX: 10, maxY: 10, zoom: 1 };
	assert.ok(viewportsEqual(null, null));
	assert.ok(!viewportsEqual(base, null));
	assert.ok(!viewportsEqual(null, base));
	assert.ok(viewportsEqual(base, { ...base }));
	for (const key of ["minX", "minY", "maxX", "maxY", "zoom"] as const) {
		assert.ok(!viewportsEqual(base, { ...base, [key]: base[key] + 1 }), key);
	}
});
