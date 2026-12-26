// Binds open Obsidian canvas views to shared canvas documents.
//
// The approach (patching the view and canvas methods, importing remote data with canvas.importData, ownership checks for reused
// views, binding text cards to Y.Text) is adapted from Relay (https://github.com/No-Instructions/Relay, MIT,
// Copyright (c) 2024 No Instructions, LLC): src/CanvasPlugin.ts. The single-writer rule and the merge policy come from the core.
import { Notice, TFile, type App } from "obsidian";
import * as Y from "yjs";
import type { EditorView } from "@codemirror/view";
import { areCanvasDataEqual, areObjectsEqual, parseCanvasJson, viewDataBelongsToFile, type CanvasJson } from "../../../shared/canvas-data.ts";
import { kindForPath, sniffFile, toProjectPath, toVaultPath, withSuffix } from "../../../shared/files.ts";
import { sha256Hex } from "../../../shared/hash.ts";
import { colorForId, type PublicUser } from "../../../shared/protocol.ts";
import { applyTextChanges, diffTextChanges, mergeText } from "../../../shared/text-diff.ts";
import { ORIGIN_VIEW, type CanvasChange, type CanvasDocSync, type Host, type Logger, type Unsub } from "../core/types.ts";
import { tr } from "./lang.ts";
import {
	CANVAS_PING_FIELD,
	CanvasPresencePlugin,
	checkCanvasInternals,
	getPatcher,
	iterateCanvasViews,
	readCanvasPing,
	systemTimeProvider,
	type CanvasNode,
	type CanvasView,
	type ObsidianCanvas,
	type PresenceHost,
} from "../vendor/relay/index.ts";
import { LiveNodePluginValue, bindLiveNode, syncDispatchAnnotations, type LiveNodeHandle } from "./card-binding.ts";
import type { ProjectRuntime } from "./projects.ts";
import type { PluginSettings } from "./settings.ts";

/** The embedded editor of a canvas card: an Obsidian view that is not typed by the public API. */
interface EmbedEditorView {
	file?: TFile | null;
	editor?: { cm?: EditorView };
	showEditor?: (...args: unknown[]) => unknown;
	destroyEditor?: (...args: unknown[]) => unknown;
}

type RenderedCanvasNode = CanvasNode & { child?: EmbedEditorView; render?: () => void };

type BinderHost = Pick<Host, "exists" | "readBinary" | "writeBinary">;

export interface CanvasBinderDeps {
	app: App;
	host: BinderHost;
	log: Logger;
	settings: () => PluginSettings;
	presenceUser: () => PublicUser | null;
	runtimeForPath: (path: string) => ProjectRuntime | null;
	/** Ask the binder to re-evaluate every open view now (a view started showing another file). */
	requestRefresh?: () => void;
}

function viewJson(canvas: ObsidianCanvas): CanvasJson {
	const data = canvas.getData() as unknown as CanvasJson;
	return { nodes: data.nodes ?? [], edges: data.edges ?? [] };
}

/**
 * How many bindings (open views of the same canvas, e.g. two panes) currently hold a shared canvas. Only the first one attaches the
 * file to the view-owned state and only the last one gives it back to the engine.
 */
const holders = new WeakMap<object, number>();

/** One undo history per shared canvas, shared by the panes that show it. It holds this person's own changes only. */
const histories = new WeakMap<object, { manager: Y.UndoManager; users: number }>();

function acquireHistory(sync: CanvasDocSync): Y.UndoManager {
	let entry = histories.get(sync);
	if (!entry) {
		const manager = new Y.UndoManager(sync.ydoc, {
			// what the view saves after the person changed something, and what they type into a card
			trackedOrigins: new Set<unknown>([ORIGIN_VIEW, LiveNodePluginValue]),
			captureTimeout: 600,
			// A save that changed nothing must not become a step, and must not throw away what can be redone.
			captureTransaction: (transaction) => transaction.changed.size > 0,
		});
		entry = { manager, users: 0 };
		histories.set(sync, entry);
	}
	entry.users++;
	return entry.manager;
}

function releaseHistory(sync: CanvasDocSync): void {
	const entry = histories.get(sync);
	if (!entry || --entry.users > 0) return;
	histories.delete(sync);
	entry.manager.destroy();
}

/** Adoption only ever looks at files that were created a moment ago: what a paste or a drop creates. */
const FRESH_FILE_MS = 3 * 60 * 1000;

export class CanvasViewBinding {
	readonly view: CanvasView;
	readonly sync: CanvasDocSync;
	readonly path: string;
	/** The file this view showed when the binding was made. Obsidian reuses a view for other files, so every hook compares it. */
	private readonly file: TFile | null;
	private holding = false;
	private primary = false;
	private rejectedFiles = new Set<string>();
	private deps: CanvasBinderDeps;
	private runtime: ProjectRuntime;
	private canvas: ObsidianCanvas;
	private unsubs: Unsub[] = [];
	private owned = false;
	private ready = false;
	private undoInstalled = false;
	private destroyed = false;
	private reconciling = false;
	private reconcileAgain = false;
	private needsImport = false;
	private adoptionSaveQueued = false;
	private adopting = new Set<string>();
	private presence: CanvasPresencePlugin | null = null;
	private cardBindings = new Map<CanvasNode, { child: EmbedEditorView; release: () => void }>();
	private nodeHooks = new Map<CanvasNode, () => void>();
	private lastPointer: { x: number; y: number } | null = null;
	private seenPings = new Map<number, string>();
	/**
	 * Cards made in THIS view by this person just now (paste, drop, the menu): only these may be adopted automatically (see `adoptionCandidates`).
	 * Cards that were loaded with the file, or arrived from the shared canvas, are not here, whoever the shared `authors` map says wrote them.
	 */
	private localNodeIds = new Set<string>();
	/** Depth counters: while above zero, cards that appear were loaded (`loading`) or imported by us (`importing`), not made locally. */
	private loading = 0;
	private importing = 0;
	private followTimer: ReturnType<typeof setInterval> | null = null;
	private followId: string | null = null;

