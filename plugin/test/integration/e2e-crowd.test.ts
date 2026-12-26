// Many people on one project at once: the REAL server, the REAL network layer and sync engine, 25 simulated vaults.
// What a small friends' group does on a busy evening: everybody joins, everybody edits the same board and the same note,
// some people drop out and come back, the server restarts in the middle. Everybody must end with identical files and nobody's work may vanish.
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { formatCanvasData, parseCanvasJson, type CanvasJson } from "../../../shared/canvas-data.ts";
import { bootServer, newPerson, pngBytes, sameBytes, sleep, startSync, stopPerson, textOf, tree, vaultPath, waitUntil } from "./harness.ts";
import type { Person, ServerFixture } from "./harness.ts";

const CROWD = 25;
const ROOT = "P";
/** board + shared note + 4 starting notes + 3 starting pictures. */
const BASE_FILES = 9;

let fixture: ServerFixture | null = null;
const people: Person[] = [];

afterEach(async () => {
	await Promise.all(people.splice(0).map((p) => stopPerson(p)));
	if (fixture) await fixture.close();
	fixture = null;
});

function loginOf(i: number): string {
	return `p${String(i).padStart(2, "0")}`;
}

function board(): CanvasJson {
	const nodes: CanvasJson["nodes"] = [];
	for (let i = 0; i < 10; i++) nodes.push({ id: `n${i}`, type: "text", text: `card ${i}`, x: i * 260, y: 0, width: 240, height: 80 });
	return { nodes, edges: [{ id: "e0", fromNode: "n0", fromSide: "right", toNode: "n1", toSide: "left" }] };
}

/** The first person owns the project; everybody else joins through one invitation link. Returns the project id. */
async function gather(count: number): Promise<string> {
	fixture = await bootServer({});
	for (let i = 0; i < count; i++) people.push(await newPerson(fixture, loginOf(i)));
	const owner = people[0]!;
	owner.host.seed(`${ROOT}/board.canvas`, formatCanvasData(board()));
	owner.host.seed(`${ROOT}/shared.md`, "# Shared\n");
	for (let i = 0; i < 4; i++) owner.host.seed(`${ROOT}/notes/start${i}.md`, `starting note ${i}\n`.repeat(5));
	for (let i = 0; i < 3; i++) owner.host.seed(`${ROOT}/attachments/start${i}.png`, pngBytes(900 + i, 2000));
	const project = await owner.api.createProject("Crowd");
	await startSync(fixture, owner, project.id, ROOT);
	const link = await owner.api.createLink(project.id, { role: "editor", ttlHours: 2, maxUses: 100, guestAllowed: false });
	await Promise.all(
		people.slice(1).map(async (person) => {
			await person.api.acceptLink(link.code);
			await startSync(fixture!, person, project.id, ROOT);
		}),
	);
	return project.id;
}

function same(a: Map<string, Uint8Array>, b: Map<string, Uint8Array>): boolean {
	if (a.size !== b.size) return false;
	for (const [rel, bytes] of a) if (!sameBytes(bytes, b.get(rel))) return false;
	return true;
}

/** Wait until every given person has exactly the files of the first one. */
async function allConverge(group: Person[], timeoutMs = 60000): Promise<void> {
	const reference = group[0]!;
	await waitUntil(
		`${group.length} people to hold identical files`,
		() => {
			const expected = tree(reference);
			return group.every((p) => p === reference || same(expected, tree(p)));
		},
		timeoutMs,
		100,
	);
}

function describeSplit(group: Person[]): string {
	const reference = tree(group[0]!);
	const lines: string[] = [];
	for (const person of group) {
		const t = tree(person);
		const missing = [...reference.keys()].filter((k) => !t.has(k));
		const extra = [...t.keys()].filter((k) => !reference.has(k));
		const differing = [...reference].filter(([k, v]) => t.has(k) && !sameBytes(v, t.get(k))).map(([k]) => k);
		if (missing.length + extra.length + differing.length > 0) lines.push(`${person.login}: missing ${missing.length}, extra ${extra.length}, differing ${differing.join(",")}`);
	}
	return lines.join("\n") || "(identical)";
}

function readBoard(person: Person): CanvasJson {
	return parseCanvasJson(textOf(person, "board.canvas") as string) as CanvasJson;
}

/** One person's busy minute: a new card, a moved card, a line in the shared note, an own note, an own picture. */
function work(person: Person, index: number): void {
	const data = readBoard(person);
	data.nodes.push({ id: `c-${person.login}`, type: "text", text: `added by ${person.login}`, x: index * 40, y: 200 + index * 10, width: 200, height: 60 });
	const moved = data.nodes.find((n) => n.id === `n${index % 10}`);
	if (moved) moved.x = 5000 + index;
	person.host.external.write(`${ROOT}/board.canvas`, formatCanvasData(data));
	const shared = textOf(person, "shared.md") ?? "";
	person.host.external.write(`${ROOT}/shared.md`, `${shared}${person.login} was here\n`);
	person.host.external.write(`${ROOT}/own/${person.login}.md`, `notes of ${person.login}\n`.repeat(3));
	person.host.external.write(`${ROOT}/attachments/${person.login}.png`, pngBytes(index + 1, 1500));
}

