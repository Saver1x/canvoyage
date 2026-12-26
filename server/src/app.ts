// The shared state every part of the server works with. Built once by startServer.
import type { GithubClient } from "./auth/github.ts";
import type { Secrets } from "./auth/secrets.ts";
import type { ServerConfig, Tuning } from "./config.ts";
import type { Db } from "./db/db.ts";
import type { RateLimiter } from "./http/ratelimit.ts";
import type { Jobs } from "./jobs/jobs.ts";
import type { Logger } from "./log.ts";
import type { DeviceRegistry } from "./auth/devices.ts";
import type { DocManager } from "./ws/docs.ts";
import type { Hub } from "./ws/hub.ts";

export interface Clock {
	now(): number;
}

export interface AppPaths {
	dataDir: string;
	blobsDir: string;
	blobTmpDir: string;
	backupsDir: string;
	dbFile: string;
}

/** Tracks fire-and-forget work so tests and shutdown can wait for it. */
export interface BackgroundTasks {
	run(label: string, task: () => Promise<void>): void;
	idle(): Promise<void>;
}

export interface App {
	cfg: ServerConfig;
	tuning: Tuning;
	db: Db;
	log: Logger;
	clock: Clock;
	secrets: Secrets;
	paths: AppPaths;
	limiter: RateLimiter;
	github: GithubClient;
	devices: DeviceRegistry;
	hub: Hub;
	docs: DocManager;
	jobs: Jobs;
	background: BackgroundTasks;
	/** Free bytes on the data volume (replaceable in tests). */
	freeDisk: () => Promise<number>;
	/**
	 * True while the data volume has less free space than `minFreeDiskBytes` (looked at every few seconds by a job). While it is true the server
	 * refuses what would grow the database (document updates, new projects, history snapshots) so that a nearly full disk, which may be the
	 * SD card of a machine that runs other things too, is not filled the last few percent. Reading continues to work.
	 */
	diskLow: boolean;
	/** The externally visible base URL, without a trailing slash. */
	publicUrl(): string;
	startedAt: number;
	closing: boolean;
	activeExports: number;
	/** Requests that are being handled right now (shutdown waits for them). */
	inflight: Set<Promise<void>>;
}