	constructor(deps: CanvasBinderDeps, runtime: ProjectRuntime, view: CanvasView, sync: CanvasDocSync) {
		this.deps = deps;
		this.runtime = runtime;
		this.view = view;
		this.file = view.file ?? null;
		this.canvas = view.canvas;
		this.sync = sync;
		this.path = sync.path;
	}

	private log(...args: unknown[]): void {
		this.deps.log.debug("[canvas]", this.path, ...args);
	}

	/**
	 * True when the view now shows another file. Obsidian loads the next canvas into the same view object, and every hook below is
	 * installed on that object, so a stale binding would push the other canvas into this shared document.
	 */
	private stale(): boolean {
		if (this.destroyed) return true;
		if (this.view.file === this.file) return false;
		this.owned = false;
		this.ready = false;
		this.deps.requestRefresh?.();
		return true;
	}

	install(): void {
		const owner = () => this;
		const patcher = getPatcher();
		this.holding = true;
		const held = holders.get(this.sync) ?? 0;
		this.primary = held === 0;
		holders.set(this.sync, held + 1);
		this.publishUser();

		this.unsubs.push(
			patcher.patch(this.view, {
				setViewData(old: (...args: unknown[]) => unknown) {
					return function (this: unknown, data: string, clear: boolean) {
						// Cards that Obsidian creates while loading a file are loaded, not made by this person just now.
						const self = owner();
						self.loading++;
						let res: unknown;
						try {
							res = old.call(this, data, clear);
						} finally {
							self.loading--;
						}
						try {
							owner().onViewLoaded(clear);
						} catch (error) {
							owner().deps.log.error("setViewData hook failed", error);
						}
						return res;
					};
				},
			}),
			patcher.patch(this.canvas, this.saveHooks()),
		);
		this.installWriteTracking();
		this.installReadOnly();
		this.installNodeLifecycle();
		this.unsubs.push(this.sync.onChange((change) => this.onDocChange(change)));
		this.installPointerTracking();
		this.installPings();
		// Two panes showing the same canvas share one awareness: only the first draws and publishes the cursors.
		if (this.primary && this.deps.settings().showCursors) this.installPresence();
		void this.verifyOwnership();
	}

	/**
	 * Obsidian writes an open canvas through `writeData`. Telling the sync which writes are the view's own lets it take in any
	 * other change of the file (Obsidian updating the links of the canvas after a rename does not go through the view).
	 */
	private installWriteTracking(): void {
		if (typeof (this.view as unknown as { writeData?: unknown }).writeData !== "function") return;
		const owner = () => this;
		this.sync.trackViewWrites();
		this.unsubs.push(
			getPatcher().patch(this.view, {
				writeData(old: (...args: unknown[]) => unknown) {
					return function (this: unknown, ...args: unknown[]) {
						try {
							const [file, data] = args as [{ path?: unknown } | null, unknown];
							if (typeof data === "string" && file?.path === owner().sync.path) owner().sync.noteViewWrite(data);
						} catch (error) {
							owner().deps.log.error("writeData hook failed", error);
						}
						return old.apply(this, args);
					};
				},
			}),
		);
	}

	/**
	 * Every path by which Obsidian's canvas hands its data to the view for saving: `requestSave` (every edit), `applyHistory` (undo and redo)
	 * and `overrideHistory` (an image card correcting its size after the picture loaded). Each is followed by a look at what the view now shows.
	 */
	private saveHooks(): Record<string, unknown> {
		const owner = () => this;
		const after = (name: string, look = () => owner().onViewSaved()) => (old: (...args: unknown[]) => unknown) =>
			function (this: unknown, ...args: unknown[]) {
				const res = old.apply(this, args);
				try {
					look();
				} catch (error) {
					owner().deps.log.error(`${name} hook failed`, error);
				}
				return res;
			};
		const hooks: Record<string, unknown> = { requestSave: after("requestSave"), applyHistory: after("applyHistory") };
		if (typeof (this.canvas as unknown as { overrideHistory?: unknown }).overrideHistory === "function") {
			// Obsidian corrects a card by itself (a picture that finished loading): nothing the person would want to take back.
			hooks.overrideHistory = after("overrideHistory", () => owner().notUndoable(() => owner().onViewSaved()));
		}
		return hooks;
	}

	// ------------------------------------------------------------------------------------------
	// undo: Ctrl+Z takes back this person's own changes, never somebody else's
	// ------------------------------------------------------------------------------------------

