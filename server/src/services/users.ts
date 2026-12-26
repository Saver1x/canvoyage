// Users, bans and token versions.
import { colorForId, type PublicUser } from "../../../shared/protocol.ts";
import type { Db } from "../db/db.ts";
import type { GithubUser } from "../auth/github.ts";
import { conflict } from "../errors.ts";
import { randomHex } from "../util/crypto.ts";
import { cleanText } from "../util/text.ts";

export type UserKind = "github" | "dev" | "guest";

export interface UserRow {
	id: string;
	kind: UserKind;
	login: string;
	name: string;
	name_custom: number;
	avatar_url: string | null;
	color: string;
	listed: number;
	token_version: number;
	guest_expires_at: number | null;
	created_at: number;
	last_login_at: number | null;
}

export function toPublicUser(row: UserRow): PublicUser {
	const user: PublicUser = { id: row.id, login: row.login, name: row.name, color: row.color };
	if (row.avatar_url) user.avatarUrl = row.avatar_url;
	if (row.kind === "guest") user.guest = true;
	return user;
}

export function getUserById(db: Db, id: string): UserRow | undefined {
	return db.get<UserRow>("SELECT * FROM users WHERE id = ?", id);
}

export function getUserByLogin(db: Db, login: string): UserRow | undefined {
	return db.get<UserRow>("SELECT * FROM users WHERE login = ?", login);
}

/** Non-guest account by login, as friends and invitations address people. */
export function getMemberAccountByLogin(db: Db, login: string): UserRow | undefined {
	return db.get<UserRow>("SELECT * FROM users WHERE login = ? AND kind <> 'guest'", login);
}

export function banInfo(db: Db, userId: string): { reason: string | null; banned_at: number } | undefined {
	return db.get<{ reason: string | null; banned_at: number }>("SELECT reason, banned_at FROM bans WHERE user_id = ?", userId);
}

export function isBanned(db: Db, userId: string): boolean {
	return db.get<{ x: number }>("SELECT 1 AS x FROM bans WHERE user_id = ?", userId) !== undefined;
}

/** Create or refresh the account of a GitHub user. A stale row of another account that still holds the login is renamed. */
export function upsertGithubUser(db: Db, gh: GithubUser, now: number): UserRow {
	return db.transaction(() => {
		const id = `gh:${gh.id}`;
		const login = gh.login.toLowerCase();
		const existing = getUserById(db, id);
		const holder = db.get<{ id: string }>("SELECT id FROM users WHERE login = ? AND id <> ?", login, id);
		if (holder) {
			const renamed = `${login}~${holder.id.replace(/[^a-z0-9]/gi, "").toLowerCase()}`.slice(0, 60);
			db.run("UPDATE users SET login = ? WHERE id = ?", renamed, holder.id);
		}
		const githubName = cleanText(gh.name ?? gh.login, 80) ?? gh.login;
		if (existing) {
			const name = existing.name_custom === 1 ? existing.name : githubName;
			db.run("UPDATE users SET login = ?, name = ?, avatar_url = ?, last_login_at = ? WHERE id = ?", login, name, gh.avatarUrl, now, id);
		} else {
			db.run(
				"INSERT INTO users (id, kind, login, name, avatar_url, color, created_at, last_login_at) VALUES (?, 'github', ?, ?, ?, ?, ?, ?)",
				id,
				login,
				githubName,
				gh.avatarUrl,
				colorForId(id).color,
				now,
				now,
			);
		}
		return getUserById(db, id) as UserRow;
	});
}

export function upsertDevUser(db: Db, login: string, name: string | null, now: number): UserRow {
	return db.transaction(() => {
		const id = `dev:${login}`;
		const existing = getUserById(db, id);
		const holder = db.get<{ id: string }>("SELECT id FROM users WHERE login = ? AND id <> ?", login, id);
		if (holder) throw conflict("this login belongs to another account");
		if (existing) {
			if (name !== null && existing.name_custom === 0) db.run("UPDATE users SET name = ?, last_login_at = ? WHERE id = ?", name, now, id);
			else db.run("UPDATE users SET last_login_at = ? WHERE id = ?", now, id);
		} else {
			db.run(
				"INSERT INTO users (id, kind, login, name, color, created_at, last_login_at) VALUES (?, 'dev', ?, ?, ?, ?, ?)",
				id,
				login,
				name ?? login,
				colorForId(id).color,
				now,
				now,
			);
		}
		return getUserById(db, id) as UserRow;
	});
}

export function createGuest(db: Db, name: string, expiresAt: number, now: number): UserRow {
	const uuid = crypto.randomUUID();
	const id = `guest:${uuid}`;
	const login = `guest-${randomHex(6)}`;
	db.run(
		"INSERT INTO users (id, kind, login, name, name_custom, color, guest_expires_at, created_at, last_login_at) VALUES (?, 'guest', ?, ?, 1, ?, ?, ?, ?)",
		id,
		login,
		name,
		colorForId(id).color,
		expiresAt,
		now,
		now,
	);
	return getUserById(db, id) as UserRow;
}

export function bumpTokenVersion(db: Db, userId: string): void {
	db.run("UPDATE users SET token_version = token_version + 1 WHERE id = ?", userId);
}

export function setBan(db: Db, userId: string, banned: boolean, reason: string | null, by: string, now: number): void {
	if (banned) {
		db.run(
			"INSERT INTO bans (user_id, reason, banned_at, banned_by) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET reason = excluded.reason, banned_at = excluded.banned_at, banned_by = excluded.banned_by",
			userId,
			reason,
			now,
			by,
		);
	} else {
		db.run("DELETE FROM bans WHERE user_id = ?", userId);
	}
}
