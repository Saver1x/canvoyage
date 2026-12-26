// CanvasDocSync (ARCHITECTURE.md "Canvas"): a canvas is Yjs maps of nodes and edges (PROTOCOL §5.2); this object keeps the
// shared doc and the `.canvas` file equal, hands merged data to an attached view and publishes the view's data.
import * as Y from "yjs";
import type { CanvasChange, CanvasDocSync } from "../types.ts";
import { ORIGIN_DISK, ORIGIN_REMOTE, ORIGIN_VIEW, ORIGIN_VIEW_MERGE } from "../types.ts";
import type { CanvasJson, CanvasNodeJson } from "../../../../shared/canvas-data.ts";
import {
	CANVAS_TEXT_PREFIX,
	applyCanvasData,
	areCanvasDataEqual,
	canvasAuthors,
	canvasEdges,
	canvasFromShared,
	canvasNodes,
	canvasTextOf,
	canvasToShared,
	ensureCanvasHeader,
	exportCanvas,
	formatCanvasData,
	mergeCanvasThreeWay,
	mergeCanvasViewData,
	parseCanvasJson,
} from "../../../../shared/canvas-data.ts";
import type { FileEnv, SyncReason, SyncResult } from "./env.ts";
import type { FileCore } from "./file-core.ts";
import { SERVER_SYNC_WAIT_MS, createFileCore } from "./file-core.ts";
import { ATTACH_SYNC_WAIT_MS, VIEW_WRITES_KEPT } from "./markdown-sync.ts";
import { fingerprint } from "./util.ts";
import { normalizeNoteText } from "../../../../shared/text-diff.ts";

export interface CanvasController extends CanvasDocSync {
	readonly kind: "canvas";
	readonly core: FileCore;
	seedFromDisk(): Promise<void>;
	materialise(): Promise<void>;
	/** Current shared data in project-relative form. */
	sharedData(): CanvasJson;
	/**
	 * The file is absent, or it (and, while a view is open, the shared canvas the view shows) is still what was last agreed on:
	 * deleting it loses nothing of this user's, so it is safe when somebody else deleted it.
	 */
	unmodifiedOnDisk(): Promise<boolean>;
	/** The shared canvas differs from the baseline: somebody (or this user) changed it since disk and doc last agreed. */
	docChangedSinceBaseline(): boolean;
	/** Fingerprint of the shared canvas (names the version a deleter has seen). */
	fingerprint(): string;
	/** Fingerprint of the canvas last known on disk and in the doc, or null without a baseline. */
	baselineFingerprint(): string | null;
}

function sortedClone(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortedClone);
	if (value === null || typeof value !== "object") return value;
	const record = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(record).sort()) if (record[key] !== undefined) out[key] = sortedClone(record[key]);
	return out;
}

/** The same canvas always yields the same string, whatever order nodes, edges or keys were stored in. */
export function canonicalCanvas(data: CanvasJson): string {
	const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
	return JSON.stringify({ nodes: [...data.nodes].sort(byId).map(sortedClone), edges: [...data.edges].sort(byId).map(sortedClone) });
}

function isEmpty(data: CanvasJson): boolean {
	return data.nodes.length === 0 && data.edges.length === 0;
}

function idsOf(data: CanvasJson): { nodes: Set<string>; edges: Set<string> } {
	return { nodes: new Set(data.nodes.map((n) => n.id)), edges: new Set(data.edges.map((e) => e.id)) };
}

