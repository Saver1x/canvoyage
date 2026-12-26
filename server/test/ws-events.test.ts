import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeProject, type ProjectFixture } from "./helpers/fixtures.ts";
import { startTestServer, type TestServer } from "./helpers/server.ts";
import { WsClient } from "./helpers/ws-client.ts";

const settle = (ms = 150): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("live pushes to connected clients", () => {
	let ts: TestServer;
	before(async () => {
		ts = await startTestServer({ tuning: { onlineDebounceMs: 80 } });
	});
	after(async () => ts.cleanup());

	const open = (f: ProjectFixture, who: "owner" | "editor" | "viewer" | "guest" | "friend"): Promise<WsClient & { hello: any }> =>
		WsClient.open(ts.srv.wsUrl, f[who].token, f.projectId);

	it("a role change is pushed; the socket stays open and write access follows the new role", async () => {
		const f = await makeProject(ts);
		const [editor, watcher] = [await open(f, "editor"), await open(f, "owner")];
		try {
			const [de, dw] = [await editor.openDoc("role-doc"), await watcher.openDoc("role-doc")];
			de.text.insert(0, "as editor ");
			await watcher.waitUntil(() => (dw.text.toString() === "as editor " ? true : undefined));

			assert.equal((await f.owner.patch(`/api/projects/${f.projectId}/members/${f.editor.user.login}`, { role: "viewer" })).status, 204);
			assert.equal((await editor.waitForControl("role")).role, "viewer");
			assert.equal(editor.closed, null, "viewer sockets are not closed");
			de.text.insert(de.text.length, "after demotion");
			assert.equal((await editor.waitForControl("doc-error")).code, "forbidden");
			await settle();
			assert.equal(dw.text.toString(), "as editor ", "the demoted user's edit was dropped");

			assert.equal((await f.owner.patch(`/api/projects/${f.projectId}/members/${f.editor.user.login}`, { role: "editor" })).status, 204);
			assert.equal((await editor.waitForControl("role")).role, "editor");
			// The editor's local doc still holds the refused edit; a fresh one now goes through.
			const fresh = await editor.openDoc("role-doc-2");
			fresh.text.insert(0, "back");
			const other = await watcher.openDoc("role-doc-2");
			await watcher.waitUntil(() => (other.text.toString() === "back" ? true : undefined));
		} finally {
			await Promise.all([editor.close(), watcher.close()]);
		}
	});

	it("ownership transfer pushes both roles", async () => {
		const f = await makeProject(ts);
		const [owner, editor] = [await open(f, "owner"), await open(f, "editor")];
		try {
			assert.equal((await f.owner.post(`/api/projects/${f.projectId}/transfer`, { login: f.editor.user.login })).status, 204);
			assert.equal((await owner.waitForControl("role")).role, "editor");
			assert.equal((await editor.waitForControl("role")).role, "owner");
			assert.equal(owner.closed, null);
			assert.equal(editor.closed, null);
		} finally {
			await Promise.all([owner.close(), editor.close()]);
		}
	});

	it("kicking a member sends `kicked` and closes every socket of theirs with 4403", async () => {
		const f = await makeProject(ts);
		const [one, two, bystander] = [await open(f, "viewer"), await open(f, "viewer"), await open(f, "editor")];
		try {
			assert.equal((await f.owner.del(`/api/projects/${f.projectId}/members/${f.viewer.user.login}`)).status, 204);
			for (const socket of [one, two]) {
				assert.equal((await socket.waitForControl("kicked")).t, "kicked");
				assert.equal((await socket.waitForClose()).code, 4403);
			}
			assert.equal(bystander.closed, null, "others are unaffected");
			const again = await WsClient.connect(ts.srv.wsUrl);
			again.auth(f.viewer.token, f.projectId);
			assert.equal((await again.waitForClose()).code, 4403, "and they cannot come back");
		} finally {
			await bystander.close();
		}
	});

	it("leaving a project closes the member's own sockets as well", async () => {
		const f = await makeProject(ts);
		const phone = await open(f, "editor");
		try {
			assert.equal((await f.editor.post(`/api/projects/${f.projectId}/leave`)).status, 204);
			assert.equal((await phone.waitForClose()).code, 4403);
		} finally {
			await phone.close();
		}
	});

	it("removing a guest disconnects them", async () => {
		const f = await makeProject(ts);
		const guest = await open(f, "guest");
		try {
			await f.owner.del(`/api/projects/${f.projectId}/members/${f.guest.user.login}`);
			assert.equal((await guest.waitForControl("kicked")).t, "kicked");
			assert.equal((await guest.waitForClose()).code, 4403);
		} finally {
			await guest.close();
		}
	});

	it("banning a user sends `banned` and closes their sockets in every project", async () => {
		const [f1, f2] = [await makeProject(ts), await makeProject(ts)];
		const victim = await ts.login("ban-victim");
		await f1.owner.addMember(f1.projectId, victim, "editor");
		await f2.owner.addMember(f2.projectId, victim, "viewer");
		const [s1, s2, innocent] = [
			await WsClient.open(ts.srv.wsUrl, victim.token, f1.projectId),
			await WsClient.open(ts.srv.wsUrl, victim.token, f2.projectId),
			await open(f1, "owner"),
		];
		try {
			const r = await ts.api.call("POST", `/api/admin/users/${encodeURIComponent(victim.user.id)}/ban`, { token: ts.srv.adminToken, body: { banned: true, reason: "test" } });
			assert.equal(r.status, 204);
			for (const socket of [s1, s2]) {
				assert.equal((await socket.waitForControl("banned")).t, "banned");
				assert.equal((await socket.waitForClose()).code, 4403);
			}
			assert.equal(innocent.closed, null);
			const again = await WsClient.connect(ts.srv.wsUrl);
			again.auth(victim.token, f1.projectId);
			assert.equal((await again.waitForClose()).code, 4403);
			assert.equal(again.all("error")[0].code, "banned");
		} finally {
			await innocent.close();
		}
	});

	it("deleting a project sends `project-deleted` and closes everybody with 4404", async () => {
		const f = await makeProject(ts);
		const [owner, editor, guest] = [await open(f, "owner"), await open(f, "editor"), await open(f, "guest")];
		await owner.openDoc("doomed-doc");
		assert.ok(ts.srv.app.docs.peek(f.projectId, "doomed-doc"));
		assert.equal((await f.owner.del(`/api/projects/${f.projectId}`)).status, 204);
		for (const socket of [owner, editor, guest]) {
			assert.equal((await socket.waitForControl("project-deleted")).t, "project-deleted");
			assert.equal((await socket.waitForClose()).code, 4404);
		}
		assert.equal(ts.srv.app.docs.peek(f.projectId, "doomed-doc"), undefined, "its documents are released");
		const again = await WsClient.connect(ts.srv.wsUrl);
		again.auth(f.owner.token, f.projectId);
		assert.equal((await again.waitForClose()).code, 4404);
	});

	it("an operator deleting a project has the same effect", async () => {
		const f = await makeProject(ts);
		const editor = await open(f, "editor");
		const r = await ts.api.call("DELETE", `/api/admin/projects/${f.projectId}`, { token: ts.srv.adminToken });
		assert.equal(r.status, 204);
		assert.equal((await editor.waitForControl("project-deleted")).t, "project-deleted");
		assert.equal((await editor.waitForClose()).code, 4404);
	});

	it("logout-all disconnects the user's sockets with 4401", async () => {
		const f = await makeProject(ts);
		const [mine, theirs] = [await open(f, "editor"), await open(f, "viewer")];
		try {
			assert.equal((await f.editor.post("/api/auth/logout-all")).status, 204);
			assert.equal((await mine.waitForControl("error")).code, "unauthorized");
			assert.equal((await mine.waitForClose()).code, 4401);
			assert.equal(theirs.closed, null);
		} finally {
			await theirs.close();
		}
	});
});

