// In-memory DocStore for tests and for runs without IndexedDB. Behaves like the IndexedDB store: bytes are copied
// on the way in and out, meta values are structured-cloned, `keys` is sorted, a closed store rejects every call.
// Erasable TypeScript only.
import type { DocStore } from "../types.ts";
import { copyBytes } from "./bytes.ts";
import { DocStoreError } from "./store-error.ts";

export class MemoryDocStore implements DocStore {
	private readonly docs = new Map<string, Uint8Array[]>();
	private readonly meta = new Map<string, unknown>();
	private closed = false;

	async getUpdates(key: string): Promise<Uint8Array[]> {
		this.assertOpen();
		return (this.docs.get(key) ?? []).map(copyBytes);
	}

	async appendUpdate(key: string, update: Uint8Array): Promise<void> {
		this.assertOpen();
		const list = this.docs.get(key);
		const copy = copyBytes(update);
		if (list) list.push(copy);
		else this.docs.set(key, [copy]);
	}

	async replace(key: string, fullState: Uint8Array): Promise<void> {
		this.assertOpen();
		this.docs.set(key, [copyBytes(fullState)]);
	}

	async remove(key: string): Promise<void> {
		this.assertOpen();
		this.docs.delete(key);
		this.meta.delete(key);
	}

	async getMeta<T = unknown>(key: string): Promise<T | undefined> {
		this.assertOpen();
		if (!this.meta.has(key)) return undefined;
		return structuredClone(this.meta.get(key)) as T;
	}

	async setMeta(key: string, value: unknown): Promise<void> {
		this.assertOpen();
		if (value === undefined) {
			this.meta.delete(key);
			return;
		}
		this.meta.set(key, structuredClone(value));
	}

	async deleteMeta(key: string): Promise<void> {
		this.assertOpen();
		this.meta.delete(key);
	}

	async keys(prefix: string): Promise<string[]> {
		this.assertOpen();
		const found = new Set<string>();
		for (const key of this.docs.keys()) if (key.startsWith(prefix)) found.add(key);
		for (const key of this.meta.keys()) if (key.startsWith(prefix)) found.add(key);
		return [...found].sort(compareKeys);
	}

	async close(): Promise<void> {
		this.closed = true;
	}

	private assertOpen(): void {
		if (this.closed) throw new DocStoreError("closed", "The document store is closed");
	}
}

/** IndexedDB orders string keys by UTF-16 code units, which is also what `<` does on JS strings. */
export function compareKeys(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}
