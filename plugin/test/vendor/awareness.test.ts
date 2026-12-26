// The presence wire format through a real y-protocols Awareness: publisher -> awareness -> encoded update -> peer -> readers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CanvasPresencePublisher } from "../../src/vendor/relay/canvas-presence/CanvasPresencePublisher.ts";
import {
	CANVAS_PING_FIELD,
	CANVAS_PRESENCE_FIELD,
	readCanvasPing,
	readCanvasPresence,
	readCanvasPresenceUser,
	type CanvasPresenceState,
} from "../../src/vendor/relay/canvas-presence/types.ts";
import { closePeer, link, peer, type Peer } from "./awareness-helpers.ts";
import { FakeTimeProvider } from "./fake-time.ts";

async function withPeers(run: (ann: Peer, bob: Peer) => void | Promise<void>): Promise<void> {
	const ann = peer();
	const bob = peer();
	try {
		link(ann.awareness, bob.awareness);
		link(bob.awareness, ann.awareness);
		await run(ann, bob);
	} finally {
		closePeer(ann);
		closePeer(bob);
	}
}

const USER = { id: "ann", name: "Ann", color: "#e03131", colorLight: "#e0313133" };

test("presence published into a real awareness reaches a peer exactly as sent", async () => {
	await withPeers((ann, bob) => {
		ann.awareness.setLocalState({ user: USER });
		const time = new FakeTimeProvider();
		const publisher = new CanvasPresencePublisher({
			timeProvider: time,
			sink: (state) => ann.awareness.setLocalStateField(CANVAS_PRESENCE_FIELD, state),
			canWriteContent: () => true,
		});
		publisher.setViewport({ minX: -400, minY: -300, maxX: 800, maxY: 500, zoom: 1 });
		publisher.setCursor({ x: 120.4, y: 80.6 }, "grab", { node: "n1", dx: 10, dy: 12 });
		publisher.setItems({
			n1: { kind: "node", classes: ["is-dragging", "is-selected", "is-focused"], geometry: { x: 110, y: 68, width: 260, height: 90 } },
			e1: { kind: "edge", classes: ["is-selected"] },
		});
		time.advance(100);
		publisher.destroy();

		const received = bob.awareness.getStates().get(ann.awareness.clientID);
		const state = readCanvasPresence(received);
		assert.ok(state, "bob can read ann's presence");
		const local = ann.awareness.getLocalState();
		assert.deepEqual(state, JSON.parse(JSON.stringify((local as { canvas: CanvasPresenceState }).canvas)));
		assert.deepEqual(state.pointer, { x: 120, y: 81, shape: "grab" });
		assert.equal(state.viewport?.scale, 2);
		assert.deepEqual(state.selection, { nodes: ["n1"], edges: ["e1"] });
		assert.ok(state.interaction?.kind === "transform");
		assert.deepEqual(state.interaction.anchor, { node: "n1", dx: 10, dy: 12 });
		assert.deepEqual(readCanvasPresenceUser(received), USER);
		assert.equal(readCanvasPing(received), null, "no ping was sent");
	});
});

test("the ping travels in its own field, beside the presence, and each field can be withdrawn on its own", async () => {
	await withPeers((ann, bob) => {
		ann.awareness.setLocalState({ user: USER });
		const presence: CanvasPresenceState = {
			version: 1,
			pointer: { x: 1, y: 2, shape: "default" },
			viewport: null,
			selection: { nodes: [], edges: [] },
			focus: null,
			interaction: null,
		};
		ann.awareness.setLocalStateField(CANVAS_PRESENCE_FIELD, presence);
		ann.awareness.setLocalStateField(CANVAS_PING_FIELD, { id: "ping-1", x: 50.5, y: -20, t: 1_750_000_000_000 });
		const received = () => bob.awareness.getStates().get(ann.awareness.clientID);
		assert.deepEqual(readCanvasPing(received()), { id: "ping-1", x: 50.5, y: -20, t: 1_750_000_000_000 });
		assert.deepEqual(readCanvasPresence(received()), presence);

		// A second ping replaces the first and carries a new id.
		ann.awareness.setLocalStateField(CANVAS_PING_FIELD, { id: "ping-2", x: 1, y: 1, t: 1_750_000_000_500 });
		assert.equal(readCanvasPing(received())?.id, "ping-2");

		// Withdrawing the presence (what CanvasPresencePlugin.destroy does) leaves the profile and the ping.
		ann.awareness.setLocalStateField(CANVAS_PRESENCE_FIELD, null);
		assert.equal(readCanvasPresence(received()), null);
		assert.equal(readCanvasPing(received())?.id, "ping-2");
		assert.deepEqual(readCanvasPresenceUser(received()), USER);

		// Going offline removes the whole client.
		ann.awareness.setLocalState(null);
		assert.equal(bob.awareness.getStates().has(ann.awareness.clientID), false);
	});
});

test("a hostile peer's payload crosses a real awareness without hurting the reader", async () => {
	await withPeers((ann, bob) => {
		const hostile = JSON.parse(`{
			"user": {"id": 7, "name": {"$gt": ""}, "color": ["red"]},
			"canvas": {"version": 1,
				"pointer": {"x": 1e999, "y": 2},
				"viewport": {"minX": 5, "minY": 0, "maxX": 1, "maxY": 1, "scale": 1},
				"selection": {"nodes": ["__proto__", "", 5, "__proto__"], "edges": {"0": "e"}},
				"focus": {"kind": "node", "id": "__proto__"},
				"interaction": {"id": "g", "kind": "transform", "nodes": {"__proto__": {"x": 1, "y": 2, "width": 3, "height": 4}, "bad": {"x": null}}, "anchor": {"node": "__proto__", "dx": 1, "dy": 2}}},
			"ping": {"id": "__proto__", "x": 1, "y": 2, "t": 3, "__proto__": {"polluted": true}}
		}`) as Record<string, unknown>;
		ann.awareness.setLocalState(hostile);
		const received = bob.awareness.getStates().get(ann.awareness.clientID);
		const state = readCanvasPresence(received);
		assert.ok(state);
		assert.equal(state.pointer, null, "1e999 is Infinity");
		assert.equal(state.viewport, null, "inverted bounds");
		assert.deepEqual(state.selection, { nodes: ["__proto__"], edges: [] });
		assert.deepEqual(state.focus, { kind: "node", id: "__proto__" });
		assert.ok(state.interaction?.kind === "transform");
		assert.deepEqual(Object.keys(state.interaction.nodes), ["__proto__"]);
		assert.deepEqual(readCanvasPresenceUser(received), { id: undefined, name: undefined, color: undefined, colorLight: undefined });
		assert.deepEqual(readCanvasPing(received), { id: "__proto__", x: 1, y: 2, t: 3 });
		assert.equal(({} as Record<string, unknown>).polluted, undefined);
	});
});
