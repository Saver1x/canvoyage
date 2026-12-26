// Canvoyage: what a participant's awareness state may contain (docs/PROTOCOL.md §3).
//
// The strings in `user` end up in CSS and in the DOM of other people's editors (cursor colors, name tags, avatars). A participant is not
// trusted with them: the server cleans every state before it relays it and the client cleans every state it receives before applying it
// (two independent checks, because a client may talk to a server it does not control).
//
// Erasable TypeScript only: this file is executed directly by Node and bundled by esbuild.
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const HEX_COLOR_LIGHT = /^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const AVATAR_URL = /^https:\/\/[^\s"'<>()\\`{}|^]+$/;
const MAX_ENTRIES_PER_UPDATE = 1024;

export const MAX_USER_NAME_LENGTH = 60;
export const MAX_AVATAR_URL_LENGTH = 500;
export const MAX_USER_ID_LENGTH = 128;

/** Control characters, bidirectional overrides and line separators: never part of a display name. */
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;

function cleanText(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.replace(UNSAFE_TEXT, "").trim();
	return text === "" ? undefined : text.slice(0, max);
}

/**
 * The part of a `user` field that is safe to show: only known keys, colors only as `#rrggbb` (`colorLight` also `#rrggbbaa`),
 * the avatar only as an https URL without characters that could end a CSS `url(...)` or an HTML attribute.
 * Anything that fails is left out, so the receiver's own defaults apply. Returns null when `user` is not an object.
 */
export function sanitizeAwarenessUser(user: unknown): Record<string, string> | null {
	if (typeof user !== "object" || user === null || Array.isArray(user)) return null;
	const source = user as Record<string, unknown>;
	const out: Record<string, string> = {};
	if (typeof source.id === "string" && source.id.length > 0 && source.id.length <= MAX_USER_ID_LENGTH) out.id = source.id;
	const name = cleanText(source.name, MAX_USER_NAME_LENGTH);
	if (name !== undefined) out.name = name;
	if (typeof source.login === "string" && LOGIN.test(source.login)) out.login = source.login;
	if (typeof source.color === "string" && HEX_COLOR.test(source.color)) out.color = source.color;
	if (typeof source.colorLight === "string" && HEX_COLOR_LIGHT.test(source.colorLight)) out.colorLight = source.colorLight;
	if (typeof source.avatarUrl === "string" && source.avatarUrl.length <= MAX_AVATAR_URL_LENGTH && AVATAR_URL.test(source.avatarUrl)) out.avatarUrl = source.avatarUrl;
	return out;
}

/** The root type of a note's text: the only name a cursor position may refer to (docs/PROTOCOL.md §5.2). */
const NOTE_TEXT_ROOT = "contents";

function cleanId(value: unknown): { client: number; clock: number } | null | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "object" || Array.isArray(value)) return null;
	const { client, clock } = value as Record<string, unknown>;
	if (!Number.isSafeInteger(client) || !Number.isSafeInteger(clock) || (client as number) < 0 || (clock as number) < 0) return null;
	return { client: client as number, clock: clock as number };
}

/**
 * A Yjs relative position as y-codemirror.next puts it into awareness (`Y.relativePositionToJSON`): ids of the item or the type it hangs on, or
 * the name of the root type (a position at the very end of the text). Anything else makes the receiving editor throw while it draws the caret,
 * which switches the remote-caret plugin off for that editor; so a position that is not exactly this shape is refused.
 */
function cleanRelativePosition(value: unknown): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const source = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	const type = cleanId(source.type);
	const item = cleanId(source.item);
	if (type === null || item === null) return null;
	if (type !== undefined) out.type = type;
	if (item !== undefined) out.item = item;
	if (source.tname !== undefined && source.tname !== null) {
		if (source.tname !== NOTE_TEXT_ROOT) return null;
		out.tname = source.tname;
	}
	if (out.type === undefined && out.item === undefined && out.tname === undefined) return null;
	if (source.assoc !== undefined && source.assoc !== null) {
		if (typeof source.assoc !== "number" || !Number.isFinite(source.assoc)) return null;
		out.assoc = source.assoc;
	}
	return out;
}

/** The `cursor` field of a note: null (no caret) or `{ anchor, head }` of two relative positions. Null when it is something else. */
export function sanitizeAwarenessCursor(value: unknown): { anchor: Record<string, unknown>; head: Record<string, unknown> } | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const { anchor, head } = value as Record<string, unknown>;
	const a = cleanRelativePosition(anchor);
	const h = cleanRelativePosition(head);
	return a && h ? { anchor: a, head: h } : null;
}

/**
 * A copy of an awareness state whose `user` and `cursor` fields are cleaned (the other fields are structural data checked by their readers).
 * A broken `user` is removed; a broken `cursor` becomes `null`, meaning "no caret".
 */
export function sanitizeAwarenessState(state: Record<string, unknown>): Record<string, unknown> {
	const hasUser = Object.prototype.hasOwnProperty.call(state, "user");
	const hasCursor = Object.prototype.hasOwnProperty.call(state, "cursor") && state.cursor !== null && state.cursor !== undefined;
	if (!hasUser && !hasCursor) return state;
	const out: Record<string, unknown> = { ...state };
	if (hasUser) {
		const user = sanitizeAwarenessUser(state.user);
		if (user === null) delete out.user;
		else out.user = user;
	}
	if (hasCursor) out.cursor = sanitizeAwarenessCursor(state.cursor);
	return out;
}

/**
 * Decode a y-protocols awareness update, clean every state and encode it again.
 * Returns null when the update is malformed (the caller drops it).
 */
export function sanitizeAwarenessUpdate(bytes: Uint8Array): Uint8Array | null {
	try {
		const decoder = decoding.createDecoder(bytes);
		const count = decoding.readVarUint(decoder);
		if (count > MAX_ENTRIES_PER_UPDATE) return null;
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, count);
		for (let i = 0; i < count; i++) {
			const clientId = decoding.readVarUint(decoder);
			const clock = decoding.readVarUint(decoder);
			const text = decoding.readVarString(decoder);
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				return null;
			}
			let state = text;
			if (parsed !== null) {
				if (typeof parsed !== "object" || Array.isArray(parsed)) return null;
				state = JSON.stringify(sanitizeAwarenessState(parsed as Record<string, unknown>));
			}
			encoding.writeVarUint(encoder, clientId);
			encoding.writeVarUint(encoder, clock);
			encoding.writeVarString(encoder, state);
		}
		if (decoding.hasContent(decoder)) return null;
		return encoding.toUint8Array(encoder);
	} catch {
		return null;
	}
}
