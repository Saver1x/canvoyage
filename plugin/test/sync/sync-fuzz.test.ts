import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCanvasJson } from "../../../shared/canvas-data.ts";
import type { CanvasJson } from "../../../shared/canvas-data.ts";
import { canvasFileText, createTestProject, fakePng, sameBytesAll, textNode } from "../../src/core/testing/harness.ts";
import type { TestUser } from "../../src/core/testing/harness.ts";

function rng(seed: number): () => number {
	let state = (seed * 2654435761) >>> 0 || 1;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 0x100000000;
	};
}

interface Run {
	seed: number;
	ops: string[];
}

// Notes longer than 100 characters get line-level diffs first (diff-match-patch), like real notes: whole inserted lines stay whole.
const FILLER = "some filler text so that the note is long enough for line based diffs\nand a second filler line with more words in it\n";

/** Record every write to matching paths with its content, tagged with the number of the step (CT_FUZZ_DEBUG=<regex>). */
function traceWrites(users: TestUser[], filter: RegExp, trace: string[], step: () => number): void {
	for (const u of users) {
		const host = u.host;
		const record = (what: string, path: string, content: string | Uint8Array) => {
			if (filter.test(path)) trace.push(`#${step()} ${u.name} ${what} ${path}: ${JSON.stringify(typeof content === "string" ? content : "<binary>")}`);
		};
		const engineWrite = host.writeText.bind(host);
		host.writeText = async (path, text) => {
			record("engine wrote", path, text);
			return engineWrite(path, text);
		};
		const atomicWrite = host.writeTextIfUnchanged?.bind(host);
		if (atomicWrite) {
			host.writeTextIfUnchanged = async (path, expected, text) => {
				const written = await atomicWrite(path, expected, text);
				if (written) record("engine wrote", path, text);
				return written;
			};
		}
		const externalWrite = host.external.write.bind(host.external);
		host.external.write = (path, content) => {
			record("external wrote", path, content);
			externalWrite(path, content);
		};
	}
}

/** What every user's engine knows about the files whose path matches (CT_FUZZ_DEBUG=<regex>). */
function dumpState(users: TestUser[], filter: RegExp, trace: string[]): void {
	for (const line of trace) console.log("trace", line);
	for (const u of users) {
		const decode = (data: Uint8Array) => new TextDecoder().decode(data);
		console.log(u.name, "index", JSON.stringify(u.sync.projectIndex.all().filter((e) => filter.test(e.path)).map((e) => `${e.path}${e.del ? "(del)" : ""}`)));
		console.log(u.name, "files", JSON.stringify(u.host.files().filter((f) => filter.test(f))));
		console.log(u.name, "contents", JSON.stringify(u.host.files().filter((f) => filter.test(f)).map((f) => [f, u.text(f)])));
		console.log(u.name, "issues", JSON.stringify(u.sync.issues().map((i) => i.message)));
		console.log(u.name, "trashed", JSON.stringify(u.host.trashed.filter((t) => filter.test(t.path)).map((t) => [t.path, decode(t.data)])));
		console.log(u.name, "ops", JSON.stringify(u.host.ops.filter((o) => filter.test(o))));
		console.log(u.name, "log", JSON.stringify(u.log.lines.filter((l) => filter.test(l.text)).map((l) => l.text)));
	}
}

