// In-memory multi-client network: simulated users share server-side Y.Docs through ProjectConnection objects that follow
// the contract of types.ts (SUBSCRIBE round trip, serverSynced, reconnect, roles, kick, awareness relay, optional DocStore persistence).
// Delivery goes through a scheduler, so tests can add latency (on the injected clock), hold messages and release them in any order.
import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import type { Clock, ConnStatus, DocHandle, DocStore, ProjectConnection, Unsub } from "../types.ts";
import { ORIGIN_REMOTE, ORIGIN_STORE } from "../types.ts";
import type { Limits, OnlineUser, PublicUser, Role } from "../../../../shared/protocol.ts";
import { canWrite } from "../../../../shared/protocol.ts";
import { yieldToEventLoop } from "./manual-clock.ts";

export const DEFAULT_LIMITS: Limits = {
	maxBlobBytes: 50 * 1024 * 1024,
	maxProjectBytes: 1024 * 1024 * 1024,
	maxMessageBytes: 8 * 1024 * 1024,
	maxMembers: 100,
};

export interface LoopbackClientOptions {
	/** Unique name of the simulated user's client, e.g. "alice". */
	client: string;
	projectId: string;
	user: PublicUser;
	/** Role the server grants (default "editor"). */
	role?: Role;
	store?: DocStore;
	/** Prefix of the doc keys in the store: `${storeKey}/${docId}` (default: the project id). */
	storeKey?: string;
	limits?: Limits;
}

export interface LoopbackConnection extends ProjectConnection {
	readonly client: string;
	/** Doc ids currently open on this client. */
	openDocIds(): string[];
}

export type ReleaseOrder = "fifo" | "reverse" | "shuffle";

export interface LoopbackNetwork {
	connect(options: LoopbackClientOptions): LoopbackConnection;
	/** Cut the network: status "offline", in-flight messages are lost, presence disappears. */
	disconnect(client: string): void;
	/** Reconnect after disconnect(): resubscribes every open doc (the SUBSCRIBE round trip merges both sides). */
	reconnect(client: string): void;
	setRole(client: string, role: Role): void;
	/** The role the server currently grants (what the client sees after its next hello). */
	currentRole(client: string): Role | null;
	kick(client: string): void;
	deleteProject(projectId: string): void;
	/** Delay (in clock milliseconds) of every message to and from a client; "*" sets the default. */
	setLatency(client: string, ms: number): void;
	/** Delay of the messages of one doc only (overrides the client's latency); null removes it. */
	setDocLatency(client: string, docId: string, ms: number | null): void;
	/** Keep messages of a client (both directions) until release(). */
	hold(client: string): void;
	release(client: string, order?: ReleaseOrder): void;
	/** The server's copy of a doc (null when nobody ever opened it). */
	serverDoc(projectId: string, docId: string): Y.Doc | null;
	/** Wait until every immediate (latency 0) message has been delivered. */
	flush(): Promise<void>;
	/** True when no immediate message is in flight and no handshake is pending. */
	readonly idle: boolean;
	readonly stats: { messages: number; updateBytes: number; dropped: number; docErrors: number };
	/** Stop every connection and release awareness resources. */
	destroy(): Promise<void>;
}

interface ServerDoc {
	ydoc: Y.Doc;
	awareness: Awareness;
	/** client name -> awareness client ids that connection introduced */
	subscribers: Map<string, Set<number>>;
}

interface ServerProject {
	docs: Map<string, ServerDoc>;
}

interface Slot {
	docId: string;
	ydoc: Y.Doc;
	awareness: Awareness;
	handle: DocHandle;
	loaded: boolean;
	subscribed: boolean;
	synced: boolean;
	closed: boolean;
	syncedCallbacks: Set<() => void>;
	waiters: Set<(ok: boolean) => void>;
	chain: Promise<void>;
	appended: number;
}

interface Held {
	epoch: number;
	fn: () => void;
}

interface ClientRec {
	options: LoopbackClientOptions;
	conn: LoopbackConnection;
	status: ConnStatus;
	role: Role | null;
	serverRole: Role;
	epoch: number;
	latency: number | null;
	docLatency: Map<string, number>;
	held: boolean;
	heldQueue: Held[];
	slots: Map<string, Slot>;
	wantOnline: boolean;
	limits: Limits | null;
	roster: OnlineUser[];
	onStatus: Set<(status: ConnStatus) => void>;
	onRole: Set<(role: Role) => void>;
	onRoster: Set<(roster: readonly OnlineUser[]) => void>;
	onDocError: Set<(docId: string, code: string, message: string) => void>;
}

