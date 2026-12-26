// Canvoyage: path safety and file-type rules shared by server and plugin.
// Every path that comes from the network MUST pass through normalizeProjectPath before it touches a disk.
// Erasable TypeScript only.

export const MAX_PATH_LENGTH = 400;
export const MAX_SEGMENT_LENGTH = 200;

const WINDOWS_RESERVED = new Set([
	"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$",
	"COM0", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "COM\u00b9", "COM\u00b2", "COM\u00b3",
	"LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9", "LPT\u00b9", "LPT\u00b2", "LPT\u00b3",
]);

/**
 * The shape of an NTFS short (8.3) alias such as `NOTES~1.MD`. Where short names are enabled such a path can resolve to an existing
 * file with a long name in the same folder, so a name that merely looks like one is refused.
 */
const SHORT_NAME_ALIAS = /^[^.~]{1,6}~[0-9]+(\.[^.]{0,3})?$/;
const MAX_SEGMENT_BYTES = 255; // ext4 and APFS limit a name to 255 bytes, not characters

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const BIDI_AND_INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
const FORBIDDEN_CHARS = /[<>:"|?*]/;

function isSafeSegment(segment: string): boolean {
	if (segment.length === 0 || segment.length > MAX_SEGMENT_LENGTH) return false;
	if (segment === "." || segment === "..") return false;
	// Dot-files and dot-folders (.obsidian, .git, .trash, ...) are never synchronised.
	if (segment.startsWith(".")) return false;
	if (FORBIDDEN_CHARS.test(segment)) return false; // also blocks NTFS alternate data streams ("a.txt:stream")
	if (/[ .]$/.test(segment)) return false; // Windows silently strips trailing dots and spaces
	if (/^\s/.test(segment)) return false;
	if (CONTROL_CHARS.test(segment) || BIDI_AND_INVISIBLE.test(segment)) return false;
	const base = segment.split(".")[0].toUpperCase();
	if (WINDOWS_RESERVED.has(base)) return false;
	if (SHORT_NAME_ALIAS.test(segment)) return false;
	if (new TextEncoder().encode(segment).length > MAX_SEGMENT_BYTES) return false;
	return true;
}

/**
 * Validate and normalise a project-relative path (`a/b/c.md`).
 * Returns the NFC-normalised path, or null when the path is unsafe or malformed:
 * absolute, drive letters, backslashes, `..`, empty segments, dot-files, reserved Windows names,
 * control or bidi characters, forbidden characters, trailing dots/spaces, or too long.
 */
export function normalizeProjectPath(input: unknown): string | null {
	if (typeof input !== "string") return null;
	if (input.length === 0 || input.length > MAX_PATH_LENGTH * 2) return null;
	const path = input.normalize("NFC");
	if (path.length > MAX_PATH_LENGTH) return null;
	if (path.includes("\\") || path.startsWith("/") || path.endsWith("/")) return null;
	const segments = path.split("/");
	for (const segment of segments) {
		if (!isSafeSegment(segment)) return null;
	}
	return segments.join("/");
}

/**
 * Key for case-insensitive collision checks (Windows and macOS file systems). NTFS and APFS fold case through an upper-case table, so
 * names such as `\u0131.md` (dotless i) and `i.md` are the same file there: fold through upper case first, then lower case.
 */
export function pathCollisionKey(path: string): string {
	return path.normalize("NFC").toUpperCase().toLowerCase();
}

/** Normalise a vault folder path given by the user (`""` is the vault root). Returns null if unsafe. */
export function normalizeRootFolder(input: unknown): string | null {
	if (typeof input !== "string") return null;
	const trimmed = input.trim().replace(/^\/+|\/+$/g, "");
	if (trimmed === "") return "";
	return normalizeProjectPath(trimmed);
}

/** Vault path of a project-relative path: `join(root, rel)`. `root` is "" for the vault root. */
export function toVaultPath(root: string, rel: string): string {
	return root === "" ? rel : `${root}/${rel}`;
}

/** Project-relative path of a vault path, or null when the vault path is outside the root. */
export function toProjectPath(root: string, vaultPath: string): string | null {
	if (root === "") return vaultPath;
	if (vaultPath.startsWith(root + "/")) return vaultPath.slice(root.length + 1);
	return null;
}

export function extensionOf(path: string): string {
	const name = path.slice(path.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

export function baseName(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1);
}

export function parentFolder(path: string): string {
	const i = path.lastIndexOf("/");
	return i < 0 ? "" : path.slice(0, i);
}

/** Insert a suffix before the extension: `a/b.md` + ` (copy)` → `a/b (copy).md`. */
export function withSuffix(path: string, suffix: string): string {
	const name = baseName(path);
	const dot = name.lastIndexOf(".");
	const dir = path.slice(0, path.length - name.length);
	if (dot <= 0) return `${dir}${name}${suffix}`;
	return `${dir}${name.slice(0, dot)}${suffix}${name.slice(dot)}`;
}

export type FileKind = "canvas" | "md" | "blob";

/** Blob (attachment) extensions that may be uploaded, with their MIME type. */
export const BLOB_TYPES: Readonly<Record<string, string>> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	bmp: "image/bmp",
	svg: "image/svg+xml",
	pdf: "application/pdf",
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	ogg: "audio/ogg",
	oga: "audio/ogg",
	wav: "audio/wav",
	flac: "audio/flac",
	mp4: "video/mp4",
	m4v: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
	ogv: "video/ogg",
};

/** What kind of synchronised file a project-relative path is, or null when it is not synchronised. */
export function kindForPath(path: string): FileKind | null {
	const ext = extensionOf(path);
	if (ext === "md") return "md";
	if (ext === "canvas") return "canvas";
	if (Object.prototype.hasOwnProperty.call(BLOB_TYPES, ext)) return "blob";
	return null;
}

export type SniffResult =
	| { ok: true; mime: string; category: "image" | "pdf" | "audio" | "video" }
	| { ok: false; reason: string };

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
	if (bytes.length < offset + signature.length) return false;
	for (let i = 0; i < signature.length; i++) {
		if (bytes[offset + i] !== signature[i]) return false;
	}
	return true;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
	let s = "";
	for (let i = offset; i < Math.min(bytes.length, offset + length); i++) s += String.fromCharCode(bytes[i]);
	return s;
}