	/**
	 * Obsidian's canvas history keeps whole snapshots. Going back to a snapshot from before somebody else's change would delete
	 * what they made, for everyone, so on a shared canvas undo and redo use a history of this person's own edits instead.
	 */
	private installUndo(): void {
		if (this.undoInstalled || this.destroyed) return;
		const canvas = this.canvas as unknown as {
			undo?: () => void;
			redo?: () => void;
			history?: { canUndo?: () => boolean; canRedo?: () => boolean };
			updateHistoryUI?: () => void;
		};
		if (typeof canvas.undo !== "function" || typeof canvas.redo !== "function") return;
		this.undoInstalled = true;
		const manager = acquireHistory(this.sync);
		const refresh = () => {
			try {
				canvas.updateHistoryUI?.();
			} catch (error) {
				this.log("could not refresh the undo buttons", error);
			}
		};
		const owner = () => this;
		const step = (run: () => void) => (old: (...args: unknown[]) => unknown) =>
			function (this: unknown, ...args: unknown[]) {
				const self = owner();
				if (self.stale()) return old.apply(this, args);
				if (self.sync.canWrite) run();
				refresh();
				return undefined;
			};
		const patcher = getPatcher();
		const unpatch = [patcher.patch(canvas, { undo: step(() => manager.undo()), redo: step(() => manager.redo()) })];
		const history = canvas.history;
		if (history && typeof history.canUndo === "function" && typeof history.canRedo === "function") {
			unpatch.push(patcher.patch(history, { canUndo: () => () => manager.canUndo(), canRedo: () => () => manager.canRedo() }));
		}
		manager.on("stack-item-added", refresh);
		manager.on("stack-item-popped", refresh);
		this.unsubs.push(() => {
			for (const off of unpatch) off();
			manager.off("stack-item-added", refresh);
			manager.off("stack-item-popped", refresh);
			releaseHistory(this.sync);
			refresh();
		});
		refresh();
	}

	/** Runs a save of the view that is not this person's doing (it shows what arrived): it must not become an undo step. */
	private notUndoable<T>(run: () => T): T {
		const tracked = histories.get(this.sync)?.manager.trackedOrigins;
		if (!tracked?.has(ORIGIN_VIEW)) return run();
		tracked.delete(ORIGIN_VIEW);
		try {
			return run();
		} finally {
			tracked.add(ORIGIN_VIEW);
		}
	}

	private saveReceived(): void {
		this.notUndoable(() => this.canvas.requestSave());
	}

	// ------------------------------------------------------------------------------------------
	// ownership of the rendered data (Obsidian reuses canvas views across file switches)
	// ------------------------------------------------------------------------------------------

	private async verifyOwnership(): Promise<void> {
		if (this.owned || this.stale()) return;
		const file = this.view.file;
		if (!file || file.path !== this.path) return;
		try {
			const raw = await this.deps.app.vault.cachedRead(file);
			if (this.owned || this.destroyed || this.view.file !== file) return;
			const disk = parseCanvasJson(raw);
			if (!disk) return;
			if (viewDataBelongsToFile(viewJson(this.canvas), this.sync.exportData(), disk)) {
				this.log("ownership established from rendered content");
				this.setOwned();
			}
		} catch (error) {
			this.log("ownership check failed", error);
		}
	}

	private setOwned(): void {
		if (this.owned) return;
		this.owned = true;
		void this.reconcile();
	}

	private onViewLoaded(_clear: boolean): void {
		this.localNodeIds.clear(); // whatever the view shows after a load was loaded, not made just now
		if (this.stale()) return; // the view was given another file: nothing it loads belongs to this shared canvas
		// A load into a view that already shows this canvas (`clear` false: Obsidian ingested the text of the FILE, which lags behind the shared
		// canvas by up to a couple of seconds; a sibling view's save coming back does exactly that) is merged, never pushed as it stands:
		// pushing would delete every card that was added after that text was written. The merge compares it with the text the disk held last,
		// so only what it really changed counts.
		if (this.owned) {
			void this.reconcile();
			return;
		}
		this.setOwned();
	}

	private onViewSaved(): void {
		if (this.stale()) return;
		if (!this.owned) {
			// A native save writes the rendered data into the file, which makes that data the file's own.
			this.setOwned();
			return;
		}
		this.pushView();
	}

	/**
	 * What the view shows, with one correction: a card whose editor is bound to its Y.Text can hold typing that Obsidian's own
	 * text buffer has not caught up with yet, so for those cards the shared text is the truth. Pushing the stale buffer back
	 * would erase the characters just typed.
	 */
	private currentViewData(): CanvasJson {
		const data = viewJson(this.canvas);
		return {
			nodes: data.nodes.map((n) => {
				if (n.type !== "text") return n;
				const live = this.canvas.nodes.get(n.id);
				if (live && live.isEditing && this.cardBindings.has(live)) return { ...n, text: this.sync.textOf(n.id).toString() };
				return n;
			}),
			edges: data.edges,
		};
	}

	private pushView(): void {
		if (!this.owned || this.stale()) return;
		const data = this.currentViewData();
		this.sync.applyViewData(data);
		this.scheduleAdoption(data);
	}

	// ------------------------------------------------------------------------------------------
	// images and files that live outside the shared folder
	// ------------------------------------------------------------------------------------------

	/**
	 * Obsidian saves a pasted or dropped image into the vault's attachment folder (by default the vault root), which is usually
	 * NOT inside the shared folder, so friends would see "file not found". A file card that points outside the project at a
	 * file that was created a moment ago (what a paste or a drop does) is copied to `<project>/attachments/` and re-pointed.
	 *
	 * Safety: the path of a card can come from another participant (and so can the `authors` entry that says who wrote it), so the
	 * automatic path acts only on cards that were created in this view by this person just now, on files of this vault, and only
	 * when the file is fresh. Otherwise a peer could make this client copy and publish any image or pdf it can name.
	 * `force` (the explicit command, after a confirmation that lists the files) also takes older cards, but still only ones this
	 * person made (here just now, or recorded as theirs).
	 */
	private adoptionCandidates(data: CanvasJson, force: boolean): string[] {
		const root = this.runtime.link.rootPath;
		const me = this.deps.presenceUser()?.id;
		const found = new Set<string>();
		for (const node of data.nodes) {
			if (node.type !== "file" || typeof node.file !== "string") continue;
			if (toProjectPath(root, node.file) !== null) continue;
			if (kindForPath(node.file) !== "blob" || this.adopting.has(node.file)) continue;
			const author = this.sync.authorOf(node.id);
			if (author && author.userId !== me) continue;
			const madeHere = this.localNodeIds.has(node.id);
			if (!madeHere && !(force && author && author.userId === me)) continue;
			const file = this.deps.app.vault.getAbstractFileByPath(node.file);
			if (!(file instanceof TFile)) continue;
			if (!force && Date.now() - file.stat.ctime > FRESH_FILE_MS) continue;
			if (this.rejectedFiles.has(`${file.path}|${file.stat.size}|${file.stat.mtime}`)) continue;
			found.add(node.file);
		}
		return [...found];
	}

