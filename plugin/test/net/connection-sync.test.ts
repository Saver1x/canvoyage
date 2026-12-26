// ProjectConnection: convergence of docs between clients, offline merges, awareness, roster, roles, server pushes.
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { ManualClock } from "../../src/core/clock.ts";
import { ORIGIN_REMOTE } from "../../src/core/types.ts";
import type { DocHandle } from "../../src/core/types.ts";
import { fakeToken } from "../../src/core/testing/fake-server.ts";
import type { FakeServer } from "../../src/core/testing/fake-server.ts";
import { Harness, PROJECT, online, presence, settle, textOf, waitFor } from "./helpers.ts";
import type { TestConn, TestConnOptions } from "./helpers.ts";

const harness = new Harness();
afterEach(() => harness.dispose());

interface Peer {
	made: TestConn;
	doc: DocHandle;
}

async function peer(server: FakeServer, login: string, options: TestConnOptions = {}, docId = "doc1"): Promise<Peer> {
	const made = harness.connect(server, { login, ...options });
	const doc = made.conn.openDoc(docId);
	assert.equal(await doc.whenServerSynced(), true, `${login} synced ${docId}`);
	return { made, doc };
}

/** JSON with sorted keys: replicas insert map keys in different orders. */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, v: unknown) =>
		v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
	);
}

function insert(handle: DocHandle, index: number, value: string): void {
	handle.ydoc.getText("contents").insert(index, value);
}

