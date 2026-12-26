import { test } from "node:test";
import assert from "node:assert/strict";
import {
	CanvasPresencePublisher,
	CURSOR_INTERVAL_MS,
	INBOUND_CURSOR_BUDGET_PER_S,
	SELECTION_INTERVAL_MS,
	VIEWPORT_INTERVAL_MS,
	cursorIntervalFor,
	type CanvasPresencePublisherOptions,
} from "../../src/vendor/relay/canvas-presence/CanvasPresencePublisher.ts";
import { readCanvasPresence, type CanvasPresenceState } from "../../src/vendor/relay/canvas-presence/types.ts";
import type { NativeCanvasPresenceItem } from "../../src/vendor/relay/canvas-presence/nativeState.ts";
import { FakeTimeProvider } from "./fake-time.ts";

interface Published {
	at: number;
	state: CanvasPresenceState;
}

function setup(options: Partial<CanvasPresencePublisherOptions> = {}) {
	const time = new FakeTimeProvider();
	const published: Published[] = [];
	const permission = { write: true };
	const publisher = new CanvasPresencePublisher({
		timeProvider: time,
		sink: (state) => {
			published.push({ at: time.now(), state });
		},
		canWriteContent: () => permission.write,
		...options,
	});
	return { time, published, permission, publisher };
}

const GEOMETRY = { x: 10, y: 20, width: 300, height: 100 };

function dragging(x: number): Record<string, NativeCanvasPresenceItem> {
	return { a: { kind: "node", classes: ["is-dragging", "is-selected"], geometry: { ...GEOMETRY, x } } };
}

test("the defaults are the documented spacings", () => {
	assert.equal(CURSOR_INTERVAL_MS, 25);
	assert.equal(VIEWPORT_INTERVAL_MS, 200);
	assert.equal(SELECTION_INTERVAL_MS, 50);
	assert.equal(INBOUND_CURSOR_BUDGET_PER_S, 240);
});

test("nothing is published while nothing changes", () => {
	const { time, published, publisher } = setup();
	time.advance(5_000);
	assert.equal(published.length, 0);
	assert.equal(time.pending, 0);
	publisher.clearCursor(); // already attached with no cursor
	publisher.setItems({});
	publisher.setEdge(null);
	assert.equal(time.pending, 0, "no-op calls schedule nothing");
});

test("the first change goes out on the next tick, carrying the whole state in wire form", () => {
	const { time, published, publisher } = setup();
	publisher.setCursor({ x: 10.4, y: 20.6 }, "pointer");
	assert.equal(published.length, 0, "publishing is never synchronous");
	time.advance(0);
	assert.equal(published.length, 1);
	assert.deepEqual(published[0].state, {
		version: 1,
		pointer: { x: 10, y: 21, shape: "pointer" },
		viewport: null,
		selection: { nodes: [], edges: [] },
		focus: null,
		interaction: null,
	});
	assert.deepEqual(publisher.current, published[0].state);
});

test("cursor changes inside the cursor interval are coalesced into one publish of the latest state", () => {
	const { time, published, publisher } = setup();
	publisher.setCursor({ x: 1, y: 1 });
	time.advance(0);
	const first = published[0].at;
	for (const [dt, x] of [[5, 2], [5, 3], [5, 4]]) {
		time.advance(dt);
		publisher.setCursor({ x, y: 1 });
	}
	time.advance(CURSOR_INTERVAL_MS - 15 - 1);
	assert.equal(published.length, 1, "still inside the interval");
	time.advance(1);
	assert.equal(published.length, 2);
	assert.equal(published[1].at - first, CURSOR_INTERVAL_MS);
	assert.equal(published[1].state.pointer?.x, 4);
	time.advance(1_000);
	assert.equal(published.length, 2, "nothing more is pending");
});

