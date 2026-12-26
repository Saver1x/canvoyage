import assert from "node:assert/strict";
import * as net from "node:net";
import { after, before, describe, it } from "node:test";
import { RateLimiter } from "../src/http/ratelimit.ts";
import { rateKey } from "../src/http/ip.ts";
import { makeProject, pngBytes, putBlob } from "./helpers/fixtures.ts";
import { GithubEmulator } from "./helpers/github-emulator.ts";
import { ManualClock, startTestServer, type TestServer } from "./helpers/server.ts";
import { sleep } from "./helpers/wait.ts";

/** Send raw bytes to the server and collect everything it answers until it closes the connection (or `waitMs`). */
function raw(port: number, text: string | Buffer, waitMs = 1500, keepOpen = false): Promise<{ data: string; closed: boolean; closedAfterMs: number }> {
	return new Promise((resolve) => {
		const started = Date.now();
		const socket = net.connect(port, "127.0.0.1", () => socket.write(text));
		let data = "";
		let closed = false;
		socket.on("data", (d) => (data += d.toString("latin1")));
		socket.on("error", () => undefined);
		socket.on("close", () => {
			closed = true;
			resolve({ data, closed, closedAfterMs: Date.now() - started });
		});
		setTimeout(() => {
			if (!closed) {
				if (!keepOpen) socket.destroy();
				resolve({ data, closed: false, closedAfterMs: Date.now() - started });
			}
		}, waitMs);
	});
}

describe("rate limiter", () => {
	it("refills over time and reports when to retry", () => {
		let now = 0;
		const limiter = new RateLimiter(() => now);
		for (let i = 0; i < 10; i++) assert.ok(limiter.take("a", "k", 10, 10).ok);
		const denied = limiter.take("a", "k", 10, 10);
		assert.equal(denied.ok, false);
		assert.equal(denied.retryAfterSeconds, 6, "10 per minute: one token every 6 seconds");
		now += 5_999;
		assert.equal(limiter.take("a", "k", 10, 10).ok, false);
		now += 2;
		assert.ok(limiter.take("a", "k", 10, 10).ok);
		now += 3_600_000;
		for (let i = 0; i < 10; i++) assert.ok(limiter.take("a", "k", 10, 10).ok, "a long pause refills the bucket, but never beyond its capacity");
		assert.equal(limiter.take("a", "k", 10, 10).ok, false);
	});

	it("keeps buckets apart by category and key", () => {
		const limiter = new RateLimiter(() => 0);
		assert.ok(limiter.take("auth", "1.1.1.1", 1, 1).ok);
		assert.equal(limiter.take("auth", "1.1.1.1", 1, 1).ok, false);
		assert.ok(limiter.take("auth", "2.2.2.2", 1, 1).ok);
		assert.ok(limiter.take("api", "1.1.1.1", 1, 1).ok);
	});

	it("bounds its memory and sweeps idle buckets", () => {
		let now = 0;
		const limiter = new RateLimiter(() => now, 100);
		for (let i = 0; i < 1000; i++) limiter.take("a", `ip-${i}`, 5, 5);
		assert.ok(limiter.size <= 100);
		now += 20 * 60_000;
		assert.ok(limiter.sweep() > 0);
		assert.equal(limiter.size, 0);
	});

	it("limits IPv6 clients by their /64 network and treats mapped IPv4 addresses as IPv4", () => {
		assert.equal(rateKey("203.0.113.9"), "203.0.113.9");
		assert.equal(rateKey("::ffff:203.0.113.9"), "203.0.113.9");
		assert.equal(rateKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), rateKey("2001:db8:1:2::1"));
		assert.notEqual(rateKey("2001:db8:1:2::1"), rateKey("2001:db8:1:3::1"));
		assert.equal(rateKey("::1"), "0000:0000:0000:0000::/64");
		assert.equal(rateKey("unknown"), "unknown");
	});
});