describe("convergence", () => {
	test("two clients see each other's text edits, and so does the server", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		const b = await peer(server, "bob");
		insert(a.doc, 0, "Hello");
		await waitFor(() => textOf(b.doc.ydoc) === "Hello", "bob sees Hello");
		insert(b.doc, 5, " world");
		await waitFor(() => textOf(a.doc.ydoc) === "Hello world", "alice sees Hello world");
		assert.equal(textOf(server.doc(PROJECT, "doc1")), "Hello world");
	});

	test("simultaneous edits at the same position converge to one result everywhere", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		const b = await peer(server, "bob");
		insert(a.doc, 0, "AAA");
		insert(b.doc, 0, "BBB");
		await waitFor(() => textOf(a.doc.ydoc).length === 6 && textOf(b.doc.ydoc).length === 6, "both edits everywhere");
		assert.equal(textOf(a.doc.ydoc), textOf(b.doc.ydoc));
		assert.equal(textOf(server.doc(PROJECT, "doc1")), textOf(a.doc.ydoc));
		assert.ok(textOf(a.doc.ydoc).includes("AAA") && textOf(a.doc.ydoc).includes("BBB"));
	});

	test("three clients editing text and nested maps in bursts converge", async () => {
		const server = await harness.server();
		const peers = [await peer(server, "alice"), await peer(server, "bob"), await peer(server, "carol")];
		peers.forEach((p, index) => {
			const nodes = p.doc.ydoc.getMap<Y.Map<unknown>>("nodes");
			for (let i = 0; i < 20; i++) {
				const node = new Y.Map<unknown>();
				node.set("x", i * 10 + index);
				node.set("label", `n${index}-${i}`);
				nodes.set(`${p.made.login}-${i}`, node);
				p.doc.ydoc.getText("contents").insert(0, `${index}`);
			}
		});
		const serverDoc = server.doc(PROJECT, "doc1");
		await waitFor(
			() => peers.every((p) => p.doc.ydoc.getMap("nodes").size === 60 && textOf(p.doc.ydoc).length === 60),
			"all 60 nodes and 60 characters everywhere",
		);
		const expected = canonical(serverDoc.getMap("nodes").toJSON());
		for (const p of peers) assert.equal(canonical(p.doc.ydoc.getMap("nodes").toJSON()), expected);
		assert.equal(textOf(peers[0]!.doc.ydoc), textOf(serverDoc));
		assert.equal(textOf(peers[1]!.doc.ydoc), textOf(serverDoc));
		// concurrent changes to one nested value: last writer by Yjs rules, identical everywhere
		peers.forEach((p, index) => (p.doc.ydoc.getMap<Y.Map<unknown>>("nodes").get("alice-0") as Y.Map<unknown>).set("x", 1000 + index));
		await waitFor(() => {
			const values = peers.map((p) => (p.doc.ydoc.getMap<Y.Map<unknown>>("nodes").get("alice-0") as Y.Map<unknown>).get("x"));
			return values[0] === values[1] && values[1] === values[2] && typeof values[0] === "number" && values[0] >= 1000;
		}, "one winning value");
	});

	test("a late joiner receives everything the server already holds", async () => {
		const server = await harness.server();
		const early = await peer(server, "alice");
		insert(early.doc, 0, "history");
		early.doc.ydoc.getMap("meta").set("v", 1);
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")) === "history", "server has the text");
		const late = await peer(server, "bob");
		assert.equal(textOf(late.doc.ydoc), "history");
		assert.equal(late.doc.ydoc.getMap("meta").get("v"), 1);
	});

	test("state that exists only on the server before anyone connects is delivered", async () => {
		const server = await harness.server();
		server.doc(PROJECT, "doc1").getText("contents").insert(0, "seeded by the server");
		const a = await peer(server, "alice");
		assert.equal(textOf(a.doc.ydoc), "seeded by the server");
	});

	test("docs of one project are independent", async () => {
		const server = await harness.server();
		const a1 = await peer(server, "alice", {}, "doc1");
		const a2 = a1.made.conn.openDoc("doc2");
		const b = await peer(server, "bob", {}, "doc1");
		assert.equal(await a2.whenServerSynced(), true);
		insert(a2, 0, "second");
		insert(a1.doc, 0, "first");
		await waitFor(() => textOf(b.doc.ydoc) === "first", "bob gets doc1");
		await settle(50);
		assert.equal(textOf(server.doc(PROJECT, "doc2")), "second");
		assert.equal(b.made.conn.openDoc("doc2") !== null, true);
	});

	test("two projects on one server do not see each other", async () => {
		const server = await harness.server();
		const other = "p_ffffffffffffffffffffffff";
		const a = await peer(server, "alice");
		const x = harness.connect(server, { login: "xena", projectId: other });
		const xd = x.conn.openDoc("doc1");
		assert.equal(await xd.whenServerSynced(), true);
		insert(a.doc, 0, "private");
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")) === "private", "server project 1");
		await settle(50);
		assert.equal(textOf(xd.ydoc), "");
		assert.equal(textOf(server.doc(other, "doc1")), "");
	});

	test("remote updates are applied in arrival order with the remote origin", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		const origins = new Set<unknown>();
		const lengths: number[] = [];
		a.doc.ydoc.on("update", (_update: Uint8Array, origin: unknown) => {
			origins.add(origin);
			lengths.push(textOf(a.doc.ydoc).length);
		});
		const serverText = server.doc(PROJECT, "doc1").getText("contents");
		for (let i = 0; i < 300; i++) serverText.insert(serverText.length, String(i % 10));
		await waitFor(() => textOf(a.doc.ydoc).length === 300, "300 characters");
		assert.equal(textOf(a.doc.ydoc), textOf(server.doc(PROJECT, "doc1")));
		assert.deepEqual([...origins], [ORIGIN_REMOTE]);
		for (let i = 1; i < lengths.length; i++) assert.ok(lengths[i]! >= lengths[i - 1]!, "text only grows, never reorders");
		assert.equal(textOf(a.doc.ydoc), Array.from({ length: 300 }, (_, i) => String(i % 10)).join(""));
	});

	test("an observer that throws on every change does not stop the sync or make the doc look unsynced", async () => {
		const server = await harness.server();
		server.doc(PROJECT, "doc1").getText("contents").insert(0, "server text");
		const made = harness.connect(server);
		const doc = made.conn.openDoc("doc1");
		doc.ydoc.getText("contents").observe(() => {
			throw new Error("buggy observer");
		});
		assert.equal(await doc.whenServerSynced(), true, "step2 applied although an observer threw");
		assert.equal(textOf(doc.ydoc), "server text");
		server.doc(PROJECT, "doc1").getText("contents").insert(11, "!");
		await waitFor(() => textOf(doc.ydoc) === "server text!", "later updates still arrive");
		assert.ok(made.log.has("an observer of \"doc1\" failed", "error"));
		assert.equal(made.conn.malformedFrames, 0, "this is not a malformed frame");
		assert.equal(made.conn.status, "online");
	});

	test("many synchronous edits leave as one coalesced update frame", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		const before = server.frames.filter((f) => f.kind === "sync-update").length;
		for (let i = 0; i < 80; i++) a.doc.ydoc.transact(() => insert(a.doc, i, "x"));
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")).length === 80, "all 80 edits at the server");
		const frames = server.frames.filter((f) => f.kind === "sync-update").length - before;
		assert.equal(frames, 1);
		insert(a.doc, 80, "y");
		await settle(10);
		insert(a.doc, 81, "z");
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")).length === 82, "separate ticks make separate frames");
		assert.equal(server.frames.filter((f) => f.kind === "sync-update").length - before, 3);
	});

	test("deletions and formatting-free rich operations replicate", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		const b = await peer(server, "bob");
		insert(a.doc, 0, "abcdef");
		await waitFor(() => textOf(b.doc.ydoc) === "abcdef", "bob has abcdef");
		b.doc.ydoc.getText("contents").delete(1, 3);
		a.doc.ydoc.getArray("list").push([1, 2, 3]);
		a.doc.ydoc.getMap("m").set("k", { nested: [1, { deep: true }] });
		await waitFor(() => textOf(a.doc.ydoc) === "aef" && b.doc.ydoc.getArray("list").length === 3, "deletion and array arrived");
		assert.deepEqual(b.doc.ydoc.getMap("m").get("k"), { nested: [1, { deep: true }] });
	});
});

