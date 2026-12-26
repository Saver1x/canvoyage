import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { formatCanvasData, parseCanvasJson, type CanvasJson } from "../../../shared/canvas-data.ts";
import { bootServer, bytesOf, converge, describeDiff, newPerson, pngBytes, sameBytes, startSync, stopPerson, textOf, tree, waitUntil } from "./harness.ts";
import type { Person, ServerFixture } from "./harness.ts";

let fixture: ServerFixture | null = null;
const people: Person[] = [];

afterEach(async () => {
	for (const p of people.splice(0)) await stopPerson(p);
	if (fixture) await fixture.close();
	fixture = null;
});

async function setup(...logins: string[]): Promise<Person[]> {
	fixture = await bootServer();
	const made: Person[] = [];
	for (const login of logins) {
		const person = await newPerson(fixture, login);
		people.push(person);
		made.push(person);
	}
	return made;
}

function boardFor(root: string): CanvasJson {
	const prefix = root === "" ? "" : root + "/";
	return {
		nodes: [
			{ id: "n1", type: "text", text: "Hello board", x: 0, y: 0, width: 220, height: 80, color: "1" },
			{ id: "n2", type: "file", file: `${prefix}attachments/pic.png`, x: 320, y: 0, width: 240, height: 160 },
			{ id: "g1", type: "group", label: "Group", x: -60, y: -60, width: 700, height: 360 },
		],
		edges: [{ id: "e1", fromNode: "n1", fromSide: "right", toNode: "n2", toSide: "left" }],
	};
}

describe("share and join through the real server", () => {
	test("a friend joins at a DIFFERENT folder and gets identical notes, images and a working canvas", async () => {
		const [alice, bob] = await setup("alice", "bob");
		alice.host.seed("Projects/Board/notes/a.md", "# Hello\nworld\n");
		alice.host.seed("Projects/Board/attachments/pic.png", pngBytes(1));
		alice.host.seed("Projects/Board/board.canvas", formatCanvasData(boardFor("Projects/Board")));
		const project = await alice.api.createProject("Board");
		await startSync(fixture!, alice, project.id, "Projects/Board");

		const link = await alice.api.createLink(project.id, { role: "editor", ttlHours: 2, maxUses: 3, guestAllowed: false });
		const joined = await bob.api.acceptLink(link.code);
		assert.equal(joined.role, "editor");
		await startSync(fixture!, bob, project.id, "Shared/Board");

		await waitUntil("bob receives all three files", () => bob.host.has("Shared/Board/notes/a.md") && bob.host.has("Shared/Board/attachments/pic.png") && bob.host.has("Shared/Board/board.canvas"));
		assert.equal(textOf(bob, "notes/a.md"), "# Hello\nworld\n");
		assert.ok(sameBytes(bytesOf(bob, "attachments/pic.png"), pngBytes(1)), "the image is byte-identical");
		const canvas = parseCanvasJson(textOf(bob, "board.canvas") as string);
		assert.ok(canvas);
		assert.equal(canvas.nodes.length, 3);
		assert.equal(canvas.edges.length, 1);
		const fileNode = canvas.nodes.find((n) => n.id === "n2");
		assert.equal(fileNode?.file, "Shared/Board/attachments/pic.png", "the image reference follows the folder the friend chose");
		assert.equal(canvas.nodes.find((n) => n.id === "n1")?.text, "Hello board");
		// Alice's own canvas file keeps her paths.
		const mine = parseCanvasJson(textOf(alice, "board.canvas") as string);
		assert.equal(mine?.nodes.find((n) => n.id === "n2")?.file, "Projects/Board/attachments/pic.png");
	});

	test("the project root can be the whole vault and a friend can mount it in a nested folder", async () => {
		const [alice, bob] = await setup("alice", "bob");
		alice.host.seed("one.md", "one");
		alice.host.seed("deep/two.md", "two");
		alice.host.seed("attachments/p.png", pngBytes(2));
		alice.host.seed("b.canvas", formatCanvasData(boardFor("").nodes.length ? { nodes: [{ id: "i", type: "file", file: "attachments/p.png", x: 0, y: 0, width: 100, height: 100 }], edges: [] } : { nodes: [], edges: [] }));
		const project = await alice.api.createProject("Whole vault");
		await startSync(fixture!, alice, project.id, "");
		const link = await alice.api.createLink(project.id, { role: "viewer", ttlHours: 2, maxUses: 2, guestAllowed: false });
		await bob.api.acceptLink(link.code);
		await startSync(fixture!, bob, project.id, "Shared/Everything");
		await waitUntil("bob has four files", () => tree(bob).size === 4);
		assert.equal(textOf(bob, "deep/two.md"), "two");
		const canvas = parseCanvasJson(textOf(bob, "b.canvas") as string);
		assert.equal(canvas?.nodes[0].file, "Shared/Everything/attachments/p.png");
	});

	test("edits flow both ways and converge byte for byte", async () => {
		const [alice, bob] = await setup("alice", "bob");
		alice.host.seed("P/notes/a.md", "line one\nline two\nline three\n");
		const project = await alice.api.createProject("Notes");
		await startSync(fixture!, alice, project.id, "P");
		const link = await alice.api.createLink(project.id, { role: "editor", ttlHours: 2, maxUses: 2, guestAllowed: false });
		await bob.api.acceptLink(link.code);
		await startSync(fixture!, bob, project.id, "P");
		await waitUntil("bob has the note", () => textOf(bob, "notes/a.md") === "line one\nline two\nline three\n");

		// Different regions edited at the same time on both sides (as disk writes, the way another program or Obsidian's autosave does).
		alice.host.external.write("P/notes/a.md", "LINE ONE\nline two\nline three\n");
		bob.host.external.write("P/notes/a.md", "line one\nline two\nline THREE\n");
		await converge(alice, bob);
		assert.equal(textOf(alice, "notes/a.md"), "LINE ONE\nline two\nline THREE\n");

		// A new file and an image appear on one side.
		bob.host.external.write("P/attachments/new.png", pngBytes(9));
		bob.host.external.write("P/notes/b.md", "from bob");
		await converge(alice, bob);
		assert.ok(sameBytes(bytesOf(alice, "attachments/new.png"), pngBytes(9)));

		// Rename and delete propagate.
		alice.host.external.rename("P/notes/b.md", "P/notes/renamed.md");
		await converge(alice, bob);
		assert.equal(textOf(bob, "notes/renamed.md"), "from bob");
		assert.equal(bob.host.has("P/notes/b.md"), false);
		bob.host.external.delete("P/notes/renamed.md");
		await converge(alice, bob);
		assert.equal(alice.host.has("P/notes/renamed.md"), false, describeDiff(alice, bob));
	});
});
