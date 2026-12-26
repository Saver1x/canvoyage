// Test helper: two or more real y-protocols Awareness instances wired together the way a provider wires them. Not a test file itself.
import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";

export interface Peer {
	awareness: Awareness;
	doc: Y.Doc;
}

export function peer(): Peer {
	const doc = new Y.Doc();
	return { doc, awareness: new Awareness(doc) };
}

/** Deliver every local change of `from` to `to` the way a provider does: encoded, then applied. */
export function link(from: Awareness, to: Awareness): void {
	from.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
		if (origin === "remote") return;
		applyAwarenessUpdate(to, encodeAwarenessUpdate(from, [...added, ...updated, ...removed]), "remote");
	});
}

/** Awareness keeps a timer running until it is destroyed. */
export function closePeer(p: Peer): void {
	p.awareness.destroy();
	p.doc.destroy();
}
