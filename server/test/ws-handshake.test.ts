import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import WebSocket from "ws";
import { MSG_AWARENESS, MSG_CONTROL, MSG_SUBSCRIBE, MSG_SYNC, encodeFrame, frameAwareness, frameControl, frameSubscribe } from "../../shared/protocol.ts";
import * as encoding from "lib0/encoding";
import { makeProject, type ProjectFixture } from "./helpers/fixtures.ts";
import { ManualClock, startTestServer, type TestServer } from "./helpers/server.ts";
import { WsClient } from "./helpers/ws-client.ts";

const rawFrame = (type: number, docId: string, payload: Uint8Array = new Uint8Array()): Uint8Array =>
	encodeFrame(type, docId, (enc) => {
		for (const byte of payload) encoding.writeUint8(enc, byte);
	});

describe("websocket handshake", () => {
	let ts: TestServer;
	let f: ProjectFixture;
	const clock = new ManualClock();
	before(async () => {
		ts = await startTestServer({ clock, tuning: { authTimeoutMs: 400 } });
		f = await makeProject(ts);
	});
	after(async () => ts.cleanup());

	it("answers a valid auth with hello: user, role, project, server time and limits", async () => {
		const client = await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId);
		try {
			const hello = client.hello;
			assert.equal(hello.t, "hello");
			assert.equal(hello.user.id, f.editor.user.id);
			assert.equal(hello.user.login, f.editor.user.login);
			assert.equal(hello.role, "editor");
			assert.equal(hello.projectId, f.projectId);
			assert.equal(hello.serverTime, clock.now());
			assert.deepEqual(hello.limits, {
				maxBlobBytes: ts.srv.config.maxBlobBytes,
				maxProjectBytes: ts.srv.config.maxProjectBytes,
				maxMessageBytes: ts.srv.config.maxMessageBytes,
				maxMembers: ts.srv.config.maxMembers,
			});
		} finally {
			await client.close();
		}
		const viewer = await WsClient.open(ts.srv.wsUrl, f.viewer.token, f.projectId);
		assert.equal(viewer.hello.role, "viewer");
		await viewer.close();
		const owner = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
		assert.equal(owner.hello.role, "owner");
		await owner.close();
	});

	it("closes with 4401 when no auth frame arrives in time", async () => {
		const client = await WsClient.connect(ts.srv.wsUrl);
		const closed = await client.waitForClose();
		assert.equal(closed.code, 4401);
		assert.equal(client.all("error")[0]?.code, "unauthorized");
	});

	it("rejects bad, forged, expired and revoked tokens with 4401", async () => {
		const attempt = async (token: string): Promise<{ code: number; error?: any }> => {
			const client = await WsClient.connect(ts.srv.wsUrl);
			client.auth(token, f.projectId);
			const closed = await client.waitForClose();
			return { code: closed.code, error: client.all("error")[0] };
		};
		for (const token of ["", "garbage", "a.b.c", f.editor.token.slice(0, -3) + "abc"]) {
			const r = await attempt(token);
			assert.equal(r.code, 4401, JSON.stringify(token));
			assert.equal(r.error?.code, "unauthorized");
		}
		// revoked by logout-all
		const revoked = await ts.login("ws-revoked");
		await revoked.post("/api/auth/logout-all");
		assert.equal((await attempt(revoked.token)).code, 4401);
	});

	it("rejects an expired session token with 4401", async () => {
		const ownClock = new ManualClock();
		const own = await startTestServer({ clock: ownClock });
		try {
			const f2 = await makeProject(own);
			assert.ok(await WsClient.open(own.srv.wsUrl, f2.owner.token, f2.projectId));
			ownClock.advance(31 * 86_400_000);
			const client = await WsClient.connect(own.srv.wsUrl);
			client.auth(f2.owner.token, f2.projectId);
			assert.equal((await client.waitForClose()).code, 4401);
		} finally {
			await own.cleanup();
		}
	});

	it("closes with 4403 for banned users", async () => {
		const user = await ts.login("ws-banned");
		const projectId = await user.createProject("B");
		await ts.api.call("POST", `/api/admin/users/${encodeURIComponent(user.user.id)}/ban`, { token: ts.srv.adminToken, body: { banned: true } });
		const client = await WsClient.connect(ts.srv.wsUrl);
		client.auth(user.token, projectId);
		const closed = await client.waitForClose();
		assert.equal(closed.code, 4403);
		assert.equal(client.all("error")[0]?.code, "banned");
	});

	it("distinguishes unknown projects (4404) from projects you are not in (4403)", async () => {
		const attempt = async (token: string, projectId: string): Promise<number> => {
			const client = await WsClient.connect(ts.srv.wsUrl);
			client.auth(token, projectId);
			return (await client.waitForClose()).code;
		};
		assert.equal(await attempt(f.stranger.token, f.projectId), 4403, "not a member");
		assert.equal(await attempt(f.owner.token, "p_" + "0".repeat(24)), 4404, "unknown project");
		assert.equal(await attempt(f.owner.token, "nonsense"), 4404, "malformed id");
		assert.equal(await attempt(f.foreignGuest.token, f.projectId), 4403, "a guest of another project");
		const doomed = await f.owner.createProject("Doomed");
		await f.owner.del(`/api/projects/${doomed}`);
		assert.equal(await attempt(f.owner.token, doomed), 4404, "deleted project");
	});

	it("rejects an unsupported protocol version with 4409", async () => {
		for (const protocol of [2, 0, undefined, "1"]) {
			const client = await WsClient.connect(ts.srv.wsUrl);
			client.sendControl({ t: "auth", token: f.owner.token, projectId: f.projectId, ...(protocol === undefined ? {} : { protocol }) });
			assert.equal((await client.waitForClose()).code, 4409, `protocol ${JSON.stringify(protocol)}`);
			assert.equal(client.all("error")[0]?.code, "protocol_mismatch");
		}
	});

	it("anything before a successful auth closes with 4401", async () => {
		const first: Array<[string, Uint8Array]> = [
			["subscribe", frameSubscribe("index")],
			["control ping", frameControl({ t: "ping" })],
			["awareness", frameAwareness("index", new Uint8Array([0]))],
			["garbage", new Uint8Array([255, 255, 255, 255, 255])],
			["empty", new Uint8Array(0)],
			["auth without fields", frameControl({ t: "auth" } as never)],
		];
		for (const [name, bytes] of first) {
			const client = await WsClient.connect(ts.srv.wsUrl);
			client.sendRaw(bytes);
			const closed = await client.waitForClose();
			// An auth message without a protocol version is a protocol mismatch; everything else is "not authenticated".
			assert.ok(closed.code === 4401 || closed.code === 4409, `${name}: ${closed.code}`);
		}
	});

	it("refuses text frames (1003) and an oversized first frame", async () => {
		const text = await WsClient.connect(ts.srv.wsUrl);
		text.ws.send("hello");
		assert.equal((await text.waitForClose()).code, 1003);
		const big = await WsClient.connect(ts.srv.wsUrl);
		big.sendRaw(new Uint8Array(100_000).fill(7));
		// Over the pre-sign-in frame limit (64 KiB): the transport refuses it before it is buffered (1009, message too big).
		assert.equal((await big.waitForClose()).code, 1009);
	});

	it("only `GET /ws` upgrades; other paths are 404", async () => {
		for (const pathname of ["/", "/api/ws", "/ws/extra", "/websocket"]) {
			const outcome = await new Promise<string>((resolve) => {
				const ws = new WebSocket(`${ts.srv.wsUrl.replace(/\/ws$/, "")}${pathname}`);
				ws.on("unexpected-response", (_req, res) => resolve(`http ${res.statusCode}`));
				ws.on("open", () => resolve("open"));
				ws.on("error", () => resolve("error"));
			});
			assert.ok(outcome === "http 404" || outcome === "error", `${pathname}: ${outcome}`);
		}
	});

	it("answers application-level pings with pongs", async () => {
		const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
		try {
			client.sendControl({ t: "ping" });
			assert.equal((await client.waitForControl("pong")).t, "pong");
		} finally {
			await client.close();
		}
	});
});

