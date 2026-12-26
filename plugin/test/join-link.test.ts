import { test } from "node:test";
import assert from "node:assert/strict";
import { isInsecureRemote, normalizeServerUrl, parseJoinInput } from "../src/core/join-link.ts";

test("parseJoinInput understands deep links, join URLs and bare codes", () => {
	assert.deepEqual(parseJoinInput("obsidian://canvoyage?op=join&server=https%3A%2F%2Fcanvas.example.org&code=AbCd1234EfGh5678"), {
		server: "https://canvas.example.org",
		code: "AbCd1234EfGh5678",
	});
	assert.deepEqual(parseJoinInput("https://canvas.example.org/join/AbCd1234EfGh5678"), { server: "https://canvas.example.org", code: "AbCd1234EfGh5678" });
	assert.deepEqual(parseJoinInput("  AbCd1234EfGh5678\n"), { code: "AbCd1234EfGh5678" });
	assert.deepEqual(parseJoinInput("http://127.0.0.1:8787/join/AbCd1234EfGh5678/"), { server: "http://127.0.0.1:8787", code: "AbCd1234EfGh5678" });
});

test("parseJoinInput rejects junk", () => {
	for (const bad of ["", "   ", "hello world", "short", "https://x.org/other/path", "obsidian://canvoyage?op=join", "javascript:alert(1)", "obsidian://canvoyage?code=<script>"]) {
		assert.equal(parseJoinInput(bad), null, bad);
	}
});

test("deep link with a hostile server value drops the server instead of trusting it", () => {
	const parsed = parseJoinInput("obsidian://canvoyage?op=join&server=javascript%3Aalert(1)&code=AbCd1234EfGh5678");
	assert.deepEqual(parsed, { code: "AbCd1234EfGh5678" });
	const withCredentials = parseJoinInput("obsidian://canvoyage?op=join&server=https%3A%2F%2Fuser%3Apass%40evil.example&code=AbCd1234EfGh5678");
	assert.deepEqual(withCredentials, { code: "AbCd1234EfGh5678" });
});

test("normalizeServerUrl and isInsecureRemote", () => {
	assert.equal(normalizeServerUrl("https://a.example.org/"), "https://a.example.org");
	assert.equal(normalizeServerUrl("http://127.0.0.1:8787///"), "http://127.0.0.1:8787");
	assert.equal(normalizeServerUrl("https://a.example.org/ct/"), "https://a.example.org/ct");
	assert.equal(normalizeServerUrl("ftp://a"), null);
	assert.equal(normalizeServerUrl("not a url"), null);
	assert.equal(isInsecureRemote("https://a.example.org"), false);
	assert.equal(isInsecureRemote("http://127.0.0.1:8787"), false);
	assert.equal(isInsecureRemote("http://localhost:8787"), false);
	assert.equal(isInsecureRemote("http://192.168.1.50:8787"), true);
});
