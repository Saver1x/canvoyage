// ProjectConnection: one multiplexed WebSocket per project (docs/PROTOCOL.md §3).
//
// Every open doc has its own Y.Doc and Awareness. The connection subscribes all of them after `hello`, runs the
// y-protocols exchange per doc, forwards local updates and awareness, persists every doc to the DocStore and
// reconnects with backoff. Core code: no "obsidian" import, web-standard APIs only (WebSocket and clock are injected).
// Erasable TypeScript only.
import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import {
	CLOSE_NOT_FOUND,
	CLOSE_PROTOCOL,
	CLOSE_RATE_LIMITED,
	CLOSE_UNAUTHORIZED,
	DOC_ID_RE,
	FATAL_CLOSE_CODES,
	INDEX_DOC_ID,
	MSG_AWARENESS,
	MSG_CONTROL,
	MSG_SYNC,
	PROTOCOL_VERSION,
	backoffMs,
	canWrite,
	decodeFrame,
	encodeFrame,
	frameAwareness,
	frameControl,
	frameSubscribe,
	frameSyncStep1,
	frameSyncUpdate,
	frameUnsubscribe,
	isRole,
	readAwarenessPayload,
	readControl,
} from "../../../../shared/protocol.ts";
import type { Limits, OnlineUser, PublicUser, Role } from "../../../../shared/protocol.ts";
import { sanitizeAwarenessUpdate } from "../../../../shared/awareness.ts";
import { ORIGIN_REMOTE, ORIGIN_STORE } from "../types.ts";
import type { Clock, ConnStatus, DocHandle, DocStore, Logger, ProjectConnection, Unsub } from "../types.ts";
import { systemClock } from "../clock.ts";
import { silentLogger } from "../log.ts";
import { wsUrlFor } from "./url.ts";

/** The subset of the browser WebSocket that the connection uses. `ws` and the DOM WebSocket both satisfy it. */
export interface WebSocketLike {
	binaryType: string;
	readonly readyState: number;
	send(data: Uint8Array): void;
	close(code?: number, reason?: string): void;
	// Handlers are loosely typed on purpose: the DOM declares MessageEvent/CloseEvent, `ws` its own event classes.
	onopen: ((event: any) => void) | null;
	onmessage: ((event: any) => void) | null;
	onclose: ((event: any) => void) | null;
	onerror: ((event: any) => void) | null;
}

export type WebSocketCtor = new (url: string) => WebSocketLike;

export interface ConnectionTimings {
	/** Time allowed between sending `auth` and receiving `hello`. */
	helloTimeoutMs: number;
	/** Time allowed for the socket to reach OPEN. */
	connectTimeoutMs: number;
	pingIntervalMs: number;
	/** No frame at all for this long means the socket is dead. */
	deadAfterMs: number;
	/** The reconnect backoff restarts only after the connection stayed up this long. */
	stableAfterMs: number;
	/** Minimum gap between two outgoing awareness frames of one doc (leading edge is immediate). */
	awarenessThrottleMs: number;
	/** Give up waiting for the local store to deliver a doc's saved state (the doc then starts empty). */
	loadTimeoutMs: number;
	/** `closeDoc` / `stop` stop waiting for the store after this long. */
	flushTimeoutMs: number;
	/** Rewrite the stored updates of a doc as one full state after this many appended updates. */
	compactAfter: number;
	/** Frames larger than this from the server are dropped. */
	maxIncomingBytes: number;
	/**
	 * Outgoing pacing (token bucket): up to `sendBurst` frames at once, then `sendPerSecond` per second. The server closes
	 * connections above 200 frames per second (docs/PROTOCOL.md §2.7), so the sum of both stays well below that.
	 */
	sendBurst: number;
	sendPerSecond: number;
	/** After the server announced the end of the connection (kicked, deleted, fatal error), how long to wait for its close. */
	endGraceMs: number;
	/** The server accepts this many subscribed docs per connection (docs/PROTOCOL.md §2.7); more docs stay local only. */
	maxSubscribedDocs: number;
}

export const DEFAULT_TIMINGS: ConnectionTimings = {
	helloTimeoutMs: 10_000,
	connectTimeoutMs: 20_000,
	pingIntervalMs: 25_000,
	deadAfterMs: 75_000,
	stableAfterMs: 10_000,
	awarenessThrottleMs: 30,
	loadTimeoutMs: 15_000,
	flushTimeoutMs: 5_000,
	compactAfter: 100,
	maxIncomingBytes: 64 * 1024 * 1024,
	sendBurst: 40,
	sendPerSecond: 120,
	endGraceMs: 2_000,
	maxSubscribedDocs: 2000,
};

export interface ProjectConnectionOptions {
	/** Server address (http(s)); the socket URL is derived from it. */
	baseUrl: string;
	projectId: string;
	/** Read at every (re)connect. Null means signed out. Never put into a URL. */
	getToken: () => string | null;
	webSocketCtor: WebSocketCtor;
	store: DocStore;
	/** Doc state is stored under `${storeKey}/doc/${docId}`. */
	storeKey: string;
	clock?: Clock;
	log?: Logger;
	/** Name and version of the plugin, sent in the `auth` frame. */
	clientName?: string;
	/** The server rejected the session (close 4401 or no token). */
	onAuthFailure?: () => void;
	/** Jitter source for reconnect backoff (default Math.random). */
	random?: () => number;
	timings?: Partial<ConnectionTimings>;
}

/** Read-only diagnostics on top of the contract. */
export interface ConnectionDiagnostics {
	readonly url: string;
	/** Why the connection ended for good (`kicked`, `banned`, `deleted`, `unauthorized`, `protocol`, ...), else null. */
	readonly closeReason: string | null;
	readonly lastCloseCode: number | null;
	/** Reconnect attempts since the connection was last stable. */
	readonly reconnectAttempt: number;
	/** Frames from the server that could not be decoded and were ignored. */
	readonly malformedFrames: number;
}

export interface ManagedProjectConnection extends ProjectConnection, ConnectionDiagnostics {
	/** Skip the backoff delay of a pending reconnect (e.g. when the OS reports the network is back). */
	reconnectNow(): void;
}

const WS_OPEN = 1;
const DEFAULT_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
/** The server skips awareness states above this size (its `maxAwarenessStateBytes`; docs/PROTOCOL.md §3 says 16 KiB, the server code allows 64 KiB). */
const MAX_AWARENESS_BYTES = 64 * 1024;
/** Close code used when we give up on a socket ourselves (dead peer, handshake timeout). */
const CLOSE_CLIENT_GAVE_UP = 4000;

