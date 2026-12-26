// What the Obsidian binders rely on: attachView/detachView ownership, live editing through the doc, presence between real clients.
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { applyCanvasData, formatCanvasData, parseCanvasJson, type CanvasJson } from "../../../shared/canvas-data.ts";
import { setYTextContent } from "../../../shared/text-diff.ts";
import { ORIGIN_ENGINE, ORIGIN_VIEW } from "../../src/core/types.ts";
import { bootServer, newPerson, sleep, startSync, stopPerson, textOf, waitUntil } from "./harness.ts";
import type { Person, ServerFixture } from "./harness.ts";

let fixture: ServerFixture | null = null;
const people: Person[] = [];

afterEach(async () => {
	for (const p of people.splice(0)) await stopPerson(p);
	if (fixture) await fixture.close();
	fixture = null;
});

async function pair(alice: Person, bob: Person): Promise<string> {
	const project = await alice.api.createProject("Views");
	await startSync(fixture!, alice, project.id, "P");
	const link = await alice.api.createLink(project.id, { role: "editor", ttlHours: 2, maxUses: 5, guestAllowed: false });
	await bob.api.acceptLink(link.code);
	await startSync(fixture!, bob, project.id, "Q");
	return project.id;
}

async function two(): Promise<[Person, Person]> {
	fixture = await bootServer();
	const alice = await newPerson(fixture, "alice");
	const bob = await newPerson(fixture, "bob");
	people.push(alice, bob);
	return [alice, bob];
}

describe("markdown editor ownership", () => {
	test("while an editor owns the note the engine stops writing it; live edits flow; detaching reconciles the disk", async () => {
		const [alice, bob] = await two();
		alice.host.seed("P/n.md", "first line\nsecond line\n");
		await pair(alice, bob);
		await waitUntil("bob has the note", () => textOf(bob, "n.md") === "first line\nsecond line\n");

		const md = bob.sync!.markdown("Q/n.md");
		assert.ok(md, "a synced note has a markdown sync object");
		assert.equal(md.canWrite, true);
		const shown = await md.attachView("first line\nsecond line\n");
		assert.equal(shown, "first line\nsecond line\n");

		// The editor types: the change goes through the shared text, like y-codemirror does.
		const writesBefore = bob.host.writesTo("Q/n.md");
		setYTextContent(md.ytext, "first line\nsecond line\ntyped in the editor\n", ORIGIN_VIEW);
		await waitUntil("the owner's disk gets the typing", () => textOf(alice, "n.md") === "first line\nsecond line\ntyped in the editor\n");

		// The owner edits on disk: the editor's shared text follows, the engine does NOT write bob's file.
		alice.host.external.write("P/n.md", "FIRST line\nsecond line\ntyped in the editor\n");
		await waitUntil("the editor text follows", () => md.ytext.toString() === "FIRST line\nsecond line\ntyped in the editor\n");
		await sleep(900);
		assert.equal(bob.host.writesTo("Q/n.md"), writesBefore, "no engine writes while an editor owns the file");
		assert.equal(textOf(bob, "n.md"), "first line\nsecond line\n", "bob's disk still shows the old text: Obsidian's own save writes it");

		md.detachView();
		await waitUntil("detaching hands the file back and the disk catches up", () => textOf(bob, "n.md") === "FIRST line\nsecond line\ntyped in the editor\n");
	});

	test("attaching an editor that holds typing the doc has not seen merges both without losing either", async () => {
		const [alice, bob] = await two();
		alice.host.seed("P/n.md", "a\nb\nc\n");
		await pair(alice, bob);
		await waitUntil("bob has the note", () => textOf(bob, "n.md") === "a\nb\nc\n");
		alice.host.external.write("P/n.md", "A\nb\nc\n");
		await waitUntil("bob's doc has the owner's change", () => bob.sync!.markdown("Q/n.md")!.ytext.toString() === "A\nb\nc\n");
		const md = bob.sync!.markdown("Q/n.md")!;
		const shown = await md.attachView("a\nb\nC\n"); // the editor still has the old first line and a new third line
		assert.equal(shown, "A\nb\nC\n");
		md.detachView();
	});
});

