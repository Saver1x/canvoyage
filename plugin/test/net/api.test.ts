// ApiClient against a scripted transport: request shapes, response mapping, errors, retries, auth handling.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { ManualClock } from "../../src/core/clock.ts";
import { memoryLogger } from "../../src/core/log.ts";
import { ApiClient } from "../../src/core/net/api.ts";
import type { ApiClientOptions } from "../../src/core/net/api.ts";
import { ApiError, isApiError, isTransientApiError } from "../../src/core/net/api-types.ts";
import type { HttpRequest, HttpResponse } from "../../src/core/types.ts";
import { backoffMs } from "../../../shared/protocol.ts";
import {
	bodyText,
	bytesResponse,
	emptyResponse,
	errorBody,
	jsonResponse,
	runWithClock,
	scriptedTransport,
	sleep,
	textResponse,
} from "./helpers.ts";
import type { TransportStep } from "./helpers.ts";

const BASE = "https://ct.example.org";
const TOKEN = "tok.session.SECRET-value";

const alice = { id: "gh:1", login: "alice", name: "Alice", color: "#112233" };
const bob = { id: "gh:2", login: "bob", name: "Bob", color: "#445566" };
const project = { id: "p_0123456789abcdef01234567", name: "Board", ownerId: "gh:1", createdAt: 1, updatedAt: 2 };

function make(steps: TransportStep[], options: Partial<ApiClientOptions> = {}) {
	const t = scriptedTransport(...steps);
	const api = new ApiClient({
		baseUrl: BASE,
		transport: t.transport,
		getToken: () => TOKEN,
		random: () => 0.5,
		...options,
	});
	return { api, t };
}

function parsed(request: HttpRequest) {
	const url = new URL(request.url);
	return { path: url.pathname, search: url.search, method: request.method };
}

interface Case {
	name: string;
	call: (api: ApiClient) => Promise<unknown>;
	method: string;
	path: string;
	search?: string;
	/** Expected JSON body; undefined = no body is expected at all. */
	body?: unknown;
	/** Public endpoints must not carry the Authorization header. */
	auth?: boolean;
	reply: HttpResponse;
	result?: unknown;
}

const config = {
	name: "Canvoyage",
	protocol: 1,
	serverVersion: "1.0.0",
	githubEnabled: true,
	devLogin: false,
	limits: { maxBlobBytes: 50, maxProjectBytes: 100, maxMessageBytes: 200, maxMembers: 100 },
	publicUrl: BASE,
};
const device = { deviceCode: "dc", userCode: "ABCD-1234", verificationUri: "https://github.com/login/device", expiresIn: 900, interval: 5 };
const me = { user: alice, settings: { listed: true } };
const link = { code: "AbCdEfGhIjKlMnOp", url: `${BASE}/join/x`, deepLink: "obsidian://canvoyage?x", role: "editor", expiresAt: 5, maxUses: 10, uses: 0, guestAllowed: false };
const invitation = { id: "inv1", role: "viewer", createdAt: 9 };
const incoming = { id: "inv2", project: { id: project.id, name: "Board" }, from: bob, role: "editor", createdAt: 3 };
const version = { id: "v1", createdAt: 7, size: 12 };

