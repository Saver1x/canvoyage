// Awareness (cursors, presence) relay. The wire format is the y-protocols one, but the server keeps its own small
// store so that it can enforce who may set which client id, without timers.
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { sanitizeAwarenessState } from "../../../shared/awareness.ts";

export interface AwarenessEntry {
	clientId: number;
	clock: number;
	/** JSON text of the state; the text "null" removes the client. */
	state: string;
}

export interface ParsedAwarenessEntry extends AwarenessEntry {
	/**
	 * Who the state says it belongs to: the `user.id` string; `undefined` when the state has no `user` (or removes the
	 * client); `null` when `user` is present but is not an object with a string `id`.
	 */
	userId: string | null | undefined;
}

export interface ParsedAwareness {
	entries: ParsedAwarenessEntry[];
	/** States that were larger than the cap. They are left out; the caller drops them silently. */
	oversized: number;
}

export const MAX_AWARENESS_ENTRIES_PER_UPDATE = 64;
export const REMOVED_STATE = "null";

/**
 * Decode an awareness update. Returns null when it is malformed (undecodable, too many entries, trailing bytes,
 * a state that is not a JSON object or null). A state above `maxStateBytes` is not an error: it is counted and skipped.
 */
export function parseAwarenessUpdate(bytes: Uint8Array, maxStateBytes: number): ParsedAwareness | null {
	try {
		const decoder = decoding.createDecoder(bytes);
		const count = decoding.readVarUint(decoder);
		if (count > MAX_AWARENESS_ENTRIES_PER_UPDATE) return null;
		const entries: ParsedAwarenessEntry[] = [];
		let oversized = 0;
		for (let i = 0; i < count; i++) {
			const clientId = decoding.readVarUint(decoder);
			const clock = decoding.readVarUint(decoder);
			const state = decoding.readVarString(decoder);
			if (!Number.isSafeInteger(clientId) || !Number.isSafeInteger(clock)) return null;
			if (Buffer.byteLength(state, "utf8") > maxStateBytes) {
				oversized++;
				continue;
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(state);
			} catch {
				return null;
			}
			if (parsed === null) {
				entries.push({ clientId, clock, state: REMOVED_STATE, userId: undefined });
				continue;
			}
			if (typeof parsed !== "object" || Array.isArray(parsed)) return null;
			const record = parsed as Record<string, unknown>;
			// What is relayed is the cleaned state (colors, names and avatars end up in other people's CSS and DOM);
			// who it claims to belong to is judged on what was actually sent.
			const cleaned = sanitizeAwarenessState(record);
			entries.push({ clientId, clock, state: cleaned === record ? state : JSON.stringify(cleaned), userId: claimedUserId(record) });
		}
		if (decoding.hasContent(decoder)) return null;
		return { entries, oversized };
	} catch {
		return null;
	}
}

function claimedUserId(state: Record<string, unknown>): string | null | undefined {
	if (!Object.prototype.hasOwnProperty.call(state, "user")) return undefined;
	const user = state.user;
	if (typeof user !== "object" || user === null || Array.isArray(user)) return null;
	const id = (user as Record<string, unknown>).id;
	return typeof id === "string" ? id : null;
}

export function encodeAwarenessEntries(entries: readonly AwarenessEntry[]): Uint8Array {
	const encoder = encoding.createEncoder();
	encoding.writeVarUint(encoder, entries.length);
	for (const entry of entries) {
		encoding.writeVarUint(encoder, entry.clientId);
		encoding.writeVarUint(encoder, entry.clock);
		encoding.writeVarString(encoder, entry.state);
	}
	return encoding.toUint8Array(encoder);
}

/** Whoever introduces an awareness client id owns it. Two connections of one user may hand an id over (reconnects). */
export interface AwarenessOwner {
	readonly userId: string;
}

interface Stored<O extends AwarenessOwner> {
	clock: number;
	state: string;
	owner: O;
}

export interface ApplyResult<O> {
	/** Entries that may be forwarded to the other subscribers. */
	relay: AwarenessEntry[];
	/** Entries refused because another user owns the client id, or the owner has too many ids. */
	rejected: number;
	/** Client ids that moved from another connection of the same user to the sender. */
	takenOver: Array<{ clientId: number; from: O }>;
}

export class AwarenessStore<O extends AwarenessOwner> {
	private readonly states = new Map<number, Stored<O>>();
	private readonly owned = new Map<O, Set<number>>();

	apply(entries: readonly AwarenessEntry[], owner: O, maxIdsPerOwner: number): ApplyResult<O> {
		const relay: AwarenessEntry[] = [];
		const takenOver: Array<{ clientId: number; from: O }> = [];
		let rejected = 0;
		for (const entry of entries) {
			const existing = this.states.get(entry.clientId);
			const removal = entry.state === REMOVED_STATE;
			if (existing && existing.owner !== owner) {
				if (existing.owner.userId !== owner.userId) {
					rejected++;
					continue;
				}
				takenOver.push({ clientId: entry.clientId, from: existing.owner });
				this.owned.get(existing.owner)?.delete(entry.clientId);
				existing.owner = owner;
				this.idsOf(owner).add(entry.clientId);
			}
			const current = this.states.get(entry.clientId);
			if (!current) {
				if (removal) continue;
				if (this.idsOf(owner).size >= maxIdsPerOwner) {
					rejected++;
					continue;
				}
				this.states.set(entry.clientId, { clock: entry.clock, state: entry.state, owner });
				this.idsOf(owner).add(entry.clientId);
				relay.push(entry);
				continue;
			}
			if (entry.clock < current.clock || (entry.clock === current.clock && !removal)) continue;
			if (removal) {
				this.states.delete(entry.clientId);
				this.owned.get(owner)?.delete(entry.clientId);
			} else {
				current.clock = entry.clock;
				current.state = entry.state;
			}
			relay.push(entry);
		}
		return { relay, rejected, takenOver };
	}

	private idsOf(owner: O): Set<number> {
		let ids = this.owned.get(owner);
		if (!ids) {
			ids = new Set();
			this.owned.set(owner, ids);
		}
		return ids;
	}

	/** Forget everything `owner` introduced; returns the removal entries to broadcast. */
	removeOwner(owner: O): AwarenessEntry[] {
		const ids = this.owned.get(owner);
		this.owned.delete(owner);
		if (!ids) return [];
		const removals: AwarenessEntry[] = [];
		for (const clientId of ids) {
			const current = this.states.get(clientId);
			if (!current || current.owner !== owner) continue;
			this.states.delete(clientId);
			removals.push({ clientId, clock: current.clock + 1, state: REMOVED_STATE });
		}
		return removals;
	}

	idsOwnedBy(owner: O): number[] {
		return [...(this.owned.get(owner) ?? [])];
	}

	/** Every current state, for a newly subscribed client. */
	snapshot(): AwarenessEntry[] {
		return [...this.states].map(([clientId, s]) => ({ clientId, clock: s.clock, state: s.state }));
	}

	get size(): number {
		return this.states.size;
	}
}