describe("who is online", () => {
	let ts: TestServer;
	before(async () => {
		ts = await startTestServer({ tuning: { onlineDebounceMs: 80 } });
	});
	after(async () => ts.cleanup());

	it("sends the roster to every client after connects and disconnects", async () => {
		const f = await makeProject(ts);
		const owner = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
		try {
			const first = await owner.waitForControl("online");
			assert.deepEqual(first.users.map((u: any) => u.login), [f.owner.user.login]);
			assert.deepEqual(Object.keys(first.users[0]).sort(), ["color", "connections", "id", "login", "name", "role"]);
			assert.equal(first.users[0].role, "owner");
			assert.equal(first.users[0].connections, 1);

			const editor1 = await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId);
			const editor2 = await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId);
			const roster = await owner.waitUntil(() => {
				const msg = [...owner.all("online")].reverse().find((m) => m.users.some((u: any) => u.login === f.editor.user.login && u.connections === 2));
				return msg;
			});
			assert.deepEqual(roster.users.map((u: any) => `${u.login}:${u.role}:${u.connections}`).sort(), [`${f.editor.user.login}:editor:2`, `${f.owner.user.login}:owner:1`].sort());

			await editor1.close();
			await owner.waitUntil(() => [...owner.all("online")].reverse().find((m) => m.users.find((u: any) => u.login === f.editor.user.login)?.connections === 1));
			await editor2.close();
			await owner.waitUntil(() => [...owner.all("online")].reverse().find((m) => m.users.length === 1 && m.users[0].login === f.owner.user.login));
		} finally {
			await owner.close();
		}
	});

	it("batches rapid changes into few messages (debounce)", async () => {
		const f = await makeProject(ts);
		const watcher = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
		await watcher.waitForControl("online");
		const joiners: WsClient[] = [];
		try {
			for (let i = 0; i < 6; i++) joiners.push(await WsClient.open(ts.srv.wsUrl, i % 2 ? f.editor.token : f.viewer.token, f.projectId));
			await settle(400);
			const messages = watcher.all("online");
			assert.ok(messages.length >= 1 && messages.length <= 3, `${messages.length} roster messages for 6 quick connects`);
			const last = messages.at(-1)!;
			assert.equal(last.users.length, 3);
			assert.equal(last.users.reduce((n: number, u: any) => n + u.connections, 0), 7);
		} finally {
			for (const j of joiners) await j.close();
			await watcher.close();
		}
	});

	it("reflects role changes and new names", async () => {
		const f = await makeProject(ts);
		const [owner, editor] = [await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId), await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId)];
		try {
			await owner.waitUntil(() => [...owner.all("online")].reverse().find((m) => m.users.length === 2));
			await f.owner.patch(`/api/projects/${f.projectId}/members/${f.editor.user.login}`, { role: "viewer" });
			await owner.waitUntil(() => [...owner.all("online")].reverse().find((m) => m.users.find((u: any) => u.login === f.editor.user.login)?.role === "viewer"));
			await f.editor.patch("/api/me", { name: "Renamed Editor" });
			await owner.waitUntil(() => [...owner.all("online")].reverse().find((m) => m.users.find((u: any) => u.login === f.editor.user.login)?.name === "Renamed Editor"));
		} finally {
			await Promise.all([owner.close(), editor.close()]);
		}
	});
});
