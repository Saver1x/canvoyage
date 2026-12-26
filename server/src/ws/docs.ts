// Server-side documents: one Y.Doc per (project, doc id) while somebody uses it. Loads from the append log, persists every
// update, relays updates and awareness between subscribers, compacts, snapshots history and evicts idle documents.
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";
import { canWrite, encodeFrame, frameAwareness, frameSyncStep1, frameSyncUpdate, MSG_SYNC } from "../../../shared/protocol.ts";
import type { App } from "../app.ts";
import { captureContent, saveVersion, type VersionRow } from "../services/history.ts";
import { touchProject } from "../services/projects.ts";
import { AwarenessStore, encodeAwarenessEntries, parseAwarenessUpdate, type AwarenessEntry } from "./awareness.ts";
import { Conn } from "./conn.ts";

export const ORIGIN_SERVER = Symbol("canvoyage.server");

const SYNC_STEP1 = 0;
const SYNC_STEP2 = 1;
const SYNC_UPDATE = 2;
const USAGE_TTL_MS = 30_000;
const TOUCH_INTERVAL_MS = 60_000;

export interface ServerDoc {
	readonly key: string;
	readonly projectId: string;
	readonly docId: string;
	readonly ydoc: Y.Doc;
	readonly awareness: AwarenessStore<Conn>;
	readonly subs: Set<Conn>;
	/** Rows appended since the last compaction. */
	appended: number;
	/** Bytes stored for this document (all rows). */
	storedBytes: number;
	/** The document has at least one stored row. */
	persisted: boolean;
	/** Changed since the last history snapshot. */
	dirty: boolean;
	lastSnapshotAt: number;
	lastEditor: string | null;
	idleSince: number | null;
	evictTimer: ReturnType<typeof setTimeout> | null;
	retryTimer: ReturnType<typeof setTimeout> | null;
	fullState: Uint8Array | null;
	destroyed: boolean;
	pendingWarned: boolean;
	/** Stored rows that could not be applied when the document was loaded. */
	corrupt: number;
}

interface Usage {
	docBytes: number;
	checkedAt: number;
}

const EMPTY_STATE_VECTOR = new Uint8Array([0]);

function isEmptyUpdate(update: Uint8Array): boolean {
	return update.byteLength === 2 && update[0] === 0 && update[1] === 0;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.byteLength !== b.byteLength) return false;
	for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
	return true;
}

export class DocManager {
	private readonly app: App;
	private readonly docs = new Map<string, ServerDoc>();
	private readonly usage = new Map<string, Usage>();
	private readonly touched = new Map<string, number>();
	private readonly snapshotsInFlight = new Set<Promise<unknown>>();

	constructor(app: App) {
		this.app = app;
	}

	private now(): number {
		return this.app.clock.now();
	}

	get loadedCount(): number {
		return this.docs.size;
	}

	loaded(): ServerDoc[] {
		return [...this.docs.values()];
	}

	peek(projectId: string, docId: string): ServerDoc | undefined {
		return this.docs.get(`${projectId}/${docId}`);
	}

	/** The live document, loaded from the database on first use. Never throws on corrupt stored data. */
	get(projectId: string, docId: string): ServerDoc {
		const key = `${projectId}/${docId}`;
		const existing = this.docs.get(key);
		if (existing) return existing;
		const ydoc = new Y.Doc();
		const rows = this.app.db.all<{ data: Uint8Array }>("SELECT data FROM doc_updates WHERE project_id = ? AND doc_id = ? ORDER BY seq", projectId, docId);
		let bytes = 0;
		let corrupt = 0;
		for (const row of rows) {
			bytes += row.data.byteLength;
			try {
				Y.applyUpdate(ydoc, row.data);
			} catch {
				corrupt++;
			}
		}
		if (corrupt > 0) this.app.log.warn("skipped corrupt stored document updates", { projectId, docId, count: corrupt });
		const doc: ServerDoc = {
			key,
			projectId,
			docId,
			ydoc,
			awareness: new AwarenessStore<Conn>(),
			subs: new Set(),
			appended: Math.max(0, rows.length - 1),
			storedBytes: bytes,
			persisted: rows.length > 0,
			dirty: false,
			lastSnapshotAt: this.now(),
			lastEditor: null,
			idleSince: this.now(),
			evictTimer: null,
			retryTimer: null,
			fullState: null,
			destroyed: false,
			pendingWarned: false,
			corrupt,
		};
		ydoc.on("update", (update: Uint8Array, origin: unknown) => this.onUpdate(doc, update, origin));
		this.docs.set(key, doc);
		this.armEviction(doc);
		return doc;
	}