describe("per-address limits on the server", () => {
	const limits = { rateAuthPerMin: 10, rateAuthPollPerMin: 30, rateApiPerMin: 300, rateBlobPutPerMin: 60 };

	it("auth endpoints: 10 per minute, then 429 with Retry-After", async () => {
		const clock = new ManualClock();
		const ts = await startTestServer({ clock, tuning: limits });
		try {
			const statuses: number[] = [];
			let last: any;
			for (let i = 0; i < 12; i++) {
				last = await ts.api.post("/api/auth/dev", { login: `rl-${i}` });
				statuses.push(last.status);
			}
			assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 429, 429]);
			assert.equal(last.json.error.code, "rate_limited");
			assert.equal(last.headers.get("retry-after"), "6");
			const guest = await ts.api.post("/api/auth/guest", { code: "x".repeat(16), name: "n" });
			assert.equal(guest.status, 429, "guest login shares the auth bucket");
			// Other endpoints are not affected.
			assert.equal((await ts.api.get("/health")).status, 200);
			clock.advance(7_000);
			assert.equal((await ts.api.post("/api/auth/dev", { login: "rl-after" })).status, 200, "a token came back");
		} finally {
			await ts.cleanup();
		}
	});

	it("the device-flow poll has its own, larger bucket (clients poll every few seconds)", async () => {
		const github = await GithubEmulator.start();
		const ts = await startTestServer({ githubClientId: "c", githubApiBase: github.url, githubOauthBase: github.url, tuning: limits });
		try {
			github.enqueueDevice(["pending"]);
			const start = await ts.api.post("/api/auth/device/start");
			for (let i = 0; i < 10; i++) await ts.api.post("/api/auth/device/start");
			assert.equal((await ts.api.post("/api/auth/device/start")).status, 429, "start is limited to 10 a minute");
			let ok = 0;
			let limited = 0;
			for (let i = 0; i < 35; i++) {
				const r = await ts.api.post("/api/auth/device/poll", { deviceCode: start.json.deviceCode });
				if (r.status === 200) ok++;
				else if (r.status === 429) limited++;
			}
			assert.equal(ok, 30, "30 polls a minute are fine");
			assert.equal(limited, 5);
		} finally {
			await ts.cleanup();
			await github.close();
		}
	});

	it("general API: 300 per minute (shrunk here), refilling over time", async () => {
		const clock = new ManualClock();
		const ts = await startTestServer({ clock, tuning: { ...limits, rateApiPerMin: 20 } });
		try {
			let denied: any = null;
			let ok = 0;
			for (let i = 0; i < 26; i++) {
				const r = await ts.api.get("/health");
				if (r.status === 200) ok++;
				else denied = r;
			}
			assert.equal(ok, 20);
			assert.equal(denied.status, 429);
			assert.equal(denied.headers.get("retry-after"), "3");
			assert.equal(denied.json.error.code, "rate_limited");
			clock.advance(3_100);
			assert.equal((await ts.api.get("/health")).status, 200);
			assert.equal((await ts.api.get("/health")).status, 429);
		} finally {
			await ts.cleanup();
		}
	});

	it("blob uploads: 60 per minute (shrunk here), counted separately from reads", async () => {
		const ts = await startTestServer({ tuning: { ...limits, rateBlobPutPerMin: 3 } });
		try {
			const f = await makeProject(ts);
			// The fixture already made one upload, so two of the three are left.
			const results: number[] = [];
			for (let i = 0; i < 5; i++) results.push((await putBlob(f.owner, ts.api, f.projectId, pngBytes(`rl-${i}`))).status);
			assert.deepEqual(results, [201, 201, 429, 429, 429]);
			const limited = await putBlob(f.owner, ts.api, f.projectId, pngBytes("rl-more"));
			assert.equal(limited.json.error.code, "rate_limited");
			assert.ok(Number(limited.headers.get("retry-after")) >= 1);
			assert.equal((await f.owner.get(`/api/projects/${f.projectId}/blobs/${f.blobHash}`)).status, 200, "downloads are not charged to the upload bucket");
		} finally {
			await ts.cleanup();
		}
	});

	it("without CT_TRUST_PROXY the forwarding headers are ignored: everyone behind one address shares a bucket", async () => {
		const ts = await startTestServer({ tuning: { ...limits, rateAuthPerMin: 2 } });
		try {
			const call = (xff: string) => ts.api.call("POST", "/api/auth/dev", { body: { login: "x" + Math.random().toString(36).slice(2, 8) }, headers: { "X-Forwarded-For": xff, "CF-Connecting-IP": xff } });
			assert.equal((await call("198.51.100.1")).status, 200);
			assert.equal((await call("198.51.100.2")).status, 200);
			assert.equal((await call("198.51.100.3")).status, 429, "a spoofed header buys nothing");
		} finally {
			await ts.cleanup();
		}
	});

	it("with CT_TRUST_PROXY the first forwarded address (or Cloudflare's header) identifies the client", async () => {
		const ts = await startTestServer({ trustProxy: true, tuning: { ...limits, rateAuthPerMin: 2 } });
		try {
			const call = (headers: Record<string, string>) => ts.api.call("POST", "/api/auth/dev", { body: { login: "y" + Math.random().toString(36).slice(2, 8) }, headers });
			assert.equal((await call({ "X-Forwarded-For": "198.51.100.1, 10.0.0.1" })).status, 200);
			assert.equal((await call({ "X-Forwarded-For": "198.51.100.1, 10.0.0.2" })).status, 200);
			assert.equal((await call({ "X-Forwarded-For": "198.51.100.1" })).status, 429, "same first entry, same bucket");
			assert.equal((await call({ "X-Forwarded-For": "198.51.100.7" })).status, 200, "another client has its own bucket");
			// Cloudflare's own header wins over an X-Forwarded-For that a client may have stuffed.
			assert.equal((await call({ "CF-Connecting-IP": "198.51.100.9", "X-Forwarded-For": "198.51.100.1" })).status, 200);
			// Garbage is not trusted: the socket address is used instead.
			const a = await call({ "X-Forwarded-For": "not an address" });
			const b = await call({ "X-Forwarded-For": "also not" });
			const c = await call({ "X-Forwarded-For": "<script>" });
			assert.deepEqual([a.status, b.status, c.status], [200, 200, 429]);
		} finally {
			await ts.cleanup();
		}
	});
});

