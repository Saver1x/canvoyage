// ProjectConnection: handshake, lifecycle, doc handles, whenServerSynced.
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { Server as NetServer, Socket } from "node:net";
import * as Y from "yjs";
import { ManualClock } from "../../src/core/clock.ts";
import { wsUrlFor, normalizeBaseUrl } from "../../src/core/net/url.ts";
import { fakeToken } from "../../src/core/testing/fake-server.ts";
import type { FakeAuthResult } from "../../src/core/testing/fake-server.ts";
import { Harness, PROJECT, online, settle, textOf, waitFor } from "./helpers.ts";
import type { TestConn } from "./helpers.ts";

const harness = new Harness();
afterEach(() => harness.dispose());

/** A fresh read of the identity fields (keeps TypeScript from narrowing them after earlier assertions). */
function readIdentity(made: TestConn) {
	return { role: made.conn.role, self: made.conn.self, limits: made.conn.limits };
}

describe("server address helpers", () => {
	test("wsUrlFor maps http(s) to ws(s) and appends /ws, keeping a path prefix", () => {
		assert.equal(wsUrlFor("http://127.0.0.1:8787"), "ws://127.0.0.1:8787/ws");
		assert.equal(wsUrlFor("https://canvas.example.org/"), "wss://canvas.example.org/ws");
		assert.equal(wsUrlFor("https://canvas.example.org/prefix//"), "wss://canvas.example.org/prefix/ws");
		assert.equal(wsUrlFor("https://canvas.example.org/p?token=abc#x"), "wss://canvas.example.org/p/ws");
	});

	test("normalizeBaseUrl rejects anything but plain http(s) addresses", () => {
		assert.equal(normalizeBaseUrl(" https://a.example/ "), "https://a.example");
		for (const bad of ["", "ws://a.example", "file:///x", "a.example", "https://u:p@a.example"]) assert.throws(() => normalizeBaseUrl(bad), Error, bad);
	});
});

