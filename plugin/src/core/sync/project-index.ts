// The project index (docs/PROTOCOL.md §5.1): which files a shared project has, as a Yjs doc.
// Reads never throw: entries with invalid data are ignored and listed by rejected(). Writes validate their input.
import * as Y from "yjs";
import type { ActivityAction, ActivityEntry, IndexEntry, ProjectIndex, Unsub } from "../types.ts";
import { ORIGIN_ENGINE, ORIGIN_REMOTE } from "../types.ts";
import type { FileKind } from "../../../../shared/files.ts";
import { isSha256Hex, kindForPath, normalizeProjectPath, pathCollisionKey, withSuffix } from "../../../../shared/files.ts";
import { DOC_ID_RE, INDEX_DOC_ID, newId } from "../../../../shared/protocol.ts";

export const ACTIVITY_LIMIT = 500;
export const EDIT_ACTIVITY_INTERVAL_MS = 5 * 60 * 1000;
/** `touch` rewrites mtime/by at most this often per user and file; the activity log has its own throttle. */
const TOUCH_INTERVAL_MS = 30 * 1000;

const ACTIONS: ReadonlySet<string> = new Set(["create", "edit", "delete", "rename", "restore", "import"]);
const KINDS: ReadonlySet<string> = new Set(["canvas", "md", "blob"]);

export interface IndexOptions {
	now(): number;
	retentionMs: number;
}

export interface RejectedIndexEntry {
	id: string;
	/** The raw path value as found in the doc (never trusted). */
	path: unknown;
	reason: string;
}

export interface CreateInput {
	kind: FileKind;
	path: string;
	hash?: string;
	size?: number;
	mime?: string;
	/** Activity recorded for the creation; bulk publication of an existing folder uses "import". */
	activity?: "create" | "import";
}

export interface ProjectIndexImpl extends ProjectIndex {
	create(input: CreateInput, by: string): IndexEntry;
	/** `seen` is the fingerprint of the content the deleter saw (stored as `dv` in the tombstone). */
	markDeleted(fileId: string, by: string, seen?: string): void;
	/** Valid entries, live and deleted. Live entries carry their effective (collision-resolved) path. */
	all(): IndexEntry[];
	/** Entries ignored because of invalid data. */
	rejected(): RejectedIndexEntry[];
	/** The path stored in the doc (before collision resolution), or null. */
	storedPath(fileId: string): string | null;
	/** Writes `meta.v` (and `createdAt`) when missing. */
	ensureHeader(name?: string): void;
	/** Bumps on every change of `files`; lets callers cache derived data. */
	readonly version: number;
}

interface Cache {
	live: IndexEntry[];
	dead: IndexEntry[];
	byId: Map<string, IndexEntry>;
	byPath: Map<string, IndexEntry>;
	rejected: RejectedIndexEntry[];
}

interface Parsed {
	entry: IndexEntry;
	created: number;
}

function numberOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function conflictLabel(by: string): string {
	const tail = by.includes(":") ? by.slice(by.indexOf(":") + 1) : by;
	const clean = tail.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12);
	return clean === "" ? "copy" : clean;
}

function compareParsed(a: Parsed, b: Parsed): number {
	if (a.created !== b.created) return a.created - b.created;
	return a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0;
}

function parseEntry(id: string, value: unknown): Parsed | string {
	if (!(value instanceof Y.Map)) return "entry is not a map";
	if (!DOC_ID_RE.test(id) || id === INDEX_DOC_ID) return "invalid file id";
	const path = normalizeProjectPath(value.get("path"));
	if (path === null) return "invalid path";
	const kind = value.get("kind");
	if (typeof kind !== "string" || !KINDS.has(kind)) return "unknown kind";
	if (kindForPath(path) !== kind) return "kind does not match the file extension";
	const entry: IndexEntry = {
		id,
		path,
		kind: kind as FileKind,
		mtime: numberOr(value.get("mtime"), 0),
		by: typeof value.get("by") === "string" ? (value.get("by") as string) : "",
	};
	if (kind === "blob") {
		const hash = value.get("hash");
		if (!isSha256Hex(hash)) return "blob without a valid hash";
		entry.hash = hash;
		const size = value.get("size");
		if (typeof size === "number" && Number.isFinite(size) && size >= 0) entry.size = size;
		const mime = value.get("mime");
		if (typeof mime === "string" && mime.length <= 100) entry.mime = mime;
	}
	const del = value.get("del");
	if (del !== undefined && del !== null && del !== false) {
		entry.del = numberOr(del, 0);
		const dv = value.get("dv");
		if (typeof dv === "string" && dv.length > 0 && dv.length <= 64) entry.dv = dv;
	}
	return { entry, created: numberOr(value.get("ctime"), entry.mtime) };
}

