import {
  type AccessScope,
  decideOrgAccess,
  ForbiddenError,
  type ProjectTarget,
  requireAnyProjectPermissionIn,
  requireProjectPermissionIn,
  scopeGrantRole,
} from "@/lib/access-scope";
import type { WriteVia } from "@/lib/activity";
import {
  consumedApproval,
  verifiedStrongReadGrant,
} from "@/lib/approvals/consumed";
import {
  assertStrongSession,
  orgGrantAllows,
  orgGrantRole,
  requireAnyProjectPermission,
  requireOrgGrant,
  requireOrgPermission,
  requireProjectPermission,
} from "@/lib/authz";
import {
  canOrg,
  canOrgAccess,
  canOrgAccessTarget,
  type OrgPermissions,
  type ProjectPermissions,
  type ProjectRole,
  requiresStrongSignIn,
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
// the same ones on the scope. The environment cores (environments.ts,
// environment-teardown.ts, -domains, -storage, -assistant-db and
// db-client-access.ts) also check org rights and the strong sign-in through
// the acting user's `org` checks: a session's sign-in, or for a scope the
// approval its call consumed (approvedScopeActor).

/**
 * The org-level checks a project action makes on top of its statement, as
 * lib/authz makes them on a session: for a scope, a consumed approval
 * decided with a strong sign-in is its strong sign-in.
 */
export type OrgChecks = {
  /** orgGrantAllows: the role allows it, strong-only rights on a strong sign-in. */
  allows(perms: OrgPermissions): boolean;
  /** requireOrgGrant: 403, or the coded strong-sign-in 403. */
  require(perms: OrgPermissions): void;
  /** requireOrgPermission (the engineer grant counts). */
  requirePermission(perms: OrgPermissions): Promise<void>;
  /** assertStrongSession. */
  requireStrong(): void;
};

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
  /** Org rights and the strong sign-in, checked as for a session. */
  org: OrgChecks;
  /**
   * The call consumed an approval, which stands in for the typed confirms
   * the UI asks for (a teardown's name). Never true for a session.
   */
  approved: boolean;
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
    org: {
      allows: (perms) => orgGrantAllows(session, perms),
      require: (perms) => requireOrgGrant(session, perms),
      requirePermission: async (perms) => {
        await requireOrgPermission(perms);
      },
      requireStrong: () => assertStrongSession(session),
    },
    approved: false,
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

const weakSignIn = () =>
  new ForbiddenError(STRONG_SIGN_IN_MESSAGE, STRONG_SIGN_IN_CODE);

/** A scope's org checks; `strong` when its approval stands for the sign-in. */
function scopeOrgChecks(scope: AccessScope, strong: boolean): OrgChecks {
  return {
    allows: (perms) =>
      canOrg(scope.orgRole, perms) && (strong || !requiresStrongSignIn(perms)),
    require: (perms) => {
      if (!canOrg(scope.orgRole, perms)) throw new ForbiddenError();
      if (requiresStrongSignIn(perms) && !strong) throw weakSignIn();
    },
    requirePermission: async (perms) =>
      decideOrgAccess(scope.orgRole, perms, strong),
    requireStrong: () => {
      if (!strong) throw weakSignIn();
    },
  };
}

/** What the approval a scope's call consumed stands in for. */
type ScopeApproval = { approved: boolean; strong: boolean };

/**
 * A scope (an agent's). Without `approval` never a strong sign-in; with a
 * strong one (approvedScopeActor) its grant role and org checks are those
 * of a strong sign-in.
 */
export function scopeActor(
  scope: AccessScope,
  via?: WriteVia,
  approval: ScopeApproval = { approved: false, strong: false }
): DatabaseActor {
  const user = (access: { role: ProjectRole; projectId: string }) => ({
    userId: scope.userId,
    orgRole: scope.orgRole,
    ...access,
    grantRole: approval.strong ? scope.orgRole : scopeGrantRole(scope),
    org: scopeOrgChecks(scope, approval.strong),
    approved: approval.approved,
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
 * The approval a scope's call consumed, verified against the store: the
 * person's own row, consumed moments ago for exactly this call's action and
 * input (lib/approvals/consumed). The runner hands the proof to the core
 * (ActionContext.approval → WriteVia.approvalId + approvalProof); an id
 * without its proof, or a proof the store does not confirm, is no approval.
 */
export async function verifiedApproval(
  scope: AccessScope,
  via: WriteVia | undefined
): Promise<{ strong: boolean } | null> {
  if (!via?.approvalId || !via.approvalProof) return null;
  return consumedApproval(
    { id: via.approvalId, ...via.approvalProof },
    scope.userId
  );
}

/**
 * A scope's actor for a call that may stand on its approval: a verified
 * one is the typed confirm the UI asks for and, when it was decided with a
 * strong sign-in, the strong sign-in.
 */
export async function approvedScopeActor(
  scope: AccessScope,
  via: WriteVia | undefined
): Promise<DatabaseActor> {
  const approval = await verifiedApproval(scope, via);
  return scopeActor(scope, via, {
    approved: approval !== null,
    strong: approval?.strong ?? false,
  });
}

/**
 * A scope's (an agent's) call of a strong-only org action (a force-unlock,
 * a release delete): the org role must allow it, and the strong sign-in the
 * UI demands is the strong approval the call consumed, verified against the
 * store as approvedScopeActor does. Anything else is refused as a weak
 * sign-in.
 */
export async function requireApprovedOrgPermissionIn(
  scope: AccessScope,
  perms: OrgPermissions,
  via: WriteVia | undefined
): Promise<void> {
  if (!canOrgAccess(scope.orgRole, perms)) throw new ForbiddenError();
  if (!(await verifiedApproval(scope, via))?.strong) throw weakSignIn();
}

/**
 * Whether the call stands on a strong sign-in for a strong org right: a UI
 * call (no `via`) on its session's sign-in (AccessScope.strongSignIn); an
 * agent's write on the strong one-shot approval it consumed (verified as
 * verifiedApproval does); an agent's read on its binding's active
 * strong-read grant (verified against the store: the person's own, for this
 * channel and MCP client or Assistant conversation). A grant never stands
 * for a write, an approval never for a read.
 */
async function signedInStrongly(
  scope: AccessScope,
  via: WriteVia | undefined,
  mode: "read" | "write"
): Promise<boolean> {
  if (!via) return scope.strongSignIn === true;
  if (mode === "write") {
    return (await verifiedApproval(scope, via))?.strong === true;
  }
  if (!via.strongReadGrant) return false;
  return verifiedStrongReadGrant(via.strongReadGrant.proof, {
    userId: scope.userId,
    channel: via.channel,
    bindingKey: via.channel === "mcp" ? via.clientId : via.conversationId,
  });
}

/**
 * The strong seam of the scope-taking cores (batch 12b): requireOrgPermissionIn's
 * check, where the strong sign-in a strong-only org right needs is the
 * session's for a UI call, the consumed strong approval for an agent's
 * write (`mode: "write"`), and the active strong-read grant for an agent's
 * read (`mode: "read"`). The plain 403 when the role lacks the right, the
 * coded strong-sign-in 403 when only the strength is missing.
 */
export async function requireStrongOrgPermissionIn(
  scope: AccessScope,
  perms: OrgPermissions,
  via: WriteVia | undefined,
  mode: "read" | "write"
): Promise<void> {
  return requireStrongTargetIn(scope, perms, false, via, mode);
}

/**
 * assertStrongSession for a scope-taking core, where the UI asks for a
 * strong sign-in without a strong org right (a variable import): the same
 * strength the strong seam reads, by `via` and `mode`. The coded
 * strong-sign-in 403 when it is missing.
 */
export async function requireStrongSignInIn(
  scope: AccessScope,
  via: WriteVia | undefined,
  mode: "read" | "write"
): Promise<void> {
  if (!(await signedInStrongly(scope, via, mode))) throw weakSignIn();
}

/**
 * requireStrongOrgPermissionIn for one target: a restricted one (an
 * infra-only server, the instance backup bucket) takes the org role alone,
 * without the engineer grant (lib/permissions#canOrgAccessTarget).
 */
export async function requireStrongTargetIn(
  scope: AccessScope,
  perms: OrgPermissions,
  infraOnly: boolean,
  via: WriteVia | undefined,
  mode: "read" | "write"
): Promise<void> {
  if (!canOrgAccessTarget(scope.orgRole, perms, infraOnly)) {
    throw new ForbiddenError();
  }
  if (!requiresStrongSignIn(perms)) return;
  if (!(await signedInStrongly(scope, via, mode))) throw weakSignIn();
}

/**
 * lib/authz#orgGrantAllows for a scope-taking core: the job role holds
 * `perms` (the engineer grant does not count) and, for a strong-only right,
 * the call stands on a strong sign-in as the strong seam reads it (by `via`
 * and `mode`). Never throws: for a branch the UI takes only when allowed.
 */
export async function orgGrantAllowsIn(
  scope: AccessScope,
  perms: OrgPermissions,
  via: WriteVia | undefined,
  mode: "read" | "write"
): Promise<boolean> {
  if (!canOrg(scope.orgRole, perms)) return false;
  return !requiresStrongSignIn(perms) || signedInStrongly(scope, via, mode);
}

/**
 * lib/authz#orgGrantRole for a scope-taking core: the job role when the
 * call stands on a strong sign-in (the session's for a UI call, the strong
 * approval or strong-read grant for an agent's, by `mode`), else none.
 */
export async function orgGrantRoleIn(
  scope: AccessScope,
  via: WriteVia | undefined,
  mode: "read" | "write"
): Promise<AccessScope["orgRole"] | null> {
  return (await signedInStrongly(scope, via, mode)) ? scope.orgRole : null;
}
