import {
  type AccessScope,
  ForbiddenError,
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
import {
  canOrgAccess,
  type OrgPermissions,
  type ProjectPermissions,
  type ProjectRole,
} from "@/lib/permissions";
import {
  STRONG_SIGN_IN_CODE,
  STRONG_SIGN_IN_MESSAGE,
} from "@/lib/sign-in-method";

// Who acts on a project's environments (a page through its session, or an
// agent through its scope) and how their permission is checked. The cores in
// databases.ts, backups.ts and previous-copies.ts, and the deploy cores
// (deploys.ts targets, releases.ts, deploys-import.ts), take one, so the
// session routes keep their exact checks and the `…For(scope)` variants run
// the same ones on the scope.

/** The person a check let through. */
export type ActingUser = {
  userId: string;
  /** Their job role (role-gated steps such as registering a service). */
  orgRole: string | null | undefined;
  /** Their role on the target's project, and that project. */
  role: ProjectRole;
  projectId: string;
  /**
   * The org role the shared-database confinement reads: the session's for
   * a strong sign-in, none for a scope (lib/access-scope#scopeGrantRole).
   */
  readonly grantRole: string | null | undefined;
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

type Session = Awaited<ReturnType<typeof requireProjectPermission>>["session"];

/**
 * The session's person. The grant role is read on demand: only the
 * shared-database confinement needs it.
 */
function sessionUser(
  session: Session,
  access: { role: ProjectRole; projectId: string }
): ActingUser {
  return {
    userId: session.user.id,
    orgRole: session.user.role,
    ...access,
    get grantRole() {
      return orgGrantRole(session);
    },
  };
}

/** The signed-in person (the UI routes). */
export const sessionActor: DatabaseActor = {
  async require(target, perms) {
    const { session, ...access } = await requireProjectPermission(
      target,
      perms
    );
    return sessionUser(session, access);
  },
  async requireAny(target, alternatives) {
    const { session, ...access } = await requireAnyProjectPermission(
      target,
      alternatives
    );
    return sessionUser(session, access);
  },
};

/** A scope (an agent's); never a strong sign-in. */
export function scopeActor(scope: AccessScope, via?: WriteVia): DatabaseActor {
  const user = (access: { role: ProjectRole; projectId: string }) => ({
    userId: scope.userId,
    orgRole: scope.orgRole,
    ...access,
    grantRole: scopeGrantRole(scope),
  });
  return {
    via,
    async require(target, perms) {
      return user(await requireProjectPermissionIn(scope, target, perms));
    },
    async requireAny(target, alternatives) {
      return user(
        await requireAnyProjectPermissionIn(scope, target, alternatives)
      );
    },
  };
}

/**
 * A scope's (an agent's) call of a strong-only org action (a force-unlock,
 * a release delete): the org role must allow it, and the strong sign-in the
 * UI demands is the approval the call consumed, which the agent runner asks
 * as a strong one (decided with a strong sign-in). A call without one is
 * refused as a weak sign-in.
 *
 * Invariant: `via.approvalId` is set only by lib/actions/run-agent.ts, from
 * the approval consumeApproval returned for this very call (carried through
 * ActionContext.approvalId and lib/activity-via#writeViaOf); no adapter or
 * input can supply it.
 */
export function requireApprovedOrgPermissionIn(
  scope: AccessScope,
  perms: OrgPermissions,
  via: WriteVia | undefined
): void {
  if (!canOrgAccess(scope.orgRole, perms)) throw new ForbiddenError();
  if (!via?.approvalId) {
    throw new ForbiddenError(STRONG_SIGN_IN_MESSAGE, STRONG_SIGN_IN_CODE);
  }
}