test("a steady stream of pointer moves publishes no faster than the cursor interval, and ends on the last position", () => {
	const { time, published, publisher } = setup();
	for (let i = 0; i < 1_000; i++) {
		publisher.setCursor({ x: i, y: 0 });
		time.advance(1);
	}
	time.advance(100);
	assert.ok(published.length >= 38 && published.length <= 42, `published ${published.length} times in a second`);
	for (let i = 1; i < published.length; i++) {
		assert.ok(published[i].at - published[i - 1].at >= CURSOR_INTERVAL_MS, `gap before publish ${i}`);
	}
	assert.equal(published.at(-1)?.state.pointer?.x, 999);
	assert.equal(time.pending, 0);
});

test("a pointer that has not moved, or moved by less than a pixel, is not a change", () => {
	const { time, published, publisher } = setup();
	publisher.setCursor({ x: 10, y: 10 }, "text");
	time.advance(100);
	assert.equal(published.length, 1);
	publisher.setCursor({ x: 10.2, y: 9.8 }, "text");
	publisher.setCursor({ x: 10, y: 10 }, "text");
	assert.equal(time.pending, 0);
	publisher.setCursor({ x: 10, y: 10 }, "pointer");
	assert.equal(time.pending, 1, "a new cursor shape is a change");
	time.advance(100);
	assert.equal(published.length, 2);
	assert.equal(published[1].state.pointer?.shape, "pointer");
});

test("viewport changes are spaced by the viewport interval, and sub-pixel panning is not a change", () => {
	const { time, published, publisher } = setup();
	const view = { minX: 0, minY: 0, maxX: 1000, maxY: 500, zoom: 0 };
	publisher.setViewport(view);
	time.advance(0);
	assert.equal(published.length, 1);
	assert.deepEqual(published[0].state.viewport, { minX: 0, minY: 0, maxX: 1000, maxY: 500, scale: 1 });
	publisher.setViewport({ ...view, minX: 0.3, maxX: 1000.4, zoom: 0.001 });
	assert.equal(time.pending, 0);
	time.advance(10);
	publisher.setViewport({ ...view, minX: 50, maxX: 1050 });
	time.advance(VIEWPORT_INTERVAL_MS - 10 - 1);
	assert.equal(published.length, 1);
	time.advance(1);
	assert.equal(published.length, 2);
	assert.equal(published[1].at - published[0].at, VIEWPORT_INTERVAL_MS);
	assert.deepEqual(published[1].state.viewport, { minX: 50, minY: 0, maxX: 1050, maxY: 500, scale: 1 });
});

test("the zoom is published as a scale and rounded to two decimals first", () => {
	const { time, published, publisher } = setup();
	publisher.setViewport({ minX: 0, minY: 0, maxX: 10, maxY: 10, zoom: 1.2349 });
	time.advance(0);
	const scale = published[0].state.viewport?.scale;
	assert.ok(scale !== undefined && Math.abs(scale - 2 ** 1.23) < 1e-12, `scale=${scale}`);
});

test("a faster channel pulls the pending flush earlier, and a slower one never delays it", () => {
	const { time, published, publisher } = setup();
	publisher.setCursor({ x: 0, y: 0 });
	time.advance(0);
	const t0 = published[0].at;

	// Viewport first (due at +200), then the pointer (due at +25): both ride the earlier flush.
	time.advance(1);
	publisher.setViewport({ minX: 0, minY: 0, maxX: 100, maxY: 100, zoom: 0 });
	time.advance(9);
	publisher.setCursor({ x: 5, y: 5 });
	time.advance(1_000);
	assert.equal(published.length, 2, "one publish carries both");
	assert.equal(published[1].at - t0, CURSOR_INTERVAL_MS);
	assert.ok(published[1].state.viewport);
	assert.equal(published[1].state.pointer?.x, 5);

	// Pointer first (due at +25), then the viewport (due at +200): the pointer's flush is not postponed.
	publisher.setCursor({ x: 6, y: 6 }); // a second has passed since the last publish, so this goes out at once
	time.advance(0);
	assert.equal(published.length, 3);
	const t2 = published[2].at;
	publisher.setCursor({ x: 7, y: 7 });
	time.advance(5);
	publisher.setViewport({ minX: 5, minY: 0, maxX: 105, maxY: 100, zoom: 0 });
	time.advance(1_000);
	assert.equal(published.length, 4);
	assert.equal(published[3].at - t2, CURSOR_INTERVAL_MS);
	assert.equal(published[3].state.viewport?.minX, 5, "the viewport change rode along");
	assert.equal(published[3].state.pointer?.x, 7);
});

