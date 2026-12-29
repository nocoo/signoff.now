import { Hono } from "hono";
import { accessAuth } from "./middleware/access-auth.js";
import { entryControl } from "./middleware/entry-control.js";
import { resolvePrincipal } from "./middleware/principal.js";
import { authorize, sameOriginWrites } from "./route-policy.js";
import { adminRoutes } from "./routes/admin.js";
import { aiRoutes } from "./routes/ai.js";
import { avatarRoutes, collectorAvatarRoutes } from "./routes/avatars.js";
import {
	collectorBatchRoute,
	collectorClaimRoute,
	collectorCompleteRoute,
	collectorFailRoute,
	collectorHeartbeatRoute,
	collectorJobRoute,
	collectorNetworkRoute,
	collectorProgressRoute,
	collectorPublishRoute,
	collectorRepositoriesRoute,
	collectorRepositoryFailRoute,
} from "./routes/collection.js";
import { commandRoutes } from "./routes/commands.js";
import {
	connectorLoginRoute,
	connectorMeRoute,
	connectorRoutes,
	projectDataOwnerRoute,
} from "./routes/connectors.js";
import {
	directoryArchiveRoute,
	directoryBlockRoute,
	directoryRoute,
	directorySaveRoute,
} from "./routes/directory.js";
import {
	contributorStatisticsRoute,
	insightsReportRoute,
	insightsRoute,
} from "./routes/insights.js";
import { liveRoute } from "./routes/live.js";
import { meRoute } from "./routes/me.js";
import { prCollectionRoutes } from "./routes/pr-collections.js";
import { queryRoutes } from "./routes/query.js";
import {
	collectionViewRoute,
	collectorScheduleRoute,
	refreshQueuesRoute,
	refreshSettingsRoute,
} from "./routes/refresh.js";
import { stateMachineRoutes } from "./routes/state-machines.js";
import {
	projectsCreateRoute,
	projectsDeleteRoute,
	projectsPatchRoute,
	projectsScanRoute,
	workbenchRoute,
} from "./routes/workbench.js";
import type { AppEnv } from "./types.js";

const app = new Hono<AppEnv>();

app.use("*", entryControl);
app.get("/api/live", liveRoute);

app.use("/api/*", accessAuth);
app.use("/api/*", resolvePrincipal);
app.use("/api/*", authorize);
app.use("/api/*", sameOriginWrites);

app.get("/", (c) => c.text("signoff ok"));
app.get("/api/me", meRoute);
app.route("/api/admin", adminRoutes);
app.get("/api/auth/cli", connectorLoginRoute);
app.get("/api/connector/v1/me", connectorMeRoute);
app.route("/api/connectors", connectorRoutes);
app.put("/api/projects/:id/data-owner", projectDataOwnerRoute);
app.route("/api/query/v1", queryRoutes);
app.route("/api/pr-collections", prCollectionRoutes);
app.route("/api/ai", aiRoutes);
app.route("/api/avatars", avatarRoutes);
app.route("/api/collector/avatars", collectorAvatarRoutes);
app.route("/api/commands/v1", commandRoutes);
app.route("/api/state-machines", stateMachineRoutes);

app.get("/api/workbench", workbenchRoute);
app.get("/api/directory", directoryRoute);
app.post("/api/directory/blocks", directoryBlockRoute);
app.post("/api/directory/:kind", directorySaveRoute);
app.put("/api/directory/:kind/:id", directorySaveRoute);
app.post("/api/directory/:kind/:id/:action", directoryArchiveRoute);
app.get("/api/insights/contributor", contributorStatisticsRoute);
app.get("/api/insights/report", insightsReportRoute);
app.get("/api/insights/:module", insightsRoute);
app.post("/api/insights/:module", insightsRoute);
app.get("/api/collection/refresh", refreshQueuesRoute);
app.patch("/api/collection/settings", refreshSettingsRoute);
app.post("/api/collection/view", collectionViewRoute);
app.post("/api/collector/schedule", collectorScheduleRoute);
app.get("/api/collector/jobs/:id", collectorJobRoute);
app.post("/api/projects", projectsCreateRoute);
app.patch("/api/projects/:id", projectsPatchRoute);
app.delete("/api/projects/:id", projectsDeleteRoute);
app.post("/api/projects/:id/scan", projectsScanRoute);
app.post("/api/collector/network", collectorNetworkRoute);
app.post("/api/collector/heartbeat", collectorHeartbeatRoute);
app.post("/api/collector/claim", collectorClaimRoute);
app.post("/api/collector/jobs/:id/progress", collectorProgressRoute);
app.post("/api/collector/jobs/:id/batch", collectorBatchRoute);
app.post("/api/collector/jobs/:id/repositories", collectorRepositoriesRoute);
app.post("/api/collector/jobs/:id/publish", collectorPublishRoute);
app.post(
	"/api/collector/jobs/:id/repository-fail",
	collectorRepositoryFailRoute,
);
app.post("/api/collector/jobs/:id/complete", collectorCompleteRoute);
app.post("/api/collector/jobs/:id/fail", collectorFailRoute);

export default app;
