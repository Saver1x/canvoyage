// Canvoyage: shared protocol helpers (see docs/PROTOCOL.md).
// Erasable TypeScript only: this file is executed directly by Node and bundled by esbuild.
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import * as syncProtocol from "y-protocols/sync";
import type * as Y from "yjs";

export const PROTOCOL_VERSION = 1;

export const MSG_SYNC = 0;
export const MSG_AWARENESS = 1;
export const MSG_SUBSCRIBE = 2;
export const MSG_UNSUBSCRIBE = 3;
export const MSG_CONTROL = 4;

export const INDEX_DOC_ID = "index";
export const DOC_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const PROJECT_ID_RE = /^p_[0-9a-f]{24}$/;
export const FILE_ID_RE = /^f_[0-9a-f]{24}$/;

/** WebSocket close codes (docs/PROTOCOL.md §3). */
export const CLOSE_GOING_AWAY = 1001;
export const CLOSE_TOO_BIG = 1009;
export const CLOSE_UNAUTHORIZED = 4401;
export const CLOSE_FORBIDDEN = 4403;
export const CLOSE_NOT_FOUND = 4404;
export const CLOSE_PROTOCOL = 4409;
export const CLOSE_RATE_LIMITED = 4429;

/** Close codes after which the client must not reconnect on its own. */
export const FATAL_CLOSE_CODES: ReadonlySet<number> = new Set([
	CLOSE_UNAUTHORIZED,
	CLOSE_FORBIDDEN,
	CLOSE_NOT_FOUND,
	CLOSE_PROTOCOL,
]);

export type Role = "owner" | "editor" | "viewer";

const ROLE_RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

export function isRole(value: unknown): value is Role {
	return value === "owner" || value === "editor" || value === "viewer";
}
export function roleAtLeast(role: Role | null | undefined, min: Role): boolean {
	return !!role && ROLE_RANK[role] >= ROLE_RANK[min];
}
export function canWrite(role: Role | null | undefined): boolean {
	return roleAtLeast(role, "editor");
}
export function canManage(role: Role | null | undefined): boolean {
	return role === "owner";
}

export interface PublicUser {
	id: string;
	login: string;
	name: string;
	avatarUrl?: string;
	color: string;
	guest?: boolean;
}

export interface OnlineUser extends PublicUser {
	role: Role;
	connections: number;
}

export interface Limits {
	maxBlobBytes: number;
	maxProjectBytes: number;
	maxMessageBytes: number;
	maxMembers: number;
}

export interface ApiErrorBody {
	error: { code: string; message: string };
}

/** Control messages (JSON inside a MSG_CONTROL frame). `t` is the discriminator. */
export type ClientControl =
	| { t: "auth"; token: string; projectId: string; protocol: number; client?: string }
	| { t: "ping" };

export type ServerControl =
	| { t: "hello"; user: PublicUser; role: Role; projectId: string; serverTime: number; limits: Limits }
	| { t: "role"; role: Role }
	| { t: "kicked" }
	| { t: "banned" }
	| { t: "project-deleted" }
	| { t: "online"; users: OnlineUser[] }
	| { t: "doc-error"; docId: string; code: string; message: string }
	| { t: "error"; code: string; message: string; fatal?: boolean }
	| { t: "pong" };

export interface Frame {
	type: number;
	docId: string;
	decoder: decoding.Decoder;
}

/** Build a frame: `varUint type | varString docId | payload`. */
export function encodeFrame(
	type: number,
	docId: string,
	writePayload?: (enc: encoding.Encoder) => void,
): Uint8Array {
	const enc = encoding.createEncoder();
	encoding.writeVarUint(enc, type);
	encoding.writeVarString(enc, docId);
	if (writePayload) writePayload(enc);
	return encoding.toUint8Array(enc);
}

