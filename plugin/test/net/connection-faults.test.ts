// ProjectConnection under faults: reconnect backoff, close codes, dead sockets, malformed frames, size guards.
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import * as encoding from "lib0/encoding";
import { ManualClock } from "../../src/core/clock.ts";
import { FAKE_LIMITS, fakeToken } from "../../src/core/testing/fake-server.ts";
import type { FakeServer } from "../../src/core/testing/fake-server.ts";
import { MemoryDocStore } from "../../src/core/store/memory-store.ts";
import {
	MSG_AWARENESS,
	MSG_CONTROL,
	MSG_SYNC,
	encodeFrame,
	frameAwareness,
	frameControl,
	frameSyncUpdate,
} from "../../../shared/protocol.ts";
import { Harness, PROJECT, online, presence, settle, textOf, waitFor } from "./helpers.ts";
import type { TestConn } from "./helpers.ts";

const harness = new Harness();
afterEach(() => harness.dispose());

/** Wait until the connection is offline with only its reconnect timer pending; returns the virtual delay of that timer. */
async function pendingReconnectDelay(made: TestConn, clock: ManualClock): Promise<number> {
	await waitFor(() => made.conn.status === "offline" && clock.pendingCount === 1, "offline with one pending timer");
	return (clock.nextDue() as number) - clock.now();
}

const pings = (server: FakeServer) => server.frames.filter((f) => f.kind === "ping").length;

describe("reconnect backoff", () => {
	test("the delay doubles from 1 s up to the 30 s cap while the server stays away", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		await online(made);
		await server.stop();
		const delays: number[] = [];
		for (let i = 0; i < 8; i++) {
			delays.push(await pendingReconnectDelay(made, clock));
			assert.equal(made.conn.status, "offline");
			await clock.tick();
			await waitFor(() => made.adapter.sockets.length === i + 2, `attempt ${i + 2} made`);
		}
		assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
		await server.start();
		await pendingReconnectDelay(made, clock);
		await clock.tick();
		await online(made);
	});

	test("jitter spreads the delay between 80% and 120%", async () => {
		const server = await harness.server();
		for (const [random, expected] of [[0, 800], [1, 1200]] as const) {
			const clock = new ManualClock();
			const made = harness.connect(server, { clock, random: () => random });
			await online(made);
			server.dropConnections();
			assert.equal(await pendingReconnectDelay(made, clock), expected);
			await made.conn.stop();
		}
	});

	test("a connection that flaps keeps its backoff; one that stayed up for 10 s starts over", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		await online(made);
		server.dropConnections();
		assert.equal(await pendingReconnectDelay(made, clock), 1000);
		await clock.tick();
		await online(made);
		assert.equal(made.conn.reconnectAttempt, 1);
		server.dropConnections();
		assert.equal(await pendingReconnectDelay(made, clock), 2000, "dropped again right away: the delay doubles");
		await clock.tick();
		await online(made);
		assert.equal(made.conn.reconnectAttempt, 2);
		clock.advance(10_000);
		assert.equal(made.conn.reconnectAttempt, 0, "stable for 10 s");
		server.dropConnections();
		assert.equal(await pendingReconnectDelay(made, clock), 1000);
	});

	test("a server that is down at start: offline, then connected as soon as it returns", async () => {
		const server = await harness.server();
		await server.stop();
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		assert.equal(made.conn.status, "connecting");
		assert.equal(await pendingReconnectDelay(made, clock), 1000);
		await server.start();
		await clock.tick();
		await online(made);
		assert.deepEqual(made.statuses, ["connecting", "offline", "connecting", "online"]);
	});

	test("reconnectNow() skips the wait and is a no-op in other states", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		await online(made);
		made.conn.reconnectNow();
		assert.equal(made.adapter.sockets.length, 1, "online: nothing happens");
		await server.stop();
		for (let i = 0; i < 3; i++) {
			await pendingReconnectDelay(made, clock);
			await clock.tick();
			await waitFor(() => made.adapter.sockets.length === i + 2, `attempt ${i + 2}`);
		}
		assert.ok((await pendingReconnectDelay(made, clock)) >= 8000);
		await server.start();
		made.conn.reconnectNow();
		await online(made);
		assert.equal(clock.pendingCount, 2, "keep-alive and stability timers only (the old backoff timer is gone)");
	});

	test("a stop during the backoff wait never connects again", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		await online(made);
		server.dropConnections();
		await pendingReconnectDelay(made, clock);
		await made.conn.stop();
		assert.equal(clock.pendingCount, 0);
		clock.advance(100_000);
		await settle(40);
		assert.equal(server.connectionCount, 1);
	});
});

