import { PROTOCOL_VERSION } from "../../../shared/protocol.ts";
import type { App } from "../app.ts";
import type { Router } from "../http/router.ts";
import { SERVER_NAME, SERVER_VERSION } from "../version.ts";

export function registerSystemRoutes(router: Router, app: App): void {
	router.get("/health", (c) => c.json(200, { ok: true, version: SERVER_VERSION }));

	router.get("/api/config", (c) => {
		const cfg = app.cfg;
		c.json(200, {
			name: SERVER_NAME,
			protocol: PROTOCOL_VERSION,
			serverVersion: SERVER_VERSION,
			githubEnabled: app.github.enabled,
			devLogin: cfg.devLogin,
			limits: {
				maxBlobBytes: cfg.maxBlobBytes,
				maxProjectBytes: cfg.maxProjectBytes,
				maxMessageBytes: cfg.maxMessageBytes,
				maxMembers: cfg.maxMembers,
			},
			publicUrl: app.publicUrl(),
		});
	});
}
