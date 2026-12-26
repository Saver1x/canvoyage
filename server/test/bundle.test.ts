// Builds the production bundle into a temporary folder and runs that file as a separate process, the way it runs on the Raspberry Pi:
// no node_modules, only Node built-ins. Catches bundling mistakes (CommonJS interop, node:sqlite, a second copy of Yjs) that in-process tests cannot see.
import "../src/quiet.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import * as Y from "yjs";
import { newId } from "../../shared/protocol.ts";
import { SERVER_VERSION } from "../src/version.ts";
import { Api, Session } from "./helpers/api.ts";
import { pngBytes, putBlob, sha256 } from "./helpers/fixtures.ts";
import { eventually } from "./helpers/wait.ts";
import { WsClient } from "./helpers/ws-client.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BUILD_SCRIPT = path.join(ROOT, "scripts", "build-server.mjs");

interface Running {
	child: ChildProcess;
	port: number;
	url: string;
	wsUrl: string;
	stdout: () => string;
	stderr: () => string;
}

describe("production bundle", () => {
	let work = "";
	let bundle = "";
	let dataDir = "";
	const children: ChildProcess[] = [];

	const startBundle = async (env: Record<string, string> = {}): Promise<Running> => {
		const child = spawn(process.execPath, [bundle], {
			cwd: work,
			env: { ...process.env, CT_DATA_DIR: dataDir, CT_PORT: "0", CT_HOST: "127.0.0.1", CT_DEV_LOGIN: "1", CT_LOG_LEVEL: "info", ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		children.push(child);
		let out = "";
		let err = "";
		child.stdout!.on("data", (d: Buffer) => (out += d.toString()));
		child.stderr!.on("data", (d: Buffer) => (err += d.toString()));
		const line = await eventually(() => /"listen":"127\.0\.0\.1:(\d+)"/.exec(out) ?? (child.exitCode !== null ? null : undefined), 20_000, `the start message; output so far: ${out} ${err}`);
		assert.ok(line, `the bundle exited at start: ${out} ${err}`);
		const port = Number(line[1]);
		return { child, port, url: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/ws`, stdout: () => out, stderr: () => err };
	};

	const crash = async (running: Running): Promise<void> => {
		// SIGKILL is a hard kill on every platform: no shutdown code runs, like a power cut for the process.
		running.child.kill("SIGKILL");
		await eventually(() => running.child.exitCode !== null || running.child.signalCode !== null, 10_000, "the process to die");
	};

	before(() => {
		work = fs.mkdtempSync(path.join(os.tmpdir(), "ct-bundle-"));
		const outDir = path.join(work, "out");
		const built = spawnSync(process.execPath, [BUILD_SCRIPT, "--out", outDir], { encoding: "utf8", timeout: 120_000 });
		assert.equal(built.status, 0, `${built.stdout}\n${built.stderr}`);
		assert.match(built.stdout, /server built: .*canvoyage-server\.mjs \(\d+ KB/);
		bundle = path.join(outDir, "canvoyage-server.mjs");
		dataDir = path.join(work, "data");
	});

	after(async () => {
		for (const child of children) {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}
		await eventually(() => children.every((c) => c.exitCode !== null || c.signalCode !== null), 10_000, "children to exit").catch(() => undefined);
		fs.rmSync(work, { recursive: true, force: true });
	});

	it("produces the files a deployment needs and nothing that reaches outside Node", () => {
		const outDir = path.dirname(bundle);
		for (const name of ["canvoyage-server.mjs", "THIRD-PARTY-LICENSES.txt", "build-info.json"]) assert.ok(fs.existsSync(path.join(outDir, name)), name);
		if (fs.existsSync(path.join(ROOT, "scripts", "start-server.cmd"))) assert.ok(fs.existsSync(path.join(outDir, "start-server.cmd")), "the Windows launcher is copied next to the bundle");

		const text = fs.readFileSync(bundle, "utf8");
		const info = JSON.parse(fs.readFileSync(path.join(outDir, "build-info.json"), "utf8"));
		assert.equal(info.version, SERVER_VERSION);
		assert.equal(info.bytes, Buffer.byteLength(text));
		assert.match(info.sha256, /^[0-9a-f]{64}$/);
		assert.deepEqual(Object.keys(info.packages).sort(), ["diff-match-patch", "lib0", "ws", "y-protocols", "yjs"]);
		assert.match(fs.readFileSync(path.join(outDir, "THIRD-PARTY-LICENSES.txt"), "utf8"), /ws 8\.\d+\.\d+ \(MIT\)[\s\S]*yjs 13\.\d+\.\d+ \(MIT\)/);

		const imports = [...text.matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]);
		const requires = [...text.matchAll(/__require\("([^"]+)"\)/g)].map((m) => m[1]);
		assert.ok(imports.length > 10 && requires.length > 3, "the scan found the imports");
		for (const id of imports) assert.match(id, /^node:/, `import of ${id}`);
		for (const id of requires) assert.ok(!id.startsWith(".") && !id.startsWith("/"), `require of ${id}`);
		assert.ok(imports.includes("node:sqlite"));
		assert.equal(text.split("__ $YJS$ __").length - 1, 1, "Yjs is in the bundle exactly once");
		assert.ok(!text.includes(ROOT) && !text.includes(ROOT.replaceAll("\\", "/")), "no absolute path of the source folder");
		assert.ok(!/require\(["'](bufferutil|utf-8-validate)["']\)/.test(text), "no optional native add-ons");
		assert.ok(!/sk_live|BEGIN (RSA |EC )?PRIVATE KEY|ghp_[A-Za-z0-9]{20}/.test(text), "no credentials");
	});

	it("answers --version and --help and rejects unknown arguments without starting", () => {
		const version = spawnSync(process.execPath, [bundle, "--version"], { encoding: "utf8", cwd: work });
		assert.equal(version.status, 0);
		assert.equal(version.stdout.trim(), SERVER_VERSION);
		assert.equal(version.stderr, "", "no warnings from the runtime");
		const help = spawnSync(process.execPath, [bundle, "--help"], { encoding: "utf8", cwd: work });
		assert.equal(help.status, 0);
		assert.match(help.stdout, /CT_PORT/);
		const unknown = spawnSync(process.execPath, [bundle, "--nope"], { encoding: "utf8", cwd: work });
		assert.equal(unknown.status, 2);
		assert.ok(!fs.existsSync(dataDir), "nothing was created");
	});

	it("starts without node_modules, serves HTTP and WebSocket, stores data in SQLite and survives a hard kill", async () => {
		const first = await startBundle();
		const api = new Api(first.url);
		let token: string;
		let projectId: string;
		let noteId: string;
		let blobHash: string;
		try {
			const health = await api.get("/health");
			assert.equal(health.status, 200);
			assert.deepEqual(health.json, { ok: true, version: SERVER_VERSION });
			assert.equal((await api.get("/api/config")).json.devLogin, true);
			assert.match((await fetch(`${first.url}/admin`)).headers.get("content-security-policy") ?? "", /default-src 'none'/);

			const owner = await Session.login(api, "bundle-owner");
			const editor = await Session.login(api, "bundle-editor");
			token = owner.token;
			projectId = await owner.createProject("Bundle project");
			await owner.addMember(projectId, editor, "editor");

			// HTTP blobs: streaming upload, hash check, security headers on download.
			const png = pngBytes("bundle");
			blobHash = sha256(png);
			const put = await putBlob(owner, api, projectId, png);
			assert.equal(put.status, 201);
			const got = await owner.get(`/api/projects/${projectId}/blobs/${blobHash}`);
			assert.equal(got.status, 200);
			assert.deepEqual(Buffer.from(got.bytes), png);
			assert.equal(got.headers.get("x-content-type-options"), "nosniff");
			assert.equal(got.headers.get("content-security-policy"), "sandbox");
			assert.equal((await putBlob(owner, api, projectId, pngBytes("other"), "other.png", blobHash)).status, 400, "a body that does not match its hash is refused");
			assert.equal((await putBlob(owner, api, projectId, Buffer.concat([Buffer.from("MZ"), Buffer.alloc(64)]), "tool.png")).status, 415, "an executable renamed to .png is refused");

			// WebSocket: two people converge on a note created through the shared index.
			const a = await WsClient.open(first.wsUrl, owner.token, projectId);
			const b = await WsClient.open(first.wsUrl, editor.token, projectId);
			const indexA = await a.openDoc("index");
			const indexB = await b.openDoc("index");
			noteId = newId("f_");
			indexA.ydoc.transact(() => {
				const entry = new Y.Map<unknown>();
				entry.set("path", "notes/bundle.md");
				entry.set("kind", "md");
				entry.set("mtime", Date.now());
				entry.set("by", owner.user.id);
				indexA.ydoc.getMap<Y.Map<unknown>>("files").set(noteId, entry);
			});
			await eventually(() => indexB.ydoc.getMap("files").has(noteId), 5000, "the index entry on the second client");
			const noteA = await a.openDoc(noteId);
			const noteB = await b.openDoc(noteId);
			noteA.text.insert(0, "written through the bundle");
			await eventually(() => noteB.text.toString() === "written through the bundle", 5000, "the note text on the second client");
			noteB.setPresence({ user: { id: editor.user.id, name: "Editor", color: "#ff0000" }, cursor: null });
			await eventually(() => noteA.awarenessFrames.some((f) => f.some((e) => e.state?.user?.id === editor.user.id)), 5000, "awareness relayed");
			await eventually(() => {
				const row = new DatabaseSync(path.join(dataDir, "canvoyage.sqlite"), { readOnly: true });
				try {
					return (row.prepare("SELECT COUNT(*) AS n FROM doc_updates WHERE doc_id = ?").get(noteId) as { n: number }).n > 0;
				} finally {
					row.close();
				}
			}, 5000, "the update in the database file");
			a.terminate();
			b.terminate();
		} catch (err) {
			await crash(first);
			throw new Error(`${err instanceof Error ? err.message : err}\nstdout: ${first.stdout()}\nstderr: ${first.stderr()}`);
		}
		const stdout = first.stdout();
		const stderr = first.stderr();
		await crash(first);
		assert.equal(stderr, "", "no warnings or errors on stderr");
		for (const line of stdout.split("\n").filter((l) => l.trim() !== "")) JSON.parse(line);
		for (const secretFile of ["jwt-secret", "admin-token.txt"]) {
			assert.ok(!stdout.includes(fs.readFileSync(path.join(dataDir, secretFile), "utf8").trim()), `${secretFile} is never printed`);
		}

		// A second start on the same folder takes over from the dead process: the old session, text and attachment are all still there.
		const second = await startBundle();
		try {
			const api2 = new Api(second.url);
			const me = await api2.get("/api/me", token);
			assert.equal(me.status, 200, "the signing secret survived the crash");
			assert.equal(me.json.user.login, "bundle-owner");
			const again = await WsClient.open(second.wsUrl, token, projectId);
			const note = await again.openDoc(noteId);
			assert.equal(note.text.toString(), "written through the bundle");
			again.terminate();
			const blob = await api2.get(`/api/projects/${projectId}/blobs/${blobHash}`, token);
			assert.equal(blob.status, 200);
			const stats = await api2.get("/api/admin/stats", fs.readFileSync(path.join(dataDir, "admin-token.txt"), "utf8").trim());
			assert.equal(stats.status, 200);
			assert.equal(stats.json.users, 2);
			assert.equal(second.stderr(), "");
		} finally {
			await crash(second);
		}
		const db = new DatabaseSync(path.join(dataDir, "canvoyage.sqlite"), { readOnly: true });
		try {
			assert.equal((db.prepare("PRAGMA integrity_check").get() as Record<string, unknown>).integrity_check, "ok");
		} finally {
			db.close();
		}
	});

	it("the Windows launcher finds the bundle next to itself and passes arguments to it", { skip: process.platform !== "win32" }, () => {
		const launcher = path.join(path.dirname(bundle), "start-server.cmd");
		const run = (file: string, args: string, env: Record<string, string> = {}) =>
			spawnSync("cmd.exe", ["/d", "/s", "/c", `""${file}" ${args}"`], { encoding: "utf8", windowsVerbatimArguments: true, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, cwd: work, env: { ...process.env, CANVOYAGE_NODE: process.execPath, ...env } });
		const version = run(launcher, "--version", { CT_DATA_DIR: path.join(work, "launcher-data") });
		assert.equal(version.status, 0, `${version.stdout}\n${version.stderr}`);
		assert.ok(version.stdout.includes(`bundle: ${bundle}`), version.stdout);
		assert.ok(version.stdout.includes(`data:   ${path.join(work, "launcher-data")}`), "an explicit CT_DATA_DIR wins");
		assert.ok(version.stdout.split(/\r?\n/).includes(SERVER_VERSION), "the server answered --version");
		assert.ok(!fs.existsSync(path.join(path.dirname(bundle), "data")) && !fs.existsSync(path.join(work, "launcher-data")), "--version creates nothing");

		const defaults = run(launcher, "--version", { CT_DATA_DIR: "" });
		assert.ok(defaults.stdout.includes(`data:   ${path.join(path.dirname(bundle), "data")}`), "the data folder defaults to the one next to the bundle");

		const empty = fs.mkdtempSync(path.join(os.tmpdir(), "ct-launcher-"));
		try {
			fs.copyFileSync(launcher, path.join(empty, "start-server.cmd"));
			const missing = run(path.join(empty, "start-server.cmd"), "--version");
			assert.equal(missing.status, 1);
			assert.match(missing.stdout, /server bundle was not found/);
		} finally {
			fs.rmSync(empty, { recursive: true, force: true });
		}
	});

	it("refuses to start with a clear message when the port is taken or the configuration is wrong", async () => {
		const blocker = await startBundle();
		try {
			const other = path.join(work, "data-two");
			const busy = spawnSync(process.execPath, [bundle], { encoding: "utf8", cwd: work, timeout: 20_000, env: { ...process.env, CT_DATA_DIR: other, CT_PORT: String(blocker.port), CT_HOST: "127.0.0.1" } });
			assert.equal(busy.status, 1);
			assert.match(busy.stderr, /port is already in use/);
			const sameData = spawnSync(process.execPath, [bundle], { encoding: "utf8", cwd: work, timeout: 20_000, env: { ...process.env, CT_DATA_DIR: dataDir, CT_PORT: "0", CT_HOST: "127.0.0.1" } });
			assert.equal(sameData.status, 1);
			assert.match(sameData.stderr, /already using this data directory/);
			const bad = spawnSync(process.execPath, [bundle], { encoding: "utf8", cwd: work, timeout: 20_000, env: { ...process.env, CT_DATA_DIR: other, CT_PORT: "99999" } });
			assert.equal(bad.status, 1);
			assert.match(bad.stderr, /configuration problem/);
			assert.doesNotMatch(bad.stderr, /\n\s+at /, "no stack trace for a configuration mistake");
		} finally {
			await crash(blocker);
		}
	});
});
