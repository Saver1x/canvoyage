// The WebSocket hub: handshake, framing, subscriptions, permissions, live pushes (kick, ban, role, deletion) and the
// roster of who is online. Frames follow docs/PROTOCOL.md §3.
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import {
	CLOSE_FORBIDDEN,
	CLOSE_GOING_AWAY,
	CLOSE_NOT_FOUND,
	CLOSE_PROTOCOL,
	CLOSE_RATE_LIMITED,
	CLOSE_UNAUTHORIZED,
	DOC_ID_RE,
	MSG_AWARENESS,
	MSG_CONTROL,
	MSG_SUBSCRIBE,
	MSG_SYNC,
	MSG_UNSUBSCRIBE,
	PROJECT_ID_RE,
	PROTOCOL_VERSION,
	decodeFrame,
	readAwarenessPayload,
	readControl,
	type OnlineUser,
	type Role,
	type ServerControl,
} from "../../../shared/protocol.ts";
import type { App } from "../app.ts";
import { authenticateToken } from "../auth/session.ts";
import { ApiError } from "../errors.ts";
import { clientAddress, rateKey } from "../http/ip.ts";
import { getLiveProject, getMemberRole } from "../services/projects.ts";
import { getUserById, toPublicUser } from "../services/users.ts";
import { Conn } from "./conn.ts";

const MAX_AUTH_FRAME_BYTES = 65_536;
const CLOSE_PROTOCOL_ERROR = 1002;
const CLOSE_UNSUPPORTED_DATA = 1003;
const CLOSE_INTERNAL_ERROR = 1011;
const CLOSE_TRY_LATER = 1013;

export class Hub {
	private readonly app: App;
	private wss: WebSocketServer | null = null;
	private nextId = 1;
	private readonly conns = new Set<Conn>();
	private readonly byProject = new Map<string, Set<Conn>>();
	private readonly perIp = new Map<string, number>();
	private readonly detached = new WeakSet<Conn>();
	private readonly rosterTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private pingTimer: ReturnType<typeof setInterval> | null = null;
	private sweepTimer: ReturnType<typeof setInterval> | null = null;
	private closing = false;

	constructor(app: App) {
		this.app = app;
	}

	get connectionCount(): number {
		return this.conns.size;
	}

	/** Authenticated connections of a project. */
	connectionsOf(projectId: string): Conn[] {
		return [...(this.byProject.get(projectId) ?? [])].filter((c) => c.state === "ready");
	}

	// -----------------------------------------------------------------------------------------------------------
	// Starting and stopping

	start(): void {
		this.wss = new WebSocketServer({
			noServer: true,
			maxPayload: this.app.cfg.maxMessageBytes,
			perMessageDeflate: false,
			clientTracking: false,
		});
		const { wsPingIntervalMs } = this.app.tuning;
		this.pingTimer = setInterval(() => this.pingAll(), wsPingIntervalMs);
		this.pingTimer.unref();
		this.sweepTimer = setInterval(() => this.sweep(), Math.max(50, Math.floor(wsPingIntervalMs / 2)));
		this.sweepTimer.unref();
	}