/** Parse the header of a frame. Returns null for malformed input; never throws. */
export function decodeFrame(data: Uint8Array): Frame | null {
	try {
		const decoder = decoding.createDecoder(data);
		const type = decoding.readVarUint(decoder);
		const docId = decoding.readVarString(decoder);
		if (type > MSG_CONTROL) return null;
		if (docId.length > 64) return null;
		return { type, docId, decoder };
	} catch {
		return null;
	}
}

export function frameSubscribe(docId: string): Uint8Array {
	return encodeFrame(MSG_SUBSCRIBE, docId);
}
export function frameUnsubscribe(docId: string): Uint8Array {
	return encodeFrame(MSG_UNSUBSCRIBE, docId);
}
export function frameSyncStep1(docId: string, doc: Y.Doc): Uint8Array {
	return encodeFrame(MSG_SYNC, docId, (enc) => syncProtocol.writeSyncStep1(enc, doc));
}
export function frameSyncUpdate(docId: string, update: Uint8Array): Uint8Array {
	return encodeFrame(MSG_SYNC, docId, (enc) => syncProtocol.writeUpdate(enc, update));
}
export function frameAwareness(docId: string, awarenessUpdate: Uint8Array): Uint8Array {
	return encodeFrame(MSG_AWARENESS, docId, (enc) => encoding.writeVarUint8Array(enc, awarenessUpdate));
}
export function frameControl(message: ClientControl | ServerControl): Uint8Array {
	return encodeFrame(MSG_CONTROL, "", (enc) => encoding.writeVarString(enc, JSON.stringify(message)));
}

/** Read the JSON of a control frame payload. Returns null if malformed or too large. */
export function readControl(decoder: decoding.Decoder, maxChars = 65536): Record<string, unknown> | null {
	try {
		const text = decoding.readVarString(decoder);
		if (text.length > maxChars) return null;
		const value: unknown = JSON.parse(text);
		if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
		if (typeof (value as { t?: unknown }).t !== "string") return null;
		return value as Record<string, unknown>;
	} catch {
		return null;
	}
}

/** Read the awareness update bytes of an awareness frame payload. Null if malformed. */
export function readAwarenessPayload(decoder: decoding.Decoder): Uint8Array | null {
	try {
		return decoding.readVarUint8Array(decoder);
	} catch {
		return null;
	}
}

/** Random hex id with a prefix, e.g. `newId("f_")`. 24 hex chars = 96 bits. */
export function newId(prefix: string): string {
	const bytes = new Uint8Array(12);
	crypto.getRandomValues(bytes);
	let hex = "";
	for (const b of bytes) hex += b.toString(16).padStart(2, "0");
	return prefix + hex;
}

/** Exponential backoff with jitter: 1 s doubling up to 30 s, ±20 %. `attempt` starts at 0. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
	const base = Math.min(30000, 1000 * 2 ** Math.max(0, attempt));
	return Math.round(base * (0.8 + 0.4 * random()));
}

/** A stable pleasant color for a user id, `#rrggbb`, plus a translucent light variant for selections. */
export function colorForId(id: string): { color: string; colorLight: string } {
	let h = 2166136261;
	for (let i = 0; i < id.length; i++) {
		h ^= id.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	const hue = (h >>> 0) % 360;
	const [r, g, b] = hslToRgb(hue / 360, 0.7, 0.5);
	const hex = (n: number) => n.toString(16).padStart(2, "0");
	const color = `#${hex(r)}${hex(g)}${hex(b)}`;
	return { color, colorLight: `${color}33` };
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
	const hue2rgb = (p: number, q: number, t: number) => {
		if (t < 0) t += 1;
		if (t > 1) t -= 1;
		if (t < 1 / 6) return p + (q - p) * 6 * t;
		if (t < 1 / 2) return q;
		if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
		return p;
	};
	const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
	const p = 2 * l - q;
	return [
		Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
		Math.round(hue2rgb(p, q, h) * 255),
		Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
	];
}