	/** A throwaway copy of a stored document (for export and clean-up jobs); the caller destroys it. */
	readTransient(projectId: string, docId: string): Y.Doc {
		const live = this.peek(projectId, docId);
		const ydoc = new Y.Doc();
		if (live) {
			Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(live.ydoc));
			return ydoc;
		}
		const rows = this.app.db.all<{ data: Uint8Array }>("SELECT data FROM doc_updates WHERE project_id = ? AND doc_id = ? ORDER BY seq", projectId, docId);
		for (const row of rows) {
			try {
				Y.applyUpdate(ydoc, row.data);
			} catch {
				/* a corrupt row is skipped */
			}
		}
		return ydoc;
	}

	/** Change a document from the server side (clean-up jobs). The change is stored and sent to subscribers. */
	transact(projectId: string, docId: string, fn: (ydoc: Y.Doc) => void): void {
		const doc = this.get(projectId, docId);
		doc.ydoc.transact(() => fn(doc.ydoc), ORIGIN_SERVER);
	}

	// -----------------------------------------------------------------------------------------------------------
	// Subscriptions

	subscribe(conn: Conn, docId: string): ServerDoc {
		const doc = this.get(conn.projectId, docId);
		this.cancelEviction(doc);
		doc.idleSince = null;
		doc.subs.add(conn);
		conn.subs.set(docId, doc);
		this.app.hub.push(conn, frameSyncStep1(docId, doc.ydoc));
		const states = doc.awareness.snapshot();
		if (states.length > 0) this.app.hub.push(conn, frameAwareness(docId, encodeAwarenessEntries(states)));
		return doc;
	}

	unsubscribe(conn: Conn, docId: string): void {
		const doc = conn.subs.get(docId);
		if (!doc) return;
		conn.subs.delete(docId);
		doc.subs.delete(conn);
		const removals = doc.awareness.removeOwner(conn);
		if (removals.length > 0) this.broadcastAwareness(doc, removals, null);
		if (doc.subs.size === 0 && !doc.destroyed) {
			doc.idleSince = this.now();
			if (doc.dirty) this.snapshotInBackground(doc, null);
			this.armEviction(doc);
		}
	}

	unsubscribeAll(conn: Conn): void {
		for (const docId of [...conn.subs.keys()]) this.unsubscribe(conn, docId);
	}

	// -----------------------------------------------------------------------------------------------------------
	// Messages from clients

	/** Handle the payload of a SYNC frame (the decoder is positioned after the doc id). */
	handleSync(conn: Conn, doc: ServerDoc, decoder: decoding.Decoder): void {
		let type: number;
		try {
			type = decoding.readVarUint(decoder);
		} catch {
			this.docError(conn, doc.docId, "bad_request", "malformed sync message");
			return;
		}
		if (type === SYNC_STEP1) {
			let stateVector: Uint8Array;
			try {
				stateVector = decoding.readVarUint8Array(decoder);
			} catch {
				this.docError(conn, doc.docId, "bad_request", "malformed sync message");
				return;
			}
			if (!this.takeSyncBudget(conn)) {
				this.docError(conn, doc.docId, "rate_limited", "too many sync requests");
				return;
			}
			let update: Uint8Array;
			try {
				if (sameBytes(stateVector, EMPTY_STATE_VECTOR)) {
					doc.fullState ??= Y.encodeStateAsUpdate(doc.ydoc);
					update = doc.fullState;
				} else {
					update = Y.encodeStateAsUpdate(doc.ydoc, stateVector);
				}
			} catch {
				this.docError(conn, doc.docId, "bad_request", "malformed state vector");
				return;
			}
			this.app.hub.push(
				conn,
				encodeFrame(MSG_SYNC, doc.docId, (enc) => {
					encoding.writeVarUint(enc, SYNC_STEP2);
					encoding.writeVarUint8Array(enc, update);
				}),
			);
			return;
		}
		if (type === SYNC_STEP2 || type === SYNC_UPDATE) {
			let update: Uint8Array;
			try {
				update = decoding.readVarUint8Array(decoder);
			} catch {
				this.docError(conn, doc.docId, "bad_request", "malformed sync message");
				return;
			}
			this.applyClientUpdate(conn, doc, update);
			return;
		}
		this.docError(conn, doc.docId, "bad_request", "unknown sync message type");
	}

	private takeSyncBudget(conn: Conn): boolean {
		const now = this.now();
		conn.syncTokens = Math.min(400, conn.syncTokens + ((now - conn.syncTokensAt) / 1000) * 100);
		conn.syncTokensAt = now;
		if (conn.syncTokens < 1) return false;
		conn.syncTokens -= 1;
		return true;
	}

	private applyClientUpdate(conn: Conn, doc: ServerDoc, update: Uint8Array): void {
		if (!canWrite(conn.role)) {
			if (!isEmptyUpdate(update)) this.docError(conn, doc.docId, "forbidden", "your role does not allow editing");
			return;
		}
		if (isEmptyUpdate(update)) return;
		if (this.app.diskLow) {
			this.docError(conn, doc.docId, "quota_exceeded", "the server is low on disk space, so it cannot store changes right now");
			return;
		}
		const cfg = this.app.cfg;
		if (update.byteLength > cfg.maxDocBytes) {
			this.docError(conn, doc.docId, "too_large", "document size limit reached");
			return;
		}
		if (doc.storedBytes + update.byteLength > cfg.maxDocBytes) {
			this.compact(doc);
			if (doc.storedBytes + update.byteLength > cfg.maxDocBytes) {
				this.docError(conn, doc.docId, "too_large", "document size limit reached");
				return;
			}
		}
		if (!doc.persisted && this.countDocs(doc.projectId) >= this.app.tuning.maxDocsPerProject) {
			this.docError(conn, doc.docId, "too_many_docs", "this project has too many documents");
			return;
		}
		const usage = this.usageOf(doc.projectId);
		if (usage.docBytes + update.byteLength > cfg.maxProjectBytes) {
			this.docError(conn, doc.docId, "quota_exceeded", "project storage quota reached");
			return;
		}
		try {
			Y.applyUpdate(doc.ydoc, update, conn);
		} catch {
			this.docError(conn, doc.docId, "bad_request", "the update could not be applied");
			return;
		}
		doc.lastEditor = conn.userId;
	}

	/** Handle the payload of an AWARENESS frame. */
	handleAwareness(conn: Conn, doc: ServerDoc, payload: Uint8Array | null): void {
		if (!payload) {
			this.docError(conn, doc.docId, "bad_request", "malformed awareness message");
			return;
		}
		const parsed = parseAwarenessUpdate(payload, this.app.tuning.maxAwarenessStateBytes);
		if (!parsed) {
			this.docError(conn, doc.docId, "bad_request", "malformed awareness message");
			return;
		}
		if (parsed.oversized > 0) {
			// Heavy presence (many dragged cards) is allowed up to the cap; beyond it the update is dropped, the connection stays.
			this.app.log.debug("dropped an oversized awareness state", { project: doc.projectId, doc: doc.docId, count: parsed.oversized });
		}
		// A state that names another user would make that user appear to do things. Only the authenticated id may be claimed.
		const accepted: AwarenessEntry[] = [];
		let spoofed = 0;
		for (const entry of parsed.entries) {
			if (entry.userId !== undefined && entry.userId !== conn.userId) spoofed++;
			else accepted.push({ clientId: entry.clientId, clock: entry.clock, state: entry.state });
		}
		const result = doc.awareness.apply(accepted, conn, this.app.tuning.maxAwarenessClientsPerConnDoc);
		if (spoofed > 0) this.docError(conn, doc.docId, "forbidden", "awareness state names a different user");
		else if (result.rejected > 0) this.docError(conn, doc.docId, "forbidden", "awareness client id is not yours");
		if (result.relay.length > 0) this.broadcastAwareness(doc, result.relay, conn);
	}

	private broadcastAwareness(doc: ServerDoc, entries: readonly AwarenessEntry[], except: Conn | null): void {
		const frame = frameAwareness(doc.docId, encodeAwarenessEntries(entries));
		for (const sub of doc.subs) {
			if (sub !== except) this.app.hub.push(sub, frame);
		}
	}

	private docError(conn: Conn, docId: string, code: string, message: string): void {
		conn.control({ t: "doc-error", docId, code, message });
	}

	// -----------------------------------------------------------------------------------------------------------
	// Persistence

	private onUpdate(doc: ServerDoc, update: Uint8Array, origin: unknown): void {
		doc.fullState = null;
		doc.dirty = true;
		const now = this.now();
		const from = origin instanceof Conn ? origin : null;
		try {
			this.app.db.run("INSERT INTO doc_updates (project_id, doc_id, data, created_at) VALUES (?, ?, ?, ?)", doc.projectId, doc.docId, update, now);
			doc.appended++;
			doc.storedBytes += update.byteLength;
			doc.persisted = true;
			const usage = this.usage.get(doc.projectId);
			if (usage) usage.docBytes += update.byteLength;
		} catch (err) {
			this.app.log.error("could not store a document update", { projectId: doc.projectId, docId: doc.docId, err });
			if (from) this.docError(from, doc.docId, "server_error", "the update could not be saved");
			this.scheduleRetry(doc);
		}
		if (now - (this.touched.get(doc.projectId) ?? 0) >= TOUCH_INTERVAL_MS) {
			this.touched.set(doc.projectId, now);
			try {
				touchProject(this.app.db, doc.projectId, now);
			} catch {
				/* cosmetic */
			}
		}
		const frame = frameSyncUpdate(doc.docId, update);
		for (const sub of doc.subs) {
			if (sub !== from) this.app.hub.push(sub, frame);
		}
		if (doc.appended >= this.app.tuning.compactAfterUpdates) this.compact(doc);
	}

	/** After a failed write, try to save the whole state a little later. */
	private scheduleRetry(doc: ServerDoc): void {
		if (doc.retryTimer || doc.destroyed) return;
		doc.retryTimer = setTimeout(() => {
			doc.retryTimer = null;
			if (!doc.destroyed) this.compact(doc);
		}, 5000);
		doc.retryTimer.unref();
	}

	/** Replace the stored rows by one full-state row. Returns false when nothing was changed. */
	compact(doc: ServerDoc): boolean {
		if (doc.destroyed) return false;
		const store = doc.ydoc.store;
		if (store.pendingStructs !== null || store.pendingDs !== null) {
			// Updates that depend on missing history are only in the log; compacting would lose them.
			if (!doc.pendingWarned) {
				doc.pendingWarned = true;
				this.app.log.warn("document has unresolved updates; not compacting", { projectId: doc.projectId, docId: doc.docId });
			}
			return false;
		}
		let full: Uint8Array;
		try {
			full = Y.encodeStateAsUpdate(doc.ydoc);
		} catch (err) {
			this.app.log.error("could not encode a document", { projectId: doc.projectId, docId: doc.docId, err });
			return false;
		}
		const keep = full.byteLength > 2;
		try {
			this.app.db.transaction(() => {
				this.app.db.run("DELETE FROM doc_updates WHERE project_id = ? AND doc_id = ?", doc.projectId, doc.docId);
				if (keep) {
					this.app.db.run("INSERT INTO doc_updates (project_id, doc_id, data, created_at) VALUES (?, ?, ?, ?)", doc.projectId, doc.docId, full, this.now());
				}
			});
		} catch (err) {
			this.app.log.error("could not compact a document", { projectId: doc.projectId, docId: doc.docId, err });
			return false;
		}
		doc.appended = 0;
		doc.storedBytes = keep ? full.byteLength : 0;
		doc.persisted = keep;
		this.usage.delete(doc.projectId);
		return true;
	}

	private countDocs(projectId: string): number {
		return this.app.db.value<number>("SELECT COUNT(DISTINCT doc_id) FROM doc_updates WHERE project_id = ?", projectId) ?? 0;
	}

	private usageOf(projectId: string): Usage {
		const now = this.now();
		let usage = this.usage.get(projectId);
		if (!usage || now - usage.checkedAt > USAGE_TTL_MS) {
			const docBytes = this.app.db.value<number>("SELECT COALESCE(SUM(LENGTH(data)), 0) FROM doc_updates WHERE project_id = ?", projectId) ?? 0;
			usage = { docBytes, checkedAt: now };
			this.usage.set(projectId, usage);
		}
		return usage;
	}

	/** Forget cached usage numbers of a project (after a bulk change such as a purge). */
	invalidateUsage(projectId: string): void {
		this.usage.delete(projectId);
	}

	// -----------------------------------------------------------------------------------------------------------
	// Eviction

	private armEviction(doc: ServerDoc): void {
		this.cancelEviction(doc);
		if (doc.subs.size > 0 || doc.destroyed) return;
		doc.evictTimer = setTimeout(() => {
			doc.evictTimer = null;
			this.evict(doc);
		}, this.app.tuning.docEvictAfterMs);
		doc.evictTimer.unref();
	}

	private cancelEviction(doc: ServerDoc): void {
		if (doc.evictTimer) {
			clearTimeout(doc.evictTimer);
			doc.evictTimer = null;
		}
	}

	/** Drop a document that nobody uses: write what is pending, then free the memory. */
	evict(doc: ServerDoc): boolean {
		if (doc.destroyed || doc.subs.size > 0) return false;
		if (doc.dirty) this.snapshotInBackground(doc, null);
		if (doc.appended > 0) this.compact(doc);
		this.destroy(doc);
		return true;
	}

	/** Evict every document idle for at least the configured time as of `now` (the timers call this logic too). */
	evictIdle(now = this.now()): number {
		let count = 0;
		for (const doc of [...this.docs.values()]) {
			if (doc.subs.size === 0 && doc.idleSince !== null && now - doc.idleSince >= this.app.tuning.docEvictAfterMs) {
				if (this.evict(doc)) count++;
			}
		}
		return count;
	}

	private destroy(doc: ServerDoc): void {
		doc.destroyed = true;
		this.cancelEviction(doc);
		if (doc.retryTimer) clearTimeout(doc.retryTimer);
		doc.retryTimer = null;
		this.docs.delete(doc.key);
		try {
			doc.ydoc.destroy();
		} catch {
			/* nothing useful to do */
		}
	}

	/** Forget a document without writing anything (its stored data is being deleted). False while somebody has it open. */
	discard(doc: ServerDoc): boolean {
		if (doc.subs.size > 0) return false;
		this.destroy(doc);
		return true;
	}

	/** The project is deleted or purged: forget its documents without writing anything. */
	dropProject(projectId: string): void {
		for (const doc of [...this.docs.values()]) {
			if (doc.projectId === projectId) {
				doc.subs.clear();
				this.destroy(doc);
			}
		}
		this.usage.delete(projectId);
		this.touched.delete(projectId);
	}

	/** Shutdown: snapshot and compact everything that is loaded, then release it. */
	async flushAll(): Promise<void> {
		for (const doc of [...this.docs.values()]) {
			if (doc.dirty) this.snapshotInBackground(doc, null);
			if (doc.appended > 0) this.compact(doc);
		}
		await Promise.allSettled([...this.snapshotsInFlight]);
		for (const doc of [...this.docs.values()]) {
			doc.subs.clear();
			this.destroy(doc);
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// History snapshots

	/** Create a snapshot now. `label` marks a manual one. Resolves null when the document has nothing to snapshot. */
	async snapshot(doc: ServerDoc, options: { label?: string | null; by?: string | null } = {}): Promise<VersionRow | null> {
		const content = captureContent(doc.ydoc);
		if (!content) return null;
		const now = this.now();
		doc.dirty = false;
		doc.lastSnapshotAt = now;
		return saveVersion(this.app.db, {
			projectId: doc.projectId,
			docId: doc.docId,
			content,
			by: options.by ?? doc.lastEditor,
			label: options.label ?? null,
			now,
			maxPerDoc: this.app.tuning.historyMaxVersionsPerDoc,
		});
	}

	private snapshotInBackground(doc: ServerDoc, label: string | null): void {
		const task = this.snapshot(doc, { label }).catch((err: unknown) => {
			this.app.log.warn("history snapshot failed", { projectId: doc.projectId, docId: doc.docId, err });
		});
		this.snapshotsInFlight.add(task);
		void task.finally(() => this.snapshotsInFlight.delete(task));
	}

	/** Snapshot every changed document that was last snapshotted at least `snapshotIntervalMin` ago. */
	async sweepSnapshots(now = this.now()): Promise<number> {
		if (this.app.diskLow) return 0; // a snapshot is a whole copy of a document: not while the disk is nearly full
		const interval = this.app.cfg.snapshotIntervalMin * 60_000;
		let count = 0;
		const tasks: Array<Promise<unknown>> = [];
		for (const doc of [...this.docs.values()]) {
			if (doc.dirty && doc.docId !== "index" && now - doc.lastSnapshotAt >= interval) {
				count++;
				tasks.push(
					this.snapshot(doc).catch((err: unknown) => {
						this.app.log.warn("history snapshot failed", { projectId: doc.projectId, docId: doc.docId, err });
					}),
				);
			}
		}
		await Promise.all(tasks);
		return count;
	}

	/** Wait for snapshots started in the background (tests, shutdown). */
	async settled(): Promise<void> {
		await Promise.allSettled([...this.snapshotsInFlight]);
	}

	/** Who is subscribed, for diagnostics. */
	subscriberCount(projectId: string, docId: string): number {
		return this.peek(projectId, docId)?.subs.size ?? 0;
	}
}
