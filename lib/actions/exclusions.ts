// The routes of the app that are NOT an agent action, each with its reason
// (spec Goal 3). tests/action-parity.test.ts requires every route to be in
// lib/actions/route-map.ts or here, so a route is never left out silently.
//
// Every entry is permanent (parity is complete, and the parity test refuses
// a pending marker):
// what agents must never do or cannot use — sign-in and sessions, OAuth
// consent, approval decisions, push devices, inbound webhooks, the terminal
// ticket, binary uploads and downloads, secret values, archive file reads,
// the Assistant chat itself, live event streams, the Microsoft photo
// import, the old-link redirect helper, the instance restore and update
// requests, the secrets-key check, the Jira webhook URL and the app's own
// UI plumbing.
//
// The variables listing takes reveal=1 in the UI; its route maps to
// list_variables, which never offers that switch (tests/action-parity.test.ts
// checks that no action input has a reveal field), so the reveal stays
// excluded for agents for good (spec Goal 4).
//
// Capabilities without a UI route need no entry: parity is what people can
// do in the UI.

export type RouteExclusion = {
  method: string;
  path: string;
  reason: string;
};

/** Entries for `keys` ("METHOD /path") sharing one reason. */
function excluded(reason: string, keys: readonly string[]): RouteExclusion[] {
  return keys.map((key) => {
    const space = key.indexOf(" ");
    return {
      method: key.slice(0, space),
      path: key.slice(space + 1),
      reason,
    };
  });
}

// --- Permanent ---------------------------------------------------------------

const SIGN_IN = excluded(
  "Sign-in, sessions, passkeys, TOTP and onboarding: an agent acts as a signed-in person and never signs in, enrolls or resets a factor itself.",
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
  ["GET /api/mcp", "POST /api/mcp", "DELETE /api/mcp"]
);

const APPROVALS = excluded(
  "Approval decisions, grant revocations and the person's approval inbox: only the owner decides or revokes, an agent can never see, decide or revoke an approval.",
  [
    "GET /api/approvals",
    "GET /api/approvals/:id",
    "GET /api/approvals/:id/related",
    "POST /api/approvals/decide",
    "POST /api/approvals/:id/decide",
    "POST /api/approvals/:id/revoke",
  ]
);

const PUSH_DEVICES = excluded(
  "Push device registration and test pushes: a browser registers itself; an agent has no device.",
  [
    "GET /api/notifications/vapid-public-key",
    "POST /api/notifications/subscriptions",
    "DELETE /api/notifications/subscriptions",
    "POST /api/notifications/test",
  ]
);

const WEBHOOKS = excluded(
  "Inbound webhooks: CI and Jira call these with a signed token; they are not a person's action.",
  ["POST /api/deploy-hooks/builds", "POST /api/jira/webhook/:token"]
);

const TERMINAL_TICKET = excluded(
  "The terminal ticket opens an interactive shell for a browser; agents get no interactive terminal.",
  ["POST /api/terminal/ticket"]
);

