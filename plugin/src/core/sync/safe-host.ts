// A Host wrapper that refuses every path outside the project root: the last line of defence against hostile paths.
import type { Host } from "../types.ts";

export const BACKUP_DIR = ".canvoyage-backup";

// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\u0000-\u001f\\]/;

/** Throws unless `path` is `root` itself or lies below it, without `..`, absolute or drive-letter tricks. */
export function assertInsideRoot(root: string, path: string, allowRoot = false): void {
	if (typeof path !== "string") throw new Error("path must be a string");
	if (path === "" || path === root) {
		if (path === root && allowRoot) return;
		throw new Error(`refusing to touch the project root itself: ${JSON.stringify(path)}`);
	}
	if (BAD_CHARS.test(path) || path.startsWith("/") || /^[A-Za-z]:/.test(path)) throw new Error(`path is not a safe vault path: ${JSON.stringify(path)}`);
	for (const segment of path.split("/")) {
		if (segment === "" || segment === "." || segment === "..") throw new Error(`path is not a safe vault path: ${JSON.stringify(path)}`);
	}
	if (root !== "" && !path.startsWith(root + "/")) throw new Error(`path is outside the project root: ${JSON.stringify(path)}`);
}

export function guardHost(host: Host, root: string): Host {
	const check = (path: string) => assertInsideRoot(root, path);
	const writeIfUnchanged = host.writeTextIfUnchanged?.bind(host);
	return {
		readText: (path) => (check(path), host.readText(path)),
		writeText: (path, text) => (check(path), host.writeText(path, text)),
		...(writeIfUnchanged ? { writeTextIfUnchanged: (path: string, expected: string | null, text: string) => (check(path), writeIfUnchanged(path, expected, text)) } : {}),
		readBinary: (path) => (check(path), host.readBinary(path)),
		writeBinary: (path, data) => (check(path), host.writeBinary(path, data)),
		exists: (path) => (check(path), host.exists(path)),
		stat: (path) => (check(path), host.stat(path)),
		remove: (path) => (check(path), host.remove(path)),
		rename: (from, to) => (check(from), check(to), host.rename(from, to)),
		listFiles: (folder) => (assertInsideRoot(root, folder, true), host.listFiles(folder)),
		onChange: (callback) => host.onChange(callback),
	};
}