interface Waiter {
	settle: (value: boolean) => void;
}

interface Entry {
	docId: string;
	key: string;
	ydoc: Y.Doc;
	awareness: Awareness;
	handle: DocHandle;
	localReady: Promise<void>;
	markReady: () => void;
	closed: boolean;
	// persistence
	loaded: boolean;
	loadFailed: boolean;
	/** Number of stored records read at load time (compaction is due when more than one). */
	loadedCount: number;
	/** Updates appended since the last compaction. */
	appended: number;
	/** The store missed a write or held a corrupt record: rewrite the full state at the next opportunity. */
	dirty: boolean;
	onUpdate: (update: Uint8Array, origin: unknown) => void;
	onAwarenessUpdate: (changes: AwarenessChanges, origin: unknown) => void;
	// per-socket sync state
	subscribed: boolean;
	sentStep1: boolean;
	sentStep2: boolean;
	gotStep2: boolean;
	serverSv: Uint8Array | null;
	synced: boolean;
	syncedListeners: Set<() => void>;
	waiters: Set<Waiter>;
	// outgoing coalescing
	pendingUpdates: Uint8Array[];
	flushQueued: boolean;
	awarenessTimer: unknown;
	awarenessDirty: boolean;
	awarenessOversizeWarned: boolean;
	lastAwarenessAt: number;
}

interface AwarenessChanges {
	added: number[];
	updated: number[];
	removed: number[];
}

