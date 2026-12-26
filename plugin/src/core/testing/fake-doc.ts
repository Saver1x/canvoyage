// A standalone DocHandle (no network) and a stand-alone FileEnv for unit tests of the per-file sync objects.
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import type { DocHandle, FileSyncState, SyncIssue } from "../types.ts";
import type { PublicUser } from "../../../../shared/protocol.ts";
import type { FileKind } from "../../../../shared/files.ts";
import { toProjectPath } from "../../../../shared/files.ts";
import type { Baseline, FileEnv } from "../sync/env.ts";
import { createCollectingLogger, userFor } from "./harness.ts";
import type { CollectingLogger } from "./harness.ts";
import { createFakeHost } from "./fake-host.ts";
import type { FakeHost } from "./fake-host.ts";
import { createManualClock } from "./manual-clock.ts";
import type { ManualClock } from "./manual-clock.ts";

export interface LocalDoc {
	handle: DocHandle;
	ydoc: Y.Doc;
	/** Mark the doc as merged with the server (fires onSynced callbacks and releases waiters). */
	markSynced(): void;
	markUnsynced(): void;
	destroy(): void;
}

export function createLocalDoc(docId: string, options: { synced?: boolean } = {}): LocalDoc {
	const ydoc = new Y.Doc();
	const awareness = new Awareness(ydoc);
	clearInterval((awareness as unknown as { _checkInterval: ReturnType<typeof setInterval> })._checkInterval);
	let synced = options.synced ?? false;
	const callbacks = new Set<() => void>();
	const waiters = new Set<(ok: boolean) => void>();
	const handle: DocHandle = {
		docId,
		ydoc,
		awareness,
		localReady: Promise.resolve(),
		get serverSynced() {
			return synced;
		},
		whenServerSynced(timeoutMs = 5000) {
			if (synced) return Promise.resolve(true);
			return new Promise<boolean>((resolve) => {
				const timer = setTimeout(() => finish(false), Math.min(timeoutMs, 20));
				const finish = (ok: boolean) => {
					clearTimeout(timer);
					waiters.delete(finish);
					resolve(ok);
				};
				waiters.add(finish);
			});
		},
		onSynced(callback) {
			callbacks.add(callback);
			return () => {
				callbacks.delete(callback);
			};
		},
	};
	return {
		handle,
		ydoc,
		markSynced() {
			synced = true;
			for (const callback of [...callbacks]) callback();
			for (const waiter of [...waiters]) waiter(true);
		},
		markUnsynced() {
			synced = false;
		},
		destroy() {
			awareness.destroy();
		},
	};
}

export interface UnitEnv {
	env: FileEnv;
	host: FakeHost;
	clock: ManualClock;
	log: CollectingLogger;
	user: PublicUser;
	docs: Map<string, LocalDoc>;
	baselines: Map<string, Baseline>;
	issues: Array<{ level: SyncIssue["level"]; path: string | undefined; message: string }>;
	statuses: Array<{ path: string; kind: FileKind; state: FileSyncState; detail: string | undefined }>;
	touched: string[];
	/** Backups written through env.backup: vault path -> content. */
	backups: Map<string, string | Uint8Array>;
	writable: { value: boolean };
	writeAccessCallbacks: Set<(canWrite: boolean) => void>;
	setWritable(value: boolean): void;
	doc(docId: string, options?: { synced?: boolean }): LocalDoc;
	lastStatus(path: string): FileSyncState | undefined;
	destroy(): void;
}

export function createUnitEnv(options: { rootPath?: string; writable?: boolean; atomicWrite?: boolean } = {}): UnitEnv {
	const rootPath = options.rootPath ?? "";
	const clock = createManualClock();
	const host = createFakeHost({ name: "unit", clock, ...(options.atomicWrite === undefined ? {} : { atomicWrite: options.atomicWrite }) });
	const log = createCollectingLogger();
	const user = userFor("alice");
	const docs = new Map<string, LocalDoc>();
	const baselines = new Map<string, Baseline>();
	const issues: UnitEnv["issues"] = [];
	const statuses: UnitEnv["statuses"] = [];
	const touched: string[] = [];
	const backups = new Map<string, string | Uint8Array>();
	const writable = { value: options.writable ?? true };
	const writeAccessCallbacks = new Set<(canWrite: boolean) => void>();
	let backupCounter = 0;
	const unit: UnitEnv = {
		host,
		clock,
		log,
		user,
		docs,
		baselines,
		issues,
		statuses,
		touched,
		backups,
		writable,
		writeAccessCallbacks,
		setWritable(value) {
			writable.value = value;
			for (const callback of [...writeAccessCallbacks]) callback(value);
		},
		doc(docId, docOptions) {
			let doc = docs.get(docId);
			if (!doc) {
				doc = createLocalDoc(docId, docOptions);
				docs.set(docId, doc);
			}
			return doc;
		},
		lastStatus(path) {
			for (let i = statuses.length - 1; i >= 0; i--) if (statuses[i].path === path) return statuses[i].state;
			return undefined;
		},
		destroy() {
			for (const doc of docs.values()) doc.destroy();
			clock.clear();
		},
		env: {
			host,
			clock,
			log,
			user,
			rootPath,
			openDoc: (docId) => unit.doc(docId).handle,
			closeDoc: async () => undefined,
			canWrite: () => writable.value,
			onWriteAccess(callback) {
				writeAccessCallbacks.add(callback);
				return () => {
					writeAccessCallbacks.delete(callback);
				};
			},
			getBaseline: (id) => baselines.get(id),
			setBaseline: (id, baseline) => {
				baselines.set(id, baseline);
			},
			dropBaseline: (id) => {
				baselines.delete(id);
			},
			async backup(vaultPath, content) {
				const target = `.canvoyage-backup/${++backupCounter}/${vaultPath}`;
				backups.set(target, content);
				return target;
			},
			issue: (level, path, message) => {
				issues.push({ level, path, message });
			},
			status: (path, kind, state, detail) => {
				statuses.push({ path, kind, state, detail });
			},
			touched: (id) => {
				touched.push(id);
			},
			toProjectPath: (vaultPath) => toProjectPath(rootPath, vaultPath),
		},
	};
	return unit;
}
