// The routes of the app that are NOT an agent action, each with its reason
// (spec Goal 3). tests/action-parity.test.ts requires every route to be in
// lib/actions/route-map.ts or here, so a route is never left out silently.
//
// Two kinds:
//   - permanent (no `until`): what agents must never do or cannot use —
//     sign-in and sessions, OAuth consent, approval decisions, push devices,
//     inbound webhooks, the terminal ticket, binary uploads and downloads,
//     secret values, archive file reads, the Assistant chat itself and the
//     app's own UI plumbing;
//   - `until: "12b"`: areas batch 12b brings to agents (knowledge beyond the
//     document actions, variables, servers and infrastructure, people and
//     projects, notifications and profile, mail, admin and instance, the
//     person's DB client history and saved queries).
//
// Batch 12b note: the variables listing takes reveal=1 in the UI; an agent
// action must never offer that switch (tests/action-parity.test.ts checks
// that no action input has a reveal field).
//
// Capabilities without a UI route need no entry: parity is what people can
// do in the UI (Ruling 32).

export type RouteExclusion = {
  method: string;
  path: string;
  reason: string;
  until?: "12b";
};

/** Entries for `keys` ("METHOD /path") sharing one reason. */
function excluded(
  reason: string,
  until: "12b" | null,
  keys: readonly string[]
): RouteExclusion[] {
  return keys.map((key) => {
    const space = key.indexOf(" ");
    return {
      method: key.slice(0, space),
      path: key.slice(space + 1),
      reason,
      ...(until && { until }),
    };
  });
}

// --- Permanent ---------------------------------------------------------------

const SIGN_IN = excluded(
  "Sign-in, sessions, passkeys, TOTP and onboarding: an agent acts as a signed-in person and never signs in, enrols or resets a factor itself.",
  null,
  [
    "GET /api/auth/*",
    "POST /api/auth/*",
    "GET /api/bootstrap",
    "GET /api/me",
    "GET /api/onboarding/get-invitation-by-token",
    "GET /api/onboarding/has-any-user",
    "POST /api/onboarding/accept-invitation",
    "POST /api/onboarding/create-initial-user",
    "POST /api/users/reset-two-factor",
  ]
);

const OAUTH = excluded(
  "OAuth discovery, consent and connected-app grants: the grant is the person's decision about agents, so no agent reads or changes it.",
  null,
  [
    "GET /.well-known/oauth-authorization-server",
    "GET /.well-known/oauth-authorization-server/api/auth",
    "GET /.well-known/oauth-protected-resource",
    "GET /.well-known/oauth-protected-resource/api/mcp",
    "GET /api/auth/.well-known/oauth-authorization-server",
    "GET /api/oauth/consent-info",
    "GET /api/account/connected-apps",
    "GET /api/account/connected-apps/setup",
    "DELETE /api/account/connected-apps/:clientId",
    "DELETE /api/instance/mcp/grants/:userId/:clientId",
  ]
);

const MCP_ENDPOINT = excluded(
  "The MCP endpoint itself: the transport agents call actions through, not an action.",
  null,
  ["GET /api/mcp", "POST /api/mcp", "DELETE /api/mcp"]
);

const APPROVALS = excluded(
  "Approval decisions, grant revocations and the person's approval inbox: only the owner decides or revokes, an agent can never see, decide or revoke an approval.",
  null,
  [
    "GET /api/approvals",
    "GET /api/approvals/:id",
    "POST /api/approvals/:id/decide",
    "POST /api/approvals/:id/revoke",
  ]
);

const PUSH_DEVICES = excluded(
  "Push device registration and test pushes: a browser registers itself; an agent has no device.",
  null,
  [
    "GET /api/notifications/vapid-public-key",
    "POST /api/notifications/subscriptions",
    "DELETE /api/notifications/subscriptions",
    "POST /api/notifications/test",
  ]
);

const WEBHOOKS = excluded(
  "Inbound webhooks: CI and Jira call these with a signed token; they are not a person's action.",
  null,
  ["POST /api/deploy-hooks/builds", "POST /api/jira/webhook/:token"]
);

const TERMINAL_TICKET = excluded(
  "The terminal ticket opens an interactive shell for a browser; agents get no interactive terminal.",
  null,
  ["POST /api/terminal/ticket"]
);