const cases: Case[] = [
	{ name: "config", call: (a) => a.config(), method: "GET", path: "/api/config", auth: false, reply: jsonResponse(200, config), result: config },
	{ name: "deviceStart", call: (a) => a.deviceStart(), method: "POST", path: "/api/auth/device/start", auth: false, body: {}, reply: jsonResponse(200, device), result: device },
	{
		name: "devicePoll pending",
		call: (a) => a.devicePoll("dc"),
		method: "POST",
		path: "/api/auth/device/poll",
		auth: false,
		body: { deviceCode: "dc" },
		reply: jsonResponse(200, { status: "pending" }),
		result: { status: "pending" },
	},
	{
		name: "devicePoll ok",
		call: (a) => a.devicePoll("dc"),
		method: "POST",
		path: "/api/auth/device/poll",
		auth: false,
		body: { deviceCode: "dc" },
		reply: jsonResponse(200, { status: "ok", token: "t", user: alice }),
		result: { status: "ok", token: "t", user: alice },
	},
	{ name: "devLogin", call: (a) => a.devLogin("alice"), method: "POST", path: "/api/auth/dev", auth: false, body: { login: "alice" }, reply: jsonResponse(200, { token: "t", user: alice }), result: { token: "t", user: alice } },
	{ name: "devLogin with name", call: (a) => a.devLogin("alice", "Alice A"), method: "POST", path: "/api/auth/dev", auth: false, body: { login: "alice", name: "Alice A" }, reply: jsonResponse(200, { token: "t", user: alice }), result: { token: "t", user: alice } },
	{
		name: "guestLogin",
		call: (a) => a.guestLogin("CODE", "Guest"),
		method: "POST",
		path: "/api/auth/guest",
		auth: false,
		body: { code: "CODE", name: "Guest" },
		reply: jsonResponse(200, { token: "t", user: alice, project }),
		result: { token: "t", user: alice, project },
	},
	{ name: "logoutAll", call: (a) => a.logoutAll(), method: "POST", path: "/api/auth/logout-all", body: {}, reply: emptyResponse(204), result: undefined },
	{ name: "me", call: (a) => a.me(), method: "GET", path: "/api/me", reply: jsonResponse(200, me), result: me },
	{ name: "updateMe", call: (a) => a.updateMe({ name: "A", color: "#abcdef", listed: false }), method: "PATCH", path: "/api/me", body: { name: "A", color: "#abcdef", listed: false }, reply: jsonResponse(200, me), result: me },
	{
		name: "friends",
		call: (a) => a.friends(),
		method: "GET",
		path: "/api/friends",
		reply: jsonResponse(200, { friends: [{ user: bob, since: 1 }], incoming: [], outgoing: [{ user: bob, at: 2 }], blocked: [] }),
		result: { friends: [{ user: bob, since: 1 }], incoming: [], outgoing: [{ user: bob, at: 2 }], blocked: [] },
	},
	{ name: "requestFriend", call: (a) => a.requestFriend("bob"), method: "POST", path: "/api/friends/requests", body: { login: "bob" }, reply: jsonResponse(200, { status: "pending" }), result: { status: "pending" } },
	{ name: "acceptFriend", call: (a) => a.acceptFriend("bob"), method: "POST", path: "/api/friends/requests/bob/accept", body: {}, reply: emptyResponse(204), result: undefined },
	{ name: "declineFriend", call: (a) => a.declineFriend("bob"), method: "POST", path: "/api/friends/requests/bob/decline", body: {}, reply: emptyResponse(204), result: undefined },
	{ name: "removeFriend", call: (a) => a.removeFriend("bob"), method: "DELETE", path: "/api/friends/bob", reply: emptyResponse(204), result: undefined },
	{ name: "block", call: (a) => a.block("bob"), method: "POST", path: "/api/blocks", body: { login: "bob" }, reply: emptyResponse(204), result: undefined },
	{ name: "unblock", call: (a) => a.unblock("bob"), method: "DELETE", path: "/api/blocks/bob", reply: emptyResponse(204), result: undefined },
	{ name: "lookupUser", call: (a) => a.lookupUser("bob"), method: "GET", path: "/api/users/lookup", search: "?login=bob", reply: jsonResponse(200, { user: bob }), result: bob },
	{ name: "catalog", call: (a) => a.catalog("bo"), method: "GET", path: "/api/users/catalog", search: "?q=bo", reply: jsonResponse(200, { users: [bob] }), result: [bob] },
	{ name: "suggestions", call: (a) => a.suggestions(), method: "GET", path: "/api/friends/suggestions", reply: jsonResponse(200, { users: [bob] }), result: [bob] },
	{
		name: "listProjects",
		call: (a) => a.listProjects(),
		method: "GET",
		path: "/api/projects",
		reply: jsonResponse(200, { projects: [{ id: project.id, name: "Board", role: "owner", owner: alice, memberCount: 2, online: 1, bytes: 10, createdAt: 1, updatedAt: 2 }] }),
		result: [{ id: project.id, name: "Board", role: "owner", owner: alice, memberCount: 2, online: 1, bytes: 10, createdAt: 1, updatedAt: 2 }],
	},
	{ name: "createProject", call: (a) => a.createProject("Board"), method: "POST", path: "/api/projects", body: { name: "Board" }, reply: jsonResponse(201, { project }), result: project },
	{
		name: "getProject",
		call: (a) => a.getProject(project.id),
		method: "GET",
		path: `/api/projects/${project.id}`,
		reply: jsonResponse(200, { project, role: "owner", members: [{ user: alice, role: "owner", online: true, joinedAt: 1 }], invitations: [], links: [link] }),
		result: { project, role: "owner", members: [{ user: alice, role: "owner", online: true, joinedAt: 1 }], invitations: [], links: [link] },
	},
	{ name: "renameProject", call: (a) => a.renameProject(project.id, "New"), method: "PATCH", path: `/api/projects/${project.id}`, body: { name: "New" }, reply: emptyResponse(204), result: undefined },
	{ name: "deleteProject", call: (a) => a.deleteProject(project.id), method: "DELETE", path: `/api/projects/${project.id}`, reply: emptyResponse(204), result: undefined },
	{ name: "leaveProject", call: (a) => a.leaveProject(project.id), method: "POST", path: `/api/projects/${project.id}/leave`, body: {}, reply: emptyResponse(204), result: undefined },
	{ name: "setMemberRole", call: (a) => a.setMemberRole(project.id, "bob", "viewer"), method: "PATCH", path: `/api/projects/${project.id}/members/bob`, body: { role: "viewer" }, reply: emptyResponse(204), result: undefined },
	{ name: "kickMember", call: (a) => a.kickMember(project.id, "bob"), method: "DELETE", path: `/api/projects/${project.id}/members/bob`, reply: emptyResponse(204), result: undefined },
	{ name: "transferProject", call: (a) => a.transferProject(project.id, "bob"), method: "POST", path: `/api/projects/${project.id}/transfer`, body: { login: "bob" }, reply: emptyResponse(204), result: undefined },
	{ name: "inviteFriend", call: (a) => a.inviteFriend(project.id, "bob", "viewer"), method: "POST", path: `/api/projects/${project.id}/invitations`, body: { login: "bob", role: "viewer" }, reply: jsonResponse(201, { invitation }), result: invitation },
	{ name: "cancelInvitation", call: (a) => a.cancelInvitation(project.id, "inv1"), method: "DELETE", path: `/api/projects/${project.id}/invitations/inv1`, reply: emptyResponse(204), result: undefined },
	{ name: "myInvitations", call: (a) => a.myInvitations(), method: "GET", path: "/api/invitations", reply: jsonResponse(200, { invitations: [incoming] }), result: [incoming] },
	{ name: "acceptInvitation", call: (a) => a.acceptInvitation("inv2"), method: "POST", path: "/api/invitations/inv2/accept", body: {}, reply: jsonResponse(200, { project, role: "editor" }), result: { project, role: "editor" } },
	{ name: "declineInvitation", call: (a) => a.declineInvitation("inv2"), method: "POST", path: "/api/invitations/inv2/decline", body: {}, reply: emptyResponse(204), result: undefined },
	{
		name: "createLink",
		call: (a) => a.createLink(project.id, { role: "editor", ttlHours: 24, maxUses: 3, guestAllowed: true }),
		method: "POST",
		path: `/api/projects/${project.id}/links`,
		body: { role: "editor", ttlHours: 24, maxUses: 3, guestAllowed: true },
		reply: jsonResponse(201, { link }),
		result: link,
	},
	{ name: "deleteLink", call: (a) => a.deleteLink(project.id, link.code), method: "DELETE", path: `/api/projects/${project.id}/links/${link.code}`, reply: emptyResponse(204), result: undefined },
	{
		name: "linkInfo",
		call: (a) => a.linkInfo(link.code),
		method: "GET",
		path: `/api/links/${link.code}`,
		auth: false,
		reply: jsonResponse(200, { projectName: "Board", ownerLogin: "alice", role: "editor", guestAllowed: true, expiresAt: 9 }),
		result: { projectName: "Board", ownerLogin: "alice", role: "editor", guestAllowed: true, expiresAt: 9 },
	},
	{ name: "acceptLink", call: (a) => a.acceptLink(link.code), method: "POST", path: `/api/links/${link.code}/accept`, body: {}, reply: jsonResponse(200, { project, role: "viewer" }), result: { project, role: "viewer" } },
	{ name: "history", call: (a) => a.history(project.id, "f_1"), method: "GET", path: `/api/projects/${project.id}/history/f_1`, reply: jsonResponse(200, { versions: [version] }), result: [version] },
	{
		name: "historyVersion md",
		call: (a) => a.historyVersion(project.id, "f_1", "v1"),
		method: "GET",
		path: `/api/projects/${project.id}/history/f_1/v1`,
		reply: jsonResponse(200, { id: "v1", createdAt: 7, kind: "md", text: "hello" }),
		result: { id: "v1", createdAt: 7, kind: "md", text: "hello" },
	},
	{
		name: "historyVersion canvas",
		call: (a) => a.historyVersion(project.id, "f_2", "v9"),
		method: "GET",
		path: `/api/projects/${project.id}/history/f_2/v9`,
		reply: jsonResponse(200, { id: "v9", createdAt: 7, kind: "canvas", data: { nodes: [], edges: [] } }),
		result: { id: "v9", createdAt: 7, kind: "canvas", data: { nodes: [], edges: [] } },
	},
	{ name: "snapshot with label", call: (a) => a.snapshot(project.id, "f_1", "before demo"), method: "POST", path: `/api/projects/${project.id}/history/f_1`, body: { label: "before demo" }, reply: jsonResponse(201, { version }), result: version },
	{ name: "snapshot without label", call: (a) => a.snapshot(project.id, "f_1"), method: "POST", path: `/api/projects/${project.id}/history/f_1`, body: {}, reply: jsonResponse(201, { version }), result: version },
];

