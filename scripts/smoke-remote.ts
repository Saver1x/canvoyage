// Smoke test against a RUNNING Canvoyage server, for example one on a remote machine reached through an SSH port forward:
//   ssh -N -L 18830:127.0.0.1:8830 user@<host>      then      node scripts/smoke-remote.ts http://127.0.0.1:18830
// Two simulated people (in-memory vaults) use the real client code: sign in, share a project with a board, a note and pictures, join
// by an invitation link, edit at the same time, go offline and come back. At the end the test project is deleted.
// It signs in with the DEV login, so the server must run with CT_DEV_LOGIN=1: switch that on only while this test runs and only on a
// server that nobody else can reach. Exit code 0 = everything passed.
import { systemClock } from "../plugin/src/core/clock.ts";
import { ApiClient } from "../plugin/src/core/net/api.ts";
import { createProjectConnection } from "../plugin/src/core/net/connection.ts";
import type { ManagedProjectConnection } from "../plugin/src/core/net/connection.ts";
import { fetchTransport } from "../plugin/src/core/net/fetch-transport.ts";
import { MemoryDocStore } from "../plugin/src/core/store/memory-store.ts";
import { createProjectSync } from "../plugin/src/core/sync/project-sync.ts";
import { createFakeHost } from "../plugin/src/core/testing/fake-host.ts";
import type { FakeHost } from "../plugin/src/core/testing/fake-host.ts";
import { createCollectingLogger } from "../plugin/src/core/testing/harness.ts";
import type { ProjectSync } from "../plugin/src/core/types.ts";
import { createWsAdapter } from "../plugin/test/net/helpers.ts";
import { formatCanvasData, parseCanvasJson } from "../shared/canvas-data.ts";
import type { CanvasJson } from "../shared/canvas-data.ts";
import type { PublicUser } from "../shared/protocol.ts";

const base = (process.argv[2] ?? "").replace(/\/+$/, "");
if (!/^https?:\/\//.test(base)) {
	console.error("Usage: node scripts/smoke-remote.ts http://127.0.0.1:18830");
	process.exit(2);
}
const ROOT = "P";
let failures = 0;
const started = Date.now();

function check(label: string, ok: boolean, detail = ""): void {
	if (!ok) failures++;
	console.log(`${ok ? "✔" : "✖"} ${label}${detail ? ` (${detail})` : ""}`);
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(label: string, condition: () => boolean, timeoutMs = 30000): Promise<boolean> {
	const t0 = Date.now();
	while (Date.now() - t0 < timeoutMs) {
		try {
			if (condition()) {
				check(label, true, `${Date.now() - t0} ms`);
				return true;
			}
		} catch {
			/* keep waiting */
		}
		await sleep(50);
	}
	check(label, false, `timed out after ${timeoutMs} ms`);
	return false;
}

interface Person {
	login: string;
	token: string;
	user: PublicUser;
	api: ApiClient;
	host: FakeHost;
	store: MemoryDocStore;
	conn: ManagedProjectConnection | null;
	sync: ProjectSync | null;
}

async function newPerson(login: string): Promise<Person> {
	const person: Person = {
		login,
		token: "",
		user: { id: "", login, name: login, color: "#000000" },
		api: undefined as never,
		host: createFakeHost({ name: login }),
		store: new MemoryDocStore(),
		conn: null,
		sync: null,
	};
	person.api = new ApiClient({ baseUrl: base, transport: fetchTransport(), getToken: () => person.token || null, onUnauthorized: () => undefined });
	const result = await person.api.devLogin(login);
	person.token = result.token;
	person.user = result.user;
	return person;
}

async function startSync(person: Person, projectId: string): Promise<void> {
	const adapter = createWsAdapter();
	const log = createCollectingLogger(false);
	const storeKey = `smoke/${projectId}`;
	const conn = createProjectConnection({
		baseUrl: base,
		projectId,
		getToken: () => person.token || null,
		webSocketCtor: adapter.ctor,
		store: person.store,
		storeKey,
		clock: systemClock,
		log,
		clientName: "smoke/1",
	});
	const sync = createProjectSync({ projectId, rootPath: ROOT, conn, host: person.host, store: person.store, storeKey, api: person.api, user: person.user, clock: systemClock, log });
	person.conn = conn;
	person.sync = sync;
	conn.start();
	await sync.start();
}

async function stop(person: Person): Promise<void> {
	await person.sync?.stop().catch(() => undefined);
	await person.conn?.stop().catch(() => undefined);
	person.sync = null;
	person.conn = null;
}

const textOf = (person: Person, rel: string): string | null => person.host.text(`${ROOT}/${rel}`);
const bytesOf = (person: Person, rel: string): Uint8Array | null => person.host.bytes(`${ROOT}/${rel}`);
function sameBytes(a: Uint8Array | null | undefined, b: Uint8Array | null | undefined): boolean {
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}
/** A PNG that passes the server's signature check; `seed` makes the bytes unique. */
function pngBytes(seed: number, size: number): Uint8Array {
	const bytes = new Uint8Array(16 + size);
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
	let state = (seed * 2654435761) >>> 0 || 1;
	for (let i = 16; i < bytes.length; i++) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		bytes[i] = state >>> 24;
	}
	return bytes;
}
function board(): CanvasJson {
	const nodes: CanvasJson["nodes"] = [];
	for (let i = 0; i < 6; i++) nodes.push({ id: `n${i}`, type: "text", text: `card ${i}`, x: i * 260, y: 0, width: 240, height: 80 });
	return { nodes, edges: [{ id: "e0", fromNode: "n0", fromSide: "right", toNode: "n1", toSide: "left" }] };
}
const boardOf = (person: Person): CanvasJson => parseCanvasJson(textOf(person, "board.canvas") as string) as CanvasJson;

