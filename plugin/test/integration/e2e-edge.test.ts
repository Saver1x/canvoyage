import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { formatCanvasData, parseCanvasJson, type CanvasJson } from "../../../shared/canvas-data.ts";
import { bootServer, bytesOf, converge, describeDiff, newPerson, pngBytes, sameBytes, sleep, startSync, stopPerson, textOf, tree, waitUntil } from "./harness.ts";
import type { Person, ServerFixture } from "./harness.ts";

let fixture: ServerFixture | null = null;
const people: Person[] = [];

afterEach(async () => {
	for (const p of people.splice(0)) await stopPerson(p);
	if (fixture) await fixture.close();
	fixture = null;
});

async function setup(options: Parameters<typeof bootServer>[0], ...logins: string[]): Promise<Person[]> {
	fixture = await bootServer(options);
	const made: Person[] = [];
	for (const login of logins) {
		const person = await newPerson(fixture, login);
		people.push(person);
		made.push(person);
	}
	return made;
}

/** Alice owns a project rooted at "P" and bob joins it at "P" with the given role. Returns the project id. */
async function pair(alice: Person, bob: Person, role: "editor" | "viewer" = "editor"): Promise<string> {
	const project = await alice.api.createProject("Edge");
	await startSync(fixture!, alice, project.id, "P");
	const link = await alice.api.createLink(project.id, { role, ttlHours: 2, maxUses: 5, guestAllowed: true });
	await bob.api.acceptLink(link.code);
	await startSync(fixture!, bob, project.id, "P");
	return project.id;
}

const board: CanvasJson = {
	nodes: [
		{ id: "a", type: "text", text: "alpha", x: 0, y: 0, width: 200, height: 60 },
		{ id: "b", type: "text", text: "beta", x: 300, y: 0, width: 200, height: 60 },
		{ id: "c", type: "text", text: "gamma", x: 600, y: 0, width: 200, height: 60 },
	],
	edges: [{ id: "e1", fromNode: "a", fromSide: "right", toNode: "b", toSide: "left" }],
};

describe("canvas collaboration", () => {
	test("two people change different things on one board at the same time and both changes survive", async () => {
		const [alice, bob] = await setup({}, "alice", "bob");
		alice.host.seed("P/board.canvas", formatCanvasData(board));
		await pair(alice, bob);
		await waitUntil("bob has the board", () => textOf(bob, "board.canvas") !== null);

		const edit = (person: Person, change: (data: CanvasJson) => void) => {
			const data = parseCanvasJson(textOf(person, "board.canvas") as string) as CanvasJson;
			change(data);
			person.host.external.write("P/board.canvas", formatCanvasData(data));
		};
		edit(alice, (d) => {
			d.nodes.find((n) => n.id === "a")!.x = 111;
			d.nodes.push({ id: "n-alice", type: "text", text: "added by alice", x: 0, y: 200, width: 200, height: 60 });
		});
		edit(bob, (d) => {
			d.nodes.find((n) => n.id === "b")!.color = "4";
			d.nodes.find((n) => n.id === "c")!.text = "gamma edited by bob";
			d.edges.push({ id: "e2", fromNode: "b", fromSide: "right", toNode: "c", toSide: "left" });
		});
		await converge(alice, bob);
		const merged = parseCanvasJson(textOf(alice, "board.canvas") as string) as CanvasJson;
		assert.equal(merged.nodes.find((n) => n.id === "a")?.x, 111);
		assert.ok(merged.nodes.some((n) => n.id === "n-alice"));
		assert.equal(merged.nodes.find((n) => n.id === "b")?.color, "4");
		assert.equal(merged.nodes.find((n) => n.id === "c")?.text, "gamma edited by bob");
		assert.equal(merged.edges.length, 2);
	});
});

describe("connection loss", () => {
	test("both sides keep working while the server is down and converge after it returns", async () => {
		const [alice, bob] = await setup({}, "alice", "bob");
		alice.host.seed("P/n.md", "start\n");
		await pair(alice, bob);
		await waitUntil("bob has the note", () => textOf(bob, "n.md") === "start\n");

		const downtime = fixture!.server.close();
		await downtime;
		alice.host.external.write("P/n.md", "start\nalice offline\n");
		bob.host.external.write("P/offline.md", "bob offline file");
		await sleep(1500);
		assert.equal(textOf(bob, "n.md"), "start\n", "nothing can arrive while the server is down");

		await fixture!.restart();
		await converge(alice, bob, 40000);
		assert.equal(textOf(bob, "n.md"), "start\nalice offline\n");
		assert.equal(textOf(alice, "offline.md"), "bob offline file");
	});

	test("a client restart with the same local store resumes without duplicating or losing files", async () => {
		const [alice, bob] = await setup({}, "alice", "bob");
		alice.host.seed("P/a.md", "one");
		alice.host.seed("P/img.png", pngBytes(5));
		const projectId = await pair(alice, bob);
		await converge(alice, bob);
		await stopPerson(bob);
		alice.host.external.write("P/a.md", "one two");
		await sleep(300);
		await startSync(fixture!, bob, projectId, "P");
		await converge(alice, bob);
		assert.equal(tree(bob).size, 2, describeDiff(alice, bob));
	});
});