describe("ApiClient request shapes and responses", () => {
	for (const c of cases) {
		test(c.name, async () => {
			const { api, t } = make([c.reply]);
			const result = await c.call(api);
			assert.deepEqual(result, c.result);
			assert.equal(t.calls.length, 1);
			const call = t.calls[0]!;
			const { path, search, method } = parsed(call);
			assert.equal(method, c.method);
			assert.equal(path, c.path);
			assert.equal(search, c.search ?? "");
			assert.ok(call.url.startsWith(`${BASE}/api/`), call.url);
			assert.ok(!call.url.includes(TOKEN), "the token must never be part of a URL");
			const headers = call.headers ?? {};
			if (c.auth === false) assert.equal(headers.Authorization, undefined, "public endpoints carry no token");
			else assert.equal(headers.Authorization, `Bearer ${TOKEN}`);
			assert.equal(headers.Accept, "application/json");
			if (c.body === undefined) {
				assert.equal(call.body, undefined);
				assert.equal(headers["Content-Type"], undefined);
			} else {
				assert.equal(headers["Content-Type"], "application/json");
				assert.deepEqual(JSON.parse(bodyText(call)), c.body);
			}
		});
	}
});

describe("ApiClient base URL and headers", () => {
	test("trailing slashes and a path prefix are normalised, query and fragment dropped", async () => {
		const { api, t } = make([jsonResponse(200, me)], { baseUrl: "  https://ct.example.org/canvas//?x=1#frag " });
		assert.equal(api.baseUrl, "https://ct.example.org/canvas");
		await api.me();
		assert.equal(t.calls[0]!.url, "https://ct.example.org/canvas/api/me");
	});

	test("an invalid server address is rejected up front", () => {
		for (const bad of ["", "not a url", "ftp://host", "javascript:alert(1)", "https://user:pw@host"]) {
			assert.throws(() => new ApiClient({ baseUrl: bad, transport: scriptedTransport().transport, getToken: () => null }), Error, bad);
		}
	});

	test("clientName is sent as X-CT-Client", async () => {
		const { api, t } = make([jsonResponse(200, me)], { clientName: "canvoyage/0.1.0" });
		await api.me();
		assert.equal(t.calls[0]!.headers!["X-CT-Client"], "canvoyage/0.1.0");
	});

	test("path and query values are percent-encoded", async () => {
		const { api, t } = make([emptyResponse(204), jsonResponse(200, { users: [] })]);
		await api.removeFriend("a/b c?x#y");
		await api.catalog("a b&c=d");
		assert.equal(new URL(t.calls[0]!.url).pathname, "/api/friends/a%2Fb%20c%3Fx%23y");
		assert.equal(new URL(t.calls[1]!.url).search, "?q=a%20b%26c%3Dd");
	});

	test("the token is read fresh on every request", async () => {
		let token = "first";
		const { api, t } = make([jsonResponse(200, me), jsonResponse(200, me)], { getToken: () => token });
		await api.me();
		token = "second";
		await api.me();
		assert.equal(t.calls[0]!.headers!.Authorization, "Bearer first");
		assert.equal(t.calls[1]!.headers!.Authorization, "Bearer second");
	});
});

