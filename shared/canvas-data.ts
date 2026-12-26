// Canvas data model: JSON <-> Yjs, three-way merge, Obsidian-style formatting, path mapping.
//
// The merge functions and the Obsidian JSON formatter are adapted from Relay
// (https://github.com/No-Instructions/Relay, MIT, Copyright (c) 2024 No Instructions, LLC): src/CanvasData.ts.
// The Yjs layout (field-level maps per node and edge, one Y.Text per text node) is Canvoyage's own, see docs/PROTOCOL.md §5.2.
// Erasable TypeScript only.
import * as Y from "yjs";
import { mergeText, setYTextContent } from "./text-diff.ts";
import { normalizeProjectPath, toProjectPath, toVaultPath } from "./files.ts";

export interface CanvasNodeJson {
	id: string;
	type: string;
	x: number;
	y: number;
	width: number;
	height: number;
	text?: string;
	file?: string;
	subpath?: string;
	url?: string;
	label?: string;
	color?: string;
	[extra: string]: unknown;
}

export interface CanvasEdgeJson {
	id: string;
	fromNode: string;
	fromSide?: string;
	fromEnd?: string;
	toNode: string;
	toSide?: string;
	toEnd?: string;
	color?: string;
	label?: string;
	[extra: string]: unknown;
}

export interface CanvasJson {
	nodes: CanvasNodeJson[];
	edges: CanvasEdgeJson[];
}

export const CANVAS_TEXT_PREFIX = "t:";
export const EXTERNAL_PATH_PREFIX = "../vault/";

/** Loose deep comparison; an `undefined` value counts as absent (Relay src/areObjectsEqual.ts). */
export function areObjectsEqual(obj1: unknown, obj2: unknown): boolean {
	if (!obj1 || !obj2) return false;
	const a = obj1 as Record<string, unknown>;
	const b = obj2 as Record<string, unknown>;
	for (const key in a) {
		const value = a[key];
		if (value === undefined) {
			if (b[key] !== undefined) return false;
		} else if (typeof value === "object" && value !== null) {
			if (!areObjectsEqual(value, b[key])) return false;
		} else if (value !== b[key]) {
			return false;
		}
	}
	for (const key in b) {
		if (b[key] !== undefined && !(key in a)) return false;
	}
	return true;
}

function valuesEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a === "object" && typeof b === "object" && a !== null && b !== null) {
		return areObjectsEqual(a, b) && (Array.isArray(a) === Array.isArray(b));
	}
	return false;
}

/** Parse the text of a `.canvas` file. Empty text is an empty canvas; invalid JSON gives null. */
export function parseCanvasJson(text: string): CanvasJson | null {
	if (text.trim() === "") return { nodes: [], edges: [] };
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const raw = value as { nodes?: unknown; edges?: unknown };
	const keep = <T extends { id: string }>(list: unknown): T[] =>
		Array.isArray(list)
			? (list.filter(
					(item) => typeof item === "object" && item !== null && typeof (item as { id?: unknown }).id === "string" && (item as { id: string }).id.length > 0,
				) as T[])
			: [];
	return { nodes: keep<CanvasNodeJson>(raw.nodes), edges: keep<CanvasEdgeJson>(raw.edges) };
}

// ---------------------------------------------------------------------------------------------
// Equality and merging (Relay)
// ---------------------------------------------------------------------------------------------

interface CanvasItem {
	id: string;
}

function areCanvasItemsEqual<T extends CanvasItem>(left: readonly T[], right: readonly T[]): boolean {
	if (left.length !== right.length) return false;
	const rightById = new Map(right.map((item) => [item.id, item]));
	for (const leftItem of left) {
		const rightItem = rightById.get(leftItem.id);
		if (!rightItem || !areObjectsEqual(leftItem, rightItem)) return false;
	}
	return true;
}

export function areCanvasDataEqual(left: CanvasJson | null | undefined, right: CanvasJson | null | undefined): boolean {
	if (!left || !right) return false;
	return areCanvasItemsEqual(left.nodes ?? [], right.nodes ?? []) && areCanvasItemsEqual(left.edges ?? [], right.edges ?? []);
}

/**
 * Merge canvas data exported from the CRDT with the data a view currently renders. CRDT items are authoritative for shared ids;
 * view-only items are kept because they are local edits not pushed yet. Absence is never treated as deletion.
 * Returns null when the view already renders the merged result.
 */
