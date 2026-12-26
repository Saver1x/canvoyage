// The update reminder: version comparison, GitHub's answer, how often it looks, and that it stays quiet on any problem.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { UPDATE_INTERVAL_MS, dueForCheck, fetchLatestRelease, isNewer, parseLatestRelease, parseVersion, sameReleaseLine } from "../../src/core/update-check.ts";
import type { HttpRequest, HttpResponse, HttpTransport } from "../../src/core/types.ts";

const json = (status: number, value: unknown): HttpResponse => ({ status, headers: {}, body: new TextEncoder().encode(JSON.stringify(value)) });

describe("update reminder: versions", () => {
	test("parses plain x.y.z with an optional v and nothing else", () => {
		assert.deepEqual(parseVersion("0.1.0"), [0, 1, 0]);
		assert.deepEqual(parseVersion("v12.0.345"), [12, 0, 345]);
		for (const bad of ["", "1.0", "1.0.0.0", "1.0.0-beta", "latest", "v", "1.a.0", "1e3.0.0"]) assert.equal(parseVersion(bad), null, bad);
	});

	test("sameReleaseLine: patch releases of one minor version belong together", () => {
		assert.equal(sameReleaseLine("0.1.0", "0.1.7"), true);
		assert.equal(sameReleaseLine("0.1.0", "0.2.0"), false);
		assert.equal(sameReleaseLine("1.1.0", "0.1.0"), false);
		assert.equal(sameReleaseLine("", "0.1.0"), false);
		assert.equal(sameReleaseLine("fake", "0.1.0"), false);
	});

	test("isNewer is strict and false for anything odd", () => {
		assert.equal(isNewer("0.2.0", "0.1.9"), true);
		assert.equal(isNewer("1.0.0", "0.99.99"), true);
		assert.equal(isNewer("0.1.10", "0.1.9"), true);
		assert.equal(isNewer("0.1.0", "0.1.0"), false);
		assert.equal(isNewer("0.1.0", "0.2.0"), false);
		assert.equal(isNewer("nonsense", "0.1.0"), false);
		assert.equal(isNewer("0.2.0", "nonsense"), false);
	});

	test("dueForCheck: once a day, never checked is due, a clock that went backwards is due", () => {
		const t0 = 1_800_000_000_000;
		assert.equal(dueForCheck(0, t0), true);
		assert.equal(dueForCheck(t0, t0 + 1000), false);
		assert.equal(dueForCheck(t0, t0 + UPDATE_INTERVAL_MS - 1), false);
		assert.equal(dueForCheck(t0, t0 + UPDATE_INTERVAL_MS), true);
		assert.equal(dueForCheck(t0, t0 - 5), true);
	});
});

describe("update reminder: GitHub's answer", () => {
	test("reads the tag and the page; ignores drafts, pre-releases, foreign links and odd tags", () => {
		assert.deepEqual(parseLatestRelease({ tag_name: "v0.2.0", html_url: "https://github.com/o/r/releases/tag/v0.2.0" }), { version: "0.2.0", url: "https://github.com/o/r/releases/tag/v0.2.0" });
		assert.equal(parseLatestRelease({ tag_name: "v0.2.0", html_url: "https://github.com/o/r/x", draft: true }), null);
		assert.equal(parseLatestRelease({ tag_name: "v0.2.0", html_url: "https://github.com/o/r/x", prerelease: true }), null);
		assert.equal(parseLatestRelease({ tag_name: "v0.2.0", html_url: "https://evil.example/o/r" }), null);
		assert.equal(parseLatestRelease({ tag_name: "nightly", html_url: "https://github.com/o/r/x" }), null);
		assert.equal(parseLatestRelease({ tag_name: 2, html_url: "https://github.com/o/r/x" }), null);
		for (const junk of [null, undefined, 5, "x", []]) assert.equal(parseLatestRelease(junk), null);
	});

	test("one plain GET to the releases API, nothing about the person is sent", async () => {
		const seen: HttpRequest[] = [];
		const transport: HttpTransport = async (request) => {
			seen.push(request);
			return json(200, { tag_name: "v0.3.0", html_url: "https://github.com/Saver1x/canvoyage/releases/tag/v0.3.0" });
		};
		assert.deepEqual(await fetchLatestRelease(transport, "Saver1x/canvoyage"), { version: "0.3.0", url: "https://github.com/Saver1x/canvoyage/releases/tag/v0.3.0" });
		assert.equal(seen.length, 1);
		assert.equal(seen[0]!.method, "GET");
		assert.equal(seen[0]!.url, "https://api.github.com/repos/Saver1x/canvoyage/releases/latest");
		assert.equal(seen[0]!.body, undefined);
		assert.deepEqual(Object.keys(seen[0]!.headers ?? {}), ["accept"]);
	});

	test("a missing or private repository, an error, bad JSON and a broken network all give null", async () => {
		assert.equal(await fetchLatestRelease(async () => json(404, { message: "Not Found" }), "o/r"), null);
		assert.equal(await fetchLatestRelease(async () => json(403, {}), "o/r"), null);
		assert.equal(await fetchLatestRelease(async () => ({ status: 200, headers: {}, body: new TextEncoder().encode("<html>") }), "o/r"), null);
		assert.equal(await fetchLatestRelease(async () => { throw new Error("offline"); }, "o/r"), null);
	});

	test("a repository name that is not owner/name is never requested", async () => {
		let calls = 0;
		const transport: HttpTransport = async () => {
			calls++;
			return json(200, {});
		};
		for (const bad of ["", "x", "a/b/c", "../etc/passwd", "a b/c", "a/b?x=1"]) assert.equal(await fetchLatestRelease(transport, bad), null, bad);
		assert.equal(calls, 0);
	});
});