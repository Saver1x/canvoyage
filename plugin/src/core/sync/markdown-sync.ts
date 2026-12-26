// MarkdownDocSync (ARCHITECTURE.md "Markdown"): a note is a Y.Text "contents"; this object keeps it and the file on disk equal.
// Three-way logic with a baseline (the text last known identical on disk and in the doc); lossless in every case without one.
import type * as Y from "yjs";
import type { MarkdownDocSync } from "../types.ts";
import { ORIGIN_DISK, ORIGIN_VIEW } from "../types.ts";
import { mergeText, normalizeNoteText, setYTextContent } from "../../../../shared/text-diff.ts";
import type { FileEnv, SyncReason, SyncResult } from "./env.ts";
import type { FileCore } from "./file-core.ts";
import { SERVER_SYNC_WAIT_MS, createFileCore } from "./file-core.ts";
import { fingerprint } from "./util.ts";

/** How long attachView waits for the server before merging the editor text (ARCHITECTURE.md). */
export const ATTACH_SYNC_WAIT_MS = 1500;

/** How many of an editor's own writes are remembered: a read can come back with one that is already superseded. */
export const VIEW_WRITES_KEPT = 30;

export interface MdController extends MarkdownDocSync {
	readonly kind: "md";
	readonly core: FileCore;
	/** A brand-new local file: copy its text into the (empty) doc of the entry that was just created. */
	seedFromDisk(): Promise<void>;
	/** A remote file: wait (bounded) for the server state, then write the file. */
	materialise(): Promise<void>;
	/** Current text of the shared note. */
	text(): string;
	/**
	 * The file is absent, or it (and, while an editor is open, the shared text the editor holds) is still what was last agreed
	 * on: deleting it loses nothing of this user's, so it is safe when somebody else deleted it.
	 */
	unmodifiedOnDisk(): Promise<boolean>;
	/** The shared text differs from the baseline: somebody (or this user) changed the note since disk and doc last agreed. */
	docChangedSinceBaseline(): boolean;
	/** Fingerprint of the shared text (names the version a deleter has seen). */
	fingerprint(): string;
	/** Fingerprint of the text last known on disk and in the doc, or null without a baseline. */
	baselineFingerprint(): string | null;
}

