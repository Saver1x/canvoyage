# Canvoyage — protocol v1

Contract between the server (`server/`) and the plugin (`plugin/`). Shared TypeScript lives in `shared/`
(`shared/protocol.ts` frame helpers and constants, `shared/files.ts` path and file-type rules,
`shared/canvas-data.ts` canvas model). If code and this document disagree, fix the document in the same change.

Conventions: JSON is UTF-8. Times are integer milliseconds since the Unix epoch. All ids are opaque strings.
Server code and shared code use only *erasable* TypeScript syntax (no `enum`, `namespace`, parameter properties,
decorators) so that `node file.ts` and `node --test file.ts` run it directly (Node 24+/26 strips types).
Imports of local files use the `.ts` extension.

## 1. Entities

- **User**: `{ id, login, name, avatarUrl, color }` (public form). `id` is `gh:<githubNumericId>` for GitHub users,
  `dev:<login>` for dev logins (only when `CT_DEV_LOGIN=1`), `guest:<uuid>` for guests. `login` is lowercase for matching.
- **Project**: a shared folder. `{ id, name, ownerId, createdAt, updatedAt }`. Id looks like `p_<24 hex>`.
- **Role**: `owner` > `editor` > `viewer`. Viewer reads and shows presence but cannot change content.
- **File**: an entry of the project *index document* (see §5). Kinds: `canvas`, `md` (synced as Yjs docs), `blob` (content-addressed bytes).
- **Doc id**: `index` is reserved for the project index; every `canvas`/`md` file has a doc id equal to its file id
  (`f_<24 hex>`). Valid doc id regex: `^[A-Za-z0-9_-]{1,64}$`.

## 2. HTTP API

Base path `/api`, JSON in and out, `Authorization: Bearer <session token>` unless marked public.
Errors: HTTP status plus `{ "error": { "code": string, "message": string } }`.
Codes: `bad_request` 400, `unauthorized` 401, `banned` 403, `forbidden` 403, `not_found` 404, `conflict` 409,
`too_large` 413, `unsupported_type` 415, `quota_exceeded` 413, `rate_limited` 429 (with `Retry-After`),
`invalid_hash` 400, `expired` 410, `github_disabled` 404, `server_error` 500.
JSON request bodies are limited to 64 KB (and must arrive within 15 s). Unknown routes: 404 `not_found`.
`GET /health` (public) returns `{ ok: true, version }`.
Success statuses where this document does not say otherwise: `200` with a JSON body; blob `PUT` answers `201` (`200` if the blob already existed);
`204` without a body for `logout-all`, friend accept/decline/remove, `POST /api/blocks`, `DELETE /api/blocks/:login`, project `PATCH`/`DELETE`/`leave`/`transfer`,
member `PATCH`/`DELETE`, invitation revoke and decline, and link revoke. `PATCH /api/me` answers `200 { user, settings }`.
Responses may carry more fields than listed here (e.g. an invitation is `{ id, project: { id, name }, from: User, to: User, role, createdAt }`, and a guest login
also returns the top-level `role`); clients ignore unknown fields. A project that exists but is not yours answers `404 not_found`, exactly like one that does not exist;
a member whose role is too low gets `403 forbidden`.

### 2.1 Config and auth
- `GET /api/config` (public) → `{ name: "Canvoyage", protocol: 1, serverVersion, githubEnabled: boolean, devLogin: boolean,
  limits: { maxBlobBytes, maxProjectBytes, maxMessageBytes, maxMembers }, publicUrl }`.
- `POST /api/auth/device/start` (public, rate limited) → `{ deviceCode, userCode, verificationUri, expiresIn, interval }`.
  Server calls GitHub `POST /login/device/code` with the configured client id and **no scope**. 404 `github_disabled` if no client id.
- `POST /api/auth/device/poll` `{ deviceCode }` (public, rate limited) →
  `{ status: "pending" | "slow_down" | "expired" | "denied" }` or `{ status: "ok", token, user }`.
  On success the server calls GitHub `GET /user` with the access token, upserts the user, issues its **own** session token,
  and **discards the GitHub token** (it is never stored or logged). After responding it may use the token once, in the
  background, to read `GET /user/following` and `GET /user/followers` (public data, up to 5 pages each) and store the mutual
  logins as friend suggestions; failure is ignored.
