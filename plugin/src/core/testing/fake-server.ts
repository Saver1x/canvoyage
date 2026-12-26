// A small in-process fake of the Canvoyage server for tests: the WebSocket protocol of docs/PROTOCOL.md §3
// (auth, hello, subscribe, per-doc Y.Doc and awareness relay, viewer drop, roster, kick/ban/delete pushes) plus a
// programmable JSON/binary HTTP router. It is deliberately honest and small; the real server lives in server/.
// Awareness follows the real server's rules (client ids belong to the connection that introduced them, equal clocks are
// ignored, a leaving client is removed at clock + 1, `user.id` must be the authenticated id), so clients that break them
// fail here too.
// Test-only code: Node (ws, node:http), never bundled into the plugin. Erasable TypeScript only.
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import type { RawData } from "ws";
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import {
	CLOSE_FORBIDDEN,
	CLOSE_NOT_FOUND,
	CLOSE_PROTOCOL,
	CLOSE_UNAUTHORIZED,
	DOC_ID_RE,
	MSG_AWARENESS,
	MSG_CONTROL,
	MSG_SUBSCRIBE,
	MSG_SYNC,
	MSG_UNSUBSCRIBE,
	PROTOCOL_VERSION,
	canWrite,
	colorForId,
	decodeFrame,
	encodeFrame,
	frameAwareness,
	frameControl,
	frameSyncStep1,
	frameSyncUpdate,
	isRole,
	readAwarenessPayload,
	readControl,
} from "../../../../shared/protocol.ts";
import type { Limits, OnlineUser, PublicUser, Role, ServerControl } from "../../../../shared/protocol.ts";

// --- public types -----------------------------------------------------------------------------------

export type FakeAuthResult =
	| { ok: true; user: PublicUser; role: Role }
	| { ok: false; code: string; message: string; closeCode: number };

export interface FakeServerOptions {
	/** 0 (default) picks a free port. */
	port?: number;
	host?: string;
	/** Decide who a token belongs to. Default: tokens made by `fakeToken(login, role)`. */
	authenticate?: (token: string, projectId: string) => FakeAuthResult;
	limits?: Limits;
	/** Roster push debounce (the real server uses 200 ms). */
	rosterDebounceMs?: number;
	/** Close connections that do not authenticate within this time (the real server: 10 s). */
	authTimeoutMs?: number;
	/** Largest accepted frame; above it the socket is closed with 1009. */
	maxMessageBytes?: number;
	/** Rewrite the hello message before it is sent (tests for broken servers). */
	transformHello?: (hello: Record<string, unknown>) => Record<string, unknown>;
}

export type ReceivedKind =
	| "auth"
	| "ping"
	| "subscribe"
	| "unsubscribe"
	| "sync-step1"
	| "sync-step2"
	| "sync-update"
	| "awareness"
	| "control"
	| "invalid";

export interface ReceivedFrame {
	clientId: number;
	login: string | null;
	kind: ReceivedKind;
	docId: string;
	/** Parsed JSON for control frames. */
	control?: Record<string, unknown>;
	/** The frame was refused (viewer write, not subscribed, ...). */
	dropped?: string;
	at: number;
}

export interface FakeClient {
	readonly id: number;
	readonly projectId: string | null;
	readonly user: PublicUser | null;
	readonly role: Role | null;
	readonly authenticated: boolean;
	readonly subscriptions: ReadonlySet<string>;
	/** Send a frame to this client (subject to the mute/delay faults). */
	send(bytes: Uint8Array): void;
	/** Send a text frame (the protocol is binary only; for malformed-input tests). */
	sendText(text: string): void;
	sendControl(message: ServerControl | Record<string, unknown>): void;
	/** Close gracefully with a code. */
	close(code?: number, reason?: string): void;
	/** Drop the TCP connection without a closing handshake. */
	terminate(): void;
}

export interface RouteRequest {
	method: string;
	/** Path without the query string. */
	path: string;
	/** Path and query exactly as received. */
	url: string;
	query: URLSearchParams;
	params: Record<string, string>;
	/** Lower-case header names. */
	headers: Record<string, string>;
	body: Uint8Array;
	json<T = unknown>(): T;
	text(): string;
}

export interface RouteResponse {
	status?: number;
	headers?: Record<string, string>;
	json?: unknown;
	body?: Uint8Array | string;
	delayMs?: number;
	/** Reset the connection without answering (a network error for the client). */
	destroy?: boolean;
}

export type RouteHandler = (request: RouteRequest) => RouteResponse | Promise<RouteResponse> | void;

