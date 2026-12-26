// The fake server itself: other tests rely on it, so its protocol behaviour is pinned down here.
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import type { RawData } from "ws";
import * as Y from "yjs";
import * as decoding from "lib0/decoding";
import {
	MSG_CONTROL,
	MSG_SYNC,
	PROTOCOL_VERSION,
	decodeFrame,
	frameControl,
	frameSubscribe,
	frameSyncStep1,
	frameSyncUpdate,
	frameUnsubscribe,
	readControl,
} from "../../../shared/protocol.ts";
import { fakeToken } from "../../src/core/testing/fake-server.ts";
import { Harness, PROJECT, sleep, waitFor } from "./helpers.ts";

const harness = new Harness();
afterEach(() => harness.dispose());

/** A bare protocol client: sends exactly what it is told and records what it receives. */
class RawClient {
	readonly ws: WebSocket;
	readonly frames: Array<{ type: number; docId: string; control?: Record<string, unknown>; decoder: decoding.Decoder }> = [];
	closeCode: number | null = null;

	constructor(url: string) {
		this.ws = new WebSocket(url);
		this.ws.on("message", (data: RawData) => {
			const frame = decodeFrame(new Uint8Array(data as Buffer));
			if (!frame) return;
			const entry: RawClient["frames"][number] = { type: frame.type, docId: frame.docId, decoder: frame.decoder };
			if (frame.type === MSG_CONTROL) entry.control = readControl(frame.decoder) ?? undefined;
			this.frames.push(entry);
		});
		this.ws.on("close", (code: number) => (this.closeCode = code));
		this.ws.on("error", () => {});
	}
	opened(): Promise<void> {
		return new Promise((resolve, reject) => {
			if (this.ws.readyState === WebSocket.OPEN) resolve();
			this.ws.once("open", () => resolve());
			this.ws.once("error", reject);
		});
	}
	send(bytes: Uint8Array): void {
		this.ws.send(bytes);
	}
	auth(token: string, projectId = PROJECT, protocol = PROTOCOL_VERSION): void {
		this.send(frameControl({ t: "auth", token, projectId, protocol, client: "raw" }));
	}
	controls(t: string): Array<Record<string, unknown>> {
		return this.frames.filter((f) => f.control?.t === t).map((f) => f.control as Record<string, unknown>);
	}
}

describe("fake server: HTTP", () => {
	test("routes match methods and :params, later registrations win, unknown routes are JSON 404", async () => {
		const server = await harness.server();
		server.route("GET", "/api/things/:id", (r) => ({ json: { id: r.params.id, q: r.query.get("q") } }));
		server.route("GET", "/api/things/special", () => ({ json: { special: true } }));
		const get = async (path: string, method = "GET") => {
			const response = await fetch(`${server.httpUrl}${path}`, { method });
			return { status: response.status, body: (await response.json().catch(() => null)) as unknown };
		};
		assert.deepEqual(await get("/api/things/a%20b?q=1"), { status: 200, body: { id: "a b", q: "1" } });
		assert.deepEqual(await get("/api/things/special"), { status: 200, body: { special: true } });
		const missing = await get("/api/nothing");
		assert.equal(missing.status, 404);
		assert.deepEqual(missing.body, { error: { code: "not_found", message: "No such route" } });
		assert.equal((await get("/api/things/a", "DELETE")).status, 404);
		assert.equal((await get("/health")).status, 200);
		assert.equal(server.requests.length, 5);
		assert.equal(server.requests[0]!.url, "/api/things/a%20b?q=1");
	});

	test("a handler that throws becomes a 500 JSON error, a handler can delay or reset the connection", async () => {
		const server = await harness.server();
		server.route("GET", "/boom", () => {
			throw new Error("handler bug");
		});
		server.route("GET", "/slow", () => ({ delayMs: 60, json: { slow: true } }));
		server.route("GET", "/reset", () => ({ destroy: true }));
		const boom = await fetch(`${server.httpUrl}/boom`);
		assert.equal(boom.status, 500);
		assert.equal(((await boom.json()) as { error: { message: string } }).error.message, "handler bug");
		const started = Date.now();
		assert.deepEqual(await (await fetch(`${server.httpUrl}/slow`)).json(), { slow: true });
		assert.ok(Date.now() - started >= 50);
		await assert.rejects(fetch(`${server.httpUrl}/reset`));
	});

	test("clearRoutes restores only the defaults", async () => {
		const server = await harness.server();
		server.route("GET", "/x", () => ({ json: 1 }));
		server.clearRoutes();
		assert.equal((await fetch(`${server.httpUrl}/x`)).status, 404);
		assert.equal((await fetch(`${server.httpUrl}/api/config`)).status, 200);
	});
});