describe("offline edits", () => {
	test("edits made on both sides during an outage merge after reconnecting", async () => {
		const server = await harness.server();
		const clockA = new ManualClock();
		const clockB = new ManualClock();
		const a = await peer(server, "alice", { clock: clockA });
		const b = await peer(server, "bob", { clock: clockB });
		insert(a.doc, 0, "base");
		await waitFor(() => textOf(b.doc.ydoc) === "base", "base everywhere");
		await server.stop();
		await waitFor(() => a.made.conn.status === "offline" && b.made.conn.status === "offline", "both offline");
		insert(a.doc, 4, "-A");
		insert(b.doc, 0, "B-");
		a.doc.ydoc.getMap("meta").set("alice", true);
		b.doc.ydoc.getMap("meta").set("bob", true);
		assert.equal(a.doc.serverSynced, false);
		await server.start();
		clockA.advance(1000);
		clockB.advance(1000);
		await waitFor(() => a.doc.serverSynced && b.doc.serverSynced, "both resynced");
		await waitFor(() => textOf(a.doc.ydoc) === textOf(b.doc.ydoc) && textOf(a.doc.ydoc).length === 8, "converged text");
		assert.equal(textOf(a.doc.ydoc), "B-base-A");
		assert.equal(textOf(server.doc(PROJECT, "doc1")), "B-base-A");
		for (const d of [a.doc, b.doc]) {
			assert.deepEqual(d.ydoc.getMap("meta").toJSON(), { alice: true, bob: true });
		}
	});

	test("offline edits are merged with changes made on the server meanwhile", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const a = await peer(server, "alice", { clock });
		insert(a.doc, 0, "one");
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")) === "one", "server has one");
		server.dropConnections();
		await waitFor(() => a.made.conn.status === "offline", "offline");
		insert(a.doc, 3, " local");
		const serverText = server.doc(PROJECT, "doc1").getText("contents");
		serverText.insert(0, "remote ");
		clock.advance(1000);
		await waitFor(() => a.doc.serverSynced, "synced again");
		await waitFor(() => textOf(a.doc.ydoc) === textOf(server.doc(PROJECT, "doc1")), "same text");
		assert.equal(textOf(a.doc.ydoc), "remote one local");
	});

	test("edits made before the connection ever reached the server are delivered once it does", async () => {
		const server = await harness.server();
		const made = harness.connect(server, { manualStart: true });
		const doc = made.conn.openDoc("doc1");
		await doc.localReady;
		insert(doc, 0, "written while idle");
		made.conn.start();
		assert.equal(await doc.whenServerSynced(), true);
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")) === "written while idle", "server received the idle edit");
	});

	test("edits from an earlier session (persisted) reach the server in the next one", async () => {
		const server = await harness.server();
		const first = harness.connect(server, { login: "alice", manualStart: true });
		const d1 = first.conn.openDoc("doc1");
		await d1.localReady;
		insert(d1, 0, "from last week");
		await first.conn.stop();
		const second = harness.connect(server, { login: "alice", store: first.store });
		const d2 = second.conn.openDoc("doc1");
		assert.equal(await d2.whenServerSynced(), true);
		assert.equal(textOf(d2.ydoc), "from last week");
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")) === "from last week", "server has last week's text");
	});

	test("the server losing all its data is healed by the clients' state", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const a = await peer(server, "alice", { clock });
		insert(a.doc, 0, "precious");
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")) === "precious", "stored on the server");
		await server.restart({ resetState: true });
		await waitFor(() => a.made.conn.status === "offline", "offline after restart");
		clock.advance(1000);
		await waitFor(() => a.doc.serverSynced, "synced with the empty server");
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")) === "precious", "server refilled by the client");
	});

	test("a reconnect storm (ten drops in a row) keeps the doc consistent", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const a = await peer(server, "alice", { clock });
		const b = await peer(server, "bob");
		for (let round = 0; round < 10; round++) {
			insert(a.doc, a.doc.ydoc.getText("contents").length, `a${round} `);
			insert(b.doc, 0, `b${round} `);
			server.dropConnections();
			await waitFor(() => a.made.conn.status === "offline", `alice offline in round ${round}`);
			await clock.tick(); // fire exactly the pending reconnect timer; real I/O finishes between steps
			await waitFor(() => a.doc.serverSynced, `alice synced in round ${round}`);
		}
		await waitFor(() => b.doc.serverSynced, "bob synced");
		await waitFor(() => textOf(a.doc.ydoc) === textOf(b.doc.ydoc) && textOf(a.doc.ydoc) === textOf(server.doc(PROJECT, "doc1")), "everyone equal");
		for (let round = 0; round < 10; round++) {
			assert.ok(textOf(a.doc.ydoc).includes(`a${round} `));
			assert.ok(textOf(a.doc.ydoc).includes(`b${round} `));
		}
	});
});