- `POST /api/auth/dev` `{ login, name? }` (public; only when `CT_DEV_LOGIN=1`, otherwise 404) → `{ token, user }`.
- `POST /api/auth/guest` `{ code, name }` (public) → `{ token, user, project }`. Only for link invites with `guestAllowed`.
  The token is bound to that project and role (claim `gp`), expires with the link (at most 7 days), and cannot call friends APIs.
- `POST /api/auth/logout-all` → revokes every token of the user (bumps token version). 204.
- `GET /api/me` → `{ user, settings: { listed: boolean } }`. `PATCH /api/me` `{ name?, color?, listed? }` (color `#rrggbb`).

Session token: JWT HS256 with claims `{ sub, tv, iat, exp, gp? }` (`iat` and `exp` are in **seconds**, as JWT requires; every other time in this protocol is in
milliseconds); the header must be exactly `{"alg":"HS256","typ":"JWT"}`; lifetime 30 days (guest: shorter, never beyond the link, at most 7 days). A token is rejected when
`tv` differs from the user's current token version or the user is banned (then `banned`). Sockets are closed with 4401 when their token expires or is revoked.
Every login is written to the audit log (never the tokens).

### 2.2 Friends
- `GET /api/friends` → `{ friends: [{ user, since }], incoming: [{ user, at }], outgoing: [{ user, at }], blocked: [User] }`.
- `POST /api/friends/requests` `{ login }` → `{ status: "pending" | "accepted" }` (accepted at once when the other side already
  asked). Unknown, blocked-by-them, or self → 404 `not_found` / 400 (never reveal blocks).
- `POST /api/friends/requests/:login/accept`, `POST /api/friends/requests/:login/decline`, `DELETE /api/friends/:login`
  (unfriend or cancel an outgoing request). 204.
- `POST /api/blocks` `{ login }`, `DELETE /api/blocks/:login`. Blocking removes friendship, pending requests and invitations both ways.
- `GET /api/users/lookup?login=<exact>` → `{ user }` or 404. Exact match only; blocked-by-them → 404.
- `GET /api/users/catalog?q=<2+ chars>` → `{ users: [User] }` only users with `listed=true`, at most 20.
- `GET /api/friends/suggestions` → `{ users: [User] }` registered users who are mutual GitHub follows of the caller, minus friends/blocked.

### 2.3 Projects and members
- `POST /api/projects` `{ name }` (1–80 chars) → `{ project }`; caller becomes `owner`. Guests cannot create.
- `GET /api/projects` → `{ projects: [{ id, name, role, owner: User, memberCount, online, bytes, createdAt, updatedAt }] }`.
- `GET /api/projects/:id` → `{ project, role, members: [{ user, role, online, joinedAt }], invitations: [...], links: [...] }`
  (`invitations` and `links` only for the owner).
- `PATCH /api/projects/:id` `{ name }` (owner). `DELETE /api/projects/:id` (owner; soft delete, data purged after `CT_TRASH_DAYS`;
  connected clients get `project-deleted`). `POST /api/projects/:id/leave` (non-owner). 204.
- `PATCH /api/projects/:id/members/:login` `{ role: "editor" | "viewer" }` (owner). `DELETE /api/projects/:id/members/:login`
  (owner kicks; connected socket gets `kicked`). `POST /api/projects/:id/transfer` `{ login }` (owner → existing member).
- Direct invitations (to friends): `POST /api/projects/:id/invitations` `{ login, role }` (owner; target must be a friend) →
  `{ invitation }`; `DELETE /api/projects/:id/invitations/:invId`; for the invitee: `GET /api/invitations` →
  `{ invitations: [{ id, project: { id, name }, from: User, role, createdAt }] }`, `POST /api/invitations/:id/accept` →
  `{ project, role }`, `POST /api/invitations/:id/decline`.
- Link invitations: `POST /api/projects/:id/links` `{ role, ttlHours?: 1..168 (default 168), maxUses?: 1..100 (default 10), guestAllowed?: boolean }`
  (owner; role editor or viewer) → `{ link: { code, url, deepLink, role, expiresAt, maxUses, uses, guestAllowed } }`;
  `DELETE /api/projects/:id/links/:code`; public `GET /api/links/:code` → `{ projectName, ownerLogin, role, guestAllowed, expiresAt }`
  (404/410 for unknown/expired/used up); `POST /api/links/:code/accept` (non-guest) → `{ project, role }`.
  Code: 16 chars from `[A-Za-z0-9]` from a CSPRNG. `url` = `<publicUrl>/join/<code>`,
  `deepLink` = `obsidian://canvoyage?op=join&server=<urlencoded publicUrl>&code=<code>`
  (the parameter is `op`, not `action`: Obsidian uses `action` itself for the handler name).
  `GET /join/:code` (public HTML) shows project name, instructions and a button with the deep link.