export interface ClosedConnection {
	clientId: number;
	login: string | null;
	code: number;
	reason: string;
}

export interface RecordedRequest {
	method: string;
	url: string;
	headers: Record<string, string>;
	body: Uint8Array;
}

export interface FakeServer {
	readonly port: number;
	/** `http://127.0.0.1:<port>` */
	readonly httpUrl: string;
	/** `ws://127.0.0.1:<port>/ws` */
	readonly wsUrl: string;
	readonly listening: boolean;
	/** Authenticated connections right now. */
	readonly clients: readonly FakeClient[];
	/** Every frame the server received, oldest first. */
	readonly frames: ReceivedFrame[];
	/** Every HTTP request the server received, oldest first. */
	readonly requests: RecordedRequest[];
	/** How every WebSocket ended (close code as seen by the server; 1006 for dropped connections), oldest first. */
	readonly closures: ClosedConnection[];
	/** Total number of accepted WebSocket upgrades since start. */
	readonly connectionCount: number;

	// state
	/** The server's copy of a doc (created on first use). Edits made on it are relayed to subscribers. */
	doc(projectId: string, docId: string): Y.Doc;
	hasDoc(projectId: string, docId: string): boolean;
	/** Awareness states currently held for a doc, by awareness client id. */
	awarenessStates(projectId: string, docId: string): Map<number, Record<string, unknown>>;
	subscribers(projectId: string, docId: string): FakeClient[];

	// HTTP
	/** Register a handler. `pattern` supports `:name` segments. Later registrations win. */
	route(method: string, pattern: string, handler: RouteHandler): void;
	clearRoutes(): void;

	// pushes and faults
	setRole(login: string, role: Role, projectId?: string): void;
	kick(login: string, projectId?: string): void;
	ban(login: string): void;
	deleteProject(projectId: string): void;
	/** Abruptly drop every WebSocket (clients see 1006). Returns how many were dropped. */
	dropConnections(): number;
	/** Close every WebSocket with a code. */
	closeConnections(code: number, reason?: string): number;
	/** While true the server sends nothing at all over WebSockets (the client sees a silent, dead socket). */
	setMuted(muted: boolean): void;
	/** Accept auth frames but never answer them (client hello timeout). */
	setSilentAuth(silent: boolean): void;
	/** Delay every outgoing WebSocket frame. */
	setDelay(ms: number): void;
	/** Make the next authentications fail with this result (null: back to normal). */
	failAuth(result: Extract<FakeAuthResult, { ok: false }> | null): void;
	/** Push a roster to everybody now (otherwise it follows connects and role changes). */
	pushRoster(projectId?: string): void;

	// life cycle
	/** Stop listening and terminate every socket; state is kept. */
	stop(): Promise<void>;
	/** Listen again on the same port. */
	start(): Promise<void>;
	/** `stop()` then `start()`. With `resetState` the docs are forgotten. */
	restart(options?: { resetState?: boolean }): Promise<void>;
	/** Final shutdown: sockets, listeners, timers, docs. */
	close(): Promise<void>;
}

// --- helpers for tests --------------------------------------------------------------------------------

export function fakeUser(login: string): PublicUser {
	const id = `dev:${login}`;
	return { id, login, name: login.charAt(0).toUpperCase() + login.slice(1), color: colorForId(id).color };
}

/** A token the default authenticator understands. */
export function fakeToken(login: string, role: Role = "editor"): string {
	return `fake.${login}.${role}`;
}

export const FAKE_LIMITS: Limits = {
	maxBlobBytes: 50 * 1024 * 1024,
	maxProjectBytes: 1024 * 1024 * 1024,
	maxMessageBytes: 8 * 1024 * 1024,
	maxMembers: 100,
};

function defaultAuthenticate(token: string): FakeAuthResult {
	const match = /^fake\.([a-z0-9_-]+)\.(owner|editor|viewer)$/.exec(token);
	if (!match) return { ok: false, code: "unauthorized", message: "Invalid token", closeCode: CLOSE_UNAUTHORIZED };
	return { ok: true, user: fakeUser(match[1] as string), role: match[2] as Role };
}

// --- internals --------------------------------------------------------------------------------------------

/** The relay's view of one awareness client (the real server keeps the same small store instead of an Awareness). */
interface AwarenessRecord {
	clock: number;
	/** JSON text of the state. */
	state: string;
	owner: ClientState;
}

interface FakeDoc {
	ydoc: Y.Doc;
	subscribers: Set<ClientState>;
	awareness: Map<number, AwarenessRecord>;
}

interface FakeProject {
	docs: Map<string, FakeDoc>;
}