describe("awareness", () => {
	test("local state reaches the other clients and the server's view", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		const b = await peer(server, "bob");
		a.doc.awareness.setLocalStateField("user", presence("alice", { color: "#ff0000" }));
		a.doc.awareness.setLocalStateField("marker", { anchor: 3, head: 5 });
		await waitFor(() => (b.doc.awareness.getStates().get(a.doc.awareness.clientID) as { marker?: unknown } | undefined)?.marker !== undefined, "bob sees alice's marker");
		const seen = b.doc.awareness.getStates().get(a.doc.awareness.clientID);
		assert.deepEqual(seen, { user: presence("alice", { color: "#ff0000" }), marker: { anchor: 3, head: 5 } });
		assert.deepEqual(server.awarenessStates(PROJECT, "doc1").get(a.doc.awareness.clientID), seen);
	});

	test("a state that could inject CSS or markup is cleaned on arrival, whatever the server relays", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		const b = await peer(server, "bob");
		const hostile = { ...presence("alice"), color: "red; position: fixed; inset: 0", colorLight: "url(https://evil.example/x)", avatarUrl: "javascript:alert(1)" };
		a.doc.awareness.setLocalStateField("user", hostile);
		a.doc.awareness.setLocalStateField("marker", { anchor: 1, head: 1 });
		await waitFor(() => (b.doc.awareness.getStates().get(a.doc.awareness.clientID) as { marker?: unknown } | undefined)?.marker !== undefined, "bob sees alice");
		const seen = b.doc.awareness.getStates().get(a.doc.awareness.clientID) as { user: Record<string, unknown>; marker: unknown };
		assert.equal(seen.user.color, undefined);
		assert.equal(seen.user.colorLight, undefined);
		assert.equal(seen.user.avatarUrl, undefined);
		assert.equal(seen.user.id, presence("alice").id, "identity and the rest survive");
		assert.deepEqual(seen.marker, { anchor: 1, head: 1 });
	});

	test("a joining client immediately receives the states of everybody already there", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		a.doc.awareness.setLocalStateField("user", presence("alice"));
		await waitFor(() => [...server.awarenessStates(PROJECT, "doc1").values()].some((s) => s.user !== undefined), "server has alice's user field");
		const b = await peer(server, "bob");
		await waitFor(() => b.doc.awareness.getStates().has(a.doc.awareness.clientID), "bob sees alice from the start");
		assert.deepEqual(b.doc.awareness.getStates().get(a.doc.awareness.clientID), { user: presence("alice") });
	});

	test("a state set before the doc was even subscribed is announced after the sync", async () => {
		const server = await harness.server();
		const made = harness.connect(server, { login: "alice", manualStart: true });
		const doc = made.conn.openDoc("doc1");
		doc.awareness.setLocalStateField("user", presence("alice", { name: "early" }));
		made.conn.start();
		await doc.whenServerSynced();
		await waitFor(() => server.awarenessStates(PROJECT, "doc1").get(doc.awareness.clientID)?.user !== undefined, "server got the early state");
		assert.deepEqual(server.awarenessStates(PROJECT, "doc1").get(doc.awareness.clientID), { user: presence("alice", { name: "early" }) });
	});

	test("an empty initial state is accepted by peers (the awareness clock is advanced on subscribe)", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		const b = await peer(server, "bob");
		await waitFor(() => b.doc.awareness.getStates().has(a.doc.awareness.clientID), "bob sees alice's empty state");
		assert.deepEqual(b.doc.awareness.getStates().get(a.doc.awareness.clientID), {});
	});

	test("leaving removes the state for the others: stop, closeDoc and a dropped connection", async () => {
		const server = await harness.server();
		const watcher = await peer(server, "watcher");
		const a = await peer(server, "alice");
		const c = await peer(server, "carol");
		const d = await peer(server, "dave");
		for (const p of [a, c, d]) p.doc.awareness.setLocalStateField("user", presence(p.made.login));
		await waitFor(() => watcher.doc.awareness.getStates().size === 4, "watcher sees three others plus itself");
		await a.made.conn.stop();
		await waitFor(() => !watcher.doc.awareness.getStates().has(a.doc.awareness.clientID), "stop removed alice");
		await c.made.conn.closeDoc("doc1");
		await waitFor(() => !watcher.doc.awareness.getStates().has(c.doc.awareness.clientID), "closeDoc removed carol");
		for (const client of server.clients.filter((cl) => cl.user?.login === "dave")) client.terminate();
		await waitFor(() => !watcher.doc.awareness.getStates().has(d.doc.awareness.clientID), "a dropped socket removed dave");
		assert.deepEqual([...watcher.doc.awareness.getStates().keys()], [watcher.doc.awareness.clientID]);
	});

	test("when the connection drops, remote states vanish locally and return after reconnecting", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const a = await peer(server, "alice", { clock });
		const b = await peer(server, "bob");
		a.doc.awareness.setLocalStateField("user", presence("alice"));
		b.doc.awareness.setLocalStateField("user", presence("bob"));
		const userOf = (viewer: DocHandle, other: DocHandle) => (viewer.awareness.getStates().get(other.awareness.clientID) as { user?: unknown } | undefined)?.user;
		await waitFor(() => userOf(a.doc, b.doc) !== undefined, "alice sees bob's user state");
		await waitFor(() => userOf(b.doc, a.doc) !== undefined, "bob sees alice's user state");
		const removed: number[][] = [];
		a.doc.awareness.on("change", (change: { removed: number[] }) => removed.push(change.removed));
		for (const client of server.clients.filter((cl) => cl.user?.login === "alice")) client.terminate();
		await waitFor(() => a.made.conn.status === "offline", "alice offline");
		assert.equal(a.doc.awareness.getStates().has(b.doc.awareness.clientID), false);
		assert.ok(a.doc.awareness.getLocalState(), "own state is kept");
		assert.deepEqual(removed.flat(), [b.doc.awareness.clientID]);
		await waitFor(() => !b.doc.awareness.getStates().has(a.doc.awareness.clientID), "bob dropped alice");
		clock.advance(1000);
		await waitFor(() => a.doc.awareness.getStates().has(b.doc.awareness.clientID), "alice sees bob again");
		await waitFor(() => b.doc.awareness.getStates().has(a.doc.awareness.clientID), "bob sees alice again");
		assert.deepEqual(b.doc.awareness.getStates().get(a.doc.awareness.clientID), { user: presence("alice") });
	});

	test("setting the state to null removes it for everybody", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		const b = await peer(server, "bob");
		a.doc.awareness.setLocalStateField("user", presence("alice"));
		await waitFor(() => b.doc.awareness.getStates().has(a.doc.awareness.clientID), "bob sees alice");
		a.doc.awareness.setLocalState(null);
		await waitFor(() => !b.doc.awareness.getStates().has(a.doc.awareness.clientID), "alice hidden");
		assert.equal(server.awarenessStates(PROJECT, "doc1").has(a.doc.awareness.clientID), false);
	});

	test("remote awareness is never echoed back to the server", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		const b = await peer(server, "bob");
		a.doc.awareness.setLocalStateField("user", presence("alice"));
		await waitFor(() => b.doc.awareness.getStates().has(a.doc.awareness.clientID), "bob sees alice");
		await settle(60);
		const bobFrames = server.frames.filter((f) => f.login === "bob" && f.kind === "awareness" && f.docId === "doc1");
		assert.ok(bobFrames.every((f) => !f.dropped), "bob only sent frames the server accepted");
		assert.equal(server.frames.filter((f) => f.dropped === "foreign client id").length, 0);
	});

	test("rapid awareness changes are throttled: the first goes out at once, the last follows after the interval", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice", { timings: { awarenessThrottleMs: 150 } });
		const b = await peer(server, "bob");
		await settle(200); // let the throttle window opened by the sync announcement pass
		const sent = () => server.frames.filter((f) => f.login === "alice" && f.kind === "awareness" && f.docId === "doc1").length;
		const markerOf = (peerDoc: DocHandle) => (peerDoc.awareness.getStates().get(a.doc.awareness.clientID) as { marker?: { n: number } } | undefined)?.marker?.n;
		const before = sent();
		a.doc.awareness.setLocalStateField("marker", { n: 1 });
		for (let n = 2; n <= 20; n++) a.doc.awareness.setLocalStateField("marker", { n });
		await waitFor(() => markerOf(b.doc) === 1, "bob got the first value at once");
		assert.equal(sent(), before + 1, "the other 19 changes are waiting");
		await waitFor(() => markerOf(b.doc) === 20, "bob got the final value after the interval");
		assert.equal(sent(), before + 2, "19 changes collapsed into one frame");
	});

	test("awareness throttling uses real time, so a frozen ManualClock does not hold presence back", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const a = await peer(server, "alice", { clock });
		const b = await peer(server, "bob");
		for (let n = 1; n <= 5; n++) a.doc.awareness.setLocalStateField("marker", { n });
		await waitFor(() => (b.doc.awareness.getStates().get(a.doc.awareness.clientID) as { marker?: { n: number } } | undefined)?.marker?.n === 5, "final value arrived without advancing the clock");
	});

	test("viewers show presence too", async () => {
		const server = await harness.server();
		const v = await peer(server, "vera", { role: "viewer" });
		const a = await peer(server, "alice");
		v.doc.awareness.setLocalStateField("user", presence("vera"));
		await waitFor(() => a.doc.awareness.getStates().has(v.doc.awareness.clientID), "alice sees vera");
		assert.deepEqual(server.frames.filter((f) => f.login === "vera" && f.kind === "awareness").some((f) => f.dropped), false);
	});
});