const BINARY = excluded(
  "Binary uploads and downloads (files, images, archives, raw mail): an agent works with text; the text tools read what can be read (read_issue_attachment, get_release_download for a release's download details).",
  null,
  [
    "POST /api/issues/:id/attachments",
    "GET /api/issues/attachments/:id",
    "GET /api/issues/jira-attachments/:jiraAttachmentId/content",
    "GET /api/releases/:id/download",
    "POST /api/assistant/upload",
    "DELETE /api/assistant/upload/:id",
    "POST /api/knowledge/asset",
    "GET /api/knowledge/asset/:id",
    "GET /api/avatars/:userId/:hash",
    "POST /api/avatars",
    "PUT /api/instance/branding/logo",
    "GET /api/explorer/download",
    "GET /api/explorer/archive",
    "GET /api/explorer/get-download-target",
    "POST /api/explorer/upload",
    "GET /api/environments/:environmentId/mail/:messageId/raw",
    "GET /api/environments/:environmentId/mail/:messageId/part/:partId",
  ]
);

const SECRET_VALUES = excluded(
  "Secret values in plain text (the env-file value preview, a variable import read from a server): agents may set secrets but never read their values.",
  null,
  [
    "GET /api/environments/:id/env-file/preview",
    "GET /api/environments/:id/variables/import",
    "POST /api/environments/:id/variables/import/preview",
  ]
);

const ARCHIVE_FILES = excluded(
  "Files inside an environment archive: whole env files and dumps of a deleted environment, secrets included; never read by an agent.",
  null,
  ["GET /api/instance/environment-archives/:id/files/:name"]
);

const ASSISTANT_CHAT = excluded(
  "The Assistant's own chat (conversations, answers, drafts and what it may attach): agents act through actions, not by driving the person's chat. A Jira draft becomes an issue only when the person creates it (Ruling 20).",
  null,
  [
    "GET /api/assistant/allowance",
    "GET /api/assistant/suggestions",
    "GET /api/assistant/list-conversations",
    "GET /api/assistant/get-conversation",
    "GET /api/assistant/answer-stream",
    "GET /api/assistant/draft-projects",
    "GET /api/assistant/list-issue-attachments",
    "POST /api/assistant/create-conversation",
    "POST /api/assistant/pin-conversation",
    "POST /api/assistant/rename-conversation",
    "POST /api/assistant/delete-conversation",
    "POST /api/assistant/stop-answer",
    "POST /api/assistant/retry-answer",
    "POST /api/assistant/edit-last-question",
    "POST /api/assistant/send-message",
    "POST /api/assistant/save-draft",
    "POST /api/assistant/create-jira-issue",
  ]
);

const UI_PLUMBING = excluded(
  "UI plumbing: health, version, static brand assets, the manifest, slug and key helpers, form pickers, the person's recently-opened list and dashboard aggregates. None changes anything beyond that recently-opened list; the data they show comes from read actions (list_issues, list_people, list_labels, list_environment_runs, list_deploys).",
  null,
  [
    "GET /api/health",
    "GET /api/about",
    "GET /brand/icon.png",
    "GET /brand/icon.svg",
    "GET /brand/logo",
    "GET /brand/pwa/:file",
    "GET /manifest.webmanifest",
    "GET /api/environments/check-slug",
    "GET /api/environments/resolve",
    "GET /api/environments/get-environments-last-opened",
    "POST /api/environments/record-environment-access",
    "GET /api/home/recent-environments",
    "GET /api/project-catalog/my-access",
    "GET /api/issues/list-issue-key-prefixes",
    "GET /api/issues/get-issue-form-options",
    "GET /api/runs/get-environment-kpis",
  ]
);

const MILESTONES_COMPAT = excluded(
  "Compatibility shim for clients from before milestones were dropped; removed with it.",
  null,
  ["GET /api/milestones/list-milestones"]
);

// --- Batch 12b ---------------------------------------------------------------

const KNOWLEDGE_12B = excluded(
  "Knowledge beyond the document actions (collections, tree, recent, backlinks, revisions, deletes): batch 12b.",
  "12b",
  [
    "GET /api/knowledge/collections",
    "GET /api/knowledge/tree",
    "GET /api/knowledge/recent",
    "GET /api/knowledge/get-backlinks",
    "GET /api/knowledge/documents/:slug/revisions",
    "POST /api/knowledge/create-collection",
    "POST /api/knowledge/update-collection",
    "POST /api/knowledge/move-collection",
    "POST /api/knowledge/delete-collection",
    "POST /api/knowledge/delete-document",
    "POST /api/knowledge/restore-revision",
  ]
);

