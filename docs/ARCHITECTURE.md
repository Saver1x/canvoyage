# Canvoyage — architecture

Read `docs/PROTOCOL.md` first (wire protocol and Yjs schemas) and `plugin/src/core/types.ts` (contracts between layers).

## Layout

```
shared/                  protocol frames, path safety, file types, canvas data model, text diff   (used by server and plugin)
server/src/              Node server (HTTP API + WebSocket + SQLite + blobs)                      (private, not part of the plugin repo)
plugin/src/core/         client core: NO "obsidian" imports, runs in Node tests
    net/                 ApiClient, ProjectConnection (multiplexed WS), DocHandle, reconnect
    store/               DocStore implementations: memory (tests), IndexedDB (plugin)
    sync/                ProjectSync, ProjectIndex, markdown/canvas/blob sync, local baselines
    testing/             FakeHost (in-memory vault), loopback hub, helpers used by tests
plugin/src/vendor/relay/ code adapted from Relay (MIT) — canvas presence, canvas typings, Patcher
plugin/src/obsidian/     Obsidian layer: ObsidianHost, canvas view binder, markdown editor binder, UI (views, modals, settings)
plugin/src/main.ts       plugin entry
scripts/                 build, test runner, install into vault, backup
```

TypeScript in `shared/`, `server/`, `plugin/src/core/` and their tests is *erasable-only* (checked by `tsconfig.erasable.json`):
no `enum`, `namespace`, parameter properties (`constructor(private x)`), decorators. Local imports end with `.ts`.
Type imports use `import type`. Tests are `*.test.ts` run with `node --test` (Node 26 runs TypeScript directly).

## Roles of the layers

- **Server** knows users, projects, membership, friends, invitations, blobs and persists Yjs docs, history snapshots and backups.
  It relays doc updates and awareness between members of a project and enforces roles.
- **Core** turns a vault folder into a shared project: it owns the sync rules below, talks to the server through `ProjectConnection`
  and `ApiClient`, and touches the vault only through the `Host` interface. It never knows about Obsidian views.
- **Obsidian layer** implements `Host`, binds open canvas views and markdown editors to `CanvasDocSync` / `MarkdownDocSync`, draws presence
  and provides all UI.

## Sync rules (core)