describe("ApiClient lookups that return null", () => {
	test("lookupUser: 404 is null, other errors throw", async () => {
		const { api } = make([jsonResponse(404, errorBody("not_found")), jsonResponse(403, errorBody("forbidden"))]);
		assert.equal(await api.lookupUser("ghost"), null);
		await assert.rejects(api.lookupUser("x"), (e: unknown) => isApiError(e) && e.code === "forbidden" && e.status === 403);
	});

	test("linkInfo: 404 and 410 are null, 500 throws", async () => {
		const clock = new ManualClock();
		const { api } = make(
			[jsonResponse(404, errorBody("not_found")), jsonResponse(410, errorBody("expired")), jsonResponse(500, errorBody("server_error")), jsonResponse(500, errorBody("server_error")), jsonResponse(500, errorBody("server_error"))],
			{ clock },
		);
		assert.equal(await api.linkInfo("a"), null);
		assert.equal(await api.linkInfo("b"), null);
		await assert.rejects(runWithClock(clock, api.linkInfo("c")), (e: unknown) => isApiError(e) && e.status === 500);
	});

	test("headBlob: 404 is null, 200 reports Content-Length", async () => {
		const { api, t } = make([emptyResponse(404), emptyResponse(200, { "content-length": "1234" })]);
		assert.equal(await api.headBlob(project.id, "ab".repeat(32)), null);
		assert.deepEqual(await api.headBlob(project.id, "ab".repeat(32)), { size: 1234 });
		assert.equal(t.calls[0]!.method, "HEAD");
		assert.equal(parsed(t.calls[0]!).path, `/api/projects/${project.id}/blobs/${"ab".repeat(32)}`);
	});

	test("headBlob without a usable Content-Length reports size 0", async () => {
		const { api } = make([emptyResponse(200), emptyResponse(200, { "content-length": "nope" })]);
		assert.deepEqual(await api.headBlob(project.id, "ab".repeat(32)), { size: 0 });
		assert.deepEqual(await api.headBlob(project.id, "ab".repeat(32)), { size: 0 });
	});
});

