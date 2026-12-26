// The live binding of a canvas card's editor to its Y.Text, driven by REAL CodeMirror transactions on a headless EditorState
// (a DOM-backed EditorView is not available in Node; the plugin itself only needs `state`, `dispatch` and the update notifications).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { EditorState } from "@codemirror/state";
import * as Y from "yjs";
import { LiveNodePluginValue } from "../../src/obsidian/card-binding.ts";

interface FakeView {
	state: EditorState;
	plugin: LiveNodePluginValue | null;
	dispatch(spec: Record<string, unknown>): void;
	text(): string;
}

function fakeView(doc: string): FakeView {
	const view: FakeView = {
		state: EditorState.create({ doc }),
		plugin: null,
		dispatch(spec) {
			const tr = view.state.update(spec as never);
			view.state = tr.state;
			view.plugin?.update({ docChanged: tr.docChanged, transactions: [tr], changes: tr.changes } as never);
		},
		text: () => view.state.doc.toString(),
	};
	return view;
}

function setup(initial: string, canWrite = true) {
	const ydoc = new Y.Doc();
	const ytext = ydoc.getText("t");
	ytext.insert(0, initial);
	const view = fakeView(initial);
	let writable = canWrite;
	view.plugin = new LiveNodePluginValue(view as never, { ytext, canWrite: () => writable });
	return { ydoc, ytext, view, setWritable: (value: boolean) => (writable = value) };
}

/** A tiny deterministic generator so a failing run can be replayed. */
function rng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 0x100000000;
	};
}

describe("card editor <-> Y.Text", () => {
	test("typing in the editor lands in the shared text", () => {
		const { ytext, view } = setup("hello world");
		view.dispatch({ changes: { from: 5, insert: ", dear" } });
		assert.equal(ytext.toString(), "hello, dear world");
		view.dispatch({ changes: { from: 0, to: 5, insert: "HELLO" } });
		assert.equal(ytext.toString(), "HELLO, dear world");
	});

	test("one transaction with several changes (positions are in the old document) is applied exactly", () => {
		const { ytext, view } = setup("abcdefghij");
		view.dispatch({
			changes: [
				{ from: 0, to: 2, insert: "XY" },
				{ from: 4, insert: "-" },
				{ from: 7, to: 9, insert: "" },
			],
		});
		assert.equal(view.text(), "XYcd-efgj");
		assert.equal(ytext.toString(), view.text());
	});

	test("a remote change reaches the editor, including deletions and insertions in one transaction", () => {
		const { ydoc, ytext, view } = setup("0123456789");
		ydoc.transact(() => {
			ytext.delete(1, 2);
			ytext.insert(6, "Q");
			ytext.insert(0, ">>");
		}, "remote");
		assert.equal(view.text(), ytext.toString());
		assert.equal(view.text(), ">>034567Q89");
	});

	test("a remote change is not echoed back into the shared text", () => {
		const { ydoc, ytext, view } = setup("abc");
		let updates = 0;
		ydoc.on("update", () => updates++);
		ydoc.transact(() => ytext.insert(3, "def"), "remote");
		assert.equal(updates, 1, "exactly the remote update, nothing sent back");
		assert.equal(view.text(), "abcdef");
		assert.equal(ytext.toString(), "abcdef");
	});

	test("when the editor already holds what a remote change says (a native save adopted it), nothing is applied twice", () => {
		const { ydoc, ytext, view } = setup("abc");
		view.plugin!.destroy();
		view.plugin = null;
		view.dispatch({ changes: { from: 3, insert: "def" } }); // the editor got ahead without the plugin
		view.plugin = new LiveNodePluginValue(view as never, { ytext, canWrite: () => true });
		ydoc.transact(() => ytext.insert(3, "def"), "remote");
		assert.equal(view.text(), "abcdef", "no duplicate 'def'");
	});

	test("a viewer cannot change the shared text: the editor is put back to the shared version", async () => {
		const { ytext, view } = setup("fixed text", false);
		view.dispatch({ changes: { from: 0, insert: "vandal " } });
		await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
		assert.equal(ytext.toString(), "fixed text", "the shared text is untouched");
		assert.equal(view.text(), "fixed text", "and the editor shows it again");
	});

	test("after destroy the editor is left alone", () => {
		const { ydoc, ytext, view } = setup("abc");
		view.plugin!.destroy();
		ydoc.transact(() => ytext.insert(3, "def"), "remote");
		assert.equal(view.text(), "abc");
		view.dispatch({ changes: { from: 0, insert: "x" } });
		assert.equal(ytext.toString(), "abcdef", "and typing is no longer mirrored");
	});

	test("random typing on both sides always converges (300 runs)", () => {
		for (let seed = 1; seed <= 300; seed++) {
			const random = rng(seed);
			const { ydoc, ytext, view } = setup("The quick brown fox");
			for (let step = 0; step < 40; step++) {
				const length = view.state.doc.length;
				const from = Math.floor(random() * (length + 1));
				const to = Math.min(length, from + Math.floor(random() * 4));
				const insert = random() < 0.4 ? "" : "abcxyz\n".slice(0, 1 + Math.floor(random() * 3));
				if (random() < 0.5) {
					view.dispatch({ changes: { from, to, insert } });
				} else {
					ydoc.transact(() => {
						ytext.delete(from, to - from);
						ytext.insert(from, insert);
					}, "remote");
				}
				assert.equal(view.text(), ytext.toString(), `seed ${seed} step ${step}`);
			}
		}
	});
});