export function mergeCanvasViewData(crdt: CanvasJson, view: CanvasJson): CanvasJson | null {
	const merged: CanvasJson = { nodes: [...crdt.nodes], edges: [...crdt.edges] };
	const knownNodes = new Set(crdt.nodes.map((node) => node.id));
	const knownEdges = new Set(crdt.edges.map((edge) => edge.id));
	for (const node of view.nodes) if (!knownNodes.has(node.id)) merged.nodes.push(node);
	for (const edge of view.edges) if (!knownEdges.has(edge.id)) merged.edges.push(edge);
	if (merged.nodes.length === 0 && merged.edges.length === 0) return null;
	if (areCanvasDataEqual(merged, view)) return null;
	return merged;
}

export type MergeWarn = (message: string) => void;

function mergeItem<T extends CanvasItem>(base: T | undefined, ours: T, theirs: T, warn: MergeWarn): T {
	const keys = new Set([...Object.keys(ours), ...Object.keys(theirs), ...(base ? Object.keys(base) : [])]);
	const out: Record<string, unknown> = {};
	const baseRec = (base ?? {}) as Record<string, unknown>;
	const oursRec = ours as Record<string, unknown>;
	const theirsRec = theirs as Record<string, unknown>;
	for (const key of keys) {
		const b = baseRec[key];
		const o = oursRec[key];
		const t = theirsRec[key];
		if (key === "text" && typeof o === "string" && typeof t === "string") {
			const merged = mergeText(typeof b === "string" ? b : "", o, t);
			if (merged.dropped > 0) warn(`card text merge dropped ${merged.dropped} patch(es)`);
			out[key] = merged.text;
			continue;
		}
		const oursChanged = !valuesEqual(b, o);
		const theirsChanged = !valuesEqual(b, t);
		// A field changed on one side takes that side; changed on both takes ours (the CRDT side).
		let value = theirsChanged && !oursChanged ? t : o;
		// A field deleted on one side never beats a concurrent edit on the other.
		if (value === undefined && theirsChanged && t !== undefined) value = t;
		if (value !== undefined) out[key] = value;
	}
	return out as T;
}

function mergeItemLists<T extends CanvasItem>(base: readonly T[], ours: readonly T[], theirs: readonly T[], warn: MergeWarn): T[] {
	const baseById = new Map(base.map((item) => [item.id, item]));
	const oursById = new Map(ours.map((item) => [item.id, item]));
	const theirsById = new Map(theirs.map((item) => [item.id, item]));
	const ids = new Set([...oursById.keys(), ...theirsById.keys(), ...baseById.keys()]);
	const merged: T[] = [];
	for (const id of ids) {
		const b = baseById.get(id);
		const o = oursById.get(id);
		const t = theirsById.get(id);
		if (o && t) {
			merged.push(mergeItem(b, o, t, warn));
			continue;
		}
		const survivor = o ?? t;
		if (!survivor) continue; // in base only: deleted on both sides
		if (!b) {
			merged.push(survivor); // added on one side
			continue;
		}
		// In base and on one side only: a delete on the other side wins only when the surviving side is unchanged.
		if (!areObjectsEqual(survivor, b)) merged.push(survivor);
	}
	return merged;
}

/**
 * Three-way canvas merge. base = last state disk and CRDT agreed on; ours = CRDT export; theirs = disk/view data.
 * One-sided changes take the side that made them; a value changed on both resolves to ours; an edit beats a concurrent
 * delete. Identity is the unit of merging, the field is the unit of conflict, and card text merges at character level.
 * Edges whose endpoints did not survive are dropped.
 */
export function mergeCanvasThreeWay(base: CanvasJson, ours: CanvasJson, theirs: CanvasJson, warn: MergeWarn = () => {}): CanvasJson {
	const nodes = mergeItemLists(base.nodes ?? [], ours.nodes ?? [], theirs.nodes ?? [], warn);
	const nodeIds = new Set(nodes.map((node) => node.id));
	const edges = mergeItemLists(base.edges ?? [], ours.edges ?? [], theirs.edges ?? [], warn).filter(
		(edge) => nodeIds.has(edge.fromNode) && nodeIds.has(edge.toNode),
	);
	return { nodes, edges };
}