interface Session {
	socket: WebSocketLike;
	opened: boolean;
	queue: Entry[];
	pumping: boolean;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

const noop = () => {};

/**
 * Pacing of outgoing frames and awareness throttling are about the real network rate, not about logical time, so they use
 * real timers even when a test injects a ManualClock for the connection's own timeouts.
 */
const pacing: Clock = {
	now: () => performance.now(),
	setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
	clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

export function createProjectConnection(options: ProjectConnectionOptions): ManagedProjectConnection {
	const clock = options.clock ?? systemClock;
	const log = options.log ?? silentLogger;
	const random = options.random ?? Math.random;
	const timings: ConnectionTimings = { ...DEFAULT_TIMINGS, ...options.timings };
	const store = options.store;
	const url = wsUrlFor(options.baseUrl);
	const projectId = options.projectId;

	let status: ConnStatus = "idle";
	let role: Role | null = null;
	let self: PublicUser | null = null;
	let limits: Limits | null = null;
	let roster: readonly OnlineUser[] = [];
	let closeReason: string | null = null;
	let lastCloseCode: number | null = null;
	let lastErrorCode: string | null = null;
	let malformedFrames = 0;
	let attempt = 0;
	let stopped = false;
	/** No reconnect will ever happen (kicked, deleted, protocol mismatch, stop). */
	let terminal = false;
	let session: Session | null = null;
	let lastFrameAt = 0;
	let nextPingAt = 0;
	let helloTimer: unknown = null;
	let connectTimer: unknown = null;
	let reconnectTimer: unknown = null;
	let keepAliveTimer: unknown = null;
	let stableTimer: unknown = null;
	let drainTimer: unknown = null;
	let endTimer: unknown = null;
	let announcedEnd: { status: ConnStatus; reason: string } | null = null;
	let stopPromise: Promise<void> | null = null;

	const entries = new Map<string, Entry>();
	/** Docs that were not subscribed because the connection was at its subscription limit. */
	const overCap = new Set<Entry>();
	const closing = new Map<string, Promise<void>>();
	const queues = new Map<string, Promise<unknown>>();
	const statusListeners = new Set<(status: ConnStatus) => void>();
	const roleListeners = new Set<(role: Role) => void>();
	const rosterListeners = new Set<(roster: readonly OnlineUser[]) => void>();
	const docErrorListeners = new Set<(docId: string, code: string, message: string) => void>();

	// outgoing pacing (token bucket) so that reconnect storms never trip the server's rate limit
	const sendBurst = timings.sendBurst;
	const sendPerSecond = timings.sendPerSecond;
	let tokens = sendBurst;
	let tokensAt = pacing.now();
	let outbox: Uint8Array[] = [];

	// --- small helpers --------------------------------------------------------------------------------

	function emit<A extends unknown[]>(listeners: Set<(...args: A) => void>, ...args: A): void {
		for (const listener of [...listeners]) {
			try {
				listener(...args);
			} catch (error) {
				log.error("listener failed", error);
			}
		}
	}

	function subscribeTo<A extends unknown[]>(listeners: Set<(...args: A) => void>, callback: (...args: A) => void): Unsub {
		listeners.add(callback);
		return () => {
			listeners.delete(callback);
		};
	}

	function clearTimer(handle: unknown): null {
		if (handle !== null && handle !== undefined) clock.clearTimeout(handle);
		return null;
	}

	function setStatus(next: ConnStatus): void {
		if (status === next) return;
		status = next;
		if (next !== "connecting" && next !== "online") {
			for (const entry of entries.values()) settleWaiters(entry, false);
		}
		emit(statusListeners, next);
	}

	function noteMalformed(what: string, detail?: unknown): void {
		malformedFrames++;
		log.warn(`ignored a malformed frame from the server (${what})`, detail ?? "");
	}

	function currentToken(): string | null {
		try {
			return options.getToken();
		} catch (error) {
			log.error("getToken failed", error);
			return null;
		}
	}

	// --- paced sending --------------------------------------------------------------------------------

	function takeToken(): boolean {
		const now = pacing.now();
		tokens = Math.min(sendBurst, tokens + ((now - tokensAt) * sendPerSecond) / 1000);
		tokensAt = now;
		if (tokens >= 1) {
			tokens -= 1;
			return true;
		}
		return false;
	}

	function rawSend(bytes: Uint8Array): boolean {
		const socket = session?.socket;
		if (!socket || socket.readyState !== WS_OPEN) return false;
		try {
			socket.send(bytes);
			return true;
		} catch (error) {
			log.warn("send failed", error);
			return false;
		}
	}

	function scheduleDrain(): void {
		if (drainTimer !== null) return;
		const wait = Math.max(1, Math.ceil(((1 - tokens) * 1000) / sendPerSecond));
		drainTimer = pacing.setTimeout(drain, wait);
	}

	function drain(): void {
		drainTimer = null;
		while (outbox.length > 0 && takeToken()) {
			const next = outbox.shift() as Uint8Array;
			rawSend(next);
		}
		if (outbox.length > 0) scheduleDrain();
	}

	/** Queue a frame for the current socket. Returns false when there is no usable socket. */
	function send(bytes: Uint8Array): boolean {
		const socket = session?.socket;
		if (!socket || socket.readyState !== WS_OPEN) return false;
		if (outbox.length === 0 && takeToken()) return rawSend(bytes);
		outbox.push(bytes);
		scheduleDrain();
		return true;
	}

	/** Like `send`, but refuses frames above the server's message limit (the server would close the socket). */
	function sendSized(bytes: Uint8Array, docId: string): boolean {
		const max = limits?.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
		if (bytes.byteLength > max) {
			const message = `A message for "${docId}" is ${bytes.byteLength} bytes, above the server limit of ${max} bytes`;
			log.error(message);
			emit(docErrorListeners, docId, "too_large", message);
			return false;
		}
		return send(bytes);
	}

	// --- store access: operations on one doc key run strictly in order --------------------------------

	function enqueue<T>(key: string, op: () => Promise<T>): Promise<Outcome<T>> {
		const previous = queues.get(key) ?? Promise.resolve();
		const run = previous.then(async (): Promise<Outcome<T>> => {
			try {
				return { ok: true, value: await op() };
			} catch (error) {
				return { ok: false, error };
			}
		});
		const tail = run.then(noop);
		queues.set(key, tail);
		void tail.then(() => {
			if (queues.get(key) === tail) queues.delete(key);
		});
		return run;
	}

	/** Never rejects; resolves false when the store did not answer in time. */
	function withTimeout(promise: Promise<unknown>, ms: number): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			const timer = clock.setTimeout(() => resolve(false), ms);
			void promise.then(
				() => {
					clock.clearTimeout(timer);
					resolve(true);
				},
				() => {
					clock.clearTimeout(timer);
					resolve(true);
				},
			);
		});
	}

	function applyStored(entry: Entry, updates: Uint8Array[]): void {
		let corrupt = 0;
		try {
			entry.ydoc.transact(() => {
				for (const update of updates) {
					try {
						Y.applyUpdate(entry.ydoc, update, ORIGIN_STORE);
					} catch (error) {
						corrupt++;
						log.warn(`skipped a corrupt stored update of "${entry.docId}"`, error);
					}
				}
			}, ORIGIN_STORE);
		} catch (error) {
			// Yjs rethrows what an observer threw after the changes were applied; the loaded state is complete.
			log.error(`an observer of "${entry.docId}" failed while its saved state was loaded`, error);
		}
		if (corrupt > 0) entry.dirty = true;
	}

	/**
	 * Apply an update from the server. Yjs also throws when an observer of the doc throws, after the update was applied; that
	 * must not make the doc look unsynced forever, so a decodable update counts as applied.
	 */
	function applyRemoteUpdate(entry: Entry, update: Uint8Array): boolean {
		try {
			Y.applyUpdate(entry.ydoc, update, ORIGIN_REMOTE);
			return true;
		} catch (error) {
			try {
				Y.encodeStateVectorFromUpdate(update);
			} catch {
				noteMalformed(`bad update for "${entry.docId}"`, error);
				return false;
			}
			log.error(`an observer of "${entry.docId}" failed while a remote update was applied`, error);
			return true;
		}
	}

	function startLoad(entry: Entry): void {
		const timer = clock.setTimeout(() => {
			if (entry.loaded || entry.loadFailed) return;
			entry.loadFailed = true;
			log.warn(`the local store did not deliver "${entry.docId}" in time; starting from an empty document`);
			entry.markReady();
		}, timings.loadTimeoutMs);
		void enqueue(entry.key, async () => {
			const updates = await store.getUpdates(entry.key);
			if (entry.closed) return;
			applyStored(entry, updates);
			entry.loaded = true;
			entry.loadFailed = false;
			entry.loadedCount = updates.length;
			// Many tiny records from earlier sessions: fold them into one now that the state is complete.
			if (updates.length >= timings.compactAfter || entry.dirty) {
				try {
					await store.replace(entry.key, Y.encodeStateAsUpdate(entry.ydoc));
					entry.dirty = false;
					entry.loadedCount = 1;
					entry.appended = 0;
				} catch (error) {
					log.warn(`could not compact the stored state of "${entry.docId}"`, error);
				}
			}
		}).then((result) => {
			clock.clearTimeout(timer);
			if (!result.ok) {
				entry.loadFailed = true;
				log.error(`could not load the stored state of "${entry.docId}"; starting from an empty document`, result.error);
			}
			entry.markReady();
		});
	}

	function persistUpdate(entry: Entry, update: Uint8Array): void {
		entry.appended++;
		void enqueue(entry.key, () => store.appendUpdate(entry.key, update)).then((result) => {
			if (!result.ok) {
				entry.dirty = true;
				log.error(`could not save an update of "${entry.docId}" locally`, result.error);
			}
		});
		if (entry.appended >= timings.compactAfter) compact(entry);
	}

	function compact(entry: Entry): void {
		entry.appended = 0;
		void enqueue(entry.key, async () => {
			// Never replace stored state with a doc that failed to load it, or the stored history would be lost.
			if (!entry.loaded || entry.loadFailed) return;
			await store.replace(entry.key, Y.encodeStateAsUpdate(entry.ydoc));
			entry.dirty = false;
			entry.loadedCount = 1;
		}).then((result) => {
			if (!result.ok) {
				entry.dirty = true;
				log.error(`could not compact the stored state of "${entry.docId}"`, result.error);
			}
		});
	}

	function flushToStore(entry: Entry): Promise<boolean> {
		const run = enqueue(entry.key, async () => {
			if (!entry.loaded || entry.loadFailed) return;
			if (entry.appended === 0 && !entry.dirty && entry.loadedCount <= 1) return;
			await store.replace(entry.key, Y.encodeStateAsUpdate(entry.ydoc));
			entry.appended = 0;
			entry.dirty = false;
			entry.loadedCount = 1;
		}).then((result) => {
			if (!result.ok) log.error(`could not save "${entry.docId}" locally`, result.error);
		});
		return withTimeout(run, timings.flushTimeoutMs);
	}

	// --- docs -----------------------------------------------------------------------------------------

	function createAwareness(ydoc: Y.Doc): Awareness {
		const awareness = new Awareness(ydoc);
		// y-protocols keeps a repeating timer per Awareness; it must not hold a Node process open.
		const timer = awareness._checkInterval as { unref?: () => void } | undefined;
		if (timer && typeof timer.unref === "function") timer.unref();
		return awareness;
	}

	function createEntry(docId: string): Entry {
		const ydoc = new Y.Doc();
		const awareness = createAwareness(ydoc);
		let markReady: () => void = noop;
		const localReady = new Promise<void>((resolve) => {
			markReady = resolve;
		});
		const entry: Entry = {
			docId,
			key: `${options.storeKey}/doc/${docId}`,
			ydoc,
			awareness,
			handle: undefined as unknown as DocHandle,
			localReady,
			markReady,
			closed: false,
			loaded: false,
			loadFailed: false,
			loadedCount: 0,
			appended: 0,
			dirty: false,
			onUpdate: noop,
			onAwarenessUpdate: noop,
			subscribed: false,
			sentStep1: false,
			sentStep2: false,
			gotStep2: false,
			serverSv: null,
			synced: false,
			syncedListeners: new Set(),
			waiters: new Set(),
			pendingUpdates: [],
			flushQueued: false,
			awarenessTimer: null,
			awarenessDirty: false,
			awarenessOversizeWarned: false,
			lastAwarenessAt: Number.NEGATIVE_INFINITY,
		};
		entry.handle = {
			docId,
			ydoc,
			awareness,
			localReady,
			get serverSynced() {
				return entry.synced;
			},
			whenServerSynced: (timeoutMs = 5000) => whenSynced(entry, timeoutMs),
			onSynced: (callback) => subscribeTo(entry.syncedListeners, callback),
		};
		entry.onUpdate = (update, origin) => {
			if (entry.closed) return;
			if (origin !== ORIGIN_STORE) persistUpdate(entry, update);
			if (origin !== ORIGIN_REMOTE) forwardUpdate(entry, update);
		};
		entry.onAwarenessUpdate = (changes, origin) => {
			if (origin === ORIGIN_REMOTE || entry.closed) return;
			const id = awareness.clientID;
			if (!changes.added.includes(id) && !changes.updated.includes(id) && !changes.removed.includes(id)) return;
			scheduleAwareness(entry);
		};
		ydoc.on("update", entry.onUpdate);
		awareness.on("update", entry.onAwarenessUpdate);
		startLoad(entry);
		return entry;
	}

	function whenSynced(entry: Entry, timeoutMs: number): Promise<boolean> {
		if (entry.synced) return Promise.resolve(true);
		if (entry.closed || (status !== "connecting" && status !== "online")) return Promise.resolve(false);
		return new Promise<boolean>((resolve) => {
			const waiter: Waiter = {
				settle: (value) => {
					if (!entry.waiters.delete(waiter)) return;
					clock.clearTimeout(timer);
					resolve(value);
				},
			};
			const timer = clock.setTimeout(() => waiter.settle(false), Math.max(0, timeoutMs));
			entry.waiters.add(waiter);
		});
	}

	function settleWaiters(entry: Entry, value: boolean): void {
		for (const waiter of [...entry.waiters]) waiter.settle(value);
	}

	function checkSynced(entry: Entry): void {
		if (entry.synced || !entry.sentStep1 || !entry.gotStep2) return;
		// An editor is only in sync once the server also has everything it has locally.
		if (canWrite(role) && !entry.sentStep2) return;
		entry.synced = true;
		settleWaiters(entry, true);
		emit(entry.syncedListeners);
	}

	/** Forget everything that belongs to the previous socket. */
	function resetEntryConnection(entry: Entry): void {
		entry.subscribed = false;
		entry.sentStep1 = false;
		entry.sentStep2 = false;
		entry.gotStep2 = false;
		entry.serverSv = null;
		entry.synced = false;
		entry.pendingUpdates = [];
		if (entry.awarenessTimer !== null) pacing.clearTimeout(entry.awarenessTimer);
		entry.awarenessTimer = null;
		entry.awarenessDirty = false;
		// Remote participants are unknown while offline; our own state stays for the next connection. Their clocks are
		// forgotten too, otherwise the snapshot the server sends after the next subscribe would look stale and be ignored.
		const remote = [...entry.awareness.getStates().keys()].filter((id) => id !== entry.awareness.clientID);
		if (remote.length > 0) removeAwarenessStates(entry.awareness, remote, ORIGIN_REMOTE);
		for (const id of [...entry.awareness.meta.keys()]) if (id !== entry.awareness.clientID) entry.awareness.meta.delete(id);
	}

	// --- outgoing doc traffic -------------------------------------------------------------------------

	function canForward(entry: Entry): boolean {
		return !entry.closed && status === "online" && entry.subscribed && entry.sentStep2 && canWrite(role);
	}

	function forwardUpdate(entry: Entry, update: Uint8Array): void {
		if (!canForward(entry)) return;
		entry.pendingUpdates.push(update);
		if (entry.flushQueued) return;
		entry.flushQueued = true;
		// Many transactions in one tick (e.g. a canvas import) become a single frame.
		queueMicrotask(() => flushUpdates(entry));
	}

	function flushUpdates(entry: Entry): void {
		entry.flushQueued = false;
		const updates = entry.pendingUpdates;
		entry.pendingUpdates = [];
		if (updates.length === 0 || !canForward(entry)) return;
		const merged = updates.length === 1 ? (updates[0] as Uint8Array) : Y.mergeUpdates(updates);
		sendSized(frameSyncUpdate(entry.docId, merged), entry.docId);
	}

	function canSendAwareness(entry: Entry): boolean {
		return !entry.closed && status === "online" && entry.subscribed && entry.sentStep1;
	}

	function scheduleAwareness(entry: Entry): void {
		entry.awarenessDirty = true;
		if (!canSendAwareness(entry) || entry.awarenessTimer !== null) return;
		const wait = entry.lastAwarenessAt + timings.awarenessThrottleMs - pacing.now();
		if (wait <= 0) {
			sendAwarenessNow(entry);
			return;
		}
		entry.awarenessTimer = pacing.setTimeout(() => {
			entry.awarenessTimer = null;
			if (entry.awarenessDirty) sendAwarenessNow(entry);
		}, wait);
	}

	function sendAwarenessNow(entry: Entry): void {
		if (!canSendAwareness(entry)) return;
		entry.awarenessDirty = false;
		entry.lastAwarenessAt = pacing.now();
		try {
			const update = encodeAwarenessUpdate(entry.awareness, [entry.awareness.clientID]);
			if (update.byteLength > MAX_AWARENESS_BYTES) {
				if (!entry.awarenessOversizeWarned) log.warn(`the awareness state of "${entry.docId}" is too large to share (${update.byteLength} bytes)`);
				entry.awarenessOversizeWarned = true;
				return;
			}
			entry.awarenessOversizeWarned = false;
			send(frameAwareness(entry.docId, update));
		} catch (error) {
			log.warn(`could not encode the awareness state of "${entry.docId}"`, error);
		}
	}

	/**
	 * Announce our state on a fresh subscription. Peers only accept a state whose clock is newer than the one they hold, and
	 * when our previous connection ended the server broadcast our removal at (our last clock + 1). Advancing the clock by two
	 * (one here, one in `setLocalState`) therefore always beats it.
	 */
	function announceAwareness(entry: Entry): void {
		const state = entry.awareness.getLocalState();
		if (state === null) return;
		const meta = entry.awareness.meta.get(entry.awareness.clientID);
		if (meta) meta.clock += 1;
		entry.awareness.setLocalState(state);
		if (entry.awarenessDirty) sendAwarenessNow(entry);
	}

	// --- subscribing ----------------------------------------------------------------------------------

	function subscribeNow(entry: Entry): void {
		entry.subscribed = true;
		entry.sentStep1 = false;
		entry.sentStep2 = false;
		entry.gotStep2 = false;
		entry.serverSv = null;
		entry.synced = false;
		send(frameSubscribe(entry.docId));
	}

	function enqueueSubscribe(entry: Entry): void {
		const current = session;
		if (!current || status !== "online" || entry.closed || entry.subscribed || current.queue.includes(entry)) return;
		current.queue.push(entry);
		void pump(current);
	}

	async function pump(current: Session): Promise<void> {
		if (current.pumping) return;
		current.pumping = true;
		try {
			while (current.queue.length > 0) {
				const entry = current.queue.shift() as Entry;
				// The local state must be in the doc before the exchange, or our step2 would lack offline edits.
				await entry.localReady;
				if (session !== current || status !== "online") return;
				if (entry.closed || entry.subscribed) continue;
				if (subscribedCount() >= timings.maxSubscribedDocs) {
					overCap.add(entry);
					const message = `Not subscribed: a connection can follow at most ${timings.maxSubscribedDocs} docs`;
					log.warn(`"${entry.docId}": ${message}`);
					emit(docErrorListeners, entry.docId, "too_many_docs", message);
					continue;
				}
				subscribeNow(entry);
			}
		} catch (error) {
			log.error("could not subscribe the open docs", error);
		} finally {
			current.pumping = false;
		}
	}

	function subscribedCount(): number {
		let count = 0;
		for (const entry of entries.values()) if (entry.subscribed) count++;
		return count;
	}

	function subscribeAll(): void {
		overCap.clear();
		const ordered = [...entries.values()].sort((a, b) => Number(b.docId === INDEX_DOC_ID) - Number(a.docId === INDEX_DOC_ID));
		for (const entry of ordered) enqueueSubscribe(entry);
	}

	// --- incoming frames ------------------------------------------------------------------------------

	function toBytes(data: unknown): Uint8Array | null {
		if (data instanceof Uint8Array) return data;
		if (data instanceof ArrayBuffer) return new Uint8Array(data);
		if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		return null;
	}

	function onMessage(current: Session, data: unknown): void {
		lastFrameAt = clock.now();
		try {
			const bytes = toBytes(data);
			if (!bytes) {
				noteMalformed("not binary");
				return;
			}
			if (bytes.byteLength > timings.maxIncomingBytes) {
				noteMalformed(`${bytes.byteLength} bytes exceed the size guard`);
				return;
			}
			handleFrame(current, bytes);
		} catch (error) {
			noteMalformed("handler error", error);
		}
	}

	function handleFrame(current: Session, bytes: Uint8Array): void {
		const frame = decodeFrame(bytes);
		if (!frame) {
			noteMalformed("undecodable header");
			return;
		}
		if (frame.type === MSG_CONTROL) {
			const message = readControl(frame.decoder);
			if (!message) {
				noteMalformed("bad control message");
				return;
			}
			handleControl(current, message);
			return;
		}
		if (frame.type !== MSG_SYNC && frame.type !== MSG_AWARENESS) {
			log.debug(`ignored frame type ${frame.type} from the server`);
			return;
		}
		const entry = entries.get(frame.docId);
		if (status !== "online" || !entry || !entry.subscribed || entry.closed) {
			log.debug(`ignored a frame for "${frame.docId}" (not subscribed)`);
			return;
		}
		if (frame.type === MSG_SYNC) handleSync(entry, frame.decoder);
		else handleAwareness(entry, frame.decoder);
	}

	function handleSync(entry: Entry, decoder: decoding.Decoder): void {
		const type = decoding.readVarUint(decoder);
		if (type === syncProtocol.messageYjsSyncStep1) {
			const stateVector = decoding.readVarUint8Array(decoder);
			entry.serverSv = new Uint8Array(stateVector);
			// Answer with what the server lacks (editors only), then ask for what we lack.
			if (canWrite(role)) {
				const step2 = encodeFrame(MSG_SYNC, entry.docId, (enc) => syncProtocol.writeSyncStep2(enc, entry.ydoc, stateVector));
				if (sendSized(step2, entry.docId)) entry.sentStep2 = true;
			}
			if (send(frameSyncStep1(entry.docId, entry.ydoc))) entry.sentStep1 = true;
			announceAwareness(entry);
			checkSynced(entry);
			return;
		}
		if (type === syncProtocol.messageYjsSyncStep2 || type === syncProtocol.messageYjsUpdate) {
			const update = decoding.readVarUint8Array(decoder);
			if (!applyRemoteUpdate(entry, update)) return;
			if (type === syncProtocol.messageYjsSyncStep2) {
				entry.gotStep2 = true;
				checkSynced(entry);
			}
			return;
		}
		noteMalformed(`unknown sync message type ${type}`);
	}

	function handleAwareness(entry: Entry, decoder: decoding.Decoder): void {
		const update = readAwarenessPayload(decoder);
		if (!update) {
			noteMalformed("bad awareness payload");
			return;
		}
		// Colors, names and avatars of other people end up in this editor's CSS and DOM: they are cleaned here whatever the server sent.
		const clean = sanitizeAwarenessUpdate(update);
		if (!clean) {
			noteMalformed(`bad awareness update for "${entry.docId}"`);
			return;
		}
		try {
			applyAwarenessUpdate(entry.awareness, clean, ORIGIN_REMOTE);
		} catch (error) {
			noteMalformed(`bad awareness update for "${entry.docId}"`, error);
		}
	}

	// --- control messages -----------------------------------------------------------------------------

	function handleControl(current: Session, message: Record<string, unknown>): void {
		switch (message.t) {
			case "hello":
				onHello(current, message);
				return;
			case "error":
				onServerError(message);
				return;
			case "pong":
				return;
			default:
				break;
		}
		if (status !== "online") {
			log.debug(`ignored control message "${String(message.t)}" before hello`);
			return;
		}
		switch (message.t) {
			case "role":
				onRoleMessage(message);
				return;
			case "online":
				onRosterMessage(message);
				return;
			case "doc-error": {
				const docId = typeof message.docId === "string" ? message.docId : "";
				const code = typeof message.code === "string" ? message.code : "error";
				const text = typeof message.message === "string" ? message.message : "";
				log.warn(`server rejected a change of "${docId}": ${code} ${text}`);
				emit(docErrorListeners, docId, code, text);
				return;
			}
			case "kicked":
				expectEnd("kicked", "kicked");
				return;
			case "banned":
				expectEnd("kicked", "banned");
				return;
			case "project-deleted":
				expectEnd("deleted", "deleted");
				return;
			default:
				log.debug(`ignored unknown control message "${String(message.t)}"`);
		}
	}

	/**
	 * The server announced that it ends the connection for good (kicked, banned, project deleted, fatal error) and closes
	 * the socket right after. We wait for that close so the close code is known; if it does not come we end it ourselves.
	 */
	function expectEnd(next: ConnStatus, reason: string): void {
		announcedEnd = { status: next, reason };
		endTimer = clearTimer(endTimer);
		endTimer = clock.setTimeout(() => {
			endTimer = null;
			finishAnnouncedEnd();
		}, timings.endGraceMs);
	}

	function finishAnnouncedEnd(): void {
		const ended = announcedEnd;
		announcedEnd = null;
		if (ended) endConnection(ended.status, ended.reason);
	}

	function onHello(current: Session, message: Record<string, unknown>): void {
		if (status !== "connecting") {
			log.warn("ignored an unexpected hello");
			return;
		}
		const user = asPublicUser(message.user);
		const nextRole = message.role;
		if (!user || !isRole(nextRole)) {
			log.error("the server sent an invalid hello");
			giveUpOnSocket(current, "invalid hello");
			return;
		}
		if (typeof message.projectId === "string" && message.projectId !== projectId) {
			log.error(`the server greeted us for another project (${message.projectId})`);
			endConnection("closed", "protocol");
			return;
		}
		helloTimer = clearTimer(helloTimer);
		self = user;
		limits = asLimits(message.limits) ?? limits;
		const roleChanged = role !== nextRole;
		role = nextRole;
		lastFrameAt = clock.now();
		nextPingAt = lastFrameAt + timings.pingIntervalMs;
		setStatus("online");
		if (stopped || session !== current) return;
		armKeepAlive();
		stableTimer = clearTimer(stableTimer);
		stableTimer = clock.setTimeout(() => {
			stableTimer = null;
			attempt = 0;
		}, timings.stableAfterMs);
		if (roleChanged) emit(roleListeners, nextRole);
		if (stopped || session !== current) return;
		subscribeAll();
	}

	function onServerError(message: Record<string, unknown>): void {
		const code = typeof message.code === "string" ? message.code : "error";
		const text = typeof message.message === "string" ? message.message : "";
		lastErrorCode = code;
		log.warn(`server error: ${code} ${text}`);
		if (message.fatal !== true) return;
		switch (code) {
			case "unauthorized":
				expectEnd("unauthorized", code);
				return;
			case "banned":
			case "forbidden":
				expectEnd("kicked", code);
				return;
			case "not_found":
				expectEnd("deleted", code);
				return;
			default:
				expectEnd("closed", code);
		}
	}

	function onRoleMessage(message: Record<string, unknown>): void {
		const next = message.role;
		if (!isRole(next)) {
			noteMalformed("bad role message");
			return;
		}
		const previous = role;
		if (previous === next) return;
		role = next;
		emit(roleListeners, next);
		if (stopped || canWrite(previous) || !canWrite(next)) return;
		// Viewer -> editor: hand the server whatever it lacks (it dropped nothing, we simply never sent it).
		for (const entry of entries.values()) resendStateToServer(entry);
	}

	function resendStateToServer(entry: Entry): void {
		if (entry.closed || !entry.subscribed || entry.serverSv === null) return;
		try {
			const missing = Y.encodeStateAsUpdate(entry.ydoc, entry.serverSv);
			if (missing.byteLength > 2 && !sendSized(frameSyncUpdate(entry.docId, missing), entry.docId)) return;
			entry.sentStep2 = true;
			entry.serverSv = Y.encodeStateVector(entry.ydoc);
			send(frameSyncStep1(entry.docId, entry.ydoc));
			checkSynced(entry);
		} catch (error) {
			log.error(`could not send the local state of "${entry.docId}" after the role change`, error);
		}
	}

	function onRosterMessage(message: Record<string, unknown>): void {
		if (!Array.isArray(message.users)) {
			noteMalformed("bad roster");
			return;
		}
		const next: OnlineUser[] = [];
		for (const raw of message.users) {
			const user = asOnlineUser(raw);
			if (user) next.push(user);
		}
		roster = next;
		emit(rosterListeners, roster);
	}

	// --- connection life cycle ------------------------------------------------------------------------

	function armKeepAlive(): void {
		keepAliveTimer = clearTimer(keepAliveTimer);
		const due = Math.min(nextPingAt, lastFrameAt + timings.deadAfterMs);
		keepAliveTimer = clock.setTimeout(onKeepAlive, Math.max(0, due - clock.now()));
	}

	function onKeepAlive(): void {
		keepAliveTimer = null;
		const current = session;
		if (!current || status !== "online") return;
		const now = clock.now();
		if (now - lastFrameAt >= timings.deadAfterMs) {
			log.warn(`no data from the server for ${Math.round((now - lastFrameAt) / 1000)} s; reconnecting`);
			giveUpOnSocket(current, "silent server");
			return;
		}
		if (now >= nextPingAt) {
			send(frameControl({ t: "ping" }));
			nextPingAt = now + timings.pingIntervalMs;
		}
		armKeepAlive();
	}

	function detach(socket: WebSocketLike): void {
		// Keep (empty) handlers installed: an event emitter based WebSocket throws on an unhandled 'error'.
		socket.onopen = noop;
		socket.onmessage = noop;
		socket.onclose = noop;
		socket.onerror = noop;
	}

	function closeSocket(socket: WebSocketLike, code: number, reason: string): void {
		detach(socket);
		try {
			socket.close(code, reason);
		} catch (error) {
			log.debug("closing the socket failed", error);
		}
	}

	/** Forget the socket and everything tied to it. */
	function releaseConnection(): void {
		helloTimer = clearTimer(helloTimer);
		connectTimer = clearTimer(connectTimer);
		keepAliveTimer = clearTimer(keepAliveTimer);
		stableTimer = clearTimer(stableTimer);
		if (drainTimer !== null) pacing.clearTimeout(drainTimer);
		drainTimer = null;
		endTimer = clearTimer(endTimer);
		outbox = [];
		session = null;
		for (const entry of entries.values()) resetEntryConnection(entry);
		if (roster.length > 0) {
			roster = [];
			emit(rosterListeners, roster);
		}
	}

	/** The socket is unusable (silent, invalid hello, handshake timeout): drop it and reconnect with backoff. */
	function giveUpOnSocket(current: Session, reason: string): void {
		if (session !== current) return;
		closeSocket(current.socket, CLOSE_CLIENT_GAVE_UP, reason);
		onSocketGone(1006, reason);
	}

	function onSocketGone(code: number, reason: string): void {
		lastCloseCode = code;
		releaseConnection();
		if (stopped || terminal) return;
		if (announcedEnd) {
			finishAnnouncedEnd();
			return;
		}
		if (FATAL_CLOSE_CODES.has(code)) {
			endConnection(statusForCloseCode(code), reasonForCloseCode(code, reason));
			return;
		}
		setStatus("offline");
		if (stopped || terminal) return;
		scheduleReconnect(code === CLOSE_RATE_LIMITED ? 2 : 0);
	}

	function statusForCloseCode(code: number): ConnStatus {
		if (code === CLOSE_UNAUTHORIZED) return "unauthorized";
		if (code === CLOSE_NOT_FOUND) return "deleted";
		if (code === CLOSE_PROTOCOL) return "closed";
		return "kicked";
	}

	function reasonForCloseCode(code: number, reason: string): string {
		if (code === CLOSE_PROTOCOL) return "protocol";
		if (lastErrorCode) return lastErrorCode;
		if (code === CLOSE_UNAUTHORIZED) return "unauthorized";
		if (code === CLOSE_NOT_FOUND) return "deleted";
		return reason === "kicked" || reason === "banned" ? reason : "forbidden";
	}

	/** End this connection for good (or, for `unauthorized`, until `start()` is called again). */
	function endConnection(next: ConnStatus, reason: string): void {
		if (stopped) return;
		announcedEnd = null;
		const socket = session?.socket;
		if (socket) closeSocket(socket, 1000, reason);
		releaseConnection();
		closeReason = reason;
		terminal = next !== "unauthorized";
		if (next === "kicked" || next === "deleted") role = null;
		reconnectTimer = clearTimer(reconnectTimer);
		setStatus(next);
		if (next === "unauthorized") {
			try {
				options.onAuthFailure?.();
			} catch (error) {
				log.error("onAuthFailure failed", error);
			}
		}
	}

	function scheduleReconnect(floor: number): void {
		reconnectTimer = clearTimer(reconnectTimer);
		const delay = backoffMs(Math.max(attempt, floor), random);
		attempt++;
		reconnectTimer = clock.setTimeout(() => {
			reconnectTimer = null;
			connect();
		}, delay);
	}

	function connect(): void {
		if (stopped || terminal) return;
		reconnectTimer = clearTimer(reconnectTimer);
		if (!currentToken()) {
			log.warn("not signed in; the connection is not opened");
			endConnection("unauthorized", "unauthorized");
			return;
		}
		lastErrorCode = null;
		announcedEnd = null;
		closeReason = null;
		setStatus("connecting");
		if (stopped) return;
		let socket: WebSocketLike;
		try {
			socket = new options.webSocketCtor(url);
		} catch (error) {
			log.error("cannot create the WebSocket", error);
			setStatus("offline");
			scheduleReconnect(0);
			return;
		}
		try {
			socket.binaryType = "arraybuffer";
		} catch {
			// not every implementation allows it; frames are accepted in any binary form anyway
		}
		const current: Session = { socket, opened: false, queue: [], pumping: false };
		session = current;
		connectTimer = clock.setTimeout(() => {
			connectTimer = null;
			if (session === current && !current.opened) {
				log.warn("the server did not accept the connection in time");
				giveUpOnSocket(current, "connect timeout");
			}
		}, timings.connectTimeoutMs);
		socket.onopen = () => {
			if (session === current) onOpen(current);
		};
		socket.onmessage = (event: { data?: unknown }) => {
			if (session === current) onMessage(current, event?.data);
		};
		socket.onclose = (event: { code?: number; reason?: string }) => {
			if (session !== current) return;
			onSocketGone(typeof event?.code === "number" ? event.code : 1006, typeof event?.reason === "string" ? event.reason : "");
		};
		socket.onerror = (event: unknown) => {
			if (session === current) log.debug("socket error", describeEvent(event));
		};
	}

	function onOpen(current: Session): void {
		current.opened = true;
		connectTimer = clearTimer(connectTimer);
		const token = currentToken();
		if (!token) {
			endConnection("unauthorized", "unauthorized");
			return;
		}
		lastFrameAt = clock.now();
		const auth = frameControl({
			t: "auth",
			token,
			projectId,
			protocol: PROTOCOL_VERSION,
			...(options.clientName ? { client: options.clientName } : {}),
		});
		// The auth frame goes out directly; the pacing queue is for everything after hello.
		if (!rawSend(auth)) {
			giveUpOnSocket(current, "send failed");
			return;
		}
		helloTimer = clearTimer(helloTimer);
		helloTimer = clock.setTimeout(() => {
			helloTimer = null;
			if (session === current && status === "connecting") {
				log.warn("no hello from the server in time");
				giveUpOnSocket(current, "hello timeout");
			}
		}, timings.helloTimeoutMs);
	}

	function start(): void {
		if (stopped) {
			log.warn("start() ignored: the connection was stopped");
			return;
		}
		if (terminal) {
			log.warn(`start() ignored: the connection ended (${closeReason ?? status})`);
			return;
		}
		if (status === "connecting" || status === "online") return;
		if (status === "offline") {
			connect();
			return;
		}
		attempt = 0;
		connect();
	}

	function reconnectNow(): void {
		if (stopped || terminal || status !== "offline") return;
		connect();
	}

	// --- public API -----------------------------------------------------------------------------------

	function openDoc(docId: string): DocHandle {
		if (stopped) throw new Error("ProjectConnection is stopped");
		if (!DOC_ID_RE.test(docId)) throw new Error(`Invalid doc id: ${JSON.stringify(docId)}`);
		const existing = entries.get(docId);
		if (existing) return existing.handle;
		const entry = createEntry(docId);
		entries.set(docId, entry);
		if (status === "online") enqueueSubscribe(entry);
		return entry.handle;
	}

	/** Send the last coalesced edits, tell the others we left the doc and unsubscribe. */
	function farewell(entry: Entry): void {
		const pending = entry.pendingUpdates;
		entry.pendingUpdates = [];
		if (pending.length > 0 && entry.sentStep2 && canWrite(role)) {
			const merged = pending.length === 1 ? (pending[0] as Uint8Array) : Y.mergeUpdates(pending);
			sendSized(frameSyncUpdate(entry.docId, merged), entry.docId);
		}
		entry.awareness.setLocalState(null);
		if (entry.awarenessDirty) sendAwarenessNow(entry);
		send(frameUnsubscribe(entry.docId));
	}

	/**
	 * Detach an entry from the network and release its resources. Everything up to the store flush is synchronous, so a
	 * later `openDoc` of the same id queues its load behind this flush.
	 */
	function releaseEntry(entry: Entry, goodbye: boolean): Promise<boolean> {
		if (goodbye && entry.subscribed && status === "online") farewell(entry);
		entry.closed = true;
		entry.ydoc.off("update", entry.onUpdate);
		entry.awareness.off("update", entry.onAwarenessUpdate);
		if (entry.awarenessTimer !== null) pacing.clearTimeout(entry.awarenessTimer);
		entry.awarenessTimer = null;
		entry.pendingUpdates = [];
		entry.subscribed = false;
		entry.synced = false;
		settleWaiters(entry, false);
		entry.syncedListeners.clear();
		entry.awareness.destroy();
		return flushToStore(entry);
	}

	function closeDoc(docId: string): Promise<void> {
		const inProgress = closing.get(docId);
		if (inProgress) return inProgress;
		const entry = entries.get(docId);
		if (!entry) return Promise.resolve();
		entries.delete(docId);
		overCap.delete(entry);
		const done = releaseEntry(entry, true).then(noop);
		closing.set(docId, done);
		if (overCap.size > 0 && status === "online") {
			// a subscription slot was freed: let a doc that did not fit earlier have it
			const waiting = [...overCap];
			overCap.clear();
			for (const next of waiting) enqueueSubscribe(next);
		}
		void done.then(() => {
			if (closing.get(docId) === done) closing.delete(docId);
		});
		return done;
	}

	function stop(): Promise<void> {
		if (stopPromise) return stopPromise;
		stopped = true;
		terminal = true;
		reconnectTimer = clearTimer(reconnectTimer);
		const socket = session?.socket;
		if (socket) closeSocket(socket, 1000, "client stop");
		releaseConnection();
		setStatus("closed");
		const open = [...entries.values()];
		entries.clear();
		stopPromise = Promise.all([...open.map((entry) => releaseEntry(entry, false)), ...closing.values()]).then(() => {
			statusListeners.clear();
			roleListeners.clear();
			rosterListeners.clear();
			docErrorListeners.clear();
		});
		return stopPromise;
	}

	return {
		get projectId() {
			return projectId;
		},
		get status() {
			return status;
		},
		get role() {
			return role;
		},
		get self() {
			return self;
		},
		get roster() {
			return roster;
		},
		get limits() {
			return limits;
		},
		get url() {
			return url;
		},
		get closeReason() {
			return closeReason;
		},
		get lastCloseCode() {
			return lastCloseCode;
		},
		get reconnectAttempt() {
			return attempt;
		},
		get malformedFrames() {
			return malformedFrames;
		},
		openDoc,
		closeDoc,
		start,
		stop,
		reconnectNow,
		onStatus: (callback) => subscribeTo(statusListeners, callback),
		onRole: (callback) => subscribeTo(roleListeners, callback),
		onRoster: (callback) => subscribeTo(rosterListeners, callback),
		onDocError: (callback) => subscribeTo(docErrorListeners, callback),
	};
}