describe("roster", () => {
	test("the online list follows joins and leaves and is cleared while offline", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const a = await peer(server, "alice", { clock, role: "owner" });
		const rosters: string[][] = [];
		a.made.conn.onRoster((roster) => rosters.push(roster.map((u) => u.login).sort()));
		await waitFor(() => a.made.conn.roster.length === 1, "alice alone");
		const b = await peer(server, "bob", { role: "viewer" });
		await waitFor(() => a.made.conn.roster.length === 2, "bob joined");
		const bob = a.made.conn.roster.find((u) => u.login === "bob");
		assert.equal(bob?.role, "viewer");
		assert.equal(bob?.connections, 1);
		assert.equal(a.made.conn.roster.find((u) => u.login === "alice")?.role, "owner");
		await b.made.conn.stop();
		await waitFor(() => a.made.conn.roster.length === 1, "bob left");
		server.dropConnections();
		await waitFor(() => a.made.conn.status === "offline", "offline");
		assert.deepEqual(a.made.conn.roster, []);
		assert.deepEqual(rosters.at(-1), []);
		clock.advance(1000);
		await waitFor(() => a.made.conn.roster.length === 1, "back online with a fresh roster");
		assert.ok(rosters.some((r) => r.join() === "alice,bob"));
	});

	test("two windows of one user count as two connections", async () => {
		const server = await harness.server();
		const a1 = await peer(server, "alice");
		const a2 = await peer(server, "alice");
		await waitFor(() => a1.made.conn.roster.length === 1 && a1.made.conn.roster[0]!.connections === 2, "two connections of alice");
		void a2;
	});

	test("malformed roster entries are skipped", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		server.clients[0]!.sendControl({ t: "online", users: [null, 5, { id: "x" }, { id: "dev:ok", login: "ok", name: "Ok", color: "#000000", role: "editor", connections: 1 }, { id: "dev:bad", role: "emperor" }] });
		await waitFor(() => a.made.conn.roster.some((u) => u.id === "dev:ok"), "valid entry arrived");
		assert.deepEqual(a.made.conn.roster.map((u) => u.id), ["dev:ok"]);
		server.clients[0]!.sendControl({ t: "online", users: "nope" });
		await settle(40);
		assert.equal(a.made.conn.roster.length, 1);
		assert.ok(a.made.conn.malformedFrames >= 1);
	});
});