describe("websocket framing and fuzzing", () => {
	let ts: TestServer;
	let f: ProjectFixture;
	before(async () => {
		ts = await startTestServer();
		f = await makeProject(ts);
	});
	after(async () => ts.cleanup());

	it("malformed frames close the connection with 1002; the server stays healthy", async () => {
		const bad: Array<[string, Uint8Array]> = [
			["empty frame", new Uint8Array(0)],
			["unknown type", rawFrame(9, "index")],
			["truncated varint", new Uint8Array([0x80])],
			["doc id too long", rawFrame(MSG_SUBSCRIBE, "x".repeat(70))],
			["doc id runs past the end", new Uint8Array([MSG_SUBSCRIBE, 50, 65, 66])],
			["control with garbage", rawFrame(MSG_CONTROL, "", new Uint8Array([5, 1, 2, 3, 4, 5]))],
			["control with a JSON array", frameControl([1, 2] as never)],
			["control without a type", frameControl({ x: 1 } as never)],
		];
		for (const [name, bytes] of bad) {
			const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			client.sendRaw(bytes);
			const closed = await client.waitForClose();
			assert.equal(closed.code, 1002, name);
		}
		assert.equal((await ts.api.get("/health")).status, 200);
	});

	it("bad sub-protocol payloads are answered with doc-error and the connection stays open", async () => {
		const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
		try {
			client.subscribe("d1");
			await client.waitUntil(() => (client.frames.length > 0 ? true : undefined));
			const probes: Array<[string, Uint8Array]> = [
				["sync without a type", rawFrame(MSG_SYNC, "d1")],
				["sync step1 with a truncated state vector", rawFrame(MSG_SYNC, "d1", new Uint8Array([0, 9, 1, 2]))],
				["sync step1 with a hostile state vector", rawFrame(MSG_SYNC, "d1", new Uint8Array([0, 6, 5, 255, 255, 255, 255, 15]))],
				["sync with an unknown type", rawFrame(MSG_SYNC, "d1", new Uint8Array([7]))],
				["sync update with garbage", rawFrame(MSG_SYNC, "d1", new Uint8Array([2, 4, 255, 255, 255, 255]))],
				["awareness with garbage", rawFrame(MSG_AWARENESS, "d1", new Uint8Array([3, 1, 2, 3]))],
				["awareness that is not an object", frameAwareness("d1", awarenessBytes([{ clientId: 77, clock: 1, state: '"text"' }]))],
				["awareness that is an array", frameAwareness("d1", awarenessBytes([{ clientId: 77, clock: 1, state: "[1,2]" }]))],
				["awareness with invalid JSON", frameAwareness("d1", awarenessBytes([{ clientId: 77, clock: 1, state: "{nope" }]))],
				["awareness with trailing bytes", frameAwareness("d1", Uint8Array.from([...awarenessBytes([{ clientId: 77, clock: 1, state: "{}" }]), 9, 9]))],
				["sync for a document that is not subscribed", rawFrame(MSG_SYNC, "never-subscribed", new Uint8Array([0, 1, 0]))],
				["subscribe with an illegal doc id", frameSubscribe("../etc")],
				["subscribe with an empty doc id", frameSubscribe("")],
			];
			for (const [name, bytes] of probes) {
				client.sendRaw(bytes);
				const error = await client.waitForControl("doc-error");
				assert.ok(["bad_request", "not_subscribed"].includes(error.code), `${name}: ${JSON.stringify(error)}`);
			}
			client.sendControl({ t: "ping" });
			assert.equal((await client.waitForControl("pong")).t, "pong", "still alive after all of that");
		} finally {
			await client.close();
		}
	});

	it("survives random frames on authenticated connections", async () => {
		let seed = 987654321;
		const rnd = (n: number): number => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed % n;
		};
		for (let round = 0; round < 25; round++) {
			const client = await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId);
			client.subscribe("fuzz-doc");
			for (let i = 0; i < 12; i++) {
				const length = rnd(60);
				const bytes = new Uint8Array(length);
				for (let j = 0; j < length; j++) bytes[j] = rnd(256);
				if (length > 0 && rnd(2) === 0) bytes[0] = rnd(5); // a plausible frame type
				client.sendRaw(bytes);
			}
			client.terminate();
		}
		await new Promise((r) => setTimeout(r, 100));
		assert.equal((await ts.api.get("/health")).status, 200);
		const ok = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
		const doc = await ok.openDoc("fuzz-doc");
		assert.equal(doc.synced, true);
		await ok.close();
	});
});