### Single writer per file
A file is written to disk by exactly one party at a time: the **engine** when no view/editor has it open, the **view** (Obsidian's own save path)
while a view owns it. `attachView` / `detachView` switch ownership. While view-owned the engine never writes the file, and `modify` events
only refresh the baseline (below).

### Baselines
For every md and canvas file the core keeps a *baseline*: the content last known to be identical on disk and in the doc
(`DocStore.setMeta(`${storeKey}/base/${fileId}`, ...)`, text for md, JSON text for canvas, hash for blobs).
Baselines enable three-way merges (`mergeText`, `mergeCanvasThreeWay`) and detect "unmodified locally". When there is no baseline
(first contact), merges are *additive* and lossless (see "First contact").

### Echo suppression
Whenever the engine writes a file it records `{path, contentHash|text}`; the next vault event for that path with identical content is ignored.
Events whose content equals the doc's current content are ignored as well.

### Markdown (kind `md`, doc `Y.Text "contents"`)
- Doc → disk (not view-owned): debounce 500 ms after a remote or local doc change, write `ytext.toString()` if it differs from disk; update baseline.
- Disk → doc (not view-owned), on a `modify` event: read, normalise line endings to LF (`normalizeNoteText`), skip if equal to the baseline or the doc;
  otherwise `merged = mergeText(baseline, ytext, disk)`, set `ytext` to `merged` with a minimal edit (`setYTextContent`, origin `ORIGIN_DISK`),
  and if `merged` differs from the disk text write it back. Update baseline.
- View-owned: `attachView(editorText)` waits for `localReady` and (up to 1.5 s) `whenServerSynced`, then merges `editorText` into the doc
  (`mergeText(baseline, ytext, editorText)` when a baseline exists; with none: if `ytext` is empty adopt the editor text, if equal nothing, else
  keep the doc and save the editor text to `.canvoyage-backup/` as a lossless copy and report an issue) and returns `ytext.toString()`.
  The binder installs `y-codemirror.next` on the editor against `ytext`. While owned, a `modify` event just stores the disk text as baseline.
  `detachView` runs the Disk → doc rule once.
- Viewers: the doc is never changed from disk. If the disk text differs from the doc, the engine overwrites the disk with the doc and keeps the
  previous disk text in `.canvoyage-backup/`.

### Canvas (kind `canvas`, Yjs layout PROTOCOL §5.2)
- Doc → disk (not view-owned): same debounce; `formatCanvasData(canvasFromShared(exportCanvas(ydoc), root))`.
- Disk → doc (not view-owned): parse (`parseCanvasJson`; invalid JSON → issue, keep doc, do not write), convert with `canvasToShared`,
  `merged = mergeCanvasThreeWay(baselineData, exportCanvas(ydoc), disk)` (baseline missing → `mergeCanvasViewData`, additive), then
  `applyCanvasData(ydoc, merged, ORIGIN_DISK, { by, deletionBaseline: <ours> })`; write merged back if it differs from disk; update baseline.
- View-owned: `attachView(viewData)` merges as above (ours = doc, theirs = viewData converted to shared form) and returns the data the view must import
  (vault paths) or null. `applyViewData(data)` is called on every save of the view: `applyCanvasData(ydoc, canvasToShared(data), ORIGIN_VIEW, {by})`.
  Remote doc changes are published through `onChange` (not for changes caused by `applyViewData`).
- Authors map is written with every local change so other clients can highlight recent edits.

### Blobs (kind `blob`)
- Upload: a new local file with an allowed kind (`kindForPath`) inside the root, size ≤ `limits.maxBlobBytes`, passes `sniffFile` → hash (`sha256Hex`),
  `headBlob`, `putBlob` if missing, then `index.create`/`setBlob`. Retries with backoff (`backoffMs`), concurrency 3, never blocks md/canvas sync.
  Rejected files (too large, unsupported, quota) become a `rejected` status and an issue; they are not retried until they change.
- Download: for each live blob entry whose local file is missing or whose hash differs and the local file is unmodified (hash equals baseline) → `getBlob`,
  verify SHA-256 equals `entry.hash`, `host.writeBinary`. Hash mismatch → discard, issue. Concurrency 3. Progress via `blobProgress()`.
- Local modification of a blob (hash ≠ baseline): new hash → upload → `setBlob` (the entry keeps its id; other clients download the new version).
- Tombstoned blobs: local file moved to trash only if its hash equals the baseline; otherwise the entry is restored.

### Index ⇄ vault
- Create (vault `create` event or scan): path inside root, normalised, `kindForPath` ≠ null, not a dot-path, not in `.canvoyage-backup`
  → `index.create` (docs for md/canvas get seeded from disk content after creation).
  Viewers do not publish; such files are `local-only`.
- Delete (vault `delete` event): matching live entry → `markDeleted`. Rename: `index.rename`; a rename out of the root is a delete, into the root a create.
- Remote index change → apply: new entry → create the file (md/canvas after the doc has synced: wait for `whenServerSynced`), renamed → `host.rename`
  (if the target exists with different content: keep both, the incoming one gets ` (conflict)`), deleted → baseline equal ⇒ `host.remove` else restore.
- Path collisions (case-insensitive) and invalid paths follow PROTOCOL §5.1.
- Every path from the network is validated with `normalizeProjectPath` before any vault access. Invalid → skipped with an issue.

### First contact (no baseline)
- md: see attachView rule (never silently lose either side).
- canvas: additive union (`mergeCanvasViewData`: CRDT items win for shared ids, disk-only items are added); the previous disk JSON is saved to
  `.canvoyage-backup/`.
- blob: remote hash differs from local file → remote wins, local file saved to `.canvoyage-backup/`.
- Local file not in the index → published (editors/owners) — this is how a project is created from an existing folder.

### Connection and offline
Everything works offline: docs load from `DocStore`, edits are persisted locally and merged by Yjs after reconnect. `ProjectSync.state` is `offline` while the
connection is not online. After every reconnect `syncNow()` re-scans. The engine never deletes local files because the server is unreachable.

### Role changes
`readonly` state for viewers: the engine does not publish local changes and `canWrite` is false (binders switch the views to read-only).
A role change to editor re-enables publishing and runs `syncNow()`.

### Final engine rules (after the fuzz hunts; these refine the sections above)
- **Atomic disk writes.** The engine writes a note or canvas with `Host.writeTextIfUnchanged(path, expected, text)` when the host has it
  (`ObsidianHost` does, through `vault.process`): the file is replaced only if it still holds what the engine read, so a save the user made
  a moment ago can never be overwritten. A host without it falls back to read, compare, write (a window of a few milliseconds).
- **Text merge** (`shared/text-diff.ts`): `mergeText(base, ours, theirs)` is a deterministic three-way edit-union in base coordinates.
  Nothing either side typed is lost; a deletion never cuts into lines the other side edited; overlapping rewrites of one place keep both
  texts (ours first, separated by a line break when multi-line). `diffTextChanges` diffs by whole lines first and refines only the changed blocks.
- **Deletes.** A tombstone carries `dv`, a fingerprint of the content the deleter had seen; a client that holds different content restores the entry
  (an edit wins over a delete). A delete is re-checked once more right before a file goes to the trash.
- **Path collisions** are ordered by the entry's `ctime` (`mtime` if absent); the loser's ` (conflict <login>)` name is derived on every client from
  the document and never written, so all clients agree and an edit of the winner cannot flip the outcome.
- **Reconnects** wait for sync on the *current* connection (`fresh`), so a stale copy never resurrects a deleted note. Backups per file are capped (20 per session).
- Known gaps (accepted): a host without the atomic write keeps the millisecond window; same-line character-level conflicts keep both texts and
  may interleave them; a stale save right after `detachView` is not handled; demoting a user mid-edit leaves doc edits that were never shared;
  `attachView` on an empty, unsynced doc with no baseline adopts the editor text, which can duplicate content after a first contact made offline.

## Facts about Obsidian 1.15.1 the layer relies on (read in Obsidian's own code, not run)

- Canvas: `importData(data, clear)` (with `clear` true, nodes and edges missing from `data` are removed), `requestSave()` (stores `getData()` into
  `canvas.data` and asks the view to save), `applyHistory(data)` (undo/redo), `setReadonly`, `addNode/removeNode`, `markMoved/markDirty`,
  `posFromClient`, `getViewportBBox`, `zoomToBbox`, fields `x/y/zoom/scale/nodes/edges/selection`. `CanvasView.getViewData()` serialises `canvas.data`;
  `setViewData(data, clear)` loads a file (a switch of files in a reused pane is `clear` true).
- Text card: `render()` creates `child` (an embedded markdown view, `file` null) lazily; `showEditor()` builds its editor and `destroyEditor()` tears it down;
  `isEditing` is a plain flag. The card editor lives in an iframe and is an ordinary CodeMirror 6 `EditorView` (`child.editor.cm`).
- Markdown editors: loading a file (`set(text, clear)`) and showing an embedded editor call `cm.setState(EditorState.create(...))`: the configuration is built from
  scratch, so everything appended to the old state, including our live bindings, is gone **without any transaction**. The binders therefore verify the
  binding on every refresh (`ySyncFacet` still present for this text) and bind again. Extensions registered with `registerEditorExtension` are part of
  every editor's dynamic configuration (a compartment survives `updateOptions()`).
- `Vault.process(file, fn)` / `DataAdapter.process(path, fn)` are atomic read-modify-write operations.

## Obsidian layer (summary)

- `ObsidianHost`: Vault adapter plus FileManager (`trashFile`), events filtered to files, dot-paths excluded.
- Canvas binder (port of Relay's CanvasPlugin ideas): patches the open canvas view/canvas with `monkey-around` — `setViewData`, `requestSave`,
  `applyHistory`, `addNode`, `removeNode`, `setReadonly` — calls `CanvasDocSync.attachView/applyViewData`, imports remote changes with `canvas.importData`,
  binds text cards to `Y.Text` with y-codemirror.next, draws presence with the vendored Relay overlay. A setting switches to "file mode"
  (no patches; disk sync only) as a safety fallback; a diagnostic command checks that the Obsidian internals exist.
- Markdown binder: on `file-open`/layout change, for each markdown editor whose file belongs to a project: `attachView`, make the editor text equal,
  install `yCollab(ytext, awareness)` as an editor extension via a reconfigurable compartment, read-only when `!canWrite`.
- UI: ribbon icon, side panel (account, projects, friends, invitations, online, history, activity), status bar, settings tab, modals.
  Strings in Russian and English.

## Testing strategy

- `shared/test`: pure functions.
- `server/test`: HTTP and WebSocket against a real server on a random port with a temp data dir and a GitHub emulator.
- `plugin/test/net`: ApiClient and ProjectConnection against the real server (spawned in-process by importing `server/src/...`).
- `plugin/test/sync`: ProjectSync against the real server with FakeHost vaults, several simulated users: join, concurrent edits, offline, conflicts,
  renames, deletes, big and corrupt attachments, role changes, relogin, reconnect storms.
- Obsidian-facing code is type-checked and bundled, and its pure logic is unit tested with fake canvas objects where practical; it cannot be run
  without Obsidian, so risky internals are guarded and covered by the diagnostic command and the manual checklist.
