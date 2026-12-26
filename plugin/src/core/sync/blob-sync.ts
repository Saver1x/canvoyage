// Blob (attachment) sync: content-addressed uploads and downloads (ARCHITECTURE.md "Blobs").
// Level-triggered: every event only "pokes" a file; evaluate() looks at the fresh state (index entry, disk, baseline)
// and does whatever is still needed, so lost or duplicated events cannot leave a file out of date.
import type { BlobApi, BlobProgress, HostStat } from "../types.ts";
import type { IndexEntry } from "../types.ts";
import { baseName, kindForPath, sniffFile } from "../../../../shared/files.ts";
import { sha256Hex } from "../../../../shared/hash.ts";
import type { Limits } from "../../../../shared/protocol.ts";
import { backoffMs } from "../../../../shared/protocol.ts";
import type { Baseline, FileEnv } from "./env.ts";
import type { ProjectIndexImpl } from "./project-index.ts";
import { createPool, errorCode, errorMessage, errorStatus } from "./util.ts";

export const BLOB_CONCURRENCY = 3;
export const BLOB_MAX_ATTEMPTS = 8;

/** Server answers that retrying cannot fix: the file is rejected until it changes. */
const PERMANENT_CODES: ReadonlySet<string> = new Set(["too_large", "unsupported_type", "quota_exceeded", "invalid_hash", "forbidden", "bad_request", "not_found"]);

export interface BlobSyncOptions {
	env: FileEnv;
	projectId: string;
	api: BlobApi;
	index: ProjectIndexImpl;
	/** Current limits (connection first, options as fallback). */
	limits(): Limits | null;
	toVaultPath(projectPath: string): string;
}

export interface BlobSync {
	/** A tracked blob entry may need work (index change, scan, local event). */
	pokeEntry(entryId: string): void;
	/** A local blob file appeared or changed; tracked or not. */
	pokePath(vaultPath: string): void;
	/** The entry is gone (deleted, renamed away, project left): cancel its work. */
	forget(entryId: string): void;
	/** Forget rejections (role change, user asked to retry). */
	clearRejected(): void;
	progress(): BlobProgress;
	busy(): boolean;
	idle(): Promise<void>;
	stop(): void;
	/** Hash of a local file, avoiding a read when size and mtime match the baseline. */
	localHash(vaultPath: string, stat: HostStat, baseline: Baseline | undefined): Promise<string>;
}

interface Rejection {
	size: number;
	mtime: number;
	entryHash?: string;
	reason: string;
}

