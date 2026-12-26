// Test harness: a shared project with N simulated users (FakeHost vault + DocStore + loopback connection + ProjectSync each),
// a manual clock, and helpers to settle the whole system. Used by the sync tests; reusable for integration tests.
import type { BlobApi, Clock, Logger } from "../types.ts";
import type { Limits, PublicUser, Role } from "../../../../shared/protocol.ts";
import { colorForId } from "../../../../shared/protocol.ts";
import type { CanvasJson, CanvasNodeJson } from "../../../../shared/canvas-data.ts";
import { formatCanvasData } from "../../../../shared/canvas-data.ts";
import { toVaultPath } from "../../../../shared/files.ts";
import { createProjectSync } from "../sync/project-sync.ts";
import type { ProjectSyncEngine } from "../sync/project-sync.ts";
import { createFakeBlobApi } from "./fake-blob-api.ts";
import type { FakeBlobApi, FakeBlobApiOptions } from "./fake-blob-api.ts";
import { createFakeHost } from "./fake-host.ts";
import type { FakeHost, FakeHostOptions } from "./fake-host.ts";
import { createLoopbackNetwork } from "./loopback.ts";
import type { LoopbackConnection, LoopbackNetwork } from "./loopback.ts";
import { createManualClock, yieldToEventLoop } from "./manual-clock.ts";
import type { ManualClock } from "./manual-clock.ts";
import { createTestStore } from "./memory-store.ts";
import type { TestStore } from "./memory-store.ts";

export interface CollectingLogger extends Logger {
	readonly lines: Array<{ level: "debug" | "info" | "warn" | "error"; text: string }>;
	of(level: "warn" | "error"): string[];
}

export function createCollectingLogger(echo = false): CollectingLogger {
	const lines: CollectingLogger["lines"] = [];
	const add = (level: "debug" | "info" | "warn" | "error") => (...args: unknown[]) => {
		const text = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
		lines.push({ level, text });
		if (echo && level !== "debug") console.log(`[${level}] ${text}`);
	};
	return {
		lines,
		debug: add("debug"),
		info: add("info"),
		warn: add("warn"),
		error: add("error"),
		of: (level) => lines.filter((l) => l.level === level).map((l) => l.text),
	};
}

export interface TestUser {
	readonly name: string;
	readonly user: PublicUser;
	readonly rootPath: string;
	readonly host: FakeHost;
	readonly store: TestStore;
	readonly log: CollectingLogger;
	conn: LoopbackConnection;
	sync: ProjectSyncEngine;
	/** Vault path of a project-relative path. */
	path(rel: string): string;
	text(rel: string): string | null;
	bytes(rel: string): Uint8Array | null;
	/** Every project file as relative path -> bytes (backup folder excluded unless asked for). */
	tree(options?: { backups?: boolean }): Map<string, Uint8Array>;
	/** Paths of the backup folder below the project root. */
	backups(): string[];
	/** Cut and restore this user's network. */
	disconnect(): void;
	reconnect(): void;
	/** Stop this user's engine (flushing), keep vault and store. */
	stop(): Promise<void>;
	/** Stop and start again with a fresh connection and engine on the same vault and store. */
	restart(options?: { connect?: boolean }): Promise<void>;
}

export interface AddUserOptions {
	role?: Role;
	rootPath?: string;
	host?: FakeHostOptions;
	/** Start the engine (default true). */
	start?: boolean;
	/** Start the connection (default true). */
	connect?: boolean;
	limits?: Limits;
	/** Files to place in the vault before the engine starts: project-relative path -> content. */
	files?: Record<string, string | Uint8Array>;
}

export interface TestProject {
	readonly projectId: string;
	readonly clock: ManualClock;
	readonly net: LoopbackNetwork;
	readonly blobs: FakeBlobApi;
	readonly users: Map<string, TestUser>;
	addUser(name: string, options?: AddUserOptions): Promise<TestUser>;
	/** Run everything to quiescence: network, engines, debounce timers (the manual clock advances). */
	settle(options?: { advanceMs?: number; maxRounds?: number; timers?: boolean }): Promise<void>;
	close(): Promise<void>;
}

export function userFor(name: string): PublicUser {
	const id = `dev:${name}`;
	return { id, login: name, name: name[0].toUpperCase() + name.slice(1), color: colorForId(id).color };
}