describe("close codes", () => {
	const fatal: Array<[number, string, string]> = [
		[4401, "unauthorized", "unauthorized"],
		[4403, "kicked", "forbidden"],
		[4404, "deleted", "deleted"],
		[4409, "closed", "protocol"],
	];
	for (const [code, status, reason] of fatal) {
		test(`${code} is final: status '${status}', no reconnect`, async () => {
			const server = await harness.server();
			const clock = new ManualClock();
			let authFailures = 0;
			const made = harness.connect(server, { clock, onAuthFailure: () => authFailures++ });
			await online(made);
			server.closeConnections(code, "bye");
			await waitFor(() => made.conn.status === status, `status ${status}`);
			assert.equal(made.conn.lastCloseCode, code);
			assert.equal(made.conn.closeReason, reason);
			assert.equal(authFailures, code === 4401 ? 1 : 0);
			assert.equal(clock.pendingCount, 0, "nothing scheduled");
			clock.advance(300_000);
			await settle(50);
			assert.equal(server.connectionCount, 1);
			if (code === 4403 || code === 4404) assert.equal(made.conn.role, null);
		});
	}

	const transient: number[] = [1000, 1001, 1009, 1011, 4000, 4500, 4429];
	for (const code of transient) {
		test(`${code} reconnects after a backoff`, async () => {
			const server = await harness.server();
			const clock = new ManualClock();
			const made = harness.connect(server, { clock });
			await online(made);
			server.closeConnections(code, "temporary");
			const delay = await pendingReconnectDelay(made, clock);
			assert.equal(delay, code === 4429 ? 4000 : 1000, code === 4429 ? "rate limiting waits longer" : "normal first backoff");
			assert.equal(made.conn.lastCloseCode, code);
			await clock.tick();
			await online(made);
			assert.equal(server.connectionCount, 2);
		});
	}

	test("a dropped connection (no close frame) is just another outage", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		await online(made);
		server.dropConnections();
		await pendingReconnectDelay(made, clock);
		assert.equal(made.conn.lastCloseCode, 1006);
	});

	test("rejection on reconnect (token expired meanwhile) ends in 'unauthorized'", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		let valid = true;
		let failures = 0;
		const made = harness.connect(server, { clock, token: () => (valid ? fakeToken("alice") : "expired"), onAuthFailure: () => failures++ });
		await online(made);
		valid = false;
		server.dropConnections();
		await pendingReconnectDelay(made, clock);
		await clock.tick();
		await waitFor(() => made.conn.status === "unauthorized", "unauthorized on reconnect");
		assert.equal(failures, 1);
		assert.equal(clock.pendingCount, 0);
	});

	test("a broken hello (no user) is dropped and retried, not trusted", async () => {
		let breakIt = true;
		const server = await harness.server({
			transformHello: (hello) => (breakIt ? { ...hello, user: undefined } : hello),
		});
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		await waitFor(() => made.log.has("invalid hello", "error"), "invalid hello noticed");
		assert.equal(made.conn.status, "offline");
		assert.equal(made.conn.role, null);
		assert.equal(made.conn.self, null);
		breakIt = false;
		await clock.tick();
		await online(made);
		assert.equal(made.conn.role, "editor");
	});

	test("a hello for another project is a protocol violation: the connection ends", async () => {
		const server = await harness.server({ transformHello: (hello) => ({ ...hello, projectId: "p_aaaaaaaaaaaaaaaaaaaaaaaa" }) });
		const made = harness.connect(server);
		await waitFor(() => made.conn.status === "closed", "closed");
		assert.equal(made.conn.closeReason, "protocol");
		assert.ok(made.log.has("another project", "error"));
	});

	test("a second hello while online is ignored", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		await online(made);
		server.clients[0]!.sendControl({ t: "hello", user: { id: "dev:evil", login: "evil", name: "Evil", color: "#000000" }, role: "owner", projectId: PROJECT, serverTime: 0, limits: FAKE_LIMITS });
		await waitFor(() => made.log.has("unexpected hello", "warn"), "ignored");
		assert.equal(made.conn.self?.login, "alice");
		assert.equal(made.conn.role, "editor");
	});

	test("a throwing getToken at reconnect time ends in 'unauthorized' instead of crashing", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		let explode = false;
		const made = harness.connect(server, {
			clock,
			token: () => {
				if (explode) throw new Error("keychain locked");
				return fakeToken("alice");
			},
		});
		await online(made);
		explode = true;
		server.dropConnections();
		await pendingReconnectDelay(made, clock);
		await clock.tick();
		await waitFor(() => made.conn.status === "unauthorized", "unauthorized");
		assert.ok(made.log.has("getToken failed", "error"));
	});
});

