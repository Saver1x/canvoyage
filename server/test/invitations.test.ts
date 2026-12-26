import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeProject, pngBytes, putBlob } from "./helpers/fixtures.ts";
import { ManualClock, startTestServer, type TestServer } from "./helpers/server.ts";
import { WsClient } from "./helpers/ws-client.ts";

const HOUR = 3_600_000;

describe("direct invitations", () => {
	let ts: TestServer;
	before(async () => {
		ts = await startTestServer();
	});
	after(async () => ts.cleanup());

	it("an owner invites a friend; the friend sees it, accepts and becomes a member with that role", async () => {
		const [owner, friend] = [await ts.login("di-owner"), await ts.login("di-friend")];
		const projectId = await owner.createProject("Shared");
		await owner.befriend(friend);
		const created = await owner.post(`/api/projects/${projectId}/invitations`, { login: "di-friend", role: "editor" });
		assert.equal(created.status, 200);
		const inv = created.json.invitation;
		assert.match(inv.id, /^i_[0-9a-f]{24}$/);
		assert.equal(inv.role, "editor");
		assert.equal(inv.project.id, projectId);
		assert.equal(inv.project.name, "Shared");
		assert.equal(inv.from.login, "di-owner");
		assert.equal(inv.to.login, "di-friend");

		const list = await friend.get("/api/invitations");
		assert.equal(list.status, 200);
		assert.equal(list.json.invitations.length, 1);
		assert.deepEqual(Object.keys(list.json.invitations[0]).sort(), ["createdAt", "from", "id", "project", "role"]);
		assert.equal(list.json.invitations[0].from.login, "di-owner");

		const accepted = await friend.post(`/api/invitations/${inv.id}/accept`);
		assert.equal(accepted.status, 200);
		assert.equal(accepted.json.role, "editor");
		assert.equal(accepted.json.project.id, projectId);
		assert.deepEqual((await friend.get("/api/invitations")).json.invitations, []);
		assert.equal((await friend.get(`/api/projects/${projectId}`)).json.role, "editor");
		assert.equal((await friend.post(`/api/invitations/${inv.id}/accept`)).status, 404, "an invitation is used once");
	});

	it("only the owner can invite, only friends can be invited, and roles are validated", async () => {
		const f = await makeProject(ts);
		const body = (login: string, role: string = "viewer") => ({ login, role });
		const url = `/api/projects/${f.projectId}/invitations`;
		assert.equal((await f.editor.post(url, body(f.friend.user.login))).status, 403);
		const nonFriend = await ts.login("di-nonfriend");
		const refused = await f.owner.post(url, body("di-nonfriend"));
		assert.equal(refused.status, 403);
		assert.equal(refused.json.error.code, "forbidden");
		assert.equal((await f.owner.post(url, body("nobody-here"))).status, 404);
		assert.equal((await f.owner.post(url, body(f.owner.user.login))).status, 400);
		assert.equal((await f.owner.post(url, body(f.friend.user.login, "owner"))).status, 400);
		assert.equal((await f.owner.post(url, body(f.friend.user.login, "admin"))).status, 400);
		assert.equal((await f.owner.post(url, { login: f.friend.user.login })).status, 400);
		await f.owner.befriend(nonFriend);
		assert.equal((await f.owner.post(url, body("di-nonfriend"))).status, 200, "after becoming friends it works");
	});

	it("rejects inviting existing members and updates the role of a pending invitation instead of duplicating it", async () => {
		const f = await makeProject(ts);
		const url = `/api/projects/${f.projectId}/invitations`;
		const existing = await f.owner.post(url, { login: f.editor.user.login, role: "viewer" });
		assert.equal(existing.status, 409, "the editor is already a member");
		const again = await f.owner.post(url, { login: f.friend.user.login, role: "editor" });
		assert.equal(again.status, 200);
		assert.equal(again.json.invitation.id, f.invitationId, "same invitation, new role");
		assert.equal(again.json.invitation.role, "editor");
		const mine = (await f.friend.get("/api/invitations")).json.invitations.filter((i: any) => i.project.id === f.projectId);
		assert.equal(mine.length, 1);
		assert.equal(mine[0].role, "editor");
	});

	it("decline, revoke and cross-user access", async () => {
		const f = await makeProject(ts);
		assert.equal((await f.stranger.post(`/api/invitations/${f.invitationId}/accept`)).status, 404, "somebody else's invitation");
		assert.equal((await f.stranger.post(`/api/invitations/${f.invitationId}/decline`)).status, 404);
		assert.equal((await f.friend.post(`/api/invitations/${f.invitationId}/decline`)).status, 204);
		assert.equal((await f.friend.post(`/api/invitations/${f.invitationId}/decline`)).status, 404);
		assert.equal((await f.friend.get(`/api/projects/${f.projectId}`)).status, 404, "declining does not join");
		const second = await f.owner.post(`/api/projects/${f.projectId}/invitations`, { login: f.friend.user.login, role: "viewer" });
		assert.equal((await f.owner.del(`/api/projects/${f.projectId}/invitations/${second.json.invitation.id}`)).status, 204);
		assert.deepEqual((await f.friend.get("/api/invitations")).json.invitations, []);
		assert.equal((await f.owner.del(`/api/projects/${f.projectId}/invitations/${second.json.invitation.id}`)).status, 404);
		const other = await makeProject(ts);
		assert.equal((await f.owner.del(`/api/projects/${f.projectId}/invitations/${other.invitationId}`)).status, 404, "an invitation of another project");
	});

	it("invitations of a deleted project disappear", async () => {
		const f = await makeProject(ts);
		assert.equal((await f.friend.get("/api/invitations")).json.invitations.length, 1);
		await f.owner.del(`/api/projects/${f.projectId}`);
		assert.deepEqual((await f.friend.get("/api/invitations")).json.invitations, []);
		assert.equal((await f.friend.post(`/api/invitations/${f.invitationId}/accept`)).status, 404);
	});

	it("limits pending invitations", async () => {
		const limited = await startTestServer({ tuning: { maxInvitationsPerProject: 2 } });
		try {
			const owner = await limited.login("lo");
			const projectId = await owner.createProject("L");
			const friends = [await limited.login("lf1"), await limited.login("lf2"), await limited.login("lf3")];
			for (const f of friends) await owner.befriend(f);
			assert.equal((await owner.post(`/api/projects/${projectId}/invitations`, { login: "lf1", role: "viewer" })).status, 200);
			assert.equal((await owner.post(`/api/projects/${projectId}/invitations`, { login: "lf2", role: "viewer" })).status, 200);
			assert.equal((await owner.post(`/api/projects/${projectId}/invitations`, { login: "lf3", role: "viewer" })).status, 409);
			assert.equal((await owner.post(`/api/projects/${projectId}/invitations`, { login: "lf1", role: "editor" })).status, 200, "updating an existing one is fine");
		} finally {
			await limited.cleanup();
		}
	});
});