	private scheduleAdoption(data: CanvasJson, force = false): Promise<void> {
		if (!this.sync.canWrite || this.stale()) return Promise.resolve();
		const outside = this.adoptionCandidates(data, force);
		if (outside.length === 0) return Promise.resolve();
		for (const path of outside) this.adopting.add(path);
		return this.adoptFiles(outside)
			.catch((error) => this.deps.log.error("adopting files failed", error))
			.finally(() => {
				for (const path of outside) this.adopting.delete(path);
			});
	}

	/** The explicit command: gather every outside image card of this canvas (not written by somebody else) into the project. */
	adoptAllOutsideFiles(): Promise<number> {
		const before = this.adoptionCandidates(this.currentViewData(), true).length;
		return this.scheduleAdoption(this.currentViewData(), true).then(() => before);
	}

	countOutsideFiles(): number {
		return this.adoptionCandidates(this.currentViewData(), true).length;
	}

	/** The files `adoptAllOutsideFiles` would copy, for the confirmation that precedes it. */
	listOutsideFiles(): string[] {
		return this.adoptionCandidates(this.currentViewData(), true);
	}

	private async pickAttachmentTarget(root: string, baseName: string, hash: string, host: BinderHost): Promise<{ path: string; isNew: boolean }> {
		const dir = toVaultPath(root, "attachments");
		let candidate = `${dir}/${baseName}`;
		for (let n = 2; n < 100; n++) {
			if (!(await host.exists(candidate))) return { path: candidate, isNew: true };
			try {
				if ((await sha256Hex(await host.readBinary(candidate))) === hash) return { path: candidate, isNew: false };
			} catch {
				/* unreadable: try the next name */
			}
			candidate = `${dir}/${withSuffix(baseName, ` (${n})`)}`;
		}
		throw new Error("too many files with the same name");
	}

	private isFreshPastedImage(path: string): boolean {
		const file = this.deps.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return false;
		if (!/^Pasted image \d{8,}[\w ()-]*\.\w+$/i.test(file.name)) return false;
		if (Date.now() - file.stat.ctime > 5 * 60 * 1000) return false;
		// Moving is only safe when this canvas is the only thing that links to the file.
		const resolved = this.deps.app.metadataCache.resolvedLinks;
		for (const [source, targets] of Object.entries(resolved)) {
			if (source !== this.path && targets[path]) return false;
		}
		return true;
	}

	private async adoptFiles(paths: string[]): Promise<void> {
		const root = this.runtime.link.rootPath;
		const host = this.deps.host;
		const limit = this.runtime.conn.limits?.maxBlobBytes ?? 50 * 1024 * 1024;
		const moved = new Map<string, string>();
		const trash: string[] = [];
		for (const path of paths) {
			const indexed = this.deps.app.vault.getAbstractFileByPath(path);
			// A file that cannot be shared is remembered (by size and modification time) so that every save does not read it again.
			const rejectKey = indexed instanceof TFile ? `${indexed.path}|${indexed.stat.size}|${indexed.stat.mtime}` : path;
			try {
				if (indexed instanceof TFile && indexed.stat.size > limit) {
					this.rejectedFiles.add(rejectKey);
					new Notice(tr(`«${indexed.name}» больше лимита сервера (${Math.round(limit / 1048576)} МБ): друзья её не получат.`, `"${indexed.name}" exceeds the server limit (${Math.round(limit / 1048576)} MB): friends will not get it.`));
					continue;
				}
				const bytes = await host.readBinary(path);
				const name = path.slice(path.lastIndexOf("/") + 1);
				if (bytes.length > limit) {
					this.rejectedFiles.add(rejectKey);
					new Notice(tr(`«${name}» больше лимита сервера (${Math.round(limit / 1048576)} МБ): друзья её не получат.`, `"${name}" exceeds the server limit (${Math.round(limit / 1048576)} MB): friends will not get it.`));
					continue;
				}
				const sniff = sniffFile(name, bytes);
				if (!sniff.ok) {
					this.rejectedFiles.add(rejectKey);
					new Notice(tr(`«${name}» не подходит для общей папки: ${sniff.reason}`, `"${name}" cannot be shared: ${sniff.reason}`));
					continue;
				}
				const target = await this.pickAttachmentTarget(root, name, await sha256Hex(bytes), host);
				if (target.isNew) await host.writeBinary(target.path, bytes);
				moved.set(path, target.path);
				if (this.isFreshPastedImage(path)) trash.push(path);
			} catch (error) {
				this.rejectedFiles.add(rejectKey);
				this.log("could not adopt", path, error);
			}
		}
		if (moved.size === 0 || this.stale()) return;
		const current = this.currentViewData();
		const rewritten: CanvasJson = {
			nodes: current.nodes.map((n) => (n.type === "file" && typeof n.file === "string" && moved.has(n.file) ? { ...n, file: moved.get(n.file) as string } : n)),
			edges: current.edges,
		};
		this.importData(rewritten);
		// Not a step of its own: undoing it would point the card back at a file the others do not have.
		this.saveReceived();
		for (const path of trash) {
			const file = this.deps.app.vault.getAbstractFileByPath(path);
			if (file instanceof TFile) void this.deps.app.fileManager.trashFile(file).catch(() => undefined);
		}
	}

