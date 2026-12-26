// Tiny in-memory DocStore for tests (the real memory store lives in core/store/; this one has no dependency on it).
import type { DocStore } from "../types.ts";

export interface TestStore extends DocStore {
	/** Counters for assertions. */
	readonly stats: { appended: number; replaced: number; metaWrites: number };
	/** Number of stored update chunks for a doc key. */
	updateCount(key: string): number;
	closed: boolean;
}

export function createTestStore(): TestStore {
	const docs = new Map<string, Uint8Array[]>();
	const meta = new Map<string, unknown>();
	const stats = { appended: 0, replaced: 0, metaWrites: 0 };
	const store: TestStore = {
		stats,
		closed: false,
		updateCount: (key) => docs.get(key)?.length ?? 0,
		async getUpdates(key) {
			return (docs.get(key) ?? []).map((u) => u.slice());
		},
		async appendUpdate(key, update) {
			stats.appended++;
			const list = docs.get(key) ?? [];
			list.push(update.slice());
			docs.set(key, list);
		},
		async replace(key, fullState) {
			stats.replaced++;
			docs.set(key, [fullState.slice()]);
		},
		async remove(key) {
			docs.delete(key);
			meta.delete(key);
		},
		async getMeta<T = unknown>(key: string) {
			if (!meta.has(key)) return undefined;
			return structuredClone(meta.get(key)) as T;
		},
		async setMeta(key, value) {
			stats.metaWrites++;
			meta.set(key, structuredClone(value));
		},
		async deleteMeta(key) {
			meta.delete(key);
		},
		async keys(prefix) {
			return [...new Set([...docs.keys(), ...meta.keys()])].filter((k) => k.startsWith(prefix)).sort();
		},
		async close() {
			store.closed = true;
		},
	};
	return store;
}
