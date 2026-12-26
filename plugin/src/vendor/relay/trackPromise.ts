// Replacement for Relay's src/trackPromise.ts (https://github.com/No-Instructions/Relay, MIT, Copyright (c) 2024 No Instructions, LLC).
// Relay keeps a debug registry of pending promises; Canvoyage does not, so the promise passes straight through.

export function trackPromise<T>(_label: string, p: Promise<T>, _owner?: string): Promise<T> {
	return p;
}