describe("ApiClient blobs and export", () => {
	const hash = "0f".repeat(32);

	test("putBlob sends raw bytes with a percent-encoded X-CT-Name and returns the server info", async () => {
		const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
		const { api, t } = make([jsonResponse(201, { hash, size: 256, mime: "image/png" })]);
		const info = await api.putBlob(project.id, hash, "Привет мир (1).png", bytes);
		assert.deepEqual(info, { hash, size: 256, mime: "image/png" });
		const call = t.calls[0]!;
		assert.equal(call.method, "PUT");
		assert.equal(parsed(call).path, `/api/projects/${project.id}/blobs/${hash}`);
		assert.equal(call.headers!["X-CT-Name"], encodeURIComponent("Привет мир (1).png"));
		assert.equal(decodeURIComponent(call.headers!["X-CT-Name"]!), "Привет мир (1).png");
		assert.equal(call.headers!["Content-Type"], "application/octet-stream");
		assert.equal(call.headers!.Authorization, `Bearer ${TOKEN}`);
		assert.ok(call.body instanceof Uint8Array);
		assert.deepEqual([...(call.body as Uint8Array)], [...bytes]);
		assert.ok(!call.url.includes(TOKEN));
	});

	test("putBlob header encoding survives quotes, slashes, newlines and emoji", async () => {
		const name = 'we"ird/na\nme 😀.png';
		const { api, t } = make([jsonResponse(200, { hash, size: 1, mime: "image/png" })]);
		await api.putBlob(project.id, hash, name, new Uint8Array(1));
		const header = t.calls[0]!.headers!["X-CT-Name"]!;
		assert.match(header, /^[\x21-\x7e]+$/, "only printable ASCII in a header value");
		assert.equal(decodeURIComponent(header), name);
	});

	test("putBlob retries network errors and 5xx (max 3 attempts) but never 4xx", async () => {
		const clock = new ManualClock();
		const ok = jsonResponse(201, { hash, size: 3, mime: "image/png" });
		{
			const { api, t } = make([new Error("ECONNRESET"), jsonResponse(503, errorBody("server_error")), ok], { clock });
			const info = await runWithClock(clock, api.putBlob(project.id, hash, "a.png", new Uint8Array(3)));
			assert.equal(info.size, 3);
			assert.equal(t.calls.length, 3);
		}
		{
			const { api, t } = make([new Error("down"), new Error("down"), new Error("down"), ok], { clock });
			await assert.rejects(
				runWithClock(clock, api.putBlob(project.id, hash, "a.png", new Uint8Array(3))),
				(e: unknown) => isApiError(e) && e.code === "network" && e.status === 0,
			);
			assert.equal(t.calls.length, 3, "gives up after 3 attempts");
			assert.equal(t.remaining(), 1);
		}
		for (const [status, code] of [[400, "invalid_hash"], [413, "too_large"], [415, "unsupported_type"], [413, "quota_exceeded"], [403, "forbidden"], [429, "rate_limited"]] as const) {
			const { api, t } = make([jsonResponse(status, errorBody(code)), ok], { clock });
			await assert.rejects(api.putBlob(project.id, hash, "a.png", new Uint8Array(3)), (e: unknown) => isApiError(e) && e.code === code && e.status === status);
			assert.equal(t.calls.length, 1, `${status} ${code} must not be retried`);
		}
	});

	test("putBlob retries wait backoffMs(0), then backoffMs(1)", async () => {
		const clock = new ManualClock(1000);
		const times: number[] = [];
		const step = (response: HttpResponse | Error): TransportStep => (): HttpResponse => {
			times.push(clock.now() - 1000);
			if (response instanceof Error) throw response;
			return response;
		};
		const { api } = make(
			[step(new Error("x")), step(jsonResponse(500, errorBody("server_error"))), step(jsonResponse(201, { hash, size: 1, mime: "text/plain" }))],
			{ clock },
		);
		await runWithClock(clock, api.putBlob(project.id, hash, "a.txt", new Uint8Array(1)));
		assert.deepEqual(times, [0, backoffMs(0, () => 0.5), backoffMs(0, () => 0.5) + backoffMs(1, () => 0.5)]);
		assert.deepEqual(times, [0, 1000, 3000]);
	});

	test("getBlob and downloadExport return the exact bytes", async () => {
		const bytes = Uint8Array.from({ length: 1000 }, (_, i) => (i * 7) % 256);
		const { api, t } = make([bytesResponse(200, bytes), bytesResponse(200, bytes)]);
		assert.deepEqual([...(await api.getBlob(project.id, hash))], [...bytes]);
		assert.deepEqual([...(await api.downloadExport(project.id))], [...bytes]);
		assert.equal(parsed(t.calls[0]!).path, `/api/projects/${project.id}/blobs/${hash}`);
		assert.equal(parsed(t.calls[1]!).path, `/api/projects/${project.id}/export`);
		assert.equal(t.calls[0]!.headers!.Accept, "*/*");
		assert.equal(t.calls[0]!.headers!.Authorization, `Bearer ${TOKEN}`);
	});

	test("getBlob maps 404 to not_found and does not retry it", async () => {
		const { api, t } = make([jsonResponse(404, errorBody("not_found", "no such blob")), emptyResponse(200)]);
		await assert.rejects(api.getBlob(project.id, hash), (e: unknown) => isApiError(e) && e.code === "not_found" && e.message === "no such blob");
		assert.equal(t.calls.length, 1);
	});

	test("an upload response without hash and size is a bad_response", async () => {
		const { api } = make([jsonResponse(201, { ok: true })]);
		await assert.rejects(api.putBlob(project.id, hash, "a.png", new Uint8Array(1)), (e: unknown) => isApiError(e) && e.code === "bad_response");
	});
});

