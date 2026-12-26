// Starts real servers on random ports in temporary data directories.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { startServer, type RunningServer, type StartOptions } from "../../src/index.ts";
import { createLogger } from "../../src/log.ts";
import { Api, Session } from "./api.ts";
import { WsClient } from "./ws-client.ts";

export class ManualClock {
	t: number;
	constructor(start = Date.UTC(2026, 11, 22, 12, 0, 0)) {
		this.t = start;
	}
	now(): number {
		return this.t;
	}
	advance(ms: number): void {
		this.t += ms;
	}
}

export interface TestServer {
	srv: RunningServer;
	api: Api;
	dir: string;
	/** Every log line the server wrote (JSON strings). */
	logs: string[];
	/** Free-space probe the server uses; set `value` to simulate a nearly full disk. */
	disk: { value: number | null };
	options: StartOptions;
	login(name: string): Promise<Session>;
	/** Stop the server but keep the data directory. */
	stop(): Promise<void>;
	/** Stop and start again on the same data directory (a new random port). */
	restart(overrides?: StartOptions): Promise<void>;
	/** Stop and delete the data directory. */
	cleanup(): Promise<void>;
}

/** Tests share one client address, so the per-IP limits are lifted unless a test is about them. */
const FAST_TUNING = {
	shutdownGraceMs: 800,
	rateAuthPerMin: 1_000_000,
	rateAuthPollPerMin: 1_000_000,
	rateApiPerMin: 1_000_000,
	rateBlobPutPerMin: 1_000_000,
	rateWsConnectPerMin: 1_000_000,
};

export async function startTestServer(options: StartOptions = {}, existingDir?: string): Promise<TestServer> {
	const dir = existingDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "ct-test-"));
	const logs: string[] = [];
	const disk: { value: number | null } = { value: null };
	const merged: StartOptions = {
		port: 0,
		host: "127.0.0.1",
		dataDir: path.join(dir, "data"),
		devLogin: true,
		jobs: false,
		minFreeDiskBytes: 0,
		freeDisk: async () => disk.value ?? 50 * 1024 ** 3,
		log: createLogger({ level: "debug", sink: (line) => logs.push(line) }),
		...options,
		tuning: { ...FAST_TUNING, ...(options.tuning ?? {}) },
	};
	const ts: TestServer = {
		srv: await startServer(merged),
		api: undefined as unknown as Api,
		dir,
		logs,
		disk,
		options: merged,
		async login(name) {
			return Session.login(ts.api, name);
		},
		async stop() {
			await ts.srv.close();
		},
		async restart(overrides = {}) {
			const previousPort = ts.srv.port;
			await ts.srv.close();
			ts.options = { ...ts.options, ...overrides, tuning: { ...(ts.options.tuning ?? {}), ...(overrides.tuning ?? {}) } };
			try {
				// The same port keeps the sessions of the test (and any URL it remembers) valid.
				ts.srv = await startServer({ ...ts.options, port: previousPort });
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
				ts.srv = await startServer(ts.options);
			}
			ts.api.baseUrl = ts.srv.url;
		},
		async cleanup() {
			WsClient.terminateAll();
			await ts.srv.close().catch(() => undefined);
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
	ts.api = new Api(ts.srv.url);
	return ts;
}
