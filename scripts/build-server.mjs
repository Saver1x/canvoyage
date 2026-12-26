// Bundles the server into dist/server/: canvoyage-server.mjs (one file, needs only Node >= 24), start-server.cmd,
// THIRD-PARTY-LICENSES.txt and build-info.json. Nothing outside the output folder is touched, and nothing already in it is deleted.
// Usage: node scripts/build-server.mjs [--minify] [--out <dir>]
import esbuild from "esbuild";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const BUNDLE_NAME = "canvoyage-server.mjs";

// Modules that can only be imported with the "node:" prefix are missing from builtinModules on some Node versions.
const PREFIX_ONLY = ["sqlite", "test", "sea"];
const BARE_BUILTINS = new Set(builtinModules.filter((m) => !m.startsWith("node:")));
for (const name of PREFIX_ONLY) BARE_BUILTINS.add(name);

function isNodeBuiltin(id) {
	return id.startsWith("node:") ? BARE_BUILTINS.has(id.slice(5).split("/")[0]) || BARE_BUILTINS.has(id.slice(5)) : builtinModules.includes(id);
}

class BuildError extends Error {}

// Yjs must exist exactly once in the bundle: instanceof checks inside Yjs and y-protocols fail across copies.
const singleYjs = {
	name: "single-yjs",
	setup(build) {
		let entry;
		build.onResolve({ filter: /^yjs$/ }, async (args) => {
			if (args.pluginData === "single-yjs") return undefined;
			if (!entry) {
				const found = await build.resolve("yjs", { kind: "import-statement", resolveDir: root, pluginData: "single-yjs" });
				if (found.errors.length > 0) return { errors: found.errors };
				entry = found.path;
			}
			return { path: entry };
		});
	},
};

function serverVersion() {
	const source = readFileSync(join(root, "server", "src", "version.ts"), "utf8");
	const match = /SERVER_VERSION\s*=\s*"([^"]+)"/.exec(source);
	if (!match) throw new BuildError("server/src/version.ts has no SERVER_VERSION");
	return match[1];
}

