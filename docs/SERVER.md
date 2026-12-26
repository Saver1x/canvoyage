# Canvoyage server

The server behind the Obsidian plugin: sign-in, friends, projects, live document sync (Yjs over WebSocket), attachments, history, backups.
It is one Node.js process with one SQLite file and one folder of attachments. The wire contract is `docs/PROTOCOL.md`; this document is about
running it.

## Requirements

- Node.js **24 or newer** (the server uses `node:sqlite` and runs TypeScript directly when started from source). No `npm install` is needed to run the
  built bundle: it contains every dependency (ws, yjs, y-protocols, lib0) and uses only Node built-ins.
- A place to keep data: a few hundred MB is plenty for a handful of friends; attachments are what grows.
- For other people to reach it: a tunnel or reverse proxy that terminates HTTPS (the server itself speaks plain HTTP and listens on `127.0.0.1` by default).

## Running

### From the built bundle (Windows, Linux, Pi)

```
node scripts/build-server.mjs            # writes dist/server/ (add --minify for a smaller file, --out DIR to build elsewhere)
node dist/server/canvoyage-server.mjs
```

`dist/server/` is self-contained: `canvoyage-server.mjs`, `start-server.cmd`, `THIRD-PARTY-LICENSES.txt`, `build-info.json` (version, size, SHA-256,
bundled packages). Copy the folder anywhere that has Node.js 24+. The build checks that only Node built-ins stay external, that Yjs is bundled
exactly once (two copies break Yjs' `instanceof` checks), and that no absolute path of the build machine ends up in the file.

On Windows double-click `start-server.cmd` (from `dist/server/` or from `scripts/`). It finds Node.js on `PATH` (24+) or at the path in the `CANVOYAGE_NODE` environment variable, keeps the data in a `data` folder **next to the bundle** unless `CT_DATA_DIR` is set, and
waits for a key when the server ends with an error. Settings can go into an optional `settings.cmd` next to the bundle (`set CT_PUBLIC_URL=...` lines);
it is run before the server starts. Do not delete `dist/server/data` when you rebuild: that is where the database lives.

### From source (development)

```
node server/src/main.ts                  # Node 24+ strips the TypeScript types itself
node scripts/run-tests.mjs server        # the server's tests
scripts/start-server-dev.cmd             # local test server on 127.0.0.1:8787 with dev sign-in enabled (never for friends)
```

### First start

The server creates the data folder, the database, `data/jwt-secret` and `data/admin-token.txt` (mode 0600 where the OS supports it) and logs only the
**paths** of the secret files. It then listens and logs `server started` with the address. It warns when `CT_PUBLIC_URL` or `CT_GITHUB_CLIENT_ID`
is missing. Check it with `GET /health` → `{"ok":true,"version":"…"}`.

### Stopping

`Ctrl+C` / `SIGTERM` (Windows: also `SIGBREAK` and closing the console window) starts a graceful stop: new connections are refused, WebSockets are
closed with code 1001, open documents are flushed and snapshotted, requests that are still running get up to 3 seconds, the database is checkpointed
and closed, the lock is released. A second signal exits at once. A hard kill is safe too (SQLite WAL; every document update is written when it
arrives); the next start takes over the data folder from the dead process. After a power cut or a reboot (Linux) the leftover `server.lock` is recognised as stale
by the boot id it was written with, so it does not matter that its process id may now belong to some unrelated program.

### Command line

```
node canvoyage-server.mjs                   run the server
node canvoyage-server.mjs restore <file>    replace the database by a backup (the server must be stopped)
node canvoyage-server.mjs --version | --help
```

## Configuration

All settings are environment variables. An unset or empty variable keeps its default; an invalid value stops the start with a message that names it.

| Variable | Default | Meaning |
|---|---|---|
| `CT_PORT` | `8787` | TCP port (`0` = a random free port, logged at start) |
| `CT_HOST` | `127.0.0.1` | Address to listen on. Keep loopback when a tunnel or proxy runs on the same machine |
| `CT_DATA_DIR` | `./data` | Data folder (see below) |
| `CT_PUBLIC_URL` | derived from host and port | The address users see (`https://…`, no trailing slash). Used in invitation links and the join page |
| `CT_GITHUB_CLIENT_ID` | none | Client ID of your GitHub OAuth App with Device Flow enabled. Without it only guest invitation links can sign in |
| `CT_ALLOWED_LOGINS` | empty (anybody) | GitHub logins that may sign in, separated by commas, spaces or semicolons; case and a leading `@` do not matter. **Set it on any server that friends reach over the internet** (see "Who may sign in") |
| `CT_DEV_LOGIN` | `0` | `1` allows `POST /api/auth/dev` (sign in as any name). **Local tests only** |
| `CT_JWT_SECRET` | generated into `data/jwt-secret` | Session signing key (32+ characters). Changing it signs everybody out |
| `CT_ADMIN_TOKEN` | generated into `data/admin-token.txt` | Admin API token (32+ characters) |
| `CT_MAX_BLOB_BYTES` | `52428800` (50 MiB) | Largest single attachment |
| `CT_MAX_PROJECT_BYTES` | `1073741824` (1 GiB) | Largest total size of one project (attachments + documents) |
| `CT_MIN_FREE_DISK_BYTES` | `314572800` (300 MiB) | Uploads are refused while less than this is free on the data disk |
| `CT_MAX_MEMBERS` | `100` | Members per project |
| `CT_MAX_MESSAGE_BYTES` | `8388608` (8 MiB) | Largest WebSocket frame (also the maximum size of one document update) |
| `CT_MAX_DOC_BYTES` | `33554432` (32 MiB) | Largest document; updates that would exceed it are refused |
| `CT_SNAPSHOT_INTERVAL_MIN` | `10` | History snapshot interval for documents that are being edited |
| `CT_TRASH_DAYS` | `30` | How long deleted projects and deleted files stay recoverable |
| `CT_BACKUP_KEEP` | `7` | Daily database backups to keep |
| `CT_TRUST_PROXY` | `0` | `1` reads the client address from `CF-Connecting-IP`, else the first `X-Forwarded-For` entry (see "Behind a tunnel") |
| `CT_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` or `silent` |
| `CT_GITHUB_API_BASE` | `https://api.github.com` | For tests that point the server at a GitHub emulator |
| `CT_GITHUB_OAUTH_BASE` | `https://github.com` | Same |

### GitHub sign-in

Create an OAuth App (GitHub → Settings → Developer settings → OAuth Apps), tick **Enable Device Flow**, and put its Client ID into `CT_GITHUB_CLIENT_ID`.
No client secret is used. The server asks for **no scopes**: it can read only public profile data. The plugin shows the user a short code to type at
`github.com/login/device`; the server polls GitHub for the result, calls `GET /user` once, stores the numeric id, login, name and avatar URL, issues its own
session token and **throws the GitHub token away**. (Right after sign-in it may use the same token once more to read the user's public following/followers
lists, to suggest mutual follows as friends; failures are ignored.)

### Who may sign in

Without `CT_ALLOWED_LOGINS` **every** GitHub account can sign in, create projects (up to 100) and store documents and attachments: that is how a stranger
could fill a small disk. With the list, only those logins get an account; everybody else is refused with `403 forbidden` ("this server is private") before any
account is created, and the attempt is written to the audit log (`login.denied`). Removing a login from the list (and restarting) takes access away at once:
the next request or WebSocket connection of that person is refused, whatever their session token says. Guests who come through an invitation link with
guests allowed are not affected: they are bound to the one project of the link and expire with it.

### Behind a tunnel or proxy

- Terminate HTTPS in front of the server; forward `/` and the WebSocket upgrade on `/ws` to `http://127.0.0.1:8787`. Cloudflare tunnels do this without extra settings.
- Set `CT_PUBLIC_URL` to the public address. Every invitation link contains it, so it must be stable (a named tunnel with your own domain; a temporary
  `trycloudflare.com` address changes on every restart and breaks all issued links).
- Set `CT_TRUST_PROXY=1` **only** when the server can be reached only through that proxy (it listens on loopback). Otherwise a client can forge its address and
  dodge the per-IP limits. Without it, everyone behind a tunnel shares the tunnel's address and one busy user rate-limits all.
- Do not expose `/admin` and `/api/admin` through the tunnel if you can avoid it: reach them with an SSH port forward instead. A Cloudflare tunnel rule that keeps them private: an `ingress` entry with `hostname: <your host>`, `path: ^/(admin|api/admin)(/|$)` and `service: http_status:404` placed before the entry that forwards everything else to `http://127.0.0.1:<port>`.

### Data folder

```
canvoyage.sqlite (+ -wal, -shm)  the database: users, friends, projects, members, invitations, documents, history, audit log
blobs/<aa>/<sha256>                    attachments, one file per distinct content, shared by all projects
blobs/tmp/                             uploads in progress (cleaned at start and hourly)
backups/                               daily consistent copies of the database
jwt-secret, admin-token.txt            secrets (mode 0600 where supported)
server.lock                            the PID of the running server; a second server on the same folder refuses to start
```

Back up the whole folder, or at least `backups/` and `blobs/`. Never edit the files while the server runs.

## Admin

- Page: `GET /admin`. It contains no data and no secret: you type the admin token into the page, it keeps it in `sessionStorage` (gone when the tab closes)
  and calls the API below. The token is the content of `data/admin-token.txt` (or `CT_ADMIN_TOKEN`).
- API (`Authorization: Bearer <admin token>`, constant-time check, 10 failed attempts per minute per address, then 429):
  - `GET /api/admin/stats`: users, guests, projects, online users, connections, loaded documents, database / document / attachment bytes, free disk, uptime, version.
  - `GET /api/admin/users?q=` and `POST /api/admin/users/:id/ban` `{ banned, reason? }` (a ban closes the user's sockets and rejects their tokens at once).
  - `GET /api/admin/projects` and `DELETE /api/admin/projects/:id` (soft delete; connected clients get `project-deleted`).
  - `GET /api/admin/audit?limit=` (logins, bans, joins, kicks, deletes; never content or tokens; kept 180 days).
  - `POST /api/admin/backup`: take a database backup now.

## Backups and restore

- **Automatic**: 60 seconds after start (when the last backup is older than 24 hours) and then checked hourly, the server writes
  `backups/canvoyage-YYYYMMDD-HHMMSS-mmm.sqlite` (UTC) with SQLite's online backup, **opens the copy and runs an integrity check**, and keeps the newest
  `CT_BACKUP_KEEP`. A backup is skipped (and logged) when the disk has less than about twice the database size plus a quarter of `CT_MIN_FREE_DISK_BYTES` free.
- The backup holds everything in the database, including document content and history. It does **not** hold attachment files (`blobs/`). If those are lost,
  downloads answer 404 and clients that still have the file upload it again.
- **Restore** (server stopped, as the user that owns the data folder):
  `node canvoyage-server.mjs restore <backup file>`. The copy is verified on a scratch copy first; the current database is **moved aside** to
  `canvoyage.sqlite.before-restore-<time>`, never deleted. Delete that file when you no longer need it.
- Keep copies off the machine: the backups share the disk with the database.

## Security model

**Who is trusted.** Nobody on the network. A signed-in user may touch only the projects they are a member of, with the rights of their role
(`owner` > `editor` > `viewer`). A guest (link invite with `guestAllowed`) is bound to one project and role, expires with the link (7 days at most) and cannot
use friends, the user catalog or project creation. The operator (admin token holder) can see metadata and ban users or delete projects, and can read
everything on disk. **Content is not end-to-end encrypted**: protect the machine and its backups.

**Sign-in and sessions.** GitHub device flow without scopes; the GitHub token is used once and discarded. Sessions are the server's own HS256 JWTs (30 days;
guests shorter), built with `node:crypto`, verified in constant time, with a fixed header (no algorithm confusion) and a per-user *token version*: *log out
everywhere* and bans invalidate all of a user's tokens immediately, and live sockets are closed. A ban is checked on every HTTP request and WebSocket.

**Authorization.** Every endpoint and every document frame checks membership and role on the server; the client is never trusted. A non-member gets the same
404 as for a project that does not exist; blocks are never revealed. Viewer writes to documents are dropped and answered with `doc-error forbidden`. Awareness
(cursors) is validated: a state must be a JSON object ≤ 64 KiB, `user.id` must equal the authenticated user (guests: their guest id), and a connection can set or
remove only the client ids it introduced, so nobody can impersonate another person's cursor or erase it. What a state says about its user is cleaned before it is
relayed (plain `#rrggbb` colors, `https://` avatar addresses without brackets or quotes, names without control or direction characters, unknown keys dropped), because
colors, names and avatars end up in other people's CSS and DOM; the plugin cleans received states again on its side.

**Attachments are treated as hostile.** Allowed types are an explicit list; the extension must match the file's magic bytes (an executable renamed to `.png` is
refused); SVG is scanned in full for scripts and capped at 5 MiB; the SHA-256 of the received bytes must equal the hash in the URL (always checked, even if
the blob already exists, so knowing a hash proves nothing); uploads stream to a temp file and are renamed into place; size, project quota and free-disk limits
are enforced while streaming. Downloads carry `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, and SVG is sent as an attachment. File
names from clients never become paths on the server: blobs are stored under their hash only. Project paths are validated again before they go into an export zip.

**Abuse limits** (per client address; IPv6 clients are keyed by their /64): sign-in 10/min, device-flow polling 30/min, general API 300/min, attachment uploads 60/min,
WebSocket connects 120/min, 40 simultaneous WebSockets per address, 1000 in total. Per connection: 200 messages/s (an awareness frame counts as half), frames ≤
`CT_MAX_MESSAGE_BYTES`, 2000 subscribed documents, 10 s to authenticate. JSON bodies ≤ 64 KB with a 15 s read limit, header and idle timeouts against slow clients,
at most 16 uploads at once, 2 exports at once. A client that cannot keep up with its stream (32 MiB buffered) is disconnected.

**Injection and leaks.** SQL uses prepared statements only. The join page and the admin page escape every value; the admin page builds its DOM with `textContent`
and a per-response CSP nonce. Error bodies are generic (`{error:{code,message}}`): no stack traces, no SQL. Logs are one JSON line per event with token-, secret-,
code- and query-like fields redacted; request lines contain the route pattern, never the URL, query or headers. No CORS headers are sent (the plugin is not a web page).
Every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin` and `X-Frame-Options: DENY`;
JSON and HTML are `Cache-Control: no-store`; HSTS is added when `CT_PUBLIC_URL` is an `https://` address.