describe("handshake", () => {
	test("auth frame first, then hello: status, role, limits, self", async () => {
		const tokens: Array<{ token: string; projectId: string }> = [];
		const server = await harness.server({
			authenticate: (token, projectId): FakeAuthResult => {
				tokens.push({ token, projectId });
				return { ok: true, user: { id: "dev:alice", login: "alice", name: "Alice", color: "#112233" }, role: "owner" };
			},
		});
		const made = harness.connect(server, { login: "alice", role: "owner", manualStart: true });
		assert.equal(made.conn.status, "idle");
		assert.equal(made.conn.projectId, PROJECT);
		assert.equal(made.conn.role, null);
		assert.equal(made.conn.self, null);
		assert.equal(made.conn.limits, null);
		made.conn.start();
		assert.equal(made.conn.status, "connecting");
		await online(made);
		assert.deepEqual(made.statuses, ["connecting", "online"]);
		const { role, self, limits } = readIdentity(made);
		assert.equal(role, "owner");
		assert.equal(self?.login, "alice");
		assert.equal(self?.color, "#112233");
		assert.equal(limits?.maxMessageBytes, 8 * 1024 * 1024);
		assert.deepEqual(tokens, [{ token: fakeToken("alice", "owner"), projectId: PROJECT }]);
		const auth = server.frames.find((f) => f.kind === "auth");
		assert.equal(auth?.control?.protocol, 1);
		assert.equal(auth?.control?.projectId, PROJECT);
		assert.equal(auth?.control?.client, "canvoyage-test/1");
		assert.equal(server.frames[0]?.kind, "auth", "nothing else is sent before auth");
	});

	test("the socket URL is derived from the base URL and never carries the token", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		await online(made);
		assert.deepEqual(made.adapter.urls, [`ws://127.0.0.1:${server.port}/ws`]);
		assert.equal(made.conn.url, made.adapter.urls[0]);
		assert.ok(!made.adapter.urls[0]!.includes("fake."));
	});

	test("onRole fires for the first role, onStatus listeners can unsubscribe", async () => {
		const server = await harness.server();
		const made = harness.connect(server, { manualStart: true });
		const roles: string[] = [];
		const late: string[] = [];
		made.conn.onRole((role) => roles.push(role));
		const off = made.conn.onStatus((status) => late.push(status));
		off();
		made.conn.start();
		await online(made);
		assert.deepEqual(roles, ["editor"]);
		assert.deepEqual(late, []);
	});

	test("a listener that throws does not break the connection", async () => {
		const server = await harness.server();
		const made = harness.connect(server, { manualStart: true });
		made.conn.onStatus(() => {
			throw new Error("listener bug");
		});
		made.conn.start();
		await online(made);
		assert.ok(made.log.has("listener failed", "error"));
	});

	test("start() is idempotent while connecting or online", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		made.conn.start();
		made.conn.start();
		await online(made);
		made.conn.start();
		assert.equal(server.connectionCount, 1);
		assert.equal(made.adapter.sockets.length, 1);
	});

	test("the token is read again at every connect", async () => {
		const seen: string[] = [];
		const server = await harness.server({
			authenticate: (token) => {
				seen.push(token);
				return { ok: true, user: { id: "dev:alice", login: "alice", name: "Alice", color: "#000000" }, role: "editor" };
			},
		});
		let generation = 0;
		const clock = new ManualClock();
		const made = harness.connect(server, { clock, token: () => `token-${++generation}` });
		await online(made);
		server.dropConnections();
		await waitFor(() => made.conn.status === "offline", "offline after drop");
		clock.advance(1000);
		await online(made);
		assert.equal(seen.length, 2);
		assert.notEqual(seen[0], seen[1]);
		assert.ok(seen[1]!.startsWith("token-"));
	});

	test("no token at all: unauthorized at once, no socket, and start() works after signing in", async () => {
		const server = await harness.server();
		let token: string | null = null;
		let failures = 0;
		const made = harness.connect(server, { token: () => token, onAuthFailure: () => failures++ });
		assert.equal(made.conn.status, "unauthorized");
		assert.equal(made.adapter.sockets.length, 0);
		assert.equal(failures, 1);
		token = fakeToken("alice");
		made.conn.start();
		await online(made);
		assert.equal(failures, 1);
		assert.deepEqual(made.statuses, ["unauthorized", "connecting", "online"]);
	});

	test("a rejected token ends in 'unauthorized', calls onAuthFailure once and never reconnects", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		let failures = 0;
		const made = harness.connect(server, { clock, token: () => "garbage", onAuthFailure: () => failures++ });
		await waitFor(() => made.conn.status === "unauthorized", "unauthorized");
		assert.equal(failures, 1);
		assert.equal(made.conn.closeReason, "unauthorized");
		assert.equal(made.conn.lastCloseCode, 4401);
		clock.advance(120_000);
		await settle();
		assert.equal(server.connectionCount, 1);
		assert.equal(clock.pendingCount, 0, "no timer is left running");
		assert.equal(made.conn.role, null);
	});

	test("after 'unauthorized' a new token and start() reconnect", async () => {
		const server = await harness.server();
		let token = "garbage";
		const made = harness.connect(server, { token: () => token });
		await waitFor(() => made.conn.status === "unauthorized", "unauthorized");
		token = fakeToken("alice");
		made.conn.start();
		await online(made);
		assert.equal(made.conn.closeReason, null, "a working connection has no end reason");
		assert.equal(made.conn.lastCloseCode, 4401, "the last close stays visible as a diagnostic");
		assert.equal(made.conn.role, "editor");
	});

	test("a deleted project at connect time ends in 'deleted'", async () => {
		const server = await harness.server();
		server.deleteProject(PROJECT);
		const made = harness.connect(server);
		await waitFor(() => made.conn.status === "deleted", "deleted");
		assert.equal(made.conn.closeReason, "not_found");
		assert.equal(made.conn.lastCloseCode, 4404);
		await settle(60);
		assert.equal(server.connectionCount, 1);
	});

	test("a banned account ends in 'kicked' with reason 'banned'", async () => {
		const server = await harness.server();
		server.ban("alice");
		const made = harness.connect(server, { login: "alice" });
		await waitFor(() => made.conn.status === "kicked", "kicked");
		assert.equal(made.conn.closeReason, "banned");
		assert.equal(made.conn.role, null);
	});

	test("a protocol mismatch (4409) ends the connection for good", async () => {
		const server = await harness.server();
		server.failAuth({ ok: false, code: "protocol", message: "too old", closeCode: 4409 });
		const made = harness.connect(server);
		await waitFor(() => made.conn.status === "closed", "closed");
		assert.equal(made.conn.closeReason, "protocol");
		await settle(60);
		assert.equal(server.connectionCount, 1);
		made.conn.start();
		assert.equal(made.conn.status, "closed", "start() cannot revive a finished connection");
	});

	test("a server error without close code or fatal flag does not end the connection", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		await online(made);
		server.clients[0]!.sendControl({ t: "error", code: "server_error", message: "oops" });
		await waitFor(() => made.log.has("server error: server_error", "warn"), "warning logged");
		assert.equal(made.conn.status, "online");
	});

	test("a fatal server error flag ends the connection even if the server forgets to close the socket", async () => {
		const server = await harness.server();
		const made = harness.connect(server, { timings: { endGraceMs: 40 } });
		await online(made);
		server.clients[0]!.sendControl({ t: "error", code: "forbidden", message: "no", fatal: true });
		await waitFor(() => made.conn.status === "kicked", "kicked by fatal error");
		assert.equal(made.conn.closeReason, "forbidden");
		await waitFor(() => server.closures.length === 1, "socket closed by the client");
		await settle(60);
		assert.equal(server.connectionCount, 1, "no reconnect");
	});

	test("an announced end waits for the server's close so the close code is known", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		await online(made);
		server.kick("alice");
		await waitFor(() => made.conn.status === "kicked", "kicked");
		assert.equal(made.conn.lastCloseCode, 4403);
		assert.equal(made.conn.closeReason, "kicked");
		assert.equal(made.conn.role, null);
	});

	test("hello timeout: the socket is dropped after 10 s and the next attempt succeeds", async () => {
		const server = await harness.server();
		server.setSilentAuth(true);
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		await waitFor(() => server.frames.some((f) => f.kind === "auth"), "auth received by the silent server");
		clock.advance(9_999);
		await settle(20);
		assert.equal(made.conn.status, "connecting");
		clock.advance(1);
		await waitFor(() => made.conn.status === "offline", "offline after hello timeout");
		assert.ok(made.log.has("no hello", "warn"));
		server.setSilentAuth(false);
		clock.advance(1000);
		await online(made);
		assert.equal(server.connectionCount, 2);
	});

	test("a socket that never opens is abandoned after the connect timeout", async () => {
		// A TCP server that accepts connections but never answers the WebSocket upgrade.
		const held: Socket[] = [];
		const blackhole: NetServer = createServer((socket) => held.push(socket));
		await new Promise<void>((resolve) => blackhole.listen(0, "127.0.0.1", resolve));
		try {
			const port = (blackhole.address() as { port: number }).port;
			const clock = new ManualClock();
			const real = await harness.server();
			const made = harness.connect(real, { clock, manualStart: true });
			// point the connection at the black hole through a second connection object
			const stuck = harness.connect({ ...real, httpUrl: `http://127.0.0.1:${port}` } as typeof real, { clock, manualStart: true });
			stuck.conn.start();
			await waitFor(() => held.length === 1, "TCP connection accepted");
			assert.equal(stuck.conn.status, "connecting");
			clock.advance(19_999);
			await settle(20);
			assert.equal(stuck.conn.status, "connecting");
			clock.advance(1);
			await waitFor(() => stuck.conn.status === "offline", "offline after connect timeout");
			assert.ok(stuck.log.has("did not accept the connection", "warn"));
			void made;
		} finally {
			for (const socket of held) socket.destroy();
			await new Promise<void>((resolve) => blackhole.close(() => resolve()));
		}
	});
});

