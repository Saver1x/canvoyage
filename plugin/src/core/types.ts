// Canvoyage: contracts of the client core. Everything under plugin/src/core must NOT import "obsidian".
// The Obsidian layer (plugin/src/obsidian) implements Host and uses the sync objects defined here.
// Erasable TypeScript only (type-only module).
import type * as Y from "yjs";
import type { Awareness } from "y-protocols/awareness";
import type { FileKind } from "../../../shared/files.ts";
import type { Limits, OnlineUser, PublicUser, Role } from "../../../shared/protocol.ts";
import type { CanvasJson } from "../../../shared/canvas-data.ts";

export type Unsub = () => void;

export interface Clock {
	now(): number;
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

export interface Logger {
	debug(...args: unknown[]): void;
	info(...args: unknown[]): void;
	warn(...args: unknown[]): void;
	error(...args: unknown[]): void;
}

// -------------------------------------------------------------------------------------------------
// HTTP transport (Obsidian: requestUrl; tests and Node: fetch)
// -------------------------------------------------------------------------------------------------

export interface HttpRequest {
	url: string;
	method: string;
	headers?: Record<string, string>;
	body?: Uint8Array | string;
}
export interface HttpResponse {
	status: number;
	headers: Record<string, string>; // lower-case names
	body: Uint8Array;
}
export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

// -------------------------------------------------------------------------------------------------
// Vault host (Obsidian: Vault + FileManager; tests: in-memory fake)
// All paths are vault-relative with '/' separators. Only files are reported, never folders.
// -------------------------------------------------------------------------------------------------

export interface HostStat {
	size: number;
	mtime: number;
}

export type VaultChange =
	| { type: "create"; path: string }
	| { type: "modify"; path: string }
	| { type: "delete"; path: string }
	| { type: "rename"; path: string; oldPath: string };

export interface Host {
	readText(path: string): Promise<string>;
	/** Create or overwrite; creates missing parent folders. */
	writeText(path: string, text: string): Promise<void>;
	/**
	 * Optional atomic compare-and-swap (Obsidian: `vault.process`): write `text` only if the file's current text, with CRLF/CR turned
	 * into LF, equals `expected` (null: the file does not exist). Returns false, writing nothing, when it differs. The sync engine
	 * uses it so that it can never overwrite what the user saved a moment ago; without it the engine reads, compares and writes,
	 * which leaves a window of a few milliseconds.
	 */
	writeTextIfUnchanged?(path: string, expected: string | null, text: string): Promise<boolean>;
	readBinary(path: string): Promise<Uint8Array>;
	writeBinary(path: string, data: Uint8Array): Promise<void>;
	exists(path: string): Promise<boolean>;
	stat(path: string): Promise<HostStat | null>;
	/** Recoverable delete (Obsidian trash). Missing file is not an error. */
	remove(path: string): Promise<void>;
	/** Move; creates missing parent folders of the target. */
	rename(from: string, to: string): Promise<void>;
	/** Every file under `folder` ('' = vault root), recursively. Includes dot-folders only if the host cannot filter them. */
	listFiles(folder: string): Promise<string[]>;
	onChange(callback: (change: VaultChange) => void): Unsub;
}

// -------------------------------------------------------------------------------------------------
// Local persistence of Yjs docs and small per-file metadata (Obsidian: IndexedDB; tests: memory)
// Keys are opaque strings chosen by the core, e.g. `${serverId}/${projectId}/${docId}`.
// -------------------------------------------------------------------------------------------------

export interface DocStore {
	/** Stored updates in order of insertion (empty array when unknown). */
	getUpdates(key: string): Promise<Uint8Array[]>;
	appendUpdate(key: string, update: Uint8Array): Promise<void>;
	/** Replace all stored updates by a single full-state update. */
	replace(key: string, fullState: Uint8Array): Promise<void>;
	/** Remove the doc and its meta. */
	remove(key: string): Promise<void>;
	getMeta<T = unknown>(key: string): Promise<T | undefined>;
	setMeta(key: string, value: unknown): Promise<void>;
	deleteMeta(key: string): Promise<void>;
	/** All keys with the given prefix (docs and meta share the namespace; used for cleanup when leaving a project). */
	keys(prefix: string): Promise<string[]>;
	close(): Promise<void>;
}

// -------------------------------------------------------------------------------------------------
// Network: one multiplexed WebSocket per project
// -------------------------------------------------------------------------------------------------

export type ConnStatus = "idle" | "connecting" | "online" | "offline" | "unauthorized" | "kicked" | "deleted" | "closed";

export interface DocHandle {
	readonly docId: string;
	readonly ydoc: Y.Doc;
	readonly awareness: Awareness;
	/** Resolves when local persisted state has been loaded into `ydoc` (never rejects; failures are logged and the doc starts empty). */
	readonly localReady: Promise<void>;
	/** True after a SUBSCRIBE round trip completed on the current connection (server and local state are merged). */
	readonly serverSynced: boolean;
	/** Resolves true as soon as `serverSynced`, false after `timeoutMs` (default 5000) or when the connection is not online. */
	whenServerSynced(timeoutMs?: number): Promise<boolean>;
	/** Fires every time `serverSynced` becomes true (after every reconnect). */
	onSynced(callback: () => void): Unsub;
}

export interface ProjectConnection {
	readonly projectId: string;
	readonly status: ConnStatus;
	readonly role: Role | null;
	readonly self: PublicUser | null;
	readonly roster: readonly OnlineUser[];
	readonly limits: Limits | null;
	/** Idempotent: the same handle is returned for the same doc id. Subscribes as soon as the connection is online. */
	openDoc(docId: string): DocHandle;
	/** Unsubscribe and release the handle (persistence is flushed first). */
	closeDoc(docId: string): Promise<void>;
	start(): void;
	stop(): Promise<void>;
	onStatus(callback: (status: ConnStatus) => void): Unsub;
	onRole(callback: (role: Role) => void): Unsub;
	onRoster(callback: (roster: readonly OnlineUser[]) => void): Unsub;
	onDocError(callback: (docId: string, code: string, message: string) => void): Unsub;
}

// -------------------------------------------------------------------------------------------------
// Project index (docs/PROTOCOL.md §5.1)
// -------------------------------------------------------------------------------------------------

export interface IndexEntry {
	id: string;
	path: string;
	kind: FileKind;
	hash?: string;
	size?: number;
	mime?: string;
	mtime: number;
	by: string;
	del?: number;
	/** Tombstones only: fingerprint of the content the deleter had seen (lets other clients tell "deleted" from "deleted and then edited"). */
	dv?: string;
}

export type ActivityAction = "create" | "edit" | "delete" | "rename" | "restore" | "import";

export interface ActivityEntry {
	t: number;
	u: string;
	a: ActivityAction;
	p: string;
	from?: string;
}

export interface ProjectIndex {
	readonly ydoc: Y.Doc;
	/** Live (not deleted) entries with valid paths and kinds. */
	list(): IndexEntry[];
	/** Tombstones younger than the retention window, newest first. */
	trash(): IndexEntry[];
	get(fileId: string): IndexEntry | null;
	findByPath(path: string): IndexEntry | null;
	create(input: { kind: FileKind; path: string; hash?: string; size?: number; mime?: string }, by: string): IndexEntry;
	rename(fileId: string, newPath: string, by: string): void;
	markDeleted(fileId: string, by: string): void;
	restore(fileId: string, by: string): void;
	setBlob(fileId: string, blob: { hash: string; size: number; mime: string }, by: string): void;
	touch(fileId: string, by: string): void;
	activity(): ActivityEntry[];
	appendActivity(entry: ActivityEntry): void;
	/** Fires after any change of the index, with the ids that changed. Includes remote and local changes. */
	onChange(callback: (changed: { ids: string[]; remote: boolean }) => void): Unsub;
}

// -------------------------------------------------------------------------------------------------
// Per-file sync objects handed to the Obsidian layer
// -------------------------------------------------------------------------------------------------

export interface MarkdownDocSync {
	readonly path: string; // vault path
	readonly fileId: string;
	readonly ytext: Y.Text;
	readonly awareness: Awareness;
	/** False for viewers and while the connection is unauthorized. The binder makes the editor read-only. */
	readonly canWrite: boolean;
	/**
	 * An editor opened this file. `editorText` is the text the editor holds right now (equal to disk after Obsidian's load).
	 * Waits (bounded) for local state and server sync, three-way merges editorText into the doc, marks the file view-owned
	 * (the engine stops writing it to disk) and returns the text the editor must show — equal to `ytext.toString()` at return.
	 */
	attachView(editorText: string): Promise<string>;
	/** The editor closed. The engine takes the file back and reconciles disk with the doc. */
	detachView(): void;
	/**
	 * The view reports every write of its file (`noteViewWrite`). From then on any other change of the file while an editor is
	 * open was made by somebody else (Obsidian updating links after a rename, a tool) and is merged into the shared note.
	 */
	trackViewWrites(): void;
	/** The text the view is writing to the file. */
	noteViewWrite(text: string): void;
	onWriteAccessChange(callback: (canWrite: boolean) => void): Unsub;
}

export interface CanvasChange {
	/** Full data after the change, already converted to vault paths. */
	data: CanvasJson;
	nodeIds: string[];
	edgeIds: string[];
	/** True when the change came from another participant. */
	remote: boolean;
}

export interface CanvasDocSync {
	readonly path: string;
	readonly fileId: string;
	readonly ydoc: Y.Doc;
	readonly awareness: Awareness;
	readonly canWrite: boolean;
	/** Current shared canvas as vault-path data. */
	exportData(): CanvasJson;
	/** Text of a text node (for live card editing). */
	textOf(nodeId: string): Y.Text;
	/** Who edited the item last, from the `authors` map. */
	authorOf(itemId: string): { userId: string; time: number } | null;
	/**
	 * A canvas view opened this file. `viewData` is what the view renders (vault paths), or null when unknown.
	 * Waits (bounded) for local state and server sync, merges, marks the file view-owned and returns the data the view must
	 * import, or null when the view already shows the merged result.
	 */
	attachView(viewData: CanvasJson | null): Promise<CanvasJson | null>;
	detachView(): void;
	/** The view saved or changed: push its data into the shared doc. Returns true if the doc changed. No-op for viewers. */
	applyViewData(data: CanvasJson): boolean;
	/**
	 * The view reports every write of its file (`noteViewWrite`). From then on any other change of the file while the view is
	 * open was made by somebody else (Obsidian updating links after a rename, a tool) and is merged into the shared canvas.
	 */
	trackViewWrites(): void;
	/** The text the view is writing to the file. */
	noteViewWrite(text: string): void;
	/** Remote and local doc changes (not caused by applyViewData itself). */
	onChange(callback: (change: CanvasChange) => void): Unsub;
	onWriteAccessChange(callback: (canWrite: boolean) => void): Unsub;
}

// -------------------------------------------------------------------------------------------------
// Project sync (vault folder <-> shared project)
// -------------------------------------------------------------------------------------------------

export type SyncState = "starting" | "syncing" | "idle" | "offline" | "readonly" | "error" | "stopped";

export type FileSyncState = "synced" | "pending" | "conflict" | "rejected" | "local-only" | "downloading" | "uploading" | "error";

export interface FileStatus {
	path: string; // vault path
	kind: FileKind;
	state: FileSyncState;
	detail?: string;
}

export interface SyncIssue {
	id: string;
	level: "info" | "warning" | "error";
	path?: string;
	message: string;
	time: number;
}

export interface BlobProgress {
	uploading: number;
	downloading: number;
	queued: number;
	failed: number;
}

export interface ProjectSyncOptions {
	projectId: string;
	/** Vault folder that is the project root ('' = vault root). */
	rootPath: string;
	conn: ProjectConnection;
	host: Host;
	store: DocStore;
	/** Key prefix for DocStore, e.g. `<serverId>/<projectId>`. */
	storeKey: string;
	api: BlobApi;
	user: PublicUser;
	clock: Clock;
	log: Logger;
	/** Fallback limits until the connection delivers them. */
	limits?: Limits;
}

/** The slice of the HTTP API used by blob sync (see core/net/api.ts). */
export interface BlobApi {
	headBlob(projectId: string, hash: string): Promise<{ size: number } | null>;
	putBlob(projectId: string, hash: string, name: string, bytes: Uint8Array): Promise<{ hash: string; size: number; mime: string }>;
	getBlob(projectId: string, hash: string): Promise<Uint8Array>;
}

export interface ProjectSync {
	readonly projectId: string;
	readonly rootPath: string;
	readonly state: SyncState;
	readonly index: ProjectIndex;
	start(): Promise<void>;
	stop(): Promise<void>;
	/** Re-scan the vault folder and the index now (also runs periodically and after reconnects). */
	syncNow(): Promise<void>;
	/** Sync objects for open views. Null when the path is not (or not yet) a synchronised file of this project. */
	markdown(vaultPath: string): MarkdownDocSync | null;
	canvas(vaultPath: string): CanvasDocSync | null;
	statusOf(vaultPath: string): FileStatus | null;
	statuses(): FileStatus[];
	issues(): SyncIssue[];
	blobProgress(): BlobProgress;
	/** True when the vault path lies inside this project's root. */
	owns(vaultPath: string): boolean;
	/** Project-relative path of a vault path, or null. */
	toProjectPath(vaultPath: string): string | null;
	onState(callback: (state: SyncState) => void): Unsub;
	onIssue(callback: (issue: SyncIssue) => void): Unsub;
	onStatus(callback: (status: FileStatus) => void): Unsub;
	/** A participant changed a file that this client did not just write (for "X changed Y" notices). */
	onRemoteActivity(callback: (entry: ActivityEntry) => void): Unsub;
}

/** Every doc/disk change origin the core uses; observers compare `transaction.origin` with these. */
export const ORIGIN_REMOTE = Symbol.for("canvoyage.remote");
export const ORIGIN_STORE = Symbol.for("canvoyage.store");
export const ORIGIN_DISK = Symbol.for("canvoyage.disk");
export const ORIGIN_VIEW = Symbol.for("canvoyage.view");
/** A view being merged in as it opens or reloads a file: not echoed back to it, and not something the person did (no undo step). */
export const ORIGIN_VIEW_MERGE = Symbol.for("canvoyage.view-merge");
export const ORIGIN_ENGINE = Symbol.for("canvoyage.engine");
