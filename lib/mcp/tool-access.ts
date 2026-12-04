import type { ScopeChallengeHandler } from "@modelcontextprotocol/server";
import { autoToolCatalog } from "@/lib/assistant/tool-defs";
import {
  canOrgAccess,
  canProject,
  type OrgPermissions,
  type ProjectPermissions,
  requiresStrongSignIn,
} from "@/lib/permissions";
import type { McpCaller } from "./gate";
import { MCP_SCOPES, type McpScope } from "./scopes";

// Which MCP tools a caller is offered and what a call needs. Two separate
// questions:
//
//   - listing goes by role: a tool is listed when the caller's role could use
//     it somewhere (mayList), whatever the grant's scopes, so an agent learns
//     what its person can do;
//   - calling goes by scope: a listed tool whose scope the grant lacks is
//     refused at the HTTP layer with a step-up challenge (server/routes/mcp),
//     and within its scope every tool still runs the UI's permission check.

/** The write tools and the scope each needs (the route counts them as writes). */
export const WRITE_TOOL_SCOPES = {
  create_issue: "issues:write",
  update_issue: "issues:write",
  add_issue_comment: "issues:write",
  bulk_update_issues: "issues:write",
  record_test_run: "issues:write",
  create_document: "knowledge:write",
  update_document: "knowledge:write",
  move_document: "knowledge:write",
  deploy: "deploys:write",
  rollback: "deploys:write",
  lock_deploys: "deploys:write",
  unlock_deploys: "deploys:write",
  create_backup: "databases:write",
  set_backup_note: "databases:write",
  create_database: "databases:write",
  control_service: "services:write",
  set_mock_time: "clock:write",
} as const satisfies Record<string, McpScope>;

export type WriteToolName = keyof typeof WRITE_TOOL_SCOPES;

/** Whether `name` is one of the write tools. */
export function isWriteTool(name: string): name is WriteToolName {
  return Object.hasOwn(WRITE_TOOL_SCOPES, name);
}

/** Every tool that needs more than `read`; a tool not named here needs `read`. */
export const TOOL_SCOPES: Readonly<Record<string, McpScope>> = {
  ...WRITE_TOOL_SCOPES,
  list_tables: "database:read",
  query_database: "database:read",
};

/** The scope a call of `name` needs. */
export function requiredScope(name: string): McpScope {
  return Object.hasOwn(TOOL_SCOPES, name)
    ? (TOOL_SCOPES[name] as McpScope)
    : "read";
}

/** The scopes the calls of `names` need that `granted` lacks, in MCP_SCOPES order. */
export function missingScopes(
  names: readonly string[],
  granted: ReadonlySet<McpScope>
): McpScope[] {
  const needed = new Set(names.map(requiredScope));
  return MCP_SCOPES.filter((scope) => needed.has(scope) && !granted.has(scope));
}

/**
 * The UI permission a write tool runs under: one statement, on a project
 * (held in at least one visible project to be listed) or on the org.
 */
export type ToolRequirement =
  | { project: ProjectPermissions }
  | { org: OrgPermissions };

export const TOOL_REQUIREMENTS: Readonly<
  Record<WriteToolName, ToolRequirement>
> = {
  create_issue: { project: { issue: ["write"] } },
  update_issue: { project: { issue: ["write"] } },
  add_issue_comment: { project: { issue: ["write"] } },
  bulk_update_issues: { project: { issue: ["write"] } },
  record_test_run: { project: { issue: ["write"] } },
  create_document: { org: { knowledge: ["write"] } },
  update_document: { org: { knowledge: ["write"] } },
  move_document: { org: { knowledge: ["write"] } },
  deploy: { project: { deploy: ["run"] } },
  rollback: { project: { deploy: ["rollback"] } },
  // Locking is for the environment's owner and engineers (canLock); every
  // engineer holds deploy:run, so that is the statement that lists it.
  lock_deploys: { project: { deploy: ["run"] } },
  unlock_deploys: { project: { deploy: ["run"] } },
  create_backup: { project: { database: ["backup"] } },
  set_backup_note: { project: { database: ["backup"] } },
  create_database: { project: { database: ["create"] } },
  // QA restarts; start and stop get the core's coded 403 for them.
  control_service: { project: { service: ["restart"] } },
  set_mock_time: { project: { clock: ["control"] } },
};

/** Whether the caller's role meets `requirement` anywhere it could act. */
function roleMeets(caller: McpCaller, requirement: ToolRequirement): boolean {
  const { scope } = caller.viewer;
  if ("project" in requirement) {
    return Object.values(scope.projectRoles).some((role) =>
      canProject(role, requirement.project)
    );
  }
  // An MCP caller never counts as a strong sign-in (requireOrgPermissionIn).
  return (
    canOrgAccess(scope.orgRole, requirement.org) &&
    !requiresStrongSignIn(requirement.org)
  );
}

/**
 * Whether `name` is listed for the caller: a write tool when its role could
 * use it in some visible project (or on the org), any other tool when the
 * Assistant's catalog offers it to the role. Scope never decides.
 */
export function mayList(caller: McpCaller, name: string): boolean {
  if (isWriteTool(name)) return roleMeets(caller, TOOL_REQUIREMENTS[name]);
  return autoToolCatalog(caller.viewer).some((entry) => entry.name === name);
}

/**
 * The scopes a step-up challenge asks for: the token's own, in their order,
 * then the missing ones, so a client that replaces rather than merges its
 * scopes loses none.
 */
export function stepUpScopes(
  tokenScopes: ReadonlySet<string>,
  missing: readonly McpScope[]
): string[] {
  return [...new Set([...tokenScopes, ...missing])];
}

/**
 * The SDK's per-tool scope check for a tool that needs more than `read`:
 * the transport runs it on every tools/call of the tool, before the tool,
 * and answers a missing scope with the 403 step-up challenge. A backstop to
 * the route's own check (server/routes/mcp), which comes first so that a
 * legacy batch gets one challenge with every missing scope and a challenged
 * call costs no quota.
 */
export function scopeChallengeFor(
  caller: McpCaller,
  name: string
): ScopeChallengeHandler | undefined {
  const scope = requiredScope(name);
  if (scope === "read") return undefined;
  return () => {
    if (caller.scopes.has(scope)) return undefined;
    const [first, ...rest] = stepUpScopes(caller.tokenScopes, [scope]);
    return {
      scopes: [first ?? scope, ...rest],
      errorDescription: `This call needs more access. Reconnect the app and approve the scope: ${scope}`,
    };
  };
}

/** A tool's description, ending with the scope it needs when that is not `read`. */
export function describeWithScope(name: string, description: string): string {
  const scope = requiredScope(name);
  return scope === "read"
    ? description
    : `${description} Needs scope \`${scope}\`.`;
}