test("selection changes wait the selection interval; an unchanged selection is not a change", () => {
	const { time, published, publisher } = setup();
	publisher.setCursor({ x: 0, y: 0 });
	time.advance(0);
	const t0 = published[0].at;
	publisher.setItems({
		z: { kind: "node", classes: ["is-selected", "is-selected"] },
		a: { kind: "node", classes: ["is-focused", "is-selected"] },
		e: { kind: "edge", classes: ["is-selected"] },
		ignored: { kind: "node", classes: [] },
	});
	time.advance(SELECTION_INTERVAL_MS - 1);
	assert.equal(published.length, 1);
	time.advance(1);
	assert.equal(published.length, 2);
	assert.equal(published[1].at - t0, SELECTION_INTERVAL_MS);
	assert.deepEqual(published[1].state.selection, { nodes: ["a", "z"], edges: ["e"] });
	assert.deepEqual(published[1].state.focus, { kind: "node", id: "a" });
	// Same items, other order and duplicates: not a change.
	publisher.setItems({
		e: { kind: "edge", classes: ["is-selected"] },
		a: { kind: "node", classes: ["is-selected", "is-focused"] },
		z: { kind: "node", classes: ["is-selected"] },
	});
	assert.equal(time.pending, 0);
});

test("items with live geometry publish at the cursor rate, and the end of a drag publishes at once", () => {
	const { time, published, publisher } = setup();
	publisher.setItems(dragging(0));
	time.advance(0);
	assert.equal(published.length, 1);
	assert.equal(published[0].state.interaction?.kind, "transform");
	const t0 = published[0].at;

	time.advance(10);
	publisher.setItems(dragging(40));
	time.advance(CURSOR_INTERVAL_MS - 10);
	assert.equal(published.length, 2);
	assert.equal(published[1].at - t0, CURSOR_INTERVAL_MS, "moving items follow the cursor spacing, not the 50 ms selection spacing");

	time.advance(3);
	publisher.setItems({ a: { kind: "node", classes: ["is-selected"] } }); // the drag ended
	time.advance(0);
	assert.equal(published.length, 3, "the drop is not held back by the interval");
	assert.equal(published[2].at - published[1].at, 3);
	assert.equal(published[2].state.interaction, null);
});

test("clearing the cursor publishes at once and drops the pointer, the drag and the connection", () => {
	const { time, published, publisher } = setup();
	publisher.setItems(dragging(0));
	publisher.setCursor({ x: 15, y: 25 }, "grabbing", { node: "a", dx: 5, dy: 5 });
	publisher.setEdge({ id: "e1", from: { node: "a", side: "right" }, to: { x: 400, y: 400 } });
	time.advance(0);
	const before = published.at(-1);
	assert.ok(before?.state.pointer);
	assert.equal(before.state.interaction?.kind, "connect", "a connection outranks a drag");
	time.advance(3);
	publisher.clearCursor();
	time.advance(0);
	const last = published.at(-1);
	assert.ok(last && last !== before);
	assert.equal(last.at - before.at, 3, "not held back by the interval");
	assert.equal(last.state.pointer, null);
	assert.equal(last.state.interaction, null);
	assert.deepEqual(last.state.selection, { nodes: ["a"], edges: [] }, "the selection stays");
	// Clearing again changes nothing.
	const count = published.length;
	publisher.clearCursor();
	time.advance(1_000);
	assert.equal(published.length, count);
});