function assertEveryoneContributed(person: Person, group: Person[]): void {
	const data = readBoard(person);
	const ids = new Set(data.nodes.map((n) => n.id));
	for (const other of group) assert.ok(ids.has(`c-${other.login}`), `${person.login}'s board lacks the card of ${other.login}`);
	for (let i = 0; i < 10; i++) assert.ok(ids.has(`n${i}`), `${person.login}'s board lost the original card n${i}`);
	assert.equal(data.nodes.length, 10 + group.length, `${person.login}'s board has the wrong number of cards`);
	assert.equal(data.edges.length, 1);
	const shared = textOf(person, "shared.md") as string;
	for (const other of group) {
		const count = shared.split(`${other.login} was here\n`).length - 1;
		assert.equal(count, 1, `${person.login}: the line of ${other.login} must appear exactly once in shared.md, found ${count}`);
	}
	assert.ok(shared.startsWith("# Shared\n"));
	for (const other of group) {
		assert.equal(textOf(person, `own/${other.login}.md`), `notes of ${other.login}\n`.repeat(3), `${person.login} lacks the note of ${other.login}`);
		assert.ok(person.host.has(vaultPath(person, `attachments/${other.login}.png`)), `${person.login} lacks the picture of ${other.login}`);
	}
}

describe("a crowd on one project", () => {
	test(`${CROWD} people join, all edit the same board and note at once, and everybody ends with the same files`, async () => {
		const started = Date.now();
		await gather(CROWD);
		await allConverge(people);
		console.log(`${CROWD} people joined and converged in ${Date.now() - started} ms`);
		for (const person of people) assert.equal(tree(person).size, BASE_FILES, `${person.login} must start with the ${BASE_FILES} shared files`);

		const busy = Date.now();
		people.forEach((person, index) => work(person, index));
		await allConverge(people);
		console.log(`${CROWD} people edited at once and converged in ${Date.now() - busy} ms`);
		for (const person of people) assertEveryoneContributed(person, people);
		assert.equal(tree(people[3]!).size, BASE_FILES + CROWD * 2, describeSplit(people));
		// Several people moved the same card: whoever won, it is one of the offered positions and the same for everybody.
		const positions = new Set(people.map((p) => readBoard(p).nodes.find((n) => n.id === "n3")?.x));
		assert.equal(positions.size, 1, "everybody sees the same position of a card that several people moved");
		for (const person of people) assert.equal(person.sync!.issues().length, 0, `${person.login}: ${JSON.stringify(person.sync!.issues())}`);
	});

	test("a latecomer gets the whole board and every picture while the others keep typing", async () => {
		const projectId = await gather(CROWD - 1);
		await allConverge(people);
		people.forEach((person, index) => work(person, index));
		const latecomer = await newPerson(fixture!, "late");
		people.push(latecomer);
		const owner = people[0]!;
		const link = await owner.api.createLink(projectId, { role: "editor", ttlHours: 1, maxUses: 1, guestAllowed: false });
		await latecomer.api.acceptLink(link.code);
		await startSync(fixture!, latecomer, projectId, "Elsewhere/Mounted");
		await allConverge(people);
		assert.equal(tree(latecomer).size, BASE_FILES + (CROWD - 1) * 2, describeSplit(people));
		assertEveryoneContributed(latecomer, people.slice(0, CROWD - 1));
	});

	test("a third of the people work offline, everybody keeps editing, and the merge loses nothing", async () => {
		const projectId = await gather(CROWD);
		await allConverge(people);
		const away = people.filter((_, i) => i % 3 === 1);
		const stay = people.filter((_, i) => i % 3 !== 1);
		assert.ok(away.length >= 8);
		for (const person of away) await stopPerson(person);

		people.forEach((person, index) => work(person, index));
		await allConverge(stay);
		for (const person of stay) assert.equal(textOf(person, "shared.md")?.includes(`${away[0]!.login} was here`), false, "nothing from the absent people can arrive yet");

		await Promise.all(away.map((person) => startSync(fixture!, person, projectId, ROOT)));
		await allConverge(people, 90000);
		for (const person of people) assertEveryoneContributed(person, people);
		assert.equal(tree(people[1]!).size, BASE_FILES + CROWD * 2, describeSplit(people));
	});

	test("the server restarts while everybody is connected and everything written around it arrives", async () => {
		await gather(CROWD);
		await allConverge(people);
		const first = people.slice(0, CROWD / 2);
		const second = people.slice(CROWD / 2);
		first.forEach((person, index) => work(person, index));
		await sleep(150);
		await fixture!.restart();
		second.forEach((person, index) => work(person, index + first.length));
		await allConverge(people, 120000);
		for (const person of people) assertEveryoneContributed(person, people);
	});
});
