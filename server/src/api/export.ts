// Project export as a ZIP archive (docs/PROTOCOL.md §2.4): current notes, canvases (project-relative form) and attachments.
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { exportCanvas, formatCanvasData } from "../../../shared/canvas-data.ts";
import { normalizeProjectPath, pathCollisionKey } from "../../../shared/files.ts";
import type { App } from "../app.ts";
import { ApiError } from "../errors.ts";
import type { Router } from "../http/router.ts";
import { blobFile, getProjectBlob } from "../services/blobs.ts";
import { readIndexFiles } from "../services/index-doc.ts";
import { crc32Of, zipChunks, zipLength, ZipLimitError, type ZipEntry } from "../services/zip.ts";

const MAX_TEXT_BYTES = 256 * 1024 * 1024;

function archiveName(projectName: string): string {
	const base = projectName.normalize("NFKD").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
	return `${base || "project"}.zip`;
}

/** The archive entries of a project: valid, unique paths only. */
async function collectEntries(app: App, projectId: string): Promise<ZipEntry[]> {
	const index = app.docs.readTransient(projectId, "index");
	let files: ReturnType<typeof readIndexFiles> = [];
	try {
		files = readIndexFiles(index);
	} catch (err) {
		app.log.warn("project index could not be read for export", { project: projectId, err });
	} finally {
		index.destroy();
	}
	const entries: ZipEntry[] = [];
	const seen = new Set<string>();
	let textBytes = 0;
	const live = files.filter((f) => f.del === null && f.kind !== null).sort((a, b) => String(a.path).localeCompare(String(b.path)));
	for (const file of live) {
		const path = normalizeProjectPath(file.path);
		if (path === null || seen.has(pathCollisionKey(path))) continue;
		if (file.kind === "blob") {
			if (!file.hash) continue;
			const blob = getProjectBlob(app.db, projectId, file.hash);
			if (!blob) continue;
			const diskPath = blobFile(app.paths.blobsDir, blob.hash);
			try {
				if ((await fsp.stat(diskPath)).size !== blob.size) continue;
			} catch {
				continue;
			}
			seen.add(pathCollisionKey(path));
			entries.push({
				name: path,
				mtime: file.mtime || blob.created_at,
				size: blob.size,
				crc32: blob.crc32,
				body: () => fs.createReadStream(diskPath),
			});
			continue;
		}
		const ydoc = app.docs.readTransient(projectId, file.id);
		let bytes: Buffer;
		try {
			const text = file.kind === "md" ? ydoc.getText("contents").toString() : formatCanvasData(exportCanvas(ydoc));
			bytes = Buffer.from(text, "utf8");
		} catch {
			continue; // a malformed document is left out rather than failing the export
		} finally {
			ydoc.destroy();
		}
		textBytes += bytes.length;
		if (textBytes > MAX_TEXT_BYTES) throw new ApiError("too_large", "this project is too large to export in one archive");
		seen.add(pathCollisionKey(path));
		entries.push({ name: path, mtime: file.mtime || app.clock.now(), size: bytes.length, crc32: crc32Of(bytes), body: () => [bytes] });
	}
	return entries;
}

export function registerExportRoutes(router: Router, app: App): void {
	router.get("/api/projects/:id/export", async (c) => {
		const { project } = c.requireProject(c.params.id, "viewer");
		if (app.activeExports >= app.tuning.maxConcurrentExports) {
			throw new ApiError("rate_limited", "other exports are running, try again in a moment", { headers: { "Retry-After": "5" } });
		}
		app.activeExports++;
		try {
			const entries = await collectEntries(app, project.id);
			let length: number;
			try {
				length = zipLength(entries);
			} catch (err) {
				if (err instanceof ZipLimitError) throw new ApiError("too_large", "this project is too large to export in one archive");
				throw err;
			}
			const name = archiveName(project.name);
			c.res.writeHead(200, {
				"Content-Type": "application/zip",
				"Content-Length": length,
				"Content-Disposition": `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
				"Cache-Control": "no-store",
			});
			if (c.method === "HEAD") {
				c.res.end();
				return;
			}
			try {
				await pipeline(Readable.from(zipChunks(entries)), c.res);
			} catch (err) {
				app.log.warn("export stopped", { project: project.id, err });
				c.res.destroy();
			}
		} finally {
			app.activeExports--;
		}
	});
}