describe("link invitations", () => {
	let ts: TestServer;
	const clock = new ManualClock();
	before(async () => {
		ts = await startTestServer({ clock, publicUrl: "https://ct.example.org" });
	});
	after(async () => ts.cleanup());

	it("creates links with the documented fields and defaults", async () => {
		const owner = await ts.login("lk-owner");
		const projectId = await owner.createProject("Links");
		const r = await owner.post(`/api/projects/${projectId}/links`, { role: "editor" });
		assert.equal(r.status, 200);
		const link = r.json.link;
		assert.deepEqual(Object.keys(link).sort(), ["code", "deepLink", "expiresAt", "guestAllowed", "maxUses", "role", "url", "uses"]);
		assert.match(link.code, /^[A-Za-z0-9]{16}$/);
		assert.equal(link.role, "editor");
		assert.equal(link.maxUses, 10);
		assert.equal(link.uses, 0);
		assert.equal(link.guestAllowed, false);
		assert.equal(link.expiresAt, clock.now() + 168 * HOUR);
		assert.equal(link.url, `https://ct.example.org/join/${link.code}`);
		assert.equal(link.deepLink, `obsidian://canvoyage?op=join&server=${encodeURIComponent("https://ct.example.org")}&code=${link.code}`);
		assert.ok(!link.deepLink.includes("action="), "the query parameter is `op`, not `action`");
		const custom = await owner.post(`/api/projects/${projectId}/links`, { role: "viewer", ttlHours: 1, maxUses: 100, guestAllowed: true });
		assert.equal(custom.json.link.expiresAt, clock.now() + HOUR);
		assert.equal(custom.json.link.maxUses, 100);
		assert.equal(custom.json.link.guestAllowed, true);
	});

	it("validates link options", async () => {
		const owner = await ts.login("lk-owner2");
		const projectId = await owner.createProject("V");
		const url = `/api/projects/${projectId}/links`;
		for (const bad of [{}, { role: "owner" }, { role: "x" }, { role: "editor", ttlHours: 0 }, { role: "editor", ttlHours: 169 }, { role: "editor", ttlHours: 1.5 }, { role: "editor", maxUses: 0 }, { role: "editor", maxUses: 101 }, { role: "editor", guestAllowed: "yes" }]) {
			assert.equal((await owner.post(url, bad)).status, 400, JSON.stringify(bad));
		}
		assert.equal((await owner.post(url, { role: "editor", ttlHours: 168, maxUses: 1 })).status, 200);
	});

	it("codes are random: no duplicates, no pattern", async () => {
		const owner = await ts.login("lk-owner3");
		const projectId = await owner.createProject("Codes");
		const roomy = await startTestServer({ tuning: { maxLinksPerProject: 500 } });
		try {
			const o = await roomy.login("codes-owner");
			const pid = await o.createProject("Codes");
			const seen = new Set<string>();
			for (let i = 0; i < 150; i++) {
				const r = await o.post(`/api/projects/${pid}/links`, { role: "viewer" });
				assert.match(r.json.link.code, /^[A-Za-z0-9]{16}$/);
				seen.add(r.json.link.code);
			}
			assert.equal(seen.size, 150);
			const chars = new Set([...seen].join(""));
			assert.ok(chars.size > 40, `uses the whole alphabet (${chars.size} distinct characters)`);
		} finally {
			await roomy.cleanup();
		}
		assert.equal(projectId.length > 0, true);
	});

	it("the public lookup describes the invitation without revealing more", async () => {
		const owner = await ts.login("lk-owner4");
		const projectId = await owner.createProject("Public Name");
		const link = (await owner.post(`/api/projects/${projectId}/links`, { role: "viewer", guestAllowed: true, ttlHours: 2 })).json.link;
		const info = await ts.api.get(`/api/links/${link.code}`);
		assert.equal(info.status, 200);
		assert.deepEqual(info.json, { projectName: "Public Name", ownerLogin: "lk-owner4", role: "viewer", guestAllowed: true, expiresAt: link.expiresAt });
		for (const bad of ["short", "x".repeat(16), "abc/../def" + "0".repeat(6), "A".repeat(17)]) {
			assert.equal((await ts.api.get(`/api/links/${encodeURIComponent(bad)}`)).status, 404, bad);
		}
	});

	it("accepting adds the member with the link's role; joining twice costs one use", async () => {
		const owner = await ts.login("lk-owner5");
		const projectId = await owner.createProject("Join me");
		const link = (await owner.post(`/api/projects/${projectId}/links`, { role: "editor", maxUses: 2 })).json.link;
		const joiner = await ts.login("lk-joiner");
		const r = await joiner.post(`/api/links/${link.code}/accept`);
		assert.equal(r.status, 200);
		assert.equal(r.json.role, "editor");
		assert.equal(r.json.project.id, projectId);
		assert.equal((await joiner.post(`/api/links/${link.code}/accept`)).status, 200, "idempotent for a member");
		const used = (await owner.get(`/api/projects/${projectId}`)).json.links.find((l: any) => l.code === link.code);
		assert.equal(used.uses, 1);
		assert.equal((await ts.api.post(`/api/links/${link.code}/accept`)).status, 401, "needs a session");
	});

	it("a member keeps a higher role when they follow a link with a lower one", async () => {
		const owner = await ts.login("lk-owner6");
		const projectId = await owner.createProject("Roles");
		const editor = await ts.login("lk-editor6");
		await owner.addMember(projectId, editor, "editor");
		const link = (await owner.post(`/api/projects/${projectId}/links`, { role: "viewer" })).json.link;
		const r = await editor.post(`/api/links/${link.code}/accept`);
		assert.equal(r.json.role, "editor");
		assert.equal((await editor.get(`/api/projects/${projectId}`)).json.role, "editor");
		const own = await owner.post(`/api/links/${link.code}/accept`);
		assert.equal(own.json.role, "owner");
	});

	it("stops at maxUses with 410 expired", async () => {
		const owner = await ts.login("lk-owner7");
		const projectId = await owner.createProject("Limited");
		const link = (await owner.post(`/api/projects/${projectId}/links`, { role: "viewer", maxUses: 2 })).json.link;
		for (const name of ["lk-u1", "lk-u2"]) assert.equal((await (await ts.login(name)).post(`/api/links/${link.code}/accept`)).status, 200);
		const late = await (await ts.login("lk-u3")).post(`/api/links/${link.code}/accept`);
		assert.equal(late.status, 410);
		assert.equal(late.json.error.code, "expired");
		assert.equal((await ts.api.get(`/api/links/${link.code}`)).status, 410);
	});

	it("expires after its time to live", async () => {
		const owner = await ts.login("lk-owner8");
		const projectId = await owner.createProject("Short");
		const link = (await owner.post(`/api/projects/${projectId}/links`, { role: "viewer", ttlHours: 1, guestAllowed: true })).json.link;
		const joiner = await ts.login("lk-late");
		clock.advance(HOUR - 1000);
		assert.equal((await ts.api.get(`/api/links/${link.code}`)).status, 200);
		clock.advance(2000);
		const gone = await ts.api.get(`/api/links/${link.code}`);
		assert.equal(gone.status, 410);
		assert.equal(gone.json.error.code, "expired");
		assert.equal((await joiner.post(`/api/links/${link.code}/accept`)).status, 410);
		assert.equal((await ts.api.post("/api/auth/guest", { code: link.code, name: "Late" })).status, 410);
		assert.equal((await ts.api.get(`/join/${link.code}`)).status, 410);
		assert.equal((await owner.get(`/api/projects/${projectId}`)).json.links.length, 0, "expired links are not listed");
	});

	it("can be revoked by the owner", async () => {
		const owner = await ts.login("lk-owner9");
		const projectId = await owner.createProject("Revoke");
		const link = (await owner.post(`/api/projects/${projectId}/links`, { role: "viewer", guestAllowed: true })).json.link;
		assert.equal((await owner.del(`/api/projects/${projectId}/links/${link.code}`)).status, 204);
		assert.equal((await ts.api.get(`/api/links/${link.code}`)).status, 404);
		assert.equal((await (await ts.login("lk-too-late")).post(`/api/links/${link.code}/accept`)).status, 404);
		assert.equal((await ts.api.post("/api/auth/guest", { code: link.code, name: "G" })).status, 404);
		assert.equal((await owner.del(`/api/projects/${projectId}/links/${link.code}`)).status, 404, "twice");
		const other = await makeProject(ts);
		assert.equal((await owner.del(`/api/projects/${projectId}/links/${other.linkCode}`)).status, 404, "a code of another project");
	});

	it("limits the number of active links per project", async () => {
		const limited = await startTestServer({ tuning: { maxLinksPerProject: 3 } });
		try {
			const owner = await limited.login("ll");
			const projectId = await owner.createProject("L");
			for (let i = 0; i < 3; i++) assert.equal((await owner.post(`/api/projects/${projectId}/links`, { role: "viewer" })).status, 200);
			assert.equal((await owner.post(`/api/projects/${projectId}/links`, { role: "viewer" })).status, 409);
		} finally {
			await limited.cleanup();
		}
	});
});

