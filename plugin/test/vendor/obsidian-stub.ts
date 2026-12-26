// Test stand-in for the "obsidian" module: only what the presence code imports at run time (getIcon, for the cursor glyphs). Not a test file itself.

interface StubShape {
	tagName: string;
	getAttribute(name: string): string | null;
}

/** An icon with one path, like Obsidian's; "ban" is reported missing so the fallback to the arrow is exercised. */
export function getIcon(id: string): { children: StubShape[] } | null {
	if (id === "ban") return null;
	return { children: [{ tagName: "path", getAttribute: (name) => (name === "d" ? "M0 0 L10 10" : null) }] };
}
