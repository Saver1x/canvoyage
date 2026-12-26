# Canvoyage

Edit Obsidian canvases and notes together in real time: live cursors, cards moving as they are dragged, pasted pictures that appear for everyone, offline edits that merge. Free, no participant limit, and you (or your friend) run the server.

> **Alpha.** Version 0.1 is young. Keep a copy of your vault and report anything odd in the [issues](https://github.com/Saver1x/canvoyage/issues).

## What works

- Live cursors and selections on canvases and in notes, "follow" a person, point at a spot with `Alt` + double click.
- Cards, arrows, groups, colors, card text (character by character) and notes are merged, also after being offline.
- Pictures and attachments in the shared folder are synced; a picture pasted onto a board is copied into the folder.
- Share one folder (or the whole vault) as a project; invite by link; roles owner / editor / viewer; guests without an account.
- Sign in with GitHub, friends, invitations; version history with restore.
- Desktop only (Windows, macOS, Linux), Obsidian 1.11.4 or newer.

## Install

**With BRAT** (updates itself from the releases here):
1. In Obsidian open **Settings → Community plugins**, turn on community plugins, browse, install **BRAT** and enable it.
2. Run the command **BRAT: Add a beta plugin for testing** and enter `Saver1x/canvoyage`.
3. Enable **Canvoyage** in Community plugins.

**By hand:** download `canvoyage-plugin-<version>.zip` from [Releases](https://github.com/Saver1x/canvoyage/releases) and unzip it into `<your vault>/.obsidian/plugins/`, then enable **Canvoyage**.

## Join a friend

Open the invite link (`obsidian://canvoyage?…` or `https://…/join/…`), or run **Canvoyage: Join by link…** and paste it. Sign in with GitHub, or, if the owner allowed it, just type a name and join as a guest. Choose an empty folder for the project files.

## Host your own server

The server is one file that needs Node.js 24 or newer: download `canvoyage-server.mjs` from [Releases](https://github.com/Saver1x/canvoyage/releases) and run

```
node canvoyage-server.mjs
```

It listens on `127.0.0.1:8787` and keeps its data in `./data`. To let friends in from the internet put a tunnel or a reverse proxy with HTTPS in front of it and set:

| Setting (environment variable) | What it is |
|---|---|
| `CT_PUBLIC_URL` | the address your friends use; invite links are built from it |
| `CT_GITHUB_CLIENT_ID` | a GitHub OAuth App with **Device Flow** enabled (so people can sign in) |
| `CT_ALLOWED_LOGINS` | GitHub names that may sign in (strongly recommended on a public address) |
| `CT_TRUST_PROXY=1` | when the tunnel or proxy runs on the same machine |

Then point the plugin at your address (panel → server address). All settings, backups and limits: [`docs/SERVER.md`](docs/SERVER.md). Hosting inside Obsidian itself, without a separate server, is planned but not there yet.

## Privacy and network use

- The plugin talks to **the server you choose**: the contents of the shared folder (notes, boards, attachments), your name and cursor, nothing else from your vault.
- Signing in with GitHub goes through that server and github.com (an account is optional: guests need none).
- Once a day the plugin asks GitHub's releases API whether a newer version exists and only shows a reminder (it never downloads or installs anything; you can turn it off).
- No telemetry, no ads. The invite link you create is copied to the clipboard.

## Development

```
npm ci
node scripts/run-tests.mjs      # about 1000 tests: shared code, server, network and sync engine, the plugin on a fake Obsidian
node scripts/build-plugin.mjs   # dist/plugin/{main.js,manifest.json,styles.css}
node scripts/build-server.mjs   # dist/server/canvoyage-server.mjs
```

Layout: `plugin/` (the Obsidian plugin), `server/` (the sync server), `shared/` (protocol and data model used by both), `scripts/`, `docs/` ([architecture](docs/ARCHITECTURE.md), [protocol](docs/PROTOCOL.md), [server](docs/SERVER.md), [change log](docs/CHANGELOG.md)).

## License

MIT. Parts of the canvas model, merging and live cursors are adapted from [Relay](https://github.com/No-Instructions/Relay) (MIT, No Instructions, LLC), see [`NOTICE.md`](NOTICE.md).

---

# Canvoyage (по-русски)

Совместная работа над досками (`.canvas`) и заметками Obsidian в реальном времени: курсоры и действия участников видны сразу, картинки синхронизируются, правки без связи сливаются. Бесплатно, сервер запускаете вы или ваш друг. **Это альфа-версия:** сделайте копию vault.

- **Поставить:** плагин BRAT → «Add a beta plugin» → `Saver1x/canvoyage`; или архив из [Releases](https://github.com/Saver1x/canvoyage/releases) в `.obsidian/plugins/`.
- **Зайти к другу:** открыть ссылку-приглашение или команду «Canvoyage: Присоединиться по ссылке…»; можно гостем без аккаунта. Подробнее: [`docs/FRIENDS-GUIDE.ru.md`](docs/FRIENDS-GUIDE.ru.md).
- **Свой сервер:** `node canvoyage-server.mjs` (Node 24+), настройки в [`docs/SERVER.md`](docs/SERVER.md).
