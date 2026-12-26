// Error type shared by the DocStore implementations. Erasable TypeScript only.

export type DocStoreErrorCode =
	/** No IndexedDB in this environment, or the browser refused to open the database. */
	| "unavailable"
	/** The open request is waiting for another connection (older tab) to close. */
	| "blocked"
	/** The store was closed (by us or by the browser) and cannot be used. */
	| "closed"
	/** The browser refused to write because storage is full. */
	| "quota"
	| "failed";

export class DocStoreError extends Error {
	readonly code: DocStoreErrorCode;

	constructor(code: DocStoreErrorCode, message: string, cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = "DocStoreError";
		this.code = code;
	}
}

export function isDocStoreError(value: unknown): value is DocStoreError {
	return value instanceof DocStoreError;
}
