// ApiClient + fetchTransport over real HTTP against the fake server's programmable router.
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { ApiClient } from "../../src/core/net/api.ts";
import { isApiError } from "../../src/core/net/api-types.ts";
import { fetchTransport } from "../../src/core/net/fetch-transport.ts";
import { sha256Hex } from "../../../shared/hash.ts";
import type { FakeServer } from "../../src/core/testing/fake-server.ts";
import { Harness, fastClock } from "./helpers.ts";

const harness = new Harness();
afterEach(() => harness.dispose());

const TOKEN = "session-token-do-not-leak";
const PROJECT = "p_0123456789abcdef01234567";

function client(server: FakeServer, extra: Partial<ConstructorParameters<typeof ApiClient>[0]> = {}): ApiClient {
	return new ApiClient({
		baseUrl: `${server.httpUrl}/`,
		transport: fetchTransport(),
		getToken: () => TOKEN,
		random: () => 0.5,
		clientName: "canvoyage-test/1",
		...extra,
	});
}

/** An in-memory blob endpoint following PROTOCOL §2.5 closely enough for the client. */
function addBlobRoutes(server: FakeServer): Map<string, { name: string; bytes: Uint8Array }> {
	const blobs = new Map<string, { name: string; bytes: Uint8Array }>();
	server.route("PUT", "/api/projects/:id/blobs/:hash", async (request) => {
		const hash = await sha256Hex(request.body);
		if (hash !== request.params.hash) return { status: 400, json: { error: { code: "invalid_hash", message: "hash mismatch" } } };
		const name = decodeURIComponent(request.headers["x-ct-name"] ?? "");
		const existed = blobs.has(hash);
		blobs.set(hash, { name, bytes: request.body });
		return { status: existed ? 200 : 201, json: { hash, size: request.body.byteLength, mime: "application/octet-stream" } };
	});
	server.route("HEAD", "/api/projects/:id/blobs/:hash", (request) => {
		const blob = blobs.get(request.params.hash ?? "");
		return blob ? { status: 200, headers: { "Content-Length": String(blob.bytes.byteLength) } } : { status: 404 };
	});
	server.route("GET", "/api/projects/:id/blobs/:hash", (request) => {
		const blob = blobs.get(request.params.hash ?? "");
		return blob ? { status: 200, headers: { "Content-Type": "application/octet-stream" }, body: blob.bytes } : { status: 404, json: { error: { code: "not_found", message: "no blob" } } };
	});
	return blobs;
}