// --- validation of data from the server ---------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asPublicUser(value: unknown): PublicUser | null {
	if (!isRecord(value)) return null;
	if (typeof value.id !== "string" || value.id === "") return null;
	const user: PublicUser = {
		id: value.id,
		login: typeof value.login === "string" ? value.login : value.id,
		name: typeof value.name === "string" ? value.name : typeof value.login === "string" ? value.login : value.id,
		color: typeof value.color === "string" ? value.color : "#888888",
	};
	if (typeof value.avatarUrl === "string") user.avatarUrl = value.avatarUrl;
	if (value.guest === true) user.guest = true;
	return user;
}

function asOnlineUser(value: unknown): OnlineUser | null {
	const user = asPublicUser(value);
	if (!user || !isRecord(value) || !isRole(value.role)) return null;
	const connections = typeof value.connections === "number" && value.connections >= 0 ? value.connections : 1;
	return { ...user, role: value.role, connections };
}

function asLimits(value: unknown): Limits | null {
	if (!isRecord(value)) return null;
	const { maxBlobBytes, maxProjectBytes, maxMessageBytes, maxMembers } = value;
	if (
		typeof maxBlobBytes !== "number" ||
		typeof maxProjectBytes !== "number" ||
		typeof maxMessageBytes !== "number" ||
		typeof maxMembers !== "number"
	) {
		return null;
	}
	return { maxBlobBytes, maxProjectBytes, maxMessageBytes, maxMembers };
}

function describeEvent(event: unknown): string {
	if (isRecord(event)) {
		if (typeof event.message === "string") return event.message;
		const error = event.error;
		if (error instanceof Error) return error.message;
	}
	return "error";
}
