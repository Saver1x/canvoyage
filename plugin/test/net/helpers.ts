// Shared helpers for the network tests: a scripted HTTP transport, a `ws` adapter, polling and a connection harness.
import { WebSocket } from "ws";
import type { RawData } from "ws";
import * as Y from "yjs";
import { ManualClock, systemClock } from "../../src/core/clock.ts";
import { memoryLogger } from "../../src/core/log.ts";
import type { MemoryLogger } from "../../src/core/log.ts";
import { createProjectConnection } from "../../src/core/net/connection.ts";
import type {
	ConnectionTimings,
	ManagedProjectConnection,
	WebSocketCtor,
	WebSocketLike,
} from "../../src/core/net/connection.ts";
import { MemoryDocStore } from "../../src/core/store/memory-store.ts";
import { fakeToken, startFakeServer } from "../../src/core/testing/fake-server.ts";
import type { FakeServer, FakeServerOptions } from "../../src/core/testing/fake-server.ts";
import type { Clock, ConnStatus, DocStore, HttpRequest, HttpResponse, HttpTransport } from "../../src/core/types.ts";
import type { Role } from "../../../shared/protocol.ts";

// --- polling ----------------------------------------------------------------------------------------------

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll (with real timers) until `predicate` is truthy. Fails with `message` after `timeoutMs`. */
export async function waitFor(
	predicate: () => unknown,
	message = "condition",
	timeoutMs = 4000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (await predicate()) return;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`);
		await sleep(4);
	}
}

/** Let pending I/O callbacks and promise continuations run. */
export async function settle(ms = 30): Promise<void> {
	await sleep(ms);
}

/** A real clock that runs `divisor` times faster, so retry delays and keep-alives fit into a test. */
export function fastClock(divisor = 50): Clock {
	return {
		now: () => Date.now(),
		setTimeout: (fn, ms) => globalThis.setTimeout(fn, Math.max(0, ms / divisor)),
		clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
	};
}

/**
 * Drive a ManualClock until `promise` settles: whenever timers are pending, jump to the next one. Use for code that
 * waits on the clock (retry delays, request timeouts) while the rest of the test runs on real I/O.
 */
export async function runWithClock<T>(clock: ManualClock, promise: Promise<T>, maxSteps = 500): Promise<T> {
	let settled = false;
	void promise.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	for (let step = 0; step < maxSteps && !settled; step++) {
		await sleep(1);
		if (!settled && clock.pendingCount > 0) await clock.tick();
	}
	if (!settled) throw new Error("promise did not settle while the clock was driven");
	return promise;
}

// --- scripted HTTP transport ------------------------------------------------------------------------------

export function jsonResponse(status: number, value: unknown, headers: Record<string, string> = {}): HttpResponse {
	return {
		status,
		headers: { "content-type": "application/json", ...headers },
		body: new TextEncoder().encode(JSON.stringify(value)),
	};
}

export function textResponse(status: number, text: string, headers: Record<string, string> = {}): HttpResponse {
	return { status, headers: { "content-type": "text/html", ...headers }, body: new TextEncoder().encode(text) };
}

export function bytesResponse(status: number, bytes: Uint8Array, headers: Record<string, string> = {}): HttpResponse {
	return { status, headers: { "content-type": "application/octet-stream", ...headers }, body: bytes };
}

export function emptyResponse(status: number, headers: Record<string, string> = {}): HttpResponse {
	return { status, headers, body: new Uint8Array(0) };
}

export function errorBody(code: string, message = code): unknown {
	return { error: { code, message } };
}

export type TransportStep = HttpResponse | Error | ((request: HttpRequest) => HttpResponse | Promise<HttpResponse>);

export interface ScriptedTransport {
	transport: HttpTransport;
	calls: HttpRequest[];
	/** Queue more steps. */
	push(...steps: TransportStep[]): void;
	/** Steps not consumed yet. */
	remaining(): number;
}

/** A transport that answers with the queued steps in order; an unexpected extra request throws. */
export function scriptedTransport(...initial: TransportStep[]): ScriptedTransport {
	const queue = [...initial];
	const calls: HttpRequest[] = [];
	return {
		calls,
		push: (...steps) => {
			queue.push(...steps);
		},
		remaining: () => queue.length,
		transport: async (request) => {
			calls.push(request);
			const step = queue.shift();
			if (step === undefined) throw new Error(`unexpected HTTP request #${calls.length}: ${request.method} ${request.url}`);
			if (step instanceof Error) throw step;
			if (typeof step === "function") return step(request);
			return step;
		},
	};
}

export function bodyText(request: HttpRequest): string {
	if (typeof request.body === "string") return request.body;
	return request.body ? new TextDecoder().decode(request.body) : "";
}

// --- ws adapter -------------------------------------------------------------------------------------------

