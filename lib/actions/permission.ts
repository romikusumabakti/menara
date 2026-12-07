import type {
  ActionDefinition,
  ActionPermission,
  TargetEnvironment,
} from "@/lib/actions/types";

// An action's UI permission: one statement, or one per input (Ruling 14).
// The runner checks the statement the call's input needs; the adapters
// offer the action to whoever holds any of its statements.

/** Every statement the action can need. */
export function permissionVariants(
  def: Pick<ActionDefinition, "permission">
): readonly ActionPermission[] {
  const { permission } = def;
  return "variants" in permission ? permission.variants : [permission];
}

/** The statement a call with `input` (on the resolved `env`) needs. */
export function permissionFor(
  def: Pick<ActionDefinition, "permission">,
  input: unknown,
  env?: TargetEnvironment | null
): ActionPermission {
  const { permission } = def;
  return "variants" in permission
    ? permission.of(input, env ?? undefined)
    : permission;
}
