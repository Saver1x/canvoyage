import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { GithubEmulator } from "./helpers/github-emulator.ts";
import { startTestServer, type TestServer } from "./helpers/server.ts";

const logins = (users: any[]): string[] => users.map((u) => u.login);

describe("friends", () => {
	let ts: TestServer;
	before(async () => {
		ts = await startTestServer({ tuning: { maxPendingRequestsPerUser: 3 } });
	});
	after(async () => ts.cleanup());

	it("request, accept: both sides become friends and the lists reflect every step", async () => {
		const [a, b] = [await ts.login("fa1"), await ts.login("fb1")];
		const req = await a.post("/api/friends/requests", { login: "fb1" });
		assert.equal(req.status, 200);
		assert.deepEqual(req.json, { status: "pending" });
		assert.deepEqual(logins((await a.get("/api/friends")).json.outgoing.map((o: any) => o.user)), ["fb1"]);
		const incoming = (await b.get("/api/friends")).json.incoming;
		assert.deepEqual(logins(incoming.map((o: any) => o.user)), ["fa1"]);
		assert.equal(typeof incoming[0].at, "number");
		assert.equal((await b.post("/api/friends/requests/fa1/accept")).status, 204);
		for (const [me, other] of [[a, "fb1"], [b, "fa1"]] as const) {
			const lists = (await me.get("/api/friends")).json;
			assert.deepEqual(logins(lists.friends.map((f: any) => f.user)), [other]);
			assert.equal(typeof lists.friends[0].since, "number");
			assert.deepEqual(lists.incoming, []);
			assert.deepEqual(lists.outgoing, []);
			assert.deepEqual(lists.blocked, []);
		}
	});

	it("a request is idempotent, and a request in the opposite direction accepts at once", async () => {
		const [a, b] = [await ts.login("fa2"), await ts.login("fb2")];
		assert.equal((await a.post("/api/friends/requests", { login: "fb2" })).json.status, "pending");
		assert.equal((await a.post("/api/friends/requests", { login: "fb2" })).json.status, "pending");
		assert.equal((await a.get("/api/friends")).json.outgoing.length, 1);
		assert.equal((await b.post("/api/friends/requests", { login: "fa2" })).json.status, "accepted");
		assert.equal((await a.post("/api/friends/requests", { login: "fb2" })).json.status, "accepted", "already friends");
		assert.equal((await a.get("/api/friends")).json.friends.length, 1);
	});

	it("decline and cancel remove requests; unfriend removes the friendship; all idempotent", async () => {
		const [a, b, c] = [await ts.login("fa3"), await ts.login("fb3"), await ts.login("fc3")];
		await a.post("/api/friends/requests", { login: "fb3" });
		assert.equal((await b.post("/api/friends/requests/fa3/decline")).status, 204);
		assert.equal((await b.post("/api/friends/requests/fa3/decline")).status, 404, "nothing left to decline");
		assert.equal((await b.post("/api/friends/requests/fa3/accept")).status, 404, "nothing left to accept");
		assert.deepEqual((await a.get("/api/friends")).json.outgoing, []);

		await a.post("/api/friends/requests", { login: "fc3" });
		assert.equal((await a.del("/api/friends/fc3")).status, 204, "cancel an outgoing request");
		assert.deepEqual((await c.get("/api/friends")).json.incoming, []);

		await a.befriend(b);
		assert.equal((await a.get("/api/friends")).json.friends.length, 1);
		assert.equal((await b.del("/api/friends/fa3")).status, 204);
		assert.equal((await b.del("/api/friends/fa3")).status, 204, "idempotent");
		assert.deepEqual((await a.get("/api/friends")).json.friends, []);
		assert.equal((await a.del("/api/friends/nobody-here")).status, 204, "unknown names reveal nothing");
	});

	it("validates targets: unknown, self, malformed", async () => {
		const a = await ts.login("fa4");
		assert.equal((await a.post("/api/friends/requests", { login: "does-not-exist" })).status, 404);
		assert.equal((await a.post("/api/friends/requests", { login: "fa4" })).status, 400);
		assert.equal((await a.post("/api/friends/requests", { login: "FA4" })).status, 400, "case-insensitive self check");
		for (const bad of [undefined, "", "a b", "../x", 5, "x".repeat(100)]) {
			assert.equal((await a.post("/api/friends/requests", { login: bad })).status, 400, JSON.stringify(bad));
		}
		assert.equal((await a.post("/api/blocks", { login: "fa4" })).status, 400);
		assert.equal((await a.post("/api/blocks", { login: "does-not-exist" })).status, 404);
	});

	it("limits pending outgoing requests", async () => {
		const spammer = await ts.login("spammer");
		for (let i = 0; i < 3; i++) {
			await ts.login(`victim${i}`);
			assert.equal((await spammer.post("/api/friends/requests", { login: `victim${i}` })).status, 200);
		}
		await ts.login("victim9");
		const over = await spammer.post("/api/friends/requests", { login: "victim9" });
		assert.equal(over.status, 409);
		assert.equal(over.json.error.code, "conflict");
		// Answering someone who asked first is never blocked by the limit.
		const late = await ts.login("late");
		await late.post("/api/friends/requests", { login: "spammer" });
		assert.equal((await spammer.post("/api/friends/requests", { login: "late" })).json.status, "accepted");
	});

	it("guests cannot use the friends APIs", async () => {
		const owner = await ts.login("fowner");
		const projectId = await owner.createProject("Guests");
		const link = await owner.post(`/api/projects/${projectId}/links`, { role: "viewer", guestAllowed: true });
		const guest = await ts.api.post("/api/auth/guest", { code: link.json.link.code, name: "Visitor" });
		assert.equal(guest.status, 200, guest.text);
		for (const [method, url, body] of [
			["GET", "/api/friends", undefined],
			["POST", "/api/friends/requests", { login: "fowner" }],
			["POST", "/api/blocks", { login: "fowner" }],
			["GET", "/api/users/lookup?login=fowner", undefined],
			["GET", "/api/users/catalog?q=fo", undefined],
			["GET", "/api/friends/suggestions", undefined],
			["GET", "/api/invitations", undefined],
		] as const) {
			const r = await ts.api.call(method, url, { token: guest.json.token, body });
			assert.equal(r.status, 403, `${method} ${url}`);
			assert.equal(r.json.error.code, "forbidden");
		}
	});
});

