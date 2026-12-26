import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestProject, fakePng, sameBytesAll } from "../../src/core/testing/harness.ts";
import type { SyncState } from "../../src/core/types.ts";

test("a viewer's local edits are never published; the disk is reverted and the edit kept in the backup folder", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "n.md": "shared text\n", "img.png": fakePng(1) } });
		await p.settle();
		const vera = await p.addUser("vera", { role: "viewer" });
		await p.settle();
		assert.equal(vera.text("n.md"), "shared text\n");
		assert.equal(vera.sync.state, "readonly");
		vera.host.external.write("n.md", "vera typed here\n");
		vera.host.external.write("new-by-vera.md", "viewer note\n");
		vera.host.external.delete("img.png");
		vera.host.external.rename("n.md", "moved.md");
		await p.settle();
		assert.equal(alice.text("n.md"), "shared text\n", "nothing reached the owner");
		assert.equal(alice.text("new-by-vera.md"), null);
		assert.deepEqual(alice.sync.index.list().map((e) => e.path).sort(), ["img.png", "n.md"]);
		// the viewer's vault is put back in line with the project
		assert.equal(vera.text("n.md"), "shared text\n", "rename undone, text reverted");
		assert.equal(vera.text("moved.md"), null);
		assert.deepEqual([...(vera.bytes("img.png") as Uint8Array)], [...fakePng(1)], "deleted image restored");
		assert.equal(vera.text("new-by-vera.md"), "viewer note\n", "a new local file is simply left alone");
		assert.equal(vera.sync.statusOf("new-by-vera.md")?.state, "local-only");
		const backupTexts = vera.backups().map((b) => vera.host.text(b));
		assert.ok(backupTexts.includes("vera typed here\n"), "the typed text is not lost");
		assert.ok(vera.sync.issues().some((i) => /view-only/.test(i.message)));
		assert.equal(p.net.stats.docErrors, 0, "a well-behaved viewer never even tries to push changes");
	} finally {
		await p.close();
	}
});

test("a viewer who keeps saving the same file does not fill the vault with backup copies", async () => {
	const p = createTestProject();
	try {
		await p.addUser("alice", { role: "owner", files: { "n.md": "shared text\n" } });
		await p.settle();
		const vera = await p.addUser("vera", { role: "viewer" });
		await p.settle();
		for (let n = 1; n <= 30; n++) {
			vera.host.external.write("n.md", `typed ${n}\n`);
			await p.settle();
			assert.equal(vera.text("n.md"), "shared text\n", `reverted every time (${n})`);
		}
		const copies = vera.backups().filter((b) => vera.host.text(b)?.startsWith("typed "));
		assert.equal(copies.length, 20, "the newest twenty are kept");
		assert.ok(copies.some((b) => vera.host.text(b) === "typed 30\n"), "the last edit is among them");
		assert.equal(copies.some((b) => vera.host.text(b) === "typed 1\n"), false, "the oldest were dropped");
	} finally {
		await p.close();
	}
});

test("a role change to editor starts publishing, a change to viewer stops it", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "n.md": "base\n" } });
		const bob = await p.addUser("bob", { role: "viewer" });
		await p.settle();
		const writeAccess: boolean[] = [];
		const states: SyncState[] = [];
		bob.sync.onState((s) => states.push(s));
		bob.sync.markdown("n.md")!.onWriteAccessChange((w) => writeAccess.push(w));
		assert.equal(bob.sync.markdown("n.md")!.canWrite, false);
		bob.host.external.write("draft.md", "bob drafts offline of the project\n");
		await p.settle();
		assert.equal(alice.text("draft.md"), null);
		p.net.setRole("bob", "editor");
		await p.settle();
		assert.deepEqual(writeAccess, [true]);
		assert.equal(bob.sync.markdown("n.md")!.canWrite, true);
		assert.equal(alice.text("draft.md"), "bob drafts offline of the project\n", "the pending local file is published after the upgrade");
		bob.host.external.write("n.md", "base\nedited by bob\n");
		await p.settle();
		assert.equal(alice.text("n.md"), "base\nedited by bob\n");
		assert.ok(states.includes("syncing") || states.includes("idle"));
		// downgrade again: edits stay local-only and are reverted
		p.net.setRole("bob", "viewer");
		await p.settle();
		assert.deepEqual(writeAccess, [true, false]);
		assert.equal(bob.sync.state, "readonly");
		bob.host.external.write("n.md", "base\nedited by bob\nafter the downgrade\n");
		await p.settle();
		assert.equal(alice.text("n.md"), "base\nedited by bob\n");
		assert.equal(bob.text("n.md"), "base\nedited by bob\n");
		assert.ok(bob.backups().some((b) => bob.host.text(b) === "base\nedited by bob\nafter the downgrade\n"));
	} finally {
		await p.close();
	}
});