const BINARY = excluded(
  "Binary uploads and downloads (files, images, archives, raw mail): an agent works with text; the text tools read what can be read (read_issue_attachment, get_release_download for a release's download details).",
  [
    "POST /api/issues/:id/attachments",
    "POST /api/issues/:id/comment-attachments",
    "GET /api/issues/attachments/:id",
    "GET /api/issues/jira-attachments/:jiraAttachmentId/content",
    "GET /api/releases/:id/download",
    "POST /api/assistant/upload",
    "DELETE /api/assistant/upload/:id",
    "GET /api/assistant/files/:id",
    "GET /api/assistant/shared-files/:id",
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
  [
    "GET /api/environments/:id/env-file/preview",
    "GET /api/environments/:id/variables/import",
    "POST /api/environments/:id/variables/import/preview",
  ]
);

const ARCHIVE_FILES = excluded(
  "Files inside an environment archive: whole env files and dumps of a deleted environment, secrets included; never read by an agent.",
  ["GET /api/instance/environment-archives/:id/files/:name"]
);

const ASSISTANT_CHAT = excluded(
  "The Assistant's own chat (conversations, answers, drafts and what it may attach): agents act through actions, not by driving the person's chat. A Jira draft becomes an issue only when the person creates it (Ruling 20).",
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

const SHARED_CHATS = excluded(
  "Sharing a chat with people, and the chats shared with the person: only a person decides who reads their chat, and an agent has no use for someone else's.",
  [
    "GET /api/assistant/get-share",
    "GET /api/assistant/list-shared",
    "GET /api/assistant/get-shared",
    "POST /api/assistant/share-conversation",
    "POST /api/assistant/remove-share-recipient",
    "POST /api/assistant/update-share",
    "POST /api/assistant/stop-sharing",
    "POST /api/assistant/leave-share",
  ]
);

const ANSWER_RATINGS = excluded(
  "Rating one of the Assistant's answers is a person's own opinion of it: an agent never rates in their name.",
  ["POST /api/assistant/rate-answer"]
);

const TEAM_CHAT = excluded(
  "Team chat as the chat page uses it: read markers, mute, reactions, files, followed threads and the people pickers are the person's own, and only a person starts a direct conversation, and changes or deletes what they wrote. Agents get their own channel actions with search (team chat stage 3), limited to channels and never direct messages.",
  [
    "GET /api/chat/list-conversations",
    "GET /api/chat/get-messages",
    "GET /api/chat/get-message",
    "GET /api/chat/get-thread",
    "GET /api/chat/list-threads",
    "GET /api/chat/list-people",
    "GET /api/chat/list-issue-discussions",
    "GET /api/chat/list-candidates",
    "GET /api/chat/search",
    "POST /api/chat/start-direct",
    "POST /api/chat/send-message",
    "POST /api/chat/edit-message",
    "POST /api/chat/delete-message",
    "POST /api/chat/add-reaction",
    "POST /api/chat/remove-reaction",
    "POST /api/chat/mark-read",
    "POST /api/chat/mark-thread-read",
    "POST /api/chat/set-muted",
    "POST /api/chat-files",
    "GET /api/chat-files/:id",
    "DELETE /api/chat-files/:id",
  ]
);

const UI_PLUMBING = excluded(
  "UI plumbing: health, version, static brand assets, the manifest, slug and key helpers, form pickers, the person's recently-opened list and dashboard aggregates. None changes anything beyond that recently-opened list; the data they show comes from read actions (list_issues, list_people, list_labels, list_environment_runs, list_deploys).",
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
  ["GET /api/milestones/list-milestones"]
);

const LIVE_STREAMS_AND_IMPORTS = excluded(
  "Live feeds and a third-party import: the notification bell's and the mail inbox's server-sent event streams only push \"something changed\" to an open browser tab (the list actions cover the data a request/response call can read), and importing the Microsoft photo uses the person's Microsoft sign-in token in a browser flow (an avatar upload is excluded as a binary upload).",
  [
    "GET /api/notifications/stream",
    "GET /api/environments/:environmentId/mail/events",
    "POST /api/avatars/microsoft",
  ]
);

const LEGACY_LINKS = excluded(
  "An old-link redirect helper: it maps a retired app URL to its services so the UI can redirect; agents address services by key (list_service_catalog).",
  ["GET /api/service-catalog/legacy-apps/:appKey"]
);

const INSTANCE_RESTORE_AND_UPDATE = excluded(
  "Restoring an instance backup, applying an update and restoring the safety backup replace Menara's own database and files and restart it through the host updater: a person does this in the web UI, never an agent, also with an approval.",
  [
    "POST /api/instance/backups/:id/restore",
    "POST /api/instance/updates/apply",
    "POST /api/instance/updates/restore-safety-backup",
  ]
);

const INSTANCE_CREDENTIALS = excluded(
  "Credentials an agent must never handle: verifying the secrets key takes the instance's master key as input (it would pass through transcripts and tool logs), and the Jira webhook URL's path is the webhook's secret (list_jira_connections answers hasWebhook instead).",
  [
    "POST /api/instance/backups/verify-key",
    "GET /api/integrations/jira/get-jira-webhook-url",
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
  ...SHARED_CHATS,
  ...ANSWER_RATINGS,
  ...TEAM_CHAT,
  ...UI_PLUMBING,
  ...MILESTONES_COMPAT,
  ...LIVE_STREAMS_AND_IMPORTS,
  ...LEGACY_LINKS,
  ...INSTANCE_RESTORE_AND_UPDATE,
  ...INSTANCE_CREDENTIALS,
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
