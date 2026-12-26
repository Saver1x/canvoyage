// startServer: builds everything, listens, and returns a handle. Used by main.ts and, in-process, by the tests.
import "./quiet.ts";
import type * as http from "node:http";
import * as path from "node:path";
import { buildRouter } from "./api/routes.ts";
import type { App, AppPaths, BackgroundTasks, Clock } from "./app.ts";
import { DeviceRegistry } from "./auth/devices.ts";
import { GithubClient } from "./auth/github.ts";
import { loadSecrets, type Secrets } from "./auth/secrets.ts";
import { DEFAULT_TUNING, resolveConfig, type ServerConfig, type Tuning } from "./config.ts";
import { Db } from "./db/db.ts";
import { migrate } from "./db/migrations.ts";
import { createHttpServer } from "./http/server.ts";
import { RateLimiter } from "./http/ratelimit.ts";
import { createJobs } from "./jobs/jobs.ts";
import { createLogger, type Logger } from "./log.ts";
import { ensureDir, freeDiskBytes, removeOldFiles } from "./util/fsutil.ts";
import { acquireDataLock, type DataLock } from "./util/lock.ts";
import { SERVER_VERSION } from "./version.ts";
import { DocManager } from "./ws/docs.ts";
import { Hub } from "./ws/hub.ts";

export interface StartOptions extends Partial<ServerConfig> {
	/** Operational limits that are not part of the public contract (tests shrink the timers). */
	tuning?: Partial<Tuning>;
	/** Time source (tests drive it by hand). */
	clock?: Clock;
	/** Free-space probe for the data volume (tests inject low-disk situations). */
	freeDisk?: () => Promise<number>;
	/** Where log lines go; defaults to stdout at the configured level. */
	log?: Logger;
	/** Start the background timers (snapshots, garbage collection, backups). Default true. */
	jobs?: boolean;
	/** fetch implementation for GitHub calls. */
	fetch?: typeof fetch;
}

export interface RunningServer {
	/** The local base URL to connect to, e.g. `http://127.0.0.1:41234` (port 0 resolves to the real port). */
	url: string;
	/** WebSocket URL, e.g. `ws://127.0.0.1:41234/ws`. */
	wsUrl: string;
	/** The externally visible base URL used in invitation links (`CT_PUBLIC_URL`, else the same as `url`). */
	publicUrl: string;
	port: number;
	host: string;
	config: ServerConfig;
	/** The admin API token (in-process use; the process never prints it). */
	adminToken: string;
	/** Internals, for tests and tools. */
	app: App;
	http: http.Server;
	close(): Promise<void>;
}

function createBackground(log: Logger): BackgroundTasks {
	const pending = new Set<Promise<void>>();
	return {
		run(label, task) {
			const promise: Promise<void> = task()
				.catch((err: unknown) => log.warn(`background task ${label} failed`, { err }))
				.finally(() => {
					pending.delete(promise);
				});
			pending.add(promise);
		},
		async idle() {
			while (pending.size > 0) await Promise.allSettled([...pending]);
		},
	};
}

function displayHost(host: string): string {
	if (host === "0.0.0.0" || host === "::" || host === "") return "localhost";
	return host.includes(":") ? `[${host}]` : host;
}

export async function startServer(options: StartOptions = {}): Promise<RunningServer> {
	const { tuning: tuningOverrides, clock: clockOption, freeDisk: freeDiskOption, log: logOption, jobs: jobsOption, fetch: fetchOption, ...configPartial } = options;
	const cfg = resolveConfig(configPartial);
	const log = logOption ?? createLogger({ level: cfg.logLevel });
	const tuning: Tuning = { ...DEFAULT_TUNING, ...tuningOverrides };
	const clock: Clock = clockOption ?? { now: () => Date.now() };

	const paths: AppPaths = {
		dataDir: cfg.dataDir,
		blobsDir: path.join(cfg.dataDir, "blobs"),
		blobTmpDir: path.join(cfg.dataDir, "blobs", "tmp"),
		backupsDir: path.join(cfg.dataDir, "backups"),
		dbFile: path.join(cfg.dataDir, "canvoyage.sqlite"),
	};
	await ensureDir(paths.dataDir);
	const lock = await acquireDataLock(paths.dataDir);
	let db: Db | null = null;
	try {
		await ensureDir(paths.blobsDir);
		await ensureDir(paths.blobTmpDir);
		await ensureDir(paths.backupsDir);
		// Nothing can be uploading yet, so every leftover partial upload is garbage.
		await removeOldFiles(paths.blobTmpDir, (name) => name.endsWith(".part"), 0, Number.MAX_SAFE_INTEGER);
		const secrets = await loadSecrets({ dataDir: cfg.dataDir, jwtSecret: cfg.jwtSecret, adminToken: cfg.adminToken }, log);
		db = new Db(paths.dbFile);
		migrate(db, clock.now());
		return await build({ cfg, tuning, clock, log, paths, db, secrets, lock, freeDiskOption, fetchOption, jobsOption });
	} catch (err) {
		db?.close();
		await lock.release();
		throw err;
	}
}

