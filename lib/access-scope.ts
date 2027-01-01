import { type AnyColumn, eq, inArray, type SQL, sql } from "drizzle-orm";
import { EmptyFilter } from "drizzle-orm/relations";
import { HTTPException } from "hono/http-exception";
import { requireSession } from "@/lib/auth-session";
import { db } from "@/lib/db";
import {
  environments,
  issues,
  projectMembers,
  projects,
} from "@/lib/db/schema";
import {
  canAnyProject,
  canOrgAccess,
  canProject,
  effectiveProjectRole,
  normalizeOrgRole,
  type OrgPermissions,
  type OrgRole,
  type ProjectPermissions,
  type ProjectRole,
  requiresStrongSignIn,
  seesAllProjects,
} from "@/lib/permissions";
import {
  isStrongSignIn,
  STRONG_SIGN_IN_CODE,
  STRONG_SIGN_IN_MESSAGE,
} from "@/lib/sign-in-method";
import { uuidSchema } from "@/lib/validation";
import { requestCache } from "@/server/context";
import { notFound } from "@/server/errors";

// Who the caller is and which project roles they hold, as a value. Reads take
// one, so the same rules decide for a request (accessScopeFromSession) and for
// background code with no request session, such as the assistant worker
// (accessScopeForUser). lib/authz builds its session guards on these helpers;
// lib/permissions stays the table of what each role may do.
//
// Denials match lib/authz: a project you can't see doesn't exist (404); a
// visible project where the action is not permitted is a 403.

export type AccessScope = {
  userId: string;
  orgRole: OrgRole;
  /** The statement set held on each visible project; absent = invisible. */
  projectRoles: Record<string, ProjectRole>;
  /** True when the job role sees every project (list queries skip the filter). */
  seesAllProjects: boolean;
  /**
   * The request's session signed in strongly (a passkey, Microsoft, or a
   * password and TOTP): set only by accessScopeFromSession, for the UI
   * routes. An agent's scope never carries it (the strong seam in
   * server/services/database-actor reads its approval or grant instead).
   */
  strongSignIn?: boolean;
  /**
   * The request's session is an administrator acting as the user. Like
   * strongSignIn set only by accessScopeFromSession: undefined means there is
   * no session, as for an agent. Direct conversations of team chat open only
   * to `false` (lib/chat/access), so never test it with `!`.
   */
  isActingAs?: boolean;
};

export type ProjectAccess = {
  all: boolean;
  roles: Record<string, ProjectRole>;
};

/**
 * What an org-level decision reads: the job role alone. An AccessScope is
 * one; a page wrapper builds one from its session without project lookups.
 */
export type OrgScope = Pick<AccessScope, "orgRole">;

/** What a project-scoped check names: the project, or a row that belongs to one. */
export type ProjectTarget =
  { projectId: string } | { environmentId: string } | { issueId: string };

// An HTTPException, so the app's onError answers it with a 403. Kept as its own
// class so callers can still tell a denial apart from any other failure.
// `code`, when set, names the rule that refused (see server/errors#errorCode).
export class ForbiddenError extends HTTPException {
  constructor(
    message = "Forbidden",
    readonly code?: string
  ) {
    super(403, { message });
    this.name = "ForbiddenError";
  }
}

/** accessScopeForUser: the user has no row, or a ban is in force (no session either way). */
export class AccessScopeError extends Error {
  constructor(
    message: string,
    readonly reason: "not_found" | "banned"
  ) {
    super(message);
    this.name = "AccessScopeError";
  }
}

// Pure: combine the job role and the caller's memberships into the statement
// set per visible project. `all` is true when the role sees every project, so
// list queries can skip the filter.
export function resolveProjectAccess(
  orgRole: string | null | undefined,
  allProjectIds: string[],
  memberProjectIds: readonly string[]
): ProjectAccess {
  const all = seesAllProjects(orgRole);
  const memberSet = new Set(memberProjectIds);
  const roles: Record<string, ProjectRole> = {};
  const candidates = all ? allProjectIds : memberSet;
  for (const projectId of candidates) {
    const role = effectiveProjectRole(orgRole, memberSet.has(projectId));
    if (role) roles[projectId] = role;
  }
  return { all, roles };
}