export function createBlobSync(options: BlobSyncOptions): BlobSync {
	const { env, projectId, api, index } = options;
	const evalPool = createPool(4);
	const uploadPool = createPool(BLOB_CONCURRENCY);
	const downloadPool = createPool(BLOB_CONCURRENCY);
	const dirty = new Set<string>();
	const running = new Set<string>();
	const attempts = new Map<string, number>();
	const retryTimers = new Map<string, unknown>();
	const rejected = new Map<string, Rejection>();
	const generation = new Map<string, number>();
	const failed = new Set<string>();
	const transfers = new Map<string, Promise<void>>();
	const idleWaiters: Array<() => void> = [];
	let stopped = false;
	let uploading = 0;
	let downloading = 0;

	const maxBytes = () => (options.limits() ?? { maxBlobBytes: 50 * 1024 * 1024 }).maxBlobBytes;
	const keyOfEntry = (id: string) => `id:${id}`;
	const keyOfPath = (vaultPath: string) => `path:${vaultPath}`;

	function notifyIdle(): void {
		if (running.size === 0) for (const waiter of idleWaiters.splice(0)) waiter();
	}

	function poke(key: string): void {
		if (stopped) return;
		dirty.add(key);
		if (running.has(key)) return;
		running.add(key);
		void drain(key);
	}

	async function drain(key: string): Promise<void> {
		try {
			while (dirty.has(key) && !stopped) {
				dirty.delete(key);
				try {
					await evalPool.run(() => evaluate(key));
				} catch (error) {
					handleFailure(key, error);
				}
			}
		} finally {
			running.delete(key);
			notifyIdle();
		}
	}

	function handleFailure(key: string, error: unknown): void {
		if (stopped) return;
		const count = (attempts.get(key) ?? 0) + 1;
		attempts.set(key, count);
		env.log.warn(`blob sync ${key} failed (attempt ${count}): ${errorMessage(error)}`);
		if (count >= BLOB_MAX_ATTEMPTS) {
			failed.add(key);
			return;
		}
		failed.add(key);
		const old = retryTimers.get(key);
		if (old !== undefined) env.clock.clearTimeout(old);
		retryTimers.set(
			key,
			env.clock.setTimeout(() => {
				retryTimers.delete(key);
				poke(key);
				notifyIdle();
			}, backoffMs(count - 1)),
		);
	}

	function succeeded(key: string): void {
		attempts.delete(key);
		failed.delete(key);
		const timer = retryTimers.get(key);
		if (timer !== undefined) env.clock.clearTimeout(timer);
		retryTimers.delete(key);
	}

	function resolveTarget(key: string): { entry: IndexEntry | null; vaultPath: string; projectPath: string } | null {
		if (key.startsWith("id:")) {
			const entry = index.get(key.slice(3));
			if (!entry || entry.del !== undefined || entry.kind !== "blob") return null;
			return { entry, vaultPath: options.toVaultPath(entry.path), projectPath: entry.path };
		}
		const vaultPath = key.slice(5);
		const projectPath = env.toProjectPath(vaultPath);
		if (projectPath === null || kindForPath(projectPath) !== "blob") return null;
		const entry = index.findByPath(projectPath);
		if (entry && entry.kind === "blob") return { entry, vaultPath, projectPath };
		return { entry: null, vaultPath, projectPath };
	}

	async function localHash(vaultPath: string, stat: HostStat, baseline: Baseline | undefined): Promise<string> {
		if (baseline?.hash !== undefined && baseline.size === stat.size && baseline.mtime === stat.mtime) return baseline.hash;
		return sha256Hex(await env.host.readBinary(vaultPath));
	}

	function reject(key: string, vaultPath: string, stat: HostStat, reason: string, entryHash?: string): void {
		rejected.set(key, { size: stat.size, mtime: stat.mtime, ...(entryHash !== undefined ? { entryHash } : {}), reason });
		env.status(vaultPath, "blob", "rejected", reason);
		env.issue("warning", vaultPath, `${vaultPath} was not synchronised: ${reason}`);
		succeeded(key);
	}

	/** Classify an API error: permanent failures reject the file, everything else is retried by the caller. */
	function permanent(error: unknown): string | null {
		const code = errorCode(error);
		if (PERMANENT_CODES.has(code)) return `${code.replace(/_/g, " ")}: ${errorMessage(error)}`;
		const status = errorStatus(error);
		if (status === 413 || status === 415 || status === 400 || status === 403 || status === 404) return `server answered ${status}: ${errorMessage(error)}`;
		return null;
	}

	async function upload(
		key: string,
		target: { entry: IndexEntry | null; vaultPath: string; projectPath: string },
		stat: HostStat,
		bytes: Uint8Array,
		hash: string,
	): Promise<boolean> {
		const sniffed = sniffFile(baseName(target.projectPath), bytes);
		if (!sniffed.ok) {
			reject(key, target.vaultPath, stat, sniffed.reason);
			return false;
		}
		const token = generation.get(key) ?? 0;
		env.status(target.vaultPath, "blob", "uploading");
		uploading++;
		try {
			// files with identical content share one transfer
			let transfer = transfers.get(hash);
			if (!transfer) {
				transfer = uploadPool.run(async () => {
					const known = await api.headBlob(projectId, hash);
					if (known === null) await api.putBlob(projectId, hash, baseName(target.projectPath), bytes);
				});
				transfers.set(hash, transfer);
				const done = () => {
					if (transfers.get(hash) === transfer) transfers.delete(hash);
				};
				transfer.then(done, done);
			}
			await transfer;
		} catch (error) {
			const why = permanent(error);
			if (why !== null) {
				reject(key, target.vaultPath, stat, why);
				return false;
			}
			throw error;
		} finally {
			uploading--;
		}
		if (stopped || (generation.get(key) ?? 0) !== token) return false;
		// no await between creating the entry and recording the baseline: the index listener runs after this tick
		let entry = target.entry;
		const blob = { hash, size: bytes.length, mime: sniffed.mime };
		if (entry) {
			index.setBlob(entry.id, blob, env.user.id);
		} else {
			entry = index.create({ kind: "blob", path: target.projectPath, ...blob }, env.user.id);
		}
		env.setBaseline(entry.id, { path: target.projectPath, kind: "blob", hash, size: bytes.length, mtime: stat.mtime });
		env.status(target.vaultPath, "blob", "synced");
		succeeded(key);
		return true;
	}

	async function download(key: string, entry: IndexEntry, vaultPath: string, replaced: Uint8Array | null, before: HostStat | null): Promise<void> {
		const hash = entry.hash as string;
		const limit = maxBytes();
		if (entry.size !== undefined && entry.size > limit) {
			rejected.set(key, { size: 0, mtime: 0, entryHash: hash, reason: "too large" });
			env.status(vaultPath, "blob", "rejected", "larger than the server limit");
			env.issue("warning", vaultPath, `${vaultPath} was not downloaded: it is larger than the limit of ${limit} bytes.`);
			return;
		}
		const token = generation.get(key) ?? 0;
		env.status(vaultPath, "blob", "downloading");
		downloading++;
		let bytes: Uint8Array;
		try {
			bytes = await downloadPool.run(() => api.getBlob(projectId, hash));
		} catch (error) {
			const why = permanent(error);
			if (why !== null) {
				rejected.set(key, { size: 0, mtime: 0, entryHash: hash, reason: why });
				env.status(vaultPath, "blob", "error", why);
				env.issue("warning", vaultPath, `${vaultPath} could not be downloaded: ${why}`);
				return;
			}
			throw error;
		} finally {
			downloading--;
		}
		if (bytes.length > limit) {
			rejected.set(key, { size: 0, mtime: 0, entryHash: hash, reason: "too large" });
			env.status(vaultPath, "blob", "rejected", "larger than the server limit");
			env.issue("warning", vaultPath, `${vaultPath} was discarded: the downloaded data is larger than the limit.`);
			return;
		}
		const actual = await sha256Hex(bytes);
		if (actual !== hash) {
			env.issue("error", vaultPath, `${vaultPath}: the downloaded data does not match its checksum and was discarded.`);
			env.status(vaultPath, "blob", "error", "checksum mismatch");
			throw new Error("checksum mismatch");
		}
		if (stopped || (generation.get(key) ?? 0) !== token) return;
		const now = await env.host.stat(vaultPath);
		if ((now?.mtime ?? -1) !== (before?.mtime ?? -1) || (now?.size ?? -1) !== (before?.size ?? -1)) {
			poke(key); // somebody wrote the file while the download ran: look at it again before replacing anything
			return;
		}
		if (replaced !== null) {
			const saved = await env.backup(vaultPath, replaced, "replaced by the shared version");
			env.issue("warning", vaultPath, `${vaultPath}: the local file differed from the shared one; the shared version was kept. ${saved ? `Your copy is in ${saved}.` : ""}`);
		}
		await env.host.writeBinary(vaultPath, bytes);
		const written = await env.host.stat(vaultPath);
		env.setBaseline(entry.id, { path: entry.path, kind: "blob", hash, size: bytes.length, mtime: written?.mtime ?? 0 });
		env.status(vaultPath, "blob", replaced !== null ? "conflict" : "synced");
		succeeded(key);
	}

	async function evaluate(key: string): Promise<void> {
		const target = resolveTarget(key);
		if (target === null) return;
		const { entry, vaultPath } = target;
		const stat = await env.host.stat(vaultPath);
		const rejection = rejected.get(key);
		if (rejection) {
			const unchangedLocal = stat !== null && rejection.size === stat.size && rejection.mtime === stat.mtime;
			const unchangedRemote = entry !== null && rejection.entryHash !== undefined && rejection.entryHash === entry.hash;
			if (unchangedLocal || unchangedRemote) return;
			rejected.delete(key);
		}
		if (entry === null) {
			// a local file nobody shares yet
			if (stat === null) return;
			if (!env.canWrite()) {
				env.status(vaultPath, "blob", "local-only", "view-only access");
				return;
			}
			if (stat.size > maxBytes()) {
				reject(key, vaultPath, stat, `larger than the limit of ${maxBytes()} bytes`);
				return;
			}
			if (stat.size === 0) {
				reject(key, vaultPath, stat, "the file is empty");
				return;
			}
			const bytes = await env.host.readBinary(vaultPath);
			const hash = await sha256Hex(bytes);
			await upload(key, target, stat, bytes, hash);
			return;
		}
		const hash = entry.hash as string;
		const base = env.getBaseline(entry.id);
		if (stat === null) {
			// missing locally: with a baseline the engine decides (local delete or restore); without one it is a new remote file
			if (base === undefined) await download(key, entry, vaultPath, null, null);
			return;
		}
		const mine = await localHash(vaultPath, stat, base);
		if (mine === hash) {
			if (base?.hash !== hash || base.size !== stat.size || base.mtime !== stat.mtime) {
				env.setBaseline(entry.id, { path: entry.path, kind: "blob", hash, size: stat.size, mtime: stat.mtime });
			}
			env.status(vaultPath, "blob", "synced");
			succeeded(key);
			return;
		}
		const localChanged = base === undefined || base.hash !== mine;
		const remoteChanged = base === undefined || base.hash !== hash;
		if (!localChanged && remoteChanged) {
			await download(key, entry, vaultPath, null, stat); // only the shared copy changed
			return;
		}
		if (localChanged && !remoteChanged && env.canWrite()) {
			// a local edit: new content, same entry
			if (stat.size > maxBytes()) {
				reject(key, vaultPath, stat, `larger than the limit of ${maxBytes()} bytes`);
				return;
			}
			const bytes = await env.host.readBinary(vaultPath);
			await upload(key, target, stat, bytes, await sha256Hex(bytes));
			return;
		}
		// both changed, first contact, or no write access: the shared version wins and the local file is kept as a backup
		const bytes = await env.host.readBinary(vaultPath);
		await download(key, entry, vaultPath, bytes, stat);
	}

	return {
		pokeEntry(entryId) {
			poke(keyOfEntry(entryId));
		},
		pokePath(vaultPath) {
			const projectPath = env.toProjectPath(vaultPath);
			const entry = projectPath === null ? null : index.findByPath(projectPath);
			poke(entry && entry.kind === "blob" ? keyOfEntry(entry.id) : keyOfPath(vaultPath));
		},
		forget(entryId) {
			const key = keyOfEntry(entryId);
			generation.set(key, (generation.get(key) ?? 0) + 1);
			dirty.delete(key);
			rejected.delete(key);
			succeeded(key);
		},
		clearRejected() {
			rejected.clear();
		},
		progress() {
			return {
				uploading,
				downloading,
				queued: dirty.size + uploadPool.waiting + downloadPool.waiting + evalPool.waiting + retryTimers.size,
				failed: failed.size,
			};
		},
		busy() {
			return running.size > 0 || retryTimers.size > 0;
		},
		async idle() {
			while (running.size > 0) await new Promise<void>((resolve) => idleWaiters.push(resolve));
		},
		stop() {
			stopped = true;
			for (const timer of retryTimers.values()) env.clock.clearTimeout(timer);
			retryTimers.clear();
			dirty.clear();
			notifyIdle();
		},
		localHash,
	};
}