export function createCanvasSync(env: FileEnv, fileId: string, vaultPath: string): CanvasController {
	const root = env.rootPath;
	const listeners = new Set<(change: CanvasChange) => void>();
	const pending = { nodes: new Set<string>(), edges: new Set<string>(), remote: false, scheduled: false };
	/** Ids the attached view knows about; the view's data may only delete these (never an item it has not seen yet). */
	let known: { nodes: Set<string>; edges: Set<string> } = { nodes: new Set(), edges: new Set() };
	/** Fingerprints of the latest writes of the attached view; null while no view reports them. */
	let viewWrites: string[] | null = null;
	/** What the file held last, as far as known while a view owns it (read from disk or written by the view). */
	let fileText: string | null = null;
	let rootNames = new Map<unknown, string>();
	let rootCount = -1;

	const core: FileCore = createFileCore({
		env,
		fileId,
		kind: "canvas",
		vaultPath,
		reconcile: (reason) => reconcile(reason),
		install: () => {
			ydoc.on("afterTransaction", onTransaction);
			return () => ydoc.off("afterTransaction", onTransaction);
		},
	});
	const handle = core.handle;
	const ydoc = handle.ydoc;

	const projectPath = () => env.toProjectPath(core.vaultPath) ?? core.vaultPath;
	const toShared = (data: CanvasJson) => canvasToShared(data, root);
	const toVault = (data: CanvasJson) => canvasFromShared(data, root);

	function baselineData(): CanvasJson | null {
		const baseline = env.getBaseline(fileId);
		if (!baseline || typeof baseline.text !== "string") return null;
		return parseCanvasJson(baseline.text);
	}

	function setBaseline(data: CanvasJson): void {
		env.setBaseline(fileId, { path: projectPath(), kind: "canvas", text: JSON.stringify(data) });
	}

	async function readDiskText(): Promise<string | null> {
		try {
			return normalizeNoteText(await env.host.readText(core.vaultPath));
		} catch (error) {
			if (!(await env.host.exists(core.vaultPath))) return null;
			throw error;
		}
	}

	/** Write the canvas unless the file changed since `expected` was read (then nothing is overwritten; the caller reconciles again). */
	async function writeDisk(shared: CanvasJson, expected: string | null): Promise<boolean> {
		const text = formatCanvasData(toVault(shared));
		if (env.host.writeTextIfUnchanged) {
			if (!(await env.host.writeTextIfUnchanged(core.vaultPath, expected, text))) return false;
		} else {
			if ((await readDiskText()) !== expected) return false;
			await env.host.writeText(core.vaultPath, text);
		}
		setBaseline(shared);
		core.setStatus("synced");
		return true;
	}

	function remember(data: CanvasJson): void {
		known = idsOf(data);
	}

	function knownAsBaseline(): CanvasJson {
		return {
			nodes: [...known.nodes].map((id) => ({ id }) as CanvasNodeJson),
			edges: [...known.edges].map((id) => ({ id }) as CanvasJson["edges"][number]),
		};
	}

	/** Make the doc equal `data` (changing only what differs). Items the doc has but `data` lacks are deleted only when listed in `deletable`. */
	function applyToDoc(data: CanvasJson, origin: unknown, deletable: CanvasJson): boolean {
		const changed = applyCanvasData(ydoc, data, origin, { by: env.user.id, now: env.clock.now(), deletionBaseline: deletable });
		ensureCanvasHeader(ydoc, origin);
		return changed;
	}

	async function sharedWins(diskText: string, doc: CanvasJson, why: string): Promise<boolean> {
		const saved = await core.backupOnce(diskText, why);
		env.issue(
			"warning",
			core.vaultPath,
			`${core.vaultPath}: ${why}. ${saved ? `Your copy was saved to ${saved}.` : "Your copy could not be saved."}`,
		);
		if (!(await writeDisk(doc, diskText))) return false;
		core.setStatus("conflict", why);
		return true;
	}

	/**
	 * While a view owns the file, somebody else may still write it (Obsidian updating the links of an open canvas after a
	 * rename, a sync tool). The view does not have such a change, so it has to go into the shared canvas, or it is lost.
	 */
	function takeForeignWrite(diskText: string, disk: CanvasJson): void {
		if (viewWrites === null) return;
		const before = fileText;
		fileText = diskText;
		if (before === null || before === diskText || viewWrites.includes(fingerprint(diskText)) || !env.canWrite()) return;
		const previous = parseCanvasJson(before);
		if (previous === null) return;
		const doc = exportCanvas(ydoc);
		const merged = mergeCanvasThreeWay(toShared(previous), doc, disk, (message) => env.log.debug(`${core.vaultPath}: ${message}`));
		if (areCanvasDataEqual(merged, doc)) return;
		applyToDoc(merged, ORIGIN_DISK, doc);
		env.touched(fileId);
	}

	/** Reconcile; when the file changes under our feet the step is repeated with what is there now. */
	async function reconcile(reason: SyncReason): Promise<SyncResult> {
		for (let attempt = 0; attempt < 4; attempt++) {
			const result = await reconcileOnce(reason);
			if (result !== "retry") return result;
		}
		core.diskChanged();
		return "ok";
	}

	async function reconcileOnce(reason: SyncReason): Promise<SyncResult | "retry"> {
		const diskText = await readDiskText();
		const base = baselineData();
		if (core.viewOwned) {
			// the view saves the file itself; its saves only refresh the baseline
			const parsed = diskText === null ? null : parseCanvasJson(diskText);
			if (diskText !== null && parsed !== null) {
				const disk = toShared(parsed);
				takeForeignWrite(diskText, disk);
				setBaseline(disk);
			}
			core.setStatus("synced");
			return "ok";
		}
		const doc = exportCanvas(ydoc);
		if (diskText === null) {
			if (reason !== "materialise" && base !== null) return "missing";
			if (isEmpty(doc) && !core.synced()) {
				core.setStatus("pending", "waiting for the server");
				return "waiting";
			}
			return (await writeDisk(doc, null)) ? "ok" : "retry";
		}
		const parsed = parseCanvasJson(diskText);
		if (parsed === null) {
			// possibly a save in progress; never overwrite and never import it
			env.issue("warning", core.vaultPath, `${core.vaultPath} is not valid canvas JSON, so it was not synchronised. Fix the file or restore it from the backup.`);
			core.setStatus("error", "invalid JSON");
			return "ok";
		}
		const disk = toShared(parsed);
		if (areCanvasDataEqual(disk, doc)) {
			if (base === null || !areCanvasDataEqual(base, doc)) setBaseline(doc);
			core.setStatus("synced");
			return "ok";
		}
		if (base !== null && areCanvasDataEqual(disk, base)) {
			return (await writeDisk(doc, diskText)) ? "ok" : "retry"; // only the doc changed
		}
		const writable = env.canWrite();
		if (base === null) {
			if (isEmpty(doc)) {
				if (!core.synced()) {
					core.setStatus("pending", "waiting for the server");
					return "waiting";
				}
				if (writable) {
					applyToDoc(disk, ORIGIN_DISK, { nodes: [], edges: [] });
					setBaseline(disk);
					env.touched(fileId);
					core.setStatus("synced");
					return "ok";
				}
				return (await sharedWins(diskText, doc, "view-only access: the local canvas was replaced by the shared (empty) one")) ? "ok" : "retry";
			}
			if (!writable) {
				return (await sharedWins(diskText, doc, "view-only access: the local canvas was replaced by the shared one")) ? "ok" : "retry";
			}
			// first contact with content on both sides: additive union, the shared version wins for items both have
			const merged = mergeCanvasViewData(doc, disk) ?? disk;
			if (!areCanvasDataEqual(merged, doc)) {
				applyToDoc(merged, ORIGIN_DISK, { nodes: [], edges: [] });
				env.touched(fileId);
			}
			if (areCanvasDataEqual(merged, disk)) {
				setBaseline(merged);
				core.setStatus("synced");
				return "ok";
			}
			const saved = await core.backupOnce(diskText, "first contact");
			env.issue("info", core.vaultPath, `${core.vaultPath}: the local canvas and the shared one were combined. The previous local file is in ${saved ?? "(not saved)"}.`);
			setBaseline(disk);
			if (!(await writeDisk(merged, diskText))) return "retry";
			core.setStatus("conflict", "combined with the shared canvas");
			return "ok";
		}
		// the file was changed locally since the baseline
		if (!writable) {
			return (await sharedWins(diskText, doc, "view-only access: your local changes were not shared")) ? "ok" : "retry";
		}
		const merged = mergeCanvasThreeWay(base, doc, disk, (message) => env.log.debug(`${core.vaultPath}: ${message}`));
		if (!areCanvasDataEqual(merged, doc)) applyToDoc(merged, ORIGIN_DISK, doc);
		env.touched(fileId);
		if (areCanvasDataEqual(merged, disk)) {
			setBaseline(merged);
			core.setStatus("synced");
			return "ok";
		}
		// the disk's changes are in the doc now: they are the new common ground even if writing the merge back has to be repeated
		setBaseline(disk);
		return (await writeDisk(merged, diskText)) ? "ok" : "retry";
	}

	// ---- change notifications for the view ------------------------------------------------------

	function rootNameOf(type: unknown): string | null {
		if (ydoc.share.size !== rootCount) {
			rootNames = new Map();
			for (const [name, t] of ydoc.share) rootNames.set(t, name);
			rootCount = ydoc.share.size;
		}
		return rootNames.get(type) ?? null;
	}

	function emit(): void {
		pending.scheduled = false;
		const nodeIds = [...pending.nodes];
		const edgeIds = [...pending.edges];
		const remote = pending.remote;
		pending.nodes.clear();
		pending.edges.clear();
		pending.remote = false;
		if (listeners.size === 0 || core.disposed) return;
		const data = toVault(exportCanvas(ydoc));
		known = idsOf(data);
		const change: CanvasChange = { data, nodeIds, edgeIds, remote };
		for (const listener of [...listeners]) {
			try {
				listener(change);
			} catch (error) {
				env.log.warn(`canvas change listener failed: ${String(error)}`);
			}
		}
	}

	function onTransaction(transaction: Y.Transaction): void {
		if (transaction.changed.size === 0) return;
		const fromView = transaction.origin === ORIGIN_VIEW || transaction.origin === ORIGIN_VIEW_MERGE;
		if (transaction.origin !== ORIGIN_DISK) {
			if (core.viewOwned) {
				if (transaction.local && !fromView) env.touched(fileId);
			} else {
				core.scheduleDocWrite();
			}
		}
		if (fromView || listeners.size === 0) return;
		const nodes = canvasNodes(ydoc);
		const edges = canvasEdges(ydoc);
		let any = false;
		for (const [type, keys] of transaction.changed) {
			if ((type as unknown) === nodes) {
				for (const key of keys) if (key) pending.nodes.add(key);
				any = true;
				continue;
			}
			if ((type as unknown) === edges) {
				for (const key of keys) if (key) pending.edges.add(key);
				any = true;
				continue;
			}
			const item = (type as unknown as { _item: Y.Item | null })._item;
			if (item === null) {
				const name = rootNameOf(type);
				if (name !== null && name.startsWith(CANVAS_TEXT_PREFIX)) {
					pending.nodes.add(name.slice(CANVAS_TEXT_PREFIX.length));
					any = true;
				}
			} else if (item.parent === nodes && typeof item.parentSub === "string") {
				pending.nodes.add(item.parentSub);
				any = true;
			} else if (item.parent === edges && typeof item.parentSub === "string") {
				pending.edges.add(item.parentSub);
				any = true;
			}
		}
		if (!any) return;
		if (!transaction.local || transaction.origin === ORIGIN_REMOTE) pending.remote = true;
		if (!pending.scheduled) {
			pending.scheduled = true;
			queueMicrotask(emit);
		}
	}

	const controller: CanvasController = {
		kind: "canvas",
		core,
		fileId,
		ydoc,
		awareness: handle.awareness,
		get path() {
			return core.vaultPath;
		},
		get canWrite() {
			return env.canWrite();
		},
		exportData() {
			return toVault(exportCanvas(ydoc));
		},
		sharedData() {
			return exportCanvas(ydoc);
		},
		textOf(nodeId) {
			return canvasTextOf(ydoc, nodeId);
		},
		authorOf(itemId) {
			const entry = canvasAuthors(ydoc).get(itemId);
			return entry && typeof entry.u === "string" ? { userId: entry.u, time: entry.t } : null;
		},
		async attachView(viewData) {
			await core.waitSynced(ATTACH_SYNC_WAIT_MS);
			return core.run(async () => {
				const writable = env.canWrite();
				const doc = exportCanvas(ydoc);
				let viewText: string | null = null;
				let view: CanvasJson | null = viewData === null ? null : toShared(viewData);
				if (view === null) {
					// the view knows nothing yet: what Obsidian loaded is the file
					viewText = await readDiskText();
					const parsed = viewText === null ? null : parseCanvasJson(viewText);
					view = parsed === null ? null : toShared(parsed);
				}
				const base = baselineData();
				let merged: CanvasJson = doc;
				if (viewWrites !== null && fileText === null) fileText = viewText ?? (await readDiskText());
				core.viewOwned = true; // before the merge, so that it does not schedule a pointless disk write
				try {
					if (writable && view !== null) {
						if (base !== null) {
							merged = mergeCanvasThreeWay(base, doc, view, (message) => env.log.debug(`${core.vaultPath}: ${message}`));
						} else if (!isEmpty(view) && !areCanvasDataEqual(doc, view)) {
							merged = mergeCanvasViewData(doc, view) ?? view;
							if (!isEmpty(doc)) {
								const saved = await core.backupOnce(viewText ?? formatCanvasData(toVault(view)), "opened without a baseline");
								env.issue("info", core.vaultPath, `${core.vaultPath}: the canvas in the editor and the shared one were combined. The previous version is in ${saved ?? "(not saved)"}.`);
							}
						}
						if (!areCanvasDataEqual(merged, doc)) {
							applyToDoc(merged, ORIGIN_VIEW_MERGE, doc);
							env.touched(fileId);
						}
					}
					setBaseline(view ?? merged);
				} catch (error) {
					core.viewOwned = false;
					throw error;
				}
				known = idsOf(view === null ? merged : { nodes: [...merged.nodes, ...view.nodes], edges: [...merged.edges, ...view.edges] });
				if (view !== null && areCanvasDataEqual(merged, view)) return null;
				if (view === null && isEmpty(merged)) return null;
				return toVault(merged);
			});
		},
		detachView() {
			if (!core.viewOwned) return;
			core.viewOwned = false;
			fileText = null; // from here on the engine writes the file
			void core.sync("detach");
		},
		trackViewWrites() {
			viewWrites ??= [];
		},
		noteViewWrite(text) {
			if (viewWrites === null) return;
			fileText = normalizeNoteText(text);
			viewWrites.push(fingerprint(fileText));
			if (viewWrites.length > VIEW_WRITES_KEPT) viewWrites.shift();
		},
		applyViewData(data) {
			if (!env.canWrite()) return false;
			const shared = toShared(data);
			const changed = applyToDoc(shared, ORIGIN_VIEW, knownAsBaseline());
			remember(shared);
			if (changed) env.touched(fileId);
			return changed;
		},
		onChange(callback) {
			listeners.add(callback);
			return () => {
				listeners.delete(callback);
			};
		},
		onWriteAccessChange(callback) {
			return env.onWriteAccess(callback);
		},
		async seedFromDisk() {
			await core.open();
			await core.run(async () => {
				const diskText = await readDiskText();
				if (diskText === null) return;
				const parsed = parseCanvasJson(diskText);
				if (parsed === null) {
					env.issue("warning", core.vaultPath, `${core.vaultPath} is not valid canvas JSON; an empty shared canvas was created.`);
					ensureCanvasHeader(ydoc, ORIGIN_DISK);
					return;
				}
				const disk = toShared(parsed);
				if (isEmpty(exportCanvas(ydoc))) {
					applyToDoc(disk, ORIGIN_DISK, { nodes: [], edges: [] });
					setBaseline(disk);
					core.setStatus("synced");
					return;
				}
				await reconcile("scan");
			});
		},
		async materialise() {
			await core.waitSynced(SERVER_SYNC_WAIT_MS);
			await core.sync("materialise");
		},
		docChangedSinceBaseline() {
			const base = baselineData();
			return base !== null && !areCanvasDataEqual(exportCanvas(ydoc), base);
		},
		fingerprint() {
			return fingerprint(canonicalCanvas(exportCanvas(ydoc)));
		},
		baselineFingerprint() {
			const base = baselineData();
			return base === null ? null : fingerprint(canonicalCanvas(base));
		},
		unmodifiedOnDisk() {
			return core.run(async () => {
				const text = await readDiskText();
				if (text === null) return true;
				const parsed = parseCanvasJson(text);
				const base = baselineData();
				if (parsed === null || base === null || !areCanvasDataEqual(toShared(parsed), base)) return false;
				// An open canvas view hands its changes to the shared doc as they happen: they are in there before the file has them.
				return !core.viewOwned || areCanvasDataEqual(exportCanvas(ydoc), base);
			});
		},
	};
	return controller;
}
