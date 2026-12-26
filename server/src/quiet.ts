// Two runtime warnings are expected and harmless here, so they are filtered out and the rest of the output stays meaningful:
//  - lib0 (a dependency of Yjs) probes the `localStorage` global when it is imported. On Node 25+ that prints
//    "ExperimentalWarning: localStorage is not available because --localstorage-file was not provided"; the server never uses web storage.
//  - On Node 22-24 `node:sqlite` announces itself as "an experimental feature"; the server is built on it by design.
// This module must be the first import of the entry points so that it runs before those modules are evaluated. In the single-file bundle
// the Node built-ins are imported before any of its code runs, so for the sqlite notice the Windows launcher and the systemd unit
// also pass --disable-warning=ExperimentalWarning.
const emit = process.emitWarning;

process.emitWarning = function (this: unknown, warning: string | Error, ...rest: unknown[]): void {
	const text = typeof warning === "string" ? warning : warning.message;
	if (text.includes("localStorage is not available") || text.startsWith("SQLite is an experimental feature")) return;
	(emit as (...args: unknown[]) => void).call(process, warning, ...rest);
} as typeof process.emitWarning;