	/** Merge the shared canvas into the view after a load; repeats while the user changes the canvas during the wait. */
	private async reconcile(): Promise<void> {
		if (this.reconciling) {
			this.reconcileAgain = true;
			return;
		}
		this.reconciling = true;
		try {
			for (let attempt = 0; attempt < 3 && !this.destroyed && this.owned; attempt++) {
				if (this.stale()) return;
				const before = this.currentViewData();
				const merged = await this.sync.attachView(before);
				// The view may have been given another file while the merge ran: its data must not touch this canvas.
				if (this.stale() || !this.owned) return;
				if (!areCanvasDataEqual(before, this.currentViewData())) continue;
				if (merged) {
					this.importData(merged);
					this.saveReceived();
				}
				this.ready = true;
				break;
			}
			if (this.needsImport) {
				this.needsImport = false;
				this.importData(this.sync.exportData());
				this.saveReceived();
			}
			if (this.ready) {
				this.installUndo();
				for (const node of this.canvas.nodes.values()) this.adoptEmbed(node);
				this.scheduleAdoption(this.currentViewData());
			}
		} catch (error) {
			this.deps.log.error("canvas reconcile failed", this.path, error);
		} finally {
			this.reconciling = false;
			if (this.reconcileAgain) {
				this.reconcileAgain = false;
				void this.reconcile();
			}
		}
	}

	// ------------------------------------------------------------------------------------------
	// remote changes -> view
	// ------------------------------------------------------------------------------------------

	private adoptNodeText(node: CanvasNode, text: string): boolean {
		if (!node.isEditing) {
			node.setText(text);
			return false;
		}
		// An open card editor is driven by the CM6 binding; assigning the node's own text keeps getData and the save path
		// on the shared value and leaves the editor to the binding.
		node.text = text;
		return true;
	}

	private requestSaveAfterAdoption(): void {
		if (this.adoptionSaveQueued) return;
		this.adoptionSaveQueued = true;
		void Promise.resolve().then(() => {
			this.adoptionSaveQueued = false;
			if (!this.destroyed) this.saveReceived();
		});
	}

	private importData(data: CanvasJson): void {
		for (const nodeData of data.nodes) {
			if (nodeData.type !== "text" || typeof nodeData.text !== "string") continue;
			const node = this.canvas.nodes.get(nodeData.id);
			if (node?.isEditing) this.adoptNodeText(node, nodeData.text);
		}
		this.importing++;
		try {
			this.canvas.importData(data as never, true);
		} finally {
			this.importing--;
		}
	}

	private onDocChange(change: CanvasChange): void {
		// The core does not report changes made by applyViewData itself, so everything arriving here must reach the view
		// (remote edits, and local ones such as a restored version).
		if (this.stale()) return;
		if (!this.owned) return;
		if (this.reconciling) {
			this.needsImport = true;
			return;
		}
		const nodes = new Map(change.data.nodes.map((n) => [n.id, n]));
		// A text-only change (somebody typing in a card) must not rebuild the whole canvas.
		const textOnly =
			change.edgeIds.length === 0 &&
			change.nodeIds.length > 0 &&
			change.nodeIds.every((id) => {
				const data = nodes.get(id);
				const node = this.canvas.nodes.get(id);
				if (!data || !node || data.type !== "text") return false;
				// Compared both ways: a field that was taken away (a colour set back to the default) is a change as well.
				const current = node.getData() as unknown as Record<string, unknown>;
				return areObjectsEqual({ ...current, text: undefined }, { ...data, text: undefined });
			});
		if (textOnly) {
			let adopted = false;
			for (const id of change.nodeIds) {
				const node = this.canvas.nodes.get(id);
				const text = nodes.get(id)?.text;
				if (node && typeof text === "string") {
					adopted = this.adoptNodeText(node, text) || adopted;
					this.canvas.markDirty(node);
				}
			}
			if (adopted) this.requestSaveAfterAdoption();
			else this.saveReceived();
		} else {
			this.importData(change.data);
			this.saveReceived();
			for (const id of change.nodeIds) {
				const node = this.canvas.nodes.get(id);
				if (node) {
					this.canvas.markMoved(node);
					this.canvas.markDirty(node);
					this.adoptEmbed(node);
				}
			}
		}
		this.highlightRecent(change.nodeIds);
	}

	private highlightRecent(ids: string[]): void {
		for (const id of ids) {
			const info = this.sync.authorOf(id);
			const el = this.canvas.nodes.get(id)?.nodeEl;
			if (!info || !el) continue;
			el.style.setProperty("--ct-author-color", this.colorOfUser(info.userId));
			el.classList.add("ct-recent");
			window.setTimeout(() => el.classList.remove("ct-recent"), 6000);
		}
	}

	private colorOfUser(userId: string): string {
		for (const state of this.sync.awareness.getStates().values()) {
			const user = (state as { user?: { id?: string; color?: string } }).user;
			if (user?.id === userId && user.color) return user.color;
		}
		return colorForId(userId).color;
	}

	// ------------------------------------------------------------------------------------------
	// read-only (viewer role)
	// ------------------------------------------------------------------------------------------

