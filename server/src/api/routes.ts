import type { App } from "../app.ts";
import { Router } from "../http/router.ts";
import { registerAdminRoutes } from "./admin.ts";
import { registerAuthRoutes } from "./auth.ts";
import { registerBlobRoutes } from "./blobs.ts";
import { registerExportRoutes } from "./export.ts";
import { registerFriendRoutes } from "./friends.ts";
import { registerHistoryRoutes } from "./history.ts";
import { registerInvitationRoutes } from "./invitations.ts";
import { registerLinkRoutes } from "./links.ts";
import { registerProjectRoutes } from "./projects.ts";
import { registerSystemRoutes } from "./system.ts";

export function buildRouter(app: App): Router {
	const router = new Router();
	registerSystemRoutes(router, app);
	registerAuthRoutes(router, app);
	registerFriendRoutes(router, app);
	registerProjectRoutes(router, app);
	registerInvitationRoutes(router, app);
	registerLinkRoutes(router, app);
	registerHistoryRoutes(router, app);
	registerBlobRoutes(router, app);
	registerExportRoutes(router, app);
	registerAdminRoutes(router, app);
	return router;
}