function foreignItems<T extends CanvasItem>(rendered: readonly T[], local: readonly T[], disk: readonly T[]): T[] {
	const localById = new Map(local.map((item) => [item.id, item]));
	const diskById = new Map(disk.map((item) => [item.id, item]));
	return rendered.filter((item) => {
		const own = localById.get(item.id);
		const saved = diskById.get(item.id);
		return !((!!own && areObjectsEqual(item, own)) || (!!saved && areObjectsEqual(item, saved)));
	});
}

/** Rendered items that match neither the CRDT nor the disk copy. */
export function foreignViewItems(
	view: CanvasJson | null | undefined,
	local: CanvasJson | null | undefined,
	disk: CanvasJson | null | undefined,
): { nodes: CanvasNodeJson[]; edges: CanvasEdgeJson[] } {
	return {
		nodes: foreignItems(view?.nodes ?? [], local?.nodes ?? [], disk?.nodes ?? []),
		edges: foreignItems(view?.edges ?? [], local?.edges ?? [], disk?.edges ?? []),
	};
}

/**
 * Whether a canvas view's rendered data can be taken as the file's own. Obsidian reuses canvas views across file switches,
 * so between the file pointer moving and setViewData landing a view still renders the previous file's content.
 */
export function viewDataBelongsToFile(
	view: CanvasJson | null | undefined,
	local: CanvasJson | null | undefined,
	disk: CanvasJson | null | undefined,
): boolean {
	if (!view) return false;
	if ((view.nodes ?? []).length === 0) {
		return !!disk && (disk.nodes ?? []).length === 0 && (disk.edges ?? []).length === 0 && (view.edges ?? []).length === 0;
	}
	const foreign = foreignViewItems(view, local, disk);
	return foreign.nodes.length === 0 && foreign.edges.length === 0;
}

// ---------------------------------------------------------------------------------------------
// Obsidian-style JSON formatting (Relay src/CanvasData.ts formatCanvasData)
// ---------------------------------------------------------------------------------------------

function isPrimitiveJsonValue(value: unknown): boolean {
	return typeof value !== "object";
}

function formatLines(value: unknown): string[] {
	if (value === undefined) return ["null"];
	if (isPrimitiveJsonValue(value) || value === null) return [JSON.stringify(value)];
	if (Array.isArray(value)) {
		if (value.every(isPrimitiveJsonValue)) return [JSON.stringify(value)];
		const lines = ["["];
		const lastIndex = value.length - 1;
		for (let index = 0; index <= lastIndex; index++) {
			const childLines = formatLines(value[index]);
			const lastChild = childLines.length - 1;
			for (let li = 0; li <= lastChild; li++) {
				let line = `\t${childLines[li]}`;
				if (li === lastChild && index !== lastIndex) line += ",";
				lines.push(line);
			}
		}
		lines.push("]");
		return lines;
	}
	const record = value as Record<string, unknown>;
	let primitiveOnly = true;
	for (const key in record) {
		if (Object.prototype.hasOwnProperty.call(record, key) && !isPrimitiveJsonValue(record[key])) {
			primitiveOnly = false;
			break;
		}
	}
	if (primitiveOnly) return [JSON.stringify(record)];
	const keys = Object.keys(record).filter((key) => record[key] !== undefined);
	const lines = ["{"];
	const lastIndex = keys.length - 1;
	for (let index = 0; index <= lastIndex; index++) {
		const key = keys[index];
		const childLines = formatLines(record[key]);
		childLines[0] = `${JSON.stringify(key)}:${childLines[0]}`;
		const lastChild = childLines.length - 1;
		for (let li = 0; li <= lastChild; li++) {
			let line = `\t${childLines[li]}`;
			if (li === lastChild && index !== lastIndex) line += ",";
			lines.push(line);
		}
	}
	lines.push("}");
	return lines;
}

/** Serialise canvas data the way Obsidian writes it (tabs, one object per line). */
export function formatCanvasData(data: CanvasJson): string {
	return formatLines(data).join("\n");
}

// ---------------------------------------------------------------------------------------------
// Yjs layout (docs/PROTOCOL.md §5.2)
// ---------------------------------------------------------------------------------------------