	private installReadOnly(): void {
		const canvas = this.canvas;
		if (typeof canvas.setReadonly !== "function") return;
		let forced = false;
		let previous = canvas.readonly;
		const owner = () => this;
		const refresh = () => {
			if (this.destroyed) return;
			if (!this.sync.canWrite) {
				if (!forced) previous = canvas.readonly;
				forced = true;
				canvas.setReadonly(true);
			} else if (forced) {
				forced = false;
				canvas.setReadonly(previous);
			}
		};
		this.unsubs.push(
			getPatcher().patch(canvas, {
				setReadonly(old: (readOnly: boolean) => void) {
					return function (this: ObsidianCanvas, readOnly: boolean) {
						old.call(this, readOnly || !owner().sync.canWrite);
					};
				},
			}),
			this.sync.onWriteAccessChange(refresh),
			() => {
				if (forced) canvas.setReadonly(previous);
			},
		);
		refresh();
	}

	// ------------------------------------------------------------------------------------------
	// text cards: live editing against Y.Text
	// ------------------------------------------------------------------------------------------

	private installNodeLifecycle(): void {
		const owner = () => this;
		const lifecycle: Record<string, unknown> = {};
		if (typeof this.canvas.addNode === "function") {
			lifecycle.addNode = (old: (...args: unknown[]) => unknown) =>
				function (this: unknown, node: CanvasNode, ...rest: unknown[]) {
					const res = old.call(this, node, ...rest);
					try {
						if (owner().importing === 0 && owner().loading === 0) owner().localNodeIds.add(node.id);
						owner().hookNode(node);
						if (!owner().owned) void owner().verifyOwnership();
					} catch (error) {
						owner().deps.log.error("addNode hook failed", error);
					}
					return res;
				};
		}
		if (typeof this.canvas.removeNode === "function") {
			lifecycle.removeNode = (old: (...args: unknown[]) => unknown) =>
				function (this: unknown, node: CanvasNode, ...rest: unknown[]) {
					try {
						owner().localNodeIds.delete(node.id);
						owner().unhookNode(node);
					} catch (error) {
						owner().deps.log.error("removeNode hook failed", error);
					}
					return old.call(this, node, ...rest);
				};
		}
		if (Object.keys(lifecycle).length > 0) this.unsubs.push(getPatcher().patch(this.canvas, lifecycle));
		for (const node of this.canvas.nodes.values()) this.hookNode(node);
	}

	private hookNode(node: CanvasNode): void {
		if (this.nodeHooks.has(node)) return;
		if (typeof (node as RenderedCanvasNode).render !== "function") return;
		const owner = () => this;
		const unpatch = getPatcher().patch(node, {
			render(old: (...args: unknown[]) => unknown) {
				return function (this: CanvasNode, ...args: unknown[]) {
					const res = old.apply(this, args);
					try {
						owner().adoptEmbed(this);
					} catch (error) {
						owner().deps.log.error("render hook failed", error);
					}
					return res;
				};
			},
		});
		this.nodeHooks.set(node, unpatch);
		this.adoptEmbed(node);
	}

	private unhookNode(node: CanvasNode): void {
		this.cardBindings.get(node)?.release();
		this.cardBindings.delete(node);
		const unpatch = this.nodeHooks.get(node);
		if (unpatch) {
			unpatch();
			this.nodeHooks.delete(node);
		}
	}

	private adoptEmbed(node: CanvasNode): void {
		if (!this.owned || !this.ready || this.destroyed) return;
		const child = (node as RenderedCanvasNode).child;
		const existing = this.cardBindings.get(node);
		if (existing && existing.child !== child) {
			existing.release();
			this.cardBindings.delete(node);
		}
		if (child && !child.file && node.getData().type === "text" && !this.cardBindings.has(node)) {
			this.cardBindings.set(node, { child, release: this.connectCardEditor(node, child) });
		}
	}

	/** Own the text card's lazily created editor, including one that is already open when the binding is made. */
	private connectCardEditor(node: CanvasNode, child: EmbedEditorView): () => void {
		let editor: EditorView | undefined;
		let handle: LiveNodeHandle | undefined;
		let released = false;
		let pendingEditor: EditorView | undefined;
		let pendingBase = "";
		const release = () => {
			handle?.release();
			handle = undefined;
			editor = undefined;
			pendingEditor = undefined;
			pendingBase = "";
		};
		const bind = () => {
			const cm = child.editor?.cm;
			if (released) return;
			if (cm !== undefined && cm === editor) {
				if (handle?.alive()) return;
				// Same view, but Obsidian rebuilt its state (that is what showing a card's editor does): the binding is gone. Bind again.
				release();
			}
			if (cm !== pendingEditor) {
				release();
				pendingEditor = cm;
				pendingBase = node.text;
			}
			if (!cm || !this.owned || this.view.file?.path !== this.path) return;
			const ytext = this.sync.textOf(node.id);
			const base = pendingBase;
			const edited = cm.state.doc.toString();
			const shared = ytext.toString();
			let merged = shared;
			if (this.sync.canWrite) {
				// node.text is the natively saved buffer; the editor can hold typing the native save has not delivered yet.
				const known = this.sync.exportData().nodes.some((n) => n.id === node.id);
				merged = known ? mergeText(base, shared, edited).text : edited;
			}
			if (merged !== shared) ytext.doc?.transact(() => applyTextChanges(ytext, diffTextChanges(shared, merged)), this);
			if (edited !== merged) cm.dispatch({ changes: diffTextChanges(edited, merged), annotations: syncDispatchAnnotations(cm) });
			node.text = merged;
			editor = cm;
			handle = bindLiveNode(cm, { ytext, canWrite: () => this.sync.canWrite });
			if (merged !== base || merged !== shared) this.requestSaveAfterAdoption();
		};
		const hooks: Record<string, unknown> = {};
		if (child.showEditor) {
			hooks.showEditor = (old: (...args: unknown[]) => unknown) =>
				function (this: EmbedEditorView, ...args: unknown[]) {
					const result = old.apply(this, args);
					bind();
					return result;
				};
		}
		if (child.destroyEditor) {
			hooks.destroyEditor = (old: (...args: unknown[]) => unknown) =>
				function (this: EmbedEditorView, ...args: unknown[]) {
					release();
					return old.apply(this, args);
				};
		}
		const unpatch = getPatcher().patch(child, hooks);
		bind();
		return () => {
			released = true;
			unpatch();
			release();
		};
	}

