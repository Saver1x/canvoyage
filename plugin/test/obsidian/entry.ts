// Entry point bundled by the binder tests: the real Obsidian-layer code with the obsidian module replaced by a stub.
export { CanvasViewBinding, CanvasBinder } from "../../src/obsidian/canvas-binder.ts";
export { MarkdownBinder } from "../../src/obsidian/markdown-binder.ts";
export { ObsidianHost } from "../../src/obsidian/host.ts";
export { TFile, MarkdownView, Notice, notices } from "../support/obsidian-runtime-stub.ts";
export { normalizeData } from "../../src/obsidian/settings.ts";
