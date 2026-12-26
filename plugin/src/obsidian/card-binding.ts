// Live binding of a canvas text card's CodeMirror editor to its Y.Text.
//
// Adapted from Relay (https://github.com/No-Instructions/Relay, MIT, Copyright (c) 2024 No Instructions, LLC):
// src/y-codemirror.next/LiveNodePlugin.ts, itself adapted from y-codemirror.next (MIT, Kevin Jahns).
// Changes: no Relay feature flags or permission object; the caller passes `canWrite`.
import { Compartment, StateEffect, Transaction, type ChangeSpec } from "@codemirror/state";
import { EditorView, ViewPlugin, type PluginValue, type ViewUpdate } from "@codemirror/view";
import { ySyncAnnotation } from "y-codemirror.next";
import type { Text as YText, Transaction as YTransaction, YTextEvent } from "yjs";
import { applyTextChanges, type TextChange } from "../../../shared/text-diff.ts";

export interface CardBinding {
	ytext: YText;
	canWrite: () => boolean;
}

/** Remote changes must not enter the local undo history, and must be recognisable as ours by the sync annotation. */
export function syncDispatchAnnotations(view: unknown) {
	return [ySyncAnnotation.of(view as never), Transaction.addToHistory.of(false), Transaction.remote.of(true)];
}

/** Exported for the tests, which drive it with a headless EditorState instead of a DOM-backed view. */
export class LiveNodePluginValue implements PluginValue {
	destroyed = false;
	private editor: EditorView;
	private binding: CardBinding;

	constructor(editor: EditorView, binding: CardBinding) {
		this.editor = editor;
		this.binding = binding;
		binding.ytext.observe(this.observer);
	}

	private observer = (event: YTextEvent, tr: YTransaction): void => {
		if (this.destroyed || tr.origin === this) return;
		// A native save may have adopted a buffer the editor already holds.
		if (this.editor.state.doc.toString() === event.target.toString()) return;
		const changes: ChangeSpec[] = [];
		let pos = 0;
		for (const delta of event.delta) {
			if (delta.insert != null) {
				changes.push({ from: pos, insert: delta.insert as string });
			} else if (delta.delete != null) {
				changes.push({ from: pos, to: pos + delta.delete, insert: "" });
				pos += delta.delete;
			} else if (delta.retain != null) {
				pos += delta.retain;
			}
		}
		this.editor.dispatch({ changes, annotations: syncDispatchAnnotations(this.editor) });
	};

	update(update: ViewUpdate): void {
		if (this.destroyed || !update.docChanged) return;
		if (update.transactions.length > 0 && update.transactions[0].annotation(ySyncAnnotation) === (this.editor as never)) return;
		const { ytext, canWrite } = this.binding;
		if (!canWrite()) {
			// CodeMirror forbids dispatching inside its own update: restore the shared text right after it completes.
			queueMicrotask(() => {
				if (this.destroyed) return;
				this.editor.dispatch({
					changes: { from: 0, to: this.editor.state.doc.length, insert: ytext.toString() },
					annotations: syncDispatchAnnotations(this.editor),
				});
			});
			return;
		}
		const changes: TextChange[] = [];
		update.changes.iterChanges((from, to, _fromB, _toB, insert) => {
			changes.push({ from, to, insert: insert.sliceString(0, insert.length, "\n") });
		});
		ytext.doc?.transact(() => applyTextChanges(ytext, changes), this);
	}

	destroy(): void {
		if (this.destroyed) return;
		this.destroyed = true;
		this.binding.ytext.unobserve(this.observer);
	}
}

export interface LiveNodeHandle {
	release(): void;
	/**
	 * False once the binding is gone from the editor. Obsidian rebuilds an editor's whole state (`cm.setState`) whenever it shows
	 * a card's editor, and that silently drops everything that was appended to the old configuration.
	 */
	alive(): boolean;
}

/** Install on this editor only; Obsidian destroying the editor also releases the observer. */
export function bindLiveNode(editor: EditorView, binding: CardBinding): LiveNodeHandle {
	const compartment = new Compartment();
	let value: LiveNodePluginValue | undefined;
	const extension = ViewPlugin.define((view) => (value = new LiveNodePluginValue(view, binding)));
	editor.dispatch({ effects: StateEffect.appendConfig.of(compartment.of(extension)) });
	return {
		release: () => {
			// Obsidian may already have destroyed the editor when a node is released.
			if (value && !value.destroyed) {
				editor.dispatch({ effects: compartment.reconfigure([]) });
			}
			value = undefined;
		},
		alive: () => !!value && !value.destroyed,
	};
}
