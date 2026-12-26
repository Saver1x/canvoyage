import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCanvasJson } from "../../../shared/canvas-data.ts";
import type { CanvasJson } from "../../../shared/canvas-data.ts";
import { canvasFileText, createTestProject, fakePng, sameBytesAll, textNode } from "../../src/core/testing/harness.ts";
import type { TestUser } from "../../src/core/testing/harness.ts";

function rng(seed: number): () => number {
	let state = seed >>> 0 || 1;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 0x100000000;
	};
}

test("disconnect and reconnect 50 times during edits and everything converges", async () => {
	const p = createTestProject();
	try {
		const random = rng(42);
		const alice = await p.addUser("alice", { role: "owner", files: { "shared.md": "# Shared\n\nstart\n", "board.canvas": canvasFileText({ nodes: [textNode("c0", "card 0")], edges: [] }) } });
		const bob = await p.addUser("bob");
		const carol = await p.addUser("carol");
		await p.settle();
		const users: TestUser[] = [alice, bob, carol];
		const typed: string[] = [];
		for (let round = 0; round < 50; round++) {
			const user = users[Math.floor(random() * users.length)];
			if (random() < 0.5) user.disconnect();
			else user.reconnect();
			const writer = users[Math.floor(random() * users.length)];
			const line = `edit ${round} by ${writer.name}`;
			typed.push(line);
			writer.host.external.write("shared.md", (writer.text("shared.md") ?? "") + line + "\n");
			if (round % 5 === 0) {
				const board = parseCanvasJson(writer.text("board.canvas") as string) as CanvasJson;
				board.nodes.push(textNode(`card-${round}`, `card from round ${round}`, round * 30, 0));
				writer.host.external.write("board.canvas", canvasFileText(board));
			}
			if (round % 7 === 0) writer.host.external.write(`own-${writer.name}-${round}.md`, `note ${round}\n`);
			if (random() < 0.3) await p.clock.advance(300);
			await p.net.flush();
		}
		for (const user of users) user.reconnect();
		await p.settle();
		const reference = alice.tree();
		assert.deepEqual(sameBytesAll(reference, bob.tree()), []);
		assert.deepEqual(sameBytesAll(reference, carol.tree()), []);
		const text = alice.text("shared.md") as string;
		for (const line of typed) assert.ok(text.includes(line), `missing: ${line}`);
		assert.equal(parseCanvasJson(alice.text("board.canvas") as string)!.nodes.length, 1 + 10);
		for (const user of users) assert.deepEqual(user.log.of("error"), [], user.name);
		assert.equal(alice.sync.index.list().filter((e) => e.kind === "md").length, 1 + 8, "no duplicate or lost notes");
	} finally {
		await p.close();
	}
});

test("latency and shuffled delivery order do not change the outcome", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "a.md": "A\n", "b.md": "B\n" } });
		const bob = await p.addUser("bob");
		await p.settle();
		p.net.setLatency("bob", 40);
		p.net.hold("alice");
		alice.host.external.write("a.md", "A\nfrom alice 1\n");
		alice.host.external.write("c.md", "new note\n");
		bob.host.external.write("b.md", "B\nfrom bob 1\n");
		await p.settle({ timers: false });
		await p.clock.advance(500);
		p.net.release("alice", "shuffle");
		await p.settle();
		alice.host.external.write("a.md", "A\nfrom alice 1\nfrom alice 2\n");
		bob.host.external.write("a.md", "A\nfrom alice 1\nfrom bob 2\n");
		await p.clock.advance(100);
		await p.settle();
		assert.equal(alice.text("b.md"), "B\nfrom bob 1\n");
		assert.equal(bob.text("c.md"), "new note\n");
		assert.equal(alice.text("a.md"), bob.text("a.md"));
		assert.ok((alice.text("a.md") as string).includes("from alice 2") && (alice.text("a.md") as string).includes("from bob 2"));
		assert.deepEqual(sameBytesAll(alice.tree(), bob.tree()), []);
	} finally {
		await p.close();
	}
});

test("hostile event timing: events delivered inside the write call, or only when asked, change nothing", async () => {
	for (const eventMode of ["sync", "manual"] as const) {
		const p = createTestProject();
		try {
			const alice = await p.addUser("alice", { role: "owner", host: { eventMode }, files: { "n.md": "one\n", "i.png": fakePng(1) } });
			const bob = await p.addUser("bob", { host: { eventMode } });
			await p.settle();
			alice.host.external.write("n.md", "one\ntwo\n");
			alice.host.external.write("m.md", "fresh\n");
			bob.host.external.rename("i.png", "pics/i.png");
			await p.settle();
			assert.equal(bob.text("n.md"), "one\ntwo\n", eventMode);
			assert.equal(alice.text("m.md"), null === bob.text("m.md") ? "x" : "fresh\n");
			assert.ok(alice.bytes("pics/i.png"), `${eventMode}: rename arrived`);
			assert.equal(alice.bytes("i.png"), null);
			alice.host.resetCounts();
			bob.host.resetCounts();
			await p.clock.advance(125_000);
			await p.settle();
			assert.equal(alice.host.totalWrites() + bob.host.totalWrites(), 0, `${eventMode}: quiet afterwards`);
			assert.deepEqual(sameBytesAll(alice.tree(), bob.tree()), []);
		} finally {
			await p.close();
		}
	}
});

