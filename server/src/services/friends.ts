// Friends, friend requests, blocks, the opt-in catalog and GitHub mutual-follow suggestions (docs/PROTOCOL.md §2.2).
import type { Db } from "../db/db.ts";
import { escapeLike } from "../util/text.ts";
import type { UserRow } from "./users.ts";

export function orderedPair(a: string, b: string): [string, string] {
	return a < b ? [a, b] : [b, a];
}

export function hasBlocked(db: Db, blocker: string, blocked: string): boolean {
	return db.get<{ x: number }>("SELECT 1 AS x FROM blocks WHERE blocker_id = ? AND blocked_id = ?", blocker, blocked) !== undefined;
}

export function isBlockedEitherWay(db: Db, a: string, b: string): boolean {
	return (
		db.get<{ x: number }>(
			"SELECT 1 AS x FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)",
			a,
			b,
			b,
			a,
		) !== undefined
	);
}

export function areFriends(db: Db, a: string, b: string): boolean {
	const [x, y] = orderedPair(a, b);
	return db.get<{ x: number }>("SELECT 1 AS x FROM friendships WHERE user_a = ? AND user_b = ?", x, y) !== undefined;
}

export function hasRequest(db: Db, from: string, to: string): boolean {
	return db.get<{ x: number }>("SELECT 1 AS x FROM friend_requests WHERE from_id = ? AND to_id = ?", from, to) !== undefined;
}

export function countOutgoingRequests(db: Db, userId: string): number {
	return db.value<number>("SELECT COUNT(*) FROM friend_requests WHERE from_id = ?", userId) ?? 0;
}

/** Create a request, or accept at once when the other side already asked. The caller has validated the target. */
export function requestFriend(db: Db, from: string, to: string, now: number): "pending" | "accepted" {
	return db.transaction(() => {
		if (areFriends(db, from, to)) return "accepted";
		if (hasRequest(db, to, from)) {
			makeFriends(db, from, to, now);
			return "accepted";
		}
		db.run("INSERT OR IGNORE INTO friend_requests (from_id, to_id, created_at) VALUES (?, ?, ?)", from, to, now);
		return "pending";
	});
}

function makeFriends(db: Db, a: string, b: string, now: number): void {
	const [x, y] = orderedPair(a, b);
	db.run("DELETE FROM friend_requests WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)", a, b, b, a);
	db.run("INSERT OR IGNORE INTO friendships (user_a, user_b, since) VALUES (?, ?, ?)", x, y, now);
}

/** `me` accepts the request that `from` sent. Returns false when there is no such request. */
export function acceptRequest(db: Db, me: string, from: string, now: number): boolean {
	return db.transaction(() => {
		if (!hasRequest(db, from, me)) return false;
		makeFriends(db, me, from, now);
		return true;
	});
}

export function declineRequest(db: Db, me: string, from: string): boolean {
	return db.run("DELETE FROM friend_requests WHERE from_id = ? AND to_id = ?", from, me).changes > 0;
}

/** Unfriend, or cancel the request `me` sent. Idempotent. */
export function removeFriendOrRequest(db: Db, me: string, other: string): void {
	db.transaction(() => {
		const [x, y] = orderedPair(me, other);
		db.run("DELETE FROM friendships WHERE user_a = ? AND user_b = ?", x, y);
		db.run("DELETE FROM friend_requests WHERE from_id = ? AND to_id = ?", me, other);
	});
}

/** Block: ends the friendship, pending requests and direct invitations in both directions. */
export function blockUser(db: Db, blocker: string, blocked: string, now: number): void {
	db.transaction(() => {
		const [x, y] = orderedPair(blocker, blocked);
		db.run("DELETE FROM friendships WHERE user_a = ? AND user_b = ?", x, y);
		db.run("DELETE FROM friend_requests WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)", blocker, blocked, blocked, blocker);
		db.run("DELETE FROM invitations WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)", blocker, blocked, blocked, blocker);
		db.run("INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)", blocker, blocked, now);
	});
}