describe("stop", () => {
	test("stop() closes with 1000, sets 'closed' and is idempotent", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		await online(made);
		const first = made.conn.stop();
		const second = made.conn.stop();
		assert.equal(first, second);
		await first;
		assert.equal(made.conn.status, "closed");
		await waitFor(() => server.closures.length === 1, "server saw the close");
		assert.equal(server.closures[0]!.code, 1000);
		assert.deepEqual(made.statuses.slice(-1), ["closed"]);
	});

	test("stop() cancels a pending reconnect and leaves no timers behind", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		await online(made);
		assert.ok(clock.pendingCount > 0, "keep-alive and stability timers are running");
		server.dropConnections();
		await waitFor(() => made.conn.status === "offline", "offline");
		assert.ok(clock.pendingCount >= 1);
		await made.conn.stop();
		assert.equal(clock.pendingCount, 0);
		clock.advance(600_000);
		await settle(30);
		assert.equal(server.connectionCount, 1, "no reconnect after stop");
	});

	test("stop() while connecting prevents the connection from ever completing", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		assert.equal(made.conn.status, "connecting");
		await made.conn.stop();
		assert.equal(made.conn.status, "closed");
		await settle(60);
		assert.equal(made.conn.status, "closed");
		assert.equal(server.clients.length, 0);
	});

	test("after stop, start() is ignored and openDoc throws", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		await online(made);
		await made.conn.stop();
		made.conn.start();
		assert.equal(made.conn.status, "closed");
		assert.throws(() => made.conn.openDoc("index"), /stopped/);
		await made.conn.closeDoc("index");
	});

	test("stop() flushes persistence of open docs and settles pending waiters", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		const handle = made.conn.openDoc("doc1");
		await handle.localReady;
		handle.ydoc.getText("contents").insert(0, "saved");
		const waiting = handle.whenServerSynced(60_000);
		await made.conn.stop();
		assert.equal(await waiting, false);
		const stored = await made.store.getUpdates("srv/proj/doc/doc1");
		assert.equal(stored.length, 1, "compacted into one state");
		const copy = new Y.Doc();
		Y.applyUpdate(copy, stored[0]!);
		assert.equal(copy.getText("contents").toString(), "saved");
	});
});

