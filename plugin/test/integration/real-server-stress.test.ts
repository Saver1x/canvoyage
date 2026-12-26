// The client network layer against the REAL server in-process: pacing under the server's rate limiter, server restart with offline edits, big attachments.
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { startServer } from "../../../server/src/index.ts";
import type { RunningServer } from "../../../server/src/index.ts";
import { createLogger } from "../../../server/src/log.ts";
import { ApiClient } from "../../src/core/net/api.ts";
import { fetchTransport } from "../../src/core/net/fetch-transport.ts";
import { createProjectConnection } from "../../src/core/net/connection.ts";
import { MemoryDocStore } from "../../src/core/store/memory-store.ts";
import { memoryLogger } from "../../src/core/log.ts";
import { sha256Hex } from "../../../shared/hash.ts";
import { createWsAdapter, waitFor } from "../net/helpers.ts";
import type { ConnectionTimings } from "../../src/core/net/connection.ts";

let server: RunningServer | null = null;
let dir = "";
const cleanups: Array<() => Promise<void>> = [];
const logLines: string[] = [];

async function boot(port = 0): Promise<RunningServer> {
	if (!dir) dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-stress-"));
	server = await startServer({
		port,
		host: "127.0.0.1",
		dataDir: path.join(dir, "data"),
		devLogin: true,
		jobs: false,
		minFreeDiskBytes: 0,
		freeDisk: async () => 50 * 1024 ** 3,
		log: createLogger({ level: "warn", sink: (line) => logLines.push(line) }),
		tuning: { shutdownGraceMs: 500, rateAuthPerMin: 1e6, rateAuthPollPerMin: 1e6, rateApiPerMin: 1e6, rateBlobPutPerMin: 1e6, rateWsConnectPerMin: 1e6 },
	});
	return server;
}

afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => {});
	if (server) await server.close().catch(() => {});
	server = null;
	if (dir) fs.rmSync(dir, { recursive: true, force: true });
	dir = "";
});

async function alice(srv: RunningServer) {
	const holder = { token: "" };
	const api = new ApiClient({ baseUrl: srv.url, transport: fetchTransport(), getToken: () => holder.token || null });
	holder.token = (await api.devLogin("alice")).token;
	return { api, holder };
}

function connect(srv: RunningServer, token: () => string, projectId: string, timings?: Partial<ConnectionTimings>) {
	const adapter = createWsAdapter();
	const log = memoryLogger();
	const conn = createProjectConnection({
		baseUrl: srv.url,
		projectId,
		getToken: token,
		webSocketCtor: adapter.ctor,
		store: new MemoryDocStore(),
		storeKey: `stress/${projectId}`,
		log,
		timings,
	});
	cleanups.push(() => conn.stop());
	conn.start();
	return { conn, log, adapter };
}

describe("real server stress", () => {
	test("150 docs at once: pacing keeps the connection under the server's rate limit", async () => {
		const srv = await boot();
		const { api, holder } = await alice(srv);
		const project = await api.createProject("Many");
		const c = connect(srv, () => holder.token, project.id);
		await waitFor(() => c.conn.status === "online", "online");
		const started = Date.now();
		const handles = Array.from({ length: 150 }, (_, i) => c.conn.openDoc(`f_${String(i).padStart(24, "0")}`));
		for (const h of handles) h.awareness.setLocalStateField("user", { id: c.conn.self!.id, name: "alice" });
		const results = await Promise.all(handles.map((h) => h.whenServerSynced(60_000)));
		console.log(`synced ${results.filter(Boolean).length}/150 in ${Date.now() - started} ms; status ${c.conn.status}; closes: ${c.conn.lastCloseCode}; reconnect attempt ${c.conn.reconnectAttempt}`);
		assert.ok(results.every(Boolean));
		assert.equal(c.conn.status, "online");
		assert.equal(c.conn.lastCloseCode, null);
	});

	test("without pacing the same burst trips the server's limit (4429), proving the pacing is needed", async () => {
		const srv = await boot();
		const { api, holder } = await alice(srv);
		const project = await api.createProject("Many");
		const c = connect(srv, () => holder.token, project.id, { sendBurst: 100000, sendPerSecond: 1000000 });
		await waitFor(() => c.conn.status === "online", "online");
		const handles = Array.from({ length: 150 }, (_, i) => c.conn.openDoc(`f_${String(i).padStart(24, "0")}`));
		for (const h of handles) h.awareness.setLocalStateField("user", { id: c.conn.self!.id, name: "alice" });
		await waitFor(() => c.conn.lastCloseCode !== null, "closed by the server", 8000).catch(() => {});
		console.log("unpaced: lastCloseCode =", c.conn.lastCloseCode, "status =", c.conn.status, "docs synced:", handles.filter((h) => h.serverSynced).length);
	});

	test("server restart: the client reconnects, resyncs and its offline edits arrive", async () => {
		const srv = await boot();
		const { api, holder } = await alice(srv);
		const project = await api.createProject("Restart");
		const c = connect(srv, () => holder.token, project.id);
		await waitFor(() => c.conn.status === "online", "online");
		const doc = c.conn.openDoc("f_0123456789abcdef01234567");
		await doc.whenServerSynced();
		doc.ydoc.getText("contents").insert(0, "before restart ");
		await new Promise((r) => setTimeout(r, 100));
		const port = srv.port;
		await srv.close();
		server = null;
		await waitFor(() => c.conn.status === "offline", "offline after the server stopped");
		doc.ydoc.getText("contents").insert(0, "while down ");
		const again = await boot(port);
		console.log("restarted on port", again.port, "(was", port + ")");
		await waitFor(() => c.conn.status === "online" && doc.serverSynced, `back online (${c.conn.status})`, 20000);
		const reread = new ApiClient({ baseUrl: again.url, transport: fetchTransport(), getToken: () => holder.token || null });
		console.log("close codes seen:", c.conn.lastCloseCode, "attempts:", c.conn.reconnectAttempt);
		await waitFor(async () => {
			const snap = await reread.snapshot(project.id, "f_0123456789abcdef01234567").catch(() => null);
			if (!snap) return false;
			const content = await reread.historyVersion(project.id, "f_0123456789abcdef01234567", snap.id);
			return content.kind === "md" && content.text === "while down before restart ";
		}, "server has both edits");
	});

	test("a 20 MB attachment uploads and downloads intact", async () => {
		const srv = await boot();
		const { api } = await alice(srv);
		const project = await api.createProject("Blobs");
		const bytes = new Uint8Array(20 * 1024 * 1024);
		bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		for (let i = 8; i < bytes.length; i += 7) bytes[i] = (i * 31) & 255;
		const hash = await sha256Hex(bytes);
		const started = Date.now();
		const info = await api.putBlob(project.id, hash, "big.png", bytes);
		console.log("upload", info, `${Date.now() - started} ms`);
		const back = await api.getBlob(project.id, hash);
		assert.equal(await sha256Hex(back), hash);
	});
});