describe("roles and access", () => {
	test("a viewer receives updates, cannot publish, and a role upgrade enables publishing", async () => {
		const [alice, bob] = await setup({}, "alice", "bob");
		alice.host.seed("P/n.md", "original\n");
		const projectId = await pair(alice, bob, "viewer");
		await waitUntil("bob has the note", () => textOf(bob, "n.md") === "original\n");

		alice.host.external.write("P/n.md", "original\nupdated by alice\n");
		await waitUntil("viewer receives the update", () => textOf(bob, "n.md") === "original\nupdated by alice\n");

		bob.host.external.write("P/n.md", "bob tampers\n");
		await waitUntil("the viewer's edit is reverted on disk", () => textOf(bob, "n.md") === "original\nupdated by alice\n");
		assert.equal(textOf(alice, "n.md"), "original\nupdated by alice\n", "the viewer's edit never reached the owner");

		await alice.api.setMemberRole(projectId, "bob", "editor");
		await waitUntil("bob becomes an editor", () => bob.conn?.role === "editor");
		bob.host.external.write("P/n.md", "original\nupdated by alice\nnow bob edits\n");
		await waitUntil("an editor's edit reaches the owner", () => textOf(alice, "n.md") === "original\nupdated by alice\nnow bob edits\n");
	});

	test("a removed member is cut off, keeps the local files, and receives nothing more", async () => {
		const [alice, bob] = await setup({}, "alice", "bob");
		alice.host.seed("P/n.md", "shared\n");
		const projectId = await pair(alice, bob);
		await waitUntil("bob has the note", () => textOf(bob, "n.md") === "shared\n");
		await alice.api.kickMember(projectId, "bob");
		await waitUntil("bob is told", () => bob.conn?.status === "kicked");
		alice.host.external.write("P/n.md", "after the kick\n");
		await sleep(1500);
		assert.equal(textOf(bob, "n.md"), "shared\n");
		await assert.rejects(() => bob.api.getProject(projectId));
	});

	test("a guest invited by link can work in the project but nowhere else", async () => {
		const [alice, bob] = await setup({}, "alice", "bob");
		alice.host.seed("P/n.md", "hello guest\n");
		const projectId = await pair(alice, bob);
		const link = await alice.api.createLink(projectId, { role: "editor", ttlHours: 2, maxUses: 2, guestAllowed: true });
		const guest = await newPerson(fixture!, "placeholder-for-types");
		people.push(guest);
		const login = await guest.api.guestLogin(link.code, "Visitor");
		guest.token = login.token;
		guest.user = login.user;
		assert.ok(login.user.guest);
		await startSync(fixture!, guest, projectId, "Guest/P");
		await waitUntil("the guest has the note", () => textOf(guest, "n.md") === "hello guest\n");
		guest.host.external.write("Guest/P/n.md", "hello guest\nfrom the guest\n");
		await waitUntil("the guest's edit reaches the owner", () => textOf(alice, "n.md") === "hello guest\nfrom the guest\n");
		await assert.rejects(() => guest.api.friends());
		await assert.rejects(() => guest.api.createProject("nope"));
	});

	test("signing out everywhere stops the connection and signing in again resumes the same project", async () => {
		const [alice, bob] = await setup({}, "alice", "bob");
		alice.host.seed("P/n.md", "v1\n");
		const projectId = await pair(alice, bob);
		await waitUntil("bob has the note", () => textOf(bob, "n.md") === "v1\n");
		await bob.api.logoutAll();
		await waitUntil("bob's connection notices", () => bob.conn?.status === "unauthorized", 30000);
		const again = await bob.api.devLogin("bob");
		bob.token = again.token;
		bob.conn?.start();
		alice.host.external.write("P/n.md", "v2\n");
		await waitUntil("bob receives v2 after signing in again", () => textOf(bob, "n.md") === "v2\n", 30000);
		assert.ok(projectId);
	});
});

describe("attachments", () => {
	test("hostile and oversized files are refused and never reach other people; good ones pass", async () => {
		const [alice, bob] = await setup({ maxBlobBytes: 1024 * 1024 }, "alice", "bob");
		await pair(alice, bob);
		const exe = new Uint8Array(2000);
		exe.set([0x4d, 0x5a, 0x90, 0x00, 0x03]);
		bob.host.external.write("P/evil.png", exe);
		bob.host.external.write("P/huge.png", pngBytes(3, 2 * 1024 * 1024));
		bob.host.external.write("P/tiny.png", pngBytes(4));
		await waitUntil("the good image arrives", () => alice.host.has("P/tiny.png"));
		await sleep(1000);
		assert.equal(alice.host.has("P/evil.png"), false, "an executable renamed to .png must not be shared");
		assert.equal(alice.host.has("P/huge.png"), false, "a file over the server limit must not be shared");
		const states = bob.sync!.statuses().filter((s) => s.path.endsWith("evil.png") || s.path.endsWith("huge.png"));
		assert.ok(states.every((s) => s.state === "rejected" || s.state === "error" || s.state === "local-only"), JSON.stringify(states));
		assert.ok(bob.sync!.issues().length > 0, "the person is told why");
	});

	test("a 12 MB attachment crosses intact", async () => {
		const [alice, bob] = await setup({ maxBlobBytes: 50 * 1024 * 1024 }, "alice", "bob");
		await pair(alice, bob);
		const big = pngBytes(7, 12 * 1024 * 1024);
		alice.host.external.write("P/big.png", big);
		await waitUntil("bob receives the big file", () => sameBytes(bytesOf(bob, "big.png"), big), 60000);
	});
});

describe("scale", () => {
	test("150 notes and 20 images join in a reasonable time", async () => {
		const [alice, bob] = await setup({}, "alice", "bob");
		for (let i = 0; i < 150; i++) alice.host.seed(`P/notes/n${i}.md`, `note ${i}\n`.repeat(20));
		for (let i = 0; i < 20; i++) alice.host.seed(`P/img/i${i}.png`, pngBytes(100 + i, 5000));
		const started = Date.now();
		await pair(alice, bob);
		await converge(alice, bob, 90000);
		console.log(`150 notes + 20 images joined in ${Date.now() - started} ms`);
		assert.equal(tree(bob).size, 170);
	});
});
