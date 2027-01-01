import { Hono } from "hono";
import { contextStorage } from "hono/context-storage";
import { auth } from "@/lib/auth";
import { MENARA_VERSION } from "@/lib/version";
import type { AppEnv } from "@/server/context";
import { onError } from "@/server/errors";
import { csrfGuard } from "@/server/middleware/csrf";
import { locale } from "@/server/middleware/locale";
import { securityHeaders } from "@/server/middleware/security-headers";
import { aboutRouter } from "@/server/routes/about";
import { accessRouter } from "@/server/routes/access";
import { activityRouter } from "@/server/routes/activity";
import { approvalsRouter } from "@/server/routes/approvals";
import { assistantRouter } from "@/server/routes/assistant";
import { assistantSettingsRouter } from "@/server/routes/assistant-settings";
import { backupsRouter } from "@/server/routes/backups";
import { brandRouter } from "@/server/routes/brand";
import { chatRouter } from "@/server/routes/chat";
import { chatFilesRouter } from "@/server/routes/chat-files";
import { ciConnectionsRouter } from "@/server/routes/ci-connections";
import { cloudflareAccountRouter } from "@/server/routes/cloudflare-account";
import { databaseHostsRouter } from "@/server/routes/database-hosts";
import {
  databasesRouter,
  previousCopiesRouter,
} from "@/server/routes/databases";
import { dbClientRouter } from "@/server/routes/db-client";
import { deployHooksRouter } from "@/server/routes/deploy-hooks";
import { deployLocksRouter } from "@/server/routes/deploy-locks";
import { deploysRouter } from "@/server/routes/deploys";
import { environmentArchivesRouter } from "@/server/routes/environment-archives";
import { environmentDomainsRouter } from "@/server/routes/environment-domains";
import { environmentStorageRouter } from "@/server/routes/environment-storage";
import { environmentsRouter } from "@/server/routes/environments";
import { explorerRouter } from "@/server/routes/explorer";
import { homeRouter } from "@/server/routes/home";
import { instanceRouter, instanceSshKeyRouter } from "@/server/routes/instance";
import {
  issueAttachmentFilesRouter,
  issueAttachmentsRouter,
} from "@/server/routes/issue-attachments";
import { issuesRouter } from "@/server/routes/issues";
import { jiraRouter, jiraWebhookRouter } from "@/server/routes/jira";
import { knowledgeRouter } from "@/server/routes/knowledge";
import { labelsRouter } from "@/server/routes/labels";
import { mailFilesRouter, mailRouter } from "@/server/routes/mail";
import { mailpitSettingsRouter } from "@/server/routes/mailpit-settings";
import { mcpRouter } from "@/server/routes/mcp";
import {
  connectedAppsRouter,
  instanceMcpRouter,
} from "@/server/routes/mcp-grants";
import { milestonesCompatRouter } from "@/server/routes/milestones-compat";
import { mockTimeRouter } from "@/server/routes/mock-time";
import { notificationsRouter } from "@/server/routes/notifications";
import { oauthConsentRouter } from "@/server/routes/oauth-consent";
import { avatarsRouter, profileRouter } from "@/server/routes/profile";
import { projectCatalogRouter } from "@/server/routes/project-catalog";
import { projectGroupsRouter } from "@/server/routes/project-groups";
import { projectMembersRouter } from "@/server/routes/project-members";
import { projectSourcesRouter } from "@/server/routes/project-sources";
import { provisioningRouter } from "@/server/routes/provisioning";
import { proxmoxRouter } from "@/server/routes/proxmox";
import { pwaRouter } from "@/server/routes/pwa";
import {
  environmentReleasesRouter,
  projectReleasesRouter,
  releasesRouter,
} from "@/server/routes/releases";
import { remoteTunnelsRouter } from "@/server/routes/remote-tunnels";
import { runsRouter } from "@/server/routes/runs";
import { s3ConnectionsRouter } from "@/server/routes/s3-connections";
import { savedViewsRouter } from "@/server/routes/saved-views";
import { serversRouter } from "@/server/routes/servers";
import { serviceCatalogRouter } from "@/server/routes/service-catalog";
import { serviceLogsRouter, servicesRouter } from "@/server/routes/services";
import { sessionInfoRouter } from "@/server/routes/session";
import { setupRouter } from "@/server/routes/setup";
import { terminalRouter } from "@/server/routes/terminal";
import { testRunsRouter } from "@/server/routes/test-runs";
import { tunnelsRouter } from "@/server/routes/tunnels";
import { onboardingRouter, usersRouter } from "@/server/routes/users";
import {
  environmentVariablesRouter,
  variableTemplatesRouter,
} from "@/server/routes/variables";
import {
  authWellKnownRouter,
  wellKnownRouter,
} from "@/server/routes/well-known";

/**
 * A Hono instance with the stack every request goes through. Order matters:
 * `contextStorage` first so everything after it — including the error handler —
 * can reach the request through server/context; security headers next so they
 * wrap every response, the CSRF refusal included; the CSRF check before
 * anything reads a body or a session; then the locale, which handlers read via
 * `getLocale()`.
 *
 * Exported so tests can mount a probe route on the exact production stack.
 */
export function createBaseApp() {
  return new Hono<AppEnv>()
    .use(contextStorage())
    .use(securityHeaders)
    .use(csrfGuard)
    .use(locale)
    .onError(onError);
}