describe("blocks and privacy", () => {
	let ts: TestServer;
	before(async () => {
		ts = await startTestServer();
	});
	after(async () => ts.cleanup());

	it("blocking removes the friendship, pending requests and direct invitations in both directions", async () => {
		const [a, b, c] = [await ts.login("ba1"), await ts.login("bb1"), await ts.login("bc1")];
		const projectA = await a.createProject("A's project");
		const projectB = await b.createProject("B's project");
		await a.befriend(b);
		await a.befriend(c);
		// a invites b; b invites c; a has a pending request to nobody; c has asked b... then b blocks a.
		const invAB = await a.post(`/api/projects/${projectA}/invitations`, { login: "bb1", role: "editor" });
		assert.equal(invAB.status, 200);
		const invBA = await b.post(`/api/projects/${projectB}/invitations`, { login: "ba1", role: "viewer" });
		assert.equal(invBA.status, 200);
		assert.equal((await b.post("/api/blocks", { login: "ba1" })).status, 204);
		assert.deepEqual((await a.get("/api/friends")).json.friends.map((f: any) => f.user.login), ["bc1"]);
		assert.deepEqual((await b.get("/api/friends")).json.friends, []);
		assert.deepEqual((await b.get("/api/invitations")).json.invitations, []);
		assert.deepEqual((await a.get("/api/invitations")).json.invitations, []);
		assert.deepEqual(logins((await b.get("/api/friends")).json.blocked), ["ba1"]);
		assert.deepEqual((await a.get("/api/friends")).json.blocked, [], "the blocked side does not see the block");

		// Pending requests go too.
		const [d, e] = [await ts.login("bd1"), await ts.login("be1")];
		await d.post("/api/friends/requests", { login: "be1" });
		await e.post("/api/blocks", { login: "bd1" });
		assert.deepEqual((await e.get("/api/friends")).json.incoming, []);
		assert.deepEqual((await d.get("/api/friends")).json.outgoing, []);
	});

	it("the blocked user cannot tell a block from a missing account", async () => {
		const [a, b] = [await ts.login("ba2"), await ts.login("bb2")];
		await b.post("/api/blocks", { login: "ba2" });
		const projectA = await a.createProject("P");
		const blocked = {
			request: await a.post("/api/friends/requests", { login: "bb2" }),
			lookup: await a.get("/api/users/lookup?login=bb2"),
			invite: await a.post(`/api/projects/${projectA}/invitations`, { login: "bb2", role: "viewer" }),
		};
		const missing = {
			request: await a.post("/api/friends/requests", { login: "bz2" }),
			lookup: await a.get("/api/users/lookup?login=bz2"),
			invite: await a.post(`/api/projects/${projectA}/invitations`, { login: "bz2", role: "viewer" }),
		};
		for (const key of ["request", "lookup", "invite"] as const) {
			assert.equal(blocked[key].status, 404, key);
			assert.equal(blocked[key].status, missing[key].status);
			assert.equal(blocked[key].json.error.code, missing[key].json.error.code);
			assert.equal(blocked[key].json.error.message, missing[key].json.error.message, `${key}: the message must not differ`);
		}
		// Accepting a request from someone who blocked me looks the same too.
		assert.equal((await a.post("/api/friends/requests/bb2/accept")).status, 404);
	});

	it("blocked users disappear from the catalog and suggestions of the blocked", async () => {
		const [a, b] = [await ts.login("ba3"), await ts.login("bb3")];
		await b.patch("/api/me", { listed: true });
		assert.deepEqual(logins((await a.get("/api/users/catalog?q=bb3")).json.users), ["bb3"]);
		await b.post("/api/blocks", { login: "ba3" });
		assert.deepEqual((await a.get("/api/users/catalog?q=bb3")).json.users, []);
		await b.del("/api/blocks/ba3");
		assert.deepEqual(logins((await a.get("/api/users/catalog?q=bb3")).json.users), ["bb3"]);
	});

	it("the blocker cannot send requests to someone they blocked, and unblocking is idempotent", async () => {
		const [a, b] = [await ts.login("ba4"), await ts.login("bb4")];
		await a.post("/api/blocks", { login: "bb4" });
		await a.post("/api/blocks", { login: "bb4" });
		const r = await a.post("/api/friends/requests", { login: "bb4" });
		assert.equal(r.status, 409);
		assert.equal((await a.del("/api/blocks/bb4")).status, 204);
		assert.equal((await a.del("/api/blocks/bb4")).status, 204);
		assert.equal((await a.post("/api/friends/requests", { login: "bb4" })).status, 200);
		assert.equal((await b.get("/api/friends")).json.incoming.length, 1);
	});
});

