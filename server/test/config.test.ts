import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { ConfigError, DEFAULT_CONFIG, configFromEnv, isLoginAllowed, resolveConfig } from "../src/config.ts";
import { startTestServer, type TestServer } from "./helpers/server.ts";

describe("configuration", () => {
	it("defaults are the values of docs/PROTOCOL.md §6", () => {
		const cfg = resolveConfig({});
		assert.equal(cfg.port, 8787);
		assert.equal(cfg.host, "127.0.0.1");
		assert.equal(cfg.dataDir, path.resolve("./data"));
		assert.equal(cfg.devLogin, false);
		assert.equal(cfg.maxBlobBytes, 52428800);
		assert.equal(cfg.maxProjectBytes, 1073741824);
		assert.equal(cfg.minFreeDiskBytes, 314572800);
		assert.equal(cfg.maxMembers, 100);
		assert.equal(cfg.maxMessageBytes, 8388608);
		assert.equal(cfg.maxDocBytes, 33554432);
		assert.equal(cfg.snapshotIntervalMin, 10);
		assert.equal(cfg.trashDays, 30);
		assert.equal(cfg.backupKeep, 7);
		assert.equal(cfg.trustProxy, false);
		assert.equal(cfg.githubApiBase, "https://api.github.com");
		assert.equal(cfg.githubOauthBase, "https://github.com");
		assert.equal(cfg.githubClientId, "");
		assert.equal(cfg.jwtSecret, "");
		assert.equal(cfg.adminToken, "");
		assert.equal(DEFAULT_CONFIG.port, 8787);
	});

	it("reads CT_* environment variables", () => {
		const partial = configFromEnv({
			CT_PORT: "9000",
			CT_HOST: "0.0.0.0",
			CT_DATA_DIR: "/srv/ct",
			CT_PUBLIC_URL: "https://ct.example.org/",
			CT_GITHUB_CLIENT_ID: "Iv1.abc123",
			CT_DEV_LOGIN: "1",
			CT_MAX_BLOB_BYTES: "1000",
			CT_MAX_PROJECT_BYTES: "2000",
			CT_MIN_FREE_DISK_BYTES: "3000",
			CT_MAX_MEMBERS: "7",
			CT_MAX_MESSAGE_BYTES: "4096",
			CT_MAX_DOC_BYTES: "5000",
			CT_SNAPSHOT_INTERVAL_MIN: "3",
			CT_TRASH_DAYS: "2",
			CT_BACKUP_KEEP: "4",
			CT_TRUST_PROXY: "true",
			CT_GITHUB_API_BASE: "http://localhost:1/api",
			CT_GITHUB_OAUTH_BASE: "http://localhost:1/oauth",
			CT_LOG_LEVEL: "warn",
		});
		const cfg = resolveConfig(partial);
		assert.equal(cfg.port, 9000);
		assert.equal(cfg.host, "0.0.0.0");
		assert.equal(cfg.publicUrl, "https://ct.example.org");
		assert.equal(cfg.githubClientId, "Iv1.abc123");
		assert.equal(cfg.devLogin, true);
		assert.equal(cfg.maxBlobBytes, 1000);
		assert.equal(cfg.maxProjectBytes, 2000);
		assert.equal(cfg.minFreeDiskBytes, 3000);
		assert.equal(cfg.maxMembers, 7);
		assert.equal(cfg.maxMessageBytes, 4096);
		assert.equal(cfg.maxDocBytes, 5000);
		assert.equal(cfg.snapshotIntervalMin, 3);
		assert.equal(cfg.trashDays, 2);
		assert.equal(cfg.backupKeep, 4);
		assert.equal(cfg.trustProxy, true);
		assert.equal(cfg.githubApiBase, "http://localhost:1/api");
		assert.equal(cfg.githubOauthBase, "http://localhost:1/oauth");
		assert.equal(cfg.logLevel, "warn");
	});

	it("ignores unset and empty variables", () => {
		assert.deepEqual(configFromEnv({}), {});
		assert.deepEqual(configFromEnv({ CT_PORT: "", CT_DEV_LOGIN: "  " }), {});
	});

	it("rejects invalid values with a clear error", () => {
		assert.throws(() => configFromEnv({ CT_PORT: "abc" }), ConfigError);
		assert.throws(() => configFromEnv({ CT_PORT: "-1" }), ConfigError);
		assert.throws(() => configFromEnv({ CT_PORT: "1.5" }), ConfigError);
		assert.throws(() => resolveConfig(configFromEnv({ CT_PORT: "70000" })), ConfigError);
		assert.throws(() => configFromEnv({ CT_DEV_LOGIN: "maybe" }), ConfigError);
		assert.throws(() => resolveConfig({ maxMembers: 0 }), ConfigError);
		assert.throws(() => resolveConfig({ backupKeep: 0 }), ConfigError);
		assert.throws(() => resolveConfig({ publicUrl: "ftp://x" }), ConfigError);
		assert.throws(() => resolveConfig({ publicUrl: "https://x/?a=1" }), ConfigError);
		assert.throws(() => resolveConfig({ publicUrl: "https://user:pw@x" }), ConfigError);
		assert.throws(() => resolveConfig({ publicUrl: "not a url" }), ConfigError);
		assert.throws(() => resolveConfig({ githubApiBase: "" }), ConfigError);
		assert.throws(() => resolveConfig({ githubClientId: "bad id!" }), ConfigError);
		assert.throws(() => resolveConfig({ jwtSecret: "short" }), ConfigError);
		assert.throws(() => resolveConfig({ adminToken: "short" }), ConfigError);
		assert.throws(() => resolveConfig({ host: "  " }), ConfigError);
	});

	it("CT_ALLOWED_LOGINS: a list of GitHub logins, any separator, case and @ ignored, empty means everybody", () => {
		assert.deepEqual(resolveConfig({}).allowedLogins, []);
		const cfg = resolveConfig(configFromEnv({ CT_ALLOWED_LOGINS: " Alice-Dev, @bob;carol  dave\n@Alice-Dev " }));
		assert.deepEqual(cfg.allowedLogins, ["alice-dev", "bob", "carol", "dave"]);
		assert.deepEqual(configFromEnv({ CT_ALLOWED_LOGINS: "   " }), {}, "blank = not set");
		for (const bad of ["not a login!", "-leading", "has.dot", "x".repeat(40), "ok,bad/slash"]) {
			assert.throws(() => resolveConfig(configFromEnv({ CT_ALLOWED_LOGINS: bad })), ConfigError, bad);
		}
		assert.throws(() => resolveConfig({ allowedLogins: "alice" as unknown as string[] }), ConfigError);
		assert.throws(() => resolveConfig({ allowedLogins: Array.from({ length: 1001 }, (_, i) => `user${i}`) }), ConfigError);
		assert.equal(isLoginAllowed(cfg, "ALICE-dev"), true);
		assert.equal(isLoginAllowed(cfg, "mallory"), false);
		assert.equal(isLoginAllowed(resolveConfig({}), "anybody"), true);
	});

	it("strips trailing slashes and normalises the data directory", () => {
		const cfg = resolveConfig({ publicUrl: "https://a.example///", dataDir: "relative/dir" });
		assert.equal(cfg.publicUrl, "https://a.example");
		assert.ok(path.isAbsolute(cfg.dataDir));
	});
});