describe("keep-alive and dead sockets", () => {
	test("a ping goes out every 25 s and the answers keep the connection alive", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		await online(made);
		assert.equal(pings(server), 0);
		for (let i = 1; i <= 12; i++) {
			clock.advance(25_000);
			await waitFor(() => pings(server) === i, `ping #${i}`);
			await waitFor(() => made.adapter.sockets[0]!.receivedFrames >= 1 + i + 1 - 1, `pong #${i}`);
			await settle(5);
		}
		assert.equal(made.conn.status, "online");
		assert.equal(made.adapter.sockets.length, 1, "five minutes of virtual time, one socket");
		assert.equal(server.connectionCount, 1);
	});

	test("75 s without any frame closes the socket (code 4000) and reconnects", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		await online(made);
		server.setMuted(true);
		clock.advance(25_000);
		await waitFor(() => pings(server) === 1, "first ping");
		clock.advance(25_000);
		await waitFor(() => pings(server) === 2, "second ping");
		assert.equal(made.conn.status, "online", "50 s of silence is still tolerated");
		clock.advance(24_999);
		assert.equal(made.conn.status, "online");
		clock.advance(1);
		assert.equal(made.conn.status, "offline", "dead after 75 s");
		assert.ok(made.log.has("no data from the server", "warn"));
		await waitFor(() => server.closures.length === 1, "server saw the closure");
		assert.equal(server.closures[0]!.code, 4000);
		assert.equal(pings(server), 2, "no third ping on a dead socket");
		server.setMuted(false);
		await pendingReconnectDelay(made, clock);
		await clock.tick();
		await online(made);
		assert.equal(server.connectionCount, 2);
	});

	test("any incoming frame counts as a sign of life, not only pongs", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		await online(made);
		server.setMuted(true);
		clock.advance(60_000);
		server.setMuted(false);
		server.clients[0]!.sendControl({ t: "online", users: [] });
		await waitFor(() => made.adapter.sockets[0]!.receivedFrames >= 3, "frame arrived");
		clock.advance(60_000);
		await settle(20);
		assert.equal(made.conn.status, "online", "the frame at t=60 s reset the 75 s window");
	});

	test("a sleeping laptop (clock jumps hours ahead) reconnects at the next keep-alive tick", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		await online(made);
		server.setMuted(true);
		clock.advance(8 * 3600 * 1000);
		await waitFor(() => made.conn.status === "offline" || made.conn.status === "connecting", "reconnecting after the jump");
		server.setMuted(false);
	});
});