describe("roles", () => {
	test("a viewer receives edits but never sends document changes", async () => {
		const server = await harness.server();
		const v = await peer(server, "vera", { role: "viewer" });
		const a = await peer(server, "alice");
		const docErrors: string[] = [];
		v.made.conn.onDocError((docId, code) => docErrors.push(`${docId}:${code}`));
		insert(a.doc, 0, "from the editor");
		await waitFor(() => textOf(v.doc.ydoc) === "from the editor", "viewer got the edit");
		insert(v.doc, 0, "viewer typing ");
		v.doc.ydoc.getMap("m").set("k", 1);
		await settle(80);
		assert.equal(server.frames.filter((f) => f.login === "vera" && (f.kind === "sync-step2" || f.kind === "sync-update")).length, 0);
		assert.deepEqual(docErrors, []);
		assert.equal(textOf(server.doc(PROJECT, "doc1")), "from the editor");
		assert.equal(v.made.conn.role, "viewer");
		assert.equal(v.doc.serverSynced, true, "a viewer is synced once the server's state arrived");
	});

	test("a viewer that is promoted sends what it was holding back", async () => {
		const server = await harness.server();
		const v = await peer(server, "vera", { role: "viewer" });
		const a = await peer(server, "alice");
		insert(a.doc, 0, "base ");
		await waitFor(() => textOf(v.doc.ydoc) === "base ", "viewer has base");
		insert(v.doc, 5, "held back");
		v.doc.ydoc.getMap("m").set("k", "v");
		await settle(60);
		assert.equal(textOf(server.doc(PROJECT, "doc1")), "base ");
		const roles: string[] = [];
		v.made.conn.onRole((role) => roles.push(role));
		server.setRole("vera", "editor");
		await waitFor(() => roles.length === 1, "role event");
		assert.equal(roles[0], "editor");
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")) === "base held back", "server received the held-back text");
		assert.equal(server.doc(PROJECT, "doc1").getMap("m").get("k"), "v");
		await waitFor(() => textOf(a.doc.ydoc) === "base held back", "alice sees it");
		insert(v.doc, 0, ">");
		await waitFor(() => textOf(a.doc.ydoc) === ">base held back", "later edits flow normally");
		assert.equal(server.frames.filter((f) => f.login === "vera" && f.dropped).length, 0);
	});

	test("an editor that is demoted stops sending but keeps receiving; promotion catches up", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		const b = await peer(server, "bob");
		insert(a.doc, 0, "start ");
		await waitFor(() => textOf(b.doc.ydoc) === "start ", "bob has start");
		server.setRole("alice", "viewer");
		await waitFor(() => a.made.conn.role === "viewer", "alice demoted");
		const framesBefore = server.frames.filter((f) => f.login === "alice" && (f.kind === "sync-update" || f.kind === "sync-step2")).length;
		insert(a.doc, 6, "ignored");
		insert(b.doc, 6, "bob");
		await waitFor(() => textOf(a.doc.ydoc).includes("bob"), "alice still receives");
		await settle(60);
		assert.equal(server.frames.filter((f) => f.login === "alice" && (f.kind === "sync-update" || f.kind === "sync-step2")).length, framesBefore);
		assert.ok(!textOf(server.doc(PROJECT, "doc1")).includes("ignored"));
		server.setRole("alice", "editor");
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")).includes("ignored"), "catch-up after promotion");
		await waitFor(() => textOf(b.doc.ydoc) === textOf(a.doc.ydoc), "everyone equal again");
	});

	test("owner and editor both write; a role change to the same role is silent", async () => {
		const server = await harness.server();
		const o = await peer(server, "olga", { role: "owner" });
		const roles: string[] = [];
		o.made.conn.onRole((role) => roles.push(role));
		server.setRole("olga", "owner");
		insert(o.doc, 0, "owner text");
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")) === "owner text", "owner wrote");
		server.setRole("olga", "editor");
		await waitFor(() => roles.length === 1, "owner->editor event");
		insert(o.doc, 0, "e ");
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")) === "e owner text", "still writes as editor");
	});

	test("a viewer who is an editor by the next connect delivers what it held back during that handshake", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		let tokenRole: "viewer" | "editor" = "viewer";
		const v = await peer(server, "vera", { clock, token: () => fakeToken("vera", tokenRole) });
		const roles: string[] = [];
		v.made.conn.onRole((role) => roles.push(role));
		insert(v.doc, 0, "local only");
		await settle(40);
		assert.equal(textOf(server.doc(PROJECT, "doc1")), "");
		tokenRole = "editor";
		server.dropConnections();
		await waitFor(() => v.made.conn.status === "offline", "offline");
		await clock.tick();
		await waitFor(() => v.doc.serverSynced, "synced as editor");
		assert.deepEqual(roles, ["editor"]);
		assert.equal(v.made.conn.role, "editor");
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")) === "local only", "the held-back text reached the server");
		assert.equal(server.frames.filter((f) => f.login === "vera" && f.dropped).length, 0);
	});

	test("an editor demoted while offline sends nothing after reconnecting as a viewer", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		let tokenRole: "viewer" | "editor" = "editor";
		const e = await peer(server, "eve", { clock, token: () => fakeToken("eve", tokenRole) });
		insert(e.doc, 0, "synced ");
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")) === "synced ", "synced text on server");
		server.dropConnections();
		await waitFor(() => e.made.conn.status === "offline", "offline");
		insert(e.doc, 7, "offline edit");
		tokenRole = "viewer";
		await clock.tick();
		await waitFor(() => e.doc.serverSynced, "synced as viewer");
		assert.equal(e.made.conn.role, "viewer");
		await settle(60);
		assert.equal(textOf(server.doc(PROJECT, "doc1")), "synced ");
		assert.equal(server.frames.filter((f) => f.login === "eve" && f.dropped).length, 0);
		assert.equal(textOf(e.doc.ydoc), "synced offline edit", "the local copy keeps the edit");
	});
});

