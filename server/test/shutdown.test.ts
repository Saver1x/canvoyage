import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { startServer } from "../src/index.ts";
import { DataDirInUseError, acquireDataLock } from "../src/util/lock.ts";
import { addIndexEntry, makeProject, pngBytes, sha256 } from "./helpers/fixtures.ts";
import { startTestServer } from "./helpers/server.ts";
import { eventually, sleep } from "./helpers/wait.ts";
import { WsClient } from "./helpers/ws-client.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const INDEX_URL = new URL("../src/index.ts", import.meta.url).href;

describe("graceful shutdown", () => {
	it("closes sockets with 1001, flushes documents and history, and leaves a clean database", async () => {
		const ts = await startTestServer();
		try {
			const f = await makeProject(ts);
			const noteId = addIndexEntry(ts, f.projectId, { path: "n/shutdown.md", kind: "md" });
			const [a, b] = [await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId), await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId)];
			const doc = await a.openDoc(noteId);
			await b.openDoc(noteId);
			for (let i = 0; i < 25; i++) doc.text.insert(doc.text.length, `line ${i}\n`);
			await eventually(() => ts.srv.app.db.value<number>("SELECT COUNT(*) FROM doc_updates WHERE doc_id = ?", noteId) === 25, 3000, "25 stored updates");

			const dataDir = ts.srv.config.dataDir;
			await ts.stop();
			assert.equal((await a.waitForClose()).code, 1001);
			assert.equal((await b.waitForClose()).code, 1001);

			const db = new DatabaseSync(path.join(dataDir, "canvoyage.sqlite"), { readOnly: true });
			try {
				assert.equal((db.prepare("PRAGMA integrity_check").get() as Record<string, unknown>).integrity_check, "ok");
				assert.equal((db.prepare("SELECT COUNT(*) AS n FROM doc_updates WHERE doc_id = ?").get(noteId) as { n: number }).n, 1, "compacted into one row");
				const versions = db.prepare("SELECT COUNT(*) AS n FROM history_versions WHERE doc_id = ?").get(noteId) as { n: number };
				assert.equal(versions.n, 1, "the edited document got a snapshot when the server stopped");
			} finally {
				db.close();
			}
			assert.ok(!fs.existsSync(path.join(dataDir, "canvoyage.sqlite-wal")) || fs.statSync(path.join(dataDir, "canvoyage.sqlite-wal")).size === 0, "the write-ahead log is folded back");
			assert.ok(!fs.existsSync(path.join(dataDir, "server.lock")), "the lock is released");
		} finally {
			await ts.cleanup();
		}
	});

	it("can be called twice or concurrently, and then the port is free again", async () => {
		const ts = await startTestServer();
		try {
			const port = ts.srv.port;
			await Promise.all([ts.srv.close(), ts.srv.close()]);
			await ts.srv.close();
			await assert.rejects(
				() => new Promise<void>((resolve, reject) => net.connect(port, "127.0.0.1", () => resolve()).on("error", reject)),
				(err: NodeJS.ErrnoException) => err.code === "ECONNREFUSED",
			);
			ts.srv = await startServer({ ...ts.options, port });
			assert.equal(ts.srv.port, port, "the same port can be used again at once");
			assert.equal((await fetch(`${ts.srv.url}/health`)).status, 200);
		} finally {
			await ts.cleanup();
		}
	});

	it("does not wait forever for requests that never finish", async () => {
		const ts = await startTestServer();
		try {
			const f = await makeProject(ts);
			const bytes = pngBytes("never-finishes", 1000);
			const socket = net.connect(ts.srv.port, "127.0.0.1");
			socket.on("error", () => undefined);
			socket.write(`PUT /api/projects/${f.projectId}/blobs/${sha256(bytes)} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${f.owner.token}\r\nX-CT-Name: n.png\r\nContent-Length: ${bytes.length}\r\n\r\n`);
			socket.write(bytes.subarray(0, 100));
			await sleep(200);
			const started = Date.now();
			await ts.stop();
			assert.ok(Date.now() - started < 4000, `stopped in ${Date.now() - started} ms`);
			socket.destroy();
			const tmp = path.join(ts.srv.config.dataDir, "blobs", "tmp");
			assert.deepEqual(fs.readdirSync(tmp), [], "the partial upload was cleaned up");
		} finally {
			await ts.cleanup();
		}
	});

	it("a busy port fails cleanly and leaves the data directory usable", async () => {
		const blocker = net.createServer();
		await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
		const port = (blocker.address() as net.AddressInfo).port;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-busy-"));
		try {
			await assert.rejects(
				() => startServer({ port, host: "127.0.0.1", dataDir: dir, jobs: false, log: { debug() {}, info() {}, warn() {}, error() {} } }),
				(err: NodeJS.ErrnoException) => err.code === "EADDRINUSE",
			);
			assert.ok(!fs.existsSync(path.join(dir, "server.lock")), "the failed start released the lock");
			const ok = await startServer({ port: 0, host: "127.0.0.1", dataDir: dir, jobs: false, log: { debug() {}, info() {}, warn() {}, error() {} } });
			await ok.close();
		} finally {
			await new Promise<void>((resolve) => blocker.close(() => resolve()));
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("one server per data directory", () => {
	const quiet = { debug() {}, info() {}, warn() {}, error() {} };

	it("refuses to start a second server on a directory that is in use", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-lock-"));
		const first = await startServer({ port: 0, host: "127.0.0.1", dataDir: dir, jobs: false, log: quiet });
		try {
			await assert.rejects(
				() => startServer({ port: 0, host: "127.0.0.1", dataDir: dir, jobs: false, log: quiet }),
				(err: unknown) => err instanceof DataDirInUseError && /already using this data directory/.test(err.message),
			);
			assert.equal((await fetch(`${first.url}/health`)).status, 200, "the first one is not disturbed");
		} finally {
			await first.close();
		}
		const again = await startServer({ port: 0, host: "127.0.0.1", dataDir: dir, jobs: false, log: quiet });
		await again.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("takes over the lock of a process that no longer exists, and of a damaged lock file", async () => {
		for (const content of [JSON.stringify({ pid: 2_000_000_000, startedAt: "2020-01-01T00:00:00Z" }), "not json at all", "", JSON.stringify({ pid: "abc" })]) {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-stale-"));
			try {
				fs.writeFileSync(path.join(dir, "server.lock"), content);
				const srv = await startServer({ port: 0, host: "127.0.0.1", dataDir: dir, jobs: false, log: quiet });
				const holder = JSON.parse(fs.readFileSync(path.join(dir, "server.lock"), "utf8"));
				assert.equal(holder.pid, process.pid);
				await srv.close();
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		}
	});

	it("refuses when a live process holds the lock", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-live-"));
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
		try {
			await sleep(200);
			fs.writeFileSync(path.join(dir, "server.lock"), JSON.stringify({ pid: sleeper.pid }));
			await assert.rejects(() => startServer({ port: 0, host: "127.0.0.1", dataDir: dir, jobs: false, log: quiet }), (err: unknown) => err instanceof DataDirInUseError && err.pid === sleeper.pid);
		} finally {
			sleeper.kill();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("a leftover lock after a reboot", () => {
	it("is stale when it was written in an earlier boot, even if its process id now belongs to a live, unrelated process", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-boot-"));
		const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
		try {
			await sleep(200);
			const lockFile = path.join(dir, "server.lock");
			fs.writeFileSync(lockFile, JSON.stringify({ pid: unrelated.pid, startedAt: "2026-01-01T00:00:00Z", boot: "boot-before-the-power-cut" }));

			// Same boot: the owner may well be alive, the lock is respected.
			await assert.rejects(() => acquireDataLock(dir, { bootId: "boot-before-the-power-cut" }), (err: unknown) => err instanceof DataDirInUseError && err.pid === unrelated.pid);
			// Another boot: whoever held it is gone, whatever the pid says now.
			const lock = await acquireDataLock(dir, { bootId: "boot-after" });
			const holder = JSON.parse(fs.readFileSync(lockFile, "utf8"));
			assert.equal(holder.pid, process.pid);
			assert.equal(holder.boot, "boot-after");
			await lock.release();

			// Where the machine has no boot id (Windows, macOS) only the process check applies.
			fs.writeFileSync(lockFile, JSON.stringify({ pid: unrelated.pid, boot: "whatever" }));
			await assert.rejects(() => acquireDataLock(dir, { bootId: null }), DataDirInUseError);
		} finally {
			unrelated.kill();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("processes", () => {
	it("a server with timers and sockets exits on its own once it is closed (no leaked handles)", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-exit-"));
		const script = path.join(dir, "run.mjs");
		fs.writeFileSync(
			script,
			`const { startServer } = await import(${JSON.stringify(INDEX_URL)});
const srv = await startServer({ port: 0, host: "127.0.0.1", dataDir: ${JSON.stringify(path.join(dir, "data"))}, devLogin: true, jobs: true, logLevel: "silent" });
const login = await (await fetch(srv.url + "/api/auth/dev", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ login: "exit-test" }) })).json();
const project = await (await fetch(srv.url + "/api/projects", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + login.token }, body: JSON.stringify({ name: "x" }) })).json();
const ws = new WebSocket(srv.wsUrl);
await new Promise((resolve) => ws.addEventListener("open", resolve));
await srv.close();
console.log("closed " + project.project.id.length);
`,
		);
		try {
			const started = Date.now();
			const run = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 30_000 });
			assert.equal(run.status, 0, run.stderr);
			assert.match(run.stdout, /closed 26/);
			assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("the entry point starts from environment variables, serves, and stops when killed", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-main-"));
		const probe = net.createServer();
		await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
		const port = (probe.address() as net.AddressInfo).port;
		await new Promise<void>((resolve) => probe.close(() => resolve()));
		const child = spawn(process.execPath, [MAIN], { env: { ...process.env, CT_DATA_DIR: path.join(dir, "data"), CT_PORT: String(port), CT_DEV_LOGIN: "1", CT_LOG_LEVEL: "info" }, stdio: ["ignore", "pipe", "pipe"] });
		let output = "";
		child.stdout.on("data", (d) => (output += d.toString()));
		child.stderr.on("data", (d) => (output += d.toString()));
		try {
			await eventually(() => output.includes("server started"), 15_000, "the start message");
			const health = await fetch(`http://127.0.0.1:${port}/health`);
			assert.equal(health.status, 200);
			assert.ok(output.includes("admin-token.txt"), "the path of the admin token file is announced");
			const adminToken = fs.readFileSync(path.join(dir, "data", "admin-token.txt"), "utf8").trim();
			const jwtSecret = fs.readFileSync(path.join(dir, "data", "jwt-secret"), "utf8").trim();
			assert.ok(!output.includes(adminToken) && !output.includes(jwtSecret), "secrets never reach the console");
			const lines = output.split("\n").filter((l) => l.trim().startsWith("{"));
			for (const line of lines) JSON.parse(line);
			assert.ok(lines.length >= 2, "structured log lines");
			if (process.platform !== "win32") {
				child.kill("SIGTERM");
				await eventually(() => child.exitCode !== null, 10_000, "exit after SIGTERM");
				assert.equal(child.exitCode, 0);
				assert.ok(output.includes("server stopped"), "stopped gracefully");
				assert.ok(!fs.existsSync(path.join(dir, "data", "server.lock")));
			}
		} finally {
			if (child.exitCode === null) child.kill();
			await eventually(() => child.exitCode !== null || child.signalCode !== null, 10_000, "child exit");
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