### 2.4 History
Server snapshots every changed doc at most every `CT_SNAPSHOT_INTERVAL_MIN` (default 10) minutes while it is being edited,
and when its last client leaves. Retention: all snapshots for 7 days, afterwards one per (UTC) day for 30 days (so nothing older than 37 days), plus all manual labelled ones for 30 days;
the newest snapshot of a doc is always kept. A snapshot identical to the previous one is not stored again; at most 1000 versions per doc.
- `GET /api/projects/:id/history/:docId` → `{ versions: [{ id, createdAt, by?: User, label?, size }] }` newest first (any member).
- `GET /api/projects/:id/history/:docId/:versionId` → `{ id, createdAt, kind: "md", text }` or `{ id, createdAt, kind: "canvas", data: { nodes, edges } }`
  (canvas data uses *project-relative* file paths, see §5.3).
- `POST /api/projects/:id/history/:docId` `{ label? }` (editor+) → `{ version }` (manual snapshot).
- Restore is performed by the client: it reads the version and applies it as a new edit.
- `GET /api/projects/:id/export` → zip archive (store method, no compression) of the current project: md text, canvas JSON in
  project-relative form, blobs; paths from the index are validated with `shared/files.ts` and invalid ones skipped.

### 2.5 Blobs (attachments)
Content-addressed by lowercase hex SHA-256 inside a project. Storage on disk is shared across projects by hash with per-project reference accounting.
- `HEAD /api/projects/:id/blobs/:sha256` → 200 with `Content-Length` or 404.
- `PUT /api/projects/:id/blobs/:sha256` (editor+) body = raw bytes, header `X-CT-Name: <percent-encoded file name>` (required; extension decides allowed kind).
  Server checks in this order: role, size ≤ `CT_MAX_BLOB_BYTES` (413 `too_large`, checked from `Content-Length` before reading),
  free disk ≥ `CT_MIN_FREE_DISK_BYTES` (413 `quota_exceeded`), hash of the body equals the path (400 `invalid_hash`),
  type allowed by `shared/files.ts` `sniffFile(name, bytes)` (415 `unsupported_type`), project quota `CT_MAX_PROJECT_BYTES` (413 `quota_exceeded`).
  → 201 `{ hash, size, mime }` (200 if it already existed). The body is streamed to a temp file and renamed; no partial blob is ever visible.
  The body is always read and hashed, even when the blob already exists (knowing a hash is not proof of having the content). SVG files are limited to 5 MiB and scanned
  in full for scripts. At most 16 uploads run at once (more: 429 `rate_limited`, `Retry-After`).