interface ClientState {
	id: number;
	ws: WebSocket;
	projectId: string | null;
	user: PublicUser | null;
	role: Role | null;
	authenticated: boolean;
	subscriptions: Set<string>;
	api: FakeClient;
	authTimer: ReturnType<typeof setTimeout> | null;
}

interface Route {
	method: string;
	segments: string[];
	handler: RouteHandler;
}

function toBytes(data: RawData): Uint8Array {
	if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function matchRoute(route: Route, method: string, path: string): Record<string, string> | null {
	if (route.method !== "*" && route.method !== method) return null;
	const parts = path.split("/");
	if (parts.length !== route.segments.length) return null;
	const params: Record<string, string> = {};
	for (let i = 0; i < parts.length; i++) {
		const want = route.segments[i] as string;
		const got = parts[i] as string;
		if (want.startsWith(":")) {
			try {
				params[want.slice(1)] = decodeURIComponent(got);
			} catch {
				return null;
			}
		} else if (want !== got) {
			return null;
		}
	}
	return params;
}

function readBody(req: IncomingMessage): Promise<Uint8Array> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
		req.on("error", reject);
	});
}

interface AwarenessEntry {
	clientId: number;
	clock: number;
	state: string;
}

const REMOVED = "null";
const MAX_AWARENESS_STATE_BYTES = 64 * 1024;

/**
 * Decode an awareness update (null when malformed). States above the size cap are skipped, as the real server does.
 * `claimed` maps a client id to the `user.id` its state names: a string, null for a `user` without a string id.
 */
function parseAwarenessEntries(update: Uint8Array): { entries: AwarenessEntry[]; claimed: Map<number, string | null> } | null {
	try {
		const decoder = decoding.createDecoder(update);
		const count = decoding.readVarUint(decoder);
		if (count > 64) return null;
		const entries: AwarenessEntry[] = [];
		const claimed = new Map<number, string | null>();
		for (let i = 0; i < count; i++) {
			const clientId = decoding.readVarUint(decoder);
			const clock = decoding.readVarUint(decoder);
			const state = decoding.readVarString(decoder);
			if (Buffer.byteLength(state, "utf8") > MAX_AWARENESS_STATE_BYTES) continue;
			const parsed: unknown = JSON.parse(state);
			if (parsed === null) {
				entries.push({ clientId, clock, state: REMOVED });
				continue;
			}
			if (typeof parsed !== "object" || Array.isArray(parsed)) return null;
			entries.push({ clientId, clock, state });
			const record = parsed as Record<string, unknown>;
			if (Object.prototype.hasOwnProperty.call(record, "user")) {
				const user = record.user;
				const id = typeof user === "object" && user !== null && !Array.isArray(user) ? (user as Record<string, unknown>).id : undefined;
				claimed.set(clientId, typeof id === "string" ? id : null);
			}
		}
		return decoding.hasContent(decoder) ? null : { entries, claimed };
	} catch {
		return null;
	}
}

function encodeAwarenessEntries(entries: readonly AwarenessEntry[]): Uint8Array {
	const encoder = encoding.createEncoder();
	encoding.writeVarUint(encoder, entries.length);
	for (const entry of entries) {
		encoding.writeVarUint(encoder, entry.clientId);
		encoding.writeVarUint(encoder, entry.clock);
		encoding.writeVarString(encoder, entry.state);
	}
	return encoding.toUint8Array(encoder);
}

