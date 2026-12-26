// A small ZIP writer (store method, no compression, 32-bit sizes). Entries are streamed; the total size is known in advance.
import * as zlib from "node:zlib";

export interface ZipEntry {
	/** Path inside the archive, '/' separated, UTF-8. */
	name: string;
	/** Modification time, ms since the epoch. */
	mtime: number;
	size: number;
	crc32: number;
	/** The bytes, delivered in any number of chunks that add up to `size`. */
	body: () => AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
}

export class ZipLimitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ZipLimitError";
	}
}

const MAX_32 = 0xffffffff;
const LOCAL_HEADER = 30;
const CENTRAL_HEADER = 46;
const END_RECORD = 22;

export function crc32Of(data: Uint8Array, previous = 0): number {
	return zlib.crc32(data, previous);
}

function dosDateTime(ms: number): { time: number; date: number } {
	const clamped = Math.min(Math.max(ms, Date.UTC(1980, 0, 1)), Date.UTC(2107, 11, 31));
	const d = new Date(clamped);
	return {
		time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
		date: ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
	};
}

function nameBytes(entry: ZipEntry): Buffer {
	const bytes = Buffer.from(entry.name, "utf8");
	if (bytes.length === 0 || bytes.length > 0xffff) throw new ZipLimitError("entry name length is not supported");
	return bytes;
}

/** Exact size of the archive that `zipChunks` will produce. Throws ZipLimitError when the 32-bit format cannot hold it. */
export function zipLength(entries: readonly ZipEntry[]): number {
	if (entries.length > 0xfffe) throw new ZipLimitError("too many files for a ZIP archive");
	let total = END_RECORD;
	for (const entry of entries) {
		if (entry.size > MAX_32) throw new ZipLimitError("a file is too large for a ZIP archive");
		const n = nameBytes(entry).length;
		total += LOCAL_HEADER + n + entry.size + CENTRAL_HEADER + n;
	}
	if (total > MAX_32) throw new ZipLimitError("the archive would be too large");
	return total;
}

function localHeader(entry: ZipEntry, name: Buffer): Buffer {
	const { time, date } = dosDateTime(entry.mtime);
	const header = Buffer.alloc(LOCAL_HEADER);
	header.writeUInt32LE(0x04034b50, 0);
	header.writeUInt16LE(20, 4); // version needed
	header.writeUInt16LE(0x0800, 6); // flags: names are UTF-8
	header.writeUInt16LE(0, 8); // method: stored
	header.writeUInt16LE(time, 10);
	header.writeUInt16LE(date, 12);
	header.writeUInt32LE(entry.crc32 >>> 0, 14);
	header.writeUInt32LE(entry.size, 18);
	header.writeUInt32LE(entry.size, 22);
	header.writeUInt16LE(name.length, 26);
	header.writeUInt16LE(0, 28);
	return Buffer.concat([header, name]);
}

function centralHeader(entry: ZipEntry, name: Buffer, offset: number): Buffer {
	const { time, date } = dosDateTime(entry.mtime);
	const header = Buffer.alloc(CENTRAL_HEADER);
	header.writeUInt32LE(0x02014b50, 0);
	header.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, spec 2.0
	header.writeUInt16LE(20, 6);
	header.writeUInt16LE(0x0800, 8);
	header.writeUInt16LE(0, 10);
	header.writeUInt16LE(time, 12);
	header.writeUInt16LE(date, 14);
	header.writeUInt32LE(entry.crc32 >>> 0, 16);
	header.writeUInt32LE(entry.size, 20);
	header.writeUInt32LE(entry.size, 24);
	header.writeUInt16LE(name.length, 28);
	header.writeUInt16LE(0, 30); // extra
	header.writeUInt16LE(0, 32); // comment
	header.writeUInt16LE(0, 34); // disk
	header.writeUInt16LE(0, 36); // internal attributes
	header.writeUInt32LE(((0o100644 << 16) >>> 0), 38); // regular file, rw-r--r--
	header.writeUInt32LE(offset, 42);
	return Buffer.concat([header, name]);
}

/** The archive as a sequence of chunks. */
export async function* zipChunks(entries: readonly ZipEntry[]): AsyncGenerator<Uint8Array> {
	zipLength(entries);
	const central: Buffer[] = [];
	let offset = 0;
	for (const entry of entries) {
		const name = nameBytes(entry);
		const header = localHeader(entry, name);
		central.push(centralHeader(entry, name, offset));
		yield header;
		let written = 0;
		for await (const chunk of entry.body()) {
			written += chunk.byteLength;
			if (written > entry.size) throw new ZipLimitError("entry grew while it was being written");
			yield chunk;
		}
		if (written !== entry.size) throw new ZipLimitError("entry changed while it was being written");
		offset += header.length + entry.size;
	}
	let centralSize = 0;
	for (const record of central) {
		centralSize += record.length;
		yield record;
	}
	const end = Buffer.alloc(END_RECORD);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(0, 4);
	end.writeUInt16LE(0, 6);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(centralSize, 12);
	end.writeUInt32LE(offset, 16);
	end.writeUInt16LE(0, 20);
	yield end;
}

/** Convenience for small in-memory archives. */
export async function buildZip(files: ReadonlyArray<{ name: string; data: Uint8Array; mtime?: number }>): Promise<Buffer> {
	const entries: ZipEntry[] = files.map((file) => ({
		name: file.name,
		mtime: file.mtime ?? Date.now(),
		size: file.data.byteLength,
		crc32: crc32Of(file.data),
		body: () => [file.data],
	}));
	const chunks: Uint8Array[] = [];
	for await (const chunk of zipChunks(entries)) chunks.push(chunk);
	return Buffer.concat(chunks);
}
