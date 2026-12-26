// Text diffing for Yjs: apply the minimal edit between the current Y.Text and new text, so concurrent edits survive.
//
// Adapted from Relay (https://github.com/No-Instructions/Relay, MIT, Copyright (c) 2024 No Instructions, LLC):
// src/textChanges.ts (surrogate-pair safe change snapping) and src/y-diffMatchPatch.ts.
// Erasable TypeScript only.
import { diff_match_patch } from "diff-match-patch";
import type * as Y from "yjs";

export interface TextChange {
	from: number;
	to: number;
	insert: string;
}

/** The CRDT holds note text with LF line endings; disk text may have CRLF. */
export function normalizeNoteText(text: string): string {
	return text.indexOf("\r") === -1 ? text : text.replace(/\r\n?/g, "\n");
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

function isInsidePair(text: string, index: number): boolean {
	return isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index));
}

/**
 * Align non-overlapping, pre-change UTF-16 ranges without changing their result.
 * Preserved code units join the replacement so surrogate pairs stay in one Yjs item.
 */
export function snapTextChanges(before: string, changes: readonly TextChange[]): TextChange[] {
	const sorted = changes
		.filter(({ from, to, insert }) => from !== to || insert.length > 0)
		.sort((a, b) => a.from - b.from || a.to - b.to);
	const result: TextChange[] = [];
	for (let i = 0; i < sorted.length; i++) {
		let { from, to, insert } = sorted[i];
		const previous = result[result.length - 1];
		if (insert.length === 0) {
			while (sorted[i + 1]?.from === to && sorted[i + 1].insert.length === 0) {
				to = sorted[++i].to;
			}
			if (isInsidePair(before, from) && isInsidePair(before, to)) {
				if (before[from] === before[to] && to < (sorted[i + 1]?.from ?? before.length)) {
					from++;
					to++;
				} else if (before[from - 1] === before[to - 1] && from > (previous?.to ?? 0)) {
					from--;
					to--;
				}
			}
		}

		while (from > 0 && isHighSurrogate(before.charCodeAt(from - 1))) {
			insert = before[--from] + insert;
		}

		for (;;) {
			const next = sorted[i + 1];
			if (next && next.from === to) {
				insert += next.insert;
				to = next.to;
				i++;
			} else if (
				to < before.length &&
				(isHighSurrogate(before.charCodeAt(to - 1)) ||
					(isHighSurrogate(insert.charCodeAt(insert.length - 1)) && isLowSurrogate(before.charCodeAt(to))))
			) {
				insert += before[to++];
			} else {
				break;
			}
		}

		if (previous && previous.to === from) {
			previous.to = to;
			previous.insert += insert;
		} else {
			result.push({ from, to, insert });
		}
	}
	return result;
}

const MAX_SLIDE = 400;

function atLineStart(text: string, index: number): boolean {
	return index === 0 || text.charCodeAt(index - 1) === 10;
}

/**
 * A line inserted before a line that starts with the same characters ("- item", "t4-12 by ...") can equally be described as
 * "equal prefix, insert the rest of the new line plus that prefix": same text, but as a CRDT edit it splits the neighbouring line,
 * and a concurrent edit of that line then interleaves with it. This slides pure insertions and pure deletions along identical
 * characters to the nearest place where they start at a line start and end with a line break (when there is one).
 */
function alignToLines(before: string, changes: readonly TextChange[]): TextChange[] {
	const out: TextChange[] = [];
	for (let i = 0; i < changes.length; i++) {
		const change = changes[i];
		const minPos = out.length > 0 ? out[out.length - 1].to : 0;
		const maxPos = i + 1 < changes.length ? changes[i + 1].from : before.length;
		if (change.from === change.to && change.insert.length > 0) {
			out.push(alignInsertion(before, change, minPos, maxPos));
		} else if (change.insert.length === 0 && change.to > change.from) {
			out.push(alignDeletion(before, change, minPos, maxPos));
		} else {
			out.push(change);
		}
	}
	return out;
}