**Secrets.** `jwt-secret` and `admin-token.txt` are created with mode 0600 (on Windows the folder's permissions apply), read at start, never logged and never returned by any
endpoint. Losing the signing key only signs people out.

**Data kept about people.** GitHub numeric id, login, display name, avatar URL, the logins of mutual follows (for suggestions), friendships and blocks, project
membership, an audit log (180 days), the documents and attachments they sync.

**Not covered.** No TLS in the server (use the tunnel). The dev login must never be enabled on a reachable server. The server cannot stop a legitimate editor from
deleting or vandalising a project's content: history snapshots and the trash period (`CT_TRASH_DAYS`) are the recovery path.

## Limits that are not settings

| What | Limit |
|---|---|
| Projects a user may own | 100 |
| Link invitations per project / direct invitations per project | 20 / 200 |
| Pending friend requests per user | 100 |
| Documents per project | 10 000 |
| History versions per document | 1000 |
| Awareness client ids per connection and document | 8 |
| Guest session lifetime | at most 7 days, never beyond the link |
| Session lifetime | 30 days |
| Export | store-method zip (zip32): up to 65 534 files and just under 4 GiB in total, otherwise 413 `too_large` |

## Operations

- **Logs** go to standard output, one JSON object per line (`ts`, `level`, `msg`, fields). HTTP requests with status ≥ 400 are logged at `info`, the rest at `debug`.
  Run the server under a service manager or redirect the output to a file, and rotate it: the server does not write log files itself.
- **History** (`GET /api/projects/:id/history/:docId`): a snapshot of each edited document every `CT_SNAPSHOT_INTERVAL_MIN` minutes and when its last editor leaves.
  Retention: everything for 7 days, then one per UTC day until day 37, plus manual labelled snapshots for 30 days; the newest snapshot of each document is always kept.
- **Garbage collection** runs hourly: projects deleted more than `CT_TRASH_DAYS` ago are purged; tombstoned files older than that are removed from the project index (as a normal
  change, so connected clients see it); attachments no project references are deleted. The attachment sweep is deliberately conservative: it never deletes a hash that any
  project's index still mentions, and it deletes nothing at all if any project's index cannot be read. Expired guests and links, old audit entries and stale `.part` files are removed too.
- **Upgrades**: stop (or just restart) with the new bundle. The database schema migrates itself on start; a database written by a *newer* server is refused rather than damaged.
  Keep the previous bundle for a rollback, and take a backup first (`POST /api/admin/backup`).
- **Low disk space**: every 15 seconds the server looks at the free space of the data volume. Below `CT_MIN_FREE_DISK_BYTES` it refuses what would grow
  the database or the attachment folder (document updates answer `doc-error quota_exceeded`, new projects and uploads answer 413 `quota_exceeded`, history snapshots
  and backups are skipped) and logs a warning once; reading keeps working, and everything resumes by itself when space is freed.
- **Resource use**: about 50–60 MB of memory when idle (measured on Windows); documents are kept in memory only while someone is subscribed and for 60 seconds after.
- **Time**: tokens carry expiry times, so keep the clock synchronised (a Raspberry Pi has no battery clock).

## Using the server in tests

```ts
import { startServer } from "./server/src/index.ts";
const server = await startServer({ port: 0, dataDir, devLogin: true, jobs: false });
// server.url, server.wsUrl, server.publicUrl, server.port, server.config, server.adminToken, server.app, await server.close()
```

`startServer(options)` takes every `ServerConfig` field (camel-case names of the variables above) plus `tuning` (operational limits and timers), `clock` (`{ now() }`),
`freeDisk` (`() => Promise<number>`), `log`, `jobs` (`false` disables the timers) and `fetch`. Test helpers live in `server/test/helpers/`:
`startTestServer`, `Api` and `Session`, `WsClient`, `GithubEmulator`, `makeProject`, `ManualClock`. Run everything with `node scripts/run-tests.mjs server`
or one file with `node --test server/test/<name>.test.ts`; `bundle.test.ts` builds the bundle and runs it as a separate process.

## Troubleshooting

| Message or symptom | Meaning |
|---|---|
| `the port is already in use` | another program listens on `CT_PORT`; pick another port |
| `another Canvoyage server (process N) is already using this data directory` | two servers on one folder; stop one. A leftover `server.lock` of a process that no longer exists is taken over automatically |
| `configuration problem: …` | a `CT_*` value is invalid; the message names it |
| `database schema version N is newer than this server supports` | the data was written by a newer version; run that version or restore a backup |
| invitation links point at `127.0.0.1` | `CT_PUBLIC_URL` is not set |
| sign-in answers `github_disabled` | `CT_GITHUB_CLIENT_ID` is missing |
| every user gets `rate_limited` | behind a proxy without `CT_TRUST_PROXY=1`: all clients share one address |
| uploads fail with `quota_exceeded` | project quota, or free disk below `CT_MIN_FREE_DISK_BYTES` |
| a client says `unsupported_type` | the file's content does not match its extension, or the type is not allowed |
