import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { signJwt } from "../src/auth/jwt.ts";
import { GithubEmulator, type GithubUserSpec, type PollStep } from "./helpers/github-emulator.ts";
import { ManualClock, startTestServer, type TestServer } from "./helpers/server.ts";

const DAY = 86_400_000;

describe("GitHub device flow", () => {
	let github: GithubEmulator;
	let ts: TestServer;
	const alice: GithubUserSpec = { id: 1001, login: "Alice-Dev", name: "Alice Liddell", avatarUrl: "https://avatars.example/alice.png", following: ["bob", "carol"], followers: ["bob", "dave"] };
	const bob: GithubUserSpec = { id: 1002, login: "bob", name: null, following: ["Alice-Dev"], followers: ["alice-dev"] };

	before(async () => {
		github = await GithubEmulator.start();
		ts = await startTestServer({ githubClientId: "client-xyz", githubApiBase: github.url, githubOauthBase: github.url });
	});
	after(async () => {
		await ts.cleanup();
		await github.close();
	});

	async function loginWithGithub(user: GithubUserSpec, steps: PollStep[] = ["ok"]): Promise<{ token: string; user: any }> {
		github.enqueueDevice(steps, user);
		const start = await ts.api.post("/api/auth/device/start");
		assert.equal(start.status, 200, start.text);
		let last: any;
		for (let i = 0; i < steps.length; i++) {
			last = await ts.api.post("/api/auth/device/poll", { deviceCode: start.json.deviceCode });
			assert.equal(last.status, 200, last.text);
		}
		assert.equal(last.json.status, "ok", JSON.stringify(last.json));
		return last.json;
	}

	it("start returns the codes, asks GitHub with our client id and NO scope", async () => {
		github.enqueueDevice(["pending"]);
		const r = await ts.api.post("/api/auth/device/start");
		assert.equal(r.status, 200);
		assert.match(r.json.deviceCode, /^device-code-/);
		assert.match(r.json.userCode, /^ABCD-/);
		assert.equal(r.json.verificationUri, "https://github.test/login/device");
		assert.equal(r.json.expiresIn, 900);
		assert.equal(r.json.interval, 5);
		const asked = github.requests.filter((q) => q.path === "/login/device/code").at(-1);
		assert.ok(asked?.form);
		assert.equal(asked.form.get("client_id"), "client-xyz");
		assert.equal(asked.form.has("scope"), false, "the login must be requested without any scope");
	});

	it("maps pending, slow_down, denied and expired answers", async () => {
		for (const [step, expected] of [
			["pending", "pending"],
			["slow_down", "slow_down"],
			["denied", "denied"],
			["expired", "expired"],
		] as const) {
			github.enqueueDevice([step]);
			const start = await ts.api.post("/api/auth/device/start");
			const poll = await ts.api.post("/api/auth/device/poll", { deviceCode: start.json.deviceCode });
			assert.equal(poll.status, 200);
			assert.deepEqual(poll.json, { status: expected });
		}
	});

	it("follows a scripted sequence and finally signs the user in", async () => {
		github.enqueueDevice(["pending", "slow_down", "ok"], alice);
		const start = await ts.api.post("/api/auth/device/start");
		const code = start.json.deviceCode;
		assert.equal((await ts.api.post("/api/auth/device/poll", { deviceCode: code })).json.status, "pending");
		assert.equal((await ts.api.post("/api/auth/device/poll", { deviceCode: code })).json.status, "slow_down");
		const done = await ts.api.post("/api/auth/device/poll", { deviceCode: code });
		assert.equal(done.json.status, "ok");
		assert.equal(done.json.user.id, "gh:1001");
		assert.equal(done.json.user.login, "alice-dev", "logins are lower-case");
		assert.equal(done.json.user.name, "Alice Liddell");
		assert.equal(done.json.user.avatarUrl, "https://avatars.example/alice.png");
		assert.match(done.json.user.color, /^#[0-9a-f]{6}$/);
		const me = await ts.api.get("/api/me", done.json.token);
		assert.equal(me.status, 200);
		assert.equal(me.json.user.id, "gh:1001");
		assert.deepEqual(me.json.settings, { listed: false });
	});

	it("uses the GitHub token once, never stores or logs it, and prepares mutual-follow suggestions", async () => {
		const a = await loginWithGithub(alice);
		await ts.srv.app.background.idle();
		const userCalls = github.requests.filter((q) => q.path === "/user");
		assert.ok(userCalls.length >= 1);
		const githubToken = userCalls.at(-1)?.authorization?.replace("Bearer ", "") ?? "";
		assert.match(githubToken, /^gho_emulated_1001_/);
		for (const route of ["/user/following", "/user/followers"]) {
			const call = github.requests.filter((q) => q.path === route).at(-1);
			assert.equal(call?.authorization, `Bearer ${githubToken}`, `${route} read with the same token`);
		}
		// The token is nowhere in the logs or in the database files.
		assert.ok(!ts.logs.join("\n").includes(githubToken));
		const dataDir = ts.srv.config.dataDir;
		for (const name of fs.readdirSync(dataDir)) {
			const file = path.join(dataDir, name);
			if (fs.statSync(file).isFile()) assert.ok(!fs.readFileSync(file).includes(Buffer.from(githubToken)), `${name} must not contain the GitHub token`);
		}
		// Bob registers; alice and bob follow each other, dave (mutual of nobody registered) does not show up.
		await loginWithGithub(bob);
		await ts.srv.app.background.idle();
		const suggestions = await ts.api.get("/api/friends/suggestions", a.token);
		assert.equal(suggestions.status, 200);
		assert.deepEqual(
			suggestions.json.users.map((u: any) => u.login),
			["bob"],
		);
	});

	it("keeps a name the user chose across later logins", async () => {
		const first = await loginWithGithub({ id: 2001, login: "carol", name: "Carol GitHub" });
		const patched = await ts.api.patch("/api/me", { name: "Carol Custom" }, first.token);
		assert.equal(patched.status, 200);
		const second = await loginWithGithub({ id: 2001, login: "carol", name: "Carol Renamed On GitHub" });
		assert.equal(second.user.name, "Carol Custom");
		assert.equal(second.user.id, first.user.id);
	});

	it("handles a login that moved to another GitHub account", async () => {
		await loginWithGithub({ id: 3001, login: "shared-name", name: "Old owner" });
		const newOwner = await loginWithGithub({ id: 3002, login: "shared-name", name: "New owner" });
		assert.equal(newOwner.user.login, "shared-name");
		const lookup = await ts.api.get("/api/users/lookup?login=shared-name", newOwner.token);
		assert.equal(lookup.json.user.id, "gh:3002");
	});

	it("answers `expired` for device codes it never issued, without calling GitHub", async () => {
		const before = github.count("/login/oauth/access_token");
		const r = await ts.api.post("/api/auth/device/poll", { deviceCode: "made-up-code" });
		assert.equal(r.status, 200);
		assert.deepEqual(r.json, { status: "expired" });
		assert.equal(github.count("/login/oauth/access_token"), before);
	});

	it("validates the poll body", async () => {
		assert.equal((await ts.api.post("/api/auth/device/poll", {})).status, 400);
		assert.equal((await ts.api.post("/api/auth/device/poll", { deviceCode: 5 })).status, 400);
		assert.equal((await ts.api.call("POST", "/api/auth/device/poll", { raw: "{not json", headers: { "Content-Type": "application/json" } })).status, 400);
	});

	it("does not leak GitHub failures", async () => {
		github.failAll = 500;
		try {
			const r = await ts.api.post("/api/auth/device/start");
			assert.equal(r.status, 500);
			assert.equal(r.json.error.code, "server_error");
			assert.ok(!r.text.includes("emulated failure"));
		} finally {
			github.failAll = null;
		}
	});

	it("a banned account cannot log in through GitHub", async () => {
		const user = await loginWithGithub({ id: 4001, login: "troll", name: "Troll" });
		const ban = await ts.api.call("POST", `/api/admin/users/${encodeURIComponent(user.user.id)}/ban`, { token: ts.srv.adminToken, body: { banned: true, reason: "spam" } });
		assert.equal(ban.status, 204);
		github.enqueueDevice(["ok"], { id: 4001, login: "troll", name: "Troll" });
		const start = await ts.api.post("/api/auth/device/start");
		const poll = await ts.api.post("/api/auth/device/poll", { deviceCode: start.json.deviceCode });
		assert.equal(poll.status, 403);
		assert.equal(poll.json.error.code, "banned");
	});

	it("reports GitHub login as disabled when no client id is configured", async () => {
		const plain = await startTestServer();
		try {
			const cfg = await plain.api.get("/api/config");
			assert.equal(cfg.json.githubEnabled, false);
			const r = await plain.api.post("/api/auth/device/start");
			assert.equal(r.status, 404);
			assert.equal(r.json.error.code, "github_disabled");
			assert.equal((await plain.api.post("/api/auth/device/poll", { deviceCode: "x" })).json.error.code, "github_disabled");
		} finally {
			await plain.cleanup();
		}
		assert.equal((await ts.api.get("/api/config")).json.githubEnabled, true);
	});
});

describe("a private server (CT_ALLOWED_LOGINS)", () => {
	let github: GithubEmulator;
	let ts: TestServer;
	const spec = (id: number, login: string): GithubUserSpec => ({ id, login, name: login, following: [], followers: [] });

	before(async () => {
		github = await GithubEmulator.start();
		ts = await startTestServer({ githubClientId: "c", githubApiBase: github.url, githubOauthBase: github.url, allowedLogins: ["Alice-Dev", "@bob"] });
	});
	after(async () => {
		await ts.cleanup();
		await github.close();
	});

	async function poll(user: GithubUserSpec): Promise<{ status: number; json: any }> {
		github.enqueueDevice(["ok"], user);
		const start = await ts.api.post("/api/auth/device/start");
		return ts.api.post("/api/auth/device/poll", { deviceCode: start.json.deviceCode });
	}

	it("lets people on the list sign in (case does not matter) and refuses everybody else before any account exists", async () => {
		const ok = await poll(spec(1, "ALICE-dev"));
		assert.equal(ok.status, 200, JSON.stringify(ok.json));
		assert.equal(ok.json.status, "ok");

		const denied = await poll(spec(2, "mallory"));
		assert.equal(denied.status, 403, JSON.stringify(denied.json));
		assert.equal(denied.json.error.code, "forbidden");
		assert.match(denied.json.error.message, /private/);
		assert.equal(ts.srv.app.db.get("SELECT 1 AS x FROM users WHERE lower(login) = 'mallory'"), undefined, "no account was created");
		const audit = ts.srv.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'login.denied'");
		assert.equal(audit?.n, 1, "the attempt is in the audit log");
	});

	it("takes access away at once when somebody is removed from the list, whatever their token says", async () => {
		const bob = await poll(spec(3, "bob"));
		assert.equal(bob.json.status, "ok");
		assert.equal((await ts.api.get("/api/me", bob.json.token)).status, 200);

		ts.srv.app.cfg.allowedLogins = ["alice-dev"]; // the owner edits the list and restarts the server
		const after = await ts.api.get("/api/me", bob.json.token);
		assert.equal(after.status, 403);
		assert.match(after.json.error.message, /private/);

		ts.srv.app.cfg.allowedLogins = ["alice-dev", "bob"];
		assert.equal((await ts.api.get("/api/me", bob.json.token)).status, 200, "and back again when the list says so");
	});

	it("does not touch guests, who are bound to one project by their invitation", async () => {
		const alice = await poll(spec(4, "alice-dev"));
		const created = await ts.api.post("/api/projects", { name: "Board" }, alice.json.token);
		assert.equal(created.status, 200, created.text);
		const projectId = created.json.project.id;
		const link = await ts.api.post(`/api/projects/${projectId}/links`, { role: "editor", ttlHours: 24, maxUses: 2, guestAllowed: true }, alice.json.token);
		assert.ok(link.status === 200 || link.status === 201, link.text);
		const code = link.json.link?.code ?? link.json.code;
		const guest = await ts.api.post("/api/auth/guest", { code, name: "Visitor" });
		assert.equal(guest.status, 200, guest.text);
		assert.equal((await ts.api.get("/api/me", guest.json.token)).status, 200);
	});
});
describe("dev login", () => {
	it("is a 404 unless CT_DEV_LOGIN is on", async () => {
		const ts = await startTestServer({ devLogin: false });
		try {
			const r = await ts.api.post("/api/auth/dev", { login: "alice" });
			assert.equal(r.status, 404);
			assert.equal(r.json.error.code, "not_found");
			assert.equal((await ts.api.get("/api/config")).json.devLogin, false);
		} finally {
			await ts.cleanup();
		}
	});

	it("signs in a user, validates names and reuses the account", async () => {
		const ts = await startTestServer();
		try {
			assert.equal((await ts.api.get("/api/config")).json.devLogin, true);
			const a = await ts.api.dev("alice", "Alice");
			assert.equal(a.user.id, "dev:alice");
			assert.equal(a.user.name, "Alice");
			const again = await ts.api.dev("alice");
			assert.equal(again.user.id, "dev:alice");
			for (const bad of ["", "Bad Name", "with/slash", "x".repeat(60), "~tilde", "guest-abc", "ünï"]) {
				const r = await ts.api.post("/api/auth/dev", { login: bad });
				assert.equal(r.status, 400, `login ${JSON.stringify(bad)}`);
			}
			assert.equal((await ts.api.post("/api/auth/dev", { login: "ok", name: "\u0000\u0001" })).status, 400);
			assert.equal((await ts.api.post("/api/auth/dev", {})).status, 400);
		} finally {
			await ts.cleanup();
		}
	});

	it("refuses a login that belongs to a GitHub account", async () => {
		const github = await GithubEmulator.start();
		const ts = await startTestServer({ githubClientId: "c", githubApiBase: github.url, githubOauthBase: github.url });
		try {
			github.enqueueDevice(["ok"], { id: 77, login: "taken", name: "Taken" });
			const start = await ts.api.post("/api/auth/device/start");
			assert.equal((await ts.api.post("/api/auth/device/poll", { deviceCode: start.json.deviceCode })).json.status, "ok");
			const r = await ts.api.post("/api/auth/dev", { login: "taken" });
			assert.equal(r.status, 409);
			assert.equal(r.json.error.code, "conflict");
		} finally {
			await ts.cleanup();
			await github.close();
		}
	});
});

describe("session tokens", () => {
	let ts: TestServer;
	const clock = new ManualClock();
	before(async () => {
		ts = await startTestServer({ clock });
	});
	after(async () => ts.cleanup());

	it("requires a valid bearer token", async () => {
		for (const token of [undefined, "", "garbage", "a.b.c", "Bearer x"]) {
			const r = await ts.api.call("GET", "/api/me", { headers: token === undefined ? {} : { Authorization: token } });
			assert.equal(r.status, 401, `Authorization: ${token}`);
			assert.equal(r.json.error.code, "unauthorized");
		}
		const alice = await ts.login("alice");
		const wrongScheme = await ts.api.call("GET", "/api/me", { headers: { Authorization: `Basic ${alice.token}` } });
		assert.equal(wrongScheme.status, 401);
		assert.equal((await alice.get("/api/me")).status, 200);
	});

	it("rejects tokens signed with another key", async () => {
		const now = Math.floor(clock.now() / 1000);
		const forged = signJwt({ sub: "dev:alice", tv: 0, iat: now, exp: now + 1000 }, Buffer.from("not the server key, but long enough!"));
		assert.equal((await ts.api.get("/api/me", forged)).status, 401);
	});

	it("rejects tokens of users that do not exist", async () => {
		const now = Math.floor(clock.now() / 1000);
		const read = fs.readFileSync(path.join(ts.srv.config.dataDir, "jwt-secret"), "utf8").trim();
		const ghost = signJwt({ sub: "dev:nobody", tv: 0, iat: now, exp: now + 1000 }, Buffer.from(read));
		assert.equal((await ts.api.get("/api/me", ghost)).status, 401);
	});

	it("expires after 30 days", async () => {
		const bob = await ts.login("bob");
		assert.equal((await bob.get("/api/me")).status, 200);
		clock.advance(29 * DAY);
		assert.equal((await bob.get("/api/me")).status, 200);
		clock.advance(2 * DAY);
		const late = await bob.get("/api/me");
		assert.equal(late.status, 401);
		assert.equal(late.json.error.code, "unauthorized");
		const fresh = await ts.login("bob");
		assert.equal((await fresh.get("/api/me")).status, 200);
	});

	it("logout-all revokes every token of the user, but not other users' tokens", async () => {
		const carol1 = await ts.login("carol");
		const carol2 = await ts.login("carol");
		const dave = await ts.login("dave");
		const out = await carol1.post("/api/auth/logout-all");
		assert.equal(out.status, 204);
		assert.equal((await carol1.get("/api/me")).status, 401);
		assert.equal((await carol2.get("/api/me")).status, 401);
		assert.equal((await dave.get("/api/me")).status, 200);
		const again = await ts.login("carol");
		assert.equal((await again.get("/api/me")).status, 200);
		assert.equal((await ts.api.post("/api/auth/logout-all")).status, 401, "needs a session");
	});

	it("a banned user is refused with `banned` on every request; after the ban is lifted the old session stays dead and signing in again works", async () => {
		const erin = await ts.login("erin");
		const admin = ts.srv.adminToken;
		const ban = await ts.api.call("POST", `/api/admin/users/${encodeURIComponent(erin.user.id)}/ban`, { token: admin, body: { banned: true, reason: "test" } });
		assert.equal(ban.status, 204);
		for (const [method, url] of [
			["GET", "/api/me"],
			["GET", "/api/projects"],
			["POST", "/api/projects"],
			["GET", "/api/friends"],
		] as const) {
			const r = await erin.call(method, url, method === "POST" ? { body: { name: "x" } } : {});
			assert.equal(r.status, 403, `${method} ${url}`);
			assert.equal(r.json.error.code, "banned");
		}
		const relogin = await ts.api.post("/api/auth/dev", { login: "erin" });
		assert.equal(relogin.status, 403, "dev login of a banned account");
		assert.equal(relogin.json.error.code, "banned");
		const unban = await ts.api.call("POST", `/api/admin/users/${encodeURIComponent(erin.user.id)}/ban`, { token: admin, body: { banned: false } });
		assert.equal(unban.status, 204);
		// A ban ends every session of the person: a token that was stolen or forgotten before it does not come back to life with the unban.
		const old = await erin.get("/api/me");
		assert.equal(old.status, 401, old.text);
		const fresh = await ts.login("erin");
		assert.equal((await fresh.get("/api/me")).status, 200);
	});
});

describe("profile", () => {
	let ts: TestServer;
	before(async () => {
		ts = await startTestServer();
	});
	after(async () => ts.cleanup());

	it("GET /api/me returns the user and settings", async () => {
		const alice = await ts.login("alice");
		const me = await alice.get("/api/me");
		assert.equal(me.status, 200);
		assert.equal(me.json.user.login, "alice");
		assert.deepEqual(me.json.settings, { listed: false });
	});

	it("PATCH /api/me changes name, colour and catalog listing, and validates input", async () => {
		const alice = await ts.login("alice");
		const r = await alice.patch("/api/me", { name: "  Alice   Wonder  ", color: "#AABBCC", listed: true });
		assert.equal(r.status, 200);
		assert.equal(r.json.user.name, "Alice Wonder");
		assert.equal(r.json.user.color, "#aabbcc");
		assert.deepEqual(r.json.settings, { listed: true });
		for (const body of [{ color: "red" }, { color: "#12345" }, { color: "#gggggg" }, { name: "" }, { name: 5 }, { name: "x".repeat(200) }, { listed: "yes" }]) {
			assert.equal((await alice.patch("/api/me", body)).status, 400, JSON.stringify(body));
		}
		const still = await alice.get("/api/me");
		assert.equal(still.json.user.name, "Alice Wonder");
		assert.equal((await ts.api.patch("/api/me", { name: "x" })).status, 401);
	});

	it("config is public and describes the limits", async () => {
		const cfg = await ts.api.get("/api/config");
		assert.equal(cfg.status, 200);
		assert.equal(cfg.json.name, "Canvoyage");
		assert.equal(cfg.json.protocol, 1);
		assert.equal(typeof cfg.json.serverVersion, "string");
		assert.deepEqual(Object.keys(cfg.json.limits).sort(), ["maxBlobBytes", "maxMembers", "maxMessageBytes", "maxProjectBytes"]);
		assert.equal(cfg.json.publicUrl, ts.srv.url);
		const health = await ts.api.get("/health");
		assert.equal(health.status, 200);
		assert.equal(health.json.ok, true);
		assert.equal(typeof health.json.version, "string");
	});

	it("writes logins to the audit log without any token", async () => {
		const frank = await ts.login("frank");
		const audit = await ts.api.get("/api/admin/audit?limit=50", ts.srv.adminToken);
		assert.equal(audit.status, 200);
		const login = audit.json.entries.find((e: any) => e.action === "login" && e.actor === frank.user.id);
		assert.ok(login, "the login is audited");
		assert.ok(!audit.text.includes(frank.token));
	});
});