async function fuzz(seed: number, steps: number): Promise<Run> {
	const random = rng(seed);
	const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
	const p = createTestProject();
	const run: Run = { seed, ops: [] };
	const trace: string[] = [];
	let users: TestUser[] = [];
	try {
		const alice = await p.addUser("alice", {
			role: "owner",
			files: { "a.md": `alpha\nbeta\ngamma\n${FILLER}`, "dir/b.md": `bee\n${FILLER}`, "board.canvas": canvasFileText({ nodes: [textNode("c0", "zero"), textNode("c1", "one", 300, 0)], edges: [] }), "img.png": fakePng(seed) },
		});
		const bob = await p.addUser("bob");
		const carol = await p.addUser("carol", { rootPath: random() < 0.5 ? "" : "Team/Carol" });
		await p.settle();
		users = [alice, bob, carol];
		if (process.env.CT_FUZZ_DEBUG) traceWrites(users, new RegExp(process.env.CT_FUZZ_DEBUG), trace, () => run.ops.length + 1);
		let counter = 0;
		const online = new Map(users.map((u) => [u.name, true]));
		// Every typed token must survive unless a user deleted the file or card while seeing it (edit wins over delete).
		const expected = new Set<string>();
		for (let step = 0; step < steps; step++) {
			const user = pick(users);
			const files = user.host.files(user.rootPath).map((f) => (user.rootPath === "" ? f : f.slice(user.rootPath.length + 1))).filter((f) => !f.startsWith(".canvoyage-backup/"));
			const mds = files.filter((f) => f.endsWith(".md"));
			const canvases = files.filter((f) => f.endsWith(".canvas"));
			const pngs = files.filter((f) => f.endsWith(".png"));
			const roll = random();
			const token = `t${seed}-${++counter}`;
			let op = "";
			if (roll < 0.22 && mds.length > 0) {
				const f = pick(mds);
				const lines = (user.text(f) ?? "").split("\n");
				lines.splice(Math.floor(random() * lines.length), 0, `${token} by ${user.name}`);
				user.host.external.write(user.path(f), lines.join("\n"));
				expected.add(token);
				op = `${user.name} edit ${f} (${token})`;
			} else if (roll < 0.3) {
				const f = `${pick(["", "dir/", "other/deep/"])}note-${token}.md`;
				user.host.external.write(user.path(f), `# ${token}\n${FILLER}`);
				expected.add(token);
				op = `${user.name} create ${f}`;
			} else if (roll < 0.36 && mds.length > 1) {
				const f = pick(mds);
				const seen = user.text(f) ?? "";
				for (const t of [...expected]) if (seen.includes(t)) expected.delete(t);
				user.host.external.delete(user.path(f));
				op = `${user.name} delete ${f}`;
			} else if (roll < 0.42 && mds.length > 0) {
				const f = pick(mds);
				const to = `moved/${token}.md`;
				user.host.external.rename(user.path(f), user.path(to));
				op = `${user.name} rename ${f} -> ${to}`;
			} else if (roll < 0.56 && canvases.length > 0) {
				const f = pick(canvases);
				const data = parseCanvasJson(user.text(f) ?? "{}") as CanvasJson;
				const action = random();
				if (action < 0.5 || data.nodes.length === 0) {
					data.nodes.push(textNode(`n-${token}`, token, Math.floor(random() * 2000), Math.floor(random() * 2000)));
					expected.add(token);
				} else if (action < 0.8) pick(data.nodes).x += 10;
				else {
					const victim = pick(data.nodes);
					expected.delete(String(victim.text));
					data.nodes = data.nodes.filter((n) => n.id !== victim.id);
					data.edges = data.edges.filter((e) => e.fromNode !== victim.id && e.toNode !== victim.id);
				}
				user.host.external.write(user.path(f), canvasFileText(data));
				op = `${user.name} canvas ${f} (${token})`;
			} else if (roll < 0.62) {
				const f = `attachments/pic-${token}.png`;
				user.host.external.write(user.path(f), fakePng(seed * 1000 + counter));
				op = `${user.name} add image ${f}`;
			} else if (roll < 0.66 && pngs.length > 0) {
				const f = pick(pngs);
				user.host.external.delete(user.path(f));
				op = `${user.name} delete image ${f}`;
			} else if (roll < 0.78) {
				if (online.get(user.name)) {
					user.disconnect();
					online.set(user.name, false);
					op = `${user.name} disconnect`;
				} else {
					user.reconnect();
					online.set(user.name, true);
					op = `${user.name} reconnect`;
				}
			} else if (roll < 0.8) {
				await user.restart({ connect: online.get(user.name) === true });
				op = `${user.name} restart`;
			} else if (roll < 0.9) {
				await p.clock.advance(Math.floor(random() * 700));
				op = "advance";
			} else {
				await p.net.flush();
				op = "flush";
			}
			run.ops.push(op);
		}
		for (const user of users) user.reconnect();
		await p.net.flush();
		await p.settle({ maxRounds: 800 });
		await p.clock.advance(61_000);
		await p.settle({ maxRounds: 800 });
		const reference = alice.tree();
		// Carol may mount the project at another folder: canvases then contain her folder in file paths, so compare notes and images only
		const strip = (tree: Map<string, Uint8Array>) => new Map([...tree].filter(([k]) => !k.endsWith(".canvas")));
		assert.deepEqual(sameBytesAll(strip(reference), strip(bob.tree())), [], "bob differs from alice");
		assert.deepEqual(sameBytesAll(strip(reference), strip(carol.tree())), [], "carol differs from alice");
		for (const name of reference.keys()) {
			if (!name.endsWith(".canvas")) continue;
			const dump = (user: TestUser) => JSON.stringify((parseCanvasJson(user.text(name) as string) as CanvasJson).nodes.map((n) => `${n.id}@${n.x},${n.y}:${n.text}`).sort());
			assert.equal(dump(alice), dump(bob), `canvas ${name} differs between alice and bob:\n  ${dump(alice)}\n  ${dump(bob)}`);
			assert.equal(dump(alice), dump(carol), `canvas ${name} differs between alice and carol`);
		}
		const live = alice.sync.index.list();
		const keys = new Set(live.map((e) => e.path.toLowerCase()));
		assert.equal(keys.size, live.length, "no colliding live paths");
		for (const entry of live) assert.ok(alice.host.has(entry.path), `entry without a file: ${entry.path}`);
		assert.equal(strip(reference).size + [...reference.keys()].filter((k) => k.endsWith(".canvas")).length, live.length, "no files without an entry");
		for (const user of users) {
			assert.deepEqual(user.log.of("error"), [], `${user.name} logged errors`);
			assert.deepEqual(user.sync.issues().filter((i) => i.level === "error"), [], `${user.name} has error issues`);
		}
		const everything = users
			.flatMap((u) => [...u.tree({ backups: true }).values()])
			.map((v) => new TextDecoder().decode(v))
			.join("\u0000");
		for (const token of expected) {
			if (!everything.includes(token)) assert.fail(`typed text was lost: ${token}`);
		}
		return run;
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		if (process.env.CT_FUZZ_DEBUG) dumpState(users, new RegExp(process.env.CT_FUZZ_DEBUG), trace);
		throw new Error(`seed ${seed}: ${detail}\n  ops: ${run.ops.join(" | ")}`);
	} finally {
		await p.close();
	}
}

