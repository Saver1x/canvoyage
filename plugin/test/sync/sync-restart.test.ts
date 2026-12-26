import { test } from "node:test";
import assert from "node:assert/strict";
import { canvasFileText, createTestProject, fakePng, sameBytesAll, textNode } from "../../src/core/testing/harness.ts";
import type { TestProject, TestUser } from "../../src/core/testing/harness.ts";

async function trio(files: Record<string, string | Uint8Array>): Promise<{ p: TestProject; alice: TestUser; bob: TestUser }> {
	const p = createTestProject();
	const alice = await p.addUser("alice", { role: "owner", files });
	const bob = await p.addUser("bob");
	await p.settle();
	return { p, alice, bob };
}

async function closeBob(bob: TestUser): Promise<void> {
	await bob.stop();
	await bob.conn.stop();
}

test("while a client is closed: a remote delete removes an untouched file and spares an edited one", async () => {
	const { p, alice, bob } = await trio({ "keep.md": "keep\n", "gone.md": "gone\n", "edited.md": "edited\n", "pic.png": fakePng(1) });
	try {
		await closeBob(bob);
		bob.host.external.write("edited.md", "edited locally while closed\n");
		for (const name of ["gone.md", "edited.md", "pic.png"]) alice.host.external.delete(name);
		await p.settle();
		await bob.restart();
		await p.settle();
		assert.equal(bob.text("gone.md"), null, "unmodified, deleted elsewhere: removed");
		assert.equal(bob.bytes("pic.png"), null);
		assert.ok(bob.host.trashed.some((t) => t.path === "gone.md"), "recoverably");
		assert.equal(bob.text("edited.md"), "edited locally while closed\n", "modified: kept");
		assert.equal(alice.text("edited.md"), "edited locally while closed\n", "and restored for the deleter");
		assert.equal(bob.text("keep.md"), "keep\n");
		assert.deepEqual(sameBytesAll(alice.tree(), bob.tree()), []);
	} finally {
		await p.close();
	}
});

test("while a client is closed: a remote rename moves the file, a local rename is recognised by content", async () => {
	const { p, alice, bob } = await trio({ "a.md": "alpha content\n", "b.md": "beta content\n", "c.png": fakePng(2), "d.canvas": canvasFileText({ nodes: [textNode("t", "board")], edges: [] }) });
	try {
		await closeBob(bob);
		alice.host.external.rename("a.md", "moved/a-renamed.md");
		bob.host.external.rename("b.md", "renamed-by-bob/b2.md");
		bob.host.external.rename("c.png", "img/c-renamed.png");
		bob.host.external.rename("d.canvas", "boards/d2.canvas");
		await p.settle();
		await bob.restart();
		await p.settle();
		for (const user of [alice, bob]) {
			assert.equal(user.text("a.md"), null, `${user.name}: old name gone`);
			assert.equal(user.text("moved/a-renamed.md"), "alpha content\n");
			assert.equal(user.text("renamed-by-bob/b2.md"), "beta content\n");
			assert.ok(user.bytes("img/c-renamed.png"));
			assert.ok(user.text("boards/d2.canvas")?.includes('"board"'));
		}
		assert.equal(alice.sync.index.list().length, 4, "renames, not delete-and-create");
		assert.equal(alice.sync.index.trash().length, 0);
		assert.deepEqual(sameBytesAll(alice.tree(), bob.tree()), []);
	} finally {
		await p.close();
	}
});

test("while a client is closed: a local delete is published, a local edit and a new file too", async () => {
	const { p, alice, bob } = await trio({ "a.md": "a\n", "b.md": "b\n", "c.md": "c\n" });
	try {
		await closeBob(bob);
		bob.host.external.delete("a.md");
		bob.host.external.write("b.md", "b edited\n");
		bob.host.seed("new.md", "brand new\n");
		await p.settle();
		await bob.restart();
		await p.settle();
		assert.equal(alice.text("a.md"), null);
		assert.equal(alice.text("b.md"), "b edited\n");
		assert.equal(alice.text("new.md"), "brand new\n");
		assert.equal(alice.text("c.md"), "c\n");
		assert.equal(alice.sync.index.trash().length, 1);
	} finally {
		await p.close();
	}
});

test("an emptied project folder is restored, not deleted for everybody (mass-deletion guard)", async () => {
	const files: Record<string, string> = {};
	for (let i = 0; i < 30; i++) files[`n${i}.md`] = `note ${i}\n`;
	const { p, alice, bob } = await trio(files);
	try {
		await closeBob(bob);
		for (let i = 0; i < 30; i++) bob.host.external.delete(`n${i}.md`);
		await p.settle();
		await bob.restart();
		await p.settle();
		assert.equal(alice.sync.index.list().length, 30, "nothing was deleted for the others");
		assert.equal(bob.host.files().filter((f) => f.endsWith(".md")).length, 30, "the folder was filled again");
		assert.ok(bob.sync.issues().some((i) => /missing from the project folder/.test(i.message)));
		assert.deepEqual(sameBytesAll(alice.tree(), bob.tree()), []);
		// deleting them while the app runs is a deliberate act and is published
		for (let i = 0; i < 30; i++) bob.host.external.delete(`n${i}.md`);
		await p.settle();
		assert.equal(alice.sync.index.list().length, 0);
	} finally {
		await p.close();
	}
});

test("start twice, stop twice and use after stop are harmless", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "n.md": "x\n" } });
		await alice.sync.start();
		await p.settle();
		await alice.sync.stop();
		await alice.sync.stop();
		await alice.sync.syncNow();
		alice.host.external.write("n.md", "after stop\n");
		await p.clock.advance(125_000);
		assert.equal(alice.sync.state, "stopped");
		assert.equal(alice.sync.markdown("n.md") !== undefined, true);
		assert.equal(alice.sync.index.list().length, 1);
		assert.deepEqual(alice.log.of("error"), []);
	} finally {
		await p.close();
	}
});

test("temporary host failures are retried and reported, a folder that cannot be listed is not treated as empty", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "a.md": "a\n", "b.md": "b\n" } });
		const bob = await p.addUser("bob");
		await p.settle();
		bob.host.injectFailure("writeText", { path: "c.md", times: 2 });
		alice.host.external.write("c.md", "c\n");
		await p.settle();
		assert.equal(bob.text("c.md"), "c\n", "retried with backoff until the disk accepted it");
		assert.ok(bob.sync.issues().some((i) => /Could not sync c.md/.test(i.message)));
		// listing fails during a rescan: nothing is deleted, an issue is raised, the next rescan works
		bob.host.injectFailure("listFiles", { times: 1 });
		await p.clock.advance(61_000);
		await p.settle();
		assert.ok(bob.sync.issues().some((i) => /project folder could not be read/.test(i.message)));
		assert.equal(bob.sync.index.list().length, 3);
		assert.equal(alice.sync.index.list().length, 3);
		bob.host.external.write("d.md", "d\n");
		await p.clock.advance(61_000);
		await p.settle();
		assert.equal(alice.text("d.md"), "d\n");
		// a read error on one file does not stop the others
		bob.host.injectFailure("readText", { path: "a.md", times: 1 });
		bob.host.external.write("a.md", "a changed\n");
		bob.host.external.write("b.md", "b changed\n");
		await p.settle();
		assert.equal(alice.text("b.md"), "b changed\n");
		assert.equal(alice.text("a.md"), "a changed\n", "the failed file was retried");
	} finally {
		await p.close();
	}
});