describe("HTTP hardening", () => {
	let ts: TestServer;
	before(async () => {
		ts = await startTestServer();
	});
	after(async () => ts.cleanup());

	it("limits JSON bodies to 64 KB", async () => {
		const alice = await ts.login("big-body");
		const pad = (n: number): string => JSON.stringify({ name: "x", pad: "y".repeat(n) });
		const ok = await alice.call("POST", "/api/projects", { raw: pad(60_000), headers: { "Content-Type": "application/json" } });
		assert.equal(ok.status, 200, "just under the limit is accepted");
		const tooBig = await alice.call("POST", "/api/projects", { raw: pad(70_000), headers: { "Content-Type": "application/json" } });
		assert.equal(tooBig.status, 413);
		assert.equal(tooBig.json.error.code, "too_large");
		// Without a Content-Length (chunked) the limit still holds.
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (let i = 0; i < 20; i++) controller.enqueue(new TextEncoder().encode("x".repeat(5000)));
				controller.close();
			},
		});
		let status = 0;
		try {
			const r = await fetch(`${ts.srv.url}/api/projects`, { method: "POST", headers: { Authorization: `Bearer ${alice.token}`, "Content-Type": "application/json" }, body, duplex: "half" } as RequestInit);
			status = r.status;
		} catch {
			status = -1;
		}
		assert.ok(status === 413 || status === -1, `chunked: ${status}`);
		assert.equal((await ts.api.get("/health")).status, 200);
	});

	it("answers malformed bodies with 400", async () => {
		const alice = await ts.login("bad-body");
		const call = (raw: string | undefined, headers: Record<string, string> = {}) => alice.call("POST", "/api/projects", { raw, headers: { "Content-Type": "application/json", ...headers } });
		assert.equal((await call("{nope")).status, 400);
		assert.equal((await call("[1,2]")).status, 400);
		assert.equal((await call('"text"')).status, 400);
		assert.equal((await call("null")).status, 400);
		assert.equal((await call("")).status, 400);
		assert.equal((await call(undefined)).status, 400);
		assert.equal((await call('{"name":"x"}', { "Content-Encoding": "gzip" })).status, 400);
		assert.equal((await call(`{"name":"x"${" ".repeat(10)}`)).status, 400, "truncated JSON");
		const poison = await call('{"name":"fine","__proto__":{"polluted":true}}');
		assert.equal(poison.status, 200, "a __proto__ key is just data");
		assert.equal(({} as Record<string, unknown>).polluted, undefined);
	});

	it("sends protective headers on every kind of answer, and no CORS headers", async () => {
		const alice = await ts.login("headers");
		const samples = [
			await ts.api.get("/health"),
			await ts.api.get("/api/config"),
			await ts.api.get("/api/me", alice.token),
			await ts.api.get("/api/me"),
			await ts.api.get("/no/such/route"),
			await ts.api.get("/join/" + "A".repeat(16)),
			await ts.api.get("/admin"),
		];
		for (const r of samples) {
			assert.equal(r.headers.get("x-content-type-options"), "nosniff", String(r.status));
			assert.equal(r.headers.get("referrer-policy"), "no-referrer");
			assert.equal(r.headers.get("x-frame-options"), "DENY");
			assert.equal(r.headers.get("cross-origin-resource-policy"), "same-origin");
			assert.equal(r.headers.get("cache-control"), "no-store");
			assert.equal(r.headers.get("x-powered-by"), null);
			assert.equal(r.headers.get("server"), null);
			for (const name of r.headers.keys()) assert.ok(!name.startsWith("access-control-"), `unexpected CORS header ${name}`);
		}
		const withOrigin = await ts.api.call("GET", "/api/config", { headers: { Origin: "https://evil.example" } });
		assert.equal(withOrigin.headers.get("access-control-allow-origin"), null);
		const preflight = await ts.api.call("OPTIONS", "/api/projects", { headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" } });
		assert.equal(preflight.status, 404);
		assert.equal(preflight.headers.get("access-control-allow-origin"), null);
		assert.equal(samples[0].headers.get("strict-transport-security"), null, "no HSTS on a plain-http address");
	});

	it("adds HSTS when the public address is https", async () => {
		const secure = await startTestServer({ publicUrl: "https://ct.example.org" });
		try {
			assert.match((await secure.api.get("/health")).headers.get("strict-transport-security") ?? "", /max-age=\d+/);
		} finally {
			await secure.cleanup();
		}
	});

	it("unknown routes and methods are 404 JSON; HEAD works on GET routes", async () => {
		const r = await ts.api.get("/api/nope");
		assert.equal(r.status, 404);
		assert.deepEqual(r.json, { error: { code: "not_found", message: "not found" } });
		assert.equal((await ts.api.call("POST", "/health")).status, 404);
		assert.equal((await ts.api.call("DELETE", "/api/config")).status, 404);
		const head = await ts.api.call("HEAD", "/health");
		assert.equal(head.status, 200);
		assert.equal(head.bytes.length, 0);
		assert.ok(Number(head.headers.get("content-length")) > 0);
		assert.equal((await ts.api.get("/")).status, 404);
		assert.equal((await ts.api.get("/api/projects/%E0%A4%A")).status, 400, "broken percent-encoding");
		assert.equal((await ts.api.get("/api/%00")).status, 404);
	});

	it("never shows internals in error bodies, but logs them for the operator without secrets", async () => {
		const alice = await ts.login("internal-error");
		ts.srv.app.db.exec("ALTER TABLE projects RENAME TO projects_away");
		let broken;
		try {
			broken = await alice.get("/api/projects");
		} finally {
			ts.srv.app.db.exec("ALTER TABLE projects_away RENAME TO projects");
		}
		assert.equal(broken.status, 500);
		assert.deepEqual(broken.json, { error: { code: "server_error", message: "internal error" } });
		assert.ok(!/sqlite|no such table|projects|\.ts|node_modules|at \w+/i.test(broken.text), `generic body: ${broken.text}`);
		const logged = ts.logs.filter((l) => l.includes("request failed"));
		assert.ok(logged.length >= 1, "the operator can see what happened");
		assert.ok(logged.every((l) => !l.includes(alice.token)));
		assert.equal((await alice.get("/api/projects")).status, 200, "and the server keeps working");
	});

	it("logs request routes, not raw paths, query strings, codes or credentials", async () => {
		const owner = await ts.login("log-owner");
		const projectId = await owner.createProject("Log me");
		const link = (await owner.post(`/api/projects/${projectId}/links`, { role: "viewer" })).json.link;
		ts.logs.length = 0;
		await owner.get("/api/users/lookup?login=nobody-secret-name&token=query-secret-value");
		await ts.api.get(`/join/${link.code}`);
		await ts.api.get(`/api/links/${link.code}`);
		await owner.get(`/api/projects/${projectId}`);
		await ts.api.call("GET", "/api/me", { headers: { Authorization: "Bearer not-a-real-token-1234" } });
		const text = ts.logs.join("\n");
		for (const secret of ["nobody-secret-name", "query-secret-value", link.code, owner.token, "not-a-real-token-1234", projectId]) {
			assert.ok(!text.includes(secret), `the logs must not contain ${secret.slice(0, 8)}…`);
		}
		assert.ok(text.includes("/join/:code") && text.includes("/api/users/lookup") && text.includes("/api/projects/:id"));
		for (const line of ts.logs) {
			const entry = JSON.parse(line);
			assert.ok(entry.ts && entry.level && entry.msg, "one JSON object per line with ts, level and msg");
		}
	});

	it("rejects odd request targets", async () => {
		const send = async (line: string) => (await raw(ts.srv.port, `${line}\r\nHost: x\r\nConnection: close\r\n\r\n`)).data.split("\r\n")[0];
		assert.match(await send("GET http://example.com/health HTTP/1.1"), /400/, "absolute form");
		assert.match(await send("GET //evil.example/health HTTP/1.1"), /400/, "protocol-relative");
		assert.match(await send("GET /api\\..\\x HTTP/1.1"), /400/, "backslashes");
		assert.match(await send(`GET /${"a".repeat(5000)} HTTP/1.1`), /400/, "very long path");
		assert.match(await send("GET * HTTP/1.1"), /400/);
		const hugeHeader = await raw(ts.srv.port, `GET /health HTTP/1.1\r\nHost: x\r\nX-Big: ${"a".repeat(40_000)}\r\n\r\n`);
		assert.ok(!hugeHeader.data.startsWith("HTTP/1.1 200"), "headers above 16 KiB are refused");
		assert.equal((await ts.api.get("/health")).status, 200, "and the server is fine afterwards");
	});

	it("cuts off slow header senders (slowloris)", async () => {
		const quick = await startTestServer({ tuning: { headersTimeoutMs: 300, connectionsCheckIntervalMs: 50 } });
		try {
			const result = await raw(quick.srv.port, "GET /health HTTP/1.1\r\nHost: x\r\nX-Slow: a", 3000);
			assert.ok(result.closed, "the connection was closed by the server");
			assert.ok(result.closedAfterMs < 2500, `after ${result.closedAfterMs} ms`);
			assert.equal((await quick.api.get("/health")).status, 200);
		} finally {
			await quick.cleanup();
		}
	});

	it("cuts off slow body senders and idle keep-alive connections", async () => {
		const quick = await startTestServer({ tuning: { jsonBodyTimeoutMs: 400, keepAliveTimeoutMs: 200, connectionsCheckIntervalMs: 50 } });
		try {
			const user = await quick.login("slow-body");
			const body = await raw(quick.srv.port, `POST /api/projects HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${user.token}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"name":`, 3000);
			assert.ok(body.closed && body.closedAfterMs < 2500, `body trickle closed after ${body.closedAfterMs} ms`);
			const idle = await new Promise<number>((resolve) => {
				const started = Date.now();
				const socket = net.connect(quick.srv.port, "127.0.0.1", () => socket.write("GET /health HTTP/1.1\r\nHost: x\r\n\r\n"));
				socket.on("data", () => undefined); // read, so the server's FIN is noticed
				socket.on("close", () => resolve(Date.now() - started));
				socket.on("error", () => undefined);
				setTimeout(() => {
					socket.destroy();
					resolve(-1);
				}, 3500);
			});
			// Node adds a one second safety buffer to the keep-alive timeout.
			assert.ok(idle > 0 && idle < 2500, `idle connection closed after ${idle} ms`);
		} finally {
			await quick.cleanup();
		}
	});

	it("the join page and admin shell leak nothing about the data", async () => {
		await sleep(10);
		const owner = await ts.login("shell-owner");
		const projectId = await owner.createProject("Quite Private Name");
		const admin = await ts.api.get("/admin");
		assert.equal(admin.status, 200);
		assert.ok(!admin.text.includes("Quite Private Name") && !admin.text.includes("shell-owner") && !admin.text.includes(projectId));
		assert.ok(!admin.text.includes(ts.srv.adminToken));
		assert.ok(admin.text.includes("sessionStorage"));
		assert.ok(!/(src|href)="https?:/.test(admin.text), "no external resources");
	});
});