const VARIABLES_12B = excluded(
  "Environment variables and variable templates: batch 12b, write-only for secrets (the listing's reveal=1 stays excluded for good).",
  "12b",
  [
    "GET /api/environments/:id/variables",
    "PUT /api/environments/:id/variables/:name",
    "DELETE /api/environments/:id/variables/:name",
    "POST /api/environments/:id/variables/:name/regenerate",
    "POST /api/environments/:id/variables/apply-template",
    "POST /api/environments/:id/variables/import",
    "PATCH /api/environments/:id/env-file-managed",
    "GET /api/service-catalog/:componentKey/variable-templates",
    "PUT /api/service-catalog/:componentKey/variable-templates/:name",
    "DELETE /api/service-catalog/:componentKey/variable-templates/:name",
  ]
);

const INFRASTRUCTURE_12B = excluded(
  "Servers, database hosts, Proxmox, tunnels, Cloudflare, S3, the file explorer and environment provisioning on servers: batch 12b (server commands and file writes need approval).",
  "12b",
  [
    "GET /api/servers/get-server-usage",
    "GET /api/servers/:id/authorized-line",
    "GET /api/servers/:id/free-port",
    "GET /api/servers/:id/preflight",
    "POST /api/servers/:id/preflight",
    "POST /api/servers/:id/check-disk",
    "POST /api/servers/:id/check-key-login",
    "POST /api/servers/:id/move-to-key",
    "POST /api/servers/:id/reinstall-key",
    "POST /api/servers/:id/trust-host-key",
    "POST /api/servers/create-server",
    "POST /api/servers/update-server",
    "POST /api/servers/delete-server",
    "POST /api/servers/bulk-delete-servers",
    "POST /api/servers/test-server-connection",
    "GET /api/database-hosts",
    "POST /api/database-hosts",
    "PATCH /api/database-hosts/:id",
    "DELETE /api/database-hosts/:id",
    "GET /api/proxmox/connections",
    "POST /api/proxmox/connections",
    "PATCH /api/proxmox/connections/:id",
    "DELETE /api/proxmox/connections/:id",
    "POST /api/proxmox/connections/preview",
    "POST /api/proxmox/connections/:id/test",
    "POST /api/proxmox/connections/:id/trust-certificate",
    "GET /api/proxmox/discovered",
    "GET /api/proxmox/suggestions",
    "GET /api/proxmox/guests/:id/adopt-defaults",
    "POST /api/proxmox/guests/:id/adopt",
    "POST /api/proxmox/guests/:id/hide",
    "POST /api/proxmox/guests/:id/unhide",
    "POST /api/proxmox/servers/:id/link",
    "POST /api/proxmox/servers/:id/unlink",
    "POST /api/proxmox/servers/:id/update-address",
    "POST /api/proxmox/sync",
    "GET /api/tunnels/get-tunnels",
    "GET /api/tunnels/get-tunnel",
    "GET /api/tunnels/get-tunnel-routes",
    "GET /api/tunnels/get-origin-candidates",
    "GET /api/tunnels/get-cloudflare-zones",
    "POST /api/tunnels/create-tunnel",
    "POST /api/tunnels/update-tunnel",
    "POST /api/tunnels/delete-tunnel",
    "POST /api/tunnels/create-tunnel-route",
    "POST /api/tunnels/delete-tunnel-route",
    "POST /api/tunnels/attach-tunnel-network",
    "POST /api/tunnels/create-cloudflare-zone",
    "POST /api/tunnels/update-cloudflare-zone",
    "POST /api/tunnels/delete-cloudflare-zone",
    "POST /api/tunnels/test-cloudflare-zone",
    "GET /api/remote-tunnels",
    "POST /api/remote-tunnels",
    "DELETE /api/remote-tunnels/:id",
    "GET /api/cloudflare-account",
    "PUT /api/cloudflare-account",
    "POST /api/cloudflare-account/verify",
    "GET /api/cloudflare-account/access-policies",
    "GET /api/cloudflare-account/identity-providers",
    "GET /api/cloudflare-account/tunnels",
    "GET /api/s3-connections/get-s3-connection-location",
    "GET /api/explorer/list-entries",
    "GET /api/explorer/folder-stats",
    "GET /api/explorer/read-file-text",
    "POST /api/explorer/save-file-text",
    "POST /api/explorer/create-folder",
    "POST /api/explorer/rename-entry",
    "POST /api/explorer/move-entry",
    "POST /api/explorer/copy-entry",
    "POST /api/explorer/delete-entry",
    "POST /api/explorer/compress-entries",
    "GET /api/environments/:id/provisioning",
    "POST /api/environments/:id/provisioning",
    "GET /api/setup/detect",
    "GET /api/setup/repos",
    "GET /api/setup/options",
    "GET /api/setup/access-policies",
    "GET /api/setup/environments/copy-source/:id",
    "POST /api/setup/environments/preview",
    "POST /api/setup/environments",
    "POST /api/setup/new-environment/preview",
    "POST /api/setup/new-environment",
  ]
);

