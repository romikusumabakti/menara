import { type AccessScope, accessScopeFromSession } from "@/lib/access-scope";
import type { WriteVia } from "@/lib/activity";
import { isMcpEnabled, MCP_RESOURCE } from "@/lib/mcp/config";
import { listAllGrants, type McpGrant, setMcpEnabled } from "@/lib/mcp/grants";
import { requireInstanceManageIn } from "@/server/services/instance-backups";

// Admin › Instance › MCP: the instance switch and every user's grants, as
// scope-taking cores (org instance:manage, strong) for the route and the
// agent actions. lib/mcp/grants keeps the data functions without a
// permission (lib/auth imports it, so it cannot import the checks).

export type InstanceMcpSettings = {
  enabled: boolean;
  resourceUrl: string;
  grants: McpGrant[];
};

export async function getInstanceMcpSettings(): Promise<InstanceMcpSettings> {
  return getInstanceMcpSettingsFor(await accessScopeFromSession());
}

/** The switch and the grants (users, clients, scopes; never a token). */
export async function getInstanceMcpSettingsFor(
  scope: AccessScope,
  via?: WriteVia
): Promise<InstanceMcpSettings> {
  await requireInstanceManageIn(scope, via, "read");
  return {
    enabled: await isMcpEnabled(),
    resourceUrl: MCP_RESOURCE,
    grants: await listAllGrants(),
  };
}

export async function setInstanceMcpEnabled(
  enabled: boolean
): Promise<{ enabled: boolean }> {
  return setInstanceMcpEnabledFor(await accessScopeFromSession(), enabled);
}

/**
 * Turns the MCP server on or off. Off cuts every agent's MCP access at once,
 * including the caller's own: the endpoint answers 404 from the next call.
 */
export async function setInstanceMcpEnabledFor(
  scope: AccessScope,
  enabled: boolean,
  via?: WriteVia
): Promise<{ enabled: boolean }> {
  await requireInstanceManageIn(scope, via, "write");
  await setMcpEnabled(scope.userId, enabled, via);
  return { enabled };
}
