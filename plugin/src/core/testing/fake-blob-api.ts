// In-memory BlobApi that enforces the same checks as the server (PROTOCOL §2.5), with fault injection and a call log.
// Share one instance between simulated users: it plays the server side; forClient(name) tags calls with the caller.
import type { BlobApi } from "../types.ts";
import { sniffFile } from "../../../../shared/files.ts";
import { sha256Hex } from "../../../../shared/hash.ts";

export class FakeApiError extends Error {
	code: string;
	status: number;
	constructor(code: string, status: number, message?: string) {
		super(message ?? code);
		this.name = "FakeApiError";
		this.code = code;
		this.status = status;
	}
}

export type BlobOp = "head" | "put" | "get";

export interface BlobCall {
	op: BlobOp;
	client: string;
	projectId: string;
	hash: string;
	name?: string;
	size?: number;
	ok: boolean;
	error?: string;
}

export interface FakeBlobApiOptions {
	maxBlobBytes?: number;
	maxProjectBytes?: number;
}

export interface FakeBlobApi extends BlobApi {
	readonly calls: BlobCall[];
	maxBlobBytes: number;
	maxProjectBytes: number;
	callsOf(op: BlobOp, client?: string): BlobCall[];
	has(projectId: string, hash: string): boolean;
	/** Bytes stored for a project (each hash counted once). */
	projectBytes(projectId: string): number;
	/** Number of distinct blobs of a project. */
	blobCount(projectId: string): number;
	/** The same server seen by another user; calls are logged with `client`. */
	forClient(client: string): BlobApi;
	/** Fail the next `times` calls of `op` (any project) with `error` (default: a 500). */
	failNext(op: BlobOp, times?: number, error?: Error): void;
	/** Fail every call for which the predicate returns an error. */
	failWhen(predicate: ((call: { op: BlobOp; client: string; projectId: string; hash: string; name?: string }) => Error | null) | null): void;
	/** Serve different bytes for a hash (simulates corruption in transit or on the server). */
	corrupt(hash: string, bytes?: Uint8Array): void;
	/** Insert a blob without any checks (tests of hostile server behaviour). */
	plant(projectId: string, hash: string, bytes: Uint8Array): void;
	/** Hold every call until release() is called (simulates a slow network). */
	hold(): void;
	release(): void;
	clearFaults(): void;
	/** Highest number of simultaneously running calls. */
	readonly peakConcurrency: number;
}

export function createFakeBlobApi(options: FakeBlobApiOptions = {}): FakeBlobApi {
	const store = new Map<string, Map<string, Uint8Array>>();
	const calls: BlobCall[] = [];
	const faults: Array<{ op: BlobOp; left: number; error: Error }> = [];
	const corrupted = new Map<string, Uint8Array>();
	let predicate: Parameters<FakeBlobApi["failWhen"]>[0] = null;
	let gate: Promise<void> | null = null;
	let openGate: (() => void) | null = null;
	let running = 0;
	let peak = 0;

	const projectMap = (projectId: string) => {
		let map = store.get(projectId);
		if (!map) {
			map = new Map();
			store.set(projectId, map);
		}
		return map;
	};

	async function guarded<T>(
		op: BlobOp,
		client: string,
		projectId: string,
		hash: string,
		name: string | undefined,
		size: number | undefined,
		body: () => Promise<T>,
	): Promise<T> {
		const call: BlobCall = { op, client, projectId, hash, ok: false };
		if (name !== undefined) call.name = name;
		if (size !== undefined) call.size = size;
		calls.push(call);
		running++;
		peak = Math.max(peak, running);
		try {
			if (gate) await gate;
			const fault = faults.find((f) => f.op === op && f.left > 0);
			if (fault) {
				fault.left--;
				throw fault.error;
			}
			const custom = predicate?.({ op, client, projectId, hash, ...(name !== undefined ? { name } : {}) });
			if (custom) throw custom;
			const result = await body();
			call.ok = true;
			return result;
		} catch (error) {
			call.error = error instanceof FakeApiError ? error.code : error instanceof Error ? error.message : String(error);
			throw error;
		} finally {
			running--;
		}
	}

	function apiFor(client: string): BlobApi {
		return {
			headBlob: (projectId, hash) =>
				guarded("head", client, projectId, hash, undefined, undefined, async () => {
					const bytes = projectMap(projectId).get(hash);
					return bytes ? { size: bytes.length } : null;
				}),
			putBlob: (projectId, hash, name, bytes) =>
				guarded("put", client, projectId, hash, name, bytes.length, async () => {
					if (bytes.length > fake.maxBlobBytes) throw new FakeApiError("too_large", 413, "blob is too large");
					const actual = await sha256Hex(bytes);
					if (actual !== hash) throw new FakeApiError("invalid_hash", 400, "hash does not match the body");
					const sniffed = sniffFile(name, bytes);
					if (!sniffed.ok) throw new FakeApiError("unsupported_type", 415, sniffed.reason);
					const map = projectMap(projectId);
					if (map.has(hash)) return { hash, size: bytes.length, mime: sniffed.mime };
					if (fake.projectBytes(projectId) + bytes.length > fake.maxProjectBytes) throw new FakeApiError("quota_exceeded", 413, "project quota exceeded");
					map.set(hash, bytes);
					return { hash, size: bytes.length, mime: sniffed.mime };
				}),
			getBlob: (projectId, hash) =>
				guarded("get", client, projectId, hash, undefined, undefined, async () => {
					const bad = corrupted.get(hash);
					if (bad) return bad.slice();
					const bytes = projectMap(projectId).get(hash);
					if (!bytes) throw new FakeApiError("not_found", 404, "no such blob");
					return bytes.slice();
				}),
		};
	}

	const base = apiFor("anonymous");
	const fake: FakeBlobApi = {
		headBlob: base.headBlob,
		putBlob: base.putBlob,
		getBlob: base.getBlob,
		calls,
		maxBlobBytes: options.maxBlobBytes ?? 50 * 1024 * 1024,
		maxProjectBytes: options.maxProjectBytes ?? 1024 * 1024 * 1024,
		callsOf: (op, client) => calls.filter((c) => c.op === op && (client === undefined || c.client === client)),
		has: (projectId, hash) => store.get(projectId)?.has(hash) ?? false,
		projectBytes(projectId) {
			let total = 0;
			for (const bytes of store.get(projectId)?.values() ?? []) total += bytes.length;
			return total;
		},
		blobCount: (projectId) => store.get(projectId)?.size ?? 0,
		forClient: apiFor,
		failNext(op, times = 1, error) {
			faults.push({ op, left: times, error: error ?? new FakeApiError("server_error", 500, "injected server error") });
		},
		failWhen(next) {
			predicate = next;
		},
		corrupt(hash, bytes) {
			corrupted.set(hash, bytes ?? new Uint8Array([1, 2, 3, 4]));
		},
		plant(projectId, hash, bytes) {
			projectMap(projectId).set(hash, bytes);
		},
		hold() {
			if (gate) return;
			gate = new Promise<void>((resolve) => {
				openGate = resolve;
			});
		},
		release() {
			const open = openGate;
			gate = null;
			openGate = null;
			open?.();
		},
		clearFaults() {
			faults.length = 0;
			predicate = null;
			corrupted.clear();
		},
		get peakConcurrency() {
			return peak;
		},
	};
	return fake;
}