/** Pure: the scope for a user (id, stored role) holding `access`. */
function scopeFromAccess(
  user: { id: string; role?: string | null },
  access: ProjectAccess
): AccessScope {
  return {
    userId: user.id,
    orgRole: normalizeOrgRole(user.role),
    projectRoles: access.roles,
    seesAllProjects: access.all,
  };
}

// The signed-in caller's project access, once per request.
export const getProjectAccess = requestCache(
  async (): Promise<ProjectAccess> => {
    const session = await requireSession();
    const [allProjects, memberships] = await Promise.all([
      db.select({ id: projects.id }).from(projects),
      db
        .select({ projectId: projectMembers.projectId })
        .from(projectMembers)
        .where(eq(projectMembers.userId, session.user.id)),
    ]);
    return resolveProjectAccess(
      session.user.role,
      allProjects.map((p) => p.id),
      memberships.map((m) => m.projectId)
    );
  }
);

/**
 * The signed-in caller's scope, with the strength of their sign-in and whether
 * it is somebody else acting as them; a 401 without a session.
 */
export async function accessScopeFromSession(): Promise<AccessScope> {
  const session = await requireSession();
  return {
    ...scopeFromAccess(session.user, await getProjectAccess()),
    strongSignIn: isStrongSignIn(session.session.signInMethod),
    isActingAs: Boolean(session.session.impersonatedBy),
  };
}

/** A ban without an expiry, or one that has not expired yet, is in force. */
export function isBanned(user: {
  banned: boolean | null;
  banExpires: Date | null;
}): boolean {
  if (!user.banned) return false;
  return user.banExpires === null || user.banExpires.getTime() > Date.now();
}

/**
 * The scope of a user by id, from their row and memberships: the rules of
 * accessScopeFromSession without a request. An unknown or banned user, who
 * could hold no session, is refused with AccessScopeError.
 */
export async function accessScopeForUser(userId: string): Promise<AccessScope> {
  const user = await db.query.users.findFirst({
    where: { id: userId },
    columns: { id: true, role: true, banned: true, banExpires: true },
  });
  if (!user) throw new AccessScopeError("User not found", "not_found");
  if (isBanned(user)) throw new AccessScopeError("User is banned", "banned");
  const [allProjects, memberships] = await Promise.all([
    db.query.projects.findMany({ columns: { id: true } }),
    db.query.projectMembers.findMany({
      where: { userId },
      columns: { projectId: true },
    }),
  ]);
  return scopeFromAccess(
    user,
    resolveProjectAccess(
      user.role,
      allProjects.map((p) => p.id),
      memberships.map((m) => m.projectId)
    )
  );
}

/**
 * accessScopeForUser of every user who could be signed in, by user id: one
 * query each for users, projects and memberships, not one per user.
 */
export async function accessScopesOfActiveUsers(): Promise<
  Map<string, AccessScope>
> {
  const [allUsers, allProjects, memberships] = await Promise.all([
    db.query.users.findMany({
      columns: { id: true, role: true, banned: true, banExpires: true },
    }),
    db.query.projects.findMany({ columns: { id: true } }),
    db.query.projectMembers.findMany({
      columns: { userId: true, projectId: true },
    }),
  ]);
  const projectIds = allProjects.map((p) => p.id);
  const memberOf = Map.groupBy(memberships, (m) => m.userId);
  return new Map(
    allUsers
      .filter((user) => !isBanned(user))
      .map((user) => [
        user.id,
        scopeFromAccess(
          user,
          resolveProjectAccess(
            user.role,
            projectIds,
            (memberOf.get(user.id) ?? []).map((m) => m.projectId)
          )
        ),
      ])
  );
}