test("a gesture gets one id for as long as it lasts, and a fresh one when it starts again", () => {
	const { time, published, publisher } = setup();
	const interactionIds = () => published.map((p) => p.state.interaction?.id ?? null);
	publisher.setItems(dragging(0));
	time.advance(0);
	time.advance(100);
	publisher.setItems(dragging(10));
	time.advance(100);
	publisher.setItems(dragging(20));
	time.advance(100);
	publisher.setItems({}); // dropped
	time.advance(100);
	publisher.setItems(dragging(30)); // grabbed again
	time.advance(100);
	const ids = interactionIds();
	assert.equal(ids.length, 5);
	assert.equal(ids[0], ids[1]);
	assert.equal(ids[1], ids[2]);
	assert.equal(ids[3], null);
	assert.ok(ids[4] && ids[4] !== ids[0]);
	assert.match(ids[0] ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:1$/);
	assert.match(ids[4] ?? "", /:2$/);
	assert.equal(ids[0]?.split(":")[0], ids[4]?.split(":")[0], "one prefix per publisher");
	// Another publisher has another prefix.
	const other = setup();
	other.publisher.setItems(dragging(0));
	other.time.advance(0);
	assert.notEqual(other.published[0].state.interaction?.id?.split(":")[0], ids[0]?.split(":")[0]);
});

test("a connection being drawn is published with its floating end and the pointer's offset from it", () => {
	const { time, published, publisher } = setup();
	publisher.setEdge({ from: { node: "a", side: "right" }, to: { x: 400, y: 300 } });
	publisher.setCursor({ x: 402, y: 303 }, "crosshair", { edge: true, dx: 2.4, dy: 2.6 });
	time.advance(0);
	assert.equal(published.length, 1, "both changes ride one flush");
	const interaction = published[0].state.interaction;
	assert.ok(interaction?.kind === "connect");
	assert.deepEqual(interaction.edge, { from: { kind: "node", node: "a", side: "right" }, to: { kind: "point", x: 400, y: 300 } });
	assert.deepEqual(interaction.anchor, { end: "to", dx: 2, dy: 3 }, "offsets are rounded to whole units");
	// A change of the floating end is a change; the same edge again is not.
	publisher.setEdge({ from: { node: "a", side: "right" }, to: { x: 400, y: 300 } });
	assert.equal(time.pending, 0);
	publisher.setEdge({ from: { node: "a", side: "right" }, to: { x: 410, y: 300 } });
	assert.equal(time.pending, 1);
	time.advance(100);
	assert.equal(published.length, 2);
	// Dropping the connection withdraws it.
	publisher.setEdge(null);
	time.advance(100);
	assert.equal(published.at(-1)?.state.interaction, null);
});

test("a reader never publishes an edit: no anchor, no geometry, no connection, no open editor", () => {
	const { time, published, permission, publisher } = setup();
	permission.write = false;
	publisher.setCursor({ x: 1, y: 2 }, "grab", { node: "a", dx: 1, dy: 1 });
	publisher.setItems({
		a: { kind: "node", classes: ["is-selected", "is-dragging"], geometry: GEOMETRY },
		b: { kind: "node", classes: ["is-editing"] },
		e: { kind: "edge", classes: ["is-focused"] },
	});
	publisher.setEdge({ from: { node: "a", side: "top" }, to: { x: 0, y: 0 } });
	time.advance(0);
	assert.equal(published.length, 1);
	assert.deepEqual(published[0].state.pointer, { x: 1, y: 2, shape: "grab" }, "where the reader looks is still shared");
	assert.deepEqual(published[0].state.selection, { nodes: ["a"], edges: [] });
	assert.deepEqual(published[0].state.focus, { kind: "edge", id: "e" });
	assert.equal(published[0].state.interaction, null);
	// A connection attempt alone does not even schedule a publish.
	publisher.setEdge({ from: { node: "a", side: "top" }, to: { x: 5, y: 5 } });
	assert.equal(time.pending, 0);
});

