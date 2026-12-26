// ProjectSync: keeps a vault folder and a shared project (index doc + content docs + blobs) equal.
// Structural work (vault events, index changes, scans) runs one step at a time in a single queue; content work runs in the
// per-file queues of the markdown/canvas objects; blobs have their own transfer queues. See docs/ARCHITECTURE.md.
import type {
	ActivityEntry,
	BlobProgress,
	CanvasDocSync,
	FileStatus,
	FileSyncState,
	IndexEntry,
	MarkdownDocSync,
	ProjectSync,
	ProjectSyncOptions,
	SyncIssue,
	SyncState,
	Unsub,
	VaultChange,
} from "../types.ts";
import type { FileKind } from "../../../../shared/files.ts";
import { kindForPath, normalizeProjectPath, normalizeRootFolder, pathCollisionKey, toProjectPath, toVaultPath, withSuffix } from "../../../../shared/files.ts";
import { INDEX_DOC_ID, canWrite as roleCanWrite, isRole } from "../../../../shared/protocol.ts";
import type { Role } from "../../../../shared/protocol.ts";
import { normalizeNoteText } from "../../../../shared/text-diff.ts";
import { areCanvasDataEqual, canvasToShared, parseCanvasJson } from "../../../../shared/canvas-data.ts";
import { ORIGIN_ENGINE } from "../types.ts";
import type { Baseline, FileEnv } from "./env.ts";
import { createBlobSync } from "./blob-sync.ts";
import type { BlobSync } from "./blob-sync.ts";
import { createCanvasSync } from "./canvas-sync.ts";
import type { CanvasController } from "./canvas-sync.ts";
import { SERVER_SYNC_WAIT_MS } from "./file-core.ts";
import { createMarkdownSync } from "./markdown-sync.ts";
import type { MdController } from "./markdown-sync.ts";
import { createProjectIndex } from "./project-index.ts";
import type { ProjectIndexImpl } from "./project-index.ts";
import { BACKUP_DIR, guardHost } from "./safe-host.ts";
import { createDebouncer, createPool, createSerialQueue, errorMessage, stampForFileName } from "./util.ts";

export const RESCAN_INTERVAL_MS = 60 * 1000;
export const INDEX_SYNC_WAIT_MS = 5000;
export const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const BASELINE_FLUSH_MS = 250;
const MAX_ISSUES = 200;
const MASS_DELETE_MIN = 10;

export interface ProjectSyncEngine extends ProjectSync {
	/** Resolves when all queued and running work has finished. Timers (debounce, retry) are not waited for. */
	settle(): Promise<void>;
	/** True while any work is queued, running or waiting on a debounce/retry timer. */
	busy(): boolean;
	/** A debounce, retry or baseline-flush timer is pending: the (manual) clock has to advance for it to fire. */
	hasPendingTimers(): boolean;
	/** The project index with its extra accessors. */
	readonly projectIndex: ProjectIndexImpl;
	/** Snapshot for assertions in tests. */
	debug(): { files: Array<{ id: string; path: string; kind: FileKind }>; baselines: number; role: Role | null; canWrite: boolean };
}

interface FileRec {
	id: string;
	kind: FileKind;
	/** Project-relative path the file has on disk. */
	path: string;
	ctl: MdController | CanvasController | null;
	/** Creation order; a scan ignores records born after its file listing was taken. */
	seq: number;
}

type ScanContext = { local: Map<string, string> } | null;

