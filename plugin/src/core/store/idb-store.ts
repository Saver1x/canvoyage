// DocStore on top of IndexedDB (Obsidian's Electron renderer), also used with fake-indexeddb in tests.
//
// One database, two object stores:
//   updates  auto-increment key, value { key, data }, index `byKey` on `key` (records of one doc come back in insertion order)
//   meta     out-of-line string key, value = any structured-clonable value
// Doc keys and meta keys share one namespace for `keys(prefix)`; `remove(key)` deletes both kinds under the exact key.
// Erasable TypeScript only.
import type { DocStore } from "../types.ts";
import { exactBytes } from "./bytes.ts";
import { compareKeys } from "./memory-store.ts";
import { DocStoreError } from "./store-error.ts";
import type { DocStoreErrorCode } from "./store-error.ts";

const SCHEMA_VERSION = 1;
const UPDATES = "updates";
const META = "meta";
const BY_KEY = "byKey";

interface UpdateRecord {
	key: string;
	data: Uint8Array;
}

/**
 * @param name database name
 * @param idb IndexedDB factory (default: the global one)
 * @param keyRangeCtor IDBKeyRange constructor (default: the global one). Needed for prefix queries by key range; when it
 *        is unavailable `keys` falls back to a seeking cursor, which visits the same records.
 */
export function createIdbDocStore(
	name: string,
	idb: IDBFactory | undefined = globalThis.indexedDB,
	keyRangeCtor: typeof IDBKeyRange | undefined = globalThis.IDBKeyRange,
): DocStore {
	if (!idb) throw new DocStoreError("unavailable", "IndexedDB is not available in this environment");
	const factory: IDBFactory = idb;

	let closed = false;
	let dbPromise: Promise<IDBDatabase> | null = null;
	let current: IDBDatabase | null = null;

	function forget(db: IDBDatabase): void {
		if (current === db) {
			current = null;
			dbPromise = null;
		}
	}

	function openDb(): Promise<IDBDatabase> {
		if (closed) return Promise.reject(new DocStoreError("closed", "The document store is closed"));
		if (dbPromise) return dbPromise;
		const attempt = new Promise<IDBDatabase>((resolve, reject) => {
			let request: IDBOpenDBRequest;
			try {
				request = factory.open(name, SCHEMA_VERSION);
			} catch (error) {
				reject(mapError(error, "unavailable", "Cannot open the local document database"));
				return;
			}
			let settled = false;
			request.onupgradeneeded = () => {
				const db = request.result;
				if (!db.objectStoreNames.contains(UPDATES)) {
					const store = db.createObjectStore(UPDATES, { autoIncrement: true });
					store.createIndex(BY_KEY, "key");
				}
				if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
			};
			request.onsuccess = () => {
				const db = request.result;
				if (settled || closed) {
					// A late success after a "blocked" rejection, or the store was closed while opening: do not leak the handle.
					db.close();
					if (!settled) {
						settled = true;
						reject(new DocStoreError("closed", "The document store is closed"));
					}
					return;
				}
				settled = true;
				db.onversionchange = () => {
					db.close();
					forget(db);
				};
				db.onclose = () => forget(db);
				current = db;
				resolve(db);
			};
			request.onerror = () => {
				if (settled) return;
				settled = true;
				reject(mapError(request.error, "unavailable", "Cannot open the local document database"));
			};
			request.onblocked = () => {
				if (settled) return;
				settled = true;
				reject(new DocStoreError("blocked", "The local document database is blocked by another open window; close it and retry"));
			};
		});
		dbPromise = attempt;
		attempt.catch(() => {
			if (dbPromise === attempt) dbPromise = null;
		});
		return attempt;
	}

	function transact<T>(
		db: IDBDatabase,
		mode: IDBTransactionMode,
		stores: string | string[],
		work: (tx: IDBTransaction, setResult: (value: T) => void) => void,
	): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			let result: T | undefined;
			let tx: IDBTransaction;
			try {
				tx = db.transaction(stores, mode);
			} catch (error) {
				reject(mapError(error, "failed", "Cannot start a database transaction"));
				return;
			}
			tx.oncomplete = () => resolve(result as T);
			tx.onabort = () => reject(mapError(tx.error, "failed", "The database transaction was aborted"));
			try {
				work(tx, (value) => {
					result = value;
				});
			} catch (error) {
				try {
					tx.abort();
				} catch {
					// already finished
				}
				reject(mapError(error, "failed", "The database transaction failed"));
			}
		});
	}

	/** Runs a transaction; when the browser closed the connection under us, reopens once and retries. */
	async function run<T>(
		mode: IDBTransactionMode,
		stores: string | string[],
		work: (tx: IDBTransaction, setResult: (value: T) => void) => void,
	): Promise<T> {
		for (let attempt = 0; ; attempt++) {
			const db = await openDb();
			try {
				return await transact<T>(db, mode, stores, work);
			} catch (error) {
				if (attempt === 0 && !closed && error instanceof DocStoreError && error.code === "closed") {
					forget(db);
					continue;
				}
				throw error;
			}
		}
	}

	const prefixRange = (prefix: string): IDBKeyRange | undefined => {
		if (!keyRangeCtor || prefix === "") return undefined;
		const upper = prefixSuccessor(prefix);
		return upper === null ? keyRangeCtor.lowerBound(prefix) : keyRangeCtor.bound(prefix, upper, false, true);
	};

	return {
		getUpdates(key) {
			return run<Uint8Array[]>("readonly", UPDATES, (tx, setResult) => {
				const request = tx.objectStore(UPDATES).index(BY_KEY).getAll(key);
				request.onsuccess = () => setResult((request.result as UpdateRecord[]).map((record) => record.data));
			});
		},

		appendUpdate(key, update) {
			return run<void>("readwrite", UPDATES, (tx) => {
				tx.objectStore(UPDATES).add({ key, data: exactBytes(update) } satisfies UpdateRecord);
			});
		},

		replace(key, fullState) {
			return run<void>("readwrite", UPDATES, (tx) => {
				const store = tx.objectStore(UPDATES);
				const request = store.index(BY_KEY).getAllKeys(key);
				request.onsuccess = () => {
					for (const primaryKey of request.result) store.delete(primaryKey);
					store.add({ key, data: exactBytes(fullState) } satisfies UpdateRecord);
				};
			});
		},

		remove(key) {
			return run<void>("readwrite", [UPDATES, META], (tx) => {
				const store = tx.objectStore(UPDATES);
				const request = store.index(BY_KEY).getAllKeys(key);
				request.onsuccess = () => {
					for (const primaryKey of request.result) store.delete(primaryKey);
				};
				tx.objectStore(META).delete(key);
			});
		},

		getMeta<T = unknown>(key: string) {
			return run<T | undefined>("readonly", META, (tx, setResult) => {
				const request = tx.objectStore(META).get(key);
				request.onsuccess = () => setResult(request.result as T | undefined);
			});
		},

		setMeta(key, value) {
			return run<void>("readwrite", META, (tx) => {
				const store = tx.objectStore(META);
				if (value === undefined) store.delete(key);
				else store.put(value, key);
			});
		},

		deleteMeta(key) {
			return run<void>("readwrite", META, (tx) => {
				tx.objectStore(META).delete(key);
			});
		},

		async keys(prefix) {
			const found = await run<Set<string>>("readonly", [UPDATES, META], (tx, setResult) => {
				const out = new Set<string>();
				const range = prefixRange(prefix);
				scanKeys(tx.objectStore(UPDATES).index(BY_KEY), prefix, range, out);
				scanKeys(tx.objectStore(META), prefix, range, out);
				setResult(out);
			});
			return [...found].sort(compareKeys);
		},

		async close() {
			closed = true;
			const db = current;
			current = null;
			dbPromise = null;
			if (db) db.close();
		},
	};
}

