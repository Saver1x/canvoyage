// A WebSocket test client that speaks the framing of docs/PROTOCOL.md §3 and behaves like a real y-websocket-style
// peer for documents (sync handshake, update forwarding, awareness), built on the real y-protocols code.
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import WebSocket from "ws";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import {
	MSG_AWARENESS,
	MSG_CONTROL,
	MSG_SYNC,
	decodeFrame,
	frameAwareness,
	frameControl,
	frameSubscribe,
	frameSyncStep1,
	frameSyncUpdate,
	frameUnsubscribe,
	readAwarenessPayload,
	readControl,
	type ClientControl,
} from "../../../shared/protocol.ts";

/** The bytes of an awareness update with the given entries (state is JSON text; "null" removes the client). */
export function awarenessUpdate(entries: Array<{ clientId: number; clock: number; state: string }>): Uint8Array {
	const enc = encoding.createEncoder();
	encoding.writeVarUint(enc, entries.length);
	for (const e of entries) {
		encoding.writeVarUint(enc, e.clientId);
		encoding.writeVarUint(enc, e.clock);
		encoding.writeVarString(enc, e.state);
	}
	return encoding.toUint8Array(enc);
}

export interface ControlMessage {
	t: string;
	[key: string]: any;
}

type Matcher = string | ((message: ControlMessage) => boolean);

const matches = (matcher: Matcher, message: ControlMessage): boolean => (typeof matcher === "string" ? message.t === matcher : matcher(message));

export class SyncedDoc {
	readonly docId: string;
	readonly ydoc = new Y.Doc();
	readonly awareness: awarenessProtocol.Awareness;
	synced = false;
	/** Awareness frames received for this doc, decoded: [{clientId, clock, state}] per frame. */
	readonly awarenessFrames: Array<Array<{ clientId: number; clock: number; state: any }>> = [];
	private readonly client: WsClient;
	private sentStep1 = false;
	private readonly syncedWaiters: Array<() => void> = [];

	constructor(client: WsClient, docId: string) {
		this.client = client;
		this.docId = docId;
		this.awareness = new awarenessProtocol.Awareness(this.ydoc);
		// The library's housekeeping timer must never keep a failing test process alive.
		(this.awareness as unknown as { _checkInterval?: { unref?: () => void } })._checkInterval?.unref?.();
		this.awareness.setLocalState(null);
		this.ydoc.on("update", (update: Uint8Array, origin: unknown) => {
			if (origin !== this) client.sendRaw(frameSyncUpdate(docId, update));
		});
		this.awareness.on("update", (change: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
			if (origin !== "local") return;
			const changed = change.added.concat(change.updated, change.removed);
			client.sendRaw(frameAwareness(docId, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed)));
		});
	}

	get text(): Y.Text {
		return this.ydoc.getText("contents");
	}

	onSync(decoder: decoding.Decoder): void {
		const enc = encoding.createEncoder();
		encoding.writeVarUint(enc, MSG_SYNC);
		encoding.writeVarString(enc, this.docId);
		const headerLength = encoding.length(enc);
		const type = syncProtocol.readSyncMessage(decoder, enc, this.ydoc, this);
		if (encoding.length(enc) > headerLength) this.client.sendRaw(encoding.toUint8Array(enc));
		if (type === syncProtocol.messageYjsSyncStep1 && !this.sentStep1) {
			this.sentStep1 = true;
			this.client.sendRaw(frameSyncStep1(this.docId, this.ydoc));
		}
		if (type === syncProtocol.messageYjsSyncStep2 && !this.synced) {
			this.synced = true;
			for (const resolve of this.syncedWaiters.splice(0)) resolve();
		}
	}

	onAwareness(decoder: decoding.Decoder): void {
		const payload = readAwarenessPayload(decoder);
		if (!payload) return;
		const inner = decoding.createDecoder(payload);
		const count = decoding.readVarUint(inner);
		const frame: Array<{ clientId: number; clock: number; state: any }> = [];
		for (let i = 0; i < count; i++) {
			frame.push({ clientId: decoding.readVarUint(inner), clock: decoding.readVarUint(inner), state: JSON.parse(decoding.readVarString(inner)) });
		}
		this.awarenessFrames.push(frame);
		awarenessProtocol.applyAwarenessUpdate(this.awareness, payload, this);
	}

	whenSynced(timeoutMs = 4000): Promise<void> {
		if (this.synced) return Promise.resolve();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`document ${this.docId} did not sync in ${timeoutMs} ms`)), timeoutMs);
			this.syncedWaiters.push(() => {
				clearTimeout(timer);
				resolve();
			});
		});
	}

	/** Set this client's presence (the state carries the user as a real client would). */
	setPresence(state: Record<string, unknown>): void {
		this.awareness.setLocalState(state);
	}

	destroy(): void {
		this.awareness.destroy();
		this.ydoc.destroy();
	}
}

export class WsClient {
	readonly ws: WebSocket;
	readonly frames: Uint8Array[] = [];
	readonly controls: ControlMessage[] = [];
	readonly docs = new Map<string, SyncedDoc>();
	closed: { code: number; reason: string } | null = null;
	error: Error | null = null;
	private readonly waiters: Array<() => void> = [];

	private static readonly live = new Set<WsClient>();

	/** Terminate every client that is still around (called when a test server is cleaned up). */
	static terminateAll(): void {
		for (const client of [...WsClient.live]) client.terminate();
	}

	private constructor(ws: WebSocket) {
		this.ws = ws;
		WsClient.live.add(this);
		ws.on("close", () => WsClient.live.delete(this));
		ws.on("message", (data: Buffer, isBinary: boolean) => {
			if (!isBinary) return;
			this.onFrame(new Uint8Array(data));
		});
		ws.on("close", (code: number, reason: Buffer) => {
			this.closed = { code, reason: reason.toString("utf8") };
			this.wake();
		});
		ws.on("error", (err: Error) => {
			this.error = err;
			this.wake();
		});
	}

