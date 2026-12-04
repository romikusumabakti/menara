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
  deploy: "deploys:write",
  rollback: "deploys:write",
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
  deploy: { project: { deploy: ["run"] } },
  rollback: { project: { deploy: ["rollback"] } },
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

/** A tool's description with the scope it needs, when that is not `read`. */
export function describeWithScope(name: string, description: string): string {
  const scope = requiredScope(name);
  return scope === "read"
    ? description
    : `${description} Needs the ${scope} scope.`;
}
