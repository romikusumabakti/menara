import type { AccessScope } from "@/lib/access-scope";
import { permissionVariants } from "@/lib/actions/permission";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import { permittedAnywhere } from "@/lib/actions/run-agent";
import { canProject, projectRoleForOrgRole } from "@/lib/permissions";

// Which actions an agent adapter offers a person (MCP tools/list, the
// Assistant's tools and find_actions): the same answer in both channels.

/** Whether the action may change something (a per-input risk counts as one). */
export function mayWrite(def: AnyActionDefinition): boolean {
  return typeof def.risk === "function" || def.risk !== "read";
}

/**
 * Whether the action is offered to the scope: it holds one of the action's
 * statements in a visible project or on the org. A read is offered on the
 * org role alone too (Ruling 16): its core scopes itself, so a person
 * without a visible project gets its empty answer (Ruling 12).
 */
export function offeredTo(
  scope: AccessScope,
  def: AnyActionDefinition
): boolean {
  if (permittedAnywhere(scope, def.permission)) return true;
  if (mayWrite(def)) return false;
  const role = projectRoleForOrgRole(scope.orgRole);
  return permissionVariants(def).some(
    (statement) => "project" in statement && canProject(role, statement.project)
  );
}
