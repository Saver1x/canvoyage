// Version history: snapshots of note and canvas documents (docs/PROTOCOL.md §2.4).
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import * as Y from "yjs";
import { exportCanvas, type CanvasJson } from "../../../shared/canvas-data.ts";
import { newId } from "../../../shared/protocol.ts";
import type { Db } from "../db/db.ts";
import { sha256Hex } from "../util/crypto.ts";

const deflate = promisify(zlib.deflate);
const inflate = promisify(zlib.inflate);

export const DAY_MS = 86_400_000;
/** Retention: every snapshot for 7 days, then one per day for the next 30 days; labelled snapshots for 30 days. */
export const KEEP_ALL_DAYS = 7;
export const DAILY_DAYS = 30;
export const LABELLED_DAYS = 30;

export type HistoryKind = "md" | "canvas";

export interface SnapshotContent {
	kind: HistoryKind;
	text: string;
}

export interface VersionRow {
	id: string;
	project_id: string;
	doc_id: string;
	kind: HistoryKind;
	created_at: number;
	by_user: string | null;
	label: string | null;
	size: number;
	content_hash: string;
}

const VERSION_COLUMNS = "id, project_id, doc_id, kind, created_at, by_user, label, size, content_hash";

/**
 * What a snapshot of this document would contain, judged by its content: a canvas has `nodes`/`edges` maps, a note a
 * `contents` text. Anything malformed or unrecognised yields null (the server must never crash on document content).
 */
export function captureContent(ydoc: Y.Doc): SnapshotContent | null {
	try {
		if (ydoc.share.has("nodes") || ydoc.share.has("edges")) {
			return { kind: "canvas", text: JSON.stringify(exportCanvas(ydoc)) };
		}
		if (ydoc.share.has("contents")) {
			return { kind: "md", text: ydoc.getText("contents").toString() };
		}
	} catch {
		return null;
	}
	return null;
}

export function isEmptyContent(content: SnapshotContent): boolean {
	if (content.kind === "md") return content.text.length === 0;
	try {
		const data = JSON.parse(content.text) as CanvasJson;
		return data.nodes.length === 0 && data.edges.length === 0;
	} catch {
		return true;
	}
}

export function getVersionRow(db: Db, projectId: string, docId: string, versionId: string): VersionRow | undefined {
	return db.get<VersionRow>(`SELECT ${VERSION_COLUMNS} FROM history_versions WHERE project_id = ? AND doc_id = ? AND id = ?`, projectId, docId, versionId);
}

export function listVersions(db: Db, projectId: string, docId: string, limit: number): VersionRow[] {
	return db.all<VersionRow>(
		`SELECT ${VERSION_COLUMNS} FROM history_versions WHERE project_id = ? AND doc_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
		projectId,
		docId,
		limit,
	);
}

/** The decompressed content of a stored version. */
export async function readVersionText(db: Db, projectId: string, docId: string, versionId: string): Promise<string | null> {
	const row = db.get<{ data: Uint8Array }>("SELECT data FROM history_versions WHERE project_id = ? AND doc_id = ? AND id = ?", projectId, docId, versionId);
	if (!row) return null;
	try {
		return (await inflate(row.data)).toString("utf8");
	} catch {
		return null;
	}
}

export interface SaveVersionInput {
	projectId: string;
	docId: string;
	content: SnapshotContent;
	by: string | null;
	label: string | null;
	now: number;
	maxPerDoc: number;
}

/**
 * Store a snapshot. Identical content to the latest version is not stored again (a label is attached to that version
 * instead). Returns the stored or existing version, or null when there is nothing worth keeping (a first, empty snapshot).
 */
export async function saveVersion(db: Db, input: SaveVersionInput): Promise<VersionRow | null> {
	const bytes = Buffer.from(input.content.text, "utf8");
	const hash = sha256Hex(bytes);
	const compressed = await deflate(bytes);
	return db.transaction(() => {
		const latest = db.get<{ id: string; content_hash: string; label: string | null }>(
			"SELECT id, content_hash, label FROM history_versions WHERE project_id = ? AND doc_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
			input.projectId,
			input.docId,
		);
		if (latest && latest.content_hash === hash) {
			if (input.label !== null && latest.label === null) {
				db.run("UPDATE history_versions SET label = ?, by_user = COALESCE(?, by_user) WHERE id = ?", input.label, input.by, latest.id);
			}
			return getVersionRow(db, input.projectId, input.docId, latest.id) ?? null;
		}
		if (!latest && input.label === null && isEmptyContent(input.content)) return null;
		const id = newId("v_");
		db.run(
			"INSERT INTO history_versions (id, project_id, doc_id, kind, created_at, by_user, label, size, content_hash, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			id,
			input.projectId,
			input.docId,
			input.content.kind,
			input.now,
			input.by,
			input.label,
			bytes.length,
			hash,
			compressed,
		);
		const excess = (db.value<number>("SELECT COUNT(*) FROM history_versions WHERE project_id = ? AND doc_id = ?", input.projectId, input.docId) ?? 0) - input.maxPerDoc;
		if (excess > 0) {
			db.run(
				"DELETE FROM history_versions WHERE id IN (SELECT id FROM history_versions WHERE project_id = ? AND doc_id = ? AND label IS NULL ORDER BY created_at ASC, rowid ASC LIMIT ?)",
				input.projectId,
				input.docId,
				excess,
			);
		}
		return getVersionRow(db, input.projectId, input.docId, id) ?? null;
	});
}

/** Apply the retention rules. The newest version of every document is always kept. Returns the number removed. */
export function pruneHistory(db: Db, now: number): number {
	const rows = db.all<{ id: string; project_id: string; doc_id: string; created_at: number; label: string | null }>(
		"SELECT id, project_id, doc_id, created_at, label FROM history_versions ORDER BY project_id, doc_id, created_at DESC, rowid DESC",
	);
	const doomed: string[] = [];
	let group = "";
	let days = new Set<number>();
	for (const row of rows) {
		const key = `${row.project_id}/${row.doc_id}`;
		if (key !== group) {
			group = key;
			days = new Set([Math.floor(row.created_at / DAY_MS)]);
			continue; // the newest version of a document stays whatever its age
		}
		const age = now - row.created_at;
		if (age < KEEP_ALL_DAYS * DAY_MS) continue;
		const day = Math.floor(row.created_at / DAY_MS);
		if (age < (KEEP_ALL_DAYS + DAILY_DAYS) * DAY_MS) {
			if (row.label !== null && age < LABELLED_DAYS * DAY_MS) {
				days.add(day);
				continue;
			}
			if (!days.has(day)) {
				days.add(day);
				continue;
			}
		}
		doomed.push(row.id);
	}
	if (doomed.length > 0) {
		db.transaction(() => {
			for (const id of doomed) db.run("DELETE FROM history_versions WHERE id = ?", id);
		});
	}
	return doomed.length;
}

export function deleteDocHistory(db: Db, projectId: string, docId: string): void {
	db.run("DELETE FROM history_versions WHERE project_id = ? AND doc_id = ?", projectId, docId);
}
