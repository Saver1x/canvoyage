import { test } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { diffTextChanges, mergeText, setYTextContent } from "../../../shared/text-diff.ts";

function rng(seed: number): () => number {
	let state = (seed * 2654435761) >>> 0 || 1;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 0x100000000;
	};
}

const lines = (text: string) => text.split("\n").filter((l) => l.length > 0);

test("inserted and deleted lines are described at line boundaries, even next to lines with the same beginning", () => {
	const before = "alpha\nt413-36 by bob\nbeta\n";
	const after = "alpha\nt413-39 by carol\nt413-36 by bob\nbeta\n";
	assert.deepEqual(diffTextChanges(before, after), [{ from: 6, to: 6, insert: "t413-39 by carol\n" }]);
	assert.deepEqual(diffTextChanges(after, before), [{ from: 6, to: 23, insert: "" }]);
	const list = "- item a\n- item b\n- item c\n";
	assert.deepEqual(diffTextChanges(list, "- item a\n- item new\n- item b\n- item c\n"), [{ from: 9, to: 9, insert: "- item new\n" }]);
	assert.deepEqual(diffTextChanges(list, "- item a\n- item c\n"), [{ from: 9, to: 18, insert: "" }]);
	// without line breaks nothing can be aligned and nothing breaks
	assert.deepEqual(diffTextChanges("abc", "abXc"), [{ from: 2, to: 2, insert: "X" }]);
	assert.deepEqual(diffTextChanges("", "text\n"), [{ from: 0, to: 0, insert: "text\n" }]);
	// applying the aligned edit really gives the new text
	const doc = new Y.Doc();
	const text = doc.getText("t");
	text.insert(0, before);
	setYTextContent(text, after);
	assert.equal(text.toString(), after);
});

test("a merge never drops or invents text, however close the two edits are (regression: fuzzy patches lost a line)", () => {
	const base = "bee\nt207-25 by bob\nt207-8 by bob\nsome filler text so that the note is long enough for line based diffs\nt207-4 by bob\nt207-5 by bob\nand a second filler line with more words in it\n";
	const ours = "bee\nt207-14 by alice\nt207-25 by bob\nt207-8 by bob\nsome filler text so that the note is long enough for line based diffs\nt207-36 by alice\nt207-6 by alice\nt207-4 by bob\nt207-5 by bob\nand a second filler line with more words in it\n";
	const theirs = "t207-30 by bob\nbee\nt207-25 by bob\nt207-31 by bob\nt207-8 by bob\nsome filler text so that the note is long enough for line based diffs\nt207-4 by bob\nt207-5 by bob\nand a second filler line with more words in it\n";
	const merged = mergeText(base, ours, theirs);
	assert.deepEqual(lines(merged.text).sort(), [...new Set([...lines(ours), ...lines(theirs)])].sort());
	assert.equal(merged.dropped, 0);
});

test("edits in different places and in the same line merge; overlapping rewrites keep both texts", () => {
	assert.equal(mergeText("a b c", "A b c", "a b C").text, "A b C");
	assert.equal(mergeText("one two three", "ONE two three", "one two THREE").text, "ONE two THREE");
	assert.equal(mergeText("x\ny\nz\n", "x\ny\nz\nours\n", "theirs\nx\ny\nz\n").text, "theirs\nx\ny\nz\nours\n");
	const both = mergeText("the quick fox", "the slow fox", "the fast fox").text;
	assert.ok(both.includes("slow") && both.includes("fast"), both);
	assert.equal(mergeText("same", "same", "same").text, "same");
	assert.equal(mergeText("abc", "abc", "abd").text, "abd");
	// both sides made the identical edit: it counts once
	assert.equal(mergeText("a\nb\n", "a\nnew\nb\n", "a\nnew\nb\n").text, "a\nnew\nb\n");
	assert.equal(mergeText("a\nb\nc\n", "a\nc\n", "a\nb\nc\nd\n").text, "a\nc\nd\n", "a deletion and an unrelated insertion");
	// a deletion of text the other side edited: the edit stays
	assert.equal(mergeText("keep\nold line\nend\n", "keep\nend\n", "keep\nold line, edited\nend\n").text, "keep\nold line, edited\nend\n");
	// emoji and other surrogate pairs stay intact
	assert.equal(mergeText("a😀b", "a😀😀b", "a😀bc").text, "a😀😀bc");
});

const PREFIXES = ["- item", "t4-1", "t4-2", "note", "x"];

function randomNote(random: () => number): string[] {
	return Array.from({ length: 4 + Math.floor(random() * 12) }, (_, i) => `${PREFIXES[Math.floor(random() * PREFIXES.length)]} ${i} ${["red", "green", "blue"][Math.floor(random() * 3)]}`);
}

