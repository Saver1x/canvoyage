// Bundles the binder suite with the obsidian module replaced by a stub, then runs it in this process.
import { build } from "esbuild";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");
const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ct-binders-")), "binders.suite.mjs");

await build({
	entryPoints: [path.join(here, "binders.suite.ts")],
	outfile: out,
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	logLevel: "error",
	tsconfig: path.join(root, "tsconfig.json"),
	alias: { obsidian: path.join(root, "plugin", "test", "support", "obsidian-runtime-stub.ts") },
	external: ["ws"],
	banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});

await import(pathToFileURL(out).href);