describe("canvas view ownership", () => {
	const board: CanvasJson = {
		nodes: [
			{ id: "n1", type: "text", text: "one", x: 0, y: 0, width: 200, height: 60 },
			{ id: "n2", type: "file", file: "P/img.png", x: 300, y: 0, width: 200, height: 150 },
		],
		edges: [],
	};

	test("a view attaches, pushes its saves, receives changes from others in ITS OWN paths, and detaching returns the file to the engine", async () => {
		const [alice, bob] = await two();
		alice.host.seed("P/board.canvas", formatCanvasData(board));
		await pair(alice, bob);
		await waitUntil("bob has the board", () => textOf(bob, "board.canvas") !== null);

		const cv = bob.sync!.canvas("Q/board.canvas");
		assert.ok(cv);
		const viewData = parseCanvasJson(textOf(bob, "board.canvas") as string) as CanvasJson;
		assert.equal(viewData.nodes.find((n) => n.id === "n2")?.file, "Q/img.png", "paths are converted to bob's folder");
		const importData = await cv.attachView(viewData);
		assert.equal(importData, null, "the view already shows the shared canvas");

		const events: Array<{ nodes: string[]; remote: boolean }> = [];
		cv.onChange((change) => events.push({ nodes: change.nodeIds, remote: change.remote }));

		// The view saves a moved card.
		const moved: CanvasJson = JSON.parse(JSON.stringify(viewData));
		moved.nodes.find((n) => n.id === "n1")!.x = 500;
		assert.equal(cv.applyViewData(moved), true);
		await waitUntil("the owner's canvas shows the move", () => (parseCanvasJson(textOf(alice, "board.canvas") as string)?.nodes.find((n) => n.id === "n1")?.x ?? 0) === 500);
		assert.equal(events.length, 0, "the view's own save is not echoed back");

		// The owner changes the card text on disk.
		const theirs = parseCanvasJson(textOf(alice, "board.canvas") as string) as CanvasJson;
		theirs.nodes.find((n) => n.id === "n1")!.text = "one, edited by alice";
		alice.host.external.write("P/board.canvas", formatCanvasData(theirs));
		await waitUntil("the view is told", () => events.length > 0);
		const latest = cv.exportData();
		assert.equal(latest.nodes.find((n) => n.id === "n1")?.text, "one, edited by alice");
		assert.equal(latest.nodes.find((n) => n.id === "n2")?.file, "Q/img.png");
		assert.ok(events.some((e) => e.nodes.includes("n1")));

		cv.detachView();
	});

	test("a restored version applied from the history dialog reaches the open view and the other person", async () => {
		const [alice, bob] = await two();
		alice.host.seed("P/board.canvas", formatCanvasData(board));
		const projectId = await pair(alice, bob);
		await waitUntil("bob has the board", () => textOf(bob, "board.canvas") !== null);
		const cv = bob.sync!.canvas("Q/board.canvas")!;
		await cv.attachView(parseCanvasJson(textOf(bob, "board.canvas") as string) as CanvasJson);
		let notified = 0;
		cv.onChange(() => notified++);
		const before = cv.exportData();
		// The history dialog uses ORIGIN_ENGINE: ORIGIN_VIEW marks the open view's own saves, which are deliberately not echoed back.
		applyCanvasData(cv.ydoc, { nodes: [{ id: "only", type: "text", text: "replaced", x: 0, y: 0, width: 100, height: 50 }], edges: [] }, ORIGIN_ENGINE);
		await waitUntil("the open view is told about the restored version", () => notified > 0);
		await waitUntil("alice's board becomes the restored version", () => (parseCanvasJson(textOf(alice, "board.canvas") as string)?.nodes.length ?? 0) === 1);
		assert.equal(before.nodes.length, 2);
		assert.ok(projectId);
		cv.detachView();
	});
});

describe("presence between real clients", () => {
	test("marker-style awareness reaches the other person, identity spoofing does not", async () => {
		const [alice, bob] = await two();
		alice.host.seed("P/n.md", "text\n");
		await pair(alice, bob);
		await waitUntil("bob has the note", () => textOf(bob, "n.md") === "text\n");
		const a = alice.sync!.markdown("P/n.md")!;
		const b = bob.sync!.markdown("Q/n.md")!;
		await a.attachView("text\n");
		await b.attachView("text\n");
		a.awareness.setLocalStateField("user", { id: alice.user.id, name: "Alice", color: "#ff0000", colorLight: "#ff000033" });
		a.awareness.setLocalStateField("marker", { anchor: 1, head: 3 });
		await waitUntil("bob sees alice's presence", () => [...b.awareness.getStates().values()].some((s) => (s as { user?: { name?: string } }).user?.name === "Alice"));

		// Bob pretends to be Alice: the server must not relay that.
		b.awareness.setLocalStateField("user", { id: alice.user.id, name: "Not really Alice", color: "#000000", colorLight: "#00000033" });
		await sleep(800);
		const seenByAlice = [...a.awareness.getStates().values()].map((s) => (s as { user?: { name?: string } }).user?.name);
		assert.ok(!seenByAlice.includes("Not really Alice"), "a spoofed identity was relayed: " + JSON.stringify(seenByAlice));
		a.detachView();
		b.detachView();
	});
});