function alignInsertion(before: string, change: TextChange, minPos: number, maxPos: number): TextChange {
	const fits = (pos: number, text: string) => atLineStart(before, pos) && text.endsWith("\n");
	if (fits(change.from, change.insert)) return change;
	let left: TextChange | null = null;
	let text = change.insert;
	let pos = change.from;
	for (let k = 0; k < MAX_SLIDE && pos > minPos && text[text.length - 1] === before[pos - 1]; k++) {
		text = before[pos - 1] + text.slice(0, -1);
		pos--;
		if (fits(pos, text)) {
			left = { from: pos, to: pos, insert: text };
			break;
		}
	}
	let right: TextChange | null = null;
	text = change.insert;
	pos = change.from;
	for (let k = 0; k < MAX_SLIDE && pos < maxPos && text[0] === before[pos]; k++) {
		text = text.slice(1) + before[pos];
		pos++;
		if (fits(pos, text)) {
			right = { from: pos, to: pos, insert: text };
			break;
		}
	}
	if (left && right) return change.from - left.from <= right.from - change.from ? left : right;
	return left ?? right ?? change;
}

function alignDeletion(before: string, change: TextChange, minPos: number, maxPos: number): TextChange {
	const fits = (from: number, to: number) => atLineStart(before, from) && before.charCodeAt(to - 1) === 10;
	if (fits(change.from, change.to)) return change;
	let left: TextChange | null = null;
	let from = change.from;
	let to = change.to;
	for (let k = 0; k < MAX_SLIDE && from > minPos && before[from - 1] === before[to - 1]; k++) {
		from--;
		to--;
		if (fits(from, to)) {
			left = { from, to, insert: "" };
			break;
		}
	}
	let right: TextChange | null = null;
	from = change.from;
	to = change.to;
	for (let k = 0; k < MAX_SLIDE && to < maxPos && before[from] === before[to]; k++) {
		from++;
		to++;
		if (fits(from, to)) {
			right = { from, to, insert: "" };
			break;
		}
	}
	if (left && right) return change.from - left.from <= right.from - change.from ? left : right;
	return left ?? right ?? change;
}

type DiffEngine = InstanceType<typeof diff_match_patch>;

/** A diff that takes longer than this returns a coarser (still correct) result instead of stalling the editor. */
const DIFF_BUDGET_MS = 1000;
/** Lines are mapped to single UTF-16 code units for the line-level pass. */
const MAX_DISTINCT_LINES = 60000;

function splitLines(text: string): string[] {
	const lines: string[] = [];
	let start = 0;
	for (;;) {
		const end = text.indexOf("\n", start);
		if (end === -1) break;
		lines.push(text.slice(start, end + 1));
		start = end + 1;
	}
	if (start < text.length) lines.push(text.slice(start));
	return lines;
}

function charLevelChanges(dmp: DiffEngine, deadline: number, offset: number, before: string, after: string, out: TextChange[]): void {
	const diffs = dmp.diff_main(before, after, false, deadline);
	dmp.diff_cleanupSemantic(diffs);
	let pos = offset;
	for (const [op, text] of diffs) {
		if (op === 0) {
			pos += text.length;
		} else if (op === -1) {
			out.push({ from: pos, to: pos + text.length, insert: "" });
			pos += text.length;
		} else {
			out.push({ from: pos, to: pos, insert: text });
		}
	}
}

/**
 * Whole lines first: untouched lines are never part of an edit, an inserted or removed run of lines is one clean edit, and only a
 * block of changed lines is refined character by character. A character-level diff of the whole text also "reuses" characters
 * of neighbouring lines and merges nearby edits into one big replacement (semantic cleanup), and two concurrent edits that
 * come out that way overlap and scramble each other when merged.
 */