const ACTIVE_SVG = /<\s*script|javascript:|<\s*foreignObject|<\s*iframe|<\s*embed|<\s*object|data:\s*text\/html|[\s"'/]on[a-z]+\s*=/i;

/**
 * Check that a file may be uploaded: the extension must be allowed AND the first bytes must match that type.
 * Executables, archives and everything unknown are rejected, whatever the extension says.
 */
export function sniffFile(name: string, bytes: Uint8Array, options: { svgScanLimit?: number } = {}): SniffResult {
	const ext = extensionOf(name);
	if (!Object.prototype.hasOwnProperty.call(BLOB_TYPES, ext)) return { ok: false, reason: `extension .${ext || "?"} is not allowed` };
	if (bytes.length === 0) return { ok: false, reason: "file is empty" };
	const mime = BLOB_TYPES[ext];
	const category: "image" | "pdf" | "audio" | "video" = mime.startsWith("image/")
		? "image"
		: mime === "application/pdf"
			? "pdf"
			: mime.startsWith("audio/")
				? "audio"
				: "video";
	let matches = false;
	switch (ext) {
		case "png":
			matches = startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
			break;
		case "jpg":
		case "jpeg":
			matches = startsWith(bytes, [0xff, 0xd8, 0xff]);
			break;
		case "gif":
			matches = ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a";
			break;
		case "webp":
			matches = ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP";
			break;
		case "avif": {
			const head = ascii(bytes, 0, 32);
			matches = ascii(bytes, 4, 4) === "ftyp" && (head.includes("avif") || head.includes("avis"));
			break;
		}
		case "bmp":
			matches = ascii(bytes, 0, 2) === "BM";
			break;
		case "svg": {
			// The server passes the whole file length here, so active content hidden after the first 256 KiB is still found.
			const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, Math.min(bytes.length, options.svgScanLimit ?? 262144)));
			if (!/<\s*svg[\s>]/i.test(text)) return { ok: false, reason: "not an SVG image" };
			if (ACTIVE_SVG.test(text)) return { ok: false, reason: "SVG contains active content (scripts or event handlers)" };
			matches = true;
			break;
		}
		case "pdf":
			matches = ascii(bytes, 0, 5) === "%PDF-";
			break;
		case "mp3":
			matches = ascii(bytes, 0, 3) === "ID3" || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
			break;
		case "m4a":
		case "mp4":
		case "m4v":
		case "mov":
			matches = ascii(bytes, 4, 4) === "ftyp";
			break;
		case "webm":
			matches = startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3]);
			break;
		case "ogg":
		case "oga":
		case "ogv":
			matches = ascii(bytes, 0, 4) === "OggS";
			break;
		case "wav":
			matches = ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WAVE";
			break;
		case "flac":
			matches = ascii(bytes, 0, 4) === "fLaC";
			break;
	}
	if (!matches) return { ok: false, reason: `content does not look like .${ext}` };
	return { ok: true, mime, category };
}

const SHA256_RE = /^[0-9a-f]{64}$/;
export function isSha256Hex(value: unknown): value is string {
	return typeof value === "string" && SHA256_RE.test(value);
}
