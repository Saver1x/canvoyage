// In-memory vault implementing Host with Obsidian-like semantics: only files are reported, folders are implicit,
// create/modify/delete/rename events, optional case-insensitive paths (Windows/macOS), failure injection and counters.
import type { Clock, Host, HostStat, Unsub, VaultChange } from "../types.ts";

export type HostOp = "readText" | "writeText" | "readBinary" | "writeBinary" | "exists" | "stat" | "remove" | "rename" | "listFiles";

export interface FakeHostOptions {
	name?: string;
	clock?: Clock;
	/** Paths compare case-insensitively and keep the casing of the first writer (default true: the owner uses Windows). */
	caseInsensitive?: boolean;
	/**
	 * When events reach listeners: "microtask" (default, like Obsidian's async dispatch), "sync" (inside the write call, hostile for
	 * naive engines) or "manual" (queued until flushEvents()).
	 */
	eventMode?: "microtask" | "sync" | "manual";
	/** Offer the atomic writeTextIfUnchanged like Obsidian's vault.process (default true); false makes the engine read, compare and write. */
	atomicWrite?: boolean;
}

export interface FailureRule {
	/** Matches the path argument (any of both for rename). Default: every path. */
	path?: string | RegExp | ((path: string) => boolean);
	/** How many calls fail; default 1, Infinity for always. */
	times?: number;
	error?: Error;
}

interface StoredFile {
	path: string;
	data: Uint8Array;
	mtime: number;
}

export interface HostCounts {
	readText: number;
	writeText: number;
	readBinary: number;
	writeBinary: number;
	remove: number;
	rename: number;
	listFiles: number;
}