	// ------------------------------------------------------------------------------------------
	// presence: cursors (vendored from Relay), pings, follow
	// ------------------------------------------------------------------------------------------

	publishUser(): void {
		const user = this.deps.presenceUser();
		if (!user) return;
		const { color } = user;
		this.sync.awareness.setLocalStateField("user", { id: user.id, name: user.name, color, colorLight: `${color}33`, avatarUrl: user.avatarUrl });
	}

	private installPresence(): void {
		try {
			const report = checkCanvasInternals(this.canvas);
			if (report.degraded.length > 0) this.deps.log.warn("canvas presence will be degraded:", report.degraded.join("; "));
			if (report.fatal.length > 0) {
				// Obsidian changed something presence depends on: keep syncing content, skip the cursors rather than break the canvas.
				this.deps.log.warn("canvas presence disabled:", report.fatal.join("; "));
				return;
			}
			this.createPresence();
		} catch (error) {
			this.deps.log.error("canvas presence could not start", error);
			this.presence = null;
		}
	}

	private createPresence(): void {
		const awareness = this.sync.awareness;
		const runtime = this.runtime;
		const host: PresenceHost = {
			path: this.path,
			guid: this.sync.fileId,
			timeProvider: systemTimeProvider,
			get canPublishContent() {
				return runtime.conn.role === "owner" || runtime.conn.role === "editor";
			},
			getAwareness: () => awareness,
			subscribe: (_owner, callback) => runtime.onChange(callback),
			whenReady: () => Promise.resolve(),
			canUserWriteContent: (userId?: string) => {
				if (!userId) return true;
				const peer = runtime.conn.roster.find((u) => u.id === userId);
				return peer ? peer.role !== "viewer" : true;
			},
			subscribeToPermissionChanges: (callback) => this.sync.onWriteAccessChange(() => callback()),
			subscribeToPeerPermissionChanges: (callback) => runtime.conn.onRoster(() => callback()),
		};
		this.presence = new CanvasPresencePlugin(this.view, host, {
			resolveName: (user) => user?.name || (user?.id ? user.id : "?"),
		});
	}

	locateUser(userId: string): boolean {
		return this.presence?.locateUser(userId) ?? false;
	}

	follow(userId: string | null): void {
		this.followId = userId;
		if (this.followTimer !== null) {
			clearInterval(this.followTimer);
			this.followTimer = null;
		}
		if (!userId) return;
		this.followTimer = setInterval(() => {
			if (this.followId && !this.locateUser(this.followId)) this.log("followed user has no viewport");
		}, 500);
	}

	get following(): string | null {
		return this.followId;
	}

	private installPointerTracking(): void {
		const wrapper = this.canvas.wrapperEl;
		if (!wrapper) return;
		const onMove = (event: PointerEvent) => {
			try {
				this.lastPointer = this.canvas.posFromEvt(event);
			} catch {
				/* the canvas is not measured yet */
			}
		};
		const onDouble = (event: MouseEvent) => {
			if (!event.altKey) return;
			// Obsidian's own double-click handler (it makes a new card) gives up when the event is already defaultPrevented. This listener runs
			// in the capture phase, before Obsidian's, so Alt + double-click only pings and never leaves a stray card behind.
			event.preventDefault();
			try {
				const point = this.canvas.posFromEvt(event);
				this.ping(point.x, point.y);
			} catch {
				/* ignore */
			}
		};
		// every click or drag starts a new undo step, however quickly it follows the last one
		const onDown = () => histories.get(this.sync)?.manager.stopCapturing();
		wrapper.addEventListener("pointermove", onMove);
		wrapper.addEventListener("pointerdown", onDown, true);
		wrapper.addEventListener("dblclick", onDouble, true);
		this.unsubs.push(() => {
			wrapper.removeEventListener("pointermove", onMove);
			wrapper.removeEventListener("pointerdown", onDown, true);
			wrapper.removeEventListener("dblclick", onDouble, true);
		});
	}

	/** "Look here": every participant sees a ripple at this canvas position for a moment. */
	ping(x?: number, y?: number): boolean {
		const point = x !== undefined && y !== undefined ? { x, y } : this.lastPointer;
		if (!point) return false;
		const ping = { id: crypto.randomUUID(), x: Math.round(point.x), y: Math.round(point.y), t: Date.now() };
		this.sync.awareness.setLocalStateField(CANVAS_PING_FIELD, ping);
		const user = this.deps.presenceUser();
		this.showPing(ping.x, ping.y, user?.color ?? "#e03131", user?.name);
		return true;
	}

	private showPing(x: number, y: number, color: string, name?: string): void {
		const layer = this.canvas.canvasEl;
		if (!layer) return;
		const el = layer.createDiv({ cls: "ct-ping" });
		el.style.left = `${x}px`;
		el.style.top = `${y}px`;
		el.style.setProperty("--ct-ping-color", color);
		// Whose "look here" this is: a ripple alone does not say which of several people sent it.
		if (name) el.createDiv({ cls: "ct-ping-name", text: name });
		window.setTimeout(() => el.remove(), 3200);
	}

