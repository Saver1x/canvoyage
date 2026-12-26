import { test } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { parseCanvasJson } from "../../../shared/canvas-data.ts";
import { sha256Hex } from "../../../shared/hash.ts";
import { canvasFileText, createTestProject, fakePng, fileNode, textNode } from "../../src/core/testing/harness.ts";

function plant(doc: Y.Doc, id: string, fields: Record<string, unknown>): void {
	const entry = new Y.Map<unknown>();
	for (const [key, value] of Object.entries(fields)) entry.set(key, value);
	doc.getMap<Y.Map<unknown>>("files").set(id, entry);
}

test("invalid and hostile paths in the index are ignored with issues and never reach the vault", async () => {
	const p = createTestProject();
	try {
		const png = fakePng(5);
		const hash = await sha256Hex(png);
		const alice = await p.addUser("alice", { role: "owner", files: { "good.md": "fine\n" } });
		await p.settle();
		p.blobs.plant(p.projectId, hash, png);
		const doc = alice.sync.projectIndex.ydoc;
		const hostile: Array<[string, string]> = [
			["../escape.md", "md"],
			["a/../../escape.md", "md"],
			["/etc/passwd.md", "md"],
			["C:/Windows/system.md", "md"],
			["C:\\Windows\\win.md", "md"],
			["dir\\back.md", "md"],
			[".obsidian/plugins/evil/main.md", "md"],
			[".hidden.md", "md"],
			["notes/.git/config.md", "md"],
			["CON.md", "md"],
			["folder/NUL", "md"],
			["lpt1.canvas", "canvas"],
			["name with trailing dot.md.", "md"],
			["tab\there.md", "md"],
			["x".repeat(500) + ".md", "md"],
			["deep/" + "d/".repeat(300) + "f.md", "md"],
			["stream.md:evil", "md"],
			["run.exe", "blob"],
			["script.bat", "blob"],
			["wrong-kind.png", "md"],
		];
		let n = 0;
		for (const [path, kind] of hostile) {
			plant(doc, `f_${String(++n).padStart(24, "0")}`, { path, kind, mtime: 1, by: "dev:rogue", ...(kind === "blob" ? { hash } : {}) });
		}
		plant(doc, "index", { path: "index-entry.md", kind: "md", mtime: 1, by: "dev:rogue" });
		plant(doc, "../../x", { path: "traversal-id.md", kind: "md", mtime: 1, by: "dev:rogue" });
		const bob = await p.addUser("bob", { rootPath: "Shared/Proj" });
		await p.settle();
		assert.equal(bob.text("good.md"), "fine\n", "valid entries still work");
		assert.deepEqual(
			bob.host.files().filter((f) => !f.startsWith("Shared/Proj/")),
			[],
			"nothing was written outside the project root",
		);
		assert.ok([...bob.host.accessed].every((path) => path === "Shared/Proj" || path.startsWith("Shared/Proj/")), "nothing outside the root was even looked at");
		assert.deepEqual(bob.host.files(), ["Shared/Proj/good.md"], "none of the hostile entries produced a file");
		assert.equal(bob.sync.projectIndex.rejected().length, hostile.length + 2);
		assert.ok(bob.sync.issues().filter((i) => /ignored/.test(i.message)).length >= 1);
		assert.deepEqual(bob.log.of("error"), []);
		// the alice side is just as safe
		assert.deepEqual(alice.host.files(), ["good.md"]);
	} finally {
		await p.close();
	}
});

test("canvas data with hostile file references never makes the client touch paths outside its project", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner" });
		const bob = await p.addUser("bob", { rootPath: "Team" });
		await p.settle();
		const evil = canvasFileText({
			nodes: [
				fileNode("a", "../../../Windows/win.ini"),
				fileNode("b", "/etc/passwd"),
				fileNode("c", "..\\..\\secret.png"),
				fileNode("d", "C:/Users/someone/secret.png"),
				fileNode("e", "attachments/ok.png"),
				textNode("t", "plain"),
			],
			edges: [],
		});
		alice.host.external.write("evil.canvas", evil);
		alice.host.external.write("attachments/ok.png", fakePng(6));
		await p.settle();
		const data = parseCanvasJson(bob.text("evil.canvas") as string)!;
		// alice's vault is the project root, so all of these were "external" references from her side and are marked as such; for bob they stay inert paths
		assert.ok(data.nodes.length === 6);
		assert.ok([...bob.host.accessed].every((path) => path === "Team" || path.startsWith("Team/")), "bob never accessed anything but his project folder");
		assert.deepEqual(bob.host.files().filter((f) => !f.startsWith("Team/")), []);
		assert.ok(bob.host.has("Team/attachments/ok.png"));
		// and a doc that carries traversal in the project-relative form (written by a rogue client) is neutralised on write
		const rogueDoc = alice.sync.canvas("evil.canvas")!.ydoc;
		rogueDoc.getMap<Y.Map<unknown>>("nodes").get("a")!.set("file", "../../outside/secret.png");
		await p.settle();
		const after = parseCanvasJson(bob.text("evil.canvas") as string)!;
		assert.equal(after.nodes.find((n) => n.id === "a")!.file, "Team/invalid-path");
	} finally {
		await p.close();
	}
});

test("a rogue peer cannot make the client delete or overwrite files outside the project or files it never shared", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "mine.md": "alice\n" } });
		await p.settle();
		const carol = await p.addUser("carol", { rootPath: "Other", start: false });
		carol.host.seed("Documents/outside.md", "carol's unrelated note\n");
		carol.host.seed("Other/local-draft.txt", "not a synchronised type\n");
		await carol.sync.start();
		await p.settle();
		const doc = alice.sync.projectIndex.ydoc;
		// tombstones and renames for names that exist next to the project but are not part of it
		plant(doc, "f_" + "9".repeat(24), { path: "outside.md", kind: "md", mtime: 5, by: "dev:rogue", del: 5 });
		plant(doc, "f_" + "8".repeat(24), { path: "../Documents/outside.md", kind: "md", mtime: 5, by: "dev:rogue", del: 5 });
		plant(doc, "f_" + "7".repeat(24), { path: "local-draft.md", kind: "md", mtime: 5, by: "dev:rogue" });
		await p.settle();
		assert.equal(carol.host.text("Documents/outside.md"), "carol's unrelated note\n");
		assert.equal(carol.host.text("Other/local-draft.txt"), "not a synchronised type\n");
		assert.deepEqual(carol.host.trashed, []);
		assert.equal(carol.host.accessed.has("Documents/outside.md"), false, "a file outside the root was never even opened");
		assert.equal(carol.text("mine.md"), "alice\n");
	} finally {
		await p.close();
	}
});
