// Friends, blocks, lookup, catalog and suggestions (docs/PROTOCOL.md §2.2). A user who blocked someone is never
// revealed to them: the blocked side always sees "not found".
import type { App } from "../app.ts";
import { badRequest, conflict, notFound } from "../errors.ts";
import type { RequestContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import {
	acceptRequest,
	areFriends,
	blockUser,
	countOutgoingRequests,
	declineRequest,
	hasBlocked,
	hasRequest,
	listFriendLists,
	removeFriendOrRequest,
	requestFriend,
	searchCatalog,
	suggestFriends,
	unblockUser,
} from "../services/friends.ts";
import { getMemberAccountByLogin, isBanned, toPublicUser, type UserRow } from "../services/users.ts";
import { normalizeLookupLogin } from "../util/text.ts";

function loginParam(value: unknown): string {
	const login = normalizeLookupLogin(value);
	if (!login) throw badRequest("login is not valid");
	return login;
}

/** A visible account by login, or 404. Banned accounts and accounts that blocked `me` do not exist as far as `me` can tell. */
function findVisible(app: App, meId: string, login: string): UserRow {
	const target = getMemberAccountByLogin(app.db, login);
	if (!target || isBanned(app.db, target.id) || hasBlocked(app.db, target.id, meId)) throw notFound("no such user");
	return target;
}

export function registerFriendRoutes(router: Router, app: App): void {
	router.get("/api/friends", (c) => {
		const auth = c.requireAccount();
		const lists = listFriendLists(app.db, auth.user.id);
		c.json(200, {
			friends: lists.friends.map((f) => ({ user: toPublicUser(f.user), since: f.since })),
			incoming: lists.incoming.map((r) => ({ user: toPublicUser(r.user), at: r.at })),
			outgoing: lists.outgoing.map((r) => ({ user: toPublicUser(r.user), at: r.at })),
			blocked: lists.blocked.map(toPublicUser),
		});
	});

	router.post("/api/friends/requests", async (c) => {
		const auth = c.requireAccount();
		const body = await c.readJson();
		const login = loginParam(body.login);
		const target = findVisible(app, auth.user.id, login);
		if (target.id === auth.user.id) throw badRequest("you cannot add yourself");
		if (hasBlocked(app.db, auth.user.id, target.id)) throw conflict("you blocked this user; unblock them first");
		if (
			!areFriends(app.db, auth.user.id, target.id) &&
			!hasRequest(app.db, target.id, auth.user.id) &&
			!hasRequest(app.db, auth.user.id, target.id) &&
			countOutgoingRequests(app.db, auth.user.id) >= app.tuning.maxPendingRequestsPerUser
		) {
			throw conflict("too many pending friend requests");
		}
		c.json(200, { status: requestFriend(app.db, auth.user.id, target.id, app.clock.now()) });
	});

	router.post("/api/friends/requests/:login/accept", (c) => {
		const auth = c.requireAccount();
		const target = findVisible(app, auth.user.id, loginParam(c.params.login));
		if (!acceptRequest(app.db, auth.user.id, target.id, app.clock.now())) throw notFound("no such friend request");
		c.noContent();
	});

	router.post("/api/friends/requests/:login/decline", (c) => {
		const auth = c.requireAccount();
		const target = getMemberAccountByLogin(app.db, loginParam(c.params.login));
		if (!target || !declineRequest(app.db, auth.user.id, target.id)) throw notFound("no such friend request");
		c.noContent();
	});

	router.delete("/api/friends/:login", (c) => {
		const auth = c.requireAccount();
		const target = getMemberAccountByLogin(app.db, loginParam(c.params.login));
		if (target) removeFriendOrRequest(app.db, auth.user.id, target.id);
		c.noContent();
	});

	router.post("/api/blocks", async (c) => {
		const auth = c.requireAccount();
		const body = await c.readJson();
		const target = getMemberAccountByLogin(app.db, loginParam(body.login));
		if (!target) throw notFound("no such user");
		if (target.id === auth.user.id) throw badRequest("you cannot block yourself");
		blockUser(app.db, auth.user.id, target.id, app.clock.now());
		c.noContent();
	});

	router.delete("/api/blocks/:login", (c) => {
		const auth = c.requireAccount();
		const target = getMemberAccountByLogin(app.db, loginParam(c.params.login));
		if (target) unblockUser(app.db, auth.user.id, target.id);
		c.noContent();
	});

	router.get("/api/users/lookup", (c: RequestContext) => {
		const auth = c.requireAccount();
		const login = loginParam(c.query.get("login"));
		c.json(200, { user: toPublicUser(findVisible(app, auth.user.id, login)) });
	});

	router.get("/api/users/catalog", (c) => {
		const auth = c.requireAccount();
		const q = (c.query.get("q") ?? "").trim();
		if (q.length < 2 || q.length > 64) throw badRequest("q must be 2 to 64 characters");
		c.json(200, { users: searchCatalog(app.db, auth.user.id, q, 20).map(toPublicUser) });
	});

	router.get("/api/friends/suggestions", (c) => {
		const auth = c.requireAccount();
		c.json(200, { users: suggestFriends(app.db, auth.user.id, 50).map(toPublicUser) });
	});
}