describe("fake server: WebSocket protocol", () => {
	test("auth answers hello with user, role, project and limits; the roster follows", async () => {
		const server = await harness.server();
		const client = new RawClient(server.wsUrl);
		await client.opened();
		client.auth(fakeToken("alice", "owner"));
		await waitFor(() => client.controls("hello").length === 1, "hello");
		const hello = client.controls("hello")[0]!;
		assert.equal((hello.user as { login: string }).login, "alice");
		assert.equal(hello.role, "owner");
		assert.equal(hello.projectId, PROJECT);
		assert.equal((hello.limits as { maxMembers: number }).maxMembers, 100);
		await waitFor(() => client.controls("online").length >= 1, "roster");
		assert.equal((client.controls("online")[0]!.users as unknown[]).length, 1);
		client.ws.close();
	});

	test("bad tokens, a wrong protocol and frames before auth close the socket with the documented codes", async () => {
		const server = await harness.server();
		const bad = new RawClient(server.wsUrl);
		await bad.opened();
		bad.auth("nope");
		await waitFor(() => bad.closeCode === 4401, "4401 for a bad token");
		assert.equal(bad.controls("error")[0]!.code, "unauthorized");

		const old = new RawClient(server.wsUrl);
		await old.opened();
		old.auth(fakeToken("alice"), PROJECT, 99);
		await waitFor(() => old.closeCode === 4409, "4409 for a protocol mismatch");

		const rude = new RawClient(server.wsUrl);
		await rude.opened();
		rude.send(frameSubscribe("doc1"));
		await waitFor(() => rude.closeCode === 4401, "4401 for a frame before auth");

		const text = new RawClient(server.wsUrl);
		await text.opened();
		text.ws.send("hello");
		await waitFor(() => text.closeCode === 4401, "4401 for a text frame before auth");
	});

	test("an unauthenticated socket is closed after the auth timeout", async () => {
		const server = await harness.server({ authTimeoutMs: 80 });
		const client = new RawClient(server.wsUrl);
		await client.opened();
		await waitFor(() => client.closeCode === 4401, "auth timeout");
	});

	test("banned users and deleted projects are refused at auth", async () => {
		const server = await harness.server();
		server.ban("mallory");
		server.deleteProject("p_dead");
		const banned = new RawClient(server.wsUrl);
		await banned.opened();
		banned.auth(fakeToken("mallory"));
		await waitFor(() => banned.closeCode === 4403, "banned");
		const gone = new RawClient(server.wsUrl);
		await gone.opened();
		gone.auth(fakeToken("alice"), "p_dead");
		await waitFor(() => gone.closeCode === 4404, "deleted");
	});

	test("only /ws upgrades; other paths are refused", async () => {
		const server = await harness.server();
		const client = new RawClient(`ws://127.0.0.1:${server.port}/elsewhere`);
		await assert.rejects(client.opened());
	});

	test("subscribe → step1 from the server, step1 from us → step2, updates are relayed to others but not echoed", async () => {
		const server = await harness.server();
		const a = new RawClient(server.wsUrl);
		const b = new RawClient(server.wsUrl);
		for (const [client, login] of [[a, "alice"], [b, "bob"]] as const) {
			await client.opened();
			client.auth(fakeToken(login));
			await waitFor(() => client.controls("hello").length === 1, `${login} hello`);
			client.send(frameSubscribe("doc1"));
			await waitFor(() => client.frames.some((f) => f.type === MSG_SYNC), `${login} got step1`);
		}
		const mine = new Y.Doc();
		mine.getText("t").insert(0, "relay me");
		const update = Y.encodeStateAsUpdate(mine);
		a.send(frameSyncUpdate("doc1", update));
		await waitFor(() => b.frames.filter((f) => f.type === MSG_SYNC).length === 2, "bob got the update");
		assert.equal(server.doc(PROJECT, "doc1").getText("t").toString(), "relay me");
		await sleep(40);
		assert.equal(a.frames.filter((f) => f.type === MSG_SYNC).length, 1, "alice does not get her own update back");
		// step1 from a client is answered with step2 carrying the state
		a.send(frameSyncStep1("doc1", new Y.Doc()));
		await waitFor(() => a.frames.filter((f) => f.type === MSG_SYNC).length === 2, "step2 reply");
		const reply = a.frames.filter((f) => f.type === MSG_SYNC)[1]!;
		assert.equal(decoding.readVarUint(reply.decoder), 1, "message type step2");
		const copy = new Y.Doc();
		Y.applyUpdate(copy, decoding.readVarUint8Array(reply.decoder));
		assert.equal(copy.getText("t").toString(), "relay me");
	});

	test("a viewer's writes are dropped and answered with doc-error forbidden; step1 is still answered", async () => {
		const server = await harness.server();
		const viewer = new RawClient(server.wsUrl);
		await viewer.opened();
		viewer.auth(fakeToken("vera", "viewer"));
		await waitFor(() => viewer.controls("hello").length === 1, "hello");
		viewer.send(frameSubscribe("doc1"));
		await waitFor(() => viewer.frames.some((f) => f.type === MSG_SYNC), "step1");
		const doc = new Y.Doc();
		doc.getText("t").insert(0, "nope");
		viewer.send(frameSyncUpdate("doc1", Y.encodeStateAsUpdate(doc)));
		await waitFor(() => viewer.controls("doc-error").length === 1, "doc-error");
		assert.equal(viewer.controls("doc-error")[0]!.code, "forbidden");
		assert.equal(server.doc(PROJECT, "doc1").getText("t").toString(), "");
		assert.equal(server.frames.filter((f) => f.login === "vera" && f.dropped === "viewer").length, 1);
		viewer.send(frameSyncStep1("doc1", new Y.Doc()));
		await waitFor(() => viewer.frames.filter((f) => f.type === MSG_SYNC).length === 2, "step2 for the viewer");
	});

	test("unsubscribing stops the relay; frames for docs we are not subscribed to are dropped", async () => {
		const server = await harness.server();
		const a = new RawClient(server.wsUrl);
		await a.opened();
		a.auth(fakeToken("alice"));
		await waitFor(() => a.controls("hello").length === 1, "hello");
		a.send(frameSubscribe("doc1"));
		await waitFor(() => server.subscribers(PROJECT, "doc1").length === 1, "subscribed");
		a.send(frameUnsubscribe("doc1"));
		await waitFor(() => server.subscribers(PROJECT, "doc1").length === 0, "unsubscribed");
		a.send(frameSyncUpdate("doc1", Y.encodeStateAsUpdate(new Y.Doc())));
		await waitFor(() => server.frames.some((f) => f.dropped === "not subscribed"), "dropped");
	});

	test("oversized frames close the socket with 1009", async () => {
		const server = await harness.server({ maxMessageBytes: 1000 });
		const client = new RawClient(server.wsUrl);
		await client.opened();
		client.auth(fakeToken("alice"));
		await waitFor(() => client.controls("hello").length === 1, "hello");
		client.send(new Uint8Array(5000));
		await waitFor(() => client.closeCode === 1009, "1009");
	});

	test("stop and start keep the port and the docs; restart with resetState forgets them", async () => {
		const server = await harness.server();
		const port = server.port;
		server.doc(PROJECT, "doc1").getText("t").insert(0, "kept");
		await server.stop();
		assert.equal(server.listening, false);
		await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
		await server.start();
		assert.equal(server.port, port);
		assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
		assert.equal(server.doc(PROJECT, "doc1").getText("t").toString(), "kept");
		await server.restart({ resetState: true });
		assert.equal(server.port, port);
		assert.equal(server.hasDoc(PROJECT, "doc1"), false);
	});

	test("close() is final and idempotent", async () => {
		const server = await harness.server();
		await server.close();
		await server.close();
		await server.start();
		assert.equal(server.listening, false);
	});

	test("faults: mute, delay, silent auth and forced auth failure", async () => {
		const server = await harness.server();
		server.setSilentAuth(true);
		const silent = new RawClient(server.wsUrl);
		await silent.opened();
		silent.auth(fakeToken("alice"));
		await sleep(60);
		assert.equal(silent.controls("hello").length, 0);
		silent.ws.close();
		server.setSilentAuth(false);

		server.failAuth({ ok: false, code: "unauthorized", message: "forced", closeCode: 4401 });
		const failing = new RawClient(server.wsUrl);
		await failing.opened();
		failing.auth(fakeToken("alice"));
		await waitFor(() => failing.closeCode === 4401, "forced failure");
		server.failAuth(null);

		const slow = new RawClient(server.wsUrl);
		await slow.opened();
		server.setDelay(80);
		const started = Date.now();
		slow.auth(fakeToken("alice"));
		await waitFor(() => slow.controls("hello").length === 1, "delayed hello");
		assert.ok(Date.now() - started >= 70);
		server.setDelay(0);
		server.setMuted(true);
		slow.send(frameControl({ t: "ping" }));
		await sleep(60);
		assert.equal(slow.controls("pong").length, 0);
		server.setMuted(false);
		slow.send(frameControl({ t: "ping" }));
		await waitFor(() => slow.controls("pong").length === 1, "pong");
	});
});
