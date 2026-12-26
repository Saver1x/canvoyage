import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

export const IS_WINDOWS = process.platform === "win32";

export async function ensureDir(dir: string, mode = 0o700): Promise<void> {
	await fsp.mkdir(dir, { recursive: true, mode });
}

export function ensureDirSync(dir: string, mode = 0o700): void {
	fs.mkdirSync(dir, { recursive: true, mode });
}

export async function pathExists(file: string): Promise<boolean> {
	try {
		await fsp.access(file);
		return true;
	} catch {
		return false;
	}
}

/** Write a file so that a crash leaves either the old or the new content, never a partial one. */
export async function writeFileAtomic(file: string, data: string | Uint8Array, mode = 0o600): Promise<void> {
	const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
	const handle = await fsp.open(tmp, "wx", mode);
	try {
		await handle.writeFile(data);
		await handle.sync();
	} finally {
		await handle.close();
	}
	try {
		await fsp.rename(tmp, file);
	} catch (err) {
		await fsp.rm(tmp, { force: true });
		throw err;
	}
}

/**
 * Create `file` with `data` only if it does not exist yet (crash-safe: the content is complete before the name appears).
 * Returns false when the file already existed.
 */
export async function writeFileExclusive(file: string, data: string | Uint8Array, mode = 0o600): Promise<boolean> {
	const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
	const handle = await fsp.open(tmp, "wx", mode);
	try {
		await handle.writeFile(data);
		await handle.sync();
	} finally {
		await handle.close();
	}
	try {
		await fsp.link(tmp, file);
		return true;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw err;
	} finally {
		await fsp.rm(tmp, { force: true });
	}
}

/** Free space in bytes available to an unprivileged process on the file system holding `dir`. */
export async function freeDiskBytes(dir: string): Promise<number> {
	const stats = await fsp.statfs(dir);
	return Number(stats.bavail) * Number(stats.bsize);
}

export async function fileSize(file: string): Promise<number> {
	try {
		return (await fsp.stat(file)).size;
	} catch {
		return 0;
	}
}

/** Remove files in `dir` whose name matches and that are older than `maxAgeMs`. Returns the number removed. */
export async function removeOldFiles(dir: string, match: (name: string) => boolean, maxAgeMs: number, now: number): Promise<number> {
	let removed = 0;
	let names: string[];
	try {
		names = await fsp.readdir(dir);
	} catch {
		return 0;
	}
	for (const name of names) {
		if (!match(name)) continue;
		const full = path.join(dir, name);
		try {
			const stat = await fsp.stat(full);
			if (stat.isFile() && now - stat.mtimeMs >= maxAgeMs) {
				await fsp.rm(full, { force: true });
				removed++;
			}
		} catch {
			/* vanished meanwhile */
		}
	}
	return removed;
}
