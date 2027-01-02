import type { ScopeChallengeHandler } from "@modelcontextprotocol/server";
import "@/lib/actions/index";
import { EDITOR_DATA_WRITE_IDS } from "@/lib/actions/areas/db-client";
import { mayWrite, offeredTo } from "@/lib/actions/offer";
import {
  type AnyActionDefinition,
  actionByToolName,
  defaultToolName,
  listActions,
} from "@/lib/actions/registry";
import type { ActionArea } from "@/lib/actions/types";
import type { McpCaller } from "./gate";
import { MCP_SCOPES, type McpScope } from "./scopes";

export { mayWrite };

// Which MCP tools a caller is offered and what a call needs, both derived
// from the action registry (lib/actions). Two separate questions:
//
//   - listing goes by role: a tool is listed when the caller's role holds its
//     action's permission in some visible project (or on the org), whatever
//     the grant's scopes, so an agent learns what its person can do;
//   - calling goes by scope: a listed tool whose scope the grant lacks is
//     refused at the HTTP layer with a step-up challenge (server/routes/mcp),
//     and the agent runner still checks the permission on the call's target.

/** The scope a read of an area needs when that is more than `read`. */
const READ_SCOPES: Partial<Record<ActionArea, McpScope>> = {
  dbClient: "database:read",
  // The bell's rows of team chat hold no text; they are `read`.
  chat: "chat:read",
};

/** The scope a non-read action of each area needs. */
const WRITE_SCOPES: Partial<Record<ActionArea, McpScope>> = {
  issues: "issues:write",
  knowledge: "knowledge:write",
  deploys: "deploys:write",
  databases: "databases:write",
  dbClient: "databases:write",
  services: "services:write",
  clock: "clock:write",
  environments: "environments:write",
  variables: "variables:write",
  // Servers, database hosts, Proxmox, tunnels, Cloudflare and S3.
  servers: "servers:write",
  files: "files:write",
  commands: "commands:run",
  // People, invitations, projects, groups, members and sources.
  people: "people:write",
  projects: "people:write",
  // The person's own profile, notifications and preferences.
  profile: "profile:write",
  mail: "mail:write",
  chat: "chat:write",
  // Instance, CI, Jira, Assistant settings and the service catalog.
  admin: "admin:write",
  // Acknowledging a failed run is triage (run:acknowledge, held by the same
  // QA and engineer roles as issue:write); it changes no running system.
  runs: "issues:write",
};

/**
 * DB client actions that write only the person's own editor data (saved
 * queries): they change no database, so they need `database:read`, not
 * `databases:write`.
 */
const EDITOR_DATA_WRITES: ReadonlySet<string> = new Set(EDITOR_DATA_WRITE_IDS);

/**
 * The scope a call of the action needs: `read` for a read, except one of the
 * DB client (`database:read`) or of team chat (`chat:read`); its area's write
 * scope otherwise (a saved query's write: `database:read`).
 */
export function actionScope(def: AnyActionDefinition): McpScope {
  if (EDITOR_DATA_WRITES.has(def.id)) return "database:read";
  if (!mayWrite(def)) return READ_SCOPES[def.area] ?? "read";
  const scope = WRITE_SCOPES[def.area];
  if (!scope) {
    throw new Error(`Action ${def.id} writes in area ${def.area}: no scope`);
  }
  return scope;
}

/** Whether the action exists for MCP (no channel restriction, or mcp). */
function onMcp(def: AnyActionDefinition): boolean {
  return !def.channels || def.channels.includes("mcp");
}

/** The tool name an action is listed under: its mcpName, else the derived one. */
export function mcpToolName(def: AnyActionDefinition): string {
  return def.mcpName ?? defaultToolName(def.id);
}

/** The action listed over MCP under the tool name `name`, if any. */
export function mcpActionOf(name: string): AnyActionDefinition | undefined {
  const def = actionByToolName(name);
  return def && onMcp(def) && mcpToolName(def) === name ? def : undefined;
}

// Every MCP action resolves its scope at startup: an unmapped write area
// fails the boot, not a call.
for (const def of listActions()) if (onMcp(def)) actionScope(def);

/** The scope a call of `name` needs; an unknown name needs `read`. */
export function requiredScope(name: string): McpScope {
  const def = mcpActionOf(name);
  return def ? actionScope(def) : "read";
}

/** Whether a call of `name` counts against the write quota. */
export function isWriteCall(name: string): boolean {
  const def = mcpActionOf(name);
  return def !== undefined && mayWrite(def);
}

/** The scopes the calls of `names` need that `granted` lacks, in MCP_SCOPES order. */
export function missingScopes(
  names: readonly string[],
  granted: ReadonlySet<McpScope>
): McpScope[] {
  const needed = new Set(names.map(requiredScope));
  return MCP_SCOPES.filter((scope) => needed.has(scope) && !granted.has(scope));
}

/** The MCP actions listed for the caller: those its role may do. */
export function listedActions(caller: McpCaller): AnyActionDefinition[] {
  const { scope } = caller.viewer;
  return listActions().filter((def) => onMcp(def) && offeredTo(scope, def));
}

/** Whether the tool `name` is listed for the caller. Scope never decides. */
export function mayList(caller: McpCaller, name: string): boolean {
  const def = mcpActionOf(name);
  return def !== undefined && offeredTo(caller.viewer.scope, def);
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