const NODE_KEY_ORDER = ["id", "type", "text", "file", "subpath", "url", "label", "background", "backgroundStyle", "x", "y", "width", "height", "color"];
const EDGE_KEY_ORDER = ["id", "fromNode", "fromSide", "fromEnd", "toNode", "toSide", "toEnd", "color", "label"];

function orderKeys<T extends Record<string, unknown>>(item: T, order: readonly string[]): T {
	const out: Record<string, unknown> = {};
	for (const key of order) if (item[key] !== undefined) out[key] = item[key];
	for (const key of Object.keys(item).sort()) if (!(key in out) && item[key] !== undefined) out[key] = item[key];
	return out as T;
}

/** JSON-safe copy: drops undefined, replaces non-finite numbers by null. */
function cleanValue<T>(value: T): T {
	if (typeof value === "number" && !Number.isFinite(value)) return null as T;
	if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : cleanValue(item))) as T;
	if (value === null || typeof value !== "object") return value;
	const copy: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
		if (item !== undefined) copy[key] = cleanValue(item);
	}
	return copy as T;
}

export function canvasNodes(ydoc: Y.Doc): Y.Map<Y.Map<unknown>> {
	return ydoc.getMap<Y.Map<unknown>>("nodes");
}
export function canvasEdges(ydoc: Y.Doc): Y.Map<Y.Map<unknown>> {
	return ydoc.getMap<Y.Map<unknown>>("edges");
}
export function canvasAuthors(ydoc: Y.Doc): Y.Map<{ u: string; t: number }> {
	return ydoc.getMap<{ u: string; t: number }>("authors");
}
export function canvasTextOf(ydoc: Y.Doc, nodeId: string): Y.Text {
	return ydoc.getText(CANVAS_TEXT_PREFIX + nodeId);
}

/** Write the schema header so even an empty canvas produces non-empty CRDT history. */
export function ensureCanvasHeader(ydoc: Y.Doc, origin?: unknown): void {
	const meta = ydoc.getMap<number>("meta");
	if (meta.get("v") === 1) return;
	ydoc.transact(() => meta.set("v", 1), origin);
}

