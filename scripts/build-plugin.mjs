// Builds the Obsidian plugin into dist/plugin/ (main.js, manifest.json, styles.css).
// Usage: node scripts/build-plugin.mjs [--dev]
import esbuild from "esbuild";
import { builtinModules } from "node:module";
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dev = process.argv.includes("--dev");
const outDir = join(root, "dist", "plugin");
mkdirSync(outDir, { recursive: true });

const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));

// Yjs must exist exactly once in the bundle: instanceof checks inside Yjs and y-protocols fail across copies.
const singleYjs = {
	name: "single-yjs",
	setup(build) {
		build.onResolve({ filter: /^yjs$/ }, () => ({ path: join(root, "node_modules", "yjs", "src", "index.js") }));
		build.onResolve({ filter: /^yjs\/dist\/src\/internals$/ }, () => ({ path: join(root, "node_modules", "yjs", "src", "internals.js") }));
	},
};

const banner = `/*
Canvoyage ${manifest.version} — generated bundle.
Contains code adapted from Relay (MIT, Copyright (c) 2024 No Instructions, LLC), yjs, y-protocols, lib0, y-codemirror.next, monkey-around, diff-match-patch.
See NOTICE.md in the source repository.
*/`;

const result = await esbuild.build({
	entryPoints: [join(root, "plugin", "src", "main.ts")],
	outfile: join(outDir, "main.js"),
	bundle: true,
	format: "cjs",
	platform: "browser",
	target: "es2022",
	sourcemap: dev ? "inline" : false,
	minify: !dev,
	treeShaking: true,
	legalComments: "none",
	logLevel: "info",
	metafile: true,
	banner: { js: banner },
	tsconfig: join(root, "tsconfig.json"),
	external: ["obsidian", "electron", "@codemirror/autocomplete", "@codemirror/collab", "@codemirror/commands", "@codemirror/language", "@codemirror/lint", "@codemirror/search", "@codemirror/state", "@codemirror/view", "@lezer/common", "@lezer/highlight", "@lezer/lr", ...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
	define: { "process.env.NODE_ENV": dev ? '"development"' : '"production"' },
	plugins: [singleYjs],
});

copyFileSync(join(root, "manifest.json"), join(outDir, "manifest.json"));
copyFileSync(join(root, "plugin", "styles.css"), join(outDir, "styles.css"));

const size = statSync(join(outDir, "main.js")).size;
const yjsCopies = Object.keys(result.metafile.inputs).filter((p) => /node_modules[\\/]yjs[\\/](dist|src)[\\/]yjs\.|node_modules[\\/]yjs[\\/]src[\\/]index\.js/.test(p));
writeFileSync(join(outDir, "build-info.json"), JSON.stringify({ version: manifest.version, builtAt: new Date().toISOString(), bytes: size, dev }, null, 2));
console.log(`plugin built: ${join(outDir, "main.js")} (${(size / 1024).toFixed(0)} KB), yjs entry points in bundle: ${yjsCopies.length}`);