export function unblockUser(db: Db, blocker: string, blocked: string): void {
	db.run("DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?", blocker, blocked);
}

export interface FriendLists {
	friends: Array<{ user: UserRow; since: number }>;
	incoming: Array<{ user: UserRow; at: number }>;
	outgoing: Array<{ user: UserRow; at: number }>;
	blocked: UserRow[];
}

export function listFriendLists(db: Db, me: string): FriendLists {
	const friends = db
		.all<UserRow & { since: number }>(
			`SELECT u.*, f.since AS since FROM friendships f
			 JOIN users u ON u.id = CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END
			 WHERE f.user_a = ? OR f.user_b = ?
			 ORDER BY u.login`,
			me,
			me,
			me,
		)
		.map((row) => ({ user: row, since: row.since }));
	const incoming = db
		.all<UserRow & { at: number }>(
			`SELECT u.*, r.created_at AS at FROM friend_requests r JOIN users u ON u.id = r.from_id WHERE r.to_id = ? ORDER BY r.created_at DESC, u.login`,
			me,
		)
		.map((row) => ({ user: row, at: row.at }));
	const outgoing = db
		.all<UserRow & { at: number }>(
			`SELECT u.*, r.created_at AS at FROM friend_requests r JOIN users u ON u.id = r.to_id WHERE r.from_id = ? ORDER BY r.created_at DESC, u.login`,
			me,
		)
		.map((row) => ({ user: row, at: row.at }));
	const blocked = db.all<UserRow>(
		`SELECT u.* FROM blocks b JOIN users u ON u.id = b.blocked_id WHERE b.blocker_id = ? ORDER BY u.login`,
		me,
	);
	return { friends, incoming, outgoing, blocked };
}

/** Users that opted in to the catalog and match `q` (login or name, case-insensitive). Never returns people who blocked `me`. */
export function searchCatalog(db: Db, me: string, q: string, limit: number): UserRow[] {
	const pattern = `%${escapeLike(q.toLowerCase())}%`;
	return db.all<UserRow>(
		`SELECT u.* FROM users u
		 WHERE u.listed = 1 AND u.kind <> 'guest' AND u.id <> ?
		   AND (lower(u.login) LIKE ? ESCAPE '\\' OR lower(u.name) LIKE ? ESCAPE '\\')
		   AND NOT EXISTS (SELECT 1 FROM bans WHERE user_id = u.id)
		   AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = ? AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = ?))
		 ORDER BY u.login
		 LIMIT ?`,
		me,
		pattern,
		pattern,
		me,
		me,
		limit,
	);
}

/** Registered users that are mutual GitHub follows of `me`, minus friends and blocked accounts. */
export function suggestFriends(db: Db, me: string, limit: number): UserRow[] {
	return db.all<UserRow>(
		`SELECT u.* FROM github_mutuals g
		 JOIN users u ON u.login = g.github_login AND u.kind = 'github'
		 WHERE g.user_id = ? AND u.id <> ?
		   AND NOT EXISTS (SELECT 1 FROM friendships f WHERE f.user_a = min(?, u.id) AND f.user_b = max(?, u.id))
		   AND NOT EXISTS (SELECT 1 FROM bans WHERE user_id = u.id)
		   AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = ? AND b.blocked_id = u.id) OR (b.blocker_id = u.id AND b.blocked_id = ?))
		 ORDER BY u.login
		 LIMIT ?`,
		me,
		me,
		me,
		me,
		me,
		me,
		limit,
	);
}

export function replaceGithubMutuals(db: Db, userId: string, logins: readonly string[]): void {
	db.transaction(() => {
		db.run("DELETE FROM github_mutuals WHERE user_id = ?", userId);
		for (const login of logins.slice(0, 1000)) {
			db.run("INSERT OR IGNORE INTO github_mutuals (user_id, github_login) VALUES (?, ?)", userId, login);
		}
	});
}