export function createProjectIndex(ydoc: Y.Doc, options: IndexOptions): ProjectIndexImpl {
	const files = ydoc.getMap<Y.Map<unknown>>("files");
	const meta = ydoc.getMap<unknown>("meta");
	const log = ydoc.getArray<ActivityEntry>("log");
	const listeners = new Set<(changed: { ids: string[]; remote: boolean }) => void>();
	let cache: Cache | null = null;
	let version = 0;

	function build(): Cache {
		const parsed: Parsed[] = [];
		const rejected: RejectedIndexEntry[] = [];
		files.forEach((value, id) => {
			const result = parseEntry(id, value);
			if (typeof result === "string") {
				rejected.push({ id, path: value instanceof Y.Map ? value.get("path") : undefined, reason: result });
			} else {
				parsed.push(result);
			}
		});
		const live: IndexEntry[] = [];
		const dead: IndexEntry[] = [];
		const byId = new Map<string, IndexEntry>();
		const byPath = new Map<string, IndexEntry>();
		const taken = new Set<string>();
		for (const item of parsed.filter((p) => p.entry.del === undefined).sort(compareParsed)) {
			const entry = item.entry;
			let path = entry.path;
			if (taken.has(pathCollisionKey(path))) {
				const label = conflictLabel(entry.by);
				let candidate = normalizeProjectPath(withSuffix(entry.path, ` (conflict ${label})`));
				for (let n = 2; candidate !== null && taken.has(pathCollisionKey(candidate)); n++) {
					candidate = normalizeProjectPath(withSuffix(entry.path, ` (conflict ${label} ${n})`));
				}
				if (candidate === null) {
					rejected.push({ id: entry.id, path: entry.path, reason: "path collision and the conflict name is too long" });
					continue;
				}
				path = candidate;
			}
			taken.add(pathCollisionKey(path));
			const resolved = Object.freeze({ ...entry, path }) as IndexEntry;
			live.push(resolved);
			byId.set(resolved.id, resolved);
			byPath.set(resolved.path, resolved);
		}
		for (const item of parsed.filter((p) => p.entry.del !== undefined)) {
			const entry = Object.freeze({ ...item.entry }) as IndexEntry;
			dead.push(entry);
			byId.set(entry.id, entry);
		}
		dead.sort((a, b) => (b.del ?? 0) - (a.del ?? 0) || (a.id < b.id ? -1 : 1));
		return { live, dead, byId, byPath, rejected };
	}

	function cached(): Cache {
		if (cache === null) cache = build();
		return cache;
	}

	function invalidate(): void {
		cache = null;
		version++;
	}

	// Effective paths as of the last notification. A collision is resolved from all entries together, so an entry that arrives or
	// disappears can move another one (its raw entry did not change): those ids are reported as changed too.
	let reportedPaths = new Map<string, string>();

	function movedByCollision(): string[] {
		const moved: string[] = [];
		const next = new Map<string, string>();
		for (const entry of cached().live) {
			next.set(entry.id, entry.path);
			const before = reportedPaths.get(entry.id);
			if (before !== undefined && before !== entry.path) moved.push(entry.id);
		}
		reportedPaths = next;
		return moved;
	}

	files.observeDeep((events, transaction) => {
		invalidate();
		if (listeners.size === 0) return;
		const ids = new Set<string>();
		for (const event of events) {
			if (event.target === files) {
				for (const key of event.keys.keys()) ids.add(key);
			} else {
				const first = event.path[0];
				if (typeof first === "string") ids.add(first);
			}
		}
		if (ids.size === 0) return;
		for (const id of movedByCollision()) ids.add(id);
		// Yjs marks transactions created by applyUpdate (network, store) as non-local whatever origin they carry.
		const change = { ids: [...ids], remote: !transaction.local || transaction.origin === ORIGIN_REMOTE };
		for (const listener of [...listeners]) {
			try {
				listener(change);
			} catch {
				/* a failing listener must not break the others or the transaction */
			}
		}
	});

	function entryMap(fileId: string): Y.Map<unknown> | null {
		const value = files.get(fileId);
		return value instanceof Y.Map ? value : null;
	}

	function recentEdit(user: string, path: string, now: number): boolean {
		for (let i = log.length - 1; i >= 0; i--) {
			const item = log.get(i);
			if (item && item.a === "edit" && item.u === user && item.p === path && now - item.t < EDIT_ACTIVITY_INTERVAL_MS && now >= item.t) return true;
		}
		return false;
	}

	/** Must run inside a transaction. */
	function pushActivity(entry: ActivityEntry): void {
		if (entry.a === "edit" && recentEdit(entry.u, entry.p, entry.t)) return;
		const clean: ActivityEntry = { t: entry.t, u: entry.u, a: entry.a, p: entry.p };
		if (entry.from !== undefined) clean.from = entry.from;
		log.push([clean]);
		if (log.length > ACTIVITY_LIMIT) log.delete(0, log.length - ACTIVITY_LIMIT);
	}

	const index: ProjectIndexImpl = {
		ydoc,
		get version() {
			return version;
		},
		list() {
			return cached().live.slice();
		},
		all() {
			const c = cached();
			return [...c.live, ...c.dead];
		},
		trash() {
			const now = options.now();
			return cached().dead.filter((e) => now - (e.del ?? 0) < options.retentionMs);
		},
		get(fileId) {
			return cached().byId.get(fileId) ?? null;
		},
		findByPath(path) {
			return cached().byPath.get(path) ?? null;
		},
		rejected() {
			return cached().rejected.slice();
		},
		storedPath(fileId) {
			const map = entryMap(fileId);
			if (!map) return null;
			return normalizeProjectPath(map.get("path"));
		},
		create(input, by) {
			const path = normalizeProjectPath(input.path);
			if (path === null) throw new Error(`invalid project path: ${JSON.stringify(input.path)}`);
			if (kindForPath(path) !== input.kind) throw new Error(`kind ${input.kind} does not match the extension of ${path}`);
			if (input.kind === "blob" && !isSha256Hex(input.hash)) throw new Error("a blob entry needs a SHA-256 hash");
			const id = newId("f_");
			const now = options.now();
			ydoc.transact(() => {
				const map = new Y.Map<unknown>();
				map.set("path", path);
				map.set("kind", input.kind);
				if (input.kind === "blob") {
					map.set("hash", input.hash);
					if (input.size !== undefined) map.set("size", input.size);
					if (input.mime !== undefined) map.set("mime", input.mime);
				}
				map.set("mtime", now);
				map.set("ctime", now);
				map.set("by", by);
				files.set(id, map);
				pushActivity({ t: now, u: by, a: input.activity ?? "create", p: path });
			}, ORIGIN_ENGINE);
			invalidate();
			// built directly: rebuilding the cache per call would make bulk publication quadratic
			const entry: IndexEntry = { id, path, kind: input.kind, mtime: now, by };
			if (input.kind === "blob") {
				entry.hash = input.hash;
				if (input.size !== undefined) entry.size = input.size;
				if (input.mime !== undefined) entry.mime = input.mime;
			}
			return entry;
		},
		rename(fileId, newPath, by) {
			const map = entryMap(fileId);
			const path = normalizeProjectPath(newPath);
			if (!map || path === null) return;
			const old = normalizeProjectPath(map.get("path"));
			if (old === path || kindForPath(path) !== map.get("kind")) return;
			const now = options.now();
			ydoc.transact(() => {
				map.set("path", path);
				map.set("mtime", now);
				map.set("by", by);
				pushActivity({ t: now, u: by, a: "rename", p: path, ...(old !== null ? { from: old } : {}) });
			}, ORIGIN_ENGINE);
			invalidate();
		},
		markDeleted(fileId, by, seen) {
			const map = entryMap(fileId);
			if (!map || map.get("del") !== undefined) return;
			const now = options.now();
			const path = normalizeProjectPath(map.get("path")) ?? "";
			ydoc.transact(() => {
				map.set("del", now);
				if (seen !== undefined && seen.length > 0 && seen.length <= 64) map.set("dv", seen);
				map.set("mtime", now);
				map.set("by", by);
				pushActivity({ t: now, u: by, a: "delete", p: path });
			}, ORIGIN_ENGINE);
			invalidate();
		},
		restore(fileId, by) {
			const map = entryMap(fileId);
			if (!map || map.get("del") === undefined) return;
			const now = options.now();
			const path = normalizeProjectPath(map.get("path")) ?? "";
			ydoc.transact(() => {
				map.delete("del");
				map.delete("dv");
				map.set("mtime", now);
				map.set("by", by);
				pushActivity({ t: now, u: by, a: "restore", p: path });
			}, ORIGIN_ENGINE);
			invalidate();
		},
		setBlob(fileId, blob, by) {
			const map = entryMap(fileId);
			if (!map || map.get("kind") !== "blob" || !isSha256Hex(blob.hash)) return;
			const now = options.now();
			const path = normalizeProjectPath(map.get("path")) ?? "";
			ydoc.transact(() => {
				if (map.get("hash") !== blob.hash) map.set("hash", blob.hash);
				if (map.get("size") !== blob.size) map.set("size", blob.size);
				if (map.get("mime") !== blob.mime) map.set("mime", blob.mime);
				map.set("mtime", now);
				map.set("by", by);
				pushActivity({ t: now, u: by, a: "edit", p: path });
			}, ORIGIN_ENGINE);
			invalidate();
		},
		touch(fileId, by) {
			const map = entryMap(fileId);
			if (!map) return;
			const now = options.now();
			const path = normalizeProjectPath(map.get("path")) ?? "";
			const stale = map.get("by") !== by || now - numberOr(map.get("mtime"), 0) >= TOUCH_INTERVAL_MS || now < numberOr(map.get("mtime"), 0);
			const logged = recentEdit(by, path, now);
			if (!stale && logged) return;
			ydoc.transact(() => {
				if (stale) {
					map.set("mtime", now);
					map.set("by", by);
				}
				pushActivity({ t: now, u: by, a: "edit", p: path });
			}, ORIGIN_ENGINE);
			if (stale) invalidate();
		},
		activity() {
			const out: ActivityEntry[] = [];
			for (const item of log.toArray()) {
				if (typeof item !== "object" || item === null) continue;
				if (typeof item.t !== "number" || typeof item.u !== "string" || typeof item.p !== "string") continue;
				if (typeof item.a !== "string" || !ACTIONS.has(item.a)) continue;
				const entry: ActivityEntry = { t: item.t, u: item.u, a: item.a as ActivityAction, p: item.p };
				if (typeof item.from === "string") entry.from = item.from;
				out.push(entry);
			}
			return out;
		},
		appendActivity(entry) {
			ydoc.transact(() => pushActivity(entry), ORIGIN_ENGINE);
		},
		onChange(callback): Unsub {
			if (listeners.size === 0) reportedPaths = new Map(cached().live.map((entry) => [entry.id, entry.path]));
			listeners.add(callback);
			return () => {
				listeners.delete(callback);
			};
		},
		ensureHeader(name) {
			if (meta.get("v") === 1) return;
			ydoc.transact(() => {
				meta.set("v", 1);
				if (meta.get("createdAt") === undefined) meta.set("createdAt", options.now());
				if (name !== undefined && meta.get("name") === undefined) meta.set("name", name);
			}, ORIGIN_ENGINE);
		},
	};
	return index;
}
