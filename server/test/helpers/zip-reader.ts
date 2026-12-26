// An independent ZIP reader for tests (central directory based). It verifies sizes, the store method and CRC-32,
// so a malformed archive from the server's encoder fails loudly.
import * as zlib from "node:zlib";

export interface ZipFileInfo {
	name: string;
	data: Buffer;
	utf8Flag: boolean;
}

export function readZip(bytes: Uint8Array): ZipFileInfo[] {
	const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (buf.length < 22) throw new Error("archive too small");
	let eocd = -1;
	for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
		if (buf.readUInt32LE(i) === 0x06054b50) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw new Error("end of central directory not found");
	const count = buf.readUInt16LE(eocd + 10);
	const centralSize = buf.readUInt32LE(eocd + 12);
	const centralOffset = buf.readUInt32LE(eocd + 16);
	if (centralOffset + centralSize !== eocd) throw new Error("central directory does not end where the end record starts");
	const files: ZipFileInfo[] = [];
	let p = centralOffset;
	for (let i = 0; i < count; i++) {
		if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad central header");
		const flags = buf.readUInt16LE(p + 8);
		const method = buf.readUInt16LE(p + 10);
		const crc = buf.readUInt32LE(p + 16);
		const compressed = buf.readUInt32LE(p + 20);
		const size = buf.readUInt32LE(p + 24);
		const nameLength = buf.readUInt16LE(p + 28);
		const extraLength = buf.readUInt16LE(p + 30);
		const commentLength = buf.readUInt16LE(p + 32);
		const localOffset = buf.readUInt32LE(p + 42);
		const name = buf.toString("utf8", p + 46, p + 46 + nameLength);
		if (method !== 0) throw new Error(`entry ${name} is not stored`);
		if (compressed !== size) throw new Error(`entry ${name} has different sizes`);
		if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("bad local header");
		const localNameLength = buf.readUInt16LE(localOffset + 26);
		const localExtraLength = buf.readUInt16LE(localOffset + 28);
		const dataStart = localOffset + 30 + localNameLength + localExtraLength;
		const data = buf.subarray(dataStart, dataStart + size);
		if (data.length !== size) throw new Error(`entry ${name} is truncated`);
		if (zlib.crc32(data) !== crc) throw new Error(`entry ${name} has a wrong CRC-32`);
		if (buf.readUInt32LE(localOffset + 14) !== crc) throw new Error(`entry ${name}: local and central CRC differ`);
		files.push({ name, data, utf8Flag: (flags & 0x0800) !== 0 });
		p += 46 + nameLength + extraLength + commentLength;
	}
	return files;
}