- `GET /api/projects/:id/blobs/:sha256` (member) → bytes with `Content-Type` from the stored mime, `Cache-Control: private, max-age=31536000, immutable`,
  `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, `Content-Disposition: inline` (svg: `attachment`), `ETag: "<hash>"` (`If-None-Match` → 304).
  Supports one `Range: bytes=a-b` range (206; `416` when unsatisfiable; any other `Range` form is ignored). If the database knows a blob but its file is missing on disk,
  `HEAD` and `GET` answer 404, so clients upload it again.
- Blobs not referenced by a live index entry (or a tombstone younger than `CT_TRASH_DAYS`) are garbage-collected by the server after `CT_TRASH_DAYS`.

### 2.6 Admin (separate from user auth)
`Authorization: Bearer <CT_ADMIN_TOKEN>` (constant-time compare). The token comes from env or is generated into `data/admin-token.txt` (mode 600) on first start and
its **path** is printed, never the value.
- `GET /admin` (HTML shell, no data), `GET /api/admin/stats` → users, projects, online, db bytes, blob bytes, free disk.
- `GET /api/admin/users?q=`, `POST /api/admin/users/:id/ban` `{ banned: boolean, reason? }` (closes sockets), `GET /api/admin/projects`,
  `DELETE /api/admin/projects/:id`, `GET /api/admin/audit?limit=` (logins, bans, joins, kicks, deletes; no content).

### 2.7 Limits and abuse protection
Per-IP token buckets (the burst equals the per-minute rate): `device/start`, `dev` and `guest` login 10/min, `device/poll` 30/min (its own bucket, because clients poll
every ~5 s), general API 300/min, blob PUT 60/min, WebSocket upgrades 120/min; at most 40 live sockets per address and 1000 in total; repeated wrong admin tokens: 10/min.
A limited request answers `429 rate_limited` with `Retry-After`. The client address is the socket address; with `CT_TRUST_PROXY=1` it is the proxy-supplied one:
`CF-Connecting-IP` (Cloudflare) when it is a valid IP, else the first valid `X-Forwarded-For` entry, else the socket address. IPv6 clients share a bucket per /64.
WebSocket: ≤ 200 messages/s per connection (excess → close 4429), where an `AWARENESS` frame counts as half a message so that a busy cursor session does not trip the limit;
frames ≤ `CT_MAX_MESSAGE_BYTES` (default 8 MiB; excess → close 1009); before the `auth` message only a frame of at most 64 KiB is accepted (excess → 1009);
≤ 2000 subscribed docs per connection; auth frame within 10 s of connect.
Other caps: 100 owned projects per user, 20 live link invitations and 200 direct invitations per project, 100 pending friend requests per user, 10 000 docs per project,
1000 history versions per doc.

## 3. WebSocket

Endpoint `GET /ws` (HTTP upgrade). **No token in the URL.** All frames are binary, encoded with lib0:

```
varUint msgType | varString docId | payload...
```

| msgType | name | docId | payload |
|---|---|---|---|
| 0 | `SYNC` | doc id | a y-protocols sync message (`messageYjsSyncStep1` 0, `Step2` 1, `Update` 2) |
| 1 | `AWARENESS` | doc id | `varUint8Array` produced by `awarenessProtocol.encodeAwarenessUpdate` |
| 2 | `SUBSCRIBE` | doc id | empty |
| 3 | `UNSUBSCRIBE` | doc id | empty |
| 4 | `CONTROL` | `""` | `varString` JSON object with field `t` |

Handshake: client opens the socket and within 10 s sends `CONTROL {"t":"auth","token":<session token>,"projectId":<id>,"protocol":1,"client":"<name version>"}`.
Server replies `CONTROL {"t":"hello","user":User,"role":Role,"projectId":id,"serverTime":ms,"limits":{...}}` or
`CONTROL {"t":"error","code":...,"message":...}` and closes. Any other frame before a successful auth closes with 4401.

After hello the client sends `SUBSCRIBE` for each doc it wants (always `index` first). On `SUBSCRIBE` the server loads the doc and replies with
`SYNC step1` (its state vector) and the current awareness states for that doc; the client answers with `SYNC step2` (what the server lacks) and
its own `step1`, exactly like y-websocket. Afterwards both sides forward `SYNC update` messages and `AWARENESS` updates.
The server relays updates from a subscriber to all other subscribers of the same doc in the same project and persists them.

Permissions: `SYNC step2`/`update` from a **viewer** are dropped and answered with `CONTROL {"t":"doc-error","docId":..,"code":"forbidden"}`
(step1 and awareness are allowed). The server also drops any update that would make the doc exceed `CT_MAX_DOC_BYTES` (default 32 MiB; `doc-error` `too_large`).
The server validates awareness updates structurally (decode; every state is a JSON object of at most 64 KiB, a larger state is dropped silently and the
connection stays open) and only relays the client ids it has seen from that connection; a connection can only set/remove awareness clients that it introduced.
Identity: a state that has a `user` object must have `user.id` equal to the **authenticated** user id of the sending connection (guests: their `guest:<uuid>` id);
a state with another `user.id`, or with a `user` that is not an object with a string `id`, is dropped (neither applied nor relayed) and the sender gets
`doc-error` `forbidden`. A state without `user` is allowed.
Cleaning (`shared/awareness.ts`, done by the server before it relays a state **and** by every client before it applies a received one): the `user` object keeps only
`id` (≤ 128 chars), `name` (control and direction characters removed, ≤ 60 chars), `login` (`[A-Za-z0-9._-]`, ≤ 64), `color` (`#rrggbb`), `colorLight` (`#rrggbb` or `#rrggbbaa`)
and `avatarUrl` (plain `https://` URL ≤ 500 chars without whitespace, quotes, brackets or backslashes); every other key and every value that fails its check is left out
(the receiver's defaults apply). Colors, names and avatars end up in other people's CSS and DOM, which is why they are never passed on as sent. Cleaning is silent: no `doc-error`.

Server → client control messages: `{"t":"role","role"}` (role changed; viewer sockets are not closed), `{"t":"kicked"}` (then close 4403),
`{"t":"project-deleted"}` (then close 4404), `{"t":"banned"}` (then close 4403),
`{"t":"online","users":[{ id, login, name, color, avatarUrl, role, connections }]}` (the roster, sent on change, debounced 200 ms),
`{"t":"doc-error","docId","code","message"}`, `{"t":"error","code","message"}`.
Client → server control messages: `{"t":"ping"}` answered by `{"t":"pong"}` (application-level keepalive; additionally the server sends WebSocket pings every 30 s and drops silent peers after 75 s).

Close codes: 4401 unauthorized (also: auth timeout, an oversized or non-auth first frame, an expired or revoked token), 4403 forbidden/kicked/banned, 4404 project not found/deleted,
4409 protocol mismatch, 4429 rate limited, 1009 message too big, 1001 server restart, 1002 malformed frame, 1003 a text frame (all frames are binary), 1011 internal error,
1013 the client reads too slowly (more than 32 MiB queued for it; it should reconnect).
`doc-error` codes: `forbidden` (viewer write, or an awareness state naming another user or a client id that is not yours), `too_large` (document size limit),
`quota_exceeded` (project storage quota), `too_many_docs` (per project, or too many subscriptions on the connection), `bad_request` (invalid doc id, malformed sync or awareness
message, an update that cannot be applied), `not_subscribed`, `rate_limited` (too many sync-step-1 requests), `server_error` (the update could not be saved).
A `doc-error` does not close the socket, but a client whose update was rejected is out of step with the server for that doc until it re-subscribes.
A connection may introduce at most 8 awareness client ids per doc. When the same user reconnects, the new connection may take over the awareness ids of the old one
(the old connection may not have been noticed as dead yet); another user can never do so.
The client reconnects with exponential backoff (1 s doubling to 30 s, ±20 % jitter) except after 4401/4403/4404/4409; it resubscribes all open docs and re-sends its awareness.

Server-side doc life cycle: a doc is loaded on first `SUBSCRIBE`, kept while it has subscribers, then evicted after 60 s idle.
Updates are appended to the database in the order received; after 200 appended updates, or on eviction, the server compacts to one full-state row.
The server never needs to understand doc content, except for history snapshots (`md`: `Y.Text "contents"`; `canvas`: §5.2),
the index tombstone clean-up and the export; it must tolerate malformed content and never crash on it.

## 4. Awareness

Every doc's awareness state is a JSON object. Standard keys:
- `user`: `{ id, name, color, colorLight, avatarUrl? }` (set by every client; the server does not trust it for authorization; see the cleaning rules in §3).
- md docs: `cursor` as defined by y-codemirror.next (`{ anchor, head }` relative positions).
- canvas docs: `canvas` as defined by Relay canvas presence v1 (`plugin/src/vendor/relay/canvas-presence/types.ts`), plus
  `ping: { id, x, y, t }` (a pointer-ping at canvas coordinates `x,y` created at time `t`; clients show it for 3 s).
- `index` doc: `{ user, viewing: { path, docId } | null, active: boolean }` is the project-level presence ("who is where").

## 5. Yjs schemas (all clients and the server must agree)

### 5.1 Index doc (`index`)
```
Y.Map "meta":  { v: 1, name: string, createdAt: number }
Y.Map "files": fileId -> Y.Map {
    path: string       // project-relative, normalized by shared/files.ts normalizeProjectPath, '/' separators
    kind: "canvas" | "md" | "blob"
    hash?: string      // blob only: lowercase hex SHA-256
    size?: number      // blob only
    mime?: string      // blob only
    mtime: number      // last change known to the writer
    ctime?: number     // creation time (never changes); orders colliding paths, falls back to mtime when absent
    by: string         // user id of the last writer of this entry
    del?: number       // tombstone: deletion time. Entry stays for CT_TRASH_DAYS so deletes propagate and can be restored
    dv?: string        // tombstone: fingerprint of the content the deleter had seen; a client holding different content restores the entry (edit wins)
}
Y.Array "log": { t: number, u: userId, a: "create" | "edit" | "delete" | "rename" | "restore" | "import", p: string, from?: string }
    // newest last; clients trim to the last 500 entries when they append; "edit" is appended at most once per file per user per 5 minutes
```
Rules: creating a file inserts one `files` entry (new `f_<24 hex>` id) in one transaction; renames change `path` only; deletes set `del`;
restore deletes the `del` key. Two live entries must not have the same path compared case-insensitively: when a client sees a collision
after merge, the entry with the larger (`ctime`, `id`) (`mtime` when `ctime` is missing) is renamed locally by appending ` (conflict <login>)`
before the extension. The rename is derived on every client from the doc and never written, so all clients agree and an edit of the winner cannot flip it.
Clients ignore entries whose `path` fails validation, whose `kind` is unknown, and `blob` entries without a valid `hash`.

### 5.2 Content docs
- md (`kind: "md"`): `Y.Text "contents"`.
- canvas (`kind: "canvas"`): `Y.Map "nodes"`: nodeId → `Y.Map` of the JSON fields of the node (`type`, `x`, `y`, `width`, `height`, `color`, `file`,
  `subpath`, `url`, `label`, `background`, `backgroundStyle`, …) — each field is a value, replaced whole. For text nodes the `text` field is **not**
  stored in the map; it lives in `Y.Text` named `t:<nodeId>`. `Y.Map "edges"`: edgeId → `Y.Map` of the edge fields
  (`fromNode`, `fromSide`, `fromEnd`, `toNode`, `toSide`, `toEnd`, `color`, `label`). `Y.Map "meta"`: `{ v: 1 }`.
  `Y.Map "authors"`: nodeId or edgeId → `{ u: userId, t: ms }` (last local editor; used for "recent changes" highlighting).
  Unknown extra fields are preserved. The export order of nodes is: group nodes first, then the rest sorted by `(y, x, id)`.

### 5.3 Paths inside canvas data
Obsidian canvases store file references (`file` on file nodes) as **vault-relative** paths. Inside a shared doc they are stored
**project-relative** (the project root folder prefix is stripped). A reference outside the project root is stored as `"../vault/" + vaultPath`
(it will not resolve for other people; the plugin warns). Conversion happens at the vault boundary only.

## 6. Server data and config (summary; details are the server's business)

Env: `CT_PORT` (8787), `CT_HOST` (127.0.0.1), `CT_DATA_DIR` (./data), `CT_PUBLIC_URL`, `CT_GITHUB_CLIENT_ID`,
`CT_ALLOWED_LOGINS` (empty = every GitHub account may sign in; otherwise only the listed logins: others get `403 forbidden` at sign-in and on every later request), `CT_DEV_LOGIN` (0),
`CT_JWT_SECRET` (else generated into `data/jwt-secret`), `CT_ADMIN_TOKEN` (else `data/admin-token.txt`), `CT_MAX_BLOB_BYTES` (52428800),
`CT_MAX_PROJECT_BYTES` (1073741824), `CT_MIN_FREE_DISK_BYTES` (314572800), `CT_MAX_MEMBERS` (100), `CT_MAX_MESSAGE_BYTES` (8388608),
`CT_MAX_DOC_BYTES` (33554432), `CT_SNAPSHOT_INTERVAL_MIN` (10), `CT_TRASH_DAYS` (30), `CT_BACKUP_KEEP` (7), `CT_TRUST_PROXY` (0),
`CT_GITHUB_API_BASE` (https://api.github.com), `CT_GITHUB_OAUTH_BASE` (https://github.com) — the last two exist so tests can point at an emulator.
Also `CT_LOG_LEVEL` (`info`; `debug`, `info`, `warn`, `error`, `silent`). Unset or empty variables keep their defaults; an invalid value stops the start with a message.
Database: SQLite via `node:sqlite` in `data/canvoyage.sqlite` (WAL). Blobs: `data/blobs/<aa>/<hash>`. Daily consistent copy of the database
into `data/backups/` (`canvoyage-YYYYMMDD-HHMMSS-mmm.sqlite`, verified after writing) keeping `CT_BACKUP_KEEP` files. Secrets files are created with mode 600
where the OS supports it and are never logged. `data/server.lock` holds the PID of the running server (a second server on the same folder refuses to start).
The bundle also answers `restore <backup file>` (server stopped) and `--version`; see `docs/SERVER.md` for operations, security model and limits.