describe("ApiClient error mapping", () => {
	test("JSON error bodies keep their code and message", async () => {
		const table: Array<[number, string]> = [
			[400, "bad_request"],
			[403, "banned"],
			[403, "forbidden"],
			[404, "not_found"],
			[409, "conflict"],
			[410, "expired"],
			[413, "too_large"],
			[413, "quota_exceeded"],
			[415, "unsupported_type"],
			[404, "github_disabled"],
		];
		for (const [status, code] of table) {
			const { api } = make([jsonResponse(status, errorBody(code, `msg ${code}`))]);
			await assert.rejects(api.createProject("x"), (e: unknown) => {
				assert.ok(e instanceof ApiError);
				assert.equal(e.status, status);
				assert.equal(e.code, code);
				assert.equal(e.message, `msg ${code}`);
				return true;
			});
		}
	});

	test("non-JSON error bodies fall back to a code derived from the status", async () => {
		const table: Array<[number, string]> = [
			[400, "bad_request"],
			[403, "forbidden"],
			[404, "not_found"],
			[409, "conflict"],
			[410, "expired"],
			[413, "too_large"],
			[415, "unsupported_type"],
			[418, "http_418"],
		];
		for (const [status, code] of table) {
			const { api } = make([textResponse(status, "<html><body>proxy says no</body></html>")]);
			await assert.rejects(api.createProject("x"), (e: unknown) => isApiError(e) && e.status === status && e.code === code && e.message === `HTTP ${status}`);
		}
		// a short plain-text body is shown, an HTML page is not
		const { api } = make([textResponse(403, "plain words from a proxy")]);
		await assert.rejects(api.createProject("x"), (e: unknown) => isApiError(e) && e.code === "forbidden" && e.message === "plain words from a proxy");
	});

	test("a 5xx with a non-JSON body ends as server_error after the retries", async () => {
		const clock = new ManualClock();
		const { api, t } = make([textResponse(502, "<html>Bad gateway</html>"), textResponse(502, "<html>Bad gateway</html>"), textResponse(502, "<html>Bad gateway</html>")], { clock });
		await assert.rejects(runWithClock(clock, api.me()), (e: unknown) => isApiError(e) && e.status === 502 && e.code === "server_error" && e.message === "HTTP 502");
		assert.equal(t.calls.length, 3);
	});

	test("an empty error body and malformed JSON are tolerated", async () => {
		const { api } = make([emptyResponse(409), textResponse(400, "{not json"), jsonResponse(400, { error: "flat string" }), jsonResponse(400, { error: { code: 7 } })]);
		await assert.rejects(api.createProject("x"), (e: unknown) => isApiError(e) && e.code === "conflict" && e.message === "HTTP 409");
		await assert.rejects(api.createProject("x"), (e: unknown) => isApiError(e) && e.code === "bad_request");
		await assert.rejects(api.createProject("x"), (e: unknown) => isApiError(e) && e.code === "bad_request");
		await assert.rejects(api.createProject("x"), (e: unknown) => isApiError(e) && e.code === "bad_request");
	});

	test("429 becomes rate_limited with Retry-After in seconds (number or HTTP date), and is not retried", async () => {
		const now = Date.parse("2026-01-01T00:00:00Z");
		const clock = new ManualClock(now);
		const { api, t } = make(
			[
				jsonResponse(429, errorBody("rate_limited", "slow down"), { "retry-after": "17" }),
				jsonResponse(429, errorBody("rate_limited"), { "retry-after": new Date(now + 6000).toUTCString() }),
				jsonResponse(429, errorBody("rate_limited")),
				jsonResponse(429, errorBody("whatever")),
				jsonResponse(200, me),
			],
			{ clock },
		);
		await assert.rejects(api.me(), (e: unknown) => isApiError(e) && e.code === "rate_limited" && e.status === 429 && e.retryAfter === 17 && e.message === "slow down");
		await assert.rejects(api.me(), (e: unknown) => isApiError(e) && e.code === "rate_limited" && e.retryAfter === 6);
		await assert.rejects(api.me(), (e: unknown) => isApiError(e) && e.code === "rate_limited" && e.retryAfter === undefined);
		await assert.rejects(api.me(), (e: unknown) => isApiError(e) && e.code === "rate_limited");
		assert.equal(t.calls.length, 4, "no automatic retries on 429");
	});

	test("a 2xx answer that is not the documented shape is a bad_response", async () => {
		const { api } = make([
			textResponse(200, "<html>captive portal</html>"),
			jsonResponse(200, { nope: true }),
			jsonResponse(200, ["not", "an", "object"]),
			emptyResponse(200),
			jsonResponse(200, { projects: "x" }),
		]);
		await assert.rejects(api.config(), (e: unknown) => isApiError(e) && e.code === "bad_response");
		await assert.rejects(api.me(), (e: unknown) => isApiError(e) && e.code === "bad_response");
		await assert.rejects(api.config(), (e: unknown) => isApiError(e) && e.code === "bad_response");
		await assert.rejects(api.config(), (e: unknown) => isApiError(e) && e.code === "bad_response");
		await assert.rejects(api.listProjects(), (e: unknown) => isApiError(e) && e.code === "bad_response");
	});

	test("isTransientApiError", () => {
		assert.equal(isTransientApiError(new ApiError(0, "network")), true);
		assert.equal(isTransientApiError(new ApiError(429, "rate_limited")), true);
		assert.equal(isTransientApiError(new ApiError(503, "server_error")), true);
		assert.equal(isTransientApiError(new ApiError(404, "not_found")), false);
		assert.equal(isTransientApiError(new Error("x")), false);
	});
});

