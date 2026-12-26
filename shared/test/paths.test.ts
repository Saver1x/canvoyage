import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { normalizeProjectPath, pathCollisionKey } from "../files.ts";

describe("project paths from the network: Windows and macOS traps", () => {
	test("the legacy device names are refused with or without an extension, including the rarely listed ones", () => {
		const names = ["CON", "prn", "Aux", "NUL", "COM0", "com1", "COM9", "LPT0", "lpt9", "CONIN$", "conout$", "COM\u00b9", "LPT\u00b2", "COM\u00b3"];
		for (const name of names) {
			assert.equal(normalizeProjectPath(name), null, name);
			assert.equal(normalizeProjectPath(`${name}.md`), null, `${name}.md`);
			assert.equal(normalizeProjectPath(`folder/${name}.tar.gz`), null, `folder/${name}.tar.gz`);
		}
		assert.equal(normalizeProjectPath("COM10.md"), "COM10.md", "COM10 is an ordinary name");
		assert.equal(normalizeProjectPath("console.md"), "console.md");
	});

	test("names that look like NTFS short (8.3) aliases are refused, ordinary tildes are not", () => {
		for (const bad of ["NOTES~1.MD", "PRIVAT~1.PDF", "a~1", "CANVAS~2/board.canvas", "docs/PROGRA~1"]) {
			assert.equal(normalizeProjectPath(bad), null, bad);
		}
		for (const fine of ["notes~draft.md", "a~b.md", "Chapter ~ one.md", "tilde~.md", "report~final.md", "long file name~1.md"]) {
			assert.equal(normalizeProjectPath(fine), fine, fine);
		}
	});

	test("a name counts in bytes (255 on ext4 and APFS), not in characters", () => {
		const ascii = "a".repeat(197) + ".md"; // exactly the 200-character limit
		assert.equal(normalizeProjectPath(ascii), ascii);
		const wide = "я".repeat(130) + ".md"; // 130 characters, 263 bytes
		assert.equal(normalizeProjectPath(wide), null);
		const fine = "я".repeat(100) + ".md"; // 203 bytes
		assert.equal(normalizeProjectPath(fine), fine);
	});

	test("case folding follows the upper-case tables of NTFS and APFS: dotless i and long s collide with their ASCII twins", () => {
		assert.equal(pathCollisionKey("Notes/\u0131.md"), pathCollisionKey("Notes/i.md"));
		assert.equal(pathCollisionKey("a/\u017f.md"), pathCollisionKey("a/s.md"));
		assert.equal(pathCollisionKey("Shared/Team"), pathCollisionKey("shared/TEAM"));
		assert.notEqual(pathCollisionKey("a.md"), pathCollisionKey("b.md"));
		// decomposed and composed forms are the same name
		assert.equal(pathCollisionKey("caf\u00e9.md"), pathCollisionKey("cafe\u0301.md"));
	});
});