describe("doc handles", () => {
	test("openDoc is idempotent per doc id and works before the connection is online", async () => {
		const server = await harness.server();
		const made = harness.connect(server, { manualStart: true });
		const one = made.conn.openDoc("index");
		const two = made.conn.openDoc("index");
		assert.equal(one, two);
		assert.equal(one.docId, "index");
		assert.ok(one.ydoc instanceof Y.Doc);
		assert.notEqual(made.conn.openDoc("other"), one);
		await one.localReady;
		made.conn.start();
		await online(made);
		await waitFor(() => one.serverSynced, "index synced");
		assert.ok(server.hasDoc(PROJECT, "index"));
	});

	test("invalid doc ids are rejected", async () => {
		const server = await harness.server();
		const made = harness.connect(server, { manualStart: true });
		for (const bad of ["", "a b", "a/b", "../x", "x".repeat(65), "ü", "a\nb"]) assert.throws(() => made.conn.openDoc(bad), /Invalid doc id/, JSON.stringify(bad));
		assert.doesNotThrow(() => made.conn.openDoc("f_0123456789abcdef01234567"));
		assert.doesNotThrow(() => made.conn.openDoc("x".repeat(64)));
	});

	test("closeDoc releases the handle; openDoc afterwards creates a fresh one with the saved state", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		await online(made);
		const first = made.conn.openDoc("doc1");
		await waitFor(() => first.serverSynced, "synced");
		first.ydoc.getText("contents").insert(0, "hello");
		await made.conn.closeDoc("doc1");
		await waitFor(() => server.frames.some((f) => f.kind === "unsubscribe" && f.docId === "doc1"), "unsubscribe seen");
		const second = made.conn.openDoc("doc1");
		assert.notEqual(second, first);
		await second.localReady;
		assert.equal(textOf(second.ydoc), "hello");
		await waitFor(() => second.serverSynced, "synced again");
		assert.equal(await first.whenServerSynced(10), false);
	});

	test("closeDoc on an unknown doc resolves, concurrent closeDoc calls share one operation", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		await online(made);
		await made.conn.closeDoc("never-opened");
		made.conn.openDoc("doc1");
		const a = made.conn.closeDoc("doc1");
		const b = made.conn.closeDoc("doc1");
		assert.equal(a, b);
		await a;
	});

	test("the index doc is subscribed first, whatever the open order", async () => {
		const server = await harness.server();
		const made = harness.connect(server, { manualStart: true });
		for (const id of ["f_a", "f_b", "index", "f_c"]) made.conn.openDoc(id);
		made.conn.start();
		await online(made);
		await waitFor(() => server.frames.filter((f) => f.kind === "subscribe").length === 4, "four subscriptions");
		const order = server.frames.filter((f) => f.kind === "subscribe").map((f) => f.docId);
		assert.deepEqual(order, ["index", "f_a", "f_b", "f_c"]);
	});

	test("every subscribed doc runs the y-protocols exchange: step1 answered by step2, then our step1", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		await online(made);
		const handle = made.conn.openDoc("doc1");
		await waitFor(() => handle.serverSynced, "synced");
		const kinds = server.frames.filter((f) => f.docId === "doc1").map((f) => f.kind);
		assert.deepEqual(kinds.slice(0, 3), ["subscribe", "sync-step2", "sync-step1"]);
	});
});