describe("ApiClient unauthorized handling", () => {
	test("401 calls onUnauthorized once and throws ApiError('unauthorized')", async () => {
		let calls = 0;
		const { api } = make([jsonResponse(401, errorBody("unauthorized", "token expired"))], { onUnauthorized: () => calls++ });
		await assert.rejects(api.me(), (e: unknown) => isApiError(e) && e.code === "unauthorized" && e.status === 401 && e.message === "token expired");
		assert.equal(calls, 1);
	});

	test("a 401 is never retried, even for GET", async () => {
		const { api, t } = make([jsonResponse(401, errorBody("unauthorized")), jsonResponse(200, me)]);
		await assert.rejects(api.me());
		assert.equal(t.calls.length, 1);
	});

	test("repeated 401 for the same token reports once; a new token or a success re-arms it", async () => {
		let token = "t1";
		let calls = 0;
		const { api } = make(
			[
				jsonResponse(401, errorBody("unauthorized")),
				jsonResponse(401, errorBody("unauthorized")),
				jsonResponse(401, errorBody("unauthorized")),
				jsonResponse(200, me),
				jsonResponse(401, errorBody("unauthorized")),
			],
			{ getToken: () => token, onUnauthorized: () => calls++ },
		);
		await assert.rejects(api.me());
		await assert.rejects(api.me());
		assert.equal(calls, 1, "same token: reported once");
		token = "t2";
		await assert.rejects(api.me());
		assert.equal(calls, 2, "new token: reported again");
		await api.me();
		await assert.rejects(api.me());
		assert.equal(calls, 3, "after a success the next 401 is reported again");
	});

	test("without a token the request fails fast, without touching the network", async () => {
		let calls = 0;
		const { api, t } = make([jsonResponse(200, me)], { getToken: () => null, onUnauthorized: () => calls++ });
		await assert.rejects(api.me(), (e: unknown) => isApiError(e) && e.code === "unauthorized" && e.status === 401);
		await assert.rejects(api.friends(), (e: unknown) => isApiError(e) && e.code === "unauthorized");
		assert.equal(t.calls.length, 0);
		assert.equal(calls, 1);
	});

	test("public endpoints work without a token and never report unauthorized", async () => {
		let calls = 0;
		const { api, t } = make([jsonResponse(200, config), jsonResponse(401, errorBody("unauthorized"))], { getToken: () => null, onUnauthorized: () => calls++ });
		assert.deepEqual(await api.config(), config);
		assert.equal(t.calls[0]!.headers!.Authorization, undefined);
		await assert.rejects(api.config(), (e: unknown) => isApiError(e) && e.code === "unauthorized");
		assert.equal(calls, 0);
	});

	test("a throwing onUnauthorized handler does not hide the ApiError", async () => {
		const log = memoryLogger();
		const { api } = make([jsonResponse(401, errorBody("unauthorized"))], {
			log,
			onUnauthorized: () => {
				throw new Error("handler exploded");
			},
		});
		await assert.rejects(api.me(), (e: unknown) => isApiError(e) && e.code === "unauthorized");
		assert.ok(log.has("onUnauthorized handler failed", "error"));
	});

	test("a throwing getToken is treated as signed out", async () => {
		const log = memoryLogger();
		let calls = 0;
		const { api, t } = make([], {
			log,
			onUnauthorized: () => calls++,
			getToken: () => {
				throw new Error("keychain locked");
			},
		});
		await assert.rejects(api.me(), (e: unknown) => isApiError(e) && e.code === "unauthorized");
		assert.equal(t.calls.length, 0);
		assert.equal(calls, 1);
		assert.ok(log.has("getToken failed", "error"));
	});
});