	/** Open a socket (without authenticating). */
	static connect(url: string, options: { headers?: Record<string, string>; maxPayload?: number } = {}): Promise<WsClient> {
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(url, { headers: options.headers, maxPayload: options.maxPayload ?? 64 * 1024 * 1024 });
			const client = new WsClient(ws);
			ws.once("open", () => resolve(client));
			ws.once("error", (err) => reject(err));
			ws.once("unexpected-response", (_req, res) => reject(Object.assign(new Error(`upgrade refused: HTTP ${res.statusCode}`), { statusCode: res.statusCode })));
		});
	}

	/** Open, authenticate and wait for `hello`. Throws when the server answers with an error or closes. */
	static async open(url: string, token: string, projectId: string): Promise<WsClient & { hello: ControlMessage }> {
		const client = await WsClient.connect(url);
		client.auth(token, projectId);
		const first = await client.waitForControl((m) => m.t === "hello" || m.t === "error");
		if (first.t !== "hello") {
			client.terminate();
			throw new Error(`authentication refused: ${JSON.stringify(first)}`);
		}
		return Object.assign(client, { hello: first });
	}

	private onFrame(bytes: Uint8Array): void {
		this.frames.push(bytes);
		const frame = decodeFrame(bytes);
		if (!frame) return;
		if (frame.type === MSG_CONTROL) {
			const control = readControl(frame.decoder, 1 << 24);
			if (control) this.controls.push(control as ControlMessage);
		} else if (frame.type === MSG_SYNC) {
			this.docs.get(frame.docId)?.onSync(frame.decoder);
		} else if (frame.type === MSG_AWARENESS) {
			this.docs.get(frame.docId)?.onAwareness(frame.decoder);
		}
		this.wake();
	}

	private wake(): void {
		for (const waiter of this.waiters.splice(0)) waiter();
	}

	sendRaw(bytes: Uint8Array | Buffer): void {
		if (this.ws.readyState === WebSocket.OPEN) this.ws.send(bytes);
	}

	sendControl(message: ClientControl | Record<string, unknown>): void {
		this.sendRaw(frameControl(message as ClientControl));
	}

	auth(token: string, projectId: string, protocol = 1): void {
		this.sendControl({ t: "auth", token, projectId, protocol, client: "test 1.0" });
	}

	subscribe(docId: string): void {
		this.sendRaw(frameSubscribe(docId));
	}

	unsubscribe(docId: string): void {
		this.sendRaw(frameUnsubscribe(docId));
	}

	/** Subscribe to a document and finish the sync handshake like a real client. */
	async openDoc(docId: string): Promise<SyncedDoc> {
		let doc = this.docs.get(docId);
		if (!doc) {
			doc = new SyncedDoc(this, docId);
			this.docs.set(docId, doc);
		}
		this.subscribe(docId);
		await doc.whenSynced();
		return doc;
	}

	/** Wait for the first not-yet-consumed control message that matches; it is removed from the queue. */
	waitForControl(matcher: Matcher, timeoutMs = 4000): Promise<ControlMessage> {
		return this.waitUntil(() => {
			const index = this.controls.findIndex((m) => matches(matcher, m));
			return index >= 0 ? this.controls.splice(index, 1)[0] : undefined;
		}, timeoutMs, `control ${typeof matcher === "string" ? matcher : "(predicate)"}`);
	}

	/** Control messages of a type received so far (not consumed). */
	all(t: string): ControlMessage[] {
		return this.controls.filter((m) => m.t === t);
	}

	waitForClose(timeoutMs = 4000): Promise<{ code: number; reason: string }> {
		return this.waitUntil(() => this.closed ?? undefined, timeoutMs, "close");
	}

	/** Wait until `check` returns a value (re-evaluated whenever something arrives). */
	waitUntil<T>(check: () => T | undefined, timeoutMs = 4000, what = "condition"): Promise<T> {
		return new Promise((resolve, reject) => {
			const done = check();
			if (done !== undefined) return resolve(done);
			const timer = setTimeout(() => {
				const idx = this.waiters.indexOf(retry);
				if (idx >= 0) this.waiters.splice(idx, 1);
				reject(new Error(`timed out waiting for ${what}; received controls: ${JSON.stringify(this.controls.map((m) => m.t))}, closed: ${JSON.stringify(this.closed)}`));
			}, timeoutMs);
			const retry = (): void => {
				const value = check();
				if (value !== undefined) {
					clearTimeout(timer);
					resolve(value);
				} else {
					this.waiters.push(retry);
				}
			};
			this.waiters.push(retry);
		});
	}

	/** A short pause for "nothing should happen" assertions. */
	static pause(ms: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	terminate(): void {
		for (const doc of this.docs.values()) doc.destroy();
		this.docs.clear();
		this.ws.terminate();
	}

	/** Kill the socket the way a dead network does: the server gets no goodbye frames at all. */
	drop(): void {
		this.ws.terminate();
		for (const doc of this.docs.values()) doc.destroy();
		this.docs.clear();
	}

	async close(): Promise<void> {
		for (const doc of this.docs.values()) doc.destroy();
		this.docs.clear();
		if (this.ws.readyState === WebSocket.CLOSED) return;
		const closed = this.closed ? Promise.resolve() : new Promise<void>((resolve) => this.ws.once("close", () => resolve()));
		if (this.ws.readyState === WebSocket.OPEN) this.ws.close(1000);
		await Promise.race([closed, WsClient.pause(1500)]);
		this.ws.terminate();
	}
}
