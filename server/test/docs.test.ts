// The documentation must name every setting the server reads (docs/SERVER.md) and the protocol document must mention it too.
import "../src/quiet.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (...parts: string[]): string => fs.readFileSync(path.join(ROOT, ...parts), "utf8");

describe("settings documentation", () => {
	it("docs/SERVER.md and docs/PROTOCOL.md name every setting the server reads", () => {
		const names = [...new Set(read("server", "src", "config.ts").match(/\bCT_[A-Z0-9_]+/g))];
		assert.ok(names.length >= 21, `found ${names.length} variables`);
		const serverDoc = read("docs", "SERVER.md");
		const protocol = read("docs", "PROTOCOL.md");
		for (const name of names) {
			assert.ok(serverDoc.includes(`\`${name}\``), `docs/SERVER.md documents ${name}`);
			assert.ok(protocol.includes(name), `docs/PROTOCOL.md mentions ${name}`);
		}
	});
});