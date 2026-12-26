import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { WsClient } from "./helpers/ws-client.ts";
import { makeProject, pngBytes, putBlob, sha256, type ProjectFixture } from "./helpers/fixtures.ts";
import type { ApiResult } from "./helpers/api.ts";
import { startTestServer, type TestServer } from "./helpers/server.ts";

type Who = "owner" | "editor" | "viewer" | "guest" | "stranger" | "foreignGuest" | "anonymous";
// The owner goes last: a successful owner call may change the project for the roles tested after it.
const WHO: Who[] = ["anonymous", "stranger", "foreignGuest", "guest", "viewer", "editor", "owner"];

const tokenOf = (f: ProjectFixture, who: Who): string | null => (who === "anonymous" ? null : f[who].token);
const CODE: Record<number, string> = { 401: "unauthorized", 403: "forbidden", 404: "not_found" };

const members = (ok: number): Record<Who, number> => ({ owner: ok, editor: ok, viewer: ok, guest: ok, stranger: 404, foreignGuest: 404, anonymous: 401 });
const ownerOnly = (ok: number): Record<Who, number> => ({ owner: ok, editor: 403, viewer: 403, guest: 403, stranger: 404, foreignGuest: 404, anonymous: 401 });
const editorUp = (ok: number): Record<Who, number> => ({ owner: ok, editor: ok, viewer: 403, guest: ok, stranger: 404, foreignGuest: 404, anonymous: 401 });

interface Case {
	name: string;
	call: (ts: TestServer, f: ProjectFixture, who: Who) => Promise<ApiResult>;
	expect: Record<Who, number>;
	/** A fresh project for every role (calls that succeed for several roles and change membership). */
	fresh?: boolean;
}

const cases: Case[] = [
	{ name: "GET project", call: (ts, f, w) => ts.api.get(`/api/projects/${f.projectId}`, tokenOf(f, w)), expect: members(200) },
	{ name: "PATCH project", call: (ts, f, w) => ts.api.patch(`/api/projects/${f.projectId}`, { name: "Renamed" }, tokenOf(f, w)), expect: ownerOnly(204) },
	{ name: "POST leave", call: (ts, f, w) => ts.api.post(`/api/projects/${f.projectId}/leave`, {}, tokenOf(f, w)), expect: { ...members(204), owner: 403 }, fresh: true },
	{
		name: "PATCH member role",
		call: (ts, f, w) => ts.api.patch(`/api/projects/${f.projectId}/members/${f.editor.user.login}`, { role: "viewer" }, tokenOf(f, w)),
		expect: ownerOnly(204),
	},
	{ name: "DELETE member", call: (ts, f, w) => ts.api.del(`/api/projects/${f.projectId}/members/${f.viewer.user.login}`, tokenOf(f, w)), expect: ownerOnly(204) },
	{ name: "POST transfer", call: (ts, f, w) => ts.api.post(`/api/projects/${f.projectId}/transfer`, { login: f.editor.user.login }, tokenOf(f, w)), expect: ownerOnly(204) },
	{
		name: "POST invitation",
		call: (ts, f, w) => ts.api.post(`/api/projects/${f.projectId}/invitations`, { login: f.friend.user.login, role: "viewer" }, tokenOf(f, w)),
		expect: ownerOnly(200),
	},
	{ name: "DELETE invitation", call: (ts, f, w) => ts.api.del(`/api/projects/${f.projectId}/invitations/${f.invitationId}`, tokenOf(f, w)), expect: ownerOnly(204) },
	{ name: "POST link", call: (ts, f, w) => ts.api.post(`/api/projects/${f.projectId}/links`, { role: "viewer" }, tokenOf(f, w)), expect: ownerOnly(200) },
	{ name: "DELETE link", call: (ts, f, w) => ts.api.del(`/api/projects/${f.projectId}/links/${f.linkCode}`, tokenOf(f, w)), expect: ownerOnly(204) },
	{ name: "GET history list", call: (ts, f, w) => ts.api.get(`/api/projects/${f.projectId}/history/${f.docId}`, tokenOf(f, w)), expect: members(200) },
	{ name: "GET history version", call: (ts, f, w) => ts.api.get(`/api/projects/${f.projectId}/history/${f.docId}/${f.versionId}`, tokenOf(f, w)), expect: members(200) },
	{
		name: "POST manual snapshot",
		call: (ts, f, w) => ts.api.post(`/api/projects/${f.projectId}/history/${f.docId}`, { label: `by ${w}` }, tokenOf(f, w)),
		expect: editorUp(200),
	},
	{ name: "GET export", call: (ts, f, w) => ts.api.get(`/api/projects/${f.projectId}/export`, tokenOf(f, w)), expect: members(200) },
	{ name: "GET blob", call: (ts, f, w) => ts.api.get(`/api/projects/${f.projectId}/blobs/${f.blobHash}`, tokenOf(f, w)), expect: members(200) },
	{ name: "HEAD blob", call: (ts, f, w) => ts.api.call("HEAD", `/api/projects/${f.projectId}/blobs/${f.blobHash}`, { token: tokenOf(f, w) }), expect: members(200) },
	{
		name: "PUT blob",
		call: (ts, f, w) => {
			const bytes = pngBytes(`matrix-${w}-${f.projectId}`);
			return putBlob(null, ts.api, f.projectId, bytes, "m.png", sha256(bytes), tokenOf(f, w) ?? undefined);
		},
		expect: editorUp(201),
	},
	{ name: "DELETE project", call: (ts, f, w) => ts.api.del(`/api/projects/${f.projectId}`, tokenOf(f, w)), expect: ownerOnly(204) },
];