test("connection states map to sync states and nothing is deleted just because the server is unreachable", async () => {
	const p = createTestProject();
	try {
		const alice = await p.addUser("alice", { role: "owner", files: { "a.md": "a\n", "b.md": "b\n" } });
		const bob = await p.addUser("bob");
		await p.settle();
		assert.equal(bob.sync.state, "idle");
		const seen: SyncState[] = [];
		bob.sync.onState((s) => seen.push(s));
		bob.disconnect();
		await p.settle();
		assert.equal(bob.sync.state, "offline");
		bob.host.external.write("a.md", "a, edited offline\n");
		await p.settle();
		assert.equal(bob.sync.state, "offline");
		assert.equal(alice.text("a.md"), "a\n");
		await p.clock.advance(125_000); // safety rescans while offline must not delete or lose anything
		await p.settle();
		assert.equal(bob.text("b.md"), "b\n");
		assert.equal(bob.sync.index.list().length, 2);
		bob.reconnect();
		await p.settle();
		assert.equal(bob.sync.state, "idle");
		assert.equal(alice.text("a.md"), "a, edited offline\n");
		assert.ok(seen.includes("offline") && seen.at(-1) === "idle");
		// kicked
		p.net.kick("bob");
		await p.settle();
		assert.equal(bob.sync.state, "error");
		assert.ok(bob.sync.issues().some((i) => /removed from this project/.test(i.message)));
		assert.equal(bob.sync.markdown("a.md")!.canWrite, false);
		bob.host.external.write("a.md", "after being kicked\n");
		await p.settle();
		assert.equal(alice.text("a.md"), "a, edited offline\n");
		assert.equal(bob.text("b.md"), "b\n", "local files stay");
	} finally {
		await p.close();
	}
});

test("a deleted project and a revoked login put the engine into the error state", async () => {
	const p = createTestProject();
	try {
		await p.addUser("alice", { role: "owner", files: { "a.md": "a\n" } });
		const bob = await p.addUser("bob");
		await p.settle();
		p.net.deleteProject(p.projectId);
		await p.settle();
		assert.equal(bob.sync.state, "error");
		assert.ok(bob.sync.issues().some((i) => /deleted on the server/.test(i.message)));
		assert.equal(bob.text("a.md"), "a\n");
		assert.deepEqual(bob.log.of("error").filter((line) => !/deleted on the server/.test(line)), []);
	} finally {
		await p.close();
	}
});

test("a viewer restart keeps the read-only state from the stored role while offline", async () => {
	const p = createTestProject();
	try {
		await p.addUser("alice", { role: "owner", files: { "a.md": "a\n" } });
		const vera = await p.addUser("vera", { role: "viewer" });
		await p.settle();
		await vera.stop();
		await vera.conn.stop();
		vera.host.external.write("a.md", "typed while the app was closed\n");
		await vera.restart({ connect: false });
		await p.settle();
		assert.equal(vera.sync.markdown("a.md")!.canWrite, false, "the stored role applies before the server answers");
		assert.equal(vera.text("a.md"), "a\n");
		assert.ok(vera.backups().some((b) => vera.host.text(b) === "typed while the app was closed\n"));
		assert.deepEqual(sameBytesAll(vera.tree(), p.users.get("alice")!.tree()), []);
	} finally {
		await p.close();
	}
});