	private installPings(): void {
		const awareness = this.sync.awareness;
		// Judged by arrival, not by the sender's clock: a ping that was already in somebody's state when they appeared is old news,
		// a ping that arrives in an update of a person we already know is new.
		const onChange = ({ added, updated }: { added: number[]; updated: number[] }) => {
			for (const clientId of [...added, ...updated]) {
				if (clientId === awareness.clientID) continue;
				const state = awareness.getStates().get(clientId);
				const ping = readCanvasPing(state);
				if (!ping) {
					this.seenPings.delete(clientId);
					continue;
				}
				const known = this.seenPings.get(clientId);
				if (known === ping.id) continue;
				this.seenPings.set(clientId, ping.id);
				if (added.includes(clientId)) continue;
				const user = (state as { user?: { color?: string; name?: string } } | undefined)?.user;
				this.showPing(ping.x, ping.y, user?.color ?? "#e03131", typeof user?.name === "string" ? user.name.slice(0, 60) : undefined);
			}
		};
		awareness.on("change", onChange);
		this.unsubs.push(() => awareness.off("change", onChange));
	}

	destroy(): void {
		if (this.destroyed) return;
		this.destroyed = true;
		this.follow(null);
		for (const { release } of this.cardBindings.values()) {
			try {
				release();
			} catch (error) {
				this.deps.log.error("card release failed", error);
			}
		}
		this.cardBindings.clear();
		for (const unhook of this.nodeHooks.values()) {
			try {
				unhook();
			} catch (error) {
				this.deps.log.error("node unhook failed", error);
			}
		}
		this.nodeHooks.clear();
		try {
			this.presence?.destroy();
		} catch (error) {
			this.deps.log.error("presence destroy failed", error);
		}
		this.presence = null;
		for (const off of this.unsubs.splice(0)) {
			try {
				off();
			} catch (error) {
				this.deps.log.error("unpatch failed", error);
			}
		}
		if (this.primary) this.sync.awareness.setLocalStateField(CANVAS_PING_FIELD, null);
		// The engine takes the file back only when the last view showing it is gone.
		if (this.holding) {
			this.holding = false;
			const left = (holders.get(this.sync) ?? 1) - 1;
			if (left <= 0) {
				holders.delete(this.sync);
				this.sync.detachView();
			} else {
				holders.set(this.sync, left);
			}
		}
	}
}

/** Keeps one binding per open canvas view that belongs to a shared project. */
export class CanvasBinder {
	private bindings = new Map<CanvasView, CanvasViewBinding>();
	private deps: CanvasBinderDeps;
	private enabled = true;

	constructor(deps: CanvasBinderDeps) {
		this.deps = deps;
	}

	setEnabled(enabled: boolean): void {
		this.enabled = enabled;
		if (!enabled) this.destroyAll();
		else this.refresh();
	}

	refresh(): void {
		const seen = new Set<CanvasView>();
		if (this.enabled) {
			iterateCanvasViews(this.deps.app.workspace, (view) => {
				const file = view.file;
				if (!file || !view.canvas) return;
				const runtime = this.deps.runtimeForPath(file.path);
				const sync = runtime?.sync.canvas(file.path) ?? null;
				const existing = this.bindings.get(view);
				if (!runtime || !sync) {
					if (existing) {
						existing.destroy();
						this.bindings.delete(view);
					}
					return;
				}
				if (existing && existing.sync === sync && existing.path === file.path) {
					seen.add(view);
					return;
				}
				existing?.destroy();
				const binding = new CanvasViewBinding(this.deps, runtime, view, sync);
				try {
					binding.install();
					this.bindings.set(view, binding);
					seen.add(view);
				} catch (error) {
					this.deps.log.error("could not bind canvas view", file.path, error);
					// Whatever install() managed to patch before it failed must not stay behind.
					binding.destroy();
					this.bindings.delete(view);
				}
			});
		}
		for (const [view, binding] of [...this.bindings]) {
			if (!seen.has(view)) {
				binding.destroy();
				this.bindings.delete(view);
			}
		}
	}

	bindingFor(view: CanvasView | null): CanvasViewBinding | null {
		return view ? (this.bindings.get(view) ?? null) : null;
	}

	activeBinding(): CanvasViewBinding | null {
		const leaf = this.deps.app.workspace.getMostRecentLeaf();
		const view = leaf?.view as unknown as CanvasView | undefined;
		if (!view || view.getViewType?.() !== "canvas") return null;
		return this.bindingFor(view);
	}

	all(): CanvasViewBinding[] {
		return [...this.bindings.values()];
	}

	publishUser(): void {
		for (const binding of this.bindings.values()) binding.publishUser();
	}

	destroyAll(): void {
		for (const binding of this.bindings.values()) binding.destroy();
		this.bindings.clear();
	}
}

/** What the plugin needs from Obsidian's internal canvas objects; used by the diagnostics command. */
export function inspectCanvasInternals(canvas: ObsidianCanvas | undefined): Array<{ name: string; ok: boolean }> {
	const c = canvas as unknown as Record<string, unknown> | undefined;
	const fn = (name: string) => ({ name: `canvas.${name}()`, ok: !!c && typeof c[name] === "function" });
	const prop = (name: string) => ({ name: `canvas.${name}`, ok: !!c && c[name] !== undefined && c[name] !== null });
	return [
		fn("getData"),
		fn("importData"),
		fn("requestSave"),
		fn("markMoved"),
		fn("markDirty"),
		fn("setReadonly"),
		fn("posFromEvt"),
		fn("addNode"),
		fn("removeNode"),
		fn("applyHistory"),
		prop("nodes"),
		prop("edges"),
		prop("wrapperEl"),
		prop("canvasEl"),
	];
}