describe("ApiClient retries and timeouts", () => {
	test("idempotent GET retries network errors twice, then succeeds", async () => {
		const clock = new ManualClock();
		const { api, t } = make([new Error("ECONNRESET"), new TypeError("fetch failed"), jsonResponse(200, me)], { clock });
		assert.deepEqual(await runWithClock(clock, api.me()), me);
		assert.equal(t.calls.length, 3);
	});

	test("GET gives up after 3 attempts with a network error", async () => {
		const clock = new ManualClock();
		const { api, t } = make([new Error("a"), new Error("b"), new Error("c"), jsonResponse(200, me)], { clock });
		await assert.rejects(runWithClock(clock, api.me()), (e: unknown) => isApiError(e) && e.status === 0 && e.code === "network" && e.message === "c");
		assert.equal(t.calls.length, 3);
	});

	test("GET retries 5xx and returns the last error when all attempts fail", async () => {
		const clock = new ManualClock();
		const { api, t } = make([jsonResponse(500, errorBody("server_error", "boom")), jsonResponse(502, errorBody("server_error", "bad gateway")), jsonResponse(503, errorBody("server_error", "unavailable"), { "retry-after": "2" })], { clock });
		await assert.rejects(runWithClock(clock, api.listProjects()), (e: unknown) => isApiError(e) && e.status === 503 && e.code === "server_error" && e.message === "unavailable" && e.retryAfter === 2);
		assert.equal(t.calls.length, 3);
	});

	test("GET does not retry 4xx", async () => {
		const clock = new ManualClock();
		const { api, t } = make([jsonResponse(404, errorBody("not_found")), jsonResponse(200, me)], { clock });
		await assert.rejects(runWithClock(clock, api.getProject(project.id)));
		assert.equal(t.calls.length, 1);
	});

	test("POST, PATCH and DELETE are never retried, not even on 5xx or network errors", async () => {
		const clock = new ManualClock();
		const { api, t } = make([jsonResponse(500, errorBody("server_error")), new Error("reset"), jsonResponse(502, errorBody("server_error")), jsonResponse(200, { project })], { clock });
		await assert.rejects(api.createProject("x"), (e: unknown) => isApiError(e) && e.status === 500);
		await assert.rejects(api.renameProject(project.id, "x"), (e: unknown) => isApiError(e) && e.code === "network");
		await assert.rejects(api.deleteProject(project.id), (e: unknown) => isApiError(e) && e.status === 502);
		assert.equal(t.calls.length, 3);
	});

	test("a request that never answers times out (and a hung GET is retried)", async () => {
		const clock = new ManualClock();
		const hang = (): Promise<HttpResponse> => new Promise(() => {});
		const { api, t } = make([hang, hang, hang], { clock, requestTimeoutMs: 5000 });
		await assert.rejects(runWithClock(clock, api.me()), (e: unknown) => isApiError(e) && e.code === "timeout" && e.status === 0);
		assert.equal(t.calls.length, 3);
	});

	test("a late answer after the timeout is ignored", async () => {
		const clock = new ManualClock();
		let release: (response: HttpResponse) => void = () => {};
		const slow = (): Promise<HttpResponse> => new Promise((resolve) => (release = resolve));
		const { api } = make([slow], { clock, requestTimeoutMs: 1000 });
		const pending = api.createProject("x");
		pending.catch(() => {});
		await sleep(5);
		clock.advance(1000);
		await assert.rejects(pending, (e: unknown) => isApiError(e) && e.code === "timeout");
		release(jsonResponse(201, { project }));
		await sleep(5);
	});

	test("request timers are cleared when the request completes", async () => {
		const clock = new ManualClock();
		const { api } = make([jsonResponse(200, me)], { clock });
		await api.me();
		assert.equal(clock.pendingCount, 0);
	});

	test("updateMe falls back to GET /api/me when the server answers 204", async () => {
		const { api, t } = make([emptyResponse(204), jsonResponse(200, me)]);
		assert.deepEqual(await api.updateMe({ name: "Alice" }), me);
		assert.equal(t.calls.length, 2);
		assert.equal(t.calls[1]!.method, "GET");
	});
});