describe("websocket limits", () => {
	it("frames above CT_MAX_MESSAGE_BYTES close the connection with 1009", async () => {
		const ts = await startTestServer({ maxMessageBytes: 2048 });
		try {
			const f = await makeProject(ts);
			const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			client.sendRaw(rawFrame(MSG_SYNC, "d1", new Uint8Array(4000).fill(1)));
			assert.equal((await client.waitForClose()).code, 1009);
			const ok = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			ok.sendRaw(rawFrame(MSG_SUBSCRIBE, "d1"));
			await ok.waitUntil(() => (ok.frames.length > 0 ? true : undefined));
			assert.equal(ok.closed, null, "a frame under the limit is fine");
			await ok.close();
		} finally {
			await ts.cleanup();
		}
	});

	it("before signing in a peer may send only a small frame; after signing in the full limit applies", async () => {
		const ts = await startTestServer();
		try {
			const f = await makeProject(ts);
			// A stranger who sends 100 KB before authenticating is cut off at the transport level (1009) instead of being buffered.
			const stranger = await WsClient.connect(ts.srv.wsUrl);
			stranger.sendRaw(new Uint8Array(100_000).fill(1));
			assert.equal((await stranger.waitForClose()).code, 1009);
			// The same size from a signed-in member is an ordinary (here: unsubscribed) frame, the default limit is 8 MiB.
			const member = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			member.sendRaw(rawFrame(MSG_SYNC, "d1", new Uint8Array(200_000).fill(1)));
			const error = await member.waitForControl("doc-error");
			assert.equal(error.code, "not_subscribed");
			assert.equal(member.closed, null, "a big frame after sign-in is not a reason to close the connection");
			await member.close();
		} finally {
			await ts.cleanup();
		}
	});

	it("more than 200 messages per second closes the connection with 4429", async () => {
		const ts = await startTestServer();
		try {
			const f = await makeProject(ts);
			const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			for (let i = 0; i < 700; i++) client.sendControl({ t: "ping" });
			const closed = await client.waitForClose();
			assert.equal(closed.code, 4429);
			assert.equal((await ts.api.get("/health")).status, 200);
			// Staying under the rate is fine.
			const calm = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			for (let i = 0; i < 150; i++) calm.sendControl({ t: "ping" });
			await calm.waitUntil(() => (calm.all("pong").length >= 150 ? true : undefined));
			assert.equal(calm.closed, null);
			await calm.close();
		} finally {
			await ts.cleanup();
		}
	});

	it("awareness frames count as half a message, so a busy cursor session does not trip the limit", async () => {
		const ts = await startTestServer();
		try {
			const f = await makeProject(ts);
			const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			const doc = await client.openDoc("busy");
			const clientId = doc.ydoc.clientID;
			const frame = (clock: number) =>
				frameAwareness("busy", awarenessBytes([{ clientId, clock, state: JSON.stringify({ user: { id: f.owner.user.id }, canvas: { x: clock } }) }]));
			for (let i = 1; i <= 380; i++) client.sendRaw(frame(i));
			await new Promise((r) => setTimeout(r, 300));
			assert.equal(client.closed, null, "380 presence frames in a burst are within budget (380 × 0.5 = 190)");
			for (let i = 381; i <= 1100; i++) client.sendRaw(frame(i));
			assert.equal((await client.waitForClose()).code, 4429, "a flood of them is still stopped");
		} finally {
			await ts.cleanup();
		}
	});

	it("limits subscribed documents per connection", async () => {
		const ts = await startTestServer({ tuning: { maxSubscriptionsPerConn: 4 } });
		try {
			const f = await makeProject(ts);
			const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			for (let i = 0; i < 4; i++) client.subscribe(`doc-${i}`);
			client.subscribe("doc-0"); // again: not a new document
			client.subscribe("doc-over");
			const error = await client.waitForControl("doc-error");
			assert.equal(error.code, "too_many_docs");
			assert.equal(error.docId, "doc-over");
			client.unsubscribe("doc-1");
			client.subscribe("doc-over");
			await client.waitUntil(() => (client.frames.length >= 6 ? true : undefined));
			assert.equal(client.all("doc-error").length, 0, "room again after unsubscribing");
			assert.equal(client.closed, null);
			await client.close();
		} finally {
			await ts.cleanup();
		}
	});

	it("refuses more connections per address than allowed", async () => {
		const ts = await startTestServer({ tuning: { maxConnectionsPerIp: 3 } });
		try {
			const f = await makeProject(ts);
			const open: WsClient[] = [];
			for (let i = 0; i < 3; i++) open.push(await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId));
			await assert.rejects(() => WsClient.connect(ts.srv.wsUrl), (err: any) => err.statusCode === 429);
			await open[0].close();
			await new Promise((r) => setTimeout(r, 100));
			const again = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			open.push(again);
			for (const c of open) await c.close();
		} finally {
			await ts.cleanup();
		}
	});

	it("rate limits connection attempts per address", async () => {
		const ts = await startTestServer({ tuning: { rateWsConnectPerMin: 5 } });
		try {
			let refused = 0;
			for (let i = 0; i < 9; i++) {
				try {
					const c = await WsClient.connect(ts.srv.wsUrl);
					c.terminate();
				} catch (err: any) {
					if (err.statusCode === 429) refused++;
				}
			}
			assert.ok(refused >= 3, `refused ${refused}`);
		} finally {
			await ts.cleanup();
		}
	});

	it("drops consumers that cannot keep up", async () => {
		// A negative limit makes every send look like a backed-up socket.
		const ts = await startTestServer({ tuning: { wsMaxBufferedBytes: -1 } });
		try {
			const f = await makeProject(ts);
			const client = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			client.subscribe("d1");
			assert.equal((await client.waitForClose()).code, 1013);
		} finally {
			await ts.cleanup();
		}
	});

	it("drops silent peers and expired sessions when swept", async () => {
		const clock = new ManualClock();
		const ts = await startTestServer({ clock });
		try {
			const f = await makeProject(ts);
			const quiet = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
			ts.srv.app.hub.sweep(clock.now() + 74_000);
			await new Promise((r) => setTimeout(r, 50));
			assert.equal(quiet.closed, null, "a peer that spoke 74 s ago is still alive");
			ts.srv.app.hub.sweep(clock.now() + 76_000);
			assert.ok((await quiet.waitForClose()).code >= 1000);
			const session = await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId);
			clock.advance(31 * 86_400_000);
			session.sendControl({ t: "ping" }); // keeps it "alive" on the new clock
			await session.waitForControl("pong");
			ts.srv.app.hub.sweep(clock.now());
			assert.equal((await session.waitForClose()).code, 4401, "the token expired");
		} finally {
			await ts.cleanup();
		}
	});
});

function awarenessBytes(entries: Array<{ clientId: number; clock: number; state: string }>): Uint8Array {
	const enc = encoding.createEncoder();
	encoding.writeVarUint(enc, entries.length);
	for (const e of entries) {
		encoding.writeVarUint(enc, e.clientId);
		encoding.writeVarUint(enc, e.clock);
		encoding.writeVarString(enc, e.state);
	}
	return encoding.toUint8Array(enc);
}