export class AdapterSocket implements WebSocketLike {
	binaryType = "arraybuffer";
	onopen: ((event: unknown) => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: { code: number; reason: string }) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	readonly url: string;
	readonly inner: WebSocket;
	/** Number of frames the connection sent through this socket. */
	sentFrames = 0;
	/** Number of frames delivered to the connection. */
	receivedFrames = 0;

	constructor(url: string) {
		this.url = url;
		this.inner = new WebSocket(url);
		this.inner.on("open", () => this.onopen?.({}));
		this.inner.on("message", (data: RawData, isBinary: boolean) => {
			this.receivedFrames++;
			this.onmessage?.({ data: isBinary ? toArrayBuffer(data) : data.toString() });
		});
		this.inner.on("close", (code: number, reason: Buffer) => this.onclose?.({ code, reason: reason.toString() }));
		this.inner.on("error", (error: Error) => this.onerror?.({ error, message: error.message }));
	}

	get readyState(): number {
		return this.inner.readyState;
	}

	send(data: Uint8Array): void {
		this.sentFrames++;
		this.inner.send(data);
	}

	close(code?: number, reason?: string): void {
		this.inner.close(code, reason);
	}
}

function toArrayBuffer(data: RawData): ArrayBuffer {
	const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
	return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

export interface WsAdapter {
	ctor: WebSocketCtor;
	sockets: AdapterSocket[];
	urls: string[];
}

/** A WebSocket constructor for the connection that records every socket it creates. */
export function createWsAdapter(): WsAdapter {
	const sockets: AdapterSocket[] = [];
	const urls: string[] = [];
	class Tracked extends AdapterSocket {
		constructor(url: string) {
			super(url);
			sockets.push(this);
			urls.push(url);
		}
	}
	return { ctor: Tracked, sockets, urls };
}

// --- connection harness -----------------------------------------------------------------------------------

export const PROJECT = "p_0123456789abcdef01234567";

export interface TestConnOptions {
	login?: string;
	role?: Role;
	projectId?: string;
	/** Override the token handed to the server (default: `fakeToken(login, role)`). */
	token?: () => string | null;
	store?: DocStore;
	storeKey?: string;
	clock?: Clock;
	timings?: Partial<ConnectionTimings>;
	clientName?: string;
	random?: () => number;
	onAuthFailure?: () => void;
	/** Do not call `start()`. */
	manualStart?: boolean;
}

export interface TestConn {
	conn: ManagedProjectConnection;
	store: DocStore;
	log: MemoryLogger;
	clock: Clock;
	adapter: WsAdapter;
	statuses: ConnStatus[];
	login: string;
}

/** Creates fake servers and connections and tears them all down. */
export class Harness {
	private servers: FakeServer[] = [];
	private conns: TestConn[] = [];

	async server(options?: FakeServerOptions): Promise<FakeServer> {
		const server = await startFakeServer(options);
		this.servers.push(server);
		return server;
	}

	connect(server: FakeServer, options: TestConnOptions = {}): TestConn {
		const login = options.login ?? "alice";
		const role = options.role ?? "editor";
		const log = memoryLogger();
		const adapter = createWsAdapter();
		const store = options.store ?? new MemoryDocStore();
		const clock = options.clock ?? systemClock;
		const statuses: ConnStatus[] = [];
		const conn = createProjectConnection({
			baseUrl: server.httpUrl,
			projectId: options.projectId ?? PROJECT,
			getToken: options.token ?? (() => fakeToken(login, role)),
			webSocketCtor: adapter.ctor,
			store,
			storeKey: options.storeKey ?? "srv/proj",
			clock,
			log,
			clientName: options.clientName ?? "canvoyage-test/1",
			onAuthFailure: options.onAuthFailure,
			random: options.random ?? (() => 0.5),
			timings: options.timings,
		});
		conn.onStatus((status) => statuses.push(status));
		const made: TestConn = { conn, store, log, clock, adapter, statuses, login };
		this.conns.push(made);
		if (!options.manualStart) conn.start();
		return made;
	}

	async dispose(): Promise<void> {
		for (const made of this.conns) await made.conn.stop();
		this.conns = [];
		for (const server of this.servers) await server.close();
		this.servers = [];
	}
}

export async function online(made: TestConn): Promise<void> {
	await waitFor(() => made.conn.status === "online", `${made.login} to be online (status: ${made.conn.status})`);
}

/** The `user` part of an awareness state. The server only accepts the authenticated user's own id there. */
export function presence(login: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { id: `dev:${login}`, name: login.charAt(0).toUpperCase() + login.slice(1), ...extra };
}

export function textOf(doc: Y.Doc, field = "contents"): string {
	return doc.getText(field).toString();
}

export { ManualClock };