test("a burst of remote edits is written in few batches and ends with the right text", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "log.md": "start\n" } });
		const bob = await p.addUser("bob");
		await p.settle();
		bob.host.resetCounts();
		const md = alice.sync.markdown("log.md")!;
		for (let i = 0; i < 300; i++) {
			md.ytext.insert(md.ytext.length, `line ${i}\n`);
			if (i % 10 === 0) await p.net.flush();
			if (i % 20 === 0) await p.clock.advance(120);
		}
		await p.settle();
		assert.ok(bob.host.counts.writeText <= 12, `the debounce batches writes (${bob.host.counts.writeText})`);
		assert.equal(bob.text("log.md"), md.ytext.toString());
		assert.ok((bob.text("log.md") as string).endsWith("line 299\n"));
	} finally {
		await p.close();
	}
});

test("stopping flushes pending writes, releases every timer and leaves the store consistent", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "n.md": "v1\n" } });
		const bob = await p.addUser("bob");
		await p.settle();
		alice.sync.markdown("n.md")!.ytext.insert(0, "v2 ");
		await p.net.flush();
		assert.equal(bob.text("n.md"), "v1\n", "the debounce has not fired yet");
		await bob.stop();
		assert.equal(bob.text("n.md"), "v2 v1\n", "stop() wrote the pending change");
		assert.equal(bob.sync.state, "stopped");
		assert.equal(bob.host.listenerCount, 0, "the vault listener was removed");
		// a stopped engine ignores everything
		bob.host.external.write("n.md", "after stop\n");
		await p.settle();
		assert.equal(alice.text("n.md"), "v2 v1\n");
		await alice.stop();
		assert.equal(p.clock.pending() <= 1, true, "only timers of the net layer may remain");
		const keys = await alice.store.keys("test/");
		assert.ok(keys.some((k) => k.includes("/base/")), "baselines were persisted");
	} finally {
		await p.close();
	}
	assert.equal(p.clock.pending(), 0, "no leaked timers");
});

test("the safety rescan reads nothing when nothing changed and repairs lost vault events", async () => {
	const p = createTestProject();
	try {
		const files: Record<string, string | Uint8Array> = { "board.canvas": canvasFileText({ nodes: [textNode("c", "card")], edges: [] }), "pic.png": fakePng(3) };
		for (let i = 0; i < 25; i++) files[`n${i}.md`] = `note ${i}\n`;
		const alice = await p.addUser("alice", { role: "owner", host: { eventMode: "manual" }, files });
		const bob = await p.addUser("bob");
		await p.settle();
		alice.host.resetCounts();
		await p.clock.advance(125_000);
		await p.settle();
		assert.equal(alice.host.counts.readText, 0, "unchanged notes and canvases are not read again");
		assert.equal(alice.host.counts.readBinary, 0, "nor are images");
		assert.ok(alice.host.counts.listFiles >= 2, "but the folder was scanned");
		// the watcher misses three changes
		alice.host.external.write("n3.md", "changed without anybody noticing\n");
		alice.host.external.delete("n4.md");
		alice.host.external.write("fresh.md", "created without anybody noticing\n");
		alice.host.dropEvents();
		await p.clock.advance(61_000);
		await p.settle();
		assert.equal(bob.text("n3.md"), "changed without anybody noticing\n");
		assert.equal(bob.text("n4.md"), null);
		assert.equal(bob.text("fresh.md"), "created without anybody noticing\n");
		assert.deepEqual(sameBytesAll(alice.tree(), bob.tree()), []);
	} finally {
		await p.close();
	}
});

test("names with spaces, emoji and non-Latin letters work end to end", async () => {
	const p = createTestProject();
	try {
		const names = ["Заметка 😀 test (1).md", "Доска/Идеи 2026.canvas", "folder with spaces/файл.md", "attachments/Снимок экрана 1.png"];
		const alice = await p.addUser("alice", {
			role: "owner",
			files: {
				[names[0]]: "# Привет\n",
				[names[1]]: canvasFileText({ nodes: [textNode("n", "карточка")], edges: [] }),
				[names[2]]: "x\n",
				[names[3]]: fakePng(9),
			},
		});
		const bob = await p.addUser("bob", { rootPath: "Общее/Проект" });
		await p.settle();
		for (const name of names) assert.ok(bob.host.has(`Общее/Проект/${name}`), name);
		assert.equal(bob.text(names[0]), "# Привет\n");
		assert.deepEqual(sameBytesAll(new Map([...alice.tree()].filter(([k]) => k !== names[1])), new Map([...bob.tree()].filter(([k]) => k !== names[1]))), []);
	} finally {
		await p.close();
	}
});
