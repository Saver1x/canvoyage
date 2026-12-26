// fetchTransport against the fake server's real HTTP listener.
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { fetchTransport } from "../../src/core/net/fetch-transport.ts";
import { Harness } from "./helpers.ts";

const harness = new Harness();
afterEach(() => harness.dispose());

describe("fetchTransport", () => {
	test("returns status, lower-case headers and the body bytes", async () => {
		const server = await harness.server();
		server.route("GET", "/api/thing", () => ({ status: 200, headers: { "X-Custom-Header": "Value", "Content-Type": "application/json" }, json: { a: 1 } }));
		const response = await fetchTransport()({ url: `${server.httpUrl}/api/thing`, method: "GET" });
		assert.equal(response.status, 200);
		assert.equal(response.headers["x-custom-header"], "Value");
		assert.equal(response.headers["content-type"], "application/json");
		assert.ok(Object.keys(response.headers).every((name) => name === name.toLowerCase()));
		assert.deepEqual(JSON.parse(new TextDecoder().decode(response.body)), { a: 1 });
		assert.ok(response.body instanceof Uint8Array);
	});

	test("non-2xx statuses are returned, not thrown", async () => {
		const server = await harness.server();
		server.route("GET", "/missing", () => ({ status: 404, json: { error: { code: "not_found", message: "x" } } }));
		server.route("GET", "/boom", () => ({ status: 500 }));
		server.route("GET", "/limited", () => ({ status: 429, headers: { "Retry-After": "7" } }));
		const transport = fetchTransport();
		assert.equal((await transport({ url: `${server.httpUrl}/missing`, method: "GET" })).status, 404);
		const boom = await transport({ url: `${server.httpUrl}/boom`, method: "GET" });
		assert.equal(boom.status, 500);
		assert.equal(boom.body.byteLength, 0);
		const limited = await transport({ url: `${server.httpUrl}/limited`, method: "GET" });
		assert.equal(limited.headers["retry-after"], "7");
	});

	test("sends the method, headers and a string body", async () => {
		const server = await harness.server();
		server.route("POST", "/echo", (request) => ({ json: { method: request.method, auth: request.headers.authorization, type: request.headers["content-type"], text: request.text() } }));
		const response = await fetchTransport()({
			url: `${server.httpUrl}/echo`,
			method: "POST",
			headers: { Authorization: "Bearer abc", "Content-Type": "application/json" },
			body: JSON.stringify({ hello: "мир" }),
		});
		assert.deepEqual(JSON.parse(new TextDecoder().decode(response.body)), {
			method: "POST",
			auth: "Bearer abc",
			type: "application/json",
			text: '{"hello":"мир"}',
		});
	});

	test("binary request and response bodies keep every byte", async () => {
		const server = await harness.server();
		server.route("PUT", "/blob", (request) => ({ status: 201, headers: { "Content-Type": "application/octet-stream", "X-Seen-Name": request.headers["x-ct-name"] ?? "" }, body: request.body }));
		const bytes = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 31 + (i >> 8)) % 256);
		const response = await fetchTransport()({
			url: `${server.httpUrl}/blob`,
			method: "PUT",
			headers: { "X-CT-Name": encodeURIComponent("кот.png"), "Content-Type": "application/octet-stream" },
			body: bytes,
		});
		assert.equal(response.status, 201);
		assert.equal(response.body.byteLength, bytes.byteLength);
		assert.ok(Buffer.compare(Buffer.from(response.body), Buffer.from(bytes)) === 0);
		assert.equal(decodeURIComponent(response.headers["x-seen-name"] ?? ""), "кот.png");
	});

	test("HEAD returns headers and an empty body", async () => {
		const server = await harness.server();
		server.route("HEAD", "/blob", () => ({ status: 200, headers: { "Content-Length": "4321" } }));
		const response = await fetchTransport()({ url: `${server.httpUrl}/blob`, method: "HEAD" });
		assert.equal(response.status, 200);
		assert.equal(response.headers["content-length"], "4321");
		assert.equal(response.body.byteLength, 0);
	});

	test("a refused connection rejects", async () => {
		const server = await harness.server();
		const url = `${server.httpUrl}/x`;
		await server.close();
		await assert.rejects(fetchTransport()({ url, method: "GET" }));
	});

	test("a connection reset mid-request rejects", async () => {
		const server = await harness.server();
		server.route("GET", "/reset", () => ({ destroy: true }));
		await assert.rejects(fetchTransport()({ url: `${server.httpUrl}/reset`, method: "GET" }));
	});

	test("an injected fetch implementation is used", async () => {
		const seen: Array<{ url: string; method: string | undefined }> = [];
		const transport = fetchTransport(async (input, init) => {
			seen.push({ url: input, method: init?.method });
			return new Response(new Uint8Array([1, 2, 3]), { status: 202, headers: { "X-Foo": "Bar" } });
		});
		const response = await transport({ url: "https://example.invalid/a", method: "DELETE" });
		assert.deepEqual(seen, [{ url: "https://example.invalid/a", method: "DELETE" }]);
		assert.equal(response.status, 202);
		assert.equal(response.headers["x-foo"], "Bar");
		assert.deepEqual([...response.body], [1, 2, 3]);
	});

	test("the global fetch is looked up when the request is made", async () => {
		const server = await harness.server();
		const original = globalThis.fetch;
		let used = 0;
		const transport = fetchTransport();
		globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
			used++;
			return original(input, init);
		}) as typeof fetch;
		try {
			await transport({ url: `${server.httpUrl}/health`, method: "GET" });
		} finally {
			globalThis.fetch = original;
		}
		assert.equal(used, 1);
	});
});
