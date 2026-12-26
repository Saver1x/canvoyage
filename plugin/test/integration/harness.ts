// End-to-end harness: the REAL server (in-process), the REAL network layer and sync engine, with in-memory vaults.
// Several simulated people, each with a vault (FakeHost), a local store, an API client, a WebSocket connection and a ProjectSync.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { startServer } from "../../../server/src/index.ts";
import type { RunningServer, StartOptions } from "../../../server/src/index.ts";
import { createLogger } from "../../../server/src/log.ts";
import type { PublicUser } from "../../../shared/protocol.ts";
import { ApiClient } from "../../src/core/net/api.ts";
import { createProjectConnection } from "../../src/core/net/connection.ts";
import type { ManagedProjectConnection } from "../../src/core/net/connection.ts";
import { fetchTransport } from "../../src/core/net/fetch-transport.ts";
import { MemoryDocStore } from "../../src/core/store/memory-store.ts";
import { systemClock } from "../../src/core/clock.ts";
import { createFakeHost } from "../../src/core/testing/fake-host.ts";
import type { FakeHost } from "../../src/core/testing/fake-host.ts";
import { createCollectingLogger } from "../../src/core/testing/harness.ts";
import type { CollectingLogger } from "../../src/core/testing/harness.ts";
import { createProjectSync } from "../../src/core/sync/project-sync.ts";
import type { Limits } from "../../../shared/protocol.ts";
import type { ProjectSync } from "../../src/core/types.ts";
import { createWsAdapter } from "../net/helpers.ts";

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitUntil(label: string, condition: () => boolean | Promise<boolean>, timeoutMs = 20000, stepMs = 50): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		let ok = false;
		try {
			ok = await condition();
		} catch {
			ok = false;
		}
		if (ok) return;
		if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
		await sleep(stepMs);
	}
}

export interface ServerFixture {
	server: RunningServer;
	dir: string;
	restart(options?: Partial<StartOptions>): Promise<void>;
	close(): Promise<void>;
}