const PEOPLE_PROJECTS_12B = excluded(
  "People, roles, invitations, projects, project groups, members, sources and the service catalog (components, pipeline files, builds): batch 12b.",
  "12b",
  [
    "GET /api/users/list-users",
    "GET /api/users/list-pending-invitations",
    "POST /api/users/invite-user",
    "POST /api/users/resend-invitation",
    "POST /api/users/revoke-invitation",
    "POST /api/users/bulk-revoke-invitations",
    "POST /api/users/update-user-role",
    "POST /api/users/delete-user",
    "POST /api/users/bulk-delete-users",
    "GET /api/access/get-access-matrix",
    "POST /api/access/offboard-user",
    "POST /api/profile/admin-update-profile",
    "POST /api/profile/admin-remove-avatar",
    "POST /api/project-catalog/add-project",
    "POST /api/project-catalog/edit-project",
    "POST /api/project-catalog/remove-project",
    "GET /api/project-groups/list-groups",
    "POST /api/project-groups/create-group",
    "POST /api/project-groups/rename-group",
    "POST /api/project-groups/reorder-group",
    "POST /api/project-groups/merge-groups",
    "POST /api/project-groups/delete-group",
    "GET /api/project-members/list-project-members",
    "GET /api/project-members/list-member-candidates",
    "GET /api/project-members/list-org-wide-access",
    "POST /api/project-members/add-project-member",
    "POST /api/project-members/remove-project-member",
    "GET /api/project-sources/list-project-sources",
    "POST /api/project-sources/add-project-source",
    "POST /api/project-sources/remove-project-source",
    "POST /api/project-sources/set-component-branch",
    "GET /api/service-catalog",
    "GET /api/service-catalog/overview",
    "GET /api/service-catalog/pipeline-preview",
    "GET /api/service-catalog/legacy-apps/:appKey",
    "GET /api/service-catalog/:componentKey",
    "GET /api/service-catalog/:componentKey/builds/active",
    "POST /api/service-catalog",
    "POST /api/service-catalog/:componentKey/build",
    "POST /api/service-catalog/:componentKey/commit-pipeline-file",
    "POST /api/service-catalog/:componentKey/rotate-secret",
  ]
);

const NOTIFICATIONS_PROFILE_12B = excluded(
  "The person's notifications, notification preferences and profile: batch 12b.",
  "12b",
  [
    "GET /api/notifications/list-notifications",
    "GET /api/notifications/get-unread-notification-count",
    "GET /api/notifications/stream",
    "GET /api/notifications/preferences",
    "PUT /api/notifications/preferences",
    "POST /api/notifications/mark-notification-read",
    "POST /api/notifications/mark-all-notifications-read",
    "GET /api/profile/account",
    "POST /api/profile/update-profile",
    "POST /api/profile/set-status",
    "POST /api/profile/clear-status",
    "POST /api/profile/set-accent-color",
    "POST /api/profile/set-motif",
    "POST /api/profile/set-my-time-zone",
    "PUT /api/profile/locale",
    "POST /api/avatars/microsoft",
    "DELETE /api/avatars",
  ]
);

const MAIL_12B = excluded(
  "Environment mail (Mailpit): reading and deleting captured mail and its settings: batch 12b.",
  "12b",
  [
    "GET /api/mail/configured",
    "GET /api/mail/list-mail",
    "GET /api/mail/get-mail",
    "GET /api/mail/get-mail-source",
    "POST /api/mail/delete-mail",
    "GET /api/environments/:environmentId/mail/events",
    "GET /api/mailpit-settings/get-mailpit-settings",
    "POST /api/mailpit-settings/save-mailpit-settings",
    "POST /api/mailpit-settings/test-mailpit-connection",
  ]
);