export function createMarkdownSync(env: FileEnv, fileId: string, vaultPath: string): MdController {
	const core: FileCore = createFileCore({
		env,
		fileId,
		kind: "md",
		vaultPath,
		reconcile: (reason) => reconcile(reason),
		install: () => {
			const observer = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
				if (transaction.origin === ORIGIN_DISK) return; // reconcile() applies its own result
				if (core.viewOwned) {
					if (transaction.local) env.touched(fileId);
					return;
				}
				core.scheduleDocWrite();
			};
			ytext.observe(observer);
			return () => ytext.unobserve(observer);
		},
	});
	const handle = core.handle;
	const ytext = handle.ydoc.getText("contents");

	/** Fingerprints of the latest writes of the editors showing the note; null while none reports them. */
	let viewWrites: string[] | null = null;
	/** What the file held last, as far as known while an editor owns it (read from disk or written by an editor). */
	let fileText: string | null = null;

	const projectPath = () => env.toProjectPath(core.vaultPath) ?? core.vaultPath;

	function baselineText(): string | null {
		const baseline = env.getBaseline(fileId);
		return baseline && typeof baseline.text === "string" ? baseline.text : null;
	}

	function setBaseline(text: string): void {
		env.setBaseline(fileId, { path: projectPath(), kind: "md", text });
	}

	async function readDisk(): Promise<string | null> {
		try {
			return normalizeNoteText(await env.host.readText(core.vaultPath));
		} catch (error) {
			if (!(await env.host.exists(core.vaultPath))) return null;
			throw error;
		}
	}

	/**
	 * Write `text` unless the file changed since `expected` was read (somebody saved in between: then nothing is overwritten and
	 * the caller reconciles again). Returns false when the write was skipped.
	 */
	async function writeDisk(text: string, expected: string | null): Promise<boolean> {
		if (env.host.writeTextIfUnchanged) {
			if (!(await env.host.writeTextIfUnchanged(core.vaultPath, expected, text))) return false;
		} else {
			if ((await readDisk()) !== expected) return false;
			await env.host.writeText(core.vaultPath, text);
		}
		setBaseline(text);
		core.setStatus("synced");
		return true;
	}

	/** The shared text replaces the disk text; the replaced text is kept in the backup folder. */
	async function sharedWins(disk: string, doc: string, why: string): Promise<boolean> {
		const saved = await core.backupOnce(disk, why);
		env.issue(
			"warning",
			core.vaultPath,
			`${core.vaultPath}: ${why}. ${saved ? `Your copy was saved to ${saved}.` : "Your copy could not be saved."}`,
		);
		if (!(await writeDisk(doc, disk))) return false;
		core.setStatus("conflict", why);
		return true;
	}

	/**
	 * While an editor owns the file, somebody else may still write it (Obsidian updating the links of an open note after a
	 * rename, a sync tool). The editor does not have such a change, so it has to go into the shared note, or it is lost.
	 */
	function takeForeignWrite(disk: string): void {
		if (viewWrites === null) return;
		const before = fileText;
		fileText = disk;
		if (before === null || before === disk || viewWrites.includes(fingerprint(disk)) || !env.canWrite()) return;
		const doc = ytext.toString();
		const merged = mergeText(before, doc, disk).text;
		if (merged === doc) return;
		setYTextContent(ytext, merged, ORIGIN_DISK);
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
		const disk = await readDisk();
		const doc = ytext.toString();
		const base = baselineText();
		if (core.viewOwned) {
			// the editor is the single writer; its saves only refresh the baseline
			if (disk !== null) {
				takeForeignWrite(disk);
				if (disk !== base) setBaseline(disk);
			}
			core.setStatus("synced");
			return "ok";
		}
		if (disk === null) {
			if (reason !== "materialise" && base !== null) return "missing";
			if (doc.length === 0 && !core.synced()) {
				core.setStatus("pending", "waiting for the server");
				return "waiting";
			}
			return (await writeDisk(doc, null)) ? "ok" : "retry";
		}
		if (disk === doc) {
			if (base !== doc) setBaseline(doc);
			core.setStatus("synced");
			return "ok";
		}
		if (base !== null && disk === base) {
			return (await writeDisk(doc, disk)) ? "ok" : "retry"; // only the doc changed
		}
		const writable = env.canWrite();
		if (base === null) {
			if (doc.length === 0) {
				if (!core.synced()) {
					core.setStatus("pending", "waiting for the server");
					return "waiting";
				}
				if (writable) {
					setYTextContent(ytext, disk, ORIGIN_DISK);
					setBaseline(disk);
					env.touched(fileId);
					core.setStatus("synced");
					return "ok";
				}
				return (await sharedWins(disk, doc, "view-only access: local text replaced by the shared (empty) note")) ? "ok" : "retry";
			}
			return (await sharedWins(disk, doc, "the local file differed from the shared note, the shared text was kept")) ? "ok" : "retry";
		}
		// the disk text was changed locally
		if (!writable) {
			return (await sharedWins(disk, doc, "view-only access: your local changes were not shared")) ? "ok" : "retry";
		}
		if (doc === base) {
			setYTextContent(ytext, disk, ORIGIN_DISK);
			setBaseline(disk);
			env.touched(fileId);
			core.setStatus("synced");
			return "ok";
		}
		const merged = mergeText(base, doc, disk);
		if (merged.dropped > 0) {
			env.issue("warning", core.vaultPath, `${core.vaultPath}: ${merged.dropped} of your edits could not be merged and were left out; see the backup folder.`);
			await core.backupOnce(disk, "edits that could not be merged");
		}
		if (merged.text !== doc) setYTextContent(ytext, merged.text, ORIGIN_DISK);
		env.touched(fileId);
		if (merged.text === disk) {
			setBaseline(merged.text);
			core.setStatus("synced");
			return "ok";
		}
		// the disk's edits are in the doc now: they are the new common ground even if writing the merge back has to be repeated
		setBaseline(disk);
		return (await writeDisk(merged.text, disk)) ? "ok" : "retry";
	}

	const controller: MdController = {
		kind: "md",
		core,
		fileId,
		ytext,
		awareness: handle.awareness,
		get path() {
			return core.vaultPath;
		},
		get canWrite() {
			return env.canWrite();
		},
		async attachView(editorText) {
			await core.waitSynced(ATTACH_SYNC_WAIT_MS);
			return core.run(async () => {
				const text = normalizeNoteText(editorText);
				const base = baselineText();
				const doc = ytext.toString();
				if (viewWrites !== null && fileText === null) fileText = await readDisk();
				core.viewOwned = true; // before the merge, so that it does not schedule a pointless disk write
				try {
					if (env.canWrite()) {
						if (base !== null) {
							const merged = mergeText(base, doc, text);
							if (merged.dropped > 0) env.issue("warning", core.vaultPath, `${core.vaultPath}: some edits made before opening could not be merged.`);
							if (merged.text !== doc) {
								setYTextContent(ytext, merged.text, ORIGIN_VIEW);
								env.touched(fileId);
							}
						} else if (doc !== text) {
							if (doc.length === 0) {
								setYTextContent(ytext, text, ORIGIN_VIEW);
								env.touched(fileId);
							} else {
								const saved = await core.backupOnce(text, "opened without a baseline");
								env.issue(
									"warning",
									core.vaultPath,
									`${core.vaultPath}: the editor text differed from the shared note, the shared text was kept. ${saved ? `Your copy is in ${saved}.` : ""}`,
								);
								core.setStatus("conflict", "the shared text replaced the editor text");
							}
						}
					}
					setBaseline(text);
				} catch (error) {
					core.viewOwned = false;
					throw error;
				}
				return ytext.toString();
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
		onWriteAccessChange(callback) {
			return env.onWriteAccess(callback);
		},
		async seedFromDisk() {
			await core.open();
			await core.run(async () => {
				const disk = await readDisk();
				if (disk === null) return;
				if (ytext.length === 0) {
					setYTextContent(ytext, disk, ORIGIN_DISK);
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
		text() {
			return ytext.toString();
		},
		docChangedSinceBaseline() {
			const base = baselineText();
			return base !== null && ytext.toString() !== base;
		},
		fingerprint() {
			return fingerprint(ytext.toString());
		},
		baselineFingerprint() {
			const base = baselineText();
			return base === null ? null : fingerprint(base);
		},
		unmodifiedOnDisk() {
			return core.run(async () => {
				const disk = await readDisk();
				if (disk === null) return true;
				const base = baselineText();
				if (base === null || disk !== base) return false;
				// An open editor is bound to the shared text: whatever it holds and has not saved yet is in there.
				return !core.viewOwned || ytext.toString() === base;
			});
		},
	};
	return controller;
}