/** The canvas the Yjs doc currently describes (project-relative file paths, nodes ordered per the protocol). */
export function exportCanvas(ydoc: Y.Doc): CanvasJson {
	const nodes: CanvasNodeJson[] = [];
	const edges: CanvasEdgeJson[] = [];
	canvasNodes(ydoc).forEach((ynode, id) => {
		if (!(ynode instanceof Y.Map)) return;
		const node = { ...cleanValue(ynode.toJSON() as Record<string, unknown>), id } as CanvasNodeJson;
		if (node.type === "text") node.text = canvasTextOf(ydoc, id).toString();
		nodes.push(orderKeys(node, NODE_KEY_ORDER));
	});
	canvasEdges(ydoc).forEach((yedge, id) => {
		if (!(yedge instanceof Y.Map)) return;
		edges.push(orderKeys({ ...cleanValue(yedge.toJSON() as Record<string, unknown>), id } as CanvasEdgeJson, EDGE_KEY_ORDER));
	});
	nodes.sort((a, b) => {
		const ga = a.type === "group" ? 0 : 1;
		const gb = b.type === "group" ? 0 : 1;
		if (ga !== gb) return ga - gb;
		return (a.y ?? 0) - (b.y ?? 0) || (a.x ?? 0) - (b.x ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
	});
	edges.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return { nodes, edges };
}

export interface ApplyOptions {
	/** When set, only items whose id is in this baseline may be deleted (a merge can never delete content it did not see). */
	deletionBaseline?: CanvasJson | null;
	/** User id recorded in the `authors` map for created and changed items. */
	by?: string;
	now?: number;
}

function applyFields(ymap: Y.Map<unknown>, fields: Record<string, unknown>, skip: ReadonlySet<string>): boolean {
	let changed = false;
	for (const [key, raw] of Object.entries(fields)) {
		if (skip.has(key) || raw === undefined) continue;
		const value = cleanValue(raw);
		if (!valuesEqual(ymap.get(key), value)) {
			ymap.set(key, value);
			changed = true;
		}
	}
	for (const key of [...ymap.keys()]) {
		if (!skip.has(key) && fields[key] === undefined) {
			ymap.delete(key);
			changed = true;
		}
	}
	return changed;
}

/**
 * Make the Yjs doc describe `data`, changing only what differs (field level). Text of text nodes goes into Y.Text with a minimal edit.
 * Returns true when anything changed. Runs in a single transaction with `origin`.
 */
export function applyCanvasData(ydoc: Y.Doc, data: CanvasJson, origin?: unknown, options: ApplyOptions = {}): boolean {
	const ynodes = canvasNodes(ydoc);
	const yedges = canvasEdges(ydoc);
	const authors = canvasAuthors(ydoc);
	const now = options.now ?? Date.now();
	const deletableNodes = options.deletionBaseline ? new Set(options.deletionBaseline.nodes.map((n) => n.id)) : null;
	const deletableEdges = options.deletionBaseline ? new Set(options.deletionBaseline.edges.map((e) => e.id)) : null;
	let changed = false;
	ydoc.transact(() => {
		const seenNodes = new Set<string>();
		for (const node of data.nodes) {
			if (typeof node.id !== "string" || node.id === "") continue;
			seenNodes.add(node.id);
			let ynode = ynodes.get(node.id);
			let itemChanged = false;
			if (!ynode) {
				ynode = new Y.Map<unknown>();
				ynodes.set(node.id, ynode);
				itemChanged = true;
			}
			const isText = node.type === "text";
			const skip = new Set(isText ? ["id", "text"] : ["id"]);
			if (applyFields(ynode, node as Record<string, unknown>, skip)) itemChanged = true;
			if (isText && typeof node.text === "string") {
				if (setYTextContent(canvasTextOf(ydoc, node.id), node.text, origin)) itemChanged = true;
			}
			if (itemChanged) {
				changed = true;
				if (options.by) authors.set(node.id, { u: options.by, t: now });
			}
		}
		for (const id of [...ynodes.keys()]) {
			if (!seenNodes.has(id) && (deletableNodes === null || deletableNodes.has(id))) {
				ynodes.delete(id);
				authors.delete(id);
				changed = true;
			}
		}
		const seenEdges = new Set<string>();
		for (const edge of data.edges) {
			if (typeof edge.id !== "string" || edge.id === "") continue;
			seenEdges.add(edge.id);
			let yedge = yedges.get(edge.id);
			let itemChanged = false;
			if (!yedge) {
				yedge = new Y.Map<unknown>();
				yedges.set(edge.id, yedge);
				itemChanged = true;
			}
			if (applyFields(yedge, edge as Record<string, unknown>, new Set(["id"]))) itemChanged = true;
			if (itemChanged) {
				changed = true;
				if (options.by) authors.set(edge.id, { u: options.by, t: now });
			}
		}
		for (const id of [...yedges.keys()]) {
			if (!seenEdges.has(id) && (deletableEdges === null || deletableEdges.has(id))) {
				yedges.delete(id);
				authors.delete(id);
				changed = true;
			}
		}
	}, origin);
	return changed;
}

// ---------------------------------------------------------------------------------------------
// Path mapping at the vault boundary (docs/PROTOCOL.md §5.3)
// ---------------------------------------------------------------------------------------------

function mapFiles(data: CanvasJson, fn: (file: string) => string): CanvasJson {
	return {
		nodes: data.nodes.map((node) => (typeof node.file === "string" ? { ...node, file: fn(node.file) } : node)),
		edges: data.edges,
	};
}

/** Vault-relative `file` references → project-relative (what is stored in the shared doc). */
export function canvasToShared(data: CanvasJson, root: string): CanvasJson {
	return mapFiles(data, (file) => {
		const rel = toProjectPath(root, file);
		return rel !== null ? rel : EXTERNAL_PATH_PREFIX + file;
	});
}

/** Project-relative `file` references → vault-relative. Unsafe paths are replaced by a harmless dead path. */
export function canvasFromShared(data: CanvasJson, root: string): CanvasJson {
	return mapFiles(data, (file) => {
		if (file.startsWith(EXTERNAL_PATH_PREFIX)) {
			// A reference outside the project is only meaningful on the machine that made it, but its text comes from the network:
			// it must still be a plain relative vault path (no `..`, drive letters, dot folders), or it is replaced by a dead path.
			const outside = normalizeProjectPath(file.slice(EXTERNAL_PATH_PREFIX.length));
			return outside ?? toVaultPath(root, "invalid-path");
		}
		const safe = normalizeProjectPath(file);
		return toVaultPath(root, safe ?? "invalid-path");
	});
}
