// Garbage collection (docs/PROTOCOL.md §2.5, §3): purge deleted projects after the trash period, remove old index
// tombstones (a server-side change that is broadcast), drop references to attachments nobody uses, and delete
// attachment files that are unreferenced. Deliberately conservative: when in doubt, keep the data.
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { isSha256Hex } from "../../../shared/files.ts";
import type { App } from "../app.ts";
import { dropProjectBlobRef, blobFile, deleteBlobRow, listOrphanBlobs, listProjectBlobRefs } from "../services/blobs.ts";
import { deleteDocHistory, DAY_MS } from "../services/history.ts";
import { readIndexFiles, removeIndexEntries } from "../services/index-doc.ts";
import { liveProjectIds, purgeProject } from "../services/projects.ts";
import { pruneAudit, writeAudit } from "../services/audit.ts";
import { removeOldFiles } from "../util/fsutil.ts";

const HOUR_MS = 3_600_000;
const AUDIT_RETENTION_DAYS = 180;

export interface GcReport {
	projectsPurged: number;
	tombstonesRemoved: number;
	docsPurged: number;
	blobRefsDropped: number;
	blobFilesDeleted: number;
	blobBytesFreed: number;
	strayFilesDeleted: number;
	skippedProjects: string[];
	guestsRemoved: number;
	linksRemoved: number;
	tmpRemoved: number;
	auditPruned: number;
}

/** Delete a document's stored data and history. Returns false when somebody has it open (the next run will try again). */
function purgeDoc(app: App, projectId: string, docId: string): boolean {
	const live = app.docs.peek(projectId, docId);
	if (live && !app.docs.discard(live)) return false;
	app.db.transaction(() => {
		app.db.run("DELETE FROM doc_updates WHERE project_id = ? AND doc_id = ?", projectId, docId);
		deleteDocHistory(app.db, projectId, docId);
	});
	return true;
}

export async function runGc(app: App, now = app.clock.now()): Promise<GcReport> {
	const report: GcReport = {
		projectsPurged: 0,
		tombstonesRemoved: 0,
		docsPurged: 0,
		blobRefsDropped: 0,
		blobFilesDeleted: 0,
		blobBytesFreed: 0,
		strayFilesDeleted: 0,
		skippedProjects: [],
		guestsRemoved: 0,
		linksRemoved: 0,
		tmpRemoved: 0,
		auditPruned: 0,
	};
	const db = app.db;
	const trashMs = app.cfg.trashDays * DAY_MS;
	const cutoff = now - trashMs;

	// 1. Deleted projects whose trash period is over.
	for (const row of db.all<{ id: string }>("SELECT id FROM projects WHERE deleted_at IS NOT NULL AND deleted_at <= ?", cutoff)) {
		app.docs.dropProject(row.id);
		purgeProject(db, row.id);
		writeAudit(db, now, "system", "project.purge", { projectId: row.id });
		report.projectsPurged++;
	}

	// 2. Live projects: tombstones, unused attachment references, orphaned documents.
	const referencedEverywhere = new Set<string>();
	for (const projectId of liveProjectIds(db)) {
		const index = app.docs.get(projectId, "index");
		try {
			const pending = index.ydoc.store.pendingStructs !== null || index.ydoc.store.pendingDs !== null;
			let files: ReturnType<typeof readIndexFiles>;
			try {
				if (index.corrupt > 0 || pending) throw new Error("index is damaged");
				files = readIndexFiles(index.ydoc);
			} catch {
				app.log.warn("garbage collection skipped a project whose index cannot be read", { project: projectId });
				report.skippedProjects.push(projectId);
				continue;
			}
			const expired = files.filter((f) => f.del !== null && now - f.del >= trashMs).map((f) => f.id);
			if (expired.length > 0) {
				app.docs.transact(projectId, "index", (ydoc) => {
					removeIndexEntries(ydoc, expired);
				});
				report.tombstonesRemoved += expired.length;
				for (const id of expired) if (purgeDoc(app, projectId, id)) report.docsPurged++;
				files = readIndexFiles(index.ydoc);
			}
			const hashes = new Set<string>();
			const ids = new Set<string>();
			for (const file of files) {
				ids.add(file.id);
				if (file.hash) hashes.add(file.hash);
			}
			for (const hash of hashes) referencedEverywhere.add(hash);
			for (const ref of listProjectBlobRefs(db, projectId)) {
				if (!hashes.has(ref.hash) && ref.created_at <= cutoff) {
					dropProjectBlobRef(db, projectId, ref.hash);
					report.blobRefsDropped++;
				}
			}
			const stored = db.all<{ doc_id: string; updated: number }>(
				"SELECT doc_id, MAX(created_at) AS updated FROM doc_updates WHERE project_id = ? GROUP BY doc_id",
				projectId,
			);
			for (const doc of stored) {
				if (doc.doc_id !== "index" && !ids.has(doc.doc_id) && doc.updated <= cutoff && purgeDoc(app, projectId, doc.doc_id)) report.docsPurged++;
			}
		} finally {
			if (index.subs.size === 0) app.docs.evict(index);
		}
	}

	// 3. Attachment files nobody references. Skipped entirely when any project could not be examined.
	if (report.skippedProjects.length === 0) {
		for (const blob of listOrphanBlobs(db)) {
			if (referencedEverywhere.has(blob.hash)) continue;
			try {
				await fsp.rm(blobFile(app.paths.blobsDir, blob.hash), { force: true });
			} catch {
				continue;
			}
			deleteBlobRow(db, blob.hash);
			report.blobFilesDeleted++;
			report.blobBytesFreed += blob.size;
		}
		report.strayFilesDeleted = await removeStrayBlobFiles(app, now);
	}

	// 4. Housekeeping.
	report.tmpRemoved = await removeOldFiles(app.paths.blobTmpDir, (name) => name.endsWith(".part"), HOUR_MS, now);
	report.guestsRemoved = db.run("DELETE FROM users WHERE kind = 'guest' AND guest_expires_at IS NOT NULL AND guest_expires_at <= ?", now - DAY_MS).changes;
	report.linksRemoved = db.run("DELETE FROM link_invites WHERE expires_at <= ?", now - DAY_MS).changes;
	report.auditPruned = pruneAudit(db, now - AUDIT_RETENTION_DAYS * DAY_MS);
	app.devices.sweep();
	app.limiter.sweep();
	return report;
}

/** Files in the blob directory that have no database row (left over from a crash) and are older than an hour. */
async function removeStrayBlobFiles(app: App, now: number): Promise<number> {
	let removed = 0;
	let dirs: string[];
	try {
		dirs = await fsp.readdir(app.paths.blobsDir);
	} catch {
		return 0;
	}
	for (const dir of dirs) {
		if (!/^[0-9a-f]{2}$/.test(dir)) continue;
		const full = path.join(app.paths.blobsDir, dir);
		let names: string[];
		try {
			names = await fsp.readdir(full);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!isSha256Hex(name) || !name.startsWith(dir)) continue;
			if (app.db.get<{ x: number }>("SELECT 1 AS x FROM blobs WHERE hash = ?", name)) continue;
			try {
				const file = path.join(full, name);
				const stat = await fsp.stat(file);
				if (stat.isFile() && now - stat.mtimeMs >= HOUR_MS) {
					await fsp.rm(file, { force: true });
					removed++;
				}
			} catch {
				/* vanished meanwhile */
			}
		}
	}
	return removed;
}
