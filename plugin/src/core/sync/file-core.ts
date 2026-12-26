// Machinery shared by the markdown and canvas sync objects: one serial queue per file (the single writer rule),
// doc opening, debounced doc -> disk reconciliation, coalesced disk events, retries and clean-up.
import type { DocHandle, FileSyncState, Unsub } from "../types.ts";
import { backoffMs } from "../../../../shared/protocol.ts";
import { createDebouncer, createDeferred, createSerialQueue, errorMessage } from "./util.ts";
import type { FileEnv, SyncReason, SyncResult } from "./env.ts";

export const DOC_WRITE_DEBOUNCE_MS = 500;
export const DOC_WRITE_MAX_WAIT_MS = 3000;
export const SERVER_SYNC_WAIT_MS = 5000;
const MAX_FAILURES = 6;
/** Copies kept per file while the plugin runs; beyond that the oldest is dropped so that a file that keeps changing cannot fill the vault. */
const MAX_BACKUPS_PER_FILE = 20;

export interface FileCoreOptions {
	env: FileEnv;
	fileId: string;
	kind: "md" | "canvas";
	vaultPath: string;
	/** The kind-specific three-way reconciliation between disk, doc and baseline. Runs inside the file's queue. */
	reconcile(reason: SyncReason): Promise<SyncResult>;
	/** Called once when the doc is loaded: install observers; return a function that removes them. */
	install(handle: DocHandle): Unsub;
}

export interface FileCore {
	readonly fileId: string;
	readonly kind: "md" | "canvas";
	vaultPath: string;
	viewOwned: boolean;
	readonly handle: DocHandle;
	readonly disposed: boolean;
	open(): Promise<DocHandle>;
	/** The doc has merged with the server's state at least once in this session. */
	synced(): boolean;
	/** `fresh`: an earlier sync does not count, the doc must be in sync on the current connection (false after the timeout). */
	waitSynced(timeoutMs: number, fresh?: boolean): Promise<boolean>;
	/** Serialised access to the file (disk and doc). */
	run<T>(task: () => Promise<T>): Promise<T>;
	/** Reconcile now (queued). Errors are logged, shown in the status and retried with backoff. */
	sync(reason: SyncReason): Promise<SyncResult>;
	/** Reconcile soon after a doc change (debounced). */
	scheduleDocWrite(): void;
	/** Reconcile after a vault event (coalesced: at most one queued run). */
	diskChanged(): void;
	setStatus(state: FileSyncState, detail?: string): void;
	/** Lossless copy of text that is about to be replaced; repeated identical content is stored once. */
	backupOnce(content: string, why: string): Promise<string | null>;
	busy(): boolean;
	/** Work is queued or running. */
	queued(): boolean;
	/** A debounce or retry timer is pending (needs the clock to advance). */
	timersPending(): boolean;
	/** Make pending and future waits for the server return false at once (shutdown). */
	cancelWaits(): void;
	idle(): Promise<void>;
	dispose(flush: boolean): Promise<void>;
}

