import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeProject, pngBytes, putBlob } from "./helpers/fixtures.ts";
import { ManualClock, startTestServer, type TestServer } from "./helpers/server.ts";
import { WsClient } from "./helpers/ws-client.ts";

describe("admin API", () => {
	let ts: TestServer;
	const clock = new ManualClock();
	before(async () => {
		ts = await startTestServer({ clock });
	});
	after(async () => ts.cleanup());

	const admin = (method: string, path: string, body?: unknown, token = ts.srv.adminToken) => ts.api.call(method, path, { token, body });

	it("needs the admin token: a missing, wrong, truncated or user token is refused", async () => {
		const user = await ts.login("not-an-admin");
		// Every refusal counts against this address's allowance of failed attempts; time passes between them here.
		const refused = async (method: string, path: string, token: string | null, body?: unknown) => {
			const r = await ts.api.call(method, path, { token, body });
			clock.advance(10_000);
			return r;
		};
		for (const token of [null, "", "wrong", ts.srv.adminToken.slice(0, -1), ts.srv.adminToken + "x", user.token, ts.srv.adminToken.toUpperCase()]) {
			const r = await refused("GET", "/api/admin/stats", token);
			assert.equal(r.status, 401, `token ${String(token).slice(0, 10)}`);
			assert.equal(r.json.error.code, "unauthorized");
		}
		// A token in the URL is never read.
		assert.equal((await refused("GET", `/api/admin/stats?token=${ts.srv.adminToken}`, null)).status, 401);
		for (const [method, path] of [
			["GET", "/api/admin/stats"],
			["GET", "/api/admin/users"],
			["POST", "/api/admin/users/x/ban"],
			["GET", "/api/admin/projects"],
			["DELETE", "/api/admin/projects/p_x"],
			["GET", "/api/admin/audit"],
			["POST", "/api/admin/backup"],
		] as const) {
			assert.equal((await refused(method, path, user.token, method === "POST" ? {} : undefined)).status, 401, `${method} ${path} with a user token`);
		}
		assert.equal((await admin("GET", "/api/admin/stats")).status, 200);
	});

	it("an admin token is not a user token", async () => {
		assert.equal((await ts.api.get("/api/me", ts.srv.adminToken)).status, 401);
		assert.equal((await ts.api.get("/api/projects", ts.srv.adminToken)).status, 401);
	});

	it("repeated wrong tokens lock the address out for a while, even for the right token", async () => {
		const own = await startTestServer({ clock: new ManualClock() });
		try {
			const c = own.options.clock as ManualClock;
			for (let i = 0; i < 10; i++) assert.equal((await own.api.call("GET", "/api/admin/stats", { token: "guess" + i })).status, 401);
			const locked = await own.api.call("GET", "/api/admin/stats", { token: own.srv.adminToken });
			assert.equal(locked.status, 429);
			assert.equal(locked.headers.get("retry-after"), "60");
			c.advance(61_000);
			assert.equal((await own.api.call("GET", "/api/admin/stats", { token: own.srv.adminToken })).status, 200, "it recovers");
		} finally {
			await own.cleanup();
		}
	});

	it("stats: users, guests, projects, who is online, sizes and free disk", async () => {
		const own = await startTestServer({ clock: new ManualClock() });
		try {
			const before = (await own.api.call("GET", "/api/admin/stats", { token: own.srv.adminToken })).json;
			assert.equal(before.users, 0);
			const f = await makeProject(own);
			const socket = await WsClient.open(own.srv.wsUrl, f.owner.token, f.projectId);
			const socket2 = await WsClient.open(own.srv.wsUrl, f.owner.token, f.projectId);
			await socket.openDoc("stats-doc").then((d) => d.text.insert(0, "x".repeat(1000)));
			own.disk.value = 123_456_789;
			await new Promise((r) => setTimeout(r, 100));
			const stats = (await own.api.call("GET", "/api/admin/stats", { token: own.srv.adminToken })).json;
			assert.equal(stats.users, 6, "owner, editor, viewer, stranger, friend, other owner");
			assert.equal(stats.guests, 2);
			assert.equal(stats.projects, 2);
			assert.equal(stats.online, 1, "one person, two connections");
			assert.equal(stats.connections, 2);
			assert.ok(stats.dbBytes > 4096);
			assert.ok(stats.docBytes >= 1000);
			assert.ok(stats.blobBytes > 0);
			assert.equal(stats.freeDiskBytes, 123_456_789);
			assert.equal(typeof stats.uptimeSeconds, "number");
			assert.equal(stats.serverVersion, "0.1.0");
			assert.ok(stats.docsLoaded >= 1);
			assert.deepEqual(Object.keys(stats).sort(), ["blobBytes", "connections", "dbBytes", "docBytes", "docsLoaded", "freeDiskBytes", "guests", "online", "projects", "serverVersion", "uptimeSeconds", "users"]);
			await socket.close();
			await socket2.close();
		} finally {
			await own.cleanup();
		}
	});

	it("lists and searches users, with ban state, and never exposes tokens", async () => {
		const names = ["adm-alice", "adm-albert", "adm-bob"];
		for (const n of names) await ts.login(n);
		const all = (await admin("GET", "/api/admin/users?q=adm-")).json.users;
		assert.deepEqual(all.map((u: any) => u.login), names.slice().sort());
		assert.deepEqual(Object.keys(all[0]).sort(), ["banReason", "banned", "createdAt", "id", "kind", "lastLoginAt", "login", "name", "projects"]);
		assert.deepEqual((await admin("GET", "/api/admin/users?q=ADM-AL")).json.users.map((u: any) => u.login), ["adm-albert", "adm-alice"], "case-insensitive substring");
		assert.deepEqual((await admin("GET", "/api/admin/users?q=%25")).json.users, [], "wildcards are literal");
		assert.deepEqual((await admin("GET", `/api/admin/users?q=${encodeURIComponent(all[0].id)}`)).json.users.map((u: any) => u.id), [all[0].id], "by id");
		assert.ok((await admin("GET", "/api/admin/users")).json.users.length >= 3);
		assert.ok(!JSON.stringify(all).includes("token"));
	});

	it("bans and unbans with a reason, closes sockets, and writes the audit log", async () => {
		const f = await makeProject(ts);
		const socket = await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId);
		const id = encodeURIComponent(f.editor.user.id);
		assert.equal((await admin("POST", `/api/admin/users/${id}/ban`, { banned: true, reason: "spamming the board" })).status, 204);
		assert.equal((await socket.waitForControl("banned")).t, "banned");
		const listed = (await admin("GET", `/api/admin/users?q=${f.editor.user.login}`)).json.users[0];
		assert.equal(listed.banned, true);
		assert.equal(listed.banReason, "spamming the board");
		assert.equal((await f.editor.get("/api/me")).json.error.code, "banned");
		assert.equal((await admin("POST", `/api/admin/users/${id}/ban`, { banned: true })).status, 204, "banning twice is fine");
		assert.equal((await admin("POST", `/api/admin/users/${id}/ban`, { banned: false })).status, 204);
		assert.equal((await f.editor.get("/api/me")).status, 401, "the sessions of a banned person end with the ban");
		assert.equal((await admin("GET", `/api/admin/users?q=${f.editor.user.login}`)).json.users[0].banned, false);
		const audit = (await admin("GET", "/api/admin/audit?limit=20")).json.entries;
		const bans = audit.filter((e: any) => e.action === "ban" && e.target === f.editor.user.id);
		assert.equal(bans.length, 2, "both ban calls are recorded");
		assert.ok(bans.every((e: any) => e.actor === "admin"));
		assert.deepEqual(bans.at(-1).detail, { reason: "spamming the board" }, "the first one carries the reason");
		assert.equal(bans[0].detail, null);
		assert.ok(audit.find((e: any) => e.action === "unban" && e.target === f.editor.user.id));
	});

	it("validates ban requests", async () => {
		const u = await ts.login("adm-victim");
		const id = encodeURIComponent(u.user.id);
		const first = await admin("POST", `/api/admin/users/${id}/ban`, {});
		assert.equal(first.status, 400, first.text);
		assert.equal((await admin("POST", `/api/admin/users/${id}/ban`, { banned: "yes" })).status, 400);
		assert.equal((await admin("POST", `/api/admin/users/${id}/ban`, { banned: true, reason: "x".repeat(300) })).status, 400);
		assert.equal((await admin("POST", `/api/admin/users/${encodeURIComponent("gh:424242")}/ban`, { banned: true })).status, 404);
		assert.equal((await u.get("/api/me")).status, 200, "nothing changed");
	});

	it("lists projects (deleted ones flagged) and deletes them", async () => {
		const f = await makeProject(ts);
		const list = (await admin("GET", "/api/admin/projects")).json.projects;
		const mine = list.find((p: any) => p.id === f.projectId);
		assert.equal(mine.owner, f.owner.user.login);
		assert.equal(mine.members, 4);
		assert.ok(mine.bytes > 0);
		assert.equal(mine.deletedAt, null);
		assert.deepEqual(Object.keys(mine).sort(), ["bytes", "createdAt", "deletedAt", "id", "members", "name", "owner", "updatedAt"]);
		assert.equal((await admin("DELETE", `/api/admin/projects/${f.projectId}`)).status, 204);
		assert.equal((await f.owner.get(`/api/projects/${f.projectId}`)).status, 404);
		const after = (await admin("GET", "/api/admin/projects")).json.projects.find((p: any) => p.id === f.projectId);
		assert.equal(typeof after.deletedAt, "number", "kept in the list until it is purged, marked as deleted");
		assert.equal((await admin("DELETE", `/api/admin/projects/${f.projectId}`)).status, 404, "already deleted");
		assert.equal((await admin("DELETE", "/api/admin/projects/p_nonexistent")).status, 404);
		const audit = (await admin("GET", "/api/admin/audit")).json.entries;
		assert.ok(audit.find((e: any) => e.action === "project.delete" && e.projectId === f.projectId && e.actor === "admin"));
	});

	it("the audit log records logins, joins, kicks and deletes, newest first, without content or secrets", async () => {
		const f = await makeProject(ts);
		await f.owner.del(`/api/projects/${f.projectId}/members/${f.viewer.user.login}`);
		const link = (await f.owner.post(`/api/projects/${f.projectId}/links`, { role: "viewer" })).json.link;
		const joiner = await ts.login("adm-joiner");
		await joiner.post(`/api/links/${link.code}/accept`);
		await f.owner.del(`/api/projects/${f.projectId}`);
		const r = await admin("GET", "/api/admin/audit?limit=200");
		const entries = r.json.entries;
		const ids = entries.map((e: any) => e.id);
		assert.deepEqual(ids, [...ids].sort((a: number, b: number) => b - a), "newest first");
		const actions = new Set(entries.map((e: any) => e.action));
		for (const wanted of ["login", "project.create", "member.kick", "member.join", "link.create", "project.delete", "invite.create"]) assert.ok(actions.has(wanted), `audit has ${wanted}`);
		const text = r.text;
		assert.ok(!text.includes(link.code), "invite codes are not logged");
		assert.ok(!text.includes(joiner.token) && !text.includes(f.owner.token) && !text.includes(ts.srv.adminToken));
		assert.ok(!text.includes("hello history"), "no document content");
		assert.equal((await admin("GET", "/api/admin/audit?limit=2")).json.entries.length, 2);
		assert.ok((await admin("GET", "/api/admin/audit?limit=0")).json.entries.length >= 1, "limits are clamped");
		assert.ok((await admin("GET", "/api/admin/audit?limit=999999")).json.entries.length <= 1000);
		assert.ok((await admin("GET", "/api/admin/audit?limit=abc")).json.entries.length >= 1);
	});

	it("the admin page is a static shell: no data, strict policy, token only in the browser", async () => {
		const page = await ts.api.get("/admin");
		assert.equal(page.status, 200);
		assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
		const csp = page.headers.get("content-security-policy") ?? "";
		assert.match(csp, /script-src 'nonce-[A-Za-z0-9+/=]+'/);
		assert.match(csp, /connect-src 'self'/);
		assert.match(csp, /default-src 'none'/);
		assert.ok(!/unsafe-/.test(csp));
		const nonce = /script nonce="([^"]+)"/.exec(page.text)?.[1];
		assert.ok(nonce && csp.includes(nonce));
		const second = await ts.api.get("/admin");
		assert.notEqual(/script nonce="([^"]+)"/.exec(second.text)?.[1], nonce, "a fresh nonce every time");
		assert.ok(page.text.includes('"ct-admin-token"') && page.text.includes("sessionStorage.getItem(KEY)") && page.text.includes("sessionStorage.setItem(KEY"));
		assert.ok(page.text.includes("/api/admin/"));
		assert.ok(!/innerHTML|document\.write|eval\(/.test(page.text), "the script builds its tables with textContent");
		assert.ok(page.text.includes("Администрирование".toLowerCase()) || page.text.toLowerCase().includes("администрирование"));
	});

	it("blob sizes show up in the stats after an upload", async () => {
		const f = await makeProject(ts);
		const before = (await admin("GET", "/api/admin/stats")).json.blobBytes;
		const bytes = pngBytes("stats-blob", 4000);
		await putBlob(f.owner, ts.api, f.projectId, bytes);
		assert.equal((await admin("GET", "/api/admin/stats")).json.blobBytes, before + bytes.length);
	});
});