describe("server pushes", () => {
	test("kicked while online: status, role cleared, no reconnect, doc still usable locally", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		const b = await peer(server, "bob");
		a.doc.awareness.setLocalStateField("user", presence("alice"));
		await waitFor(() => b.doc.awareness.getStates().has(a.doc.awareness.clientID), "presence visible");
		server.kick("alice");
		await waitFor(() => a.made.conn.status === "kicked", "alice kicked");
		assert.equal(a.made.conn.closeReason, "kicked");
		assert.equal(a.made.conn.role, null);
		assert.deepEqual(a.made.conn.roster, []);
		assert.equal(a.doc.serverSynced, false);
		assert.equal(await a.doc.whenServerSynced(1000), false);
		insert(a.doc, 0, "after kick");
		assert.equal(textOf(a.doc.ydoc), "after kick");
		await settle(60);
		assert.equal(server.connectionCount, 2, "no reconnect");
		assert.equal(textOf(server.doc(PROJECT, "doc1")), "");
		await waitFor(() => !b.doc.awareness.getStates().has(a.doc.awareness.clientID), "alice's presence is gone for bob");
	});

	test("banned and project-deleted pushes end the connection with their own reasons", async () => {
		const server = await harness.server();
		const banned = await peer(server, "mallory");
		const watcher = await peer(server, "watcher");
		server.ban("mallory");
		await waitFor(() => banned.made.conn.status === "kicked", "banned");
		assert.equal(banned.made.conn.closeReason, "banned");
		server.deleteProject(PROJECT);
		await waitFor(() => watcher.made.conn.status === "deleted", "deleted");
		assert.equal(watcher.made.conn.closeReason, "deleted");
		assert.equal(watcher.made.conn.lastCloseCode, 4404);
		assert.equal(watcher.made.conn.role, null);
		const count = server.connectionCount;
		await settle(80);
		assert.equal(server.connectionCount, count);
	});

	test("doc-error messages are delivered to onDocError", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		const errors: Array<[string, string, string]> = [];
		const off = a.made.conn.onDocError((docId, code, message) => errors.push([docId, code, message]));
		server.clients[0]!.sendControl({ t: "doc-error", docId: "doc1", code: "too_large", message: "doc is full" });
		await waitFor(() => errors.length === 1, "doc error");
		assert.deepEqual(errors[0], ["doc1", "too_large", "doc is full"]);
		off();
		server.clients[0]!.sendControl({ t: "doc-error", docId: "doc1", code: "forbidden", message: "again" });
		await settle(50);
		assert.equal(errors.length, 1);
	});

	test("a role push before any change keeps working for several docs at once", async () => {
		const server = await harness.server();
		const a = await peer(server, "alice");
		const second = a.made.conn.openDoc("doc2");
		await second.whenServerSynced();
		server.setRole("alice", "viewer");
		await waitFor(() => a.made.conn.role === "viewer", "viewer");
		insert(a.doc, 0, "x");
		second.ydoc.getText("contents").insert(0, "y");
		await settle(60);
		assert.equal(server.frames.filter((f) => f.login === "alice" && f.kind === "sync-update").length, 0);
		server.setRole("alice", "editor");
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")) === "x" && textOf(server.doc(PROJECT, "doc2")) === "y", "both docs caught up");
	});
});