function lineLevelChanges(dmp: DiffEngine, deadline: number, before: string, after: string): TextChange[] {
	const oldLines = splitLines(before);
	const newLines = splitLines(after);
	let head = 0;
	let offset = 0;
	while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) offset += oldLines[head++].length;
	let oldEnd = oldLines.length;
	let newEnd = newLines.length;
	while (oldEnd > head && newEnd > head && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
		oldEnd--;
		newEnd--;
	}
	const oldMid = oldLines.slice(head, oldEnd);
	const newMid = newLines.slice(head, newEnd);
	const changes: TextChange[] = [];
	if (oldMid.length + newMid.length > MAX_DISTINCT_LINES) {
		charLevelChanges(dmp, deadline, offset, oldMid.join(""), newMid.join(""), changes);
		return changes;
	}
	const ids = new Map<string, number>();
	const encode = (lines: readonly string[]) => {
		let chars = "";
		for (const line of lines) {
			let id = ids.get(line);
			if (id === undefined) {
				id = ids.size;
				ids.set(line, id);
			}
			chars += String.fromCharCode(id);
		}
		return chars;
	};
	const diffs = dmp.diff_main(encode(oldMid), encode(newMid), false, deadline);
	let oldIndex = 0;
	let newIndex = 0;
	let i = 0;
	while (i < diffs.length) {
		if (diffs[i][0] === 0) {
			const count = diffs[i++][1].length;
			for (let k = 0; k < count; k++) offset += oldMid[oldIndex++].length;
			newIndex += count;
			continue;
		}
		let deleted = "";
		let inserted = "";
		for (; i < diffs.length && diffs[i][0] !== 0; i++) {
			const count = diffs[i][1].length;
			for (let k = 0; k < count; k++) {
				if (diffs[i][0] === -1) deleted += oldMid[oldIndex++];
				else inserted += newMid[newIndex++];
			}
		}
		if (deleted === "") changes.push({ from: offset, to: offset, insert: inserted });
		else if (inserted === "") changes.push({ from: offset, to: offset + deleted.length, insert: "" });
		else charLevelChanges(dmp, deadline, offset, deleted, inserted, changes);
		offset += deleted.length;
	}
	return changes;
}

/** Incremental replacements from `before` to `after`, retaining unchanged CRDT history. */
export function diffTextChanges(before: string, after: string): TextChange[] {
	if (before === after) return [];
	const dmp = new diff_match_patch();
	dmp.Diff_Timeout = DIFF_BUDGET_MS / 1000;
	const changes = lineLevelChanges(dmp, Date.now() + DIFF_BUDGET_MS, before, after);
	return snapTextChanges(before, alignToLines(before, snapTextChanges(before, changes)));
}

/** Apply within the caller's transaction, keeping its origin and observers. */
export function applyTextChanges(ytext: Y.Text, changes: readonly TextChange[]): void {
	const snapped = snapTextChanges(ytext.toString(), changes);
	// Every range refers to the original text, so apply from the end.
	for (let i = snapped.length - 1; i >= 0; i--) {
		const { from, to, insert } = snapped[i];
		if (to > from) ytext.delete(from, to - from);
		if (insert.length > 0) ytext.insert(from, insert);
	}
}

/**
 * Make `ytext` equal to `next` with a minimal edit, in one transaction with the given origin.
 * Returns true when anything changed.
 */
export function setYTextContent(ytext: Y.Text, next: string, origin?: unknown): boolean {
	const current = ytext.toString();
	if (current === next) return false;
	const changes = diffTextChanges(current, next);
	if (changes.length === 0) return false;
	const run = () => applyTextChanges(ytext, changes);
	if (ytext.doc) ytext.doc.transact(run, origin);
	else run();
	return true;
}

function lineStartOf(text: string, index: number): number {
	return index <= 0 ? 0 : text.lastIndexOf("\n", index - 1) + 1;
}

function lineEndOf(text: string, index: number): number {
	const end = text.indexOf("\n", index);
	return end === -1 ? text.length : end + 1;
}

/**
 * A deletion yields to a concurrent edit of the same text (the same rule as for whole files: edit wins): the lines touched by the
 * other side's replacement or mid-line insertion stay, with that edit applied, and the rest of the deletion still happens.
 * Without this the edit survives as a fragment glued to the next line. A whole-line insertion inside a deleted block is no conflict.
 */
