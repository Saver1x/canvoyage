// Binds open markdown editors to shared notes: live text sync and remote cursors through y-codemirror.next.
// The core owns the file on disk until an editor attaches (see docs/ARCHITECTURE.md, "Single writer per file").
//
// Obsidian keeps ONE CodeMirror editor per pane and loads the next note into it when you navigate. Everything here is built around
// that: the live binding refuses (inside the editor's own transaction) to mirror a document change into the shared note once the
// pane shows another file, and a binding is only made after the editor demonstrably holds the file's text.
import { Compartment, EditorState, Prec, Transaction, type Extension } from "@codemirror/state";
import { EditorView, keymap, type ViewUpdate } from "@codemirror/view";
import { ySyncAnnotation, ySyncFacet, yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import { MarkdownView, type App, type TFile } from "obsidian";
import * as Y from "yjs";
import type { PublicUser } from "../../../shared/protocol.ts";
import { diffTextChanges, mergeText, normalizeNoteText, setYTextContent } from "../../../shared/text-diff.ts";
import { ORIGIN_VIEW, type Logger, type MarkdownDocSync, type Unsub } from "../core/types.ts";
import type { ProjectRuntime } from "./projects.ts";
import { getPatcher } from "../vendor/relay/index.ts";

export interface MarkdownBinderDeps {
	app: App;
	log: Logger;
	presenceUser: () => PublicUser | null;
	runtimeForPath: (path: string) => ProjectRuntime | null;
	/** Ask for a prompt look at every editor (the binding of one was just removed from inside a transaction). */
	requestRefresh?: () => void;
}

interface Binding {
	path: string;
	file: TFile;
	sync: MarkdownDocSync;
	offWrite: Unsub;
	/** Owned here (not by yCollab) so that it can be destroyed with the binding: an UndoManager listens to the document for as long as it lives. */
	undoManager: Y.UndoManager;
}

/**
 * The part that stops the mirror. A document change that is not the binding's own is let through (it is the user typing) except:
 *  - once the pane shows another file, the change is the next file being loaded: it is tagged as the binding's own (so ySync ignores it)
 *    and the binding is removed in the same transaction;
 *  - Obsidian putting the text of the FILE into the buffer (`userEvent: "set"`: a reload after the file changed on disk, or a sibling view's
 *    save coming back) is never typing. The disk text lags behind the shared text by up to a couple of seconds, so mirroring it would
 *    undo the latest keystrokes for everybody. If the text really differs, the binding is removed in the same transaction and the next refresh
 *    binds again through the three-way merge; if it is identical, nothing is mirrored at all.
 */
export function bindingGuard(compartment: Compartment, stillBound: () => boolean): Extension {
	return EditorState.transactionExtender.of((tr) => {
		if (!tr.docChanged) return null;
		if (tr.annotation(ySyncAnnotation) !== undefined) return null;
		const conf = tr.startState.facet(ySyncFacet);
		if (conf && tr.isUserEvent("set")) {
			const identical = tr.newDoc.eq(tr.startState.doc);
			return { effects: identical ? [] : [compartment.reconfigure([])], annotations: [ySyncAnnotation.of(conf)] };
		}
		if (stillBound()) return null;
		return {
			effects: compartment.reconfigure([]),
			annotations: conf ? [ySyncAnnotation.of(conf)] : [],
		};
	});
}

export class MarkdownBinder {
	/** One compartment shared by every editor; register `extension` once with the plugin. */
	private compartment = new Compartment();
	/** The write lock of a bound editor lives in its own compartment, so that a change of role never rebuilds yCollab (and with it undo). */
	private lock = new Compartment();
	readonly extension: Extension = [this.compartment.of([]), EditorView.updateListener.of((update) => this.onEditorUpdate(update))];
	private bindings = new Map<EditorView, Binding>();
	private pending = new Set<EditorView>();
	private attaching = new Set<string>();
	/** Markdown views whose writes are reported to the sync, with the function that removes the hook. */
	private writeHooks = new Map<MarkdownView, () => void>();
	/** How many editors currently hold each path; the first one attaches the file, the last one detaches it. */
	private holders = new Map<string, number>();
	private deps: MarkdownBinderDeps;
	private enabled = true;
	private missingCompartmentReported = false;

	constructor(deps: MarkdownBinderDeps) {
		this.deps = deps;
	}

	setEnabled(enabled: boolean): void {
		this.enabled = enabled;
		if (!enabled) this.destroyAll();
		else this.refresh();
	}

	/**
	 * `readOnly` and `editable` are "first provider wins" facets and Obsidian provides its own: a viewer's lock must outrank them.
	 * An editor adds nothing, so Obsidian's own read-only states (a file still loading, for instance) are never overridden.
	 */
	private lockExtension(canWrite: boolean): Extension {
		return canWrite ? [] : [Prec.highest(EditorState.readOnly.of(true)), Prec.highest(EditorView.editable.of(false))];
	}

	private collabExtension(sync: MarkdownDocSync, stillBound: () => boolean, undoManager: Y.UndoManager): Extension {
		return [
			bindingGuard(this.compartment, stillBound),
			Prec.highest(keymap.of(yUndoManagerKeymap)),
			yCollab(sync.ytext, sync.awareness, { undoManager }),
			this.lock.of(this.lockExtension(sync.canWrite)),
		];
	}

	/** An editor lost its binding without anybody asking (the guard removed it inside a transaction): bind it again soon. */
	private onEditorUpdate(update: ViewUpdate): void {
		if (!update.docChanged || !this.bindings.has(update.view)) return;
		if (!update.state.facet(ySyncFacet)) this.deps.requestRefresh?.();
	}

	refresh(): void {
		const alive = new Set<EditorView>();
		if (this.enabled) {
			this.deps.app.workspace.iterateAllLeaves((leaf) => {
				const view = leaf.view;
				if (!(view instanceof MarkdownView)) return;
				const file = view.file;
				const cm = (view.editor as unknown as { cm?: EditorView } | undefined)?.cm;
				if (!file || !cm || file.extension !== "md") return;
				alive.add(cm);
				this.ensure(cm, file, view);
			});
		}
		for (const cm of [...this.bindings.keys()]) {
			if (!alive.has(cm)) this.unbind(cm);
		}
	}

	/**
	 * Obsidian writes a note it shows through the view's `writeData`. Telling the sync which writes are the editor's own lets it
	 * take in any other change of the file while it is open (Obsidian updating the links of the note after a rename).
	 */
	private watchWrites(mv: MarkdownView): boolean {
		if (this.writeHooks.has(mv)) return true;
		if (typeof (mv as unknown as { writeData?: unknown }).writeData !== "function") return false;
		const owner = () => this;
		const unpatch = getPatcher().patch(mv, {
			writeData(old: (...args: unknown[]) => unknown) {
				return function (this: unknown, ...args: unknown[]) {
					try {
						const [file, data] = args as [{ path?: unknown } | null, unknown];
						if (typeof data === "string" && typeof file?.path === "string") owner().deps.runtimeForPath(file.path)?.sync.markdown(file.path)?.noteViewWrite(data);
					} catch (error) {
						owner().deps.log.error("writeData hook failed", error);
					}
					return old.apply(this, args);
				};
			},
		});
		this.writeHooks.set(mv, unpatch);
		return true;
	}

	private ensure(cm: EditorView, file: TFile, mv: MarkdownView): void {
		const runtime = this.deps.runtimeForPath(file.path);
		const sync = runtime?.sync.markdown(file.path) ?? null;
		const existing = this.bindings.get(cm);
		if (existing) {
			if (existing.file !== file || existing.path !== file.path || existing.sync !== sync) {
				this.unbind(cm); // the pane shows another note now
			} else {
				// Obsidian loads a file (and re-initialises an editor) with `cm.setState(EditorState.create(...))`, which builds the editor's
				// configuration from scratch: the compartment is back to empty and the live binding is gone without any transaction. A record
				// that says "bound" is only true while the editor still carries the binding for this very text. When it is gone the note
				// stays attached and the editor is bound again IN PLACE: detaching and attaching the file in between would let the engine
				// write the shared text to disk and move its baseline under the (older) text the editor holds, and the merge would then
				// read that older text as a deliberate deletion.
				const live = cm.state.facet(ySyncFacet);
				if (live && live.ytext === sync?.ytext) return;
				if (sync && !this.pending.has(cm)) void this.bind(cm, file, sync, mv, existing);
				return;
			}
		}
		if (!runtime || !sync || this.pending.has(cm)) return;
		// A second editor of the same file must wait until the first one finished attaching, or the file would be attached twice.
		if ((this.holders.get(file.path) ?? 0) === 0 && this.attaching.has(file.path)) return;
		void this.bind(cm, file, sync, mv, null);
	}

	private editorOf(mv: MarkdownView): EditorView | undefined {
		return (mv.editor as unknown as { cm?: EditorView } | undefined)?.cm;
	}

	private stillValid(cm: EditorView, file: TFile, mv: MarkdownView): boolean {
		let valid = false;
		this.deps.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view === mv) valid = true;
		});
		return valid && mv.file === file && this.editorOf(mv) === cm;
	}

	private publishUser(sync: MarkdownDocSync): void {
		const user = this.deps.presenceUser();
		if (!user) return;
		sync.awareness.setLocalStateField("user", { id: user.id, name: user.name, color: user.color, colorLight: `${user.color}33`, avatarUrl: user.avatarUrl });
	}

	publishUsers(): void {
		for (const binding of this.bindings.values()) this.publishUser(binding.sync);
	}

	/** `previous` is the record of an editor that lost its live binding while the note stayed attached through it (see `ensure`). */
	private async bind(cm: EditorView, file: TFile, sync: MarkdownDocSync, mv: MarkdownView, previous: Binding | null): Promise<void> {
		const path = file.path;
		this.pending.add(cm);
		let attached = false; // true while THIS call owns a hold on the note that must be given back if it fails
		let undoManager: Y.UndoManager | null = null;
		try {
			// The pane can show a file before its text has been loaded into the editor. Only an editor that holds exactly the file's
			// text (or whose unsaved typing is saved a moment later) is bound; otherwise try again at the next refresh.
			const onDisk = await this.deps.app.vault.read(file);
			if (!this.stillValid(cm, file, mv)) return;
			const editorText = cm.state.doc.toString();
			if (normalizeNoteText(onDisk) !== normalizeNoteText(editorText)) return;
			const holders = this.holders.get(path) ?? 0;
			if (this.watchWrites(mv)) sync.trackViewWrites();
			let text: string;
			let merging = false; // this call merged the editor's text into the shared note
			if (previous) {
				// Already attached through this editor: merge what it holds now (three-way, against what the disk held last).
				text = await sync.attachView(editorText);
				merging = true;
			} else if (holders === 0) {
				this.attaching.add(path);
				try {
					text = await sync.attachView(editorText);
				} finally {
					this.attaching.delete(path);
				}
				attached = true;
				merging = true;
				this.holders.set(path, (this.holders.get(path) ?? 0) + 1);
			} else {
				this.holders.set(path, holders + 1);
				attached = true;
				text = sync.ytext.toString();
			}
			if (!this.stillValid(cm, file, mv)) {
				if (attached) this.release(path, sync); // a rebinding editor that vanished is cleaned up by the next refresh
				return;
			}
			// The user may have typed while the merge was running: fold those edits in before the live binding starts.
			let finalText = text;
			const current = cm.state.doc.toString();
			if (current !== editorText && merging) {
				finalText = mergeText(editorText, text, current).text;
				if (finalText !== text) setYTextContent(sync.ytext, finalText, ORIGIN_VIEW);
			}
			if (cm.state.doc.toString() !== finalText) {
				cm.dispatch({
					changes: diffTextChanges(cm.state.doc.toString(), finalText),
					annotations: Transaction.addToHistory.of(false),
				});
			}
			this.publishUser(sync);
			const stillBound = () => mv.file === file && this.editorOf(mv) === cm;
			undoManager = new Y.UndoManager(sync.ytext);
			cm.dispatch({ effects: this.compartment.reconfigure(this.collabExtension(sync, stillBound, undoManager)) });
			if (!cm.state.facet(ySyncFacet)) {
				// The registered extension (and with it the compartment) is not part of this editor: a live binding is impossible here.
				// Without the binding the file would be handed back to the engine at detach, so do not pretend it worked.
				this.deps.log.error("live note sync could not be installed in this editor", path);
				if (!this.missingCompartmentReported) {
					this.missingCompartmentReported = true;
					this.deps.log.warn("Canvoyage: this editor does not carry the plugin's editor extension; notes sync through files only.");
				}
				undoManager.destroy();
				undoManager = null;
				if (attached) this.release(path, sync);
				attached = false;
				return;
			}
			const manager = undoManager;
			const offWrite = sync.onWriteAccessChange(() => {
				try {
					// Only this editor's lock changes, and only while the editor still carries the binding for this very note: right after a
					// navigation the editor shows another file until the next refresh, and nothing may be installed on it for the old note.
					if (!this.stillValid(cm, file, mv) || cm.state.facet(ySyncFacet)?.ytext !== sync.ytext) return;
					cm.dispatch({ effects: this.lock.reconfigure(this.lockExtension(sync.canWrite)) });
				} catch (error) {
					this.deps.log.warn("could not update editor access", error);
				}
			});
			if (previous) {
				previous.offWrite();
				previous.undoManager.destroy();
			}
			this.bindings.set(cm, { path, file, sync, offWrite, undoManager: manager });
			undoManager = null; // now owned by the binding
		} catch (error) {
			this.deps.log.error("could not bind markdown editor", path, error);
			undoManager?.destroy();
			if (attached) this.release(path, sync);
		} finally {
			this.pending.delete(cm);
		}
	}

	private release(path: string, sync: MarkdownDocSync): void {
		const left = (this.holders.get(path) ?? 1) - 1;
		if (left <= 0) {
			this.holders.delete(path);
			try {
				// y-codemirror.next never clears the caret it published: without this every note this person ever looked at would keep
				// showing their last caret to everybody until the end of the session.
				sync.awareness.setLocalStateField("cursor", null);
			} catch {
				/* the document is already closed */
			}
			try {
				sync.detachView();
			} catch (error) {
				this.deps.log.error("detachView failed", path, error);
			}
		} else {
			this.holders.set(path, left);
		}
	}

	private unbind(cm: EditorView): void {
		const binding = this.bindings.get(cm);
		if (!binding) return;
		this.bindings.delete(cm);
		binding.offWrite();
		try {
			cm.dispatch({ effects: this.compartment.reconfigure([]) });
		} catch {
			/* Obsidian already destroyed this editor */
		}
		binding.undoManager.destroy();
		this.release(binding.path, binding.sync);
	}

	destroyAll(): void {
		for (const cm of [...this.bindings.keys()]) this.unbind(cm);
		for (const unpatch of this.writeHooks.values()) unpatch();
		this.writeHooks.clear();
	}
}
