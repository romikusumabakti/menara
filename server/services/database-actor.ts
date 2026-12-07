import {
  type AccessScope,
  type ProjectTarget,
  requireAnyProjectPermissionIn,
  requireProjectPermissionIn,
  scopeGrantRole,
} from "@/lib/access-scope";
import type { WriteVia } from "@/lib/activity";
import {
  orgGrantRole,
  requireAnyProjectPermission,
  requireProjectPermission,
} from "@/lib/authz";
import type { ProjectPermissions } from "@/lib/permissions";

// Who acts on an environment's databases (the Databases page through its
// session, or an agent through its scope) and how their permission is
// checked. The cores in databases.ts, backups.ts and previous-copies.ts take
// one, so the session routes keep their exact checks and the `…For(scope)`
// variants run the same ones on the scope.

/** The person a check let through. */
export type ActingUser = {
  userId: string;
  /**
   * The org role the shared-database confinement reads: the session's for
   * a strong sign-in, none for a scope (lib/access-scope#scopeGrantRole).
   */
  grantRole: string | null | undefined;
};

export type DatabaseActor = {
  /** Requires the statement on the target; who acts. */
  require(
    target: ProjectTarget,
    perms: ProjectPermissions
  ): Promise<ActingUser>;
  /** Requires one of the statements on the target; who acts. */
  requireAny(
    target: ProjectTarget,
    alternatives: ProjectPermissions[]
  ): Promise<ActingUser>;
  /** The agent the write came through (its activity row); none for the UI. */
  via?: WriteVia;
};

/** The signed-in person (the UI routes). */
export const sessionActor: DatabaseActor = {
  async require(target, perms) {
    const { session } = await requireProjectPermission(target, perms);
    return { userId: session.user.id, grantRole: orgGrantRole(session) };
  },
  async requireAny(target, alternatives) {
    const { session } = await requireAnyProjectPermission(target, alternatives);
    return { userId: session.user.id, grantRole: orgGrantRole(session) };
  },
};

/** A scope (an agent's); never a strong sign-in. */
export function scopeActor(scope: AccessScope, via?: WriteVia): DatabaseActor {
  const user: ActingUser = {
    userId: scope.userId,
    grantRole: scopeGrantRole(scope),
  };
  return {
    via,
    async require(target, perms) {
      await requireProjectPermissionIn(scope, target, perms);
      return user;
    },
    async requireAny(target, alternatives) {
      await requireAnyProjectPermissionIn(scope, target, alternatives);
      return user;
    },
  };
}
