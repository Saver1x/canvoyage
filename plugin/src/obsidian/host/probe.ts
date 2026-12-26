// Can this Obsidian run the Canvoyage server inside itself ("local" hosting mode)? These are read-only checks: an in-memory SQLite database
// and a listening socket on 127.0.0.1 that is closed again at once. Nothing is installed, written or left open. The result goes into the
// "Canvoyage diagnostics" window so that a person can tell the author what their Obsidian offers.
/** Picks the Russian or the English text; the plugin passes its own `tr` so that this file does not depend on Obsidian. */
export type Tr = (ru: string, en: string) => string;

type NodeRequire = (id: string) => any; // eslint-disable-line @typescript-eslint/no-explicit-any

function nodeRequire(): NodeRequire | null {
	const g = globalThis as unknown as { require?: NodeRequire; window?: { require?: NodeRequire } };
	if (typeof g.require === "function") return g.require;
	if (typeof g.window?.require === "function") return g.window.require;
	try {
		if (typeof require === "function") return require as unknown as NodeRequire;
	} catch {
		/* not available */
	}
	return null;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 160);

/** Adds `ms` of patience to a promise: a probe must never hang the diagnostics window. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

export async function probeEmbeddedHosting(tr: Tr = (_ru, en) => en): Promise<string[]> {
	const out: string[] = [];
	const ok = (name: string, detail = ""): void => void out.push(`  ✔ ${name}${detail ? `: ${detail}` : ""}`);
	const bad = (name: string, why: string): void => void out.push(`  ✘ ${name}: ${why}`);
	out.push(tr("Хостинг внутри Obsidian (может ли сам Obsidian запустить сервер):", "Hosting inside Obsidian (can Obsidian itself run the server):"));

	const proc = (globalThis as unknown as { process?: { versions?: Record<string, string>; platform?: string; arch?: string } }).process;
	if (!proc?.versions) {
		bad("Node.js", tr("недоступен (мобильная версия?)", "not available (mobile?)"));
		return out;
	}
	ok("Node.js", proc.versions.node ?? "?");
	if (proc.versions.electron) ok("Electron", `${proc.versions.electron}${proc.versions.chrome ? `, Chromium ${proc.versions.chrome}` : ""}`);
	if (proc.platform) ok(tr("Система", "System"), `${proc.platform} ${proc.arch ?? ""}`.trim());

	const req = nodeRequire();
	if (!req) {
		bad("require", tr("модули Node недоступны плагину", "Node modules are not available to the plugin"));
		return out;
	}
	let sqliteOk = false;
	try {
		const sqlite = req("node:" + "sqlite");
		const db = new sqlite.DatabaseSync(":memory:");
		const row = db.prepare("select sqlite_version() as v").get() as { v?: string };
		db.close();
		sqliteOk = true;
		ok("node:sqlite", `SQLite ${row.v ?? "?"}`);
	} catch (error) {
		bad("node:sqlite", message(error));
	}
	let listenOk = false;
	try {
		const http = req("node:" + "http");
		const port = await within(
			new Promise<number>((resolve, reject) => {
				const server = http.createServer();
				server.once("error", reject);
				server.listen(0, "127.0.0.1", () => {
					const address = server.address() as { port: number } | null;
					server.close(() => resolve(address?.port ?? 0));
				});
			}),
			3000,
		);
		listenOk = true;
		ok(tr("порт на 127.0.0.1", "port on 127.0.0.1"), tr(`открыт и закрыт (${port})`, `opened and closed (${port})`));
	} catch (error) {
		bad(tr("порт на 127.0.0.1", "port on 127.0.0.1"), message(error));
	}
	try {
		const crypto = req("node:" + "crypto");
		const hash = crypto.createHash("sha256").update("canvoyage").digest("hex") as string;
		ok("node:crypto", `sha256 ${hash.slice(0, 8)}…`);
	} catch (error) {
		bad("node:crypto", message(error));
	}
	try {
		const os = req("node:" + "os");
		const nets = os.networkInterfaces() as Record<string, Array<{ family: string | number; internal: boolean }> | undefined>;
		const addresses = Object.values(nets).flatMap((list) => list ?? []).filter((a) => (a.family === "IPv4" || a.family === 4) && !a.internal);
		ok(tr("адреса в сети", "network addresses"), tr(`${addresses.length} (для друзей в одной сети)`, `${addresses.length} (for friends on the same network)`));
	} catch (error) {
		bad(tr("адреса в сети", "network addresses"), message(error));
	}
	out.push(
		sqliteOk && listenOk
			? tr("Вывод: режим «локально» (сервер внутри Obsidian) возможен.", "Verdict: the \"local\" mode (server inside Obsidian) is possible.")
			: tr("Вывод: сервер внутри Obsidian не запустится; нужен отдельный Node.js 24+ или чужой сервер.", "Verdict: the server cannot run inside this Obsidian; a separate Node.js 24+ or another server is needed."),
	);
	return out;
}
