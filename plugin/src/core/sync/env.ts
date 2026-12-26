// What the per-file sync objects (markdown, canvas, blob) get from the project engine.
import type { Clock, DocHandle, FileSyncState, Host, Logger, SyncIssue, Unsub } from "../types.ts";
import type { FileKind } from "../../../../shared/files.ts";
import type { PublicUser } from "../../../../shared/protocol.ts";

/** Content last known to be identical on disk and in the doc (ARCHITECTURE.md "Baselines"). Persisted in the DocStore. */
export interface Baseline {
	/** Project-relative path the file had on disk when the baseline was recorded. */
	path: string;
	kind: FileKind;
	/** md: LF text. canvas: JSON text in shared (project-relative) form. */
	text?: string;
	/** blob: lowercase hex SHA-256 of the bytes. */
	hash?: string;
	size?: number;
	mtime?: number;
}

export type SyncReason = "start" | "scan" | "event" | "remote" | "attach" | "detach" | "role" | "materialise";

/** ok: nothing more to do; missing: the file is absent from disk and has a baseline; waiting: needs the server's state first. */
export type SyncResult = "ok" | "missing" | "waiting";

export interface FileEnv {
	/** Host restricted to the project root; any other path throws. */
	readonly host: Host;
	readonly clock: Clock;
	readonly log: Logger;
	readonly user: PublicUser;
	readonly rootPath: string;
	openDoc(docId: string): DocHandle;
	closeDoc(docId: string): Promise<void>;
	/** Role and connection allow publishing local changes. */
	canWrite(): boolean;
	onWriteAccess(callback: (canWrite: boolean) => void): Unsub;
	getBaseline(fileId: string): Baseline | undefined;
	setBaseline(fileId: string, baseline: Baseline): void;
	dropBaseline(fileId: string): void;
	/** Keep a lossless copy of `content` below the backup folder; returns its vault path or null when it could not be written. */
	backup(vaultPath: string, content: string | Uint8Array, why: string): Promise<string | null>;
	issue(level: SyncIssue["level"], vaultPath: string | undefined, message: string): void;
	status(vaultPath: string, kind: FileKind, state: FileSyncState, detail?: string): void;
	/** This user changed the file's content: refresh the index entry (mtime, activity). */
	touched(fileId: string): void;
	toProjectPath(vaultPath: string): string | null;
}