/** Every npm package that contributed at least one file to the bundle. */
function bundledPackages(inputs) {
	const found = new Map();
	for (const file of Object.keys(inputs)) {
		const marker = file.lastIndexOf("node_modules/");
		if (marker === -1) continue;
		const base = file.slice(0, marker + "node_modules/".length);
		const parts = file.slice(base.length).split("/");
		const name = parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
		const dir = join(root, base, ...name.split("/"));
		if (found.has(dir)) continue;
		const meta = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
		found.set(dir, { name: meta.name ?? name, version: meta.version ?? "?", license: typeof meta.license === "string" ? meta.license : "see package", dir });
	}
	return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function licenseText(dir) {
	const file = readdirSync(dir).find((f) => /^(licen[sc]e|copying)(\.|$)/i.test(f));
	return file ? readFileSync(join(dir, file), "utf8").trim() : "(the package ships no licence file; see its package.json)";
}

function writeAtomic(file, data) {
	const tmp = `${file}.tmp`;
	writeFileSync(tmp, data);
	renameSync(tmp, file);
}

/**
 * Builds the bundle. Resolves with `{ outDir, outfile, bytes, sha256, version, packages }`; throws BuildError when a safety check fails.
 * @param {{ outDir?: string, minify?: boolean }} [options]
 */
export async function buildServer(options = {}) {
	const outDir = resolve(options.outDir ?? join(root, "dist", "server"));
	const outfile = join(outDir, BUNDLE_NAME);
	const version = serverVersion();
	const builtins = [...builtinModules, ...builtinModules.map((m) => (m.startsWith("node:") ? m : `node:${m}`)), ...PREFIX_ONLY.map((m) => `node:${m}`)];

	// ws is CommonJS and calls require("http") and friends; an ES module has no `require`, so the bundle makes one.
	const banner = `/*
Canvoyage server ${version} - generated bundle, do not edit. Runs on Node.js >= 24 with no other files.
Bundles ws, yjs, y-protocols, lib0 and diff-match-patch; their licences are in THIRD-PARTY-LICENSES.txt next to this file.
*/
import { createRequire as __ctCreateRequire } from "node:module";
const require = __ctCreateRequire(import.meta.url);`;

	const result = await esbuild.build({
		absWorkingDir: root,
		entryPoints: [join(root, "server", "src", "main.ts")],
		outfile,
		write: false,
		bundle: true,
		format: "esm",
		platform: "node",
		target: "node24",
		minify: options.minify === true,
		legalComments: "none",
		logLevel: "warning",
		metafile: true,
		banner: { js: banner },
		tsconfig: join(root, "tsconfig.json"),
		external: builtins,
		// ws would otherwise try to load optional native add-ons from whatever node_modules it finds at run time.
		define: { "process.env.WS_NO_BUFFER_UTIL": '"1"', "process.env.WS_NO_UTF_8_VALIDATE": '"1"' },
		plugins: [singleYjs],
	});

	const output = Object.values(result.metafile.outputs)[0];
	for (const imported of output.imports) {
		if (!imported.external) continue;
		if (!isNodeBuiltin(imported.path)) throw new BuildError(`the bundle would load "${imported.path}" at run time; only Node built-ins may stay external`);
	}
	const yjsFiles = Object.keys(result.metafile.inputs).filter((p) => /(^|\/)node_modules\/yjs\//.test(p));
	if (yjsFiles.length !== 1) throw new BuildError(`expected exactly one Yjs file in the bundle, found ${yjsFiles.length}: ${yjsFiles.join(", ")}`);

	const text = result.outputFiles[0].text;
	for (const forbidden of [root, root.replaceAll("\\", "/")]) {
		if (text.includes(forbidden)) throw new BuildError("the bundle contains the absolute path of the source folder");
	}
	if (/require\(["'](bufferutil|utf-8-validate)["']\)/.test(text)) throw new BuildError("the bundle still tries to load an optional native add-on");

	mkdirSync(outDir, { recursive: true });
	writeAtomic(outfile, text);
	const bytes = Buffer.byteLength(text);
	const sha256 = createHash("sha256").update(text).digest("hex");

	const packages = bundledPackages(result.metafile.inputs);
	const ownLicense = existsSync(join(root, "LICENSE")) ? readFileSync(join(root, "LICENSE"), "utf8").trim() : "MIT";
	const licenses = [`Canvoyage server ${version}\n\n${ownLicense}`, ...packages.map((p) => `${p.name} ${p.version} (${p.license})\n\n${licenseText(p.dir)}`)];
	writeAtomic(join(outDir, "THIRD-PARTY-LICENSES.txt"), `${licenses.join(`\n\n${"=".repeat(78)}\n\n`)}\n`);

	const launcher = join(root, "scripts", "start-server.cmd");
	if (existsSync(launcher)) copyFileSync(launcher, join(outDir, "start-server.cmd"));

	const info = { name: "Canvoyage server", version, builtAt: new Date().toISOString(), bytes, sha256, minified: options.minify === true, node: ">=24", packages: Object.fromEntries(packages.map((p) => [p.name, p.version])) };
	writeAtomic(join(outDir, "build-info.json"), `${JSON.stringify(info, null, 2)}\n`);
	return { outDir, outfile, bytes, sha256, version, packages };
}

function isMain() {
	if (!process.argv[1]) return false;
	try {
		return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isMain()) {
	const args = process.argv.slice(2);
	const outIndex = args.indexOf("--out");
	try {
		const built = await buildServer({ minify: args.includes("--minify"), outDir: outIndex === -1 ? undefined : args[outIndex + 1] });
		console.log(`server built: ${built.outfile} (${(built.bytes / 1024).toFixed(0)} KB, sha256 ${built.sha256.slice(0, 16)}...)`);
		console.log(`bundled packages: ${built.packages.map((p) => `${p.name} ${p.version}`).join(", ")}`);
	} catch (err) {
		console.error(err instanceof BuildError ? `build failed: ${err.message}` : err);
		process.exitCode = 1;
	}
}