// CT_FUZZ_SEEDS=300 CT_FUZZ_STEPS=70 runs a much longer hunt; the defaults keep the normal test run short.
// CT_FUZZ_SEED=<n> [CT_FUZZ_REPEAT=<times>] replays one seed; CT_FUZZ_DEBUG=<path regex> prints what every user's engine knows about those files on failure.
const SEEDS = Number(process.env.CT_FUZZ_SEEDS ?? 24);
const STEPS = Number(process.env.CT_FUZZ_STEPS ?? 40);

test("random operations by three users, with disconnects and restarts, always converge", async () => {
	if (process.env.CT_FUZZ_SEED) {
		// replay one seed many times: event-loop timing differs between runs, so a race may need a few tries
		for (let n = 0; n < Number(process.env.CT_FUZZ_REPEAT ?? 1); n++) await fuzz(Number(process.env.CT_FUZZ_SEED), STEPS);
		return;
	}
	const failures: string[] = [];
	for (let seed = 1; seed <= SEEDS; seed++) {
		try {
			await fuzz(seed, STEPS);
		} catch (error) {
			// a long hunt (CT_FUZZ_SEEDS set) lists every failing seed instead of stopping at the first
			if (process.env.CT_FUZZ_SEEDS === undefined) throw error;
			failures.push(String(error instanceof Error ? error.message : error).split("\n  ops:")[0]);
		}
	}
	assert.deepEqual(failures, []);
});

// Each of these once exposed a real bug in a long hunt (49, 225: delete vs edit after restarts; 207, 413: text merge lost or split
// lines; 507: an edit made while a remote delete was being judged went to the trash; 695: a late name collision moved the wrong file).
test("seeds that failed in earlier hunts keep passing", { skip: process.env.CT_FUZZ_SEED !== undefined }, async () => {
	for (const seed of [49, 207, 225, 413, 507, 695]) await fuzz(seed, 90);
});