describe("guests", () => {
	let ts: TestServer;
	const clock = new ManualClock();
	before(async () => {
		ts = await startTestServer({ clock });
	});
	after(async () => ts.cleanup());

	it("need a link that allows guests", async () => {
		const owner = await ts.login("g-owner");
		const projectId = await owner.createProject("G");
		const closed = (await owner.post(`/api/projects/${projectId}/links`, { role: "viewer" })).json.link;
		const r = await ts.api.post("/api/auth/guest", { code: closed.code, name: "Visitor" });
		assert.equal(r.status, 403);
		assert.equal(r.json.error.code, "forbidden");
		assert.equal((await ts.api.post("/api/auth/guest", { code: "0".repeat(16), name: "Visitor" })).status, 404);
		assert.equal((await ts.api.post("/api/auth/guest", { code: closed.code })).status, 400);
		assert.equal((await ts.api.post("/api/auth/guest", { name: "x" })).status, 400);
		assert.equal((await ts.api.post("/api/auth/guest", { code: closed.code, name: "\u0000" })).status, 400);
	});

	it("get a token bound to the project, with the link's role and a lifetime that ends with the link", async () => {
		const owner = await ts.login("g-owner2");
		const projectId = await owner.createProject("Bound");
		const link = (await owner.post(`/api/projects/${projectId}/links`, { role: "editor", guestAllowed: true, ttlHours: 5 })).json.link;
		const r = await ts.api.post("/api/auth/guest", { code: link.code, name: "  Visiting   Vera " });
		assert.equal(r.status, 200);
		assert.deepEqual(Object.keys(r.json).sort(), ["project", "role", "token", "user"]);
		assert.equal(r.json.role, "editor");
		assert.equal(r.json.project.id, projectId);
		assert.equal(r.json.user.name, "Visiting Vera");
		assert.equal(r.json.user.guest, true);
		assert.match(r.json.user.id, /^guest:[0-9a-f-]{36}$/);
		assert.match(r.json.user.login, /^guest-[0-9a-f]{12}$/);
		const claims = JSON.parse(Buffer.from(r.json.token.split(".")[1], "base64url").toString());
		assert.equal(claims.gp, projectId);
		assert.equal(claims.exp, Math.floor(link.expiresAt / 1000), "expires with the link");
		// Works inside the project ...
		const token = r.json.token;
		assert.equal((await ts.api.get(`/api/projects/${projectId}`, token)).json.role, "editor");
		assert.equal((await ts.api.get("/api/me", token)).json.user.guest, true);
		// ... and nowhere else.
		const other = await (await ts.login("g-other")).createProject("Other");
		assert.equal((await ts.api.get(`/api/projects/${other}`, token)).status, 404);
		assert.equal((await ts.api.post("/api/projects", { name: "x" }, token)).status, 403);
		assert.equal((await ts.api.get("/api/friends", token)).status, 403);
		const members = (await owner.get(`/api/projects/${projectId}`)).json.members;
		assert.ok(members.some((m: any) => m.user.guest === true && m.role === "editor"), "the guest shows up as a member");
		// Expires with the link.
		clock.advance(5 * HOUR + 1000);
		const late = await ts.api.get(`/api/projects/${projectId}`, token);
		assert.equal(late.status, 401);
	});

	it("each guest uses one use of the link", async () => {
		const owner = await ts.login("g-owner3");
		const projectId = await owner.createProject("Uses");
		const link = (await owner.post(`/api/projects/${projectId}/links`, { role: "viewer", guestAllowed: true, maxUses: 2 })).json.link;
		assert.equal((await ts.api.post("/api/auth/guest", { code: link.code, name: "One" })).status, 200);
		assert.equal((await ts.api.post("/api/auth/guest", { code: link.code, name: "Two" })).status, 200);
		const third = await ts.api.post("/api/auth/guest", { code: link.code, name: "Three" });
		assert.equal(third.status, 410);
		assert.equal((await owner.get(`/api/projects/${projectId}`)).json.members.filter((m: any) => m.user.guest).length, 2);
	});

	it("can work with attachments and history inside their role, and a viewer guest cannot write", async () => {
		const owner = await ts.login("g-owner4");
		const projectId = await owner.createProject("Guest work");
		const edit = (await owner.post(`/api/projects/${projectId}/links`, { role: "editor", guestAllowed: true })).json.link;
		const view = (await owner.post(`/api/projects/${projectId}/links`, { role: "viewer", guestAllowed: true })).json.link;
		const editor = (await ts.api.post("/api/auth/guest", { code: edit.code, name: "E" })).json.token;
		const viewer = (await ts.api.post("/api/auth/guest", { code: view.code, name: "V" })).json.token;
		const png = pngBytes("guest-upload");
		assert.equal((await putBlob(null, ts.api, projectId, png, "g.png", undefined, editor)).status, 201);
		assert.equal((await putBlob(null, ts.api, projectId, pngBytes("v"), "v.png", undefined, viewer)).status, 403);
		assert.equal((await ts.api.get(`/api/projects/${projectId}/export`, viewer)).status, 200);
	});

	it("a guest can sign out everywhere, and the owner can remove a guest", async () => {
		const owner = await ts.login("g-owner5");
		const projectId = await owner.createProject("Out");
		const link = (await owner.post(`/api/projects/${projectId}/links`, { role: "viewer", guestAllowed: true })).json.link;
		const g1 = (await ts.api.post("/api/auth/guest", { code: link.code, name: "G1" })).json;
		const g2 = (await ts.api.post("/api/auth/guest", { code: link.code, name: "G2" })).json;
		assert.equal((await ts.api.post("/api/auth/logout-all", {}, g1.token)).status, 204);
		assert.equal((await ts.api.get("/api/me", g1.token)).status, 401);
		assert.equal((await owner.del(`/api/projects/${projectId}/members/${g2.user.login}`)).status, 204);
		assert.equal((await ts.api.get(`/api/projects/${projectId}`, g2.token)).status, 404);
	});

	it("a guest cannot be promoted to a role the owner did not grant, and its role can be changed live", async () => {
		const owner = await ts.login("g-owner6");
		const projectId = await owner.createProject("Roles");
		const link = (await owner.post(`/api/projects/${projectId}/links`, { role: "editor", guestAllowed: true })).json.link;
		const g = (await ts.api.post("/api/auth/guest", { code: link.code, name: "G" })).json;
		const socket = await WsClient.open(ts.srv.wsUrl, g.token, projectId);
		try {
			assert.equal(socket.hello.role, "editor");
			assert.equal((await owner.patch(`/api/projects/${projectId}/members/${g.user.login}`, { role: "viewer" })).status, 204);
			const pushed = await socket.waitForControl("role");
			assert.equal(pushed.role, "viewer");
			assert.equal((await ts.api.get(`/api/projects/${projectId}`, g.token)).json.role, "viewer");
		} finally {
			await socket.close();
		}
	});
});