describe("secrets", () => {
	let ts: TestServer;
	after(async () => ts?.cleanup());

	it("generates the JWT secret and admin token on first start, reuses them later and never logs them", async () => {
		ts = await startTestServer();
		const dataDir = ts.srv.config.dataDir;
		const jwtFile = path.join(dataDir, "jwt-secret");
		const adminFile = path.join(dataDir, "admin-token.txt");
		const jwt = fs.readFileSync(jwtFile, "utf8").trim();
		const admin = fs.readFileSync(adminFile, "utf8").trim();
		assert.match(jwt, /^[0-9a-f]{64}$/);
		assert.match(admin, /^[0-9a-f]{64}$/);
		assert.notEqual(jwt, admin);
		assert.equal(ts.srv.adminToken, admin);
		if (process.platform !== "win32") {
			assert.equal(fs.statSync(jwtFile).mode & 0o777, 0o600);
			assert.equal(fs.statSync(adminFile).mode & 0o777, 0o600);
		}
		// Use the server a bit so there is something to log, then look for the secrets in every log line.
		const alice = await ts.login("alice");
		await alice.createProject("Secrets");
		await ts.api.get("/api/projects", "garbage-token");
		const logs = ts.logs.join("\n");
		assert.ok(!logs.includes(jwt), "the JWT secret must never be logged");
		assert.ok(!logs.includes(admin), "the admin token must never be logged");
		assert.ok(!logs.includes(alice.token), "session tokens must never be logged");
		assert.ok(logs.includes("admin-token.txt"), "the path of the admin token file is logged");

		const tokenBefore = alice.token;
		await ts.restart();
		const again = await ts.api.get("/api/me", tokenBefore);
		assert.equal(again.status, 200, "a token issued before the restart still works (same secret)");
		assert.equal(fs.readFileSync(jwtFile, "utf8").trim(), jwt);
		assert.equal(fs.readFileSync(adminFile, "utf8").trim(), admin);
	});

	it("uses secrets from the environment without creating files", async () => {
		const own = await startTestServer({ jwtSecret: "j".repeat(40), adminToken: "a".repeat(40) });
		try {
			const dataDir = own.srv.config.dataDir;
			assert.ok(!fs.existsSync(path.join(dataDir, "jwt-secret")));
			assert.ok(!fs.existsSync(path.join(dataDir, "admin-token.txt")));
			assert.equal(own.srv.adminToken, "a".repeat(40));
			const stats = await own.api.get("/api/admin/stats", "a".repeat(40));
			assert.equal(stats.status, 200);
		} finally {
			await own.cleanup();
		}
	});

	it("refuses to start with a damaged secret file instead of silently replacing it", async () => {
		const broken = await startTestServer();
		const dir = broken.dir;
		await broken.stop();
		fs.writeFileSync(path.join(dir, "data", "jwt-secret"), "tiny\n");
		await assert.rejects(() => startTestServer({}, dir), /too short|empty/);
		fs.rmSync(dir, { recursive: true, force: true });
	});
});
