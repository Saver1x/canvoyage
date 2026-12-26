// Adapted from Relay (https://github.com/No-Instructions/Relay, MIT, Copyright (c) 2024 No Instructions, LLC): src/canvas-presence/index.ts
// Changes: import extensions; also exports the ping field (CANVAS_PING_FIELD, CanvasPing, readCanvasPing) and the other readers and helpers the Obsidian layer needs.
/**
 * Canvas presence: cursors, viewports, selections, and in-progress
 * connections shared between viewers of the same canvas through yjs
 * awareness. One CanvasPresencePlugin per attached canvas view.
 */

export { CanvasPresencePlugin } from "./CanvasPresencePlugin.ts";
export type { CanvasPresencePluginOptions } from "./CanvasPresencePlugin.ts";
export {
	CanvasPresencePublisher,
	CURSOR_INTERVAL_MS,
	INBOUND_CURSOR_BUDGET_PER_S,
	SELECTION_INTERVAL_MS,
	VIEWPORT_INTERVAL_MS,
	cursorIntervalFor,
} from "./CanvasPresencePublisher.ts";
export type {
	CanvasPresencePublisherOptions,
	CanvasPresenceSink,
} from "./CanvasPresencePublisher.ts";
export { adoptEdgeConstructor, CURSOR_STALE_MS } from "./CanvasPresenceOverlay.ts";
export {
	CANVAS_PING_FIELD,
	CANVAS_PRESENCE_FIELD,
	CANVAS_PRESENCE_VERSION,
	DEFAULT_CURSOR_SHAPE,
	emptyCanvasPresence,
	isCanvasSide,
	isCursorKeyword,
	readCanvasPing,
	readCanvasPoint,
	readCanvasPresence,
	readCanvasPresenceUser,
	readOnlyCanvasPresence,
} from "./types.ts";
export type {
	CanvasPing,
	CanvasPresenceEdge,
	CanvasPresenceEdgeEnd,
	CanvasPresenceGeometry,
	CanvasPresenceInteraction,
	CanvasPresencePointer,
	CanvasPresenceTarget,
	CanvasPresenceState,
	CanvasPresenceUser,
	CanvasPresenceViewport,
} from "./types.ts";