const DB_CLIENT_EDITOR_12B = excluded(
  "The person's DB client SQL history and saved queries: batch 12b. Agents run SQL with query_database and execute_sql today; their runs are not added to the person's history.",
  "12b",
  [
    "GET /api/db-client/history",
    "GET /api/db-client/saved-queries",
    "POST /api/db-client/saved-queries",
    "PATCH /api/db-client/saved-queries/:id",
    "DELETE /api/db-client/saved-queries/:id",
  ]
);

const ADMIN_12B = excluded(
  "Admin and instance settings: instance backups (incl. acknowledging their attention), updates, SSH key, branding, MCP switch, environment archives, Assistant settings, CI and Jira connections: batch 12b.",
  "12b",
  [
    "GET /api/home/instance-backup-attention",
    "GET /api/instance/backups",
    "POST /api/instance/backups/run",
    "POST /api/instance/backups/:id/acknowledge",
    "POST /api/instance/backups/:id/restore",
    "POST /api/instance/backups/verify-key",
    "PUT /api/instance/backups/settings",
    "GET /api/instance/backups/destination",
    "PUT /api/instance/backups/destination",
    "DELETE /api/instance/backups/destination",
    "POST /api/instance/backups/destination/test",
    "GET /api/instance/updates",
    "POST /api/instance/updates/check",
    "POST /api/instance/updates/apply",
    "POST /api/instance/updates/restore-safety-backup",
    "PUT /api/instance/updates/settings",
    "GET /api/instance/ssh-key",
    "GET /api/instance/ssh-key/authorized-line",
    "POST /api/instance/ssh-key/rotate",
    "POST /api/instance/ssh-key/move-all",
    "GET /api/instance/branding",
    "PUT /api/instance/branding",
    "DELETE /api/instance/branding/logo",
    "GET /api/instance/mcp",
    "PUT /api/instance/mcp",
    "GET /api/instance/environment-archives",
    "GET /api/assistant-settings",
    "PUT /api/assistant-settings",
    "GET /api/assistant-settings/usage",
    "POST /api/assistant-settings/test",
    "GET /api/ci-connections",
    "GET /api/ci-connections/options",
    "GET /api/ci-connections/:id/repos",
    "PATCH /api/ci-connections/:id",
    "POST /api/ci-connections/:id/verify",
    "GET /api/integrations/jira/get-jira-connections",
    "GET /api/integrations/jira/get-jira-connection",
    "GET /api/integrations/jira/get-jira-webhook-url",
    "POST /api/integrations/jira/create-jira-connection",
    "POST /api/integrations/jira/update-jira-connection",
    "POST /api/integrations/jira/delete-jira-connection",
    "POST /api/integrations/jira/test-jira-connection",
  ]
);

export const routeExclusions: readonly RouteExclusion[] = [
  ...SIGN_IN,
  ...OAUTH,
  ...MCP_ENDPOINT,
  ...APPROVALS,
  ...PUSH_DEVICES,
  ...WEBHOOKS,
  ...TERMINAL_TICKET,
  ...BINARY,
  ...SECRET_VALUES,
  ...ARCHIVE_FILES,
  ...ASSISTANT_CHAT,
  ...UI_PLUMBING,
  ...MILESTONES_COMPAT,
  ...KNOWLEDGE_12B,
  ...VARIABLES_12B,
  ...INFRASTRUCTURE_12B,
  ...PEOPLE_PROJECTS_12B,
  ...NOTIFICATIONS_PROFILE_12B,
  ...MAIL_12B,
  ...ADMIN_12B,
  ...DB_CLIENT_EDITOR_12B,
];

const byKey = new Map(
  routeExclusions.map((exclusion) => [
    `${exclusion.method} ${exclusion.path}`,
    exclusion,
  ])
);

/** The exclusion of the route "METHOD /path", if it is excluded. */
export function exclusionFor(key: string): RouteExclusion | undefined {
  return byKey.get(key);
}

/**
 * Adapter tools that are not registry actions: the Assistant's find_actions
 * searches the registry and activates what it finds; it does nothing a
 * person does in the UI.
 */
export const adapterToolExclusions: readonly {
  tool: string;
  reason: string;
}[] = [
  {
    tool: "find_actions",
    reason:
      "The Assistant's meta-tool: it searches the registry and activates the actions it finds for the next step; it is not a capability of its own.",
  },
];
