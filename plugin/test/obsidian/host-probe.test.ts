// The hosting probe of the diagnostics window: with Node's modules available it must find SQLite and a free local port, and it must
// say so in a verdict; without them it must not throw, only report.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { afterEach, describe, test } from "node:test";
import { probeEmbeddedHosting } from "../../src/obsidian/host/probe.ts";

const g = globalThis as unknown as { require?: unknown };

afterEach(() => {
	delete g.require;
});

describe("hosting probe", () => {
	test("reports Node, SQLite and a local port when the Node modules are available", async () => {
		g.require = createRequire(import.meta.url);
		const lines = await probeEmbeddedHosting();
		const text = lines.join("\n");
		assert.match(text, /✔ Node\.js: \d+\.\d+\.\d+/);
		assert.match(text, /✔ node:sqlite: SQLite \d+\./);
		assert.match(text, /✔ (порт на 127\.0\.0\.1|port on 127\.0\.0\.1)/);
		assert.match(text, /✔ node:crypto: sha256 [0-9a-f]{8}/);
		assert.match(text, /возможен|is possible/);
		assert.ok(!/✘/.test(text), text);
	});

	test("does not throw when the plugin cannot reach Node's modules", async () => {
		delete g.require;
		const lines = await probeEmbeddedHosting();
		assert.ok(lines.length >= 2);
		assert.match(lines.join("\n"), /✘ require/);
	});
});