export function createTestProject(options: { projectId?: string; blobs?: FakeBlobApiOptions; echoLogs?: boolean } = {}): TestProject {
	const projectId = options.projectId ?? "p_" + "0123456789abcdef01234567";
	const clock = createManualClock();
	const net = createLoopbackNetwork({ clock });
	const blobs = createFakeBlobApi(options.blobs);
	const users = new Map<string, TestUser>();

	function build(clientName: string, name: string, host: FakeHost, store: TestStore, log: CollectingLogger, role: Role, rootPath: string, limits: Limits | undefined, connect: boolean) {
		const user = userFor(name);
		const storeKey = `test/${projectId}`;
		const conn = net.connect({ client: clientName, projectId, user, role, store, storeKey, ...(limits ? { limits } : {}) });
		const api: BlobApi = blobs.forClient(name);
		const sync = createProjectSync({
			projectId,
			rootPath,
			conn,
			host,
			store,
			storeKey,
			api,
			user,
			clock: clock as Clock,
			log,
			...(limits ? { limits } : {}),
		});
		if (connect) conn.start();
		return { conn, sync };
	}

	const project: TestProject = {
		projectId,
		clock,
		net,
		blobs,
		users,
		async addUser(name, opts = {}) {
			const rootPath = opts.rootPath ?? "";
			const host = createFakeHost({ name, clock, ...opts.host });
			const store = createTestStore();
			const log = createCollectingLogger(options.echoLogs ?? false);
			for (const [rel, content] of Object.entries(opts.files ?? {})) host.seed(toVaultPath(rootPath, rel), content);
			let role: Role = opts.role ?? "editor";
			let generation = 0;
			const first = build(name, name, host, store, log, role, rootPath, opts.limits, opts.connect ?? true);
			const entry: TestUser = {
				name,
				user: userFor(name),
				rootPath,
				host,
				store,
				log,
				conn: first.conn,
				sync: first.sync,
				path: (rel) => toVaultPath(rootPath, rel),
				text: (rel) => host.text(toVaultPath(rootPath, rel)),
				bytes: (rel) => host.bytes(toVaultPath(rootPath, rel)),
				tree(treeOptions = {}) {
					const out = new Map<string, Uint8Array>();
					const prefix = rootPath === "" ? "" : rootPath + "/";
					for (const file of host.files(rootPath)) {
						const rel = file.slice(prefix.length);
						if (!treeOptions.backups && rel.startsWith(".canvoyage-backup/")) continue;
						out.set(rel, host.bytes(file) as Uint8Array);
					}
					return out;
				},
				backups() {
					const prefix = toVaultPath(rootPath, ".canvoyage-backup/");
					return host.files(rootPath).filter((p) => p.startsWith(prefix));
				},
				disconnect() {
					net.disconnect(entry.conn.client);
				},
				reconnect() {
					net.reconnect(entry.conn.client);
				},
				async stop() {
					await entry.sync.stop();
				},
				async restart(restartOptions = {}) {
					await entry.sync.stop();
					await entry.conn.stop();
					role = net.currentRole(entry.conn.client) ?? role;
					const next = build(`${name}#${++generation}`, name, host, store, log, role, rootPath, opts.limits, restartOptions.connect ?? true);
					entry.conn = next.conn;
					entry.sync = next.sync;
					await entry.sync.start();
				},
			};
			users.set(name, entry);
			if (opts.start ?? true) await entry.sync.start();
			return entry;
		},
		async settle(settleOptions = {}) {
			const step = settleOptions.advanceMs ?? 600;
			const maxRounds = settleOptions.maxRounds ?? 400;
			const useTimers = settleOptions.timers ?? true;
			let quiet = 0;
			let last = "";
			for (let round = 0; round < maxRounds; round++) {
				await net.flush();
				for (const u of users.values()) {
					u.host.flushEvents();
					await u.sync.settle();
				}
				await net.flush();
				await yieldToEventLoop();
				const timers = useTimers && [...users.values()].some((u) => u.sync.hasPendingTimers());
				const signature = JSON.stringify([
					net.stats.messages,
					[...users.values()].map((u) => [u.host.counts.writeText, u.host.counts.writeBinary, u.host.counts.rename, u.host.counts.remove, u.sync.busy(), u.sync.state]),
					blobs.calls.length,
				]);
				if (timers) {
					await clock.advance(step);
					quiet = 0;
					last = "";
					continue;
				}
				if (signature === last) {
					quiet++;
					if (quiet >= 2) return;
				} else {
					quiet = 0;
					last = signature;
				}
			}
			throw new Error("test project did not settle");
		},
		async close() {
			for (const u of users.values()) await u.sync.stop().catch(() => undefined);
			await net.destroy();
			const leaked = clock.pending();
			clock.clear();
			if (leaked > 0) throw new Error(`${leaked} timer(s) were still pending after every engine and connection stopped`);
		},
	};
	return project;
}

// ---- content helpers ------------------------------------------------------------------------------------

/** A file that passes the PNG signature check; `seed` makes the bytes unique. */
export function fakePng(seed: number, extra = 200): Uint8Array {
	const bytes = new Uint8Array(8 + 8 + extra);
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
	let state = (seed * 2654435761) >>> 0 || 1;
	for (let i = 16; i < bytes.length; i++) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		bytes[i] = state >>> 24;
	}
	return bytes;
}

export function textNode(id: string, text: string, x = 0, y = 0, extra: Partial<CanvasNodeJson> = {}): CanvasNodeJson {
	return { id, type: "text", text, x, y, width: 250, height: 60, ...extra };
}

export function fileNode(id: string, file: string, x = 0, y = 0): CanvasNodeJson {
	return { id, type: "file", file, x, y, width: 400, height: 300 };
}

export function canvasFileText(data: CanvasJson): string {
	return formatCanvasData(data);
}

export function sameBytesAll(a: Map<string, Uint8Array>, b: Map<string, Uint8Array>): string[] {
	const problems: string[] = [];
	for (const [path, bytes] of a) {
		const other = b.get(path);
		if (!other) problems.push(`missing on second: ${path}`);
		else if (other.length !== bytes.length || other.some((v, i) => v !== bytes[i])) problems.push(`different content: ${path}`);
	}
	for (const path of b.keys()) if (!a.has(path)) problems.push(`missing on first: ${path}`);
	return problems;
}
