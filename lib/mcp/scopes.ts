// Dependency-free, so the consent page can import the scope list without
// pulling lib/mcp/config's database client into the browser bundle.

/**
 * What an agent may ask for, one scope per area. `read` is required on every
 * grant; the others widen it, and within each area every tool still runs the
 * UI's permission check. `offline_access` (refresh tokens) is an
 * authorization server scope and is not listed here.
 */
export const MCP_SCOPES = [
  "read",
  "database:read",
  "chat:read",
  "issues:write",
  "deploys:write",
  "knowledge:write",
  "databases:write",
  "services:write",
  "clock:write",
  "environments:write",
  "variables:write",
  "servers:write",
  "files:write",
  "commands:run",
  "people:write",
  "profile:write",
  "chat:write",
  "mail:write",
  "admin:write",
] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

/** The `oauthConsent` message that describes each scope to the user. */
export const MCP_SCOPE_MESSAGES = {
  read: "scopeRead",
  "database:read": "scopeDatabaseRead",
  "chat:read": "scopeChatRead",
  "issues:write": "scopeIssuesWrite",
  "deploys:write": "scopeDeploysWrite",
  "knowledge:write": "scopeKnowledgeWrite",
  "databases:write": "scopeDatabasesWrite",
  "services:write": "scopeServicesWrite",
  "clock:write": "scopeClockWrite",
  "environments:write": "scopeEnvironmentsWrite",
  "variables:write": "scopeVariablesWrite",
  "servers:write": "scopeServersWrite",
  "files:write": "scopeFilesWrite",
  "commands:run": "scopeCommandsRun",
  "people:write": "scopePeopleWrite",
  "profile:write": "scopeProfileWrite",
  "chat:write": "scopeChatWrite",
  "mail:write": "scopeMailWrite",
  "admin:write": "scopeAdminWrite",
} as const satisfies Record<McpScope, string>;

/** Whether `scope` is one of MCP_SCOPES. */
export function isMcpScope(scope: string): scope is McpScope {
  return (MCP_SCOPES as readonly string[]).includes(scope);
}

/** Where better-auth sends the user to approve an agent. */
export const MCP_CONSENT_PATH = "/oauth/consent";
