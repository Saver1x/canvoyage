import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { listBackups, restoreBackup, verifyDatabaseFile } from "../src/jobs/backup.ts";
import { makeProject } from "./helpers/fixtures.ts";
import { ManualClock, startTestServer, type TestServer } from "./helpers/server.ts";
import { Session } from "./helpers/api.ts";

const HOUR = 3_600_000;
const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

describe("database backups", () => {
	let ts: TestServer;
	const clock = new ManualClock();
	before(async () => {
		ts = await startTestServer({ clock, backupKeep: 3 });
	});
	after(async () => ts.cleanup());

	const backupsDir = (): string => path.join(ts.srv.config.dataDir, "backups");

	it("writes a verified, self-contained copy that holds the data", async () => {
		const f = await makeProject(ts);
		const result = await ts.srv.app.jobs.backupNow(clock.now());
		assert.match(result.file, /^canvoyage-\d{8}-\d{6}-\d{3}\.sqlite$/);
		assert.equal(result.path, path.join(backupsDir(), result.file));
		assert.ok(result.bytes > 4096);
		assert.deepEqual(fs.readdirSync(backupsDir()).sort(), [result.file], "no partial, wal or shm files are left behind");
		const copy = new DatabaseSync(result.path, { readOnly: true });
		try {
			assert.equal((copy.prepare("PRAGMA integrity_check").get() as Record<string, unknown>).integrity_check, "ok");
			const row = copy.prepare("SELECT name FROM projects WHERE id = ?").get(f.projectId) as { name: string };
			assert.ok(row.name.startsWith("Project "), "the project made before the backup is in it");
			assert.equal((copy.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n >= 5, true);
			assert.equal((copy.prepare("SELECT COUNT(*) AS n FROM blobs").get() as { n: number }).n >= 1, true);
		} finally {
			copy.close();
		}
		assert.equal(ts.srv.app.db.value<string>("SELECT value FROM kv WHERE key = 'last_backup_at'"), String(clock.now()));
	});

	it("is consistent even while the server keeps writing", async () => {
		const owner = await ts.login("busy-owner");
		const writer = (async () => {
			for (let i = 0; i < 60; i++) await owner.createProject(`busy ${i}`).catch(() => undefined);
		})();
		clock.advance(HOUR);
		const result = await ts.srv.app.jobs.backupNow(clock.now());
		await writer;
		const check = `${result.path}.check`;
		fs.copyFileSync(result.path, check);
		try {
			verifyDatabaseFile(check); // integrity check of an independent copy
		} finally {
			fs.rmSync(check, { force: true });
		}
	});

	it("keeps only the newest CT_BACKUP_KEEP copies", async () => {
		for (let i = 0; i < 5; i++) {
			clock.advance(HOUR);
			await ts.srv.app.jobs.backupNow(clock.now());
		}
		const names = await listBackups(backupsDir());
		assert.equal(names.length, 3);
		assert.deepEqual(names, [...names].sort(), "the newest three, in time order");
		const newest = names.at(-1)!;
		assert.ok(newest.includes(new Date(clock.now()).toISOString().slice(0, 10).replaceAll("-", "")));
	});

	it("runs once a day when due and says nothing when it is not", async () => {
		const own = await startTestServer({ clock: new ManualClock() });
		try {
			const c = own.options.clock as ManualClock;
			assert.ok(await own.srv.app.jobs.backupIfDue(c.now()), "never ran: due");
			assert.equal(await own.srv.app.jobs.backupIfDue(c.now() + 23 * HOUR), null);
			assert.ok(await own.srv.app.jobs.backupIfDue(c.now() + 25 * HOUR), "due again after a day");
		} finally {
			await own.cleanup();
		}
	});

	it("the hourly job makes the backup when due", async () => {
		const own = await startTestServer({ clock: new ManualClock() });
		try {
			await own.srv.app.jobs.hourly(own.options.clock!.now());
			assert.equal((await listBackups(path.join(own.srv.config.dataDir, "backups"))).length, 1);
		} finally {
			await own.cleanup();
		}
	});

	it("the admin can trigger one, and only the admin", async () => {
		const own = await startTestServer();
		try {
			assert.equal((await own.api.post("/api/admin/backup", {})).status, 401);
			const user = await own.login("not-admin");
			assert.equal((await user.post("/api/admin/backup", {})).status, 401);
			const r = await own.api.call("POST", "/api/admin/backup", { token: own.srv.adminToken, body: {} });
			assert.equal(r.status, 200);
			assert.match(r.json.file, /^canvoyage-.*\.sqlite$/);
			assert.ok(r.json.bytes > 0);
			assert.ok(!r.text.includes(own.srv.config.dataDir), "only the file name, not the path");
			assert.ok(fs.existsSync(path.join(own.srv.config.dataDir, "backups", r.json.file)));
		} finally {
			await own.cleanup();
		}
	});

	it("refuses to run when there is not enough free disk and cleans up after a failure", async () => {
		const own = await startTestServer({ minFreeDiskBytes: 1_000_000 });
		try {
			own.disk.value = 10_000;
			await assert.rejects(() => own.srv.app.jobs.backupNow(), /not enough free disk space/);
			own.disk.value = null;
			assert.deepEqual(fs.readdirSync(path.join(own.srv.config.dataDir, "backups")), []);
		} finally {
			await own.cleanup();
		}
	});

	it("detects a damaged database file", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-verify-"));
		try {
			const bad = path.join(dir, "bad.sqlite");
			fs.writeFileSync(bad, Buffer.alloc(8192, 1));
			assert.throws(() => verifyDatabaseFile(bad));
			const foreign = path.join(dir, "foreign.sqlite");
			const other = new DatabaseSync(foreign);
			other.exec("CREATE TABLE something (x)");
			other.close();
			assert.throws(() => verifyDatabaseFile(foreign), /not a Canvoyage database/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("restoring a backup", () => {
	it("puts the old state back, keeps the replaced database aside and leaves attachments alone", async () => {
		const ts = await startTestServer();
		try {
			const f = await makeProject(ts);
			const note = await f.owner.get(`/api/projects/${f.projectId}`);
			assert.equal(note.status, 200);
			const backup = await ts.srv.app.jobs.backupNow();
			// Things that happen after the backup: a project is deleted for good, a user appears.
			await f.owner.del(`/api/projects/${f.projectId}`);
			const newcomer = await ts.login("after-the-backup");
			assert.equal((await newcomer.get("/api/me")).status, 200);
			const dataDir = ts.srv.config.dataDir;
			const blobCount = fs.readdirSync(path.join(dataDir, "blobs")).length;
			await ts.stop();

			const result = await restoreBackup(dataDir, backup.path);
			assert.ok(result.movedTo && fs.existsSync(result.movedTo), "the replaced database is kept");
			assert.ok(!fs.existsSync(path.join(dataDir, "canvoyage.sqlite-wal")));
			assert.equal(fs.readdirSync(path.join(dataDir, "blobs")).length, blobCount);
			assert.deepEqual(
				fs.readdirSync(dataDir).filter((n) => n.startsWith(".restore-")),
				[],
				"no temporary files",
			);

			await ts.restart();
			assert.equal((await f.owner.get(`/api/projects/${f.projectId}`)).status, 200, "the deleted project is back");
			assert.equal((await ts.api.get("/api/me", newcomer.token)).status, 401, "the user created after the backup does not exist in it");
			const session = new Session(ts.api, f.owner.token, f.owner.user);
			assert.equal((await session.get("/api/projects")).json.projects.length, 1);
			assert.deepEqual(Buffer.from((await session.get(`/api/projects/${f.projectId}/blobs/${f.blobHash}`)).bytes).subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]), "attachments are still served");
		} finally {
			await ts.cleanup();
		}
	});

	it("refuses a damaged backup and leaves the current database untouched", async () => {
		const ts = await startTestServer();
		try {
			const f = await makeProject(ts);
			const dataDir = ts.srv.config.dataDir;
			await ts.stop();
			const bogus = path.join(dataDir, "backups", "bogus.sqlite");
			fs.writeFileSync(bogus, Buffer.alloc(9000, 7));
			const before = fs.readFileSync(path.join(dataDir, "canvoyage.sqlite"));
			await assert.rejects(() => restoreBackup(dataDir, bogus));
			assert.deepEqual(fs.readFileSync(path.join(dataDir, "canvoyage.sqlite")), before);
			assert.deepEqual(
				fs.readdirSync(dataDir).filter((n) => n.startsWith(".restore-")),
				[],
			);
			await ts.restart();
			assert.equal((await f.owner.get(`/api/projects/${f.projectId}`)).status, 200);
		} finally {
			await ts.cleanup();
		}
	});
});

describe("command line", () => {
	const run = (args: string[], env: Record<string, string> = {}) =>
		spawnSync(process.execPath, [MAIN, ...args], { env: { ...process.env, ...env }, encoding: "utf8", timeout: 30_000 });

	it("prints the version and help", () => {
		const version = run(["--version"]);
		assert.equal(version.status, 0);
		assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+$/);
		const help = run(["--help"]);
		assert.equal(help.status, 0);
		assert.match(help.stdout, /restore <file>/);
		assert.match(help.stdout, /CT_PORT/);
	});

	it("rejects unknown arguments and bad configuration with a readable message", () => {
		const unknown = run(["--nope"]);
		assert.equal(unknown.status, 2);
		assert.match(unknown.stderr, /unknown argument/);
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-cli-"));
		try {
			const bad = run([], { CT_DATA_DIR: dir, CT_PORT: "not-a-number" });
			assert.equal(bad.status, 1);
			assert.match(bad.stderr, /configuration problem: CT_PORT/);
			const short = run([], { CT_DATA_DIR: dir, CT_JWT_SECRET: "short" });
			assert.equal(short.status, 1);
			assert.match(short.stderr, /too short/);
			assert.ok(!fs.existsSync(path.join(dir, "canvoyage.sqlite")), "nothing is created for an invalid configuration");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("restore refuses a missing file and a database that is in use, and works on a stopped server", async () => {
		const ts = await startTestServer();
		try {
			const dataDir = ts.srv.config.dataDir;
			const f = await makeProject(ts);
			const backup = await ts.srv.app.jobs.backupNow();
			assert.equal(run(["restore"], { CT_DATA_DIR: dataDir }).status, 1);
			const missing = run(["restore", path.join(dataDir, "nope.sqlite")], { CT_DATA_DIR: dataDir });
			assert.equal(missing.status, 1);
			assert.match(missing.stderr, /not found/);
			const busy = run(["restore", backup.path], { CT_DATA_DIR: dataDir });
			assert.equal(busy.status, 1);
			assert.match(busy.stderr, /restore failed: the server is running \(process \d+\): stop it before restoring/);
			await f.owner.del(`/api/projects/${f.projectId}`);
			await ts.stop();
			const done = run(["restore", backup.path], { CT_DATA_DIR: dataDir });
			assert.equal(done.status, 0, done.stderr);
			assert.match(done.stdout, /restored/);
			assert.match(done.stdout, /kept as/);
			await ts.restart();
			assert.equal((await f.owner.get(`/api/projects/${f.projectId}`)).status, 200);
		} finally {
			await ts.cleanup();
		}
	});
});