/**
 * Whether a user can see a project right now, by the rules of the lists
 * (project membership, or a job role that sees every project). An unknown or
 * banned user sees none. For background code that acts on someone's behalf,
 * e.g. a notification re-checking its recipient.
 */
export async function canSeeProject(
  userId: string,
  projectId: string
): Promise<boolean> {
  const scope = await scopeOrNull(userId);
  return scope !== null && roleOn(scope, projectId) !== null;
}

/** Whether a user (not unknown, not banned) holds one of the job roles. */
export async function holdsOrgRole(
  userId: string,
  roles: readonly OrgRole[]
): Promise<boolean> {
  const scope = await scopeOrNull(userId);
  return scope !== null && roles.includes(scope.orgRole);
}

async function scopeOrNull(userId: string): Promise<AccessScope | null> {
  try {
    return await accessScopeForUser(userId);
  } catch (error) {
    if (error instanceof AccessScopeError) return null;
    throw error;
  }
}

/** The scope's role on a project; null = the project is invisible. */
export function roleOn(
  scope: AccessScope,
  projectId: string | null
): ProjectRole | null {
  return projectId ? (scope.projectRoles[projectId] ?? null) : null;
}

/** Does the scope grant `perms` on the project? An invisible project fails. */
export function can(
  scope: AccessScope,
  projectId: string,
  perms: ProjectPermissions
): boolean {
  return canProject(roleOn(scope, projectId), perms);
}

/** Does every project in the set grant `perms`? An invisible project fails. */
export function canAll(
  scope: AccessScope,
  projectIds: readonly string[],
  perms: ProjectPermissions
): boolean {
  return projectIds.every((id) => can(scope, id, perms));
}

/** The visible project ids, or "all" when the role sees every project. */
export function scopedProjectIds(scope: AccessScope): "all" | string[] {
  return scope.seesAllProjects ? "all" : Object.keys(scope.projectRoles);
}

// SQL-builder filter for any column holding a project id. Undefined = no filter
// (drizzle's and() drops it); an empty set becomes `false`, never `IN ()`.
export function scopedProjectFilter(
  scope: AccessScope,
  column: AnyColumn
): SQL | undefined {
  const ids = scopedProjectIds(scope);
  if (ids === "all") return undefined;
  if (ids.length === 0) return sql`false`;
  return inArray(column, ids);
}

// The same filter for drizzle's relational query API (RQB v2):
// `where: { projectId: scopedProjectIdsWhere(scope) }`. EmptyFilter = no filter
// (RQB throws on `undefined`, and skips a relation filter holding only
// EmptyFilter); `{ in: [] }` matches nothing.
export function scopedProjectIdsWhere(
  scope: AccessScope
): { in: string[] } | typeof EmptyFilter {
  const ids = scopedProjectIds(scope);
  return ids === "all" ? EmptyFilter : { in: ids };
}

const projectIdOfEnvironment = requestCache(async (environmentId: string) => {
  const [row] = await db
    .select({ projectId: environments.projectId })
    .from(environments)
    .where(eq(environments.id, environmentId))
    .limit(1);
  return row?.projectId ?? null;
});

const projectIdOfIssue = requestCache(async (issueId: string) => {
  const [row] = await db
    .select({ projectId: issues.projectId })
    .from(issues)
    .where(eq(issues.id, issueId))
    .limit(1);
  return row?.projectId ?? null;
});

// Ids often come straight from a URL; a non-uuid resolves to "not found"
// rather than a Postgres "invalid input syntax for type uuid" error.
export async function projectIdOf(
  target: ProjectTarget
): Promise<string | null> {
  if ("projectId" in target) {
    return uuidSchema.safeParse(target.projectId).success
      ? target.projectId
      : null;
  }
  if ("environmentId" in target) {
    return uuidSchema.safeParse(target.environmentId).success
      ? projectIdOfEnvironment(target.environmentId)
      : null;
  }
  return uuidSchema.safeParse(target.issueId).success
    ? projectIdOfIssue(target.issueId)
    : null;
}

