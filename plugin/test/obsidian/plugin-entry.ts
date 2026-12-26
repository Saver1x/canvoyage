// Entry point bundled by plugin-load.test.ts: the real plugin class (main.ts) with the obsidian module replaced by a stub,
// plus the in-memory Obsidian the tests drive it with and the plugin's own windows (to open them directly).
export { default as CanvoyagePlugin } from "../../src/main.ts";
export { createFakeApp } from "../support/fake-obsidian-app.ts";
export { notices, remote } from "../support/obsidian-runtime-stub.ts";
export { allElements, controlOf, findButton, findInput, hasText, openModals, typeInto } from "../support/fake-ui.ts";
export { PanelView } from "../../src/obsidian/ui/panel.ts";
export { HistoryModal, InviteModal, JoinModal, MembersModal, ShareFolderModal, StatusModal } from "../../src/obsidian/ui/modals.ts";
