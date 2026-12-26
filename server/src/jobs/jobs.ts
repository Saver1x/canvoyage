// Background jobs and their timers. Every job is also callable directly (tests, admin button, CLI) and accepts a
// clock value; timers are unref'd so they never keep the process alive.
import type { App } from "../app.ts";
import { pruneHistory } from "../services/history.ts";
import { backupDatabase, type BackupResult } from "./backup.ts";
import { runGc, type GcReport } from "./gc.ts";

export interface Jobs {
	/** Start the timers. */
	start(): void;
	/** Stop the timers and wait for a running job to finish. */
	stop(): Promise<void>;
	gc(now?: number): Promise<GcReport>;
	backupNow(now?: number): Promise<BackupResult>;
	/** Run a backup when the last one is older than the interval. */
	backupIfDue(now?: number): Promise<BackupResult | null>;
	pruneHistory(now?: number): number;
	sweepSnapshots(now?: number): Promise<number>;
	/** Look at the free space of the data volume and set `app.diskLow`. */
	checkDisk(): Promise<void>;
	/** Everything the hourly timer does: garbage collection, history retention, and a backup when due. */
	hourly(now?: number): Promise<void>;
}

export function createJobs(app: App): Jobs {
	const timers: Array<ReturnType<typeof setInterval>> = [];
	let startTimer: ReturnType<typeof setTimeout> | null = null;
	const running = new Set<Promise<unknown>>();
	const busy = new Set<string>();

	/** Run `fn` unless the same job is still running; errors are logged, never thrown into the timer. */
	const guarded = (name: string, fn: () => Promise<unknown>): void => {
		if (busy.has(name) || app.closing) return;
		busy.add(name);
		const task = fn()
			.catch((err: unknown) => app.log.error(`job ${name} failed`, { err }))
			.finally(() => {
				busy.delete(name);
				running.delete(task);
			});
		running.add(task);
	};

	const jobs: Jobs = {
		start() {
			if (timers.length > 0) return;
			const every = (name: string, ms: number, fn: () => Promise<unknown>): void => {
				const timer = setInterval(() => guarded(name, fn), ms);
				timer.unref();
				timers.push(timer);
			};
			every("snapshots", app.tuning.sweepIntervalMs, () => jobs.sweepSnapshots());
			every("disk", app.tuning.diskCheckIntervalMs, () => jobs.checkDisk());
			guarded("disk", () => jobs.checkDisk());
			every("hourly", app.tuning.gcIntervalMs, () => jobs.hourly());
			startTimer = setTimeout(() => guarded("backup", () => jobs.backupIfDue()), 60_000);
			startTimer.unref();
		},

		async stop() {
			for (const timer of timers) clearInterval(timer);
			timers.length = 0;
			if (startTimer) clearTimeout(startTimer);
			startTimer = null;
			await Promise.allSettled([...running]);
		},

		async gc(now = app.clock.now()) {
			const report = await runGc(app, now);
			const changed = Object.entries(report).some(([key, value]) => (Array.isArray(value) ? value.length > 0 : key !== "tmpRemoved" && value > 0));
			if (changed) app.log.info("garbage collection finished", { ...report, skippedProjects: report.skippedProjects.length });
			return report;
		},

		async backupNow(now = app.clock.now()) {
			const result = await backupDatabase(app, now);
			app.log.info("database backup written", { file: result.file, bytes: result.bytes });
			return result;
		},

		async backupIfDue(now = app.clock.now()) {
			const last = Number(app.db.value<string>("SELECT value FROM kv WHERE key = 'last_backup_at'") ?? 0);
			if (now - last < app.tuning.backupIntervalMs) return null;
			return jobs.backupNow(now);
		},

		pruneHistory(now = app.clock.now()) {
			return pruneHistory(app.db, now);
		},

		sweepSnapshots(now = app.clock.now()) {
			return app.docs.sweepSnapshots(now);
		},

		async checkDisk() {
			const free = await app.freeDisk();
			const low = free < app.cfg.minFreeDiskBytes;
			if (low !== app.diskLow) {
				app.diskLow = low;
				if (low) app.log.warn("the disk is nearly full: document updates, new projects and history snapshots are refused until space is freed", { freeBytes: free, minFreeBytes: app.cfg.minFreeDiskBytes });
				else app.log.info("free disk space is back above the limit: writes are accepted again", { freeBytes: free });
			}
		},

		async hourly(now = app.clock.now()) {
			await jobs.gc(now);
			const removed = jobs.pruneHistory(now);
			if (removed > 0) app.log.info("history pruned", { removed });
			await jobs.backupIfDue(now);
		},
	};
	return jobs;
}