export function createProjectSync(options: ProjectSyncOptions): ProjectSyncEngine {
	const { projectId, conn, store, storeKey, api, user, clock, log } = options;
	const checkedRoot = normalizeRootFolder(options.rootPath);
	if (checkedRoot === null) throw new Error(`invalid project root folder: ${JSON.stringify(options.rootPath)}`);
	const root: string = checkedRoot;
	const host = guardHost(options.host, root);
	const indexHandle = conn.openDoc(INDEX_DOC_ID);
	const index = createProjectIndex(indexHandle.ydoc, { now: () => clock.now(), retentionMs: TOMBSTONE_RETENTION_MS });

	let state: SyncState = "starting";
	let started = false;
	let initialDone = false;
	let stopped = false;
	let lastRole: Role | null = null;
	let indexSyncedBefore = false;
	let lastWriteAccess = true;
	let rescanTimer: unknown = null;
	let applyQueued = false;
	const pendingIds = new Set<string>();
	const recs = new Map<string, FileRec>();
	const byPath = new Map<string, FileRec>();
	const baselines = new Map<string, Baseline>();
	const dirtyBaselines = new Set<string>();
	const removedBaselines = new Set<string>();
	const statuses = new Map<string, FileStatus>();
	const issues: SyncIssue[] = [];
	const issueKeys = new Set<string>();
	const reportedRejects = new Set<string>();
	const stateListeners = new Set<(state: SyncState) => void>();
	const issueListeners = new Set<(issue: SyncIssue) => void>();
	const statusListeners = new Set<(status: FileStatus) => void>();
	const activityListeners = new Set<(entry: ActivityEntry) => void>();
	const writeAccessListeners = new Set<(canWrite: boolean) => void>();
	const cleanups: Unsub[] = [];
	const background = new Set<Promise<unknown>>();
	const serial = createSerialQueue();
	const pool = createPool(8);
	let issueCounter = 0;
	let recSeq = 0;

	// ---- small helpers -----------------------------------------------------------------------------

	const vp = (projectPath: string) => toVaultPath(root, projectPath);

	/** Validated project path of a vault path, or null when it is outside the root or not a synchronised path. */
	function projectPathOf(vaultPath: string): string | null {
		const rel = toProjectPath(root, vaultPath);
		return rel === null ? null : normalizeProjectPath(rel);
	}

	function role(): Role | null {
		return conn.role ?? lastRole;
	}

	function canWriteNow(): boolean {
		const status = conn.status;
		if (status === "unauthorized" || status === "kicked" || status === "deleted") return false;
		// without a known role nothing may be published: the server would drop it and the local doc would keep unshared changes
		const current = role();
		return current !== null && roleCanWrite(current);
	}

	function runBackground(task: () => Promise<unknown>): void {
		const promise = pool.run(task).catch((error) => {
			if (!stopped) log.warn(`background task failed: ${errorMessage(error)}`);
		});
		background.add(promise);
		void promise.finally(() => {
			background.delete(promise);
			refreshState();
		});
	}

	function isBusy(): boolean {
		if (serial.size > 0 || background.size > 0 || blobs.busy()) return true;
		for (const rec of recs.values()) if (rec.ctl?.core.busy()) return true;
		return baselineFlush.pending;
	}

	function computeState(): SyncState {
		if (stopped) return "stopped";
		if (!started || !initialDone) return "starting";
		const status = conn.status;
		if (status === "unauthorized" || status === "kicked" || status === "deleted") return "error";
		if (status !== "online") return "offline";
		if (!canWriteNow()) return "readonly";
		return isBusy() ? "syncing" : "idle";
	}

	function refreshState(): void {
		const next = computeState();
		if (next === state) return;
		state = next;
		for (const listener of [...stateListeners]) {
			try {
				listener(next);
			} catch (error) {
				log.warn(`state listener failed: ${errorMessage(error)}`);
			}
		}
	}

	function addIssue(level: SyncIssue["level"], path: string | undefined, message: string): void {
		const key = `${level}|${path ?? ""}|${message}`;
		if (issueKeys.has(key)) return;
		issueKeys.add(key);
		const issue: SyncIssue = { id: `i${++issueCounter}`, level, message, time: clock.now(), ...(path !== undefined ? { path } : {}) };
		issues.push(issue);
		if (issues.length > MAX_ISSUES) {
			const old = issues.shift();
			if (old) issueKeys.delete(`${old.level}|${old.path ?? ""}|${old.message}`);
		}
		log[level === "error" ? "error" : level === "warning" ? "warn" : "info"](message);
		for (const listener of [...issueListeners]) {
			try {
				listener(issue);
			} catch (error) {
				log.warn(`issue listener failed: ${errorMessage(error)}`);
			}
		}
	}

	function setStatus(vaultPath: string, kind: FileKind, next: FileSyncState, detail?: string): void {
		const old = statuses.get(vaultPath);
		if (old && old.state === next && old.detail === detail && old.kind === kind) return;
		const status: FileStatus = { path: vaultPath, kind, state: next, ...(detail !== undefined ? { detail } : {}) };
		statuses.set(vaultPath, status);
		queueMicrotask(refreshState);
		for (const listener of [...statusListeners]) {
			try {
				listener(status);
			} catch (error) {
				log.warn(`status listener failed: ${errorMessage(error)}`);
			}
		}
	}

	// ---- baselines (persisted in the DocStore) -------------------------------------------------------

	const baselineKey = (id: string) => `${storeKey}/base/${id}`;

	async function flushBaselines(): Promise<void> {
		const ids = [...dirtyBaselines];
		const gone = [...removedBaselines];
		dirtyBaselines.clear();
		removedBaselines.clear();
		for (const id of ids) {
			const baseline = baselines.get(id);
			if (baseline) await store.setMeta(baselineKey(id), baseline).catch((error) => log.warn(`could not save baseline: ${errorMessage(error)}`));
		}
		for (const id of gone) await store.deleteMeta(baselineKey(id)).catch(() => undefined);
	}

	const baselineFlush = createDebouncer(
		clock,
		() => {
			void flushBaselines();
		},
		BASELINE_FLUSH_MS,
		1000,
	);

	function setBaseline(id: string, baseline: Baseline): void {
		baselines.set(id, baseline);
		dirtyBaselines.add(id);
		removedBaselines.delete(id);
		baselineFlush.trigger();
	}

	function dropBaseline(id: string): void {
		if (!baselines.delete(id) && !dirtyBaselines.has(id)) return;
		dirtyBaselines.delete(id);
		removedBaselines.add(id);
		baselineFlush.trigger();
	}

	// ---- backups -----------------------------------------------------------------------------------

	async function backup(vaultPath: string, content: string | Uint8Array, why: string): Promise<string | null> {
		const rel = toProjectPath(root, vaultPath) ?? "file";
		const stamp = stampForFileName(clock.now());
		const base = `${BACKUP_DIR}/${stamp}/${rel}`;
		try {
			let target = vp(base);
			for (let n = 2; await host.exists(target); n++) target = vp(withSuffix(base, ` (${n})`));
			if (typeof content === "string") await host.writeText(target, content);
			else await host.writeBinary(target, content);
			log.info(`backup of ${vaultPath} (${why}) saved to ${target}`);
			return target;
		} catch (error) {
			addIssue("error", vaultPath, `Could not save a backup copy of ${vaultPath}: ${errorMessage(error)}`);
			return null;
		}
	}

	// ---- environment handed to the per-file objects ---------------------------------------------------

	const env: FileEnv = {
		host,
		clock,
		log,
		user,
		rootPath: root,
		openDoc: (docId) => conn.openDoc(docId),
		closeDoc: (docId) => conn.closeDoc(docId),
		canWrite: canWriteNow,
		onWriteAccess(callback) {
			writeAccessListeners.add(callback);
			return () => {
				writeAccessListeners.delete(callback);
			};
		},
		getBaseline: (id) => baselines.get(id),
		setBaseline,
		dropBaseline,
		backup,
		issue: addIssue,
		status: setStatus,
		touched(fileId) {
			if (!canWriteNow()) return;
			const entry = index.get(fileId);
			if (entry && entry.del === undefined) index.touch(fileId, user.id);
		},
		toProjectPath: (vaultPath) => toProjectPath(root, vaultPath),
	};

	const blobs: BlobSync = createBlobSync({
		env,
		projectId,
		api,
		index,
		limits: () => conn.limits ?? options.limits ?? null,
		toVaultPath: vp,
	});

	// ---- file records ---------------------------------------------------------------------------------

	function createRec(entry: IndexEntry, atPath: string = entry.path): FileRec {
		const rec: FileRec = { id: entry.id, kind: entry.kind, path: atPath, ctl: null, seq: ++recSeq };
		if (entry.kind === "md") rec.ctl = createMarkdownSync(env, entry.id, vp(atPath));
		else if (entry.kind === "canvas") rec.ctl = createCanvasSync(env, entry.id, vp(atPath));
		recs.set(rec.id, rec);
		byPath.set(rec.path, rec);
		return rec;
	}

	/** Stop the file's own sync: what it is in the middle of finishes, nothing new starts. The baseline stays. */
	async function stopRec(rec: FileRec, flush = false): Promise<void> {
		recs.delete(rec.id);
		if (byPath.get(rec.path) === rec) byPath.delete(rec.path);
		statuses.delete(vp(rec.path));
		blobs.forget(rec.id);
		if (rec.ctl) {
			rec.ctl.core.cancelWaits();
			await rec.ctl.core.dispose(flush);
		}
		statuses.delete(vp(rec.path));
	}

	/** Stop syncing a file. The file on disk is not touched. */
	async function dropRec(rec: FileRec, flush = false): Promise<void> {
		// the baseline goes last: a reconcile that still runs without it would write the file back
		await stopRec(rec, flush);
		dropBaseline(rec.id);
	}

	function startContent(rec: FileRec): void {
		const ctl = rec.ctl;
		if (ctl) runBackground(() => ctl.materialise());
		else blobs.pokeEntry(rec.id);
	}

	function pokeFile(rec: FileRec): void {
		if (rec.ctl) rec.ctl.core.diskChanged();
		else blobs.pokeEntry(rec.id);
	}

	function indexReady(): boolean {
		return indexSyncedBefore || indexHandle.serverSynced || index.all().length > 0;
	}

	function moveBookkeeping(rec: FileRec, to: string): void {
		const from = rec.path;
		if (byPath.get(from) === rec) byPath.delete(from);
		rec.path = to;
		byPath.set(to, rec);
		if (rec.ctl) rec.ctl.core.vaultPath = vp(to);
		const baseline = baselines.get(rec.id);
		if (baseline) setBaseline(rec.id, { ...baseline, path: to });
		const status = statuses.get(vp(from));
		statuses.delete(vp(from));
		if (status) setStatus(vp(to), rec.kind, status.state, status.detail);
	}

	async function uniqueConflictPath(target: string): Promise<string> {
		for (let n = 1; ; n++) {
			const candidate = normalizeProjectPath(withSuffix(target, n === 1 ? " (conflict)" : ` (conflict ${n})`));
			if (candidate === null) throw new Error(`no free conflict name for ${target}`);
			const key = pathCollisionKey(candidate);
			const taken = [...byPath.keys()].some((p) => pathCollisionKey(p) === key) || index.list().some((e) => pathCollisionKey(e.path) === key);
			if (!taken && !(await host.exists(vp(candidate)))) return candidate;
		}
	}

	// ---- index -> vault ----------------------------------------------------------------------------

	async function diskUnmodified(rec: FileRec | null, kind: FileKind, vaultPath: string, base: Baseline | undefined): Promise<boolean> {
		if (rec?.ctl) return rec.ctl.unmodifiedOnDisk();
		if (base === undefined) return false;
		if (kind === "blob") {
			const stat = await host.stat(vaultPath);
			if (stat === null) return true;
			return base.hash !== undefined && (await blobs.localHash(vaultPath, stat, base)) === base.hash;
		}
		if (kind === "md") return base.text !== undefined && normalizeNoteText(await host.readText(vaultPath)) === base.text;
		const saved = base.text === undefined ? null : parseCanvasJson(base.text);
		const parsed = parseCanvasJson(await host.readText(vaultPath));
		return saved !== null && parsed !== null && areCanvasDataEqual(canvasToShared(parsed, root), saved);
	}

	/** The tombstone's fingerprint names the content its author saw; a different current content means somebody edited after that. */
	async function editedAfterDeletion(rec: FileRec | null, entry: IndexEntry, waitForServer: boolean): Promise<boolean> {
		if (entry.kind === "blob") return entry.hash !== undefined && entry.dv !== undefined && entry.hash !== entry.dv;
		if (!rec?.ctl) return false;
		// after a reconnect the doc may still lack what the deleter saw: compare only once it is in sync with the server
		if (waitForServer && !(await rec.ctl.core.waitSynced(SERVER_SYNC_WAIT_MS, true))) return false;
		return rec.ctl.fingerprint() !== entry.dv;
	}

	/** Somebody deleted the file. An unmodified local copy goes to the trash; a modified one is kept and the entry restored. */
	async function applyRemoteDelete(entry: IndexEntry): Promise<void> {
		let rec = recs.get(entry.id) ?? null;
		const first = baselines.get(entry.id);
		if (!rec && !first) return;
		const projectPath = rec?.path ?? first?.path ?? entry.path;
		const kind = rec?.kind ?? first?.kind ?? entry.kind;
		const vaultPath = vp(projectPath);
		if (!(await host.exists(vaultPath))) {
			if (rec) await dropRec(rec);
			else dropBaseline(entry.id);
			return;
		}
		const keepEdited = async () => {
			if (canWriteNow()) {
				// edit wins over delete: bring the entry back and keep syncing the file
				index.restore(entry.id, user.id);
				addIssue("info", vaultPath, `${vaultPath} was deleted by someone else, but you had changes to it, so it was restored.`);
				if (rec) pokeFile(rec);
				else {
					const restored = index.get(entry.id);
					if (restored) startContent(createRec(restored, projectPath));
				}
			} else {
				if (rec) await dropRec(rec);
				else dropBaseline(entry.id);
				setStatus(vaultPath, kind, "local-only", "deleted in the project; you have view-only access");
			}
		};
		const restoreNewer = () => {
			index.restore(entry.id, user.id);
			addIssue("info", vaultPath, `${vaultPath} was deleted by someone who had not seen the latest changes, so it was restored.`);
			if (rec) {
				pokeFile(rec);
				if (kind !== "blob") startContent(rec);
			} else {
				const restored = index.get(entry.id);
				if (restored) startContent(createRec(restored, projectPath));
			}
		};
		if (!(await diskUnmodified(rec, kind, vaultPath, first))) {
			await keepEdited();
			return;
		}
		// The disk holds nothing new. The deleter may still not have seen the newest shared content (somebody edited
		// concurrently, possibly this very user before a restart): compare versions before throwing anything away.
		const compareVersions = entry.dv !== undefined && canWriteNow();
		if (compareVersions) {
			if (!rec && kind !== "blob") rec = createRec(entry, projectPath); // opening the doc is the only way to see its content
			if (await editedAfterDeletion(rec, entry, true)) {
				restoreNewer();
				return;
			}
		}
		// The waiting above gave the user time to edit the file: look at the latest state once more before anything is thrown away.
		if (!(await host.exists(vaultPath))) {
			if (rec) await dropRec(rec);
			else dropBaseline(entry.id);
			return;
		}
		if (!(await diskUnmodified(rec, kind, vaultPath, baselines.get(entry.id)))) {
			await keepEdited();
			return;
		}
		if (compareVersions && (await editedAfterDeletion(rec, entry, false))) {
			restoreNewer();
			return;
		}
		// Stop the file's own sync (what it is in the middle of finishes first) and look one last time at what it left behind.
		const stopped = rec;
		if (stopped) await stopRec(stopped);
		rec = null;
		const last = baselines.get(entry.id);
		if (!(await host.exists(vaultPath))) {
			dropBaseline(entry.id);
			return;
		}
		const newer = compareVersions && stopped !== null && (await editedAfterDeletion(stopped, entry, false));
		if (!newer && (await diskUnmodified(null, kind, vaultPath, last))) {
			dropBaseline(entry.id);
			await host.remove(vaultPath);
			return;
		}
		if (newer) restoreNewer();
		else await keepEdited();
	}

	/** A remote (or collision-resolution) rename: move the local file. */
	async function applyRename(rec: FileRec, entry: IndexEntry): Promise<void> {
		const from = rec.path;
		const to = entry.path;
		if (from === to) return;
		const run = async () => {
			if (rec.path !== from) return;
			if (!(await host.exists(vp(from)))) {
				moveBookkeeping(rec, to); // the local file is gone or moved; the scan decides what that means
				return;
			}
			let target = to;
			if (pathCollisionKey(from) !== pathCollisionKey(to) && (await host.exists(vp(to)))) {
				target = await uniqueConflictPath(to);
				addIssue("warning", vp(target), `${vp(to)} already exists locally, so the file moved there from ${vp(from)} was kept as ${vp(target)}.`);
			}
			await host.rename(vp(from), vp(target));
			moveBookkeeping(rec, target);
			if (target !== to && canWriteNow()) index.rename(rec.id, target, user.id);
		};
		if (rec.ctl) await rec.ctl.core.run(run);
		else await run();
		pokeFile(rec);
	}

	interface Vanished {
		id: string;
		kind: FileKind;
		path: string;
	}

	async function applyLiveEntry(entry: IndexEntry, scan: ScanContext, vanished: Vanished[] | null): Promise<void> {
		const rec = recs.get(entry.id);
		if (rec) {
			if (rec.kind === "blob") blobs.pokeEntry(rec.id);
			return;
		}
		const base = baselines.get(entry.id);
		const exists = scan ? scan.local.has(entry.path) : await host.exists(vp(entry.path));
		if (base && !exists) {
			if (base.path !== entry.path && (scan ? scan.local.has(base.path) : await host.exists(vp(base.path)))) {
				// renamed by someone while this client was not running: follow it
				const old = createRec(entry, base.path);
				await applyRename(old, entry);
				startContent(old);
				return;
			}
			if (vanished) {
				vanished.push({ id: entry.id, kind: entry.kind, path: entry.path });
				return;
			}
		}
		startContent(createRec(entry));
	}

	async function applyEntries(ids: Iterable<string>, scan: ScanContext, vanished: Vanished[] | null): Promise<void> {
		const dead: IndexEntry[] = [];
		const live: IndexEntry[] = [];
		for (const id of ids) {
			const entry = index.get(id);
			if (!entry) {
				const rec = recs.get(id);
				if (rec) await dropRec(rec); // the entry became invalid or vanished: stop syncing, keep the file
				continue;
			}
			(entry.del !== undefined ? dead : live).push(entry);
		}
		for (const entry of dead) await applyRemoteDelete(entry);
		live.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		let renames = live.filter((e) => {
			const rec = recs.get(e.id);
			return rec !== undefined && rec.path !== e.path;
		});
		while (renames.length > 0) {
			const waiting = new Set(renames.map((e) => e.id));
			const ready = renames.filter((e) => {
				const occupant = byPath.get(e.path);
				return !occupant || occupant.id === e.id || !waiting.has(occupant.id);
			});
			const batch = ready.length > 0 ? ready : [renames[0]];
			for (const entry of batch) {
				const rec = recs.get(entry.id);
				if (rec) await applyRename(rec, entry);
			}
			const done = new Set(batch.map((e) => e.id));
			renames = renames.filter((e) => !done.has(e.id));
		}
		for (const entry of live) await applyLiveEntry(entry, scan, vanished);
	}

	// ---- vault -> index ----------------------------------------------------------------------------

	const DELETE_GRACE_MS = 250;
	const pendingDeletes = new Map<string, unknown>();

	function cancelPendingDelete(vaultPath: string): void {
		const timer = pendingDeletes.get(vaultPath);
		if (timer === undefined) return;
		clock.clearTimeout(timer);
		pendingDeletes.delete(vaultPath);
	}

	interface LocalFile {
		vaultPath: string;
		projectPath: string;
		kind: FileKind;
	}

	/** Publish local files that no index entry covers: one entry each (one transaction for the whole batch); content is seeded in the background. */
	async function publishLocalFiles(items: LocalFile[], activity: "create" | "import"): Promise<void> {
		const accepted: LocalFile[] = [];
		for (const item of items) {
			if (byPath.has(item.projectPath)) continue;
			if (!canWriteNow()) {
				setStatus(item.vaultPath, item.kind, "local-only", "view-only access");
				continue;
			}
			if (!indexReady()) {
				setStatus(item.vaultPath, item.kind, "local-only", "waiting for the first sync with the server");
				continue;
			}
			if (item.kind === "blob") {
				blobs.pokePath(item.vaultPath);
				continue;
			}
			if ((await host.stat(item.vaultPath)) === null) continue;
			accepted.push(item);
		}
		if (accepted.length === 0) return;
		const created: Array<{ rec: FileRec; item: LocalFile }> = [];
		index.ydoc.transact(() => {
			for (const item of accepted) {
				const entry = index.create({ kind: item.kind, path: item.projectPath, activity }, user.id);
				created.push({ rec: createRec(entry), item });
			}
		}, ORIGIN_ENGINE);
		for (const { rec, item } of created) {
			setStatus(item.vaultPath, item.kind, "pending");
			const ctl = rec.ctl;
			if (ctl) runBackground(() => ctl.seedFromDisk());
		}
	}

	async function onLocalWrite(vaultPath: string): Promise<void> {
		cancelPendingDelete(vaultPath);
		const projectPath = projectPathOf(vaultPath);
		if (projectPath === null) return;
		const kind = kindForPath(projectPath);
		if (kind === null) return;
		const rec = byPath.get(projectPath);
		if (rec) {
			pokeFile(rec);
			return;
		}
		const entry = index.findByPath(projectPath);
		if (entry && entry.kind === kind) {
			await applyLiveEntry(entry, null, null);
			return;
		}
		await publishLocalFiles([{ vaultPath, projectPath, kind }], "create");
	}

	/** A viewer cannot delete or rename: put the shared state back. */
	async function restoreFile(rec: FileRec): Promise<void> {
		if (rec.ctl) {
			const ctl = rec.ctl;
			runBackground(() => ctl.materialise());
		} else {
			dropBaseline(rec.id);
			blobs.pokeEntry(rec.id);
		}
	}

	/**
	 * Delete vs edit: somebody else's edit wins. "delete" when the local delete may be published, "restore" when the shared
	 * file changed since this client last saw it, "defer" when that cannot be checked yet (not synced with the server).
	 */
	interface Verdict {
		verdict: "delete" | "restore" | "defer";
		/** Fingerprint of the version this client had seen; stored in the tombstone. */
		seen?: string;
	}

	async function deletionVerdict(rec: FileRec | null, entry: IndexEntry): Promise<Verdict> {
		const ctl = rec?.ctl;
		if (ctl) {
			if (ctl.core.viewOwned) return { verdict: "delete", seen: ctl.fingerprint() }; // an open editor shows the doc
			const seen = ctl.baselineFingerprint() ?? undefined;
			if (!(await ctl.core.waitSynced(SERVER_SYNC_WAIT_MS))) return { verdict: "defer" };
			return { verdict: ctl.docChangedSinceBaseline() ? "restore" : "delete", ...(seen !== undefined ? { seen } : {}) };
		}
		const base = baselines.get(entry.id);
		const seen = base?.hash;
		return { verdict: seen !== undefined && seen !== entry.hash ? "restore" : "delete", ...(seen !== undefined ? { seen } : {}) };
	}

	async function deleteLocal(rec: FileRec): Promise<void> {
		if (!canWriteNow()) {
			await restoreFile(rec);
			return;
		}
		const entry = index.get(rec.id);
		const { verdict, seen } = entry && entry.del === undefined ? await deletionVerdict(rec, entry) : ({ verdict: "delete" } as Verdict);
		if (verdict === "defer") return; // cannot tell yet whether somebody edited it: the next scan after a sync decides
		if (verdict === "restore") {
			addIssue("info", vp(rec.path), `${vp(rec.path)} was changed by someone else, so deleting it was cancelled and the file restored.`);
			await restoreFile(rec);
			return;
		}
		index.markDeleted(rec.id, user.id, seen);
		await dropRec(rec);
	}

	function onLocalDelete(vaultPath: string): void {
		const projectPath = projectPathOf(vaultPath);
		if (projectPath === null || !byPath.has(projectPath) || pendingDeletes.has(vaultPath)) return;
		// editors that save by delete + rename must not look like a deletion: wait a moment and look again
		pendingDeletes.set(
			vaultPath,
			clock.setTimeout(() => {
				pendingDeletes.delete(vaultPath);
				void guarded(async () => {
					const rec = byPath.get(projectPath);
					if (!rec) return;
					if (await host.exists(vaultPath)) {
						pokeFile(rec);
						return;
					}
					await deleteLocal(rec);
				});
			}, DELETE_GRACE_MS),
		);
	}

	async function localRename(rec: FileRec, newProjectPath: string): Promise<void> {
		const move = async () => moveBookkeeping(rec, newProjectPath);
		if (rec.ctl) await rec.ctl.core.run(move);
		else await move();
		index.rename(rec.id, newProjectPath, user.id);
		pokeFile(rec);
	}

	async function onLocalRename(newVault: string, oldVault: string): Promise<void> {
		cancelPendingDelete(newVault);
		const oldPath = projectPathOf(oldVault);
		const newPath = projectPathOf(newVault);
		const rec = oldPath === null ? undefined : byPath.get(oldPath);
		const occupant = newPath === null ? undefined : byPath.get(newPath);
		if (!rec) {
			if (occupant) pokeFile(occupant); // the engine's own move, already applied
			else if (newPath !== null) await onLocalWrite(newVault); // moved in from outside the project
			return;
		}
		if (newPath === null || kindForPath(newPath) !== rec.kind) {
			await deleteLocal(rec); // moved out of the project or to a name that is not synchronised
			return;
		}
		if (occupant && occupant !== rec) return;
		if (!canWriteNow()) {
			await host.rename(newVault, oldVault).catch((error) => addIssue("warning", newVault, `Could not undo the rename of ${oldVault}: ${errorMessage(error)}`));
			addIssue("info", oldVault, `You have view-only access, so renaming ${oldVault} was undone.`);
			return;
		}
		await localRename(rec, newPath);
	}

	/** Run a structural step, logging instead of throwing (the queue must keep going). */
	function guarded(task: () => Promise<void>): Promise<void> {
		return serial
			.run(async () => {
				if (stopped) return;
				try {
					await task();
				} catch (error) {
					log.warn(`sync step failed: ${errorMessage(error)}`);
					addIssue("warning", undefined, `A sync step failed: ${errorMessage(error)}`);
				}
			})
			.finally(refreshState);
	}

	function onVaultChange(change: VaultChange): void {
		if (stopped) return;
		void guarded(async () => {
			if (change.type === "create" || change.type === "modify") await onLocalWrite(change.path);
			else if (change.type === "delete") onLocalDelete(change.path);
			else await onLocalRename(change.path, change.oldPath);
		});
	}

	// ---- scan: the safety net for everything the events missed -------------------------------------

	/** Does the local file hold exactly the content the baseline describes? Used to recognise renames done while closed. */
	async function contentMatches(kind: FileKind, vaultPath: string, base: Baseline): Promise<boolean> {
		try {
			if (kind === "blob") {
				const stat = await host.stat(vaultPath);
				return stat !== null && base.hash !== undefined && (await blobs.localHash(vaultPath, stat, undefined)) === base.hash;
			}
			if (base.text === undefined) return false;
			const text = await host.readText(vaultPath);
			if (kind === "md") return normalizeNoteText(text) === base.text;
			const parsed = parseCanvasJson(text);
			const saved = parseCanvasJson(base.text);
			return parsed !== null && saved !== null && areCanvasDataEqual(canvasToShared(parsed, root), saved);
		} catch {
			return false;
		}
	}

	async function detectRenames(list: Vanished[], local: Map<string, string>): Promise<Set<string>> {
		const handled = new Set<string>();
		const unclaimed = [...local.keys()].filter((p) => !byPath.has(p));
		if (unclaimed.length === 0 || list.length * unclaimed.length > 4000) return handled;
		const taken = new Set<string>();
		for (const item of list) {
			const base = baselines.get(item.id);
			if (!base) continue;
			const matches: string[] = [];
			for (const candidate of unclaimed) {
				if (taken.has(candidate) || kindForPath(candidate) !== item.kind) continue;
				const vaultPath = local.get(candidate) as string;
				if (await contentMatches(item.kind, vaultPath, base)) matches.push(candidate);
			}
			if (matches.length !== 1) continue;
			const entry = index.get(item.id);
			if (!entry || entry.del !== undefined) continue;
			const rec = recs.get(item.id) ?? createRec(entry, item.path);
			if (canWriteNow()) await localRename(rec, matches[0]);
			else moveBookkeeping(rec, matches[0]);
			taken.add(matches[0]);
			handled.add(item.id);
		}
		return handled;
	}

	/** Files the index and this client's baselines say exist, but the folder lacks: deleted offline (publish it) or lost (restore it). */
	async function resolveVanished(list: Vanished[], local: Map<string, string>, ready: boolean): Promise<void> {
		if (list.length === 0) return;
		const renamed = await detectRenames(list, local);
		const remaining = list.filter((v) => !renamed.has(v.id));
		if (remaining.length === 0) return;
		let known = 0;
		for (const rec of recs.values()) if (baselines.has(rec.id)) known++;
		const massive = remaining.length >= MASS_DELETE_MIN && remaining.length > known / 2;
		if (massive) {
			addIssue(
				"warning",
				undefined,
				`${remaining.length} files are missing from the project folder. They were restored from the shared project instead of being deleted for everyone; delete them again if that was intended.`,
			);
		}
		for (const item of remaining) {
			const entry = index.get(item.id);
			if (!entry || entry.del !== undefined) continue;
			if (await host.exists(vp(item.path))) continue; // written after the listing was taken
			let rec = recs.get(item.id) ?? null;
			let outcome: Verdict = { verdict: "restore" };
			if (canWriteNow() && ready && !massive) {
				if (!rec && item.kind !== "blob") rec = createRec(entry, item.path);
				outcome = await deletionVerdict(rec, entry);
				if (outcome.verdict === "restore") addIssue("info", vp(item.path), `${vp(item.path)} was deleted here but changed by someone else, so it was restored.`);
			}
			if (outcome.verdict === "defer") continue;
			if (outcome.verdict === "delete") {
				index.markDeleted(item.id, user.id, outcome.seen);
				if (rec) await dropRec(rec);
				else dropBaseline(item.id);
				continue;
			}
			const target = rec ?? createRec(entry);
			if (target.kind === "blob") {
				dropBaseline(target.id);
				blobs.pokeEntry(target.id);
			} else {
				const ctl = target.ctl;
				if (ctl) runBackground(() => ctl.materialise());
			}
		}
	}

	let queuedScan: Promise<void> | null = null;

	/** Project path -> vault path of every synchronisable file in the folder right now, or null when the folder cannot be read. */
	async function listLocal(): Promise<Map<string, string> | null> {
		let listing: string[];
		try {
			listing = await host.listFiles(root);
		} catch (error) {
			addIssue("error", undefined, `The project folder could not be read: ${errorMessage(error)}`);
			return null;
		}
		const local = new Map<string, string>();
		for (const vaultPath of listing) {
			const projectPath = projectPathOf(vaultPath);
			if (projectPath === null || kindForPath(projectPath) === null) continue;
			local.set(projectPath, vaultPath);
		}
		return local;
	}

	async function scanAll(): Promise<void> {
		if (stopped) return;
		const local = await listLocal();
		if (local === null) return;
		for (const item of index.rejected()) {
			const key = `${item.id}|${item.reason}`;
			if (reportedRejects.has(key)) continue;
			reportedRejects.add(key);
			const shown = typeof item.path === "string" ? item.path.slice(0, 60) : "?";
			addIssue("warning", undefined, `A shared file was ignored (${item.reason}): ${JSON.stringify(shown)}`);
		}
		const ready = indexReady();
		const entries = index.all();
		const vanished: Vanished[] = [];
		const listedAt = recSeq;
		await applyEntries(
			entries.map((e) => e.id),
			{ local },
			vanished,
		);
		for (const rec of recs.values()) {
			// records born during this scan may already have written their file: the listing is older than that
			if (rec.seq > listedAt || local.has(rec.path) || !baselines.has(rec.id) || pendingDeletes.has(vp(rec.path))) continue;
			if (!vanished.some((v) => v.id === rec.id)) vanished.push({ id: rec.id, kind: rec.kind, path: rec.path });
		}
		await resolveVanished(vanished, local, ready);
		// list again: the first listing predates the renames and writes above (and on a case-insensitive disk a stale name can alias another file)
		const current = (await listLocal()) ?? local;
		const fresh: LocalFile[] = [];
		for (const [projectPath, vaultPath] of current) {
			const kind = kindForPath(projectPath);
			if (kind === null || byPath.has(projectPath) || pendingDeletes.has(vaultPath)) continue;
			fresh.push({ vaultPath, projectPath, kind });
		}
		await publishLocalFiles(fresh, entries.length === 0 ? "import" : "create");
		for (const rec of recs.values()) {
			if (rec.ctl) void rec.ctl.core.sync("scan");
			else blobs.pokeEntry(rec.id);
		}
		if (indexHandle.serverSynced) {
			for (const id of [...baselines.keys()]) if (!index.get(id) && !recs.has(id)) dropBaseline(id);
		}
	}

	function requestScan(): Promise<void> {
		if (queuedScan) return queuedScan;
		const run = guarded(async () => {
			queuedScan = null;
			await scanAll();
		});
		queuedScan = run;
		return run;
	}

	function scheduleRescan(): void {
		if (stopped) return;
		rescanTimer = clock.setTimeout(() => {
			rescanTimer = null;
			void requestScan().finally(scheduleRescan);
		}, RESCAN_INTERVAL_MS);
	}

	// ---- connection, role and remote activity ----------------------------------------------------------

	function markIndexSynced(): void {
		if (indexSyncedBefore) return;
		indexSyncedBefore = true;
		void store.setMeta(`${storeKey}/synced`, true).catch(() => undefined);
	}

	function updateWriteAccess(): void {
		const now = canWriteNow();
		if (now !== lastWriteAccess) {
			lastWriteAccess = now;
			for (const listener of [...writeAccessListeners]) {
				try {
					listener(now);
				} catch (error) {
					log.warn(`write access listener failed: ${errorMessage(error)}`);
				}
			}
			if (now) blobs.clearRejected();
			if (initialDone && !stopped) void requestScan();
		}
		refreshState();
	}

	function onConnStatus(status: string): void {
		if (status === "kicked") addIssue("error", undefined, "You were removed from this project. Local files stay, but they are no longer shared.");
		else if (status === "deleted") addIssue("error", undefined, "This project was deleted on the server. Local files stay, but they are no longer shared.");
		else if (status === "unauthorized") addIssue("error", undefined, "Your sign-in is no longer valid. Sign in again to continue syncing.");
		updateWriteAccess();
	}

	function onConnRole(next: Role): void {
		lastRole = next;
		void store.setMeta(`${storeKey}/role`, next).catch(() => undefined);
		updateWriteAccess();
	}

	function onDocError(docId: string, code: string, message: string): void {
		const rec = recs.get(docId);
		const where = rec ? vp(rec.path) : docId === INDEX_DOC_ID ? "the project index" : docId;
		if (code === "forbidden") addIssue("warning", rec ? vp(rec.path) : undefined, `The server rejected changes to ${where}: you have view-only access.`);
		else addIssue("warning", rec ? vp(rec.path) : undefined, `The server rejected changes to ${where} (${code}): ${message}`);
	}

	function validBaseline(value: unknown): value is Baseline {
		if (typeof value !== "object" || value === null) return false;
		const b = value as Partial<Baseline>;
		return typeof b.path === "string" && (b.kind === "md" || b.kind === "canvas" || b.kind === "blob");
	}

	async function start(): Promise<void> {
		if (started) return;
		started = true;
		refreshState();
		// Subscribe first: everything that happens while the stored state loads is queued behind the initial scan.
		cleanups.push(conn.onStatus(onConnStatus), conn.onRole(onConnRole), conn.onDocError(onDocError));
		cleanups.push(options.host.onChange(onVaultChange));
		cleanups.push(
			index.onChange(({ ids }) => {
				for (const id of ids) pendingIds.add(id);
				if (applyQueued || stopped) return;
				applyQueued = true;
				void guarded(async () => {
					applyQueued = false;
					const batch = [...pendingIds];
					pendingIds.clear();
					await applyEntries(batch, null, null);
				});
			}),
		);
		cleanups.push(
			indexHandle.onSynced(() => {
				markIndexSynced();
				if (initialDone && !stopped) void requestScan();
			}),
		);
		const activityLog = indexHandle.ydoc.getArray<ActivityEntry>("log");
		const watchLog = (event: { changes: { delta: Array<{ insert?: unknown }> } }, transaction: { local: boolean }) => {
			if (transaction.local) return;
			for (const part of event.changes.delta) {
				if (!Array.isArray(part.insert)) continue;
				for (const item of part.insert as ActivityEntry[]) {
					if (typeof item !== "object" || item === null || typeof item.u !== "string" || item.u === user.id) continue;
					for (const listener of [...activityListeners]) listener(item);
				}
			}
		};
		activityLog.observe(watchLog as never);
		cleanups.push(() => activityLog.unobserve(watchLog as never));
		await serial.run(async () => {
			await indexHandle.localReady;
			const savedRole = await store.getMeta<unknown>(`${storeKey}/role`).catch(() => undefined);
			if (isRole(savedRole)) lastRole = savedRole;
			if (conn.role !== null) onConnRole(conn.role);
			indexSyncedBefore = (await store.getMeta<unknown>(`${storeKey}/synced`).catch(() => undefined)) === true;
			const prefix = `${storeKey}/base/`;
			for (const key of await store.keys(prefix).catch(() => [] as string[])) {
				const baseline = await store.getMeta<unknown>(key).catch(() => undefined);
				if (validBaseline(baseline)) baselines.set(key.slice(prefix.length), baseline);
			}
			lastWriteAccess = canWriteNow();
			if (indexHandle.serverSynced) markIndexSynced();
			else if (conn.status === "online" && (await indexHandle.whenServerSynced(INDEX_SYNC_WAIT_MS))) markIndexSynced();
			if (canWriteNow() && indexReady()) index.ensureHeader();
			try {
				await scanAll();
			} catch (error) {
				addIssue("error", undefined, `The first scan failed: ${errorMessage(error)}`);
			}
			initialDone = true;
		});
		scheduleRescan();
		refreshState();
	}

	async function stop(): Promise<void> {
		if (stopped) return;
		stopped = true;
		if (rescanTimer !== null) clock.clearTimeout(rescanTimer);
		rescanTimer = null;
		for (const unsubscribe of cleanups.splice(0)) unsubscribe();
		for (const timer of pendingDeletes.values()) clock.clearTimeout(timer);
		pendingDeletes.clear();
		for (const rec of recs.values()) rec.ctl?.core.cancelWaits();
		await serial.idle();
		await Promise.allSettled([...background]);
		await Promise.all([...recs.values()].map((rec) => rec.ctl?.core.dispose(true)));
		blobs.stop();
		await blobs.idle();
		baselineFlush.cancel();
		await flushBaselines();
		await conn.closeDoc(INDEX_DOC_ID);
		refreshState();
	}

	async function settle(): Promise<void> {
		for (let round = 0; round < 100000; round++) {
			await serial.idle();
			await Promise.allSettled([...background]);
			for (const rec of [...recs.values()]) await rec.ctl?.core.idle();
			await blobs.idle();
			let quiet = serial.size === 0 && background.size === 0;
			for (const rec of recs.values()) if (rec.ctl?.core.queued()) quiet = false;
			if (quiet) return;
		}
		throw new Error("sync did not settle");
	}

	function hasPendingTimers(): boolean {
		if (baselineFlush.pending || pendingDeletes.size > 0) return true;
		for (const rec of recs.values()) if (rec.ctl?.core.timersPending()) return true;
		return blobs.progress().queued > 0 && blobs.busy();
	}

	const engine: ProjectSyncEngine = {
		projectId,
		rootPath: root,
		get state() {
			refreshState();
			return state;
		},
		index,
		projectIndex: index,
		start,
		stop,
		syncNow: () => requestScan(),
		markdown(vaultPath): MarkdownDocSync | null {
			const projectPath = projectPathOf(vaultPath);
			const ctl = projectPath === null ? undefined : byPath.get(projectPath)?.ctl;
			return ctl && ctl.kind === "md" ? ctl : null;
		},
		canvas(vaultPath): CanvasDocSync | null {
			const projectPath = projectPathOf(vaultPath);
			const ctl = projectPath === null ? undefined : byPath.get(projectPath)?.ctl;
			return ctl && ctl.kind === "canvas" ? ctl : null;
		},
		statusOf: (vaultPath) => statuses.get(vaultPath) ?? null,
		statuses: () => [...statuses.values()],
		issues: () => issues.slice(),
		blobProgress: (): BlobProgress => blobs.progress(),
		owns: (vaultPath) => toProjectPath(root, vaultPath) !== null,
		toProjectPath: (vaultPath) => toProjectPath(root, vaultPath),
		onState(callback) {
			stateListeners.add(callback);
			return () => {
				stateListeners.delete(callback);
			};
		},
		onIssue(callback) {
			issueListeners.add(callback);
			return () => {
				issueListeners.delete(callback);
			};
		},
		onStatus(callback) {
			statusListeners.add(callback);
			return () => {
				statusListeners.delete(callback);
			};
		},
		onRemoteActivity(callback) {
			activityListeners.add(callback);
			return () => {
				activityListeners.delete(callback);
			};
		},
		settle,
		busy: () => isBusy() || hasPendingTimers(),
		hasPendingTimers,
		debug: () => ({
			files: [...recs.values()].map((rec) => ({ id: rec.id, path: rec.path, kind: rec.kind })),
			baselines: baselines.size,
			role: role(),
			canWrite: canWriteNow(),
		}),
	};
	return engine;
}