describe("pacing and the server's rate limit", () => {
	test("opening many docs never exceeds the configured frame rate", async () => {
		const server = await harness.server();
		const made = harness.connect(server, { timings: { sendBurst: 10, sendPerSecond: 150 } });
		await online(made);
		const handles = Array.from({ length: 40 }, (_, i) => made.conn.openDoc(`f_${String(i).padStart(24, "0")}`));
		const results = await Promise.all(handles.map((h) => h.whenServerSynced(15_000)));
		assert.ok(results.every(Boolean), "every doc synced");
		// the last awareness announcements may still be queued behind the pacing when the last doc reports synced
		await waitFor(() => server.frames.filter((f) => f.login === "alice" && f.kind === "awareness").length === 40, "all announcements delivered");
		const times = server.frames.filter((f) => f.login === "alice").map((f) => f.at).sort((a, b) => a - b);
		assert.equal(times.length, 40 * 4, "subscribe, step2, step1 and awareness for every doc (the auth frame is not attributed to a user)");
		let worst = 0;
		for (let i = 0, j = 0; i < times.length; i++) {
			while (times[i]! - times[j]! > 1000) j++;
			worst = Math.max(worst, i - j + 1);
		}
		// burst 10 plus 150 per second is at most 160 in any window (+ scheduling slack), far below the server's 200
		assert.ok(worst <= 185, `at most 185 frames in any second, saw ${worst}`);
	});
});