describe("whenServerSynced and onSynced", () => {
	test("resolves false at once when nothing is connecting (idle, closed, unauthorized)", async () => {
		const server = await harness.server();
		const made = harness.connect(server, { manualStart: true });
		const handle = made.conn.openDoc("doc1");
		const started = Date.now();
		assert.equal(await handle.whenServerSynced(60_000), false);
		assert.ok(Date.now() - started < 500);
		const unauthorized = harness.connect(server, { token: () => "bad" });
		const h2 = unauthorized.conn.openDoc("doc1");
		await waitFor(() => unauthorized.conn.status === "unauthorized", "unauthorized");
		assert.equal(await h2.whenServerSynced(60_000), false);
	});

	test("resolves true as soon as the doc is synced and stays true afterwards", async () => {
		const server = await harness.server();
		server.doc(PROJECT, "doc1").getText("contents").insert(0, "from server");
		const made = harness.connect(server);
		const handle = made.conn.openDoc("doc1");
		assert.equal(await handle.whenServerSynced(), true);
		assert.equal(handle.serverSynced, true);
		assert.equal(textOf(handle.ydoc), "from server");
		assert.equal(await handle.whenServerSynced(), true);
	});

	test("while connecting it waits for the sync; a silent server makes it time out on the clock", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		await online(made);
		server.setMuted(true); // hello is already through; the doc's step1 will never arrive
		const handle = made.conn.openDoc("doc1");
		const pending = handle.whenServerSynced(5000);
		let resolved: boolean | null = null;
		void pending.then((value) => (resolved = value));
		await settle(40);
		assert.equal(resolved, null, "still waiting");
		clock.advance(4999);
		await settle(10);
		assert.equal(resolved, null);
		clock.advance(1);
		assert.equal(await pending, false);
		assert.equal(handle.serverSynced, false);
	});

	test("losing the connection resolves waiters with false and clears serverSynced", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		const handle = made.conn.openDoc("doc1");
		await online(made);
		await waitFor(() => handle.serverSynced, "synced");
		server.setMuted(true);
		server.dropConnections();
		await waitFor(() => made.conn.status === "offline", "offline");
		assert.equal(handle.serverSynced, false);
		assert.equal(await handle.whenServerSynced(60_000), false);
	});

	test("onSynced fires on the first sync and after every reconnect; unsubscribe works", async () => {
		const server = await harness.server();
		const clock = new ManualClock();
		const made = harness.connect(server, { clock });
		const handle = made.conn.openDoc("doc1");
		let count = 0;
		let removed = 0;
		handle.onSynced(() => count++);
		const off = handle.onSynced(() => removed++);
		off();
		await waitFor(() => count === 1, "first sync");
		server.dropConnections();
		await waitFor(() => made.conn.status === "offline", "offline");
		clock.advance(1000);
		await waitFor(() => count === 2, "synced again");
		assert.equal(removed, 0);
		assert.equal(handle.serverSynced, true);
	});

	test("a sync that completes before the localReady promise of a late doc still works for docs opened while online", async () => {
		const server = await harness.server();
		const made = harness.connect(server);
		await online(made);
		const late = made.conn.openDoc("late");
		assert.equal(await late.whenServerSynced(), true);
	});
});