test("an anchor captured while reading is not kept when the viewer is promoted before the next publish", () => {
	const { time, published, permission, publisher } = setup();
	permission.write = false;
	publisher.setCursor({ x: 1, y: 2 }, "grab", { node: "a", dx: 1, dy: 1 });
	permission.write = true;
	publisher.setItems(dragging(0));
	time.advance(100);
	const interaction = published.at(-1)?.state.interaction;
	assert.ok(interaction?.kind === "transform");
	assert.equal(interaction.anchor, null);
});

test("a viewer promoted to writer starts publishing edits; one demoted loses what it had queued", () => {
	const { time, published, permission, publisher } = setup();
	publisher.setCursor({ x: 0, y: 0 });
	time.advance(0);
	permission.write = true;
	publisher.setItems(dragging(0));
	time.advance(100);
	assert.equal(published.at(-1)?.state.interaction?.kind, "transform");

	// Demotion in the middle of a drag.
	permission.write = false;
	publisher.republish();
	time.advance(100);
	const demoted = published.at(-1);
	assert.equal(demoted?.state.interaction, null);
	assert.deepEqual(demoted?.state.selection, { nodes: ["a"], edges: [] }, "the selection is kept");

	// Promotion again must not revive the drag it had before the demotion.
	permission.write = true;
	publisher.republish();
	time.advance(100);
	assert.equal(published.at(-1)?.state.interaction, null);

	// A new drag after promotion works.
	publisher.setItems(dragging(50));
	time.advance(100);
	assert.equal(published.at(-1)?.state.interaction?.kind, "transform");

	// Demoted and promoted again before the queued publish runs: the drag still must not come back.
	publisher.setItems(dragging(60));
	time.advance(100);
	assert.equal(published.at(-1)?.state.interaction?.kind, "transform");
	permission.write = false;
	publisher.republish();
	permission.write = true;
	time.advance(100);
	assert.equal(published.at(-1)?.state.interaction, null);
});

test("republish sends the current state again", () => {
	const { time, published, publisher } = setup();
	publisher.setCursor({ x: 3, y: 4 }, "text");
	time.advance(100);
	assert.equal(published.length, 1);
	publisher.republish();
	time.advance(0);
	assert.equal(published.length, 2);
	assert.deepEqual(published[1].state, published[0].state);
	assert.notEqual(published[1].state, published[0].state, "each publish is its own object");
});

test("setCursorInterval changes the spacing from the next change, and never below one millisecond", () => {
	const { time, published, publisher } = setup();
	publisher.setCursorInterval(100);
	publisher.setCursor({ x: 0, y: 0 });
	time.advance(0);
	publisher.setCursor({ x: 1, y: 0 });
	time.advance(99);
	assert.equal(published.length, 1);
	time.advance(1);
	assert.equal(published.length, 2);
	assert.equal(published[1].at - published[0].at, 100);

	publisher.setCursorInterval(-5);
	publisher.setCursor({ x: 2, y: 0 });
	time.advance(1);
	assert.equal(published.length, 3);
	assert.equal(published[2].at - published[1].at, 1);
});

test("the intervals can be set per publisher", () => {
	const { time, published, publisher } = setup({ cursorIntervalMs: 10, viewportIntervalMs: 20, selectionIntervalMs: 30 });
	publisher.setCursor({ x: 0, y: 0 });
	time.advance(0);
	publisher.setCursor({ x: 1, y: 0 });
	time.advance(10);
	publisher.setViewport({ minX: 0, minY: 0, maxX: 5, maxY: 5, zoom: 0 });
	time.advance(20);
	publisher.setItems({ a: { kind: "node", classes: ["is-selected"] } });
	time.advance(30);
	assert.deepEqual(published.map((p) => p.at - published[0].at), [0, 10, 30, 60]);
});