export async function bootServer(options: Partial<StartOptions> = {}, dataDir?: string): Promise<ServerFixture> {
	const dir = dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "ct-e2e-"));
	const base: StartOptions = {
		port: 0,
		host: "127.0.0.1",
		dataDir: path.join(dir, "data"),
		devLogin: true,
		jobs: false,
		minFreeDiskBytes: 0,
		freeDisk: async () => 50 * 1024 ** 3,
		log: createLogger({ level: "warn", sink: () => {} }),
		tuning: { shutdownGraceMs: 500, rateAuthPerMin: 1e6, rateAuthPollPerMin: 1e6, rateApiPerMin: 1e6, rateBlobPutPerMin: 1e6, rateWsConnectPerMin: 1e6 },
		...options,
	};
	const fixture: ServerFixture = {
		server: await startServer(base),
		dir,
		async restart(extra = {}) {
			const port = fixture.server.port;
			await fixture.server.close();
			fixture.server = await startServer({ ...base, ...extra, port });
		},
		async close() {
			await fixture.server.close().catch(() => undefined);
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
	return fixture;
}

export interface Person {
	login: string;
	token: string;
	user: PublicUser;
	api: ApiClient;
	host: FakeHost;
	store: MemoryDocStore;
	log: CollectingLogger;
	unauthorized: number;
	conn: ManagedProjectConnection | null;
	sync: ProjectSync | null;
	rootPath: string;
}

/** Sign a person in (dev login) and give them an empty vault. */
export async function newPerson(fixture: ServerFixture, login: string): Promise<Person> {
	const person: Person = {
		login,
		token: "",
		user: { id: "", login, name: login, color: "#000000" },
		api: undefined as never,
		host: createFakeHost({ name: login }),
		store: new MemoryDocStore(),
		log: createCollectingLogger(false),
		unauthorized: 0,
		conn: null,
		sync: null,
		rootPath: "",
	};
	person.api = new ApiClient({
		baseUrl: fixture.server.url,
		transport: fetchTransport(),
		getToken: () => person.token || null,
		onUnauthorized: () => {
			person.unauthorized++;
		},
	});
	const result = await person.api.devLogin(login);
	person.token = result.token;
	person.user = result.user;
	return person;
}

/** Start the connection and the sync engine of a person for a project, mounted at `rootPath` of their vault. */
export async function startSync(fixture: ServerFixture, person: Person, projectId: string, rootPath: string, limits?: Limits): Promise<ProjectSync> {
	person.rootPath = rootPath;
	const adapter = createWsAdapter();
	const storeKey = `e2e/${projectId}`;
	const conn = createProjectConnection({
		baseUrl: fixture.server.url,
		projectId,
		getToken: () => person.token || null,
		webSocketCtor: adapter.ctor,
		store: person.store,
		storeKey,
		clock: systemClock,
		log: person.log,
		clientName: "e2e/1",
	});
	const sync = createProjectSync({
		projectId,
		rootPath,
		conn,
		host: person.host,
		store: person.store,
		storeKey,
		api: person.api,
		user: person.user,
		clock: systemClock,
		log: person.log,
		...(limits ? { limits } : {}),
	});
	person.conn = conn;
	person.sync = sync;
	conn.start();
	await sync.start();
	return sync;
}

export async function stopPerson(person: Person): Promise<void> {
	await person.sync?.stop().catch(() => undefined);
	await person.conn?.stop().catch(() => undefined);
	person.sync = null;
	person.conn = null;
}

export function vaultPath(person: Person, rel: string): string {
	return person.rootPath === "" ? rel : `${person.rootPath}/${rel}`;
}

export function textOf(person: Person, rel: string): string | null {
	return person.host.text(vaultPath(person, rel));
}

export function bytesOf(person: Person, rel: string): Uint8Array | null {
	return person.host.bytes(vaultPath(person, rel));
}

/** Project files of a person as relative path -> bytes (backup folder excluded). */
export function tree(person: Person): Map<string, Uint8Array> {
	const out = new Map<string, Uint8Array>();
	const prefix = person.rootPath === "" ? "" : person.rootPath + "/";
	for (const file of person.host.files(person.rootPath)) {
		const rel = file.slice(prefix.length);
		if (rel.startsWith(".canvoyage-backup/")) continue;
		out.set(rel, person.host.bytes(file) as Uint8Array);
	}
	return out;
}

export function sameBytes(a: Uint8Array | null | undefined, b: Uint8Array | null | undefined): boolean {
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

/** A PNG that passes the server's signature check; `seed` makes the bytes unique. */
export function pngBytes(seed: number, extra = 300): Uint8Array {
	const bytes = new Uint8Array(16 + extra);
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
	let state = (seed * 2654435761) >>> 0 || 1;
	for (let i = 16; i < bytes.length; i++) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		bytes[i] = state >>> 24;
	}
	return bytes;
}

/** Wait until two people's project trees are byte-identical. */
export async function converge(a: Person, b: Person, timeoutMs = 20000): Promise<void> {
	await waitUntil(
		`trees of ${a.login} and ${b.login} to match`,
		() => {
			const ta = tree(a);
			const tb = tree(b);
			if (ta.size !== tb.size) return false;
			for (const [rel, bytes] of ta) if (!sameBytes(bytes, tb.get(rel))) return false;
			return true;
		},
		timeoutMs,
	);
}

export function describeDiff(a: Person, b: Person): string {
	const ta = tree(a);
	const tb = tree(b);
	const lines: string[] = [];
	for (const [rel, bytes] of ta) {
		const other = tb.get(rel);
		if (!other) lines.push(`only on ${a.login}: ${rel}`);
		else if (!sameBytes(bytes, other)) lines.push(`differs: ${rel}`);
	}
	for (const rel of tb.keys()) if (!ta.has(rel)) lines.push(`only on ${b.login}: ${rel}`);
	return lines.join("\n") || "(identical)";
}