export interface FakeHost extends Host {
	readonly name: string;
	readonly counts: HostCounts;
	/** Every path argument ever passed to a Host method (to assert nothing outside the project root was touched). */
	readonly accessed: Set<string>;
	/** Files moved to the trash by remove(), newest last. */
	readonly trashed: Array<{ path: string; data: Uint8Array }>;
	/** Every mutating call in order: `engine write a.md`, `external delete b.md`, ... (for debugging and ordering assertions). */
	readonly ops: string[];
	/** Engine writes (writeText/writeBinary calls) per path. */
	writesTo(path: string): number;
	totalWrites(): number;
	resetCounts(): void;
	/** Simulates a user or another program working in the vault: same events as Obsidian would emit, no counters. */
	readonly external: {
		write(path: string, content: string | Uint8Array): void;
		delete(path: string): void;
		rename(from: string, to: string): void;
	};
	/** Read without counting; null when missing. */
	text(path: string): string | null;
	bytes(path: string): Uint8Array | null;
	has(path: string): boolean;
	/** Every file path (actual casing), sorted. */
	files(prefix?: string): string[];
	/** Put a file in place without any event (prepares a vault before the engine starts). */
	seed(path: string, content: string | Uint8Array): void;
	injectFailure(op: HostOp, rule?: FailureRule): void;
	clearFailures(): void;
	flushEvents(): void;
	/** Throw away the queued events (manual event mode) as if the watcher had missed them. */
	dropEvents(): void;
	readonly pendingEvents: number;
	readonly listenerCount: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

export function createFakeHost(options: FakeHostOptions = {}): FakeHost {
	const insensitive = options.caseInsensitive ?? true;
	const mode = options.eventMode ?? "microtask";
	const files = new Map<string, StoredFile>();
	const listeners = new Set<(change: VaultChange) => void>();
	const queue: VaultChange[] = [];
	const failures: Array<{ op: HostOp; rule: FailureRule; left: number }> = [];
	const writeCounts = new Map<string, number>();
	const counts: HostCounts = { readText: 0, writeText: 0, readBinary: 0, writeBinary: 0, remove: 0, rename: 0, listFiles: 0 };
	const accessed = new Set<string>();
	const trashed: Array<{ path: string; data: Uint8Array }> = [];
	const ops: string[] = [];
	let lastMtime = 0;

	const key = (path: string) => (insensitive ? path.toLowerCase() : path);

	function nextMtime(): number {
		const base = options.clock ? options.clock.now() : 0;
		lastMtime = Math.max(base, lastMtime + 1);
		return lastMtime;
	}

	function deliver(change: VaultChange): void {
		for (const listener of [...listeners]) {
			try {
				listener(change);
			} catch (error) {
				queueMicrotask(() => {
					throw error;
				});
			}
		}
	}

	function emit(change: VaultChange): void {
		if (mode === "sync") deliver(change);
		else if (mode === "manual") queue.push(change);
		else queueMicrotask(() => deliver(change));
	}

	function touch(path: string): void {
		accessed.add(path);
	}

	function maybeFail(op: HostOp, ...paths: string[]): void {
		for (const failure of failures) {
			if (failure.op !== op || failure.left <= 0) continue;
			const matcher = failure.rule.path;
			const hit =
				matcher === undefined ||
				paths.some((p) => (typeof matcher === "string" ? matcher === p : matcher instanceof RegExp ? matcher.test(p) : matcher(p)));
			if (!hit) continue;
			failure.left--;
			throw failure.rule.error ?? new Error(`injected failure: ${op} ${paths.join(" -> ")}`);
		}
	}

	function put(path: string, data: Uint8Array, silent: boolean): void {
		const k = key(path);
		const existing = files.get(k);
		if (existing) {
			existing.data = data;
			existing.mtime = nextMtime();
			if (!silent) emit({ type: "modify", path: existing.path });
		} else {
			files.set(k, { path, data, mtime: nextMtime() });
			if (!silent) emit({ type: "create", path });
		}
	}

	function drop(path: string): StoredFile | null {
		const k = key(path);
		const existing = files.get(k);
		if (!existing) return null;
		files.delete(k);
		emit({ type: "delete", path: existing.path });
		return existing;
	}

	function move(from: string, to: string): void {
		const source = files.get(key(from));
		if (!source) throw new Error(`rename: source does not exist: ${from}`);
		const target = files.get(key(to));
		if (target && target !== source) throw new Error(`Destination file already exists! ${to}`);
		files.delete(key(from));
		const oldPath = source.path;
		source.path = to;
		source.mtime = nextMtime();
		files.set(key(to), source);
		emit({ type: "rename", path: to, oldPath });
	}

	function toBytes(content: string | Uint8Array): Uint8Array {
		return typeof content === "string" ? encoder.encode(content) : content.slice();
	}

	const host: FakeHost = {
		name: options.name ?? "host",
		counts,
		accessed,
		trashed,
		ops,
		writesTo: (path) => writeCounts.get(key(path)) ?? 0,
		totalWrites: () => counts.writeText + counts.writeBinary,
		resetCounts() {
			for (const name of Object.keys(counts) as Array<keyof HostCounts>) counts[name] = 0;
			writeCounts.clear();
		},
		async readText(path) {
			touch(path);
			counts.readText++;
			maybeFail("readText", path);
			const file = files.get(key(path));
			if (!file) throw new Error(`ENOENT: ${path}`);
			return decoder.decode(file.data);
		},
		async writeText(path, text) {
			touch(path);
			counts.writeText++;
			writeCounts.set(key(path), (writeCounts.get(key(path)) ?? 0) + 1);
			maybeFail("writeText", path);
			ops.push(`engine write ${path}`);
			put(path, encoder.encode(text), false);
		},
		...(options.atomicWrite === false
			? {}
			: {
					async writeTextIfUnchanged(path: string, expected: string | null, text: string): Promise<boolean> {
						touch(path);
						maybeFail("writeText", path);
						const file = files.get(key(path));
						const current = file ? decoder.decode(file.data).replace(/\r\n?/g, "\n") : null;
						if (current !== expected) return false;
						counts.writeText++;
						writeCounts.set(key(path), (writeCounts.get(key(path)) ?? 0) + 1);
						ops.push(`engine write ${path}`);
						put(path, encoder.encode(text), false);
						return true;
					},
				}),
		async readBinary(path) {
			touch(path);
			counts.readBinary++;
			maybeFail("readBinary", path);
			const file = files.get(key(path));
			if (!file) throw new Error(`ENOENT: ${path}`);
			return file.data.slice();
		},
		async writeBinary(path, data) {
			touch(path);
			counts.writeBinary++;
			writeCounts.set(key(path), (writeCounts.get(key(path)) ?? 0) + 1);
			maybeFail("writeBinary", path);
			ops.push(`engine write ${path}`);
			put(path, data, false);
		},
		async exists(path) {
			touch(path);
			maybeFail("exists", path);
			const k = key(path);
			if (files.has(k)) return true;
			const folder = k.endsWith("/") ? k : k + "/";
			for (const other of files.keys()) if (other.startsWith(folder)) return true;
			return false;
		},
		async stat(path): Promise<HostStat | null> {
			touch(path);
			maybeFail("stat", path);
			const file = files.get(key(path));
			return file ? { size: file.data.length, mtime: file.mtime } : null;
		},
		async remove(path) {
			touch(path);
			counts.remove++;
			maybeFail("remove", path);
			ops.push(`engine remove ${path}`);
			const removed = drop(path);
			if (removed) trashed.push({ path: removed.path, data: removed.data });
		},
		async rename(from, to) {
			touch(from);
			touch(to);
			counts.rename++;
			maybeFail("rename", from, to);
			ops.push(`engine rename ${from} -> ${to}`);
			move(from, to);
		},
		async listFiles(folder) {
			touch(folder);
			counts.listFiles++;
			maybeFail("listFiles", folder);
			return host.files(folder);
		},
		onChange(callback): Unsub {
			listeners.add(callback);
			return () => {
				listeners.delete(callback);
			};
		},
		external: {
			write(path, content) {
				ops.push(`external write ${path}`);
				put(path, toBytes(content), false);
			},
			delete(path) {
				ops.push(`external delete ${path}`);
				drop(path);
			},
			rename(from, to) {
				ops.push(`external rename ${from} -> ${to}`);
				move(from, to);
			},
		},
		text(path) {
			const file = files.get(key(path));
			return file ? decoder.decode(file.data) : null;
		},
		bytes(path) {
			const file = files.get(key(path));
			return file ? file.data.slice() : null;
		},
		has(path) {
			return files.has(key(path));
		},
		files(prefix = "") {
			const folder = prefix === "" ? "" : key(prefix).replace(/\/+$/, "") + "/";
			const out: string[] = [];
			for (const [k, file] of files) if (folder === "" || k.startsWith(folder)) out.push(file.path);
			return out.sort();
		},
		seed(path, content) {
			put(path, toBytes(content), true);
		},
		injectFailure(op, rule = {}) {
			failures.push({ op, rule, left: rule.times ?? 1 });
		},
		clearFailures() {
			failures.length = 0;
		},
		flushEvents() {
			while (queue.length > 0) deliver(queue.shift() as VaultChange);
		},
		dropEvents() {
			queue.length = 0;
		},
		get pendingEvents() {
			return queue.length;
		},
		get listenerCount() {
			return listeners.size;
		},
	};
	return host;
}
