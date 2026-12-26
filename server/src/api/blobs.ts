// Attachments (docs/PROTOCOL.md §2.5): streaming upload with hash and type verification, ranged download.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import { extensionOf, isSha256Hex, sniffFile } from "../../../shared/files.ts";
import type { App } from "../app.ts";
import { ApiError, badRequest, notFound } from "../errors.ts";
import type { RequestContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { blobFile, getBlob, getProjectBlob, percentDecodeName, recordBlob } from "../services/blobs.ts";
import { projectBytes, touchProject } from "../services/projects.ts";
import { randomHex } from "../util/crypto.ts";
import { pathExists } from "../util/fsutil.ts";

const HEAD_BYTES = 65_536;
const MAX_SVG_BYTES = 5 * 1024 * 1024;
const MAX_CONCURRENT_UPLOADS = 16;

interface Received {
	size: number;
	sha256: string;
	crc32: number;
	head: Buffer;
}

function hashParam(value: string): string {
	if (!isSha256Hex(value)) throw new ApiError("invalid_hash", "the hash must be 64 lowercase hex digits");
	return value;
}

type ByteRange = { start: number; end: number };

/** One `bytes=a-b` range. Returns null for anything that is not a single valid range (the header is then ignored). */
export function parseRange(header: string | undefined, size: number): ByteRange | "unsatisfiable" | null {
	if (!header) return null;
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match || (match[1] === "" && match[2] === "")) return null;
	if (match[1] === "") {
		const suffix = Number(match[2]);
		if (suffix === 0) return "unsatisfiable";
		return size === 0 ? "unsatisfiable" : { start: Math.max(0, size - suffix), end: size - 1 };
	}
	const start = Number(match[1]);
	if (match[2] !== "" && Number(match[2]) < start) return null;
	if (start >= size) return "unsatisfiable";
	const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
	return { start, end };
}

async function writeAll(handle: fsp.FileHandle, chunk: Buffer): Promise<void> {
	let offset = 0;
	while (offset < chunk.length) {
		const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
		offset += bytesWritten;
	}
}

/** Stream the request body into `file`, hashing it on the way. Enforces the size limits while reading. */
async function receiveToFile(
	req: IncomingMessage,
	file: string,
	limits: { maxBytes: number; freeBytes: number | null; idleMs: number },
): Promise<Received> {
	const hash = createHash("sha256");
	let crc = 0;
	let size = 0;
	const head: Buffer[] = [];
	let headLength = 0;
	let idle: ReturnType<typeof setTimeout> | undefined;
	const arm = (): void => {
		if (idle) clearTimeout(idle);
		idle = setTimeout(() => req.destroy(new Error("upload stalled")), limits.idleMs);
	};
	const handle = await fsp.open(file, "wx", 0o600);
	try {
		arm();
		// destroyOnReturn: false keeps the connection alive so that an error answer can still be delivered.
		for await (const piece of req.iterator({ destroyOnReturn: false })) {
			const chunk = piece as Buffer;
			arm();
			size += chunk.length;
			if (size > limits.maxBytes) {
				throw new ApiError("too_large", `attachments may be at most ${limits.maxBytes} bytes`, { closeConnection: true });
			}
			if (limits.freeBytes !== null && size > limits.freeBytes) {
				throw new ApiError("quota_exceeded", "the server is low on disk space", { closeConnection: true });
			}
			hash.update(chunk);
			crc = zlib.crc32(chunk, crc);
			if (headLength < HEAD_BYTES) {
				const part = Buffer.from(chunk.subarray(0, HEAD_BYTES - headLength));
				head.push(part);
				headLength += part.length;
			}
			await writeAll(handle, chunk);
		}
		await handle.sync();
	} catch (err) {
		if (err instanceof ApiError) throw err;
		throw badRequest("the upload was interrupted");
	} finally {
		if (idle) clearTimeout(idle);
		await handle.close();
	}
	return { size, sha256: hash.digest("hex"), crc32: crc >>> 0, head: Buffer.concat(head) };
}