function shieldDeletions(base: string, own: readonly TextChange[], other: readonly TextChange[]): TextChange[] {
	const edits = other.filter((change) => change.insert.length > 0);
	if (edits.length === 0) return own.slice();
	const out: TextChange[] = [];
	for (const change of own) {
		if (change.insert.length > 0 || change.to <= change.from) {
			out.push(change);
			continue;
		}
		let pieces: Array<[number, number]> = [[change.from, change.to]];
		let lo = 0;
		let hi = edits.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (edits[mid].to > change.from) hi = mid;
			else lo = mid + 1;
		}
		for (let k = lo; k < edits.length && edits[k].from < change.to; k++) {
			const edit = edits[k];
			if (edit.from === edit.to && atLineStart(base, edit.from) && edit.insert.endsWith("\n")) continue;
			const guardFrom = lineStartOf(base, edit.from);
			const guardTo = lineEndOf(base, Math.max(edit.to - 1, edit.from));
			const next: Array<[number, number]> = [];
			for (const [from, to] of pieces) {
				if (guardTo <= from || guardFrom >= to) {
					next.push([from, to]);
					continue;
				}
				if (from < guardFrom) next.push([from, guardFrom]);
				if (guardTo < to) next.push([guardTo, to]);
			}
			pieces = next;
		}
		for (const [from, to] of pieces) out.push({ from, to, insert: "" });
	}
	return out;
}

/**
 * Union of two edit lists that both refer to `base` (each sorted and non-overlapping): every inserted text of either side is kept
 * and so is every deletion, except where it would cut into lines the other side edited; where both touch the same place, ours
 * comes first. Identical edits count once.
 */
function applyEditUnion(base: string, rawOurs: readonly TextChange[], rawTheirs: readonly TextChange[]): string {
	const ours = shieldDeletions(base, rawOurs, rawTheirs);
	const theirs = shieldDeletions(base, rawTheirs, rawOurs);
	const seen = new Set(ours.map((c) => `${c.from}:${c.to}:${c.insert}`));
	// At one position an insertion goes before the text that is replaced there.
	const rank = (c: TextChange) => (c.to === c.from ? 0 : 1);
	const edits = [
		...ours.map((c) => ({ ...c, side: 0 })),
		...theirs.filter((c) => !seen.has(`${c.from}:${c.to}:${c.insert}`)).map((c) => ({ ...c, side: 1 })),
	].sort((a, b) => a.from - b.from || rank(a) - rank(b) || a.side - b.side || a.to - b.to);
	let out = "";
	let cursor = 0;
	// Start of the run of overlapping edits that `cursor` is inside of.
	let chain = 0;
	for (const edit of edits) {
		if (edit.from > cursor) {
			out += base.slice(cursor, edit.from);
			cursor = edit.from;
			chain = cursor;
		} else if (edit.from === cursor) {
			chain = cursor;
		} else if (edit.insert.length > 0 && out.length > 0 && !out.endsWith("\n")) {
			// Both sides rewrote overlapping text, so both texts stay; when that text spans lines they must not run together.
			const lineBreak = base.indexOf("\n", chain);
			if (lineBreak !== -1 && lineBreak < Math.max(cursor, edit.to)) out += "\n";
		}
		out += edit.insert;
		if (edit.to > cursor) cursor = edit.to;
	}
	return out + base.slice(cursor);
}

/**
 * Three-way text merge: the edits base→ours and base→theirs are merged in base coordinates, so concurrent edits to different
 * regions both survive and nothing either side typed is lost (overlapping rewrites keep both texts, ours first; a deletion
 * never cuts into lines the other side edited).
 * Unlike a fuzzy patch application this never drops or invents text, however close the two edits are. `dropped` is always 0.
 */
export function mergeText(base: string, ours: string, theirs: string): { text: string; dropped: number } {
	if (ours === theirs || base === theirs) return { text: ours, dropped: 0 };
	if (base === ours) return { text: theirs, dropped: 0 };
	return { text: applyEditUnion(base, diffTextChanges(base, ours), diffTextChanges(base, theirs)), dropped: 0 };
}