describe("ApiClient over real HTTP", () => {
	test("config comes from the fake server's default route", async () => {
		const server = await harness.server();
		const config = await client(server).config();
		assert.equal(config.name, "Canvoyage");
		assert.equal(config.protocol, 1);
		assert.equal(config.limits.maxMembers, 100);
	});

	test("blobs: put, head, get and the same upload twice", async () => {
		const server = await harness.server();
		const blobs = addBlobRoutes(server);
		const api = client(server);
		const bytes = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 13 + (i >> 9)) % 256);
		const hash = await sha256Hex(bytes);
		assert.equal(await api.headBlob(PROJECT, hash), null);
		const first = await api.putBlob(PROJECT, hash, "Фото №1 (копия).png", bytes);
		assert.deepEqual(first, { hash, size: bytes.byteLength, mime: "application/octet-stream" });
		assert.equal(blobs.get(hash)!.name, "Фото №1 (копия).png");
		assert.deepEqual(await api.headBlob(PROJECT, hash), { size: bytes.byteLength });
		const read = await api.getBlob(PROJECT, hash);
		assert.ok(Buffer.compare(Buffer.from(read), Buffer.from(bytes)) === 0);
		const again = await api.putBlob(PROJECT, hash, "same.png", bytes);
		assert.equal(again.hash, hash);
	});

	test("a 6 MB upload and download keep every byte", async () => {
		const server = await harness.server();
		addBlobRoutes(server);
		const api = client(server);
		const bytes = new Uint8Array(6 * 1024 * 1024);
		for (let i = 0; i < bytes.length; i += 3) bytes[i] = (i / 3) % 253;
		const hash = await sha256Hex(bytes);
		await api.putBlob(PROJECT, hash, "big.bin", bytes);
		const read = await api.getBlob(PROJECT, hash);
		assert.equal(read.byteLength, bytes.byteLength);
		assert.equal(await sha256Hex(read), hash);
	});

	test("the server rejecting an upload is not retried and carries its code", async () => {
		const server = await harness.server();
		addBlobRoutes(server);
		const api = client(server);
		const bytes = new Uint8Array([1, 2, 3]);
		await assert.rejects(api.putBlob(PROJECT, "00".repeat(32), "a.png", bytes), (e: unknown) => isApiError(e) && e.code === "invalid_hash" && e.status === 400);
		assert.equal(server.requests.filter((r) => r.method === "PUT").length, 1);
	});

	test("GET recovers from a 500 and a reset connection", async () => {
		const server = await harness.server();
		let calls = 0;
		server.route("GET", "/api/me", () => {
			calls++;
			if (calls === 1) return { status: 500, json: { error: { code: "server_error", message: "boom" } } };
			if (calls === 2) return { destroy: true };
			return { json: { user: { id: "gh:1", login: "alice", name: "Alice", color: "#000000" }, settings: { listed: false } } };
		});
		const me = await client(server, { clock: fastClock(), requestTimeoutMs: 600_000 }).me();
		assert.equal(me.user.login, "alice");
		assert.equal(calls, 3);
	});

	test("a server that is down yields a network error with status 0", async () => {
		const server = await harness.server();
		const api = client(server, { clock: fastClock(), requestTimeoutMs: 600_000 });
		await server.close();
		await assert.rejects(api.me(), (e: unknown) => isApiError(e) && e.status === 0 && e.code === "network");
		await assert.rejects(api.createProject("x"), (e: unknown) => isApiError(e) && e.status === 0 && e.code === "network");
	});

	test("401 over HTTP reaches onUnauthorized once", async () => {
		const server = await harness.server();
		server.route("GET", "/api/me", () => ({ status: 401, json: { error: { code: "unauthorized", message: "expired" } } }));
		let calls = 0;
		const api = client(server, { onUnauthorized: () => calls++ });
		await assert.rejects(api.me(), (e: unknown) => isApiError(e) && e.code === "unauthorized");
		assert.equal(calls, 1);
	});

	test("429 over HTTP exposes Retry-After", async () => {
		const server = await harness.server();
		server.route("POST", "/api/auth/device/start", () => ({ status: 429, headers: { "Retry-After": "12" }, json: { error: { code: "rate_limited", message: "too many" } } }));
		await assert.rejects(client(server).deviceStart(), (e: unknown) => isApiError(e) && e.code === "rate_limited" && e.retryAfter === 12);
	});

	test("the token travels only in the Authorization header, never in a URL", async () => {
		const server = await harness.server();
		addBlobRoutes(server);
		server.route("GET", "/api/me", () => ({ json: { user: { id: "gh:1", login: "a", name: "A", color: "#000000" }, settings: { listed: true } } }));
		server.route("GET", "/api/users/lookup", () => ({ status: 404, json: { error: { code: "not_found", message: "none" } } }));
		server.route("GET", "/api/projects/:id/export", () => ({ body: new Uint8Array([80, 75]) }));
		const api = client(server);
		const bytes = new Uint8Array([9, 9, 9]);
		const hash = await sha256Hex(bytes);
		await api.me();
		await api.lookupUser("someone");
		await api.putBlob(PROJECT, hash, "x.bin", bytes);
		await api.headBlob(PROJECT, hash);
		await api.getBlob(PROJECT, hash);
		await api.downloadExport(PROJECT);
		assert.ok(server.requests.length >= 6);
		for (const request of server.requests) {
			assert.ok(!request.url.includes(TOKEN), `token leaked into ${request.url}`);
			assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
			assert.equal(request.headers["x-ct-client"], "canvoyage-test/1");
		}
	});

	test("a bad_request body from the server is surfaced with its message", async () => {
		const server = await harness.server();
		server.route("POST", "/api/projects", () => ({ status: 400, json: { error: { code: "bad_request", message: "name must be 1-80 characters" } } }));
		await assert.rejects(client(server).createProject(""), (e: unknown) => isApiError(e) && e.code === "bad_request" && e.message === "name must be 1-80 characters");
	});
});
