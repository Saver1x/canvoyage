import type { WebSocket } from "ws";
import { frameControl, type Role, type ServerControl } from "../../../shared/protocol.ts";
import type { ServerDoc } from "./docs.ts";

/** One authenticated (or still authenticating) WebSocket connection to a project. */
export class Conn {
	readonly id: number;
	readonly ws: WebSocket;
	readonly ip: string;
	state: "pending" | "ready" | "closing" | "closed" = "pending";
	userId = "";
	projectId = "";
	role: Role = "viewer";
	/** When the session token this connection authenticated with stops being valid. */
	tokenExpiresAt = 0;
	/** Documents this connection is subscribed to, by doc id. */
	readonly subs = new Map<string, ServerDoc>();
	lastSeen: number;
	/** Message-rate bucket. */
	tokens: number;
	tokensAt: number;
	/** Budget for sync step 1 requests (each may make the server encode a whole document). */
	syncTokens = 400;
	syncTokensAt: number;
	authTimer: ReturnType<typeof setTimeout> | null = null;
	killTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(id: number, ws: WebSocket, ip: string, now: number, messagesPerSecond: number) {
		this.id = id;
		this.ws = ws;
		this.ip = ip;
		this.lastSeen = now;
		this.tokens = messagesPerSecond;
		this.tokensAt = now;
		this.syncTokensAt = now;
	}

	get open(): boolean {
		return this.ws.readyState === this.ws.OPEN;
	}

	/** Send a binary frame. Returns false when the connection cannot take it. */
	send(frame: Uint8Array): boolean {
		if (!this.open) return false;
		try {
			this.ws.send(frame, { binary: true });
			return true;
		} catch {
			return false;
		}
	}

	control(message: ServerControl): boolean {
		return this.send(frameControl(message));
	}

	get buffered(): number {
		return this.ws.bufferedAmount;
	}
}