test("destroy cancels the pending publish and silences every later call", () => {
	const { time, published, publisher } = setup();
	publisher.setCursor({ x: 1, y: 1 });
	time.advance(0);
	publisher.setCursor({ x: 2, y: 2 });
	assert.equal(time.pending, 1);
	publisher.destroy();
	assert.equal(time.pending, 0);
	time.advance(1_000);
	assert.equal(published.length, 1);
	publisher.setCursor({ x: 3, y: 3 });
	publisher.setViewport({ minX: 0, minY: 0, maxX: 5, maxY: 5, zoom: 0 });
	publisher.setItems(dragging(0));
	publisher.clearCursor();
	publisher.republish();
	assert.equal(time.pending, 0);
	time.advance(1_000);
	assert.equal(published.length, 1);
	publisher.destroy(); // twice is fine
});

test("everything the publisher sends is readable by the readers a peer uses, after JSON", () => {
	const { time, published, publisher } = setup();
	publisher.setViewport({ minX: -500, minY: -250, maxX: 1500, maxY: 750, zoom: 0.5 });
	publisher.setCursor({ x: 100.4, y: 200.6 }, "grab", { node: "a", dx: 10.2, dy: 20.7 });
	publisher.setItems({
		a: { kind: "node", classes: ["is-dragging", "is-selected", "is-focused"], geometry: { x: 90.3, y: 180.5, width: 300.2, height: 100.9 } },
		b: { kind: "node", classes: ["is-selected"] },
		e: { kind: "edge", classes: ["is-selected"] },
	});
	time.advance(1_000);
	publisher.setEdge({ id: "e1", from: { node: "a", side: "left" }, to: { x: 7, y: 8 } });
	publisher.setCursor({ x: 8, y: 9 }, "crosshair", { edge: true, dx: 1, dy: 1 });
	time.advance(1_000);
	publisher.setEdge(null);
	publisher.setItems({ n: { kind: "node", classes: ["is-editing", "is-selected"] } });
	time.advance(1_000);
	publisher.clearCursor();
	time.advance(1_000);
	assert.equal(published.at(-1)?.state.interaction?.kind, "edit", "the card editor is still open after the pointer left");
	publisher.setItems({ s: { kind: "node", classes: ["is-selected"] } });
	time.advance(1_000);
	assert.ok(published.length >= 5);
	const kinds: Array<string | null> = [];
	for (const { state } of published) {
		const sent = JSON.parse(JSON.stringify({ user: { id: "u" }, canvas: state })) as unknown;
		// (The published object keys its nodes on a prototype-less map, so compare with what JSON makes of it.)
		assert.deepEqual(readCanvasPresence(sent), JSON.parse(JSON.stringify(state)), "the reader returns exactly what was published");
		kinds.push(state.interaction?.kind ?? null);
	}
	assert.deepEqual([...new Set(kinds)].sort(), ["connect", "edit", "transform", null].sort());
});

test("cursorIntervalFor keeps the traffic a viewer takes in within the budget", () => {
	assert.equal(cursorIntervalFor(0), CURSOR_INTERVAL_MS);
	assert.equal(cursorIntervalFor(-3), CURSOR_INTERVAL_MS);
	assert.equal(cursorIntervalFor(1), CURSOR_INTERVAL_MS);
	assert.equal(cursorIntervalFor(6), 25);
	assert.equal(cursorIntervalFor(9), 38);
	assert.equal(cursorIntervalFor(24), 100);
	assert.equal(cursorIntervalFor(100), 417);
	let previous = 0;
	for (let peers = 0; peers <= 500; peers++) {
		const interval = cursorIntervalFor(peers);
		assert.ok(interval >= previous, "more peers never means faster sending");
		previous = interval;
		assert.ok(interval >= CURSOR_INTERVAL_MS);
		assert.ok((peers * 1000) / interval <= INBOUND_CURSOR_BUDGET_PER_S + 1e-9, `${peers} peers`);
	}
});