describe("permission matrix", () => {
	let ts: TestServer;
	before(async () => {
		ts = await startTestServer();
	});
	after(async () => ts.cleanup());

	for (const testCase of cases) {
		it(testCase.name, async () => {
			let shared: ProjectFixture | null = null;
			for (const who of WHO) {
				const fixture: ProjectFixture = testCase.fresh || !shared ? await makeProject(ts) : shared;
				shared = fixture;
				const result = await testCase.call(ts, fixture, who);
				const want = testCase.expect[who];
				assert.equal(result.status, want, `${testCase.name} as ${who}: expected ${want}, got ${result.status} ${result.text.slice(0, 200)}`);
				if (want in CODE && result.status !== 204) {
					if (testCase.name.startsWith("HEAD")) continue; // HEAD has no body
					assert.equal(result.json?.error?.code, CODE[want], `${testCase.name} as ${who}: error code`);
				}
			}
		});
	}

	it("the project list shows a project only to its members (a guest sees just their own)", async () => {
		const f = await makeProject(ts);
		for (const who of ["owner", "editor", "viewer", "guest"] as const) {
			const list = await f[who].get("/api/projects");
			assert.ok(list.json.projects.some((p: any) => p.id === f.projectId), `${who} sees the project`);
		}
		const guestList = await f.guest.get("/api/projects");
		assert.deepEqual(
			guestList.json.projects.map((p: any) => p.id),
			[f.projectId],
		);
		assert.ok(!(await f.stranger.get("/api/projects")).json.projects.some((p: any) => p.id === f.projectId));
		assert.ok(!(await f.foreignGuest.get("/api/projects")).json.projects.some((p: any) => p.id === f.projectId));
		assert.equal((await ts.api.get("/api/projects")).status, 401);
	});

	it("guests cannot create projects and malformed project ids are plain 404s", async () => {
		const f = await makeProject(ts);
		const create = await f.guest.post("/api/projects", { name: "Nope" });
		assert.equal(create.status, 403);
		for (const id of ["nope", "p_123", "p_" + "g".repeat(24), "../etc", "p_" + "a".repeat(24)]) {
			const r = await f.owner.get(`/api/projects/${encodeURIComponent(id)}`);
			assert.equal(r.status, 404, id);
		}
		assert.equal((await f.owner.get("/api/projects/%E0%A4%A")).status, 400, "broken percent-encoding");
	});
});

