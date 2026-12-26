// SHA-256 helpers on Web Crypto (available in Node 20+ and in Obsidian's Electron).
// Erasable TypeScript only.

export async function sha256Hex(data: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", data as unknown as ArrayBuffer);
	const bytes = new Uint8Array(digest);
	let hex = "";
	for (const b of bytes) hex += b.toString(16).padStart(2, "0");
	return hex;
}