export async function startFakeServer(options: FakeServerOptions = {}): Promise<FakeServer> {
	const host = options.host ?? "127.0.0.1";
	const authenticate = options.authenticate ?? defaultAuthenticate;
	const limits = options.limits ?? FAKE_LIMITS;
	const rosterDebounceMs = options.rosterDebounceMs ?? 10;
	const authTimeoutMs = options.authTimeoutMs ?? 10_000;
	const maxMessageBytes = options.maxMessageBytes ?? limits.maxMessageBytes;

	const projects = new Map<string, FakeProject>();
	const clients = new Map<number, ClientState>();
	const sockets = new Set<Socket>();
	const routes: Route[] = [];
	const frames: ReceivedFrame[] = [];
	const requests: RecordedRequest[] = [];
	const closures: ClosedConnection[] = [];
	const bannedUsers = new Set<string>();
	const deletedProjects = new Set<string>();
	const rosterTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const delayTimers = new Set<ReturnType<typeof setTimeout>>();

	let nextClientId = 1;
	let connectionCount = 0;
	let muted = false;
	let silentAuth = false;
	let delayMs = 0;
	let forcedAuthFailure: Extract<FakeAuthResult, { ok: false }> | null = null;
	let httpServer: Server | null = null;
	let wss: WebSocketServer | null = null;
	let port = options.port ?? 0;
	let closed = false;

	// --- docs ---------------------------------------------------------------------------------------

	function getProject(projectId: string): FakeProject {
		let project = projects.get(projectId);
		if (!project) {
			project = { docs: new Map() };
			projects.set(projectId, project);
		}
		return project;
	}

	function getDoc(projectId: string, docId: string): FakeDoc {
		const project = getProject(projectId);
		let doc = project.docs.get(docId);
		if (doc) return doc;
		const ydoc = new Y.Doc();
		const created: FakeDoc = { ydoc, subscribers: new Set(), awareness: new Map() };
		ydoc.on("update", (update: Uint8Array, origin: unknown) => {
			const bytes = frameSyncUpdate(docId, update);
			for (const subscriber of created.subscribers) if (subscriber !== origin) sendRaw(subscriber, bytes);
		});
		project.docs.set(docId, created);
		return created;
	}

	function broadcastAwareness(doc: FakeDoc, docId: string, entries: readonly AwarenessEntry[], except: ClientState | null): void {
		if (entries.length === 0) return;
		const bytes = frameAwareness(docId, encodeAwarenessEntries(entries));
		for (const subscriber of doc.subscribers) if (subscriber !== except) sendRaw(subscriber, bytes);
	}

	/**
	 * Same rules as the real server: a client id belongs to the connection that introduced it (a second connection of the
	 * same user may take it over); an update with a clock not newer than the stored one is ignored; removal wins at an
	 * equal clock.
	 */
	function applyAwareness(doc: FakeDoc, client: ClientState, entries: readonly AwarenessEntry[]): { relay: AwarenessEntry[]; rejected: number } {
		const relay: AwarenessEntry[] = [];
		let rejected = 0;
		for (const entry of entries) {
			const removal = entry.state === REMOVED;
			const existing = doc.awareness.get(entry.clientId);
			if (existing && existing.owner !== client) {
				if (existing.owner.user?.id !== client.user?.id) {
					rejected++;
					continue;
				}
				existing.owner = client;
			}
			const current = doc.awareness.get(entry.clientId);
			if (!current) {
				if (removal) continue;
				doc.awareness.set(entry.clientId, { clock: entry.clock, state: entry.state, owner: client });
				relay.push(entry);
				continue;
			}
			if (entry.clock < current.clock || (entry.clock === current.clock && !removal)) continue;
			if (removal) doc.awareness.delete(entry.clientId);
			else {
				current.clock = entry.clock;
				current.state = entry.state;
			}
			relay.push(entry);
		}
		return { relay, rejected };
	}

	/** Forget what a connection introduced and tell the others (the removal carries clock + 1, like the real server). */
	function dropAwareness(client: ClientState, docId: string, doc: FakeDoc): void {
		const removals: AwarenessEntry[] = [];
		for (const [clientId, record] of [...doc.awareness]) {
			if (record.owner !== client) continue;
			doc.awareness.delete(clientId);
			removals.push({ clientId, clock: record.clock + 1, state: REMOVED });
		}
		broadcastAwareness(doc, docId, removals, null);
	}

	function leaveDoc(client: ClientState, docId: string): void {
		client.subscriptions.delete(docId);
		if (!client.projectId) return;
		const doc = projects.get(client.projectId)?.docs.get(docId);
		if (!doc) return;
		doc.subscribers.delete(client);
		dropAwareness(client, docId, doc);
	}

	// --- sending ------------------------------------------------------------------------------------

	function sendRaw(client: ClientState, bytes: Uint8Array): void {
		if (muted) return;
		const write = () => {
			if (client.ws.readyState === WebSocket.OPEN) client.ws.send(bytes);
		};
		if (delayMs <= 0) {
			write();
			return;
		}
		const timer = setTimeout(() => {
			delayTimers.delete(timer);
			write();
		}, delayMs);
		delayTimers.add(timer);
	}

	function sendControl(client: ClientState, message: ServerControl | Record<string, unknown>): void {
		sendRaw(client, frameControl(message as ServerControl));
	}

	function makeApi(client: ClientState): FakeClient {
		return {
			get id() {
				return client.id;
			},
			get projectId() {
				return client.projectId;
			},
			get user() {
				return client.user;
			},
			get role() {
				return client.role;
			},
			get authenticated() {
				return client.authenticated;
			},
			get subscriptions() {
				return client.subscriptions;
			},
			send: (bytes) => sendRaw(client, bytes),
			sendText: (text) => {
				if (!muted && client.ws.readyState === WebSocket.OPEN) client.ws.send(text);
			},
			sendControl: (message) => sendControl(client, message),
			close: (code, reason) => client.ws.close(code ?? 1000, reason),
			terminate: () => client.ws.terminate(),
		};
	}

	// --- roster -------------------------------------------------------------------------------------

	function rosterOf(projectId: string): OnlineUser[] {
		const byUser = new Map<string, OnlineUser>();
		for (const client of clients.values()) {
			if (!client.authenticated || client.projectId !== projectId || !client.user || !client.role) continue;
			const existing = byUser.get(client.user.id);
			if (existing) existing.connections++;
			else byUser.set(client.user.id, { ...client.user, role: client.role, connections: 1 });
		}
		return [...byUser.values()];
	}

	function pushRoster(projectId: string): void {
		const users = rosterOf(projectId);
		for (const client of clients.values()) {
			if (client.authenticated && client.projectId === projectId) sendControl(client, { t: "online", users });
		}
	}

	function scheduleRoster(projectId: string): void {
		if (rosterTimers.has(projectId)) return;
		const timer = setTimeout(() => {
			rosterTimers.delete(projectId);
			pushRoster(projectId);
		}, rosterDebounceMs);
		rosterTimers.set(projectId, timer);
	}

	// --- WebSocket protocol -------------------------------------------------------------------------

	function record(client: ClientState, kind: ReceivedKind, docId: string, extra: Partial<ReceivedFrame> = {}): ReceivedFrame {
		const entry: ReceivedFrame = { clientId: client.id, login: client.user?.login ?? null, kind, docId, at: Date.now(), ...extra };
		frames.push(entry);
		return entry;
	}

	function refuse(client: ClientState, code: string, message: string, closeCode: number): void {
		sendControl(client, { t: "error", code, message, fatal: true });
		client.ws.close(closeCode, code);
	}

	function handleAuth(client: ClientState, message: Record<string, unknown>): void {
		record(client, "auth", "", { control: { ...message, token: "<redacted>" } });
		if (silentAuth) return;
		if (client.authTimer) clearTimeout(client.authTimer);
		client.authTimer = null;
		const projectId = typeof message.projectId === "string" ? message.projectId : "";
		const token = typeof message.token === "string" ? message.token : "";
		if (message.protocol !== PROTOCOL_VERSION) {
			refuse(client, "protocol", "Unsupported protocol version", CLOSE_PROTOCOL);
			return;
		}
		if (forcedAuthFailure) {
			refuse(client, forcedAuthFailure.code, forcedAuthFailure.message, forcedAuthFailure.closeCode);
			return;
		}
		const result = authenticate(token, projectId);
		if (!result.ok) {
			refuse(client, result.code, result.message, result.closeCode);
			return;
		}
		if (bannedUsers.has(result.user.login)) {
			refuse(client, "banned", "This account is banned", CLOSE_FORBIDDEN);
			return;
		}
		if (deletedProjects.has(projectId)) {
			refuse(client, "not_found", "Project not found", CLOSE_NOT_FOUND);
			return;
		}
		client.projectId = projectId;
		client.user = result.user;
		client.role = result.role;
		client.authenticated = true;
		const hello = { t: "hello", user: result.user, role: result.role, projectId, serverTime: Date.now(), limits };
		sendControl(client, options.transformHello ? options.transformHello(hello) : hello);
		scheduleRoster(projectId);
	}

	function handleSubscribe(client: ClientState, docId: string): void {
		if (!client.projectId || !DOC_ID_RE.test(docId)) return;
		const doc = getDoc(client.projectId, docId);
		client.subscriptions.add(docId);
		doc.subscribers.add(client);
		sendRaw(client, frameSyncStep1(docId, doc.ydoc));
		const states = [...doc.awareness].map(([clientId, record]): AwarenessEntry => ({ clientId, clock: record.clock, state: record.state }));
		if (states.length > 0) sendRaw(client, frameAwareness(docId, encodeAwarenessEntries(states)));
	}

	function handleSync(client: ClientState, docId: string, decoder: decoding.Decoder): void {
		const doc = client.projectId ? projects.get(client.projectId)?.docs.get(docId) : undefined;
		const type = decoding.readVarUint(decoder);
		const kind: ReceivedKind = type === 0 ? "sync-step1" : type === 1 ? "sync-step2" : "sync-update";
		if (!doc || !client.subscriptions.has(docId)) {
			record(client, kind, docId, { dropped: "not subscribed" });
			return;
		}
		if (type === syncProtocol.messageYjsSyncStep1) {
			record(client, kind, docId);
			const stateVector = decoding.readVarUint8Array(decoder);
			sendRaw(client, encodeFrame(MSG_SYNC, docId, (enc) => syncProtocol.writeSyncStep2(enc, doc.ydoc, stateVector)));
			return;
		}
		if (!canWrite(client.role)) {
			record(client, kind, docId, { dropped: "viewer" });
			sendControl(client, { t: "doc-error", docId, code: "forbidden", message: "Viewers cannot change documents" });
			return;
		}
		record(client, kind, docId);
		try {
			Y.applyUpdate(doc.ydoc, decoding.readVarUint8Array(decoder), client);
		} catch {
			sendControl(client, { t: "doc-error", docId, code: "bad_request", message: "Malformed update" });
		}
	}

	function handleAwareness(client: ClientState, docId: string, decoder: decoding.Decoder): void {
		const doc = client.projectId ? projects.get(client.projectId)?.docs.get(docId) : undefined;
		if (!doc || !client.subscriptions.has(docId)) {
			record(client, "awareness", docId, { dropped: "not subscribed" });
			return;
		}
		const payload = readAwarenessPayload(decoder);
		const parsed = payload ? parseAwarenessEntries(payload) : null;
		if (!parsed) {
			record(client, "awareness", docId, { dropped: "malformed" });
			sendControl(client, { t: "doc-error", docId, code: "bad_request", message: "malformed awareness message" });
			return;
		}
		// A state may only name the authenticated user (the real server refuses anything else).
		const accepted = parsed.entries.filter((entry) => {
			const claimed = parsed.claimed.get(entry.clientId);
			return claimed === undefined || claimed === client.user?.id;
		});
		const spoofed = parsed.entries.length - accepted.length;
		const result = applyAwareness(doc, client, accepted);
		if (spoofed > 0) {
			record(client, "awareness", docId, { dropped: "names another user" });
			sendControl(client, { t: "doc-error", docId, code: "forbidden", message: "awareness state names a different user" });
		} else if (result.rejected > 0) {
			record(client, "awareness", docId, { dropped: "foreign client id" });
			sendControl(client, { t: "doc-error", docId, code: "forbidden", message: "awareness client id is not yours" });
		} else {
			record(client, "awareness", docId);
		}
		broadcastAwareness(doc, docId, result.relay, client);
	}

	function handleMessage(client: ClientState, data: RawData, isBinary: boolean): void {
		const frame = isBinary ? decodeFrame(toBytes(data)) : null;
		if (!client.authenticated) {
			// Anything but a well-formed auth frame before authentication ends the connection (PROTOCOL §3).
			if (frame && frame.type === MSG_CONTROL) {
				const control = readControl(frame.decoder);
				if (control && control.t === "auth") {
					handleAuth(client, control);
					return;
				}
			}
			record(client, "invalid", frame?.docId ?? "", { dropped: "frame before auth" });
			client.ws.close(CLOSE_UNAUTHORIZED, "auth first");
			return;
		}
		if (!isBinary) {
			record(client, "invalid", "", { dropped: "text frame" });
			return;
		}
		if (!frame) {
			record(client, "invalid", "", { dropped: "undecodable" });
			return;
		}
		switch (frame.type) {
			case MSG_SUBSCRIBE:
				record(client, "subscribe", frame.docId);
				handleSubscribe(client, frame.docId);
				return;
			case MSG_UNSUBSCRIBE:
				record(client, "unsubscribe", frame.docId);
				leaveDoc(client, frame.docId);
				return;
			case MSG_SYNC:
				handleSync(client, frame.docId, frame.decoder);
				return;
			case MSG_AWARENESS:
				handleAwareness(client, frame.docId, frame.decoder);
				return;
			case MSG_CONTROL: {
				const control = readControl(frame.decoder);
				if (!control) {
					record(client, "invalid", "", { dropped: "bad control" });
					return;
				}
				if (control.t === "ping") {
					record(client, "ping", "");
					sendControl(client, { t: "pong" });
				} else {
					record(client, "control", "", { control });
				}
				return;
			}
			default:
		}
	}

	function onConnection(ws: WebSocket): void {
		connectionCount++;
		const state: ClientState = {
			id: nextClientId++,
			ws,
			projectId: null,
			user: null,
			role: null,
			authenticated: false,
			subscriptions: new Set(),
			api: undefined as unknown as FakeClient,
			authTimer: null,
		};
		state.api = makeApi(state);
		clients.set(state.id, state);
		state.authTimer = setTimeout(() => {
			if (!state.authenticated) ws.close(CLOSE_UNAUTHORIZED, "auth timeout");
		}, authTimeoutMs);
		ws.on("message", (data: RawData, isBinary: boolean) => {
			try {
				handleMessage(state, data, isBinary);
			} catch (error) {
				record(state, "invalid", "", { dropped: `server error: ${error instanceof Error ? error.message : String(error)}` });
			}
		});
		ws.on("error", () => {});
		ws.on("close", (code: number, reason: Buffer) => {
			closures.push({ clientId: state.id, login: state.user?.login ?? null, code, reason: reason.toString() });
			if (state.authTimer) clearTimeout(state.authTimer);
			clients.delete(state.id);
			for (const docId of [...state.subscriptions]) leaveDoc(state, docId);
			if (state.authenticated && state.projectId) scheduleRoster(state.projectId);
		});
	}

	// --- HTTP ---------------------------------------------------------------------------------------

	async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const body = await readBody(req);
		const headers: Record<string, string> = {};
		for (const [name, value] of Object.entries(req.headers)) {
			if (value !== undefined) headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
		}
		const url = req.url ?? "/";
		const parsed = new URL(url, "http://fake.invalid");
		const method = (req.method ?? "GET").toUpperCase();
		requests.push({ method, url, headers, body });
		let params: Record<string, string> | null = null;
		let handler: RouteHandler | null = null;
		for (let i = routes.length - 1; i >= 0; i--) {
			const route = routes[i] as Route;
			params = matchRoute(route, method, parsed.pathname);
			if (params) {
				handler = route.handler;
				break;
			}
		}
		let response: RouteResponse;
		if (!handler || !params) {
			response = { status: 404, json: { error: { code: "not_found", message: "No such route" } } };
		} else {
			const request: RouteRequest = {
				method,
				path: parsed.pathname,
				url,
				query: parsed.searchParams,
				params,
				headers,
				body,
				json: <T>() => JSON.parse(new TextDecoder().decode(body)) as T,
				text: () => new TextDecoder().decode(body),
			};
			try {
				response = (await handler(request)) ?? {};
			} catch (error) {
				response = { status: 500, json: { error: { code: "server_error", message: error instanceof Error ? error.message : "error" } } };
			}
		}
		if (response.delayMs) await new Promise((resolve) => setTimeout(resolve, response.delayMs));
		if (response.destroy) {
			req.socket.destroy();
			return;
		}
		const outHeaders: Record<string, string> = {};
		for (const [name, value] of Object.entries(response.headers ?? {})) outHeaders[name.toLowerCase()] = value;
		let payload: Uint8Array | string | undefined = response.body;
		if (response.json !== undefined) {
			payload = JSON.stringify(response.json);
			outHeaders["content-type"] ??= "application/json";
		}
		res.writeHead(response.status ?? 200, outHeaders);
		if (method === "HEAD" || payload === undefined) res.end();
		else res.end(typeof payload === "string" ? payload : Buffer.from(payload));
	}

	function listen(): Promise<void> {
		return new Promise((resolve, reject) => {
			const server = createServer((req, res) => {
				handleHttp(req, res).catch(() => {
					if (!res.headersSent) res.writeHead(500);
					res.end();
				});
			});
			const sockServer = new WebSocketServer({ noServer: true, maxPayload: maxMessageBytes });
			server.on("connection", (socket) => {
				sockets.add(socket);
				socket.on("close", () => sockets.delete(socket));
			});
			server.on("upgrade", (req, socket, head) => {
				const pathname = new URL(req.url ?? "/", "http://fake.invalid").pathname;
				if (pathname !== "/ws") {
					socket.destroy();
					return;
				}
				sockServer.handleUpgrade(req, socket, head, (ws) => onConnection(ws));
			});
			server.once("error", reject);
			server.listen(port, host, () => {
				server.off("error", reject);
				port = (server.address() as AddressInfo).port;
				httpServer = server;
				wss = sockServer;
				resolve();
			});
		});
	}

	async function shutdownListeners(): Promise<void> {
		const server = httpServer;
		const sockServer = wss;
		httpServer = null;
		wss = null;
		for (const client of clients.values()) client.ws.terminate();
		for (const timer of delayTimers) clearTimeout(timer);
		delayTimers.clear();
		for (const socket of sockets) socket.destroy();
		sockets.clear();
		sockServer?.close();
		if (server) {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			});
		}
	}

	function userClients(login: string, projectId?: string): ClientState[] {
		return [...clients.values()].filter(
			(client) => client.authenticated && client.user?.login === login && (!projectId || client.projectId === projectId),
		);
	}

	await listen();

	const server: FakeServer = {
		get port() {
			return port;
		},
		get httpUrl() {
			return `http://${host}:${port}`;
		},
		get wsUrl() {
			return `ws://${host}:${port}/ws`;
		},
		get listening() {
			return httpServer !== null;
		},
		get clients() {
			return [...clients.values()].filter((client) => client.authenticated).map((client) => client.api);
		},
		frames,
		requests,
		closures,
		get connectionCount() {
			return connectionCount;
		},

		doc: (projectId, docId) => getDoc(projectId, docId).ydoc,
		hasDoc: (projectId, docId) => projects.get(projectId)?.docs.has(docId) ?? false,
		awarenessStates: (projectId, docId) => {
			const doc = projects.get(projectId)?.docs.get(docId);
			const out = new Map<number, Record<string, unknown>>();
			if (!doc) return out;
			for (const [id, record] of doc.awareness) out.set(id, JSON.parse(record.state) as Record<string, unknown>);
			return out;
		},
		subscribers: (projectId, docId) => {
			const doc = projects.get(projectId)?.docs.get(docId);
			return doc ? [...doc.subscribers].map((client) => client.api) : [];
		},

		route(method, pattern, handler) {
			routes.push({ method: method.toUpperCase(), segments: pattern.split("/"), handler });
		},
		clearRoutes() {
			routes.length = 0;
			addDefaultRoutes();
		},

		setRole(login, role, projectId) {
			if (!isRole(role)) return;
			const affected = userClients(login, projectId);
			for (const client of affected) {
				client.role = role;
				sendControl(client, { t: "role", role });
			}
			for (const projectOfClient of new Set(affected.map((client) => client.projectId))) {
				if (projectOfClient) scheduleRoster(projectOfClient);
			}
		},
		kick(login, projectId) {
			for (const client of userClients(login, projectId)) {
				sendControl(client, { t: "kicked" });
				client.ws.close(CLOSE_FORBIDDEN, "kicked");
			}
		},
		ban(login) {
			bannedUsers.add(login);
			for (const client of userClients(login)) {
				sendControl(client, { t: "banned" });
				client.ws.close(CLOSE_FORBIDDEN, "banned");
			}
		},
		deleteProject(projectId) {
			deletedProjects.add(projectId);
			for (const client of [...clients.values()]) {
				if (!client.authenticated || client.projectId !== projectId) continue;
				sendControl(client, { t: "project-deleted" });
				client.ws.close(CLOSE_NOT_FOUND, "deleted");
			}
		},
		dropConnections() {
			const all = [...clients.values()];
			for (const client of all) client.ws.terminate();
			return all.length;
		},
		closeConnections(code, reason) {
			const all = [...clients.values()];
			for (const client of all) client.ws.close(code, reason);
			return all.length;
		},
		setMuted(value) {
			muted = value;
		},
		setSilentAuth(value) {
			silentAuth = value;
		},
		setDelay(ms) {
			delayMs = Math.max(0, ms);
		},
		failAuth(result) {
			forcedAuthFailure = result;
		},
		pushRoster(projectId) {
			if (projectId) pushRoster(projectId);
			else for (const id of new Set([...clients.values()].map((client) => client.projectId))) if (id) pushRoster(id);
		},

		async stop() {
			await shutdownListeners();
		},
		async start() {
			if (closed || httpServer) return;
			await listen();
		},
		async restart(restartOptions) {
			await shutdownListeners();
			if (restartOptions?.resetState) destroyDocs();
			await listen();
		},
		async close() {
			if (closed) return;
			closed = true;
			await shutdownListeners();
			for (const timer of rosterTimers.values()) clearTimeout(timer);
			rosterTimers.clear();
			destroyDocs();
		},
	};

	function destroyDocs(): void {
		for (const project of projects.values()) for (const doc of project.docs.values()) doc.ydoc.destroy();
		projects.clear();
	}

	function addDefaultRoutes(): void {
		routes.push({ method: "GET", segments: ["", "health"], handler: () => ({ json: { ok: true, version: "fake" } }) });
		routes.push({
			method: "GET",
			segments: ["", "api", "config"],
			handler: () => ({
				json: {
					name: "Canvoyage",
					protocol: PROTOCOL_VERSION,
					serverVersion: "fake",
					githubEnabled: false,
					devLogin: true,
					limits,
					publicUrl: `http://${host}:${port}`,
				},
			}),
		});
	}
	addDefaultRoutes();

	return server;
}