const people: Person[] = [];
let projectId = "";
try {
	const health = await fetch(`${base}/health`).then((r) => r.json() as Promise<{ ok?: boolean; version?: string }>);
	check("server answers /health", health.ok === true, `version ${health.version}`);

	const stamp = String(Date.now()).slice(-6);
	const a = await newPerson(`smoke-a-${stamp}`);
	const b = await newPerson(`smoke-b-${stamp}`);
	people.push(a, b);
	check("two people signed in (dev login)", a.token !== "" && b.token !== "");

	const picture = pngBytes(1, 60_000);
	a.host.seed(`${ROOT}/board.canvas`, formatCanvasData(board()));
	a.host.seed(`${ROOT}/note.md`, "# Note\nfirst line\n");
	a.host.seed(`${ROOT}/attachments/pic.png`, picture);
	const project = await a.api.createProject(`Smoke ${stamp}`);
	projectId = project.id;
	await startSync(a, project.id);
	const link = await a.api.createLink(project.id, { role: "editor", ttlHours: 1, maxUses: 5, guestAllowed: false });
	await b.api.acceptLink(link.code);
	await startSync(b, project.id);

	await waitUntil("friend receives board, note and picture", () => textOf(b, "board.canvas") !== null && textOf(b, "note.md") !== null && sameBytes(bytesOf(b, "attachments/pic.png"), picture));
	check("board is identical", textOf(a, "board.canvas") === textOf(b, "board.canvas"));

	// Both edit at the same time: a new card each, a line in the shared note each.
	const dataA = boardOf(a);
	dataA.nodes.push({ id: "from-a", type: "text", text: "added by A", x: 0, y: 300, width: 200, height: 60 });
	a.host.external.write(`${ROOT}/board.canvas`, formatCanvasData(dataA));
	const dataB = boardOf(b);
	dataB.nodes.push({ id: "from-b", type: "text", text: "added by B", x: 300, y: 300, width: 200, height: 60 });
	b.host.external.write(`${ROOT}/board.canvas`, formatCanvasData(dataB));
	a.host.external.write(`${ROOT}/note.md`, `${textOf(a, "note.md")}line from A\n`);
	b.host.external.write(`${ROOT}/note.md`, `${textOf(b, "note.md")}line from B\n`);
	await waitUntil("both cards survive on both sides", () => {
		const ids = (p: Person): string[] => boardOf(p).nodes.map((n) => n.id);
		return ["from-a", "from-b"].every((id) => ids(a).includes(id) && ids(b).includes(id));
	});
	await waitUntil("both note lines survive on both sides", () => ["line from A", "line from B"].every((s) => (textOf(a, "note.md") ?? "").includes(s) && (textOf(b, "note.md") ?? "").includes(s)));

	// A big picture (about 4 MB) has to cross the SSH forward and the server's blob store.
	const big = pngBytes(2, 4_000_000);
	a.host.external.write(`${ROOT}/attachments/big.png`, big);
	await waitUntil("a 4 MB picture arrives byte for byte", () => sameBytes(bytesOf(b, "attachments/big.png"), big), 60000);

	// Friend goes offline, both edit, friend comes back: nothing is lost.
	await stop(b);
	a.host.external.write(`${ROOT}/note.md`, `${textOf(a, "note.md")}written while B was offline\n`);
	b.host.external.write(`${ROOT}/offline.md`, "written offline by B\n");
	await sleep(500);
	await startSync(b, project.id);
	await waitUntil("after the reconnect B sees A's line and A sees B's file", () => (textOf(b, "note.md") ?? "").includes("while B was offline") && textOf(a, "offline.md") === "written offline by B\n");

	await stop(a);
	await stop(b);
	await a.api.deleteProject(project.id);
	projectId = "";
	check("test project deleted", true);
} catch (error) {
	check("no unexpected error", false, error instanceof Error ? `${error.message}` : String(error));
} finally {
	for (const person of people) await stop(person);
	if (projectId) await people[0]?.api.deleteProject(projectId).catch(() => undefined);
}
console.log(failures === 0 ? `\nALL PASSED in ${((Date.now() - started) / 1000).toFixed(1)} s` : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
