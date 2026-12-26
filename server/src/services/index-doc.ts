// Read access to the project index document (docs/PROTOCOL.md §5.1) for exports and clean-up jobs.
// Everything here tolerates malformed content: a bad entry is skipped, never an exception.
import * as Y from "yjs";
import { isSha256Hex, type FileKind } from "../../../shared/files.ts";

export interface IndexFile {
	id: string;
	path: unknown;
	kind: FileKind | null;
	hash: string | null;
	size: number;
	mime: string | null;
	mtime: number;
	by: string;
	/** Deletion time of a tombstone. */
	del: number | null;
}

function kindOf(value: unknown): FileKind | null {
	return value === "canvas" || value === "md" || value === "blob" ? value : null;
}

/** Every entry of the `files` map, valid or not. Throws only if the root `files` is not a map. */
export function readIndexFiles(ydoc: Y.Doc): IndexFile[] {
	const files = ydoc.getMap<unknown>("files");
	const out: IndexFile[] = [];
	files.forEach((entry, id) => {
		if (!(entry instanceof Y.Map)) return;
		const get = (key: string): unknown => entry.get(key);
		const hash = get("hash");
		const del = get("del");
		const size = get("size");
		const mtime = get("mtime");
		const mime = get("mime");
		out.push({
			id,
			path: get("path"),
			kind: kindOf(get("kind")),
			hash: isSha256Hex(hash) ? hash : null,
			size: typeof size === "number" && Number.isFinite(size) ? size : 0,
			mime: typeof mime === "string" ? mime : null,
			mtime: typeof mtime === "number" && Number.isFinite(mtime) ? mtime : 0,
			by: typeof get("by") === "string" ? (get("by") as string) : "",
			del: typeof del === "number" && Number.isFinite(del) ? del : null,
		});
	});
	return out;
}

/** Delete entries from the `files` map (call inside a transaction). Returns the ids actually removed. */
export function removeIndexEntries(ydoc: Y.Doc, ids: readonly string[]): string[] {
	const files = ydoc.getMap<unknown>("files");
	const removed: string[] = [];
	for (const id of ids) {
		if (files.has(id)) {
			files.delete(id);
			removed.push(id);
		}
	}
	return removed;
}
