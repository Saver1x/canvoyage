// Forward-only schema migrations. Each runs in one transaction and is recorded in schema_migrations.
import type { Db } from "./db.ts";

interface Migration {
	version: number;
	name: string;
	sql: string;
}

const V1 = `
CREATE TABLE users (
	id TEXT PRIMARY KEY,
	kind TEXT NOT NULL CHECK (kind IN ('github', 'dev', 'guest')),
	login TEXT NOT NULL,
	name TEXT NOT NULL,
	name_custom INTEGER NOT NULL DEFAULT 0 CHECK (name_custom IN (0, 1)),
	avatar_url TEXT,
	color TEXT NOT NULL,
	listed INTEGER NOT NULL DEFAULT 0 CHECK (listed IN (0, 1)),
	token_version INTEGER NOT NULL DEFAULT 0,
	guest_expires_at INTEGER,
	created_at INTEGER NOT NULL,
	last_login_at INTEGER
);
CREATE UNIQUE INDEX users_login_unique ON users(login);
CREATE INDEX users_listed ON users(listed) WHERE listed = 1;
CREATE INDEX users_guest_expiry ON users(guest_expires_at) WHERE guest_expires_at IS NOT NULL;

CREATE TABLE bans (
	user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
	reason TEXT,
	banned_at INTEGER NOT NULL,
	banned_by TEXT
);

CREATE TABLE github_mutuals (
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	github_login TEXT NOT NULL,
	PRIMARY KEY (user_id, github_login)
) WITHOUT ROWID;
CREATE INDEX github_mutuals_login ON github_mutuals(github_login);

CREATE TABLE friend_requests (
	from_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	to_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (from_id, to_id),
	CHECK (from_id <> to_id)
) WITHOUT ROWID;
CREATE INDEX friend_requests_to ON friend_requests(to_id);

CREATE TABLE friendships (
	user_a TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	user_b TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	since INTEGER NOT NULL,
	PRIMARY KEY (user_a, user_b),
	CHECK (user_a < user_b)
) WITHOUT ROWID;
CREATE INDEX friendships_b ON friendships(user_b);

CREATE TABLE blocks (
	blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (blocker_id, blocked_id),
	CHECK (blocker_id <> blocked_id)
) WITHOUT ROWID;
CREATE INDEX blocks_blocked ON blocks(blocked_id);

CREATE TABLE projects (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	owner_id TEXT NOT NULL REFERENCES users(id),
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	deleted_at INTEGER
);
CREATE INDEX projects_owner ON projects(owner_id);
CREATE INDEX projects_deleted ON projects(deleted_at) WHERE deleted_at IS NOT NULL;

CREATE TABLE members (
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
	joined_at INTEGER NOT NULL,
	PRIMARY KEY (project_id, user_id)
) WITHOUT ROWID;
CREATE INDEX members_user ON members(user_id);

CREATE TABLE invitations (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	from_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	to_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	role TEXT NOT NULL CHECK (role IN ('editor', 'viewer')),
	created_at INTEGER NOT NULL,
	UNIQUE (project_id, to_id)
);
CREATE INDEX invitations_to ON invitations(to_id);

CREATE TABLE link_invites (
	code TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	role TEXT NOT NULL CHECK (role IN ('editor', 'viewer')),
	created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	max_uses INTEGER NOT NULL,
	uses INTEGER NOT NULL DEFAULT 0,
	guest_allowed INTEGER NOT NULL DEFAULT 0 CHECK (guest_allowed IN (0, 1))
);
CREATE INDEX link_invites_project ON link_invites(project_id);

CREATE TABLE doc_updates (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	doc_id TEXT NOT NULL,
	data BLOB NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX doc_updates_doc ON doc_updates(project_id, doc_id, seq);

CREATE TABLE history_versions (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	doc_id TEXT NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('md', 'canvas')),
	created_at INTEGER NOT NULL,
	by_user TEXT,
	label TEXT,
	size INTEGER NOT NULL,
	content_hash TEXT NOT NULL,
	data BLOB NOT NULL
);
CREATE INDEX history_doc ON history_versions(project_id, doc_id, created_at);

CREATE TABLE blobs (
	hash TEXT PRIMARY KEY,
	size INTEGER NOT NULL,
	mime TEXT NOT NULL,
	crc32 INTEGER NOT NULL,
	created_at INTEGER NOT NULL
);

CREATE TABLE project_blobs (
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	hash TEXT NOT NULL REFERENCES blobs(hash),
	created_at INTEGER NOT NULL,
	PRIMARY KEY (project_id, hash)
) WITHOUT ROWID;
CREATE INDEX project_blobs_hash ON project_blobs(hash);

CREATE TABLE audit_log (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	at INTEGER NOT NULL,
	actor TEXT,
	action TEXT NOT NULL,
	target TEXT,
	project_id TEXT,
	detail TEXT
);
CREATE INDEX audit_at ON audit_log(at);

CREATE TABLE kv (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
) WITHOUT ROWID;
`;

export const MIGRATIONS: readonly Migration[] = [{ version: 1, name: "initial schema", sql: V1 }];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

/** Bring the database to the latest schema. Refuses to open a database written by a newer server. */
export function migrate(db: Db, now: number): number {
	db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
	const current = db.value<number>("SELECT COALESCE(MAX(version), 0) FROM schema_migrations") ?? 0;
	if (current > LATEST_SCHEMA_VERSION) {
		throw new Error(`database schema version ${current} is newer than this server supports (${LATEST_SCHEMA_VERSION})`);
	}
	for (const migration of MIGRATIONS) {
		if (migration.version <= current) continue;
		db.transaction(() => {
			db.exec(migration.sql);
			db.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)", migration.version, migration.name, now);
		});
	}
	return LATEST_SCHEMA_VERSION;
}