describe("malformed input from the server", () => {
	test("garbage frames of every kind are ignored and counted; the doc and the connection survive", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		const doc = made.conn.openDoc("doc1");
		assert.equal(await doc.whenServerSynced(), true);
		const client = server.clients[0]!;
		const bad: Uint8Array[] = [
			new Uint8Array([]),
			new Uint8Array([255, 255, 255, 255, 255, 255, 255]),
			new Uint8Array([0]),
			new Uint8Array([0, 200, 1]),
			new Uint8Array([9, 0]),
			new Uint8Array([4, 0, 3, 1, 2, 3]),
			encodeFrame(MSG_SYNC, "doc1", (enc) => encoding.writeVarUint(enc, 7)),
			encodeFrame(MSG_SYNC, "doc1", (enc) => {
				encoding.writeVarUint(enc, 2);
				encoding.writeVarUint8Array(enc, new Uint8Array([1, 2, 3, 4, 5]));
			}),
			encodeFrame(MSG_SYNC, "doc1", (enc) => {
				encoding.writeVarUint(enc, 1);
				encoding.writeVarUint(enc, 99999);
			}),
			encodeFrame(MSG_AWARENESS, "doc1", (enc) => encoding.writeVarUint8Array(enc, new Uint8Array([5, 1, 2]))),
			encodeFrame(MSG_AWARENESS, "doc1", (enc) => encoding.writeVarUint(enc, 12345)),
			encodeFrame(MSG_CONTROL, "", (enc) => encoding.writeVarString(enc, "{not json")),
			encodeFrame(MSG_CONTROL, "", (enc) => encoding.writeVarString(enc, "[1,2,3]")),
			encodeFrame(MSG_CONTROL, "", (enc) => encoding.writeVarString(enc, JSON.stringify({ no: "type field" }))),
			encodeFrame(MSG_CONTROL, "", (enc) => encoding.writeVarString(enc, JSON.stringify({ t: 5 }))),
			encodeFrame(MSG_SYNC, "x".repeat(70), (enc) => encoding.writeVarUint(enc, 0)),
		];
		for (const frame of bad) client.send(frame);
		client.sendText("this is text, not binary");
		await waitFor(() => made.conn.malformedFrames >= bad.length - 3, "garbage counted");
		assert.equal(made.conn.status, "online");
		assert.equal(textOf(doc.ydoc), "");
		// the connection still works both ways
		server.doc(PROJECT, "doc1").getText("contents").insert(0, "still fine");
		await waitFor(() => textOf(doc.ydoc) === "still fine", "valid update after the garbage");
		doc.ydoc.getText("contents").insert(0, ">");
		await waitFor(() => textOf(server.doc(PROJECT, "doc1")) === ">still fine", "and in the other direction");
		assert.ok(made.log.has("malformed frame", "warn"));
		assert.equal(made.conn.status, "online");
	});

	test("well-formed frames the client does not expect are ignored quietly", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		const doc = made.conn.openDoc("doc1");
		await doc.whenServerSynced();
		const client = server.clients[0]!;
		client.send(frameSyncUpdate("not-subscribed", new Uint8Array([0, 0])));
		client.send(frameAwareness("not-subscribed", new Uint8Array([0])));
		client.send(frameControl({ t: "pong" }));
		client.sendControl({ t: "something-new", extra: 1 });
		client.send(encodeFrame(2, "doc1"));
		client.send(encodeFrame(3, "doc1"));
		await settle(60);
		assert.equal(made.conn.status, "online");
		assert.equal(made.conn.malformedFrames, 0);
	});

	test("a corrupt step2 never marks the doc synced", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		await online(made);
		server.setMuted(true);
		const doc = made.conn.openDoc("doc1");
		await waitFor(() => server.frames.some((f) => f.kind === "subscribe" && f.docId === "doc1"), "subscribed");
		server.setMuted(false);
		const client = server.clients[0]!;
		// the server's step1 never came (muted); a bare step2 is garbage for a doc that has not run the exchange
		client.send(
			encodeFrame(MSG_SYNC, "doc1", (enc) => {
				encoding.writeVarUint(enc, 1);
				encoding.writeVarUint8Array(enc, new Uint8Array([9, 9, 9]));
			}),
		);
		await settle(60);
		assert.equal(doc.serverSynced, false);
		assert.equal(made.conn.status, "online");
	});

	test("a doc update larger than the incoming size guard is dropped, small ones still pass", async () => {
		const server = await harness.server();
		const made = harness.connect(server, { timings: { maxIncomingBytes: 3000 } });
		const doc = made.conn.openDoc("doc1");
		await doc.whenServerSynced();
		const serverText = server.doc(PROJECT, "doc1").getText("contents");
		serverText.insert(0, "x".repeat(10_000));
		await waitFor(() => made.conn.malformedFrames === 1, "big frame dropped");
		assert.equal(textOf(doc.ydoc), "");
		assert.ok(made.log.has("size guard", "warn"));
		assert.equal(made.conn.status, "online");
		server.doc(PROJECT, "other").getText("contents").insert(0, "ok");
		const other = made.conn.openDoc("other");
		await other.whenServerSynced();
		assert.equal(textOf(other.ydoc), "ok");
	});
});

describe("outgoing size guard", () => {
	const small = { ...FAKE_LIMITS, maxMessageBytes: 2000 };

	test("an update above the server's message limit is not sent: onDocError('too_large'), no 1009 loop", async () => {
		const server = await harness.server({ limits: small, maxMessageBytes: 2000 });
		const made = harness.connect(server);
		const doc = made.conn.openDoc("doc1");
		await doc.whenServerSynced();
		assert.equal(made.conn.limits?.maxMessageBytes, 2000);
		const errors: Array<[string, string]> = [];
		made.conn.onDocError((docId, code) => errors.push([docId, code]));
		doc.ydoc.getText("contents").insert(0, "y".repeat(5000));
		await waitFor(() => errors.length === 1, "doc error");
		assert.deepEqual(errors[0], ["doc1", "too_large"]);
		await settle(60);
		assert.equal(made.conn.status, "online", "the server never saw the oversized frame");
		assert.equal(server.closures.length, 0);
		assert.equal(server.frames.filter((f) => f.kind === "sync-update").length, 0);
		assert.equal(textOf(doc.ydoc).length, 5000, "the local copy keeps the text");
		assert.ok(made.log.has("above the server limit", "error"));
	});

	test("a state too large for step2 is reported and leaves the doc unsynced but the connection up", async () => {
		const server = await harness.server({ limits: small, maxMessageBytes: 2000 });
		const store = new MemoryDocStore();
		const first = harness.connect(server, { manualStart: true, store });
		const d1 = first.conn.openDoc("doc1");
		await d1.localReady;
		d1.ydoc.getText("contents").insert(0, "z".repeat(6000));
		await first.conn.stop();
		const second = harness.connect(server, { store });
		const d2 = second.conn.openDoc("doc1");
		const errors: string[] = [];
		second.conn.onDocError((_docId, code) => errors.push(code));
		await waitFor(() => errors.includes("too_large"), "too_large reported");
		assert.equal(await d2.whenServerSynced(100), false);
		assert.equal(second.conn.status, "online");
		assert.equal(textOf(d2.ydoc).length, 6000);
	});
});

