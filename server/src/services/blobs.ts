// Attachment storage: content-addressed files shared across projects, with per-project reference accounting.
import * as path from "node:path";
import { isSha256Hex } from "../../../shared/files.ts";
import type { Db } from "../db/db.ts";

export interface BlobRow {
	hash: string;
	size: number;
	mime: string;
	crc32: number;
	created_at: number;
}

/** Where a blob lives: `<blobsDir>/<first two hex digits>/<hash>`. Only ever called with a validated hash. */
export function blobFile(blobsDir: string, hash: string): string {
	if (!isSha256Hex(hash)) throw new Error("not a SHA-256 hash");
	return path.join(blobsDir, hash.slice(0, 2), hash);
}

export function getBlob(db: Db, hash: string): BlobRow | undefined {
	return db.get<BlobRow>("SELECT * FROM blobs WHERE hash = ?", hash);
}

/** The blob, but only if the project holds a reference to it. */
export function getProjectBlob(db: Db, projectId: string, hash: string): BlobRow | undefined {
	return db.get<BlobRow>(
		"SELECT b.* FROM project_blobs pb JOIN blobs b ON b.hash = pb.hash WHERE pb.project_id = ? AND pb.hash = ?",
		projectId,
		hash,
	);
}

/** Store the blob row (if new) and the project's reference. Returns whether the project's reference is new. */
export function recordBlob(db: Db, projectId: string, blob: BlobRow, now: number): boolean {
	return db.transaction(() => {
		db.run("INSERT OR IGNORE INTO blobs (hash, size, mime, crc32, created_at) VALUES (?, ?, ?, ?, ?)", blob.hash, blob.size, blob.mime, blob.crc32, now);
		return db.run("INSERT OR IGNORE INTO project_blobs (project_id, hash, created_at) VALUES (?, ?, ?)", projectId, blob.hash, now).changes > 0;
	});
}

export function projectBlobBytes(db: Db, projectId: string): number {
	return db.value<number>("SELECT COALESCE(SUM(b.size), 0) FROM project_blobs pb JOIN blobs b ON b.hash = pb.hash WHERE pb.project_id = ?", projectId) ?? 0;
}

export function totalBlobBytes(db: Db): number {
	return db.value<number>("SELECT COALESCE(SUM(size), 0) FROM blobs") ?? 0;
}

export function totalDocBytes(db: Db): number {
	return db.value<number>("SELECT COALESCE(SUM(LENGTH(data)), 0) FROM doc_updates") ?? 0;
}

export interface ProjectBlobRef {
	hash: string;
	created_at: number;
}

export function listProjectBlobRefs(db: Db, projectId: string): ProjectBlobRef[] {
	return db.all<ProjectBlobRef>("SELECT hash, created_at FROM project_blobs WHERE project_id = ?", projectId);
}

export function dropProjectBlobRef(db: Db, projectId: string, hash: string): void {
	db.run("DELETE FROM project_blobs WHERE project_id = ? AND hash = ?", projectId, hash);
}

/** Blobs that no project references any more. */
export function listOrphanBlobs(db: Db): BlobRow[] {
	return db.all<BlobRow>("SELECT b.* FROM blobs b WHERE NOT EXISTS (SELECT 1 FROM project_blobs pb WHERE pb.hash = b.hash)");
}

export function deleteBlobRow(db: Db, hash: string): void {
	db.run("DELETE FROM blobs WHERE hash = ? AND NOT EXISTS (SELECT 1 FROM project_blobs WHERE hash = ?)", hash, hash);
}

export function percentDecodeName(header: string | string[] | undefined): string | null {
	if (typeof header !== "string" || header.length === 0 || header.length > 1024) return null;
	let decoded: string;
	try {
		decoded = decodeURIComponent(header);
	} catch {
		return null;
	}
	// eslint-disable-next-line no-control-regex
	if (decoded.length === 0 || decoded.length > 255 || /[\u0000-\u001f\u007f]/.test(decoded)) return null;
	return decoded;
}
