// Byte helpers for the stores. Erasable TypeScript only.

/** A real copy as a plain Uint8Array (Buffer#slice would only create a view). */
export function copyBytes(bytes: Uint8Array): Uint8Array {
	const out = new Uint8Array(bytes.byteLength);
	out.set(bytes);
	return out;
}

/**
 * The bytes in a form that is safe to hand to structured clone: IndexedDB clones the whole backing ArrayBuffer of a typed
 * array, so a small view into a large shared buffer would be stored with the entire buffer.
 */
export function exactBytes(bytes: Uint8Array): Uint8Array {
	if (bytes.constructor === Uint8Array && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes;
	return copyBytes(bytes);
}