export const app = createBaseApp()
  // The OAuth discovery documents for MCP agents. Here, ahead of better-auth
  // and of the SPA fallback mountStatic adds after every route.
  .route("/.well-known", wellKnownRouter)
  .route("/api/auth/.well-known", authWellKnownRouter)
  // better-auth owns everything under /api/auth and sets its cookies on the
  // Response it returns, so it gets the raw request and nothing else.
  .on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw))
  // The MCP endpoint: bearer tokens only, no session (lib/mcp/gate).
  .route("/api/mcp", mcpRouter)
  .get("/api/health", (c) => c.json({ ok: true, version: MENARA_VERSION }))
  // One chain, so AppType carries every route for the typed client. Each
  // module router is mounted at /api/<module>; the extra mounts keep the paths
  // of handlers ported from app/api (/api/issues/..., /api/avatars/...,
  // /api/environments/:id/mail/..., /api/runs/:id/stream).
  .route("/api", sessionInfoRouter)
  .route("/api/about", aboutRouter)
  .route("/api/onboarding", onboardingRouter)
  .route("/api/issues", issuesRouter)
  .route("/api/issues", issueAttachmentFilesRouter)
  .route("/api/issue-attachments", issueAttachmentsRouter)
  .route("/api/labels", labelsRouter)
  // Remove with the milestones drop (plan Task 8).
  .route("/api/milestones", milestonesCompatRouter)
  .route("/api/saved-views", savedViewsRouter)
  .route("/api/notifications", notificationsRouter)
  .route("/api/approvals", approvalsRouter)
  .route("/api/home", homeRouter)
  .route("/api/activity", activityRouter)
  .route("/api/knowledge", knowledgeRouter)
  .route("/api/users", usersRouter)
  .route("/api/profile", profileRouter)
  .route("/api/account/connected-apps", connectedAppsRouter)
  .route("/api/avatars", avatarsRouter)
  .route("/api/access", accessRouter)
  .route("/api/project-members", projectMembersRouter)
  .route("/api/project-sources", projectSourcesRouter)
  .route("/api/project-catalog", projectCatalogRouter)
  .route("/api/project-groups", projectGroupsRouter)
  .route("/api/environments", environmentsRouter)
  .route("/api/environments", mailFilesRouter)
  .route("/api/environments", serviceLogsRouter)
  .route("/api/environments", environmentVariablesRouter)
  .route("/api/environments", deployLocksRouter)
  .route("/api/environments", provisioningRouter)
  .route("/api/environments", environmentDomainsRouter)
  .route("/api/environments", environmentStorageRouter)
  .route("/api/environments", previousCopiesRouter)
  .route("/api/remote-tunnels", remoteTunnelsRouter)
  .route("/api/services", servicesRouter)
  .route("/api/runs", runsRouter)
  .route("/api/backups", backupsRouter)
  .route("/api/databases", databasesRouter)
  .route("/api/db-client", dbClientRouter)
  .route("/api/database-hosts", databaseHostsRouter)
  .route("/api/mail", mailRouter)
  .route("/api/mailpit-settings", mailpitSettingsRouter)
  .route("/api/assistant-settings", assistantSettingsRouter)
  .route("/api/assistant", assistantRouter)
  .route("/api/chat", chatRouter)
  .route("/api/chat-files", chatFilesRouter)
  .route("/api/mock-time", mockTimeRouter)
  .route("/api/test-runs", testRunsRouter)
  .route("/api/servers", serversRouter)
  .route("/api/s3-connections", s3ConnectionsRouter)
  .route("/api/explorer", explorerRouter)
  .route("/api/tunnels", tunnelsRouter)
  .route("/api/terminal", terminalRouter)
  // The Jira session router sits under /api/integrations so nothing gated
  // shares a prefix with the public webhook (see server/router.ts).
  .route("/api/integrations/jira", jiraRouter)
  .route("/api/jira/webhook", jiraWebhookRouter)
  // Public, HMAC-signed CI build notifications; no session router shares
  // this prefix.
  .route("/api/deploy-hooks", deployHooksRouter)
  .route("/api/deploys", deploysRouter)
  .route("/api/environments", environmentReleasesRouter)
  .route("/api/projects", projectReleasesRouter)
  .route("/api/releases", releasesRouter)
  .route("/api/service-catalog", serviceCatalogRouter)
  .route("/api/service-catalog", variableTemplatesRouter)
  .route("/api/setup", setupRouter)
  // What the MCP consent page shows; better-auth's own /api/auth/oauth2/*
  // endpoints take the decision.
  .route("/api/oauth", oauthConsentRouter)
  .route("/api/ci-connections", ciConnectionsRouter)
  .route("/api/cloudflare-account", cloudflareAccountRouter)
  .route("/api/proxmox", proxmoxRouter)
  // Before /api/instance: its instance:manage guard would answer first.
  .route("/api/instance/ssh-key", instanceSshKeyRouter)
  .route("/api/instance/environment-archives", environmentArchivesRouter)
  .route("/api/instance/mcp", instanceMcpRouter)
  .route("/api/instance", instanceRouter)
  // The favicon keeps its pre-API path; the SPA's <link rel="icon"> uses it.
  .route("/brand", brandRouter)
  // The web app manifest, at the site root where index.html links it. Its
  // router has no middleware, so mounting at "/" adds nothing to other paths.
  .route("/", pwaRouter);

export type AppType = typeof app;
