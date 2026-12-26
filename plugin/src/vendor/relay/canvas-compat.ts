// Canvoyage addition, not part of Relay (https://github.com/No-Instructions/Relay, MIT, Copyright (c) 2024 No Instructions, LLC).
// The ported presence code reads and patches members of Obsidian's internal canvas objects (see CanvasView.ts). Obsidian does not promise them,
// so this names the ones that are missing in the running Obsidian, before presence is attached and fails halfway.

/** What a start-up check found missing, as short messages such as "canvas.posFromClient is not a function". */
export interface CanvasInternalsReport {
	/** Without these presence cannot work: attach nothing. */
	fatal: string[];
	/** Without these presence still runs but loses a feature, which the message names. */
	degraded: string[];
}

type Loose = Record<string, unknown>;

const isObject = (value: unknown): value is Loose => typeof value === "object" && value !== null;
const isFunction = (value: unknown): boolean => typeof value === "function";
const isNumber = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value);
/** Checked by shape, not by instanceof, so a Map from another window (a pop-out) still counts. */
const isMapLike = (value: unknown): value is Map<string, unknown> =>
	isObject(value) && isFunction(value.get) && isFunction(value.has) && isFunction(value.values);
const isElementLike = (value: unknown): boolean => isObject(value) && isFunction(value.addEventListener) && isObject(value.classList);

/** Check an Obsidian canvas view's `canvas` object (and its first node and edge, when there are any). Never throws. */
export function checkCanvasInternals(canvas: unknown): CanvasInternalsReport {
	const report: CanvasInternalsReport = { fatal: [], degraded: [] };
	try {
		inspect(canvas, report);
	} catch (error) {
		report.fatal.push(`checking the canvas failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	return report;
}

function inspect(canvas: unknown, report: CanvasInternalsReport): void {
	if (!isObject(canvas)) {
		report.fatal.push("the canvas view has no canvas object");
		return;
	}
	const needFunction = (list: string[], name: string, why?: string) => {
		if (!isFunction(canvas[name])) list.push(`canvas.${name} is not a function${why ? ` (${why})` : ""}`);
	};

	if (!isElementLike(canvas.wrapperEl) || !isFunction((canvas.wrapperEl as Loose).createEl)) report.fatal.push("canvas.wrapperEl is not an element");
	if (!isElementLike(canvas.canvasEl)) report.fatal.push("canvas.canvasEl is not an element");
	if (!isMapLike(canvas.nodes)) report.fatal.push("canvas.nodes is not a Map");
	if (!isMapLike(canvas.edges)) report.fatal.push("canvas.edges is not a Map");
	needFunction(report.fatal, "posFromClient");
	needFunction(report.fatal, "getViewportBBox");
	for (const name of ["x", "y", "zoom", "scale"]) if (!isNumber(canvas[name])) report.fatal.push(`canvas.${name} is not a number`);

	needFunction(report.degraded, "markViewportChanged", "pan and zoom are not noticed as they happen");
	needFunction(report.degraded, "onResize", "a resized view is not noticed");
	needFunction(report.degraded, "markMoved", "cards moved by others are not followed");
	needFunction(report.degraded, "markDirty", "card edits are not followed");
	needFunction(report.degraded, "setDragging", "the start and end of a drag are noticed late");
	needFunction(report.degraded, "addEdge", "a peer's new connection is not drawn until an edge has been seen");
	needFunction(report.degraded, "getEdgesForNode", "edges do not follow a card a peer is moving");
	needFunction(report.degraded, "zoomToBbox", "'locate user' does nothing");
	// canvasRect is undefined until Obsidian has measured the view, so only a present but malformed one is a finding.
	const rect = canvas.canvasRect;
	if (rect !== undefined && !(isObject(rect) && isNumber(rect.width) && isNumber(rect.height))) {
		report.degraded.push("canvas.canvasRect has no width and height (the viewport and the cursor surface cannot be sized)");
	}

	const node = isMapLike(canvas.nodes) ? canvas.nodes.values().next().value : undefined;
	if (node !== undefined) {
		if (!isObject(node)) report.fatal.push("a canvas node is not an object");
		else {
			if (typeof node.id !== "string") report.fatal.push("a canvas node's .id is not a string");
			if (!isElementLike(node.nodeEl)) report.fatal.push("a canvas node's .nodeEl is not an element");
			if (!isFunction(node.getBBox)) report.fatal.push("a canvas node's .getBBox is not a function");
			for (const name of ["x", "y", "width", "height"]) if (!isNumber(node[name])) report.fatal.push(`a canvas node's .${name} is not a number`);
		}
	}
	const edge = isMapLike(canvas.edges) ? canvas.edges.values().next().value : undefined;
	if (edge !== undefined) {
		if (!isObject(edge)) report.fatal.push("a canvas edge is not an object");
		else {
			if (typeof edge.id !== "string") report.fatal.push("a canvas edge's .id is not a string");
			if (!isElementLike(edge.lineGroupEl)) report.fatal.push("a canvas edge's .lineGroupEl is not an element");
			if (!isElementLike(edge.lineEndGroupEl)) report.degraded.push("a canvas edge's .lineEndGroupEl is not an element (a peer's selection of an edge is not shown on its arrowhead)");
			for (const end of ["from", "to"]) {
				if (!isObject(edge[end]) || !isObject((edge[end] as Loose).node)) report.fatal.push(`a canvas edge's .${end}.node is missing`);
			}
			for (const name of ["render", "attach", "destroy"]) {
				if (!isFunction(edge[name])) report.degraded.push(`a canvas edge's .${name} is not a function (a peer's connection cannot be drawn)`);
			}
		}
	}
}