/** The scope's role on the target's project; null = invisible or missing. */
export async function projectRoleIn(
  scope: AccessScope,
  target: ProjectTarget
): Promise<ProjectRole | null> {
  const projectId = await projectIdOf(target);
  return roleOn(scope, projectId);
}

/**
 * The one project decision: 404 when the project is missing or invisible,
 * 403 when `allowed` refuses the role. lib/authz's guards reach it through
 * the two require*In helpers below.
 */
function decideProjectAccess(
  projectId: string | null,
  role: ProjectRole | null,
  allowed: (role: ProjectRole) => boolean
): { role: ProjectRole; projectId: string } {
  if (!projectId || !role) notFound();
  if (!allowed(role)) throw new ForbiddenError();
  return { role, projectId };
}

// The project role decides. An environment's owner (environments.owner_id)
// is a label and gets no rights from it.
export async function requireProjectPermissionIn(
  scope: AccessScope,
  target: ProjectTarget,
  perms: ProjectPermissions
): Promise<{ role: ProjectRole; projectId: string }> {
  const projectId = await projectIdOf(target);
  return decideProjectAccess(projectId, roleOn(scope, projectId), (role) =>
    canProject(role, perms)
  );
}

// Like requireProjectPermissionIn, but one of several alternative requests is
// enough (e.g. a listing that backup or restore roles may both read).
export async function requireAnyProjectPermissionIn(
  scope: AccessScope,
  target: ProjectTarget,
  alternatives: ProjectPermissions[]
): Promise<{ role: ProjectRole; projectId: string }> {
  const projectId = await projectIdOf(target);
  return decideProjectAccess(projectId, roleOn(scope, projectId), (role) =>
    canAnyProject(role, alternatives)
  );
}

// All-or-nothing bulk guard: one project that is invisible or refuses `perms`
// is a 403 for the whole set (lib/authz#requireProjectPermissionForAll applies
// it to the session).
export function requireProjectPermissionForAllIn(
  scope: AccessScope,
  projectIds: readonly string[],
  perms: ProjectPermissions
): void {
  if (!canAll(scope, [...new Set(projectIds)], perms)) {
    throw new ForbiddenError();
  }
}

/**
 * The one org decision: the plain 403 when the job role (plus the engineer
 * grant, lib/permissions#canOrgAccess) lacks `perms`, the coded one when only
 * the sign-in is too weak for a strong-only action (permission first,
 * strength second). lib/authz#requireOrgPermission applies it to the session.
 */
export function decideOrgAccess(
  orgRole: string | null | undefined,
  perms: OrgPermissions,
  strongSignIn: boolean
): void {
  if (!canOrgAccess(orgRole, perms)) throw new ForbiddenError();
  if (requiresStrongSignIn(perms) && !strongSignIn) {
    throw new ForbiddenError(STRONG_SIGN_IN_MESSAGE, STRONG_SIGN_IN_CODE);
  }
}

// The org guard for a scope. A scope records no sign-in method (the worker
// acts with no session), so it never counts as strong: an action that needs
// a strong sign-in (terminal, files, management) is always refused. The org
// reads (server:read, audit:read, user:list) are weak-allowed and pass.
export function requireOrgPermissionIn(
  scope: OrgScope,
  perms: OrgPermissions
): void {
  decideOrgAccess(scope.orgRole, perms, false);
}

/**
 * The org grant role a scope carries into checks that honor the strong-only
 * `server:manage` override (lib/authz#orgGrantRole gives the session's role
 * only for a strong sign-in). A scope never counts as strong, so it carries
 * none: the Assistant never gets that override.
 */
export function scopeGrantRole(_scope: OrgScope): null {
  return null;
}