describe("lookup, catalog and suggestions", () => {
	let ts: TestServer;
	let github: GithubEmulator;
	before(async () => {
		github = await GithubEmulator.start();
		ts = await startTestServer({ githubClientId: "c", githubApiBase: github.url, githubOauthBase: github.url });
	});
	after(async () => {
		await ts.cleanup();
		await github.close();
	});

	it("lookup matches the login exactly (case-insensitive), nothing else", async () => {
		const [a] = [await ts.login("looker"), await ts.login("target-user")];
		const hit = await a.get("/api/users/lookup?login=Target-User");
		assert.equal(hit.status, 200);
		assert.equal(hit.json.user.login, "target-user");
		assert.deepEqual(Object.keys(hit.json.user).sort(), ["color", "id", "login", "name"]);
		for (const miss of ["target", "target-use", "target-user2", "t_rget-user"]) {
			assert.equal((await a.get(`/api/users/lookup?login=${encodeURIComponent(miss)}`)).status, 404, miss);
		}
		assert.equal((await a.get("/api/users/lookup?login=%25")).status, 400, "a wildcard is not a login");
		assert.equal((await a.get("/api/users/lookup")).status, 400);
		assert.equal((await a.get("/api/users/lookup?login=a%20b")).status, 400);
	});

	it("the catalog lists only people who opted in, needs 2+ characters and returns at most 20", async () => {
		const searcher = await ts.login("searcher");
		const hidden = await ts.login("zeta-hidden");
		assert.equal(hidden.user.login, "zeta-hidden");
		for (let i = 0; i < 25; i++) {
			const u = await ts.login(`zeta-${String(i).padStart(2, "0")}`);
			await u.patch("/api/me", { listed: true });
		}
		const found = await searcher.get("/api/users/catalog?q=ZETA");
		assert.equal(found.status, 200);
		assert.equal(found.json.users.length, 20);
		assert.ok(!logins(found.json.users).includes("zeta-hidden"), "unlisted users never appear");
		assert.equal((await searcher.get("/api/users/catalog?q=z")).status, 400);
		assert.equal((await searcher.get("/api/users/catalog")).status, 400);
		assert.equal((await searcher.get(`/api/users/catalog?q=${"x".repeat(80)}`)).status, 400);
		// Matches names too, and a self-search does not list the searcher.
		const named = await ts.login("quill");
		await named.patch("/api/me", { name: "Quentin Quill", listed: true });
		assert.deepEqual(logins((await searcher.get("/api/users/catalog?q=quentin")).json.users), ["quill"]);
		assert.deepEqual((await named.get("/api/users/catalog?q=quentin")).json.users, []);
		// LIKE wildcards are literal.
		assert.deepEqual((await searcher.get("/api/users/catalog?q=%25%25")).json.users, []);
		assert.deepEqual((await searcher.get("/api/users/catalog?q=z_")).json.users, []);
	});

	it("banned people are not listed or found", async () => {
		const seeker = await ts.login("seeker");
		const bad = await ts.login("bad-actor");
		await bad.patch("/api/me", { listed: true });
		assert.deepEqual(logins((await seeker.get("/api/users/catalog?q=bad-actor")).json.users), ["bad-actor"]);
		await ts.api.call("POST", `/api/admin/users/${encodeURIComponent(bad.user.id)}/ban`, { token: ts.srv.adminToken, body: { banned: true } });
		assert.deepEqual((await seeker.get("/api/users/catalog?q=bad-actor")).json.users, []);
		assert.equal((await seeker.get("/api/users/lookup?login=bad-actor")).status, 404);
		assert.equal((await seeker.post("/api/friends/requests", { login: "bad-actor" })).status, 404);
	});

	it("suggestions are registered mutual GitHub follows, minus friends and blocked accounts", async () => {
		const login = async (id: number, name: string, following: string[], followers: string[]): Promise<{ token: string; user: any }> => {
			github.enqueueDevice(["ok"], { id, login: name, name, following, followers });
			const start = await ts.api.post("/api/auth/device/start");
			const done = await ts.api.post("/api/auth/device/poll", { deviceCode: start.json.deviceCode });
			assert.equal(done.json.status, "ok", done.text);
			await ts.srv.app.background.idle();
			return done.json;
		};
		const one = await login(901, "mutual-one", [], []);
		await login(902, "mutual-two", [], []);
		await login(903, "mutual-three", [], []);
		await login(904, "one-way", [], []);
		const me = await login(900, "sugg-me", ["mutual-one", "mutual-two", "mutual-three", "one-way", "unregistered"], ["mutual-one", "mutual-two", "mutual-three", "unregistered"]);
		const first = await ts.api.get("/api/friends/suggestions", me.token);
		assert.deepEqual(logins(first.json.users), ["mutual-one", "mutual-three", "mutual-two"], "registered mutual follows only");
		// Befriend one, block another: both leave the list.
		await ts.api.post("/api/friends/requests", { login: "mutual-one" }, me.token);
		assert.equal((await ts.api.post("/api/friends/requests/sugg-me/accept", {}, one.token)).status, 204);
		await ts.api.post("/api/blocks", { login: "mutual-two" }, me.token);
		const second = await ts.api.get("/api/friends/suggestions", me.token);
		assert.deepEqual(logins(second.json.users), ["mutual-three"]);
		assert.deepEqual((await ts.api.get("/api/friends/suggestions", one.token)).json.users, [], "one-sided data: only the caller's own follow lists count");
	});
});
