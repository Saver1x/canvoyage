// Runs every *.test.ts under shared/, server/ and plugin/ with `node --test` (Node strips TypeScript types itself).
// Usage: node scripts/run-tests.mjs [filter-substring ...]
import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const filters = process.argv.slice(2);
const files = [];

function walk(dir) {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === "dist" || name === "reference" || name === "tmp" || name === "_backups" || name.startsWith(".")) continue;
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) walk(full);
		else if (name.endsWith(".test.ts")) files.push(relative(root, full).split(sep).join("/"));
	}
}
for (const top of ["shared", "server", "plugin"]) {
	try {
		walk(join(root, top));
	} catch {
		/* folder may not exist yet */
	}
}

const selected = files.filter((f) => filters.length === 0 || filters.some((s) => f.includes(s)));
if (selected.length === 0) {
	console.log("no test files found");
	process.exit(0);
}
console.log(`running ${selected.length} test file(s)`);
const result = spawnSync(process.execPath, ["--test", "--test-timeout=120000", ...selected], { cwd: root, stdio: "inherit" });
process.exit(result.status ?? 1);