describe("projects", () => {
	let ts: TestServer;
	before(async () => {
		ts = await startTestServer({ tuning: { maxProjectsPerUser: 3 } });
	});
	after(async () => ts.cleanup());

	it("creates a project with the caller as owner and lists it with the documented shape", async () => {
		const alice = await ts.login("pa1");
		const created = await alice.post("/api/projects", { name: "  My   Board  " });
		assert.equal(created.status, 200);
		const project = created.json.project;
		assert.match(project.id, /^p_[0-9a-f]{24}$/);
		assert.equal(project.name, "My Board");
		assert.equal(project.ownerId, alice.user.id);
		assert.equal(typeof project.createdAt, "number");
		assert.equal(project.updatedAt >= project.createdAt, true);
		const list = await alice.get("/api/projects");
		assert.equal(list.json.projects.length, 1);
		const entry = list.json.projects[0];
		assert.deepEqual(Object.keys(entry).sort(), ["bytes", "createdAt", "id", "memberCount", "name", "online", "owner", "role", "updatedAt"]);
		assert.equal(entry.role, "owner");
		assert.equal(entry.owner.login, "pa1");
		assert.equal(entry.memberCount, 1);
		assert.equal(entry.online, 0);
		assert.equal(entry.bytes, 0);
	});

	it("validates project names and limits how many a user owns", async () => {
		const alice = await ts.login("pa2");
		for (const bad of [undefined, "", "   ", 5, "x".repeat(81), "\u0000\u0001"]) {
			assert.equal((await alice.post("/api/projects", { name: bad })).status, 400, JSON.stringify(bad));
		}
		assert.equal((await alice.post("/api/projects", { name: "x".repeat(80) })).status, 200);
		await alice.createProject("two");
		await alice.createProject("three");
		const over = await alice.post("/api/projects", { name: "four" });
		assert.equal(over.status, 409);
		const id = (await alice.get("/api/projects")).json.projects[0].id;
		await alice.del(`/api/projects/${id}`);
		assert.equal((await alice.post("/api/projects", { name: "after delete" })).status, 200, "deleted projects do not count");
	});

	it("shows members, online state, invitations and links (the last two only to the owner)", async () => {
		const f = await makeProject(ts);
		const asOwner = await f.owner.get(`/api/projects/${f.projectId}`);
		assert.equal(asOwner.status, 200);
		assert.equal(asOwner.json.role, "owner");
		const roles = asOwner.json.members.map((m: any) => `${m.user.login}:${m.role}`);
		assert.equal(roles[0], `${f.owner.user.login}:owner`, "owner first");
		assert.ok(roles.includes(`${f.editor.user.login}:editor`));
		assert.ok(roles.includes(`${f.viewer.user.login}:viewer`));
		assert.ok(asOwner.json.members.every((m: any) => typeof m.joinedAt === "number" && m.online === false));
		assert.equal(asOwner.json.invitations.length, 1);
		assert.equal(asOwner.json.invitations[0].to.login, f.friend.user.login);
		assert.ok(asOwner.json.links.length >= 1);
		assert.match(asOwner.json.links[0].code, /^[A-Za-z0-9]{16}$/);
		for (const who of ["editor", "viewer", "guest"] as const) {
			const body = (await f[who].get(`/api/projects/${f.projectId}`)).json;
			assert.equal(body.invitations, undefined, `${who} must not see invitations`);
			assert.equal(body.links, undefined, `${who} must not see invitation links`);
			assert.equal(body.role, who === "guest" ? "editor" : who);
		}
	});

	it("shows who is online in the member list and project list", async () => {
		const f = await makeProject(ts);
		const wsA = await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId);
		const wsB = await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId);
		try {
			const detail = (await f.owner.get(`/api/projects/${f.projectId}`)).json;
			assert.deepEqual(detail.members.filter((m: any) => m.online).map((m: any) => m.user.login), [f.editor.user.login], "two connections of one person count once");
			assert.equal((await f.owner.get("/api/projects")).json.projects.find((p: any) => p.id === f.projectId).online, 1);
		} finally {
			await wsA.close();
			await wsB.close();
		}
	});

	it("renames and soft-deletes: a deleted project is gone for everybody", async () => {
		const f = await makeProject(ts);
		assert.equal((await f.owner.patch(`/api/projects/${f.projectId}`, { name: "New name" })).status, 204);
		assert.equal((await f.viewer.get(`/api/projects/${f.projectId}`)).json.project.name, "New name");
		assert.equal((await f.owner.patch(`/api/projects/${f.projectId}`, { name: "" })).status, 400);
		assert.equal((await f.owner.del(`/api/projects/${f.projectId}`)).status, 204);
		for (const who of ["owner", "editor", "viewer", "guest"] as const) {
			assert.equal((await f[who].get(`/api/projects/${f.projectId}`)).status, 404, who);
			assert.ok(!(await f[who].get("/api/projects")).json.projects.some((p: any) => p.id === f.projectId));
		}
		assert.equal((await f.owner.del(`/api/projects/${f.projectId}`)).status, 404, "deleting twice");
		const link = await ts.api.get(`/api/links/${f.linkCode}`);
		assert.equal(link.status, 404, "its invitation links stop working");
	});

	it("members can leave; the owner cannot", async () => {
		const f = await makeProject(ts);
		assert.equal((await f.owner.post(`/api/projects/${f.projectId}/leave`)).status, 403);
		assert.equal((await f.viewer.post(`/api/projects/${f.projectId}/leave`)).status, 204);
		assert.equal((await f.viewer.get(`/api/projects/${f.projectId}`)).status, 404);
		assert.equal((await f.viewer.post(`/api/projects/${f.projectId}/leave`)).status, 404, "already out");
		const detail = (await f.owner.get(`/api/projects/${f.projectId}`)).json;
		assert.ok(!detail.members.some((m: any) => m.user.login === f.viewer.user.login));
	});

	it("changes roles and removes members; the owner is protected", async () => {
		const f = await makeProject(ts);
		const base = `/api/projects/${f.projectId}/members`;
		assert.equal((await f.owner.patch(`${base}/${f.viewer.user.login}`, { role: "editor" })).status, 204);
		assert.equal((await f.viewer.get(`/api/projects/${f.projectId}`)).json.role, "editor");
		assert.equal((await f.owner.patch(`${base}/${f.viewer.user.login}`, { role: "owner" })).status, 400);
		assert.equal((await f.owner.patch(`${base}/${f.viewer.user.login}`, { role: "admin" })).status, 400);
		assert.equal((await f.owner.patch(`${base}/${f.owner.user.login}`, { role: "viewer" })).status, 400, "the owner's role is fixed");
		assert.equal((await f.owner.patch(`${base}/${f.stranger.user.login}`, { role: "viewer" })).status, 404);
		assert.equal((await f.owner.del(`${base}/${f.owner.user.login}`)).status, 400);
		assert.equal((await f.owner.del(`${base}/${f.stranger.user.login}`)).status, 404);
		assert.equal((await f.owner.del(`${base}/${f.editor.user.login}`)).status, 204);
		assert.equal((await f.editor.get(`/api/projects/${f.projectId}`)).status, 404);
		assert.equal((await f.owner.del(`${base}/${f.guest.user.login}`)).status, 204, "guests can be removed by login too");
		assert.equal((await f.guest.get(`/api/projects/${f.projectId}`)).status, 404);
	});

	it("hands the project over to an existing member", async () => {
		const f = await makeProject(ts);
		const url = `/api/projects/${f.projectId}/transfer`;
		assert.equal((await f.owner.post(url, { login: f.owner.user.login })).status, 400);
		assert.equal((await f.owner.post(url, { login: f.stranger.user.login })).status, 404, "must be a member");
		assert.equal((await f.owner.post(url, { login: f.guest.user.login })).status, 400, "never to a guest");
		assert.equal((await f.owner.post(url, { login: f.editor.user.login })).status, 204);
		const asNew = (await f.editor.get(`/api/projects/${f.projectId}`)).json;
		assert.equal(asNew.role, "owner");
		assert.equal(asNew.project.ownerId, f.editor.user.id);
		assert.equal((await f.owner.get(`/api/projects/${f.projectId}`)).json.role, "editor");
		assert.equal((await f.owner.patch(`/api/projects/${f.projectId}`, { name: "x" })).status, 403);
		assert.equal((await f.editor.patch(`/api/projects/${f.projectId}`, { name: "Mine now" })).status, 204);
	});

	it("enforces the member limit", async () => {
		const small = await startTestServer({ maxMembers: 3 });
		try {
			const owner = await small.login("lim-owner");
			const projectId = await owner.createProject("Small");
			const [a, b, c] = [await small.login("lim-a"), await small.login("lim-b"), await small.login("lim-c")];
			await owner.addMember(projectId, a, "editor");
			await owner.addMember(projectId, b, "viewer");
			await owner.befriend(c);
			const inv = await owner.post(`/api/projects/${projectId}/invitations`, { login: "lim-c", role: "viewer" });
			const accept = await c.post(`/api/invitations/${inv.json.invitation.id}/accept`);
			assert.equal(accept.status, 409);
			assert.equal(accept.json.error.code, "conflict");
			const link = await owner.post(`/api/projects/${projectId}/links`, { role: "viewer", guestAllowed: true });
			assert.equal((await c.post(`/api/links/${link.json.link.code}/accept`)).status, 409);
			assert.equal((await small.api.post("/api/auth/guest", { code: link.json.link.code, name: "Late" })).status, 409);
			await owner.del(`/api/projects/${projectId}/members/lim-b`);
			assert.equal((await c.post(`/api/invitations/${inv.json.invitation.id}/accept`)).status, 200, "room again after somebody left");
		} finally {
			await small.cleanup();
		}
	});

	it("reports the bytes a project uses (documents and attachments)", async () => {
		const f = await makeProject(ts);
		const entry = (await f.owner.get("/api/projects")).json.projects.find((p: any) => p.id === f.projectId);
		assert.ok(entry.bytes > pngBytes("fixture").length, `bytes ${entry.bytes} include the attachment and the documents`);
	});
});