describe("join page", () => {
	let ts: TestServer;
	const clock = new ManualClock();
	before(async () => {
		ts = await startTestServer({ clock, publicUrl: "https://ct.example.org" });
	});
	after(async () => ts.cleanup());

	it("shows the project, the deep link button and three steps, Russian first and English second", async () => {
		const owner = await ts.login("jp-owner");
		const projectId = await owner.createProject("Доска идей");
		const link = (await owner.post(`/api/projects/${projectId}/links`, { role: "editor" })).json.link;
		const page = await ts.api.get(`/join/${link.code}`);
		assert.equal(page.status, 200);
		assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
		const html = page.text;
		assert.ok(html.includes("Доска идей"));
		assert.ok(html.includes("Открыть в Obsidian") && html.includes("Open in Obsidian"));
		assert.ok(html.indexOf("Открыть в Obsidian") < html.indexOf("Open in Obsidian"), "Russian comes first");
		assert.equal((html.match(/<li>/g) ?? []).length, 3, "three short steps");
		const href = /<a class="btn" href="([^"]+)"/.exec(html)?.[1] ?? "";
		assert.equal(href.replaceAll("&amp;", "&"), link.deepLink);
		assert.ok(href.includes("op=join") && !href.includes("action="));
		assert.ok(html.includes(`https://ct.example.org/join/${link.code}`));
		assert.ok(html.includes("jp-owner"));
	});

	it("escapes everything it prints and sends a strict content security policy", async () => {
		const owner = await ts.login("jp-owner2");
		const name = `<img src=x onerror=alert(1)>"'&</title><script>alert(2)</script>`;
		const projectId = await owner.createProject(name);
		const link = (await owner.post(`/api/projects/${projectId}/links`, { role: "viewer" })).json.link;
		const page = await ts.api.get(`/join/${link.code}`);
		assert.equal(page.status, 200);
		assert.ok(!page.text.includes("<script>alert(2)"), "no raw script from the project name");
		assert.ok(!page.text.includes("<img src=x"), "no raw tag from the project name");
		assert.ok(page.text.includes("&lt;script&gt;alert(2)&lt;/script&gt;"));
		const csp = page.headers.get("content-security-policy") ?? "";
		assert.match(csp, /default-src 'none'/);
		assert.match(csp, /frame-ancestors 'none'/);
		assert.ok(!/unsafe-inline|unsafe-eval/.test(csp));
		assert.equal(page.headers.get("x-content-type-options"), "nosniff");
		assert.equal(page.headers.get("referrer-policy"), "no-referrer");
		assert.equal(page.headers.get("cache-control"), "no-store");
		const nonce = /style nonce="([^"]+)"/.exec(page.text)?.[1];
		assert.ok(nonce && csp.includes(`'nonce-${nonce}'`));
	});

	it("explains unknown, expired and used-up links in both languages", async () => {
		const owner = await ts.login("jp-owner3");
		const projectId = await owner.createProject("Gone");
		const unknown = await ts.api.get(`/join/${"Z".repeat(16)}`);
		assert.equal(unknown.status, 404);
		assert.ok(unknown.text.includes("Приглашение не найдено") && unknown.text.includes("not found"));
		assert.equal((await ts.api.get("/join/short")).status, 404);
		assert.equal((await ts.api.get("/join/%3Cscript%3E")).status, 404);
		const link = (await owner.post(`/api/projects/${projectId}/links`, { role: "viewer", maxUses: 1 })).json.link;
		await (await ts.login("jp-user")).post(`/api/links/${link.code}/accept`);
		const used = await ts.api.get(`/join/${link.code}`);
		assert.equal(used.status, 410);
		assert.ok(used.text.includes("использовано") && used.text.includes("used"));
		const timed = (await owner.post(`/api/projects/${projectId}/links`, { role: "viewer", ttlHours: 1 })).json.link;
		clock.advance(2 * HOUR);
		const expired = await ts.api.get(`/join/${timed.code}`);
		assert.equal(expired.status, 410);
		assert.ok(expired.text.includes("истёк") && expired.text.includes("expired"));
	});
});
