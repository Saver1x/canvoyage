// Entry point of the bundled server: `node canvoyage-server.mjs` reads CT_* variables and runs until SIGINT/SIGTERM.
//   node canvoyage-server.mjs                 run the server
//   node canvoyage-server.mjs restore <file>  put a database backup in place (the server must be stopped)
//   node canvoyage-server.mjs --version | --help
import "./quiet.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { ConfigError, configFromEnv, resolveConfig } from "./config.ts";
import { startServer, type RunningServer } from "./index.ts";
import { restoreBackup } from "./jobs/backup.ts";
import { SecretsError } from "./auth/secrets.ts";
import { DataDirInUseError, lockHolder } from "./util/lock.ts";
import { SERVER_NAME, SERVER_VERSION } from "./version.ts";

const USAGE = `${SERVER_NAME} server ${SERVER_VERSION}

Usage:
  node canvoyage-server.mjs                  run the server (configured by CT_* environment variables)
  node canvoyage-server.mjs restore <file>   replace the database by a backup from data/backups (stop the server first)
  node canvoyage-server.mjs --version
  node canvoyage-server.mjs --help

Main variables: CT_PORT (8787), CT_HOST (127.0.0.1), CT_DATA_DIR (./data), CT_PUBLIC_URL, CT_GITHUB_CLIENT_ID, CT_TRUST_PROXY (0).
See docs/SERVER.md for the full list.
`;

/** A running server holds the data directory; its database must not be swapped underneath it. */
async function assertServerStopped(dataDir: string): Promise<void> {
	const pid = await lockHolder(dataDir);
	if (pid !== null) throw new Error(`the server is running (process ${pid}): stop it before restoring a backup`);
}

async function runRestore(file: string | undefined): Promise<void> {
	if (!file) throw new Error("usage: restore <backup file>");
	const cfg = resolveConfig(configFromEnv(process.env));
	const backupFile = path.resolve(file);
	if (!fs.existsSync(backupFile)) throw new Error(`backup file not found: ${backupFile}`);
	await assertServerStopped(cfg.dataDir);
	const result = await restoreBackup(cfg.dataDir, backupFile);
	console.log(`restored ${backupFile}`);
	if (result.movedTo) console.log(`the previous database was kept as ${result.movedTo}`);
	console.log("start the server again; attachments in data/blobs are not part of the backup and were not touched");
}

async function runServer(): Promise<void> {
	const server: RunningServer = await startServer(configFromEnv(process.env));
	let stopping = false;
	const stop = (signal: string): void => {
		if (stopping) {
			console.error(`second ${signal}: exiting at once`);
			process.exit(1);
		}
		stopping = true;
		server
			.close()
			.then(() => process.exit(0))
			.catch((err: unknown) => {
				console.error("shutdown failed", err);
				process.exit(1);
			});
	};
	process.on("SIGINT", () => stop("SIGINT"));
	process.on("SIGTERM", () => stop("SIGTERM"));
	process.on("SIGBREAK", () => stop("SIGBREAK"));
	// Windows reports a closed console window as SIGHUP and allows a few seconds for a clean stop.
	process.on("SIGHUP", () => stop("SIGHUP"));
	process.on("unhandledRejection", (reason) => {
		server.app.log.error("unhandled rejection", { err: reason });
	});
	process.on("uncaughtException", (err) => {
		server.app.log.error("uncaught exception, shutting down", { err });
		const timer = setTimeout(() => process.exit(1), 5000);
		timer.unref();
		server.close().finally(() => process.exit(1));
	});
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		console.log(USAGE);
		return;
	}
	if (args.includes("--version")) {
		console.log(SERVER_VERSION);
		return;
	}
	if (args[0] === "restore") {
		task = "restore failed";
		await runRestore(args[1]);
		return;
	}
	if (args.length > 0) {
		console.error(`unknown argument: ${args[0]}\n\n${USAGE}`);
		process.exit(2);
	}
	await runServer();
}

let task = "the server could not start";

main().catch((err: unknown) => {
	if (err instanceof ConfigError || err instanceof SecretsError) {
		console.error(`configuration problem: ${err.message}`);
	} else if (err instanceof DataDirInUseError) {
		console.error(err.message);
	} else if ((err as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
		console.error("the port is already in use: another server (or program) is listening on it");
	} else {
		console.error(`${task}:`, err instanceof Error ? err.message : err);
	}
	process.exit(1);
});
