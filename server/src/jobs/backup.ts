// Consistent copies of the database (SQLite online backup API), verified after writing, newest N kept.
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import type { App } from "../app.ts";
import { fileSize } from "../util/fsutil.ts";

const BACKUP_NAME = /^canvoyage-\d{8}-\d{6}-\d{3}\.sqlite$/;

export interface BackupResult {
	file: string;
	path: string;
	bytes: number;
}

function stamp(ms: number): string {
	const d = new Date(ms);
	const p = (n: number, width = 2): string => String(n).padStart(width, "0");
	return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-${p(d.getUTCMilliseconds(), 3)}`;
}

/** Open a database file, make it self-contained (no -wal/-shm companions) and check it. Throws if it is damaged. */
export function verifyDatabaseFile(file: string): void {
	const db = new DatabaseSync(file);
	try {
		db.exec("PRAGMA journal_mode = DELETE");
		const check = db.prepare("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
		if (check.length !== 1 || Object.values(check[0])[0] !== "ok") throw new Error("integrity check failed");
		const tables = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get() as { n: number };
		if (tables.n !== 1) throw new Error("not a Canvoyage database");
	} finally {
		db.close();
	}
}

export function listBackups(dir: string): Promise<string[]> {
	return fsp
		.readdir(dir)
		.then((names) => names.filter((name) => BACKUP_NAME.test(name)).sort())
		.catch(() => []);
}

/** Copy the live database into `backups/`, verify the copy, prune old copies. */
export async function backupDatabase(app: App, now = app.clock.now()): Promise<BackupResult> {
	const dir = app.paths.backupsDir;
	await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
	const size = (await fileSize(app.paths.dbFile)) + (await fileSize(`${app.paths.dbFile}-wal`));
	const free = await app.freeDisk();
	if (free < size * 2 + app.cfg.minFreeDiskBytes / 4) throw new Error("not enough free disk space for a database backup");
	const name = `canvoyage-${stamp(now)}.sqlite`;
	const final = path.join(dir, name);
	const partial = path.join(dir, `.${name}.partial`);
	try {
		await backup(app.db.raw, partial, { rate: 256 });
		verifyDatabaseFile(partial);
		await fsp.rename(partial, final);
	} catch (err) {
		await fsp.rm(partial, { force: true });
		await fsp.rm(`${partial}-wal`, { force: true });
		await fsp.rm(`${partial}-shm`, { force: true });
		throw err;
	}
	const names = await listBackups(dir);
	for (const old of names.slice(0, Math.max(0, names.length - app.cfg.backupKeep))) await fsp.rm(path.join(dir, old), { force: true });
	app.db.run("INSERT INTO kv (key, value) VALUES ('last_backup_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(now));
	return { file: name, path: final, bytes: await fileSize(final) };
}

/**
 * Put a backup in place of the live database. The server must not be running. The current database files are
 * moved aside (never deleted) so the restore itself can be undone.
 */
export async function restoreBackup(dataDir: string, backupFile: string, now = Date.now()): Promise<{ movedTo: string | null }> {
	const target = path.join(dataDir, "canvoyage.sqlite");
	const check = path.join(dataDir, `.restore-check-${stamp(now)}.sqlite`);
	const incoming = path.join(dataDir, `.restore-incoming-${stamp(now)}.sqlite`);
	try {
		// The check runs on a copy, so the backup file itself is never touched.
		await fsp.copyFile(backupFile, check);
		verifyDatabaseFile(check);
		await fsp.copyFile(backupFile, incoming);
		let movedTo: string | null = null;
		if ((await fileSize(target)) > 0) {
			movedTo = `${target}.before-restore-${stamp(now)}`;
			await fsp.rename(target, movedTo);
		}
		await fsp.rm(`${target}-wal`, { force: true });
		await fsp.rm(`${target}-shm`, { force: true });
		try {
			await fsp.rename(incoming, target);
		} catch (err) {
			if (movedTo) await fsp.rename(movedTo, target).catch(() => undefined);
			throw err;
		}
		return { movedTo };
	} finally {
		for (const file of [check, incoming]) {
			await fsp.rm(file, { force: true });
			await fsp.rm(`${file}-wal`, { force: true });
			await fsp.rm(`${file}-shm`, { force: true });
		}
	}
}