export function registerBlobRoutes(router: Router, app: App): void {
	let uploading = 0;

	const send = async (c: RequestContext): Promise<void> => {
		const { project } = c.requireProject(c.params.id, "viewer");
		const hash = hashParam(c.params.sha256);
		const blob = getProjectBlob(app.db, project.id, hash);
		if (!blob) throw notFound("no such attachment");
		const file = blobFile(app.paths.blobsDir, hash);
		let size: number;
		try {
			size = (await fsp.stat(file)).size;
		} catch {
			app.log.error("attachment file is missing", { project: project.id, hash });
			throw notFound("no such attachment");
		}
		if (size !== blob.size) {
			app.log.error("attachment file has the wrong size", { project: project.id, hash });
			throw new ApiError("server_error", "this attachment is damaged on the server");
		}
		const etag = `"${hash}"`;
		const headers: Record<string, string | number> = {
			"Content-Type": blob.mime,
			"Cache-Control": "private, max-age=31536000, immutable",
			"X-Content-Type-Options": "nosniff",
			"Content-Security-Policy": "sandbox",
			"Content-Disposition": blob.mime === "image/svg+xml" ? "attachment" : "inline",
			"Accept-Ranges": "bytes",
			ETag: etag,
		};
		if (c.req.headers["if-none-match"] === etag) {
			c.res.writeHead(304, headers);
			c.res.end();
			return;
		}
		const range = parseRange(c.req.headers.range, size);
		if (range === "unsatisfiable") {
			c.res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}`, "Content-Length": 0 });
			c.res.end();
			return;
		}
		const start = range ? range.start : 0;
		const end = range ? range.end : size - 1;
		headers["Content-Length"] = size === 0 ? 0 : end - start + 1;
		if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
		c.res.writeHead(range ? 206 : 200, headers);
		if (c.method === "HEAD" || size === 0) {
			c.res.end();
			return;
		}
		try {
			await pipeline(fs.createReadStream(file, { start, end }), c.res);
		} catch {
			c.res.destroy();
		}
	};
	router.get("/api/projects/:id/blobs/:sha256", send);

	router.put(
		"/api/projects/:id/blobs/:sha256",
		async (c) => {
			const { project } = c.requireProject(c.params.id, "editor");
			const hash = hashParam(c.params.sha256);
			const name = percentDecodeName(c.req.headers["x-ct-name"]);
			if (name === null) throw badRequest("the X-CT-Name header (percent-encoded file name) is required");
			const cfg = app.cfg;
			let declared: number | null = null;
			const lengthHeader = c.req.headers["content-length"];
			if (lengthHeader !== undefined) {
				declared = Number(lengthHeader);
				if (!Number.isSafeInteger(declared) || declared < 0) throw badRequest("invalid content length");
			}
			if (declared !== null && declared > cfg.maxBlobBytes) {
				throw new ApiError("too_large", `attachments may be at most ${cfg.maxBlobBytes} bytes`, {
					closeConnection: declared > Math.max(16 * 1024 * 1024, 2 * cfg.maxBlobBytes),
				});
			}
			const free = await app.freeDisk();
			if (free - (declared ?? 0) < cfg.minFreeDiskBytes) throw new ApiError("quota_exceeded", "the server is low on disk space");
			if (uploading >= MAX_CONCURRENT_UPLOADS) throw new ApiError("rate_limited", "too many uploads at once", { headers: { "Retry-After": "5" } });

			uploading++;
			const tmp = path.join(app.paths.blobTmpDir, `${randomHex(16)}.part`);
			try {
				await fsp.mkdir(app.paths.blobTmpDir, { recursive: true });
				const received = await receiveToFile(c.req, tmp, {
					maxBytes: cfg.maxBlobBytes,
					freeBytes: declared === null ? Math.max(0, free - cfg.minFreeDiskBytes) : null,
					idleMs: app.tuning.blobIdleTimeoutMs,
				});
				if (received.sha256 !== hash) throw new ApiError("invalid_hash", "the content does not match the hash in the address");

				let mime: string;
				if (extensionOf(name) === "svg") {
					if (received.size > MAX_SVG_BYTES) throw new ApiError("too_large", "SVG files over 5 MiB are not accepted");
					const bytes = await fsp.readFile(tmp);
					const verdict = sniffFile(name, bytes, { svgScanLimit: bytes.length });
					if (!verdict.ok) throw new ApiError("unsupported_type", verdict.reason);
					mime = verdict.mime;
				} else {
					const verdict = sniffFile(name, received.head);
					if (!verdict.ok) throw new ApiError("unsupported_type", verdict.reason);
					mime = verdict.mime;
				}

				const known = getBlob(app.db, hash);
				if (!getProjectBlob(app.db, project.id, hash) && projectBytes(app.db, project.id) + received.size > cfg.maxProjectBytes) {
					throw new ApiError("quota_exceeded", "this project has reached its storage quota");
				}

				const dest = blobFile(app.paths.blobsDir, hash);
				await fsp.mkdir(path.dirname(dest), { recursive: true });
				if (!known || !(await pathExists(dest))) {
					try {
						await fsp.rename(tmp, dest);
					} catch (err) {
						if (!(await pathExists(dest))) throw err; // a concurrent identical upload won the race
					}
				}
				const now = app.clock.now();
				const stored = known ?? { hash, size: received.size, mime, crc32: received.crc32, created_at: now };
				const created = recordBlob(app.db, project.id, stored, now);
				app.docs.invalidateUsage(project.id);
				try {
					touchProject(app.db, project.id, now);
				} catch {
					/* cosmetic */
				}
				c.json(created ? 201 : 200, { hash, size: stored.size, mime: stored.mime });
			} finally {
				uploading--;
				await fsp.rm(tmp, { force: true });
			}
		},
		{ limiter: "blobPut" },
	);
}
