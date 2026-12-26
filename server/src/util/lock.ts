// One server per data directory. Two processes with their own document caches on the same database would
// overwrite each other's state, so a lock file with the owner's process id guards the directory.
import { readFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

const LOCK_NAME = "server.lock";
const held = new Set<string>();

export class DataDirInUseError extends Error {
	readonly pid: number;
	constructor(pid: number, file: string) {
		super(`another Canvoyage server (process ${pid}) is already using this data directory; stop it first (or delete ${file} if that process no longer exists)`);
		this.name = "DataDirInUseError";
		this.pid = pid;
	}
}

/**
 * An id that is the same for the whole life of one boot of the machine (Linux), or null where there is none. After a power cut or a reboot the
 * process id in a leftover lock file is very likely to belong to some unrelated live process; the boot id tells that the owner is gone.
 */
export function currentBootId(): string | null {
	try {
		return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
	} catch {
		return null;
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** The process id of a running server that holds the directory, or null (no lock, or a stale one from a dead process or an earlier boot). */
export async function lockHolder(dataDir: string, bootId: string | null = currentBootId()): Promise<number | null> {
	const file = path.join(dataDir, LOCK_NAME);
	if (held.has(file)) return process.pid;
	let text: string;
	try {
		text = await fsp.readFile(file, "utf8");
	} catch {
		return null;
	}
	let pid = NaN;
	let lockBoot: string | null = null;
	try {
		const parsed = JSON.parse(text.trim() || "{}") as { pid?: unknown; boot?: unknown };
		pid = Number(parsed.pid);
		lockBoot = typeof parsed.boot === "string" ? parsed.boot : null;
	} catch {
		return null; // a damaged lock file is a stale one
	}
	if (lockBoot !== null && bootId !== null && lockBoot !== bootId) return null; // written before the last reboot: its owner no longer exists
	return Number.isInteger(pid) && pid > 0 && pid !== process.pid && isAlive(pid) ? pid : null;
}

export interface DataLock {
	release(): Promise<void>;
}

export async function acquireDataLock(dataDir: string, options: { bootId?: string | null } = {}): Promise<DataLock> {
	const bootId = options.bootId === undefined ? currentBootId() : options.bootId;
	const file = path.join(dataDir, LOCK_NAME);
	if (held.has(file)) throw new DataDirInUseError(process.pid, file);
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			const handle = await fsp.open(file, "wx", 0o600);
			try {
				await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), ...(bootId ? { boot: bootId } : {}) }) + "\n");
			} finally {
				await handle.close();
			}
			held.add(file);
			return {
				async release() {
					held.delete(file);
					await fsp.rm(file, { force: true });
				},
			};
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
		let owner: number | null = null;
		try {
			owner = await lockHolder(dataDir, bootId);
		} catch {
			owner = null; // unreadable or damaged lock file: treat as stale
		}
		if (owner !== null) throw new DataDirInUseError(owner, file);
		await fsp.rm(file, { force: true }); // stale: its process is gone
	}
	throw new Error(`could not take the lock ${file}`);
}