export function createFileCore(options: FileCoreOptions): FileCore {
	const { env, fileId, kind } = options;
	const handle = env.openDoc(fileId);
	let opening: Promise<DocHandle> | null = null;
	let everSynced = false;
	let disposed = false;
	let eventQueued = false;
	let failures = 0;
	let retryTimer: unknown = null;
	let lastBackup: { content: string; path: string | null } | null = null;
	const savedBackups: string[] = [];
	let lastStat: { size: number; mtime: number } | null = null;
	let dirty = true;
	const cleanups: Unsub[] = [env.onWriteAccess(() => (dirty = true))];
	const queue = createSerialQueue();
	const cancelled = createDeferred<boolean>();

	const docWrite = createDebouncer(
		env.clock,
		() => {
			void core.sync("remote");
		},
		DOC_WRITE_DEBOUNCE_MS,
		DOC_WRITE_MAX_WAIT_MS,
	);

	async function guarded(reason: SyncReason): Promise<SyncResult> {
		if (disposed) return "ok";
		try {
			await core.open();
			if (reason === "scan" && lastStat !== null && !dirty) {
				// the safety rescan skips files that look exactly as after the last successful reconcile
				const stat = await env.host.stat(core.vaultPath);
				if (stat !== null && stat.size === lastStat.size && stat.mtime === lastStat.mtime) return "ok";
			}
			dirty = false; // anything that changes while reconciling marks it again
			const result = await options.reconcile(reason);
			failures = 0;
			lastStat = result === "ok" ? await env.host.stat(core.vaultPath) : null;
			return result;
		} catch (error) {
			lastStat = null;
			failures++;
			const message = errorMessage(error);
			env.log.warn(`sync of ${core.vaultPath} failed: ${message}`);
			core.setStatus("error", message);
			env.issue("warning", core.vaultPath, `Could not sync ${core.vaultPath}: ${message}`);
			scheduleRetry();
			return "ok";
		}
	}

	function scheduleRetry(): void {
		if (disposed || retryTimer !== null || failures > MAX_FAILURES) return;
		retryTimer = env.clock.setTimeout(() => {
			retryTimer = null;
			void core.sync("scan");
		}, backoffMs(failures - 1));
	}

	const core: FileCore = {
		fileId,
		kind,
		vaultPath: options.vaultPath,
		viewOwned: false,
		get handle() {
			return handle;
		},
		get disposed() {
			return disposed;
		},
		open() {
			if (opening === null) {
				opening = (async () => {
					await handle.localReady;
					if (handle.serverSynced) everSynced = true;
					cleanups.push(
						handle.onSynced(() => {
							everSynced = true;
							dirty = true;
							if (!disposed) void core.sync("remote");
						}),
					);
					cleanups.push(options.install(handle));
					return handle;
				})();
			}
			return opening;
		},
		synced() {
			return everSynced || handle.serverSynced;
		},
		async waitSynced(timeoutMs, fresh = false) {
			const h = await core.open();
			if (h.serverSynced || (everSynced && !fresh)) {
				everSynced = true;
				return true;
			}
			const ok = await Promise.race([h.whenServerSynced(timeoutMs), cancelled.promise]);
			if (ok) everSynced = true;
			return ok;
		},
		cancelWaits() {
			cancelled.resolve(false);
		},
		run(task) {
			return queue.run(task);
		},
		sync(reason) {
			return queue.run(() => guarded(reason));
		},
		scheduleDocWrite() {
			if (disposed) return;
			dirty = true;
			core.setStatus("pending");
			docWrite.trigger();
		},
		diskChanged() {
			if (eventQueued || disposed) return;
			dirty = true;
			eventQueued = true;
			void queue.run(() => {
				eventQueued = false;
				return guarded("event");
			});
		},
		setStatus(state, detail) {
			env.status(core.vaultPath, kind, state, detail);
		},
		async backupOnce(content, why) {
			if (lastBackup && lastBackup.content === content) return lastBackup.path;
			const path = await env.backup(core.vaultPath, content, why);
			lastBackup = { content, path };
			if (path !== null) {
				savedBackups.push(path);
				while (savedBackups.length > MAX_BACKUPS_PER_FILE) {
					const oldest = savedBackups.shift() as string;
					try {
						await env.host.remove(oldest);
					} catch {
						/* a copy that cannot be dropped is merely an extra file */
					}
				}
			}
			return path;
		},
		busy() {
			return queue.size > 0 || docWrite.pending || retryTimer !== null;
		},
		queued() {
			return queue.size > 0;
		},
		timersPending() {
			return docWrite.pending || retryTimer !== null;
		},
		idle() {
			return queue.idle();
		},
		async dispose(flush) {
			if (disposed) return;
			if (flush) {
				docWrite.flush();
				await queue.idle();
			}
			disposed = true;
			docWrite.cancel();
			if (retryTimer !== null) env.clock.clearTimeout(retryTimer);
			retryTimer = null;
			await queue.idle();
			for (const cleanup of cleanups.splice(0)) cleanup();
			if (opening !== null) {
				try {
					await opening;
				} catch {
					/* the doc never opened */
				}
			}
			await env.closeDoc(fileId);
		},
	};
	return core;
}