describe("limits of the protocol", () => {
	test("docs beyond the server's subscription limit stay local, are reported, and get a slot when another doc closes", async () => {
		const server = await harness.server();
		const made = harness.connect(server, { timings: { maxSubscribedDocs: 3 } });
		const errors: Array<[string, string]> = [];
		made.conn.onDocError((docId, code) => errors.push([docId, code]));
		await online(made);
		const ids = ["f_a", "f_b", "f_c", "f_d", "f_e"];
		const handles = ids.map((id) => made.conn.openDoc(id));
		await waitFor(() => errors.length === 2, "two docs refused");
		assert.deepEqual(errors, [["f_d", "too_many_docs"], ["f_e", "too_many_docs"]]);
		await waitFor(() => handles.slice(0, 3).every((h) => h.serverSynced), "the first three docs synced");
		assert.deepEqual(
			handles.map((h) => h.serverSynced),
			[true, true, true, false, false],
		);
		assert.equal(server.frames.filter((f) => f.kind === "subscribe").length, 3);
		handles[3]!.ydoc.getText("contents").insert(0, "local only");
		assert.equal(textOf(handles[3]!.ydoc), "local only");
		await made.conn.closeDoc("f_a");
		await waitFor(() => handles[3]!.serverSynced, "f_d took the free slot");
		assert.equal(handles[4]!.serverSynced, false);
		await waitFor(() => textOf(server.doc(PROJECT, "f_d")) === "local only", "its local text reached the server");
	});

	test("an awareness state above the server's size cap is not sent, a normal one is", async () => {
		const server = await harness.server();
		const a = harness.connect(server, { login: "alice", timings: { awarenessThrottleMs: 0 } });
		const doc = a.conn.openDoc("doc1");
		await doc.whenServerSynced();
		const b = harness.connect(server, { login: "bob" });
		const bd = b.conn.openDoc("doc1");
		await bd.whenServerSynced();
		doc.awareness.setLocalStateField("huge", "x".repeat(70_000));
		await waitFor(() => a.log.has("too large to share", "warn"), "warning logged");
		await settle(60);
		assert.equal(bd.awareness.getStates().get(doc.awareness.clientID)?.huge, undefined);
		assert.equal(a.log.entries.filter((e) => e.text.includes("too large to share")).length, 1, "warned once");
		doc.awareness.setLocalState({ user: presence("alice") });
		await waitFor(() => (bd.awareness.getStates().get(doc.awareness.clientID) as { user?: unknown } | undefined)?.user !== undefined, "a small state goes through");
		assert.equal(a.conn.status, "online");
	});
});

describe("hanging and failing stores", () => {
	test("stop() does not wait forever for a store that never answers", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const inner = new MemoryDocStore();
		let hang = false;
		const store = new Proxy(inner, {
			get(target, property, receiver) {
				const value = Reflect.get(target, property, receiver) as unknown;
				if (property === "replace" || property === "appendUpdate") {
					return (...args: unknown[]) => (hang ? new Promise(() => {}) : (value as (...a: unknown[]) => unknown).apply(target, args));
				}
				return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
			},
		});
		const made = harness.connect(server, { clock, store });
		const doc = made.conn.openDoc("doc1");
		await doc.whenServerSynced();
		hang = true;
		doc.ydoc.getText("contents").insert(0, "never saved");
		let stopped = false;
		const stopping = made.conn.stop().then(() => (stopped = true));
		await settle(40);
		assert.equal(stopped, false, "waiting for the store");
		clock.advance(5000);
		await stopping;
		assert.equal(stopped, true);
		assert.equal(made.conn.status, "closed");
	});
});