/** The smallest string that sorts after every string starting with `prefix`; null when there is none. */
function prefixSuccessor(prefix: string): string | null {
	for (let i = prefix.length - 1; i >= 0; i--) {
		const code = prefix.charCodeAt(i);
		if (code < 0xffff) return prefix.slice(0, i) + String.fromCharCode(code + 1);
	}
	return null;
}

/**
 * Collect the distinct string keys with `prefix` from an object store or an index. With a key range the cursor only
 * visits matching records; without one it seeks to the prefix and stops at the first key past it. After every hit the
 * cursor jumps over the remaining records of the same key (an index holds one record per update).
 */
function scanKeys(source: IDBObjectStore | IDBIndex, prefix: string, range: IDBKeyRange | undefined, out: Set<string>): void {
	const request = source.openKeyCursor(range);
	request.onsuccess = () => {
		const cursor = request.result;
		if (!cursor) return;
		const key = cursor.key;
		if (typeof key !== "string") {
			cursor.continue();
			return;
		}
		if (!range && key < prefix) {
			cursor.continue(prefix);
			return;
		}
		if (!key.startsWith(prefix)) return;
		out.add(key);
		cursor.continue(key + "\u0000");
	};
}

function mapError(error: unknown, fallback: DocStoreErrorCode, message: string): DocStoreError {
	if (error instanceof DocStoreError) return error;
	const errorName = typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
	const detail = error instanceof Error && error.message ? `: ${error.message}` : "";
	if (errorName === "QuotaExceededError") {
		return new DocStoreError("quota", "Not enough storage space to save document data (browser quota exceeded)", error);
	}
	if (errorName === "InvalidStateError") {
		return new DocStoreError("closed", `The local document database connection is closed${detail}`, error);
	}
	return new DocStoreError(fallback, `${message}${detail}`, error);
}