test("edits by two sides in different lines merge exactly, whatever they are (lines that share prefixes included)", () => {
	for (let seed = 1; seed <= 400; seed++) {
		const random = rng(seed);
		const base = randomNote(random);
		// Every line belongs to one side (or nobody); a side only deletes, edits and inserts next to its own lines.
		const owner = base.map(() => ["o", "t", "-"][Math.floor(random() * 3)]);
		const decisions = base.map((line, i) => {
			const side = owner[i];
			if (side === "-") return { before: [] as string[], line: line as string | null };
			const roll = random();
			const before = random() < 0.3 ? [`${PREFIXES[Math.floor(random() * PREFIXES.length)]} ${side}${i} ${Math.floor(random() * 90)}`] : [];
			return { before, line: roll < 0.25 ? null : roll < 0.5 ? `${line} edited ${side}${i}` : line };
		});
		const render = (take: (i: number) => boolean) =>
			base.flatMap((line, i) => (take(i) ? [...decisions[i].before, ...(decisions[i].line === null ? [] : [decisions[i].line as string])] : [line])).join("\n") + "\n";
		const merged = mergeText(base.join("\n") + "\n", render((i) => owner[i] === "o"), render((i) => owner[i] === "t")).text;
		assert.equal(merged, render(() => true), `seed ${seed}`);
	}
});

test("lines added anywhere by two sides all survive, in order, and nothing else changes", () => {
	const isSubsequence = (part: string[], whole: string[]) => {
		let at = 0;
		for (const line of whole) if (line === part[at]) at++;
		return at === part.length;
	};
	for (let seed = 1; seed <= 400; seed++) {
		const random = rng(seed * 3);
		const base = randomNote(random);
		const addLines = (side: string) => {
			const result = [...base];
			for (let n = 0; n < 1 + Math.floor(random() * 4); n++) result.splice(Math.floor(random() * (result.length + 1)), 0, `${PREFIXES[Math.floor(random() * PREFIXES.length)]} ${side}${n} ${Math.floor(random() * 90)}`);
			return result;
		};
		const ours = addLines("o");
		const theirs = addLines("t");
		const merged = lines(mergeText(base.join("\n") + "\n", ours.join("\n") + "\n", theirs.join("\n") + "\n").text);
		assert.equal(merged.length, ours.length + theirs.length - base.length, `seed ${seed}: line count`);
		assert.ok(isSubsequence(ours, merged), `seed ${seed}: our lines and their order`);
		assert.ok(isSubsequence(theirs, merged), `seed ${seed}: their lines and their order`);
	}
});

test("whatever both sides did, the merge is total, repeatable and neutral towards an unchanged side", () => {
	for (let seed = 1; seed <= 300; seed++) {
		const random = rng(seed * 11);
		const base = randomNote(random).join("\n") + "\n";
		const mutate = (side: string) => {
			let text = base;
			for (let n = 0; n < 1 + Math.floor(random() * 4); n++) {
				const at = Math.floor(random() * (text.length + 1));
				const kind = random();
				if (kind < 0.4) text = text.slice(0, at) + `${side}${n}\n` + text.slice(at);
				else if (kind < 0.7) text = text.slice(0, at) + text.slice(at + 1 + Math.floor(random() * 30));
				else text = text.slice(0, at) + `${side}${n}` + text.slice(at + Math.floor(random() * 12));
			}
			return text;
		};
		const ours = mutate("o");
		const theirs = mutate("t");
		const merged = mergeText(base, ours, theirs);
		assert.deepEqual(mergeText(base, ours, theirs), merged);
		assert.equal(merged.dropped, 0);
		assert.equal(mergeText(base, base, theirs).text, theirs);
		assert.equal(mergeText(base, ours, base).text, ours);
		assert.equal(mergeText(base, ours, ours).text, ours);
		// typed text is never lost: every text a side inserted is there in one piece
		for (const text of [ours, theirs]) {
			for (const change of diffTextChanges(base, text)) assert.ok(merged.text.includes(change.insert), `seed ${seed}: lost ${JSON.stringify(change.insert)}`);
		}
	}
});

test("two replicas applying disk edits through setYTextContent converge without splitting lines", () => {
	for (let seed = 1; seed <= 150; seed++) {
		const random = rng(seed * 7);
		const a = new Y.Doc();
		const b = new Y.Doc();
		const start = Array.from({ length: 8 }, (_, i) => `- item ${i} with some words`).join("\n") + "\n";
		a.getText("t").insert(0, start);
		Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
		for (const [doc, name] of [[a, "A"], [b, "B"]] as const) {
			const text = doc.getText("t");
			const current = lines(text.toString());
			for (let n = 0; n < 3; n++) current.splice(Math.floor(random() * (current.length + 1)), 0, `- item ${name}${n} with some words`);
			setYTextContent(text, current.join("\n") + "\n");
		}
		Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
		Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
		const merged = a.getText("t").toString();
		assert.equal(merged, b.getText("t").toString());
		for (const line of lines(merged)) assert.match(line, /^- item (\d|[AB]\d) with some words$/, `seed ${seed}: broken line ${JSON.stringify(line)}`);
		assert.equal(lines(merged).length, 8 + 6);
	}
});