interface BuildInput {
	cfg: ServerConfig;
	tuning: Tuning;
	clock: Clock;
	log: Logger;
	paths: AppPaths;
	db: Db;
	secrets: Secrets;
	lock: DataLock;
	freeDiskOption: StartOptions["freeDisk"];
	fetchOption: StartOptions["fetch"];
	jobsOption: boolean | undefined;
}

async function build(input: BuildInput): Promise<RunningServer> {
	const { cfg, tuning, clock, log, paths, db, secrets, lock, freeDiskOption, fetchOption, jobsOption } = input;
	let derivedUrl = "";
	const app = {
		cfg,
		tuning,
		db,
		log,
		clock,
		secrets,
		paths,
		limiter: new RateLimiter(() => clock.now()),
		github: new GithubClient({ clientId: cfg.githubClientId, apiBase: cfg.githubApiBase, oauthBase: cfg.githubOauthBase, fetchImpl: fetchOption }),
		devices: new DeviceRegistry(clock),
		background: createBackground(log),
		freeDisk: freeDiskOption ?? (() => freeDiskBytes(paths.dataDir)),
		diskLow: false,
		publicUrl: () => cfg.publicUrl || derivedUrl,
		startedAt: clock.now(),
		closing: false,
		activeExports: 0,
		inflight: new Set<Promise<void>>(),
	} as unknown as App;
	app.docs = new DocManager(app);
	app.hub = new Hub(app);
	app.jobs = createJobs(app);

	const server = createHttpServer(app, buildRouter(app));
	// On failure (the port is taken, ...) startServer closes the database and releases the lock.
	await new Promise<void>((resolve, reject) => {
		const onError = (err: Error): void => reject(err);
		server.once("error", onError);
		server.listen(cfg.port, cfg.host, () => {
			server.off("error", onError);
			resolve();
		});
	});
	server.on("error", (err) => log.error("http server error", { err }));
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : cfg.port;
	derivedUrl = `http://${displayHost(cfg.host)}:${port}`;
	app.hub.start();
	if (jobsOption !== false) app.jobs.start();

	log.info("server started", {
		version: SERVER_VERSION,
		url: app.publicUrl(),
		listen: `${cfg.host}:${port}`,
		data: cfg.dataDir,
		github: app.github.enabled,
		devLogin: cfg.devLogin,
		adminFile: secrets.adminTokenPath ?? "(set by environment)",
	});
	if (cfg.devLogin) log.warn("dev login is enabled: anyone who can reach this server can sign in as any user name");
	if (!cfg.publicUrl) log.warn("CT_PUBLIC_URL is not set: invitation links will point to the local address");
	if (!app.github.enabled && !cfg.devLogin) log.warn("CT_GITHUB_CLIENT_ID is not set: nobody can sign in except by guest invitation links");

	let closing: Promise<void> | null = null;
	const close = (): Promise<void> => {
		closing ??= (async () => {
			app.closing = true;
			log.info("server stopping");
			await app.jobs.stop();
			const closed = new Promise<void>((resolve) => server.close(() => resolve()));
			await app.hub.closeAll(tuning.shutdownGraceMs);
			server.closeIdleConnections();
			await app.docs.flushAll();
			const force = setTimeout(() => server.closeAllConnections(), tuning.shutdownGraceMs);
			force.unref();
			await closed;
			clearTimeout(force);
			// Let handlers that were cut off finish their clean-up (temporary files, counters) before the database closes.
			let giveUp: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				Promise.allSettled([...app.inflight]),
				new Promise<void>((resolve) => {
					giveUp = setTimeout(resolve, tuning.shutdownGraceMs);
				}),
			]);
			clearTimeout(giveUp);
			await app.background.idle();
			db.close();
			await lock.release();
			log.info("server stopped");
		})();
		return closing;
	};

	return {
		url: derivedUrl,
		wsUrl: `ws://${displayHost(cfg.host)}:${port}/ws`,
		publicUrl: app.publicUrl(),
		port,
		host: cfg.host,
		config: cfg,
		adminToken: secrets.adminToken,
		app,
		http: server,
		close,
	};
}
