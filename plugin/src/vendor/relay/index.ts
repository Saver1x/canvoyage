// Canvoyage: the public surface of the code adapted from Relay (https://github.com/No-Instructions/Relay, MIT, Copyright (c) 2024 No Instructions, LLC).
// Everything the Obsidian layer needs from this folder is exported here; import from this file, not from the files behind it.
// This file pulls in `obsidian` (the cursor glyphs). Node-testable modules are imported by path from ./canvas-presence/ instead.

// The presence feature: live cursors, selection outlines, drag and connect previews, viewport frames, "locate user".
export { CanvasPresencePlugin } from "./canvas-presence/index.ts";
export type { CanvasPresencePluginOptions } from "./canvas-presence/index.ts";
export type { PresenceHost } from "./presence-host.ts";

// Presence wire format: the awareness fields `canvas` and `ping`, their readers and the shapes they return.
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
} from "./canvas-presence/index.ts";
export type {
	CanvasPing,
	CanvasPresenceEdge,
	CanvasPresenceEdgeEnd,
	CanvasPresenceGeometry,
	CanvasPresenceInteraction,
	CanvasPresencePointer,
	CanvasPresenceState,
	CanvasPresenceTarget,
	CanvasPresenceUser,
	CanvasPresenceViewport,
} from "./canvas-presence/index.ts";

// Publisher: the rate limiter between the local viewer and the awareness field (useful for tests and tuning).
export {
	CanvasPresencePublisher,
	CURSOR_INTERVAL_MS,
	INBOUND_CURSOR_BUDGET_PER_S,
	SELECTION_INTERVAL_MS,
	VIEWPORT_INTERVAL_MS,
	cursorIntervalFor,
	adoptEdgeConstructor,
	CURSOR_STALE_MS,
} from "./canvas-presence/index.ts";
export type {
	CanvasPresencePublisherOptions,
	CanvasPresenceSink,
} from "./canvas-presence/index.ts";

// Typings of Obsidian's internal canvas objects, and the walk over every open canvas view.
export { iterateCanvasViews, isCanvasEdge } from "./CanvasView.ts";
export type {
	CanvasBBox,
	CanvasData,
	CanvasEdge,
	CanvasEdgeConstructor,
	CanvasEdgeData,
	CanvasEdgeEnd,
	CanvasEdgeEndStyle,
	CanvasNode,
	CanvasNodeData,
	CanvasNodeGeometry,
	CanvasPoint,
	CanvasRect,
	CanvasSide,
	CanvasView,
	ObsidianCanvas,
} from "./CanvasView.ts";

// Start-up check of the Obsidian internals the presence code relies on (not from Relay): call it before attaching presence to a view.
export { checkCanvasInternals } from "./canvas-compat.ts";
export type { CanvasInternalsReport } from "./canvas-compat.ts";

// Method patching with cleanup. Call Patcher.destroy() when the plugin unloads.
export { Patcher, getPatcher } from "./Patcher.ts";

// Time.
export { DefaultTimeProvider, systemTimeProvider } from "./TimeProvider.ts";
export type { TimeProvider } from "./TimeProvider.ts";

// Logging used by the ported code. warn and error always print; debug and log only while debugging is on.
export { HasLogging, curryLog, isDebugging, setDebugging } from "./debug.ts";
export type { LogFn } from "./debug.ts";