function silenceAwarenessTimer(awareness: Awareness): void {
	// y-protocols starts a real setInterval for expiring states; tests must not leave timers behind.
	const holder = awareness as unknown as { _checkInterval?: unknown };
	if (holder._checkInterval !== undefined) clearInterval(holder._checkInterval as ReturnType<typeof setInterval>);
}

/** A sync step 2 with nothing in it (normal for a client that has nothing the server lacks). */
function isEmptyUpdate(update: Uint8Array): boolean {
	const decoded = Y.decodeUpdate(update);
	return decoded.structs.length === 0 && decoded.ds.clients.size === 0;
}

function shuffled<T>(items: T[], seed: number): T[] {
	const out = items.slice();
	let state = seed >>> 0 || 1;
	for (let i = out.length - 1; i > 0; i--) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		const j = state % (i + 1);
		[out[i], out[j]] = [out[j], out[i]];
	}
	return out;
}

export function createLoopbackNetwork(options: { clock: Clock }): LoopbackNetwork {
	const clock = options.clock;
	const clients = new Map<string, ClientRec>();
	const projects = new Map<string, ServerProject>();
	const stats = { messages: 0, updateBytes: 0, dropped: 0, docErrors: 0 };
	const delayed = new Set<unknown>();
	let inflight = 0;
	let defaultLatency = 0;
	let shuffleSeed = 1;

	function project(projectId: string): ServerProject {
		let p = projects.get(projectId);
		if (!p) {
			p = { docs: new Map() };
			projects.set(projectId, p);
		}
		return p;
	}

	function serverDocOf(projectId: string, docId: string): ServerDoc {
		const p = project(projectId);
		let d = p.docs.get(docId);
		if (!d) {
			const ydoc = new Y.Doc();
			const awareness = new Awareness(ydoc);
			silenceAwarenessTimer(awareness);
			d = { ydoc, awareness, subscribers: new Map() };
			p.docs.set(docId, d);
		}
		return d;
	}

	/** Deliver `fn` for traffic involving `name`; messages of an old connection epoch are dropped. */
	function schedule(rec: ClientRec, fn: () => void, docId?: string): void {
		const epoch = rec.epoch;
		const run = () => {
			if (rec.epoch !== epoch) {
				stats.dropped++;
				return;
			}
			stats.messages++;
			fn();
		};
		if (rec.held) {
			rec.heldQueue.push({ epoch, fn: run });
			return;
		}
		const delay = (docId === undefined ? undefined : rec.docLatency.get(docId)) ?? rec.latency ?? defaultLatency;
		if (delay > 0) {
			const handle = clock.setTimeout(() => {
				delayed.delete(handle);
				run();
			}, delay);
			delayed.add(handle);
			return;
		}
		inflight++;
		queueMicrotask(() => {
			try {
				run();
			} finally {
				inflight--;
			}
		});
	}

	function emitStatus(rec: ClientRec, status: ConnStatus): void {
		if (rec.status === status) return;
		rec.status = status;
		for (const cb of [...rec.onStatus]) cb(status);
	}

	function rosterOf(projectId: string): OnlineUser[] {
		const out: OnlineUser[] = [];
		for (const rec of clients.values()) {
			if (rec.options.projectId === projectId && rec.status === "online") out.push({ ...rec.options.user, role: rec.serverRole, connections: 1 });
		}
		return out;
	}

	function publishRoster(projectId: string): void {
		const roster = rosterOf(projectId);
		for (const rec of clients.values()) {
			if (rec.options.projectId !== projectId || rec.status !== "online") continue;
			schedule(rec, () => {
				rec.roster = roster;
				for (const cb of [...rec.onRoster]) cb(roster);
			});
		}
	}

	function docError(rec: ClientRec, docId: string, code: string, message: string): void {
		stats.docErrors++;
		schedule(rec, () => {
			for (const cb of [...rec.onDocError]) cb(docId, code, message);
		});
	}

	// ---- server side -------------------------------------------------------------------------

	function serverApplyUpdate(from: ClientRec, docId: string, update: Uint8Array): void {
		const sdoc = serverDocOf(from.options.projectId, docId);
		if (!sdoc.subscribers.has(from.options.client)) return;
		if (!canWrite(from.serverRole)) {
			docError(from, docId, "forbidden", "viewers cannot change documents");
			return;
		}
		stats.updateBytes += update.length;
		Y.applyUpdate(sdoc.ydoc, update, from.options.client);
		for (const name of sdoc.subscribers.keys()) {
			if (name === from.options.client) continue;
			const other = clients.get(name);
			if (!other || other.status !== "online") continue;
			schedule(
				other,
				() => {
					const slot = other.slots.get(docId);
					if (slot && slot.subscribed) Y.applyUpdate(slot.ydoc, update, ORIGIN_REMOTE);
				},
				docId,
			);
		}
	}

	function serverApplyAwareness(from: ClientRec, docId: string, update: Uint8Array): void {
		const sdoc = serverDocOf(from.options.projectId, docId);
		const mine = sdoc.subscribers.get(from.options.client);
		if (!mine) return;
		const before = new Set(sdoc.awareness.getStates().keys());
		applyAwarenessUpdate(sdoc.awareness, update, from.options.client);
		for (const id of sdoc.awareness.getStates().keys()) if (!before.has(id)) mine.add(id);
		for (const name of sdoc.subscribers.keys()) {
			if (name === from.options.client) continue;
			const other = clients.get(name);
			if (!other || other.status !== "online") continue;
			schedule(
				other,
				() => {
					const slot = other.slots.get(docId);
					if (slot && slot.subscribed) applyAwarenessUpdate(slot.awareness, update, "remote");
				},
				docId,
			);
		}
	}

	function serverDropSubscriber(rec: ClientRec, docId: string): void {
		const sdoc = projects.get(rec.options.projectId)?.docs.get(docId);
		const ids = sdoc?.subscribers.get(rec.options.client);
		if (!sdoc || !ids) return;
		sdoc.subscribers.delete(rec.options.client);
		const gone = [...ids].filter((id) => sdoc.awareness.getStates().has(id));
		if (gone.length === 0) return;
		removeAwarenessStates(sdoc.awareness, gone, "disconnect");
		const removal = encodeAwarenessUpdate(sdoc.awareness, gone);
		for (const name of sdoc.subscribers.keys()) {
			const other = clients.get(name);
			if (!other || other.status !== "online") continue;
			schedule(
				other,
				() => {
					const slot = other.slots.get(docId);
					if (slot && slot.subscribed) applyAwarenessUpdate(slot.awareness, removal, "remote");
				},
				docId,
			);
		}
	}

	// ---- client side -------------------------------------------------------------------------

	function subscribe(rec: ClientRec, slot: Slot): void {
		if (slot.subscribed || slot.closed || !slot.loaded || rec.status !== "online") return;
		slot.subscribed = true;
		const stateVector = Y.encodeStateVector(slot.ydoc);
		schedule(
			rec,
			() => {
				// -- arrives at the server
				const sdoc = serverDocOf(rec.options.projectId, slot.docId);
				sdoc.subscribers.set(rec.options.client, new Set());
				const diff = Y.encodeStateAsUpdate(sdoc.ydoc, stateVector);
				const serverVector = Y.encodeStateVector(sdoc.ydoc);
				const presence = encodeAwarenessUpdate(sdoc.awareness, [...sdoc.awareness.getStates().keys()]);
				schedule(
					rec,
					() => {
						// -- arrives at the client
						if (slot.closed) return;
						Y.applyUpdate(slot.ydoc, diff, ORIGIN_REMOTE);
						applyAwarenessUpdate(slot.awareness, presence, "remote");
						const back = Y.encodeStateAsUpdate(slot.ydoc, serverVector);
						const mine = encodeAwarenessUpdate(slot.awareness, [slot.ydoc.clientID]);
						slot.synced = true;
						for (const cb of [...slot.syncedCallbacks]) cb();
						for (const waiter of [...slot.waiters]) waiter(true);
						schedule(
							rec,
							() => {
								if (!isEmptyUpdate(back)) serverApplyUpdate(rec, slot.docId, back);
								serverApplyAwareness(rec, slot.docId, mine);
							},
							slot.docId,
						);
					},
					slot.docId,
				);
			},
			slot.docId,
		);
	}

	function goOnline(rec: ClientRec): void {
		if (!rec.wantOnline) return;
		emitStatus(rec, "connecting");
		schedule(rec, () => {
			if (!rec.wantOnline) return;
			const roleChanged = rec.role !== rec.serverRole;
			rec.role = rec.serverRole;
			rec.limits = rec.options.limits ?? DEFAULT_LIMITS;
			emitStatus(rec, "online");
			if (roleChanged) for (const cb of [...rec.onRole]) cb(rec.serverRole);
			publishRoster(rec.options.projectId);
			for (const slot of rec.slots.values()) subscribe(rec, slot);
		});
	}

	function goOffline(rec: ClientRec, status: ConnStatus): void {
		rec.epoch++;
		const wasOnline = rec.status === "online";
		for (const slot of rec.slots.values()) {
			slot.subscribed = false;
			slot.synced = false;
			for (const waiter of [...slot.waiters]) waiter(false);
			serverDropSubscriber(rec, slot.docId);
		}
		emitStatus(rec, status);
		if (wasOnline) publishRoster(rec.options.projectId);
	}

	function makeSlot(rec: ClientRec, docId: string): Slot {
		const ydoc = new Y.Doc();
		const awareness = new Awareness(ydoc);
		silenceAwarenessTimer(awareness);
		const store = rec.options.store;
		const key = `${rec.options.storeKey ?? rec.options.projectId}/${docId}`;
		const slot: Slot = {
			docId,
			ydoc,
			awareness,
			loaded: false,
			subscribed: false,
			synced: false,
			closed: false,
			syncedCallbacks: new Set(),
			waiters: new Set(),
			chain: Promise.resolve(),
			appended: 0,
			handle: null as unknown as DocHandle,
		};
		const localReady = (async () => {
			if (store) {
				try {
					for (const update of await store.getUpdates(key)) Y.applyUpdate(ydoc, update, ORIGIN_STORE);
				} catch {
					/* contract: failures start the doc empty */
				}
			}
			slot.loaded = true;
			subscribe(rec, slot);
		})();
		slot.handle = {
			docId,
			ydoc,
			awareness,
			localReady,
			get serverSynced() {
				return slot.synced;
			},
			whenServerSynced(timeoutMs = 5000) {
				if (slot.synced) return Promise.resolve(true);
				if (rec.status !== "online") return Promise.resolve(false);
				return new Promise<boolean>((resolve) => {
					let timer: unknown = null;
					const finish = (ok: boolean) => {
						slot.waiters.delete(finish);
						if (timer !== null) clock.clearTimeout(timer);
						resolve(ok);
					};
					slot.waiters.add(finish);
					timer = clock.setTimeout(() => finish(false), timeoutMs);
				});
			},
			onSynced(callback): Unsub {
				slot.syncedCallbacks.add(callback);
				return () => {
					slot.syncedCallbacks.delete(callback);
				};
			},
		};
		ydoc.on("update", (update: Uint8Array, origin: unknown) => {
			if (store && origin !== ORIGIN_STORE) {
				slot.chain = slot.chain.then(async () => {
					try {
						await store.appendUpdate(key, update);
						if (++slot.appended >= 200) {
							slot.appended = 0;
							await store.replace(key, Y.encodeStateAsUpdate(ydoc));
						}
					} catch {
						/* persistence problems must not break editing */
					}
				});
			}
			if (origin === ORIGIN_REMOTE || origin === ORIGIN_STORE) return;
			if (rec.status === "online" && slot.subscribed) schedule(rec, () => serverApplyUpdate(rec, docId, update), docId);
		});
		awareness.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
			if (origin === "remote") return;
			if (rec.status !== "online" || !slot.subscribed) return;
			const changed = [...added, ...updated, ...removed];
			if (changed.length === 0) return;
			const payload = encodeAwarenessUpdate(awareness, changed);
			schedule(rec, () => serverApplyAwareness(rec, docId, payload), docId);
		});
		return slot;
	}

	async function closeSlot(rec: ClientRec, slot: Slot): Promise<void> {
		if (slot.closed) return;
		slot.closed = true;
		rec.slots.delete(slot.docId);
		if (slot.subscribed) {
			schedule(rec, () => serverDropSubscriber(rec, slot.docId), slot.docId);
		}
		slot.subscribed = false;
		slot.synced = false;
		for (const waiter of [...slot.waiters]) waiter(false);
		await slot.chain;
		slot.awareness.destroy();
	}

	function makeConnection(rec: ClientRec): LoopbackConnection {
		const o = rec.options;
		const conn: LoopbackConnection = {
			client: o.client,
			projectId: o.projectId,
			get status() {
				return rec.status;
			},
			get role() {
				return rec.role;
			},
			self: o.user,
			get roster() {
				return rec.roster;
			},
			get limits() {
				return rec.limits;
			},
			openDoc(docId) {
				const existing = rec.slots.get(docId);
				if (existing) return existing.handle;
				const slot = makeSlot(rec, docId);
				rec.slots.set(docId, slot);
				return slot.handle;
			},
			async closeDoc(docId) {
				const slot = rec.slots.get(docId);
				if (slot) await closeSlot(rec, slot);
			},
			start() {
				if (rec.status === "closed" || rec.status === "kicked" || rec.status === "deleted" || rec.status === "unauthorized") return;
				if (rec.wantOnline) return;
				rec.wantOnline = true;
				goOnline(rec);
			},
			async stop() {
				rec.wantOnline = false;
				if (rec.status !== "closed") {
					goOffline(rec, "closed");
				}
				for (const slot of [...rec.slots.values()]) await closeSlot(rec, slot);
			},
			onStatus(callback) {
				rec.onStatus.add(callback);
				return () => {
					rec.onStatus.delete(callback);
				};
			},
			onRole(callback) {
				rec.onRole.add(callback);
				return () => {
					rec.onRole.delete(callback);
				};
			},
			onRoster(callback) {
				rec.onRoster.add(callback);
				return () => {
					rec.onRoster.delete(callback);
				};
			},
			onDocError(callback) {
				rec.onDocError.add(callback);
				return () => {
					rec.onDocError.delete(callback);
				};
			},
			openDocIds: () => [...rec.slots.keys()],
		};
		return conn;
	}

	function rec(name: string): ClientRec {
		const found = clients.get(name);
		if (!found) throw new Error(`loopback: unknown client ${name}`);
		return found;
	}

	const network: LoopbackNetwork = {
		connect(opts) {
			if (clients.has(opts.client)) throw new Error(`loopback: client ${opts.client} already exists`);
			const record: ClientRec = {
				options: opts,
				conn: null as unknown as LoopbackConnection,
				status: "idle",
				role: null,
				serverRole: opts.role ?? "editor",
				epoch: 0,
				latency: null,
				docLatency: new Map(),
				held: false,
				heldQueue: [],
				slots: new Map(),
				wantOnline: false,
				limits: null,
				roster: [],
				onStatus: new Set(),
				onRole: new Set(),
				onRoster: new Set(),
				onDocError: new Set(),
			};
			record.conn = makeConnection(record);
			clients.set(opts.client, record);
			project(opts.projectId);
			return record.conn;
		},
		disconnect(name) {
			const r = rec(name);
			if (r.status === "online" || r.status === "connecting") goOffline(r, "offline");
		},
		reconnect(name) {
			const r = rec(name);
			if (r.status === "offline" || r.status === "idle") {
				r.wantOnline = true;
				goOnline(r);
			}
		},
		setRole(name, role) {
			const r = rec(name);
			r.serverRole = role;
			publishRoster(r.options.projectId);
			if (r.status === "online") {
				schedule(r, () => {
					r.role = role;
					for (const cb of [...r.onRole]) cb(role);
				});
			}
		},
		currentRole(name) {
			return clients.get(name)?.serverRole ?? null;
		},
		kick(name) {
			const r = rec(name);
			r.wantOnline = false;
			if (r.status === "online" || r.status === "connecting" || r.status === "offline") goOffline(r, "kicked");
		},
		deleteProject(projectId) {
			for (const r of clients.values()) {
				if (r.options.projectId !== projectId) continue;
				r.wantOnline = false;
				goOffline(r, "deleted");
			}
		},
		setLatency(name, ms) {
			if (name === "*") {
				defaultLatency = ms;
				return;
			}
			rec(name).latency = ms;
		},
		setDocLatency(name, docId, ms) {
			if (ms === null) rec(name).docLatency.delete(docId);
			else rec(name).docLatency.set(docId, ms);
		},
		hold(name) {
			rec(name).held = true;
		},
		release(name, order = "fifo") {
			const r = rec(name);
			r.held = false;
			let queue = r.heldQueue;
			r.heldQueue = [];
			if (order === "reverse") queue = queue.reverse();
			else if (order === "shuffle") queue = shuffled(queue, shuffleSeed++);
			for (const item of queue) {
				if (item.epoch !== r.epoch) {
					stats.dropped++;
					continue;
				}
				inflight++;
				queueMicrotask(() => {
					try {
						item.fn();
					} finally {
						inflight--;
					}
				});
			}
		},
		serverDoc(projectId, docId) {
			return projects.get(projectId)?.docs.get(docId)?.ydoc ?? null;
		},
		async flush() {
			for (let i = 0; i < 2000; i++) {
				await yieldToEventLoop();
				if (inflight === 0) {
					await yieldToEventLoop();
					if (inflight === 0) return;
				}
			}
			throw new Error("loopback network did not settle");
		},
		get idle() {
			return inflight === 0;
		},
		stats,
		async destroy() {
			for (const r of clients.values()) await r.conn.stop();
			for (const handle of delayed) clock.clearTimeout(handle);
			delayed.clear();
			for (const p of projects.values()) {
				for (const d of p.docs.values()) d.awareness.destroy();
			}
		},
	};
	return network;
}