	/** Close every connection with 1001 and wait (bounded) for them to go away. */
	async closeAll(graceMs: number): Promise<void> {
		this.closing = true;
		if (this.pingTimer) clearInterval(this.pingTimer);
		if (this.sweepTimer) clearInterval(this.sweepTimer);
		this.pingTimer = null;
		this.sweepTimer = null;
		for (const timer of this.rosterTimers.values()) clearTimeout(timer);
		this.rosterTimers.clear();
		const waiting: Array<Promise<void>> = [];
		for (const conn of [...this.conns]) {
			waiting.push(
				new Promise<void>((resolve) => {
					if (conn.ws.readyState === conn.ws.CLOSED) return resolve();
					conn.ws.once("close", () => resolve());
					this.closeConn(conn, CLOSE_GOING_AWAY, "server is restarting");
				}),
			);
		}
		const timer = setTimeout(() => {
			for (const conn of this.conns) conn.ws.terminate();
		}, graceMs);
		timer.unref();
		await Promise.all(waiting);
		clearTimeout(timer);
		this.wss?.close();
		this.wss = null;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Accepting connections

	/** Handle an HTTP upgrade request (only `GET /ws` is accepted). */
	handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
		socket.on("error", () => {});
		const path = (req.url ?? "").split("?")[0];
		if (path !== "/ws" || req.method !== "GET") return rejectUpgrade(socket, 404, "Not Found");
		if (this.closing || !this.wss) return rejectUpgrade(socket, 503, "Service Unavailable");
		const ip = clientAddress(req, this.app.cfg.trustProxy);
		const key = rateKey(ip);
		const { rateWsConnectPerMin, maxSockets, maxConnectionsPerIp } = this.app.tuning;
		const limit = this.app.limiter.take("wsConnect", key, rateWsConnectPerMin, rateWsConnectPerMin);
		if (!limit.ok) return rejectUpgrade(socket, 429, "Too Many Requests", { "Retry-After": String(limit.retryAfterSeconds) });
		if (this.conns.size >= maxSockets) return rejectUpgrade(socket, 503, "Service Unavailable");
		if ((this.perIp.get(key) ?? 0) >= maxConnectionsPerIp) return rejectUpgrade(socket, 429, "Too Many Requests", { "Retry-After": "10" });
		this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, ip, key));
	}

	private accept(ws: WebSocket, ip: string, ipKey: string): void {
		const now = this.app.clock.now();
		const conn = new Conn(this.nextId++, ws, ip, now, this.app.tuning.wsMessagesPerSecond);
		// Until a peer has signed in it may send only a small frame (its auth message): the library would otherwise buffer a whole
		// frame of up to maxMessageBytes (8 MiB by default) from anybody who merely opens a socket before it hands it to us.
		this.setPayloadLimit(ws, Math.min(this.app.cfg.maxMessageBytes, MAX_AUTH_FRAME_BYTES));
		this.conns.add(conn);
		this.perIp.set(ipKey, (this.perIp.get(ipKey) ?? 0) + 1);
		conn.authTimer = setTimeout(() => {
			if (conn.state === "pending") {
				this.closeConn(conn, CLOSE_UNAUTHORIZED, "authentication timed out", { t: "error", code: "unauthorized", message: "authentication timed out" });
			}
		}, this.app.tuning.authTimeoutMs);
		conn.authTimer.unref();
		ws.on("message", (data: RawData, isBinary: boolean) => this.onMessage(conn, data, isBinary));
		ws.on("pong", () => {
			conn.lastSeen = this.app.clock.now();
		});
		ws.on("error", () => {
			/* the close event follows and does the clean-up */
		});
		ws.on("close", () => {
			this.detach(conn);
			conn.state = "closed";
			if (conn.authTimer) clearTimeout(conn.authTimer);
			if (conn.killTimer) clearTimeout(conn.killTimer);
			this.conns.delete(conn);
			const remaining = (this.perIp.get(ipKey) ?? 1) - 1;
			if (remaining <= 0) this.perIp.delete(ipKey);
			else this.perIp.set(ipKey, remaining);
		});
	}

	// -----------------------------------------------------------------------------------------------------------
	// Incoming messages

	private onMessage(conn: Conn, data: RawData, isBinary: boolean): void {
		if (conn.state === "closed" || conn.state === "closing") return;
		try {
			const now = this.app.clock.now();
			conn.lastSeen = now;
			if (!isBinary) {
				this.closeConn(conn, CLOSE_UNSUPPORTED_DATA, "binary frames only");
				return;
			}
			const bytes = toBytes(data);
			// Presence frames are frequent and cheap to relay, so they count for less than document frames.
			const cost = conn.state === "ready" && bytes.byteLength > 0 && bytes[0] === MSG_AWARENESS ? this.app.tuning.awarenessMessageCost : 1;
			if (!this.takeMessageToken(conn, now, cost)) {
				this.closeConn(conn, CLOSE_RATE_LIMITED, "too many messages", { t: "error", code: "rate_limited", message: "too many messages" });
				return;
			}
			if (conn.state === "pending") {
				if (bytes.byteLength > MAX_AUTH_FRAME_BYTES) {
					this.closeConn(conn, CLOSE_UNAUTHORIZED, "authenticate first");
					return;
				}
				this.handleAuth(conn, bytes);
				return;
			}
			this.handleFrame(conn, bytes);
		} catch (err) {
			this.app.log.error("websocket handler failed", { err });
			this.closeConn(conn, CLOSE_INTERNAL_ERROR, "internal error");
		}
	}

	/**
	 * The `ws` library reads the frame size limit from its receiver. If that internal field is ever missing, nothing changes
	 * (the server-wide limit given at start keeps applying), so this can only tighten the limit, never break a connection.
	 */
	private setPayloadLimit(ws: WebSocket, bytes: number): void {
		const receiver = (ws as unknown as { _receiver?: { _maxPayload?: number } })._receiver;
		if (receiver && typeof receiver._maxPayload === "number") receiver._maxPayload = bytes;
	}

	private takeMessageToken(conn: Conn, now: number, cost: number): boolean {
		const rate = this.app.tuning.wsMessagesPerSecond;
		conn.tokens = Math.min(rate, conn.tokens + ((now - conn.tokensAt) * rate) / 1000);
		conn.tokensAt = now;
		if (conn.tokens < cost) return false;
		conn.tokens -= cost;
		return true;
	}

	private handleAuth(conn: Conn, bytes: Uint8Array): void {
		const frame = decodeFrame(bytes);
		const control = frame && frame.type === MSG_CONTROL ? readControl(frame.decoder, 8192) : null;
		if (!control || control.t !== "auth") {
			this.closeConn(conn, CLOSE_UNAUTHORIZED, "authenticate first", { t: "error", code: "unauthorized", message: "authenticate first" });
			return;
		}
		if (control.protocol !== PROTOCOL_VERSION) {
			this.closeConn(conn, CLOSE_PROTOCOL, "protocol version not supported", {
				t: "error",
				code: "protocol_mismatch",
				message: `this server speaks protocol ${PROTOCOL_VERSION}`,
			});
			return;
		}
		const token = control.token;
		const projectId = control.projectId;
		if (typeof token !== "string" || typeof projectId !== "string") {
			this.closeConn(conn, CLOSE_UNAUTHORIZED, "bad authentication message", { t: "error", code: "bad_request", message: "token and projectId are required" });
			return;
		}
		let auth;
		try {
			auth = authenticateToken(this.app, token);
		} catch (err) {
			if (err instanceof ApiError && err.code === "banned") {
				this.closeConn(conn, CLOSE_FORBIDDEN, "banned", { t: "error", code: "banned", message: "this account is banned" });
			} else {
				this.closeConn(conn, CLOSE_UNAUTHORIZED, "unauthorized", { t: "error", code: "unauthorized", message: "invalid or expired token" });
			}
			return;
		}
		const project = PROJECT_ID_RE.test(projectId) ? getLiveProject(this.app.db, projectId) : undefined;
		if (!project) {
			this.closeConn(conn, CLOSE_NOT_FOUND, "project not found", { t: "error", code: "not_found", message: "project not found" });
			return;
		}
		const role = getMemberRole(this.app.db, projectId, auth.user.id);
		if (!role || (auth.guestProject !== null && auth.guestProject !== projectId)) {
			this.closeConn(conn, CLOSE_FORBIDDEN, "not a member", { t: "error", code: "forbidden", message: "you are not a member of this project" });
			return;
		}
		if (conn.authTimer) clearTimeout(conn.authTimer);
		conn.authTimer = null;
		conn.userId = auth.user.id;
		conn.projectId = projectId;
		conn.role = role;
		conn.tokenExpiresAt = auth.claims.exp * 1000;
		conn.state = "ready";
		this.setPayloadLimit(conn.ws, this.app.cfg.maxMessageBytes);
		let set = this.byProject.get(projectId);
		if (!set) {
			set = new Set();
			this.byProject.set(projectId, set);
		}
		set.add(conn);
		const cfg = this.app.cfg;
		conn.control({
			t: "hello",
			user: toPublicUser(auth.user),
			role,
			projectId,
			serverTime: this.app.clock.now(),
			limits: { maxBlobBytes: cfg.maxBlobBytes, maxProjectBytes: cfg.maxProjectBytes, maxMessageBytes: cfg.maxMessageBytes, maxMembers: cfg.maxMembers },
		});
		this.scheduleRoster(projectId);
	}

	private handleFrame(conn: Conn, bytes: Uint8Array): void {
		const frame = decodeFrame(bytes);
		if (!frame) {
			this.closeConn(conn, CLOSE_PROTOCOL_ERROR, "malformed frame");
			return;
		}
		switch (frame.type) {
			case MSG_CONTROL: {
				const control = readControl(frame.decoder);
				if (!control) {
					this.closeConn(conn, CLOSE_PROTOCOL_ERROR, "malformed control message");
					return;
				}
				if (control.t === "ping") conn.control({ t: "pong" });
				return;
			}
			case MSG_SUBSCRIBE: {
				if (!DOC_ID_RE.test(frame.docId)) {
					conn.control({ t: "doc-error", docId: frame.docId.slice(0, 64), code: "bad_request", message: "invalid doc id" });
					return;
				}
				if (!conn.subs.has(frame.docId) && conn.subs.size >= this.app.tuning.maxSubscriptionsPerConn) {
					conn.control({ t: "doc-error", docId: frame.docId, code: "too_many_docs", message: "too many subscribed documents" });
					return;
				}
				this.app.docs.subscribe(conn, frame.docId);
				return;
			}
			case MSG_UNSUBSCRIBE:
				this.app.docs.unsubscribe(conn, frame.docId);
				return;
			case MSG_SYNC: {
				const doc = conn.subs.get(frame.docId);
				if (!doc) {
					conn.control({ t: "doc-error", docId: frame.docId, code: "not_subscribed", message: "subscribe to the document first" });
					return;
				}
				this.app.docs.handleSync(conn, doc, frame.decoder);
				return;
			}
			case MSG_AWARENESS: {
				const doc = conn.subs.get(frame.docId);
				if (!doc) {
					conn.control({ t: "doc-error", docId: frame.docId, code: "not_subscribed", message: "subscribe to the document first" });
					return;
				}
				this.app.docs.handleAwareness(conn, doc, readAwarenessPayload(frame.decoder));
				return;
			}
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Sending

	/** Send a frame, dropping consumers that cannot keep up (they reconnect and resync). */
	push(conn: Conn, frame: Uint8Array): void {
		if (!conn.send(frame)) return;
		if (conn.buffered > this.app.tuning.wsMaxBufferedBytes) {
			this.app.log.warn("disconnecting a slow websocket consumer", { project: conn.projectId });
			this.closeConn(conn, CLOSE_TRY_LATER, "too slow");
			conn.ws.terminate();
		}
	}

	closeConn(conn: Conn, code: number, reason: string, control?: ServerControl): void {
		if (conn.state === "closed" || conn.state === "closing") return;
		conn.state = "closing";
		if (control) conn.control(control);
		this.detach(conn);
		try {
			conn.ws.close(code, reason.slice(0, 100));
		} catch {
			conn.ws.terminate();
			return;
		}
		conn.killTimer = setTimeout(() => conn.ws.terminate(), 3000);
		conn.killTimer.unref();
	}

	/** Remove a connection from subscriptions and the roster (idempotent). */
	private detach(conn: Conn): void {
		if (this.detached.has(conn)) return;
		this.detached.add(conn);
		this.app.docs.unsubscribeAll(conn);
		if (conn.projectId) {
			const set = this.byProject.get(conn.projectId);
			if (set) {
				set.delete(conn);
				if (set.size === 0) this.byProject.delete(conn.projectId);
			}
			this.scheduleRoster(conn.projectId);
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Pushes from the API

	/** A member's role changed: tell their sockets (they stay connected; viewers just lose write access). */
	setRole(projectId: string, userId: string, role: Role): void {
		for (const conn of this.byProject.get(projectId) ?? []) {
			if (conn.userId !== userId || conn.state !== "ready") continue;
			conn.role = role;
			conn.control({ t: "role", role });
		}
		this.scheduleRoster(projectId);
	}

	kick(projectId: string, userId: string): void {
		for (const conn of [...(this.byProject.get(projectId) ?? [])]) {
			if (conn.userId === userId) this.closeConn(conn, CLOSE_FORBIDDEN, "removed from the project", { t: "kicked" });
		}
	}

	ban(userId: string): void {
		for (const conn of [...this.conns]) {
			if (conn.userId === userId) this.closeConn(conn, CLOSE_FORBIDDEN, "banned", { t: "banned" });
		}
	}

	/** A user's name or colour changed: refresh the rosters they appear in. */
	userChanged(userId: string): void {
		const projects = new Set<string>();
		for (const conn of this.conns) if (conn.userId === userId && conn.state === "ready") projects.add(conn.projectId);
		for (const projectId of projects) this.scheduleRoster(projectId);
	}

	/** All sessions of a user were revoked. */
	revoke(userId: string): void {
		for (const conn of [...this.conns]) {
			if (conn.userId === userId) {
				this.closeConn(conn, CLOSE_UNAUTHORIZED, "session revoked", { t: "error", code: "unauthorized", message: "this session was revoked" });
			}
		}
	}

	projectDeleted(projectId: string): void {
		for (const conn of [...(this.byProject.get(projectId) ?? [])]) {
			this.closeConn(conn, CLOSE_NOT_FOUND, "project deleted", { t: "project-deleted" });
		}
		this.app.docs.dropProject(projectId);
	}

	// -----------------------------------------------------------------------------------------------------------
	// Roster

	onlineUserIds(projectId: string): Set<string> {
		const ids = new Set<string>();
		for (const conn of this.byProject.get(projectId) ?? []) if (conn.state === "ready") ids.add(conn.userId);
		return ids;
	}

	onlineCount(projectId: string): number {
		return this.onlineUserIds(projectId).size;
	}

	/** Distinct users with a ready connection anywhere. */
	onlineUserCount(): number {
		const ids = new Set<string>();
		for (const conn of this.conns) if (conn.state === "ready") ids.add(conn.userId);
		return ids.size;
	}

	roster(projectId: string): OnlineUser[] {
		const grouped = new Map<string, { role: Role; connections: number }>();
		for (const conn of this.byProject.get(projectId) ?? []) {
			if (conn.state !== "ready") continue;
			const entry = grouped.get(conn.userId);
			if (entry) entry.connections++;
			else grouped.set(conn.userId, { role: conn.role, connections: 1 });
		}
		const users: OnlineUser[] = [];
		for (const [userId, entry] of grouped) {
			const row = getUserById(this.app.db, userId);
			if (row) users.push({ ...toPublicUser(row), role: entry.role, connections: entry.connections });
		}
		return users.sort((a, b) => (a.login < b.login ? -1 : a.login > b.login ? 1 : 0));
	}

	/** Schedule a roster broadcast; bursts of changes within the debounce window produce one message. */
	scheduleRoster(projectId: string): void {
		if (this.rosterTimers.has(projectId) || this.closing) return;
		const timer = setTimeout(() => {
			this.rosterTimers.delete(projectId);
			this.broadcastRoster(projectId);
		}, this.app.tuning.onlineDebounceMs);
		timer.unref();
		this.rosterTimers.set(projectId, timer);
	}

	private broadcastRoster(projectId: string): void {
		const conns = this.connectionsOf(projectId);
		if (conns.length === 0) return;
		const message: ServerControl = { t: "online", users: this.roster(projectId) };
		for (const conn of conns) conn.control(message);
	}

	// -----------------------------------------------------------------------------------------------------------
	// Keepalive

	private pingAll(): void {
		for (const conn of this.conns) {
			if (conn.open) {
				try {
					conn.ws.ping();
				} catch {
					/* the connection is going away */
				}
			}
		}
	}

	/** Drop silent peers and connections whose token expired. Exposed so tests can drive it with a fake clock. */
	sweep(now = this.app.clock.now()): void {
		const dead = this.app.tuning.wsDeadAfterMs;
		for (const conn of [...this.conns]) {
			if (conn.state === "closed") continue;
			if (now - conn.lastSeen > dead) {
				conn.ws.terminate();
				continue;
			}
			if (conn.state === "ready" && conn.tokenExpiresAt > 0 && now >= conn.tokenExpiresAt) {
				this.closeConn(conn, CLOSE_UNAUTHORIZED, "session expired", { t: "error", code: "unauthorized", message: "the session expired" });
			}
		}
	}
}

function toBytes(data: RawData): Uint8Array {
	if (Array.isArray(data)) return Buffer.concat(data);
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	return data;
}

function rejectUpgrade(socket: Duplex, status: number, text: string, headers: Record<string, string> = {}): void {
	const extra = Object.entries(headers)
		.map(([k, v]) => `${k}: ${v}\r\n`)
		.join("");
	socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n${extra}\r\n`);
	socket.destroy();
}
