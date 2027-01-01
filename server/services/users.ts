import { randomBytes } from "node:crypto";
import {
  and,
  count,
  countDistinct,
  eq,
  inArray,
  isNull,
  max,
} from "drizzle-orm";
import { assertNotLastAdmin } from "@/lib/access";
import {
  type AccessScope,
  accessScopeFromSession,
  requireOrgPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { userNameOf } from "@/lib/activity-names";
import { viaActivityData } from "@/lib/activity-via";
import { listActiveAdminIds } from "@/lib/admins";
import { assignableUsersWhere, ORG_WIDE_ASSIGNEE_ROLES } from "@/lib/assignees";
import {
  removeStoredUpload,
  uploadStorageKeysOfUser,
} from "@/lib/assistant/file-store";
import { ALLOWED_EMAIL_DOMAIN, auth, isAllowedEmail } from "@/lib/auth";
import {
  projectScope,
  requireOrgPermission,
  requireProjectPermission,
  requireProjectUser,
} from "@/lib/authz";
import { db } from "@/lib/db";
import {
  invitations,
  projectMembers,
  sessions,
  twoFactors,
  users as userTable,
} from "@/lib/db/schema";
import { sendInvitationEmail } from "@/lib/email/send";
import { isOrgRole, normalizeOrgRole, type OrgRole } from "@/lib/permissions";
import {
  endImpersonationsBy,
  mayImpersonate,
  sessionsHeldBy,
} from "@/lib/session-guard";
import type { ActionResponse, UserRef } from "@/lib/types";
import { activeStatus } from "@/lib/user-display";
import { getLocale } from "@/server/context";
import { badRequest } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";
import { requireStrongOrgPermissionIn } from "@/server/services/database-actor";
import {
  type PeopleOutcome,
  refusalMessage,
  refusedPeople,
  respondPeople,
} from "@/server/services/people-outcome";

const INVITE_EXPIRES_HOURS = 48;

/**
 * Returns true when there is at least one user in the database. Used by the
 * /setup page to decide whether the initial-user form should be shown.
 */
export async function hasAnyUser(): Promise<boolean> {
  const [row] = await db.select({ value: count() }).from(userTable);
  return (row?.value ?? 0) > 0;
}

/**
 * Bootstrap action: create the very first user without an invitation. Refuses
 * if any user already exists (so the endpoint is harmless after setup).
 */
export async function createInitialUser(input: {
  name: string;
  email: string;
  password: string;
}): Promise<ActionResponse> {
  const t = await getServerTranslator("actionErrors");

  if (await hasAnyUser()) {
    return { success: false, message: t("setupAlreadyDone") };
  }

  const email = input.email.trim().toLowerCase();
  const name = input.name.trim();

  if (!email || !name) {
    return { success: false, message: t("nameAndEmailRequired") };
  }
  if (!isAllowedEmail(email)) {
    return {
      success: false,
      message: t("domainNotAllowed", { domain: ALLOWED_EMAIL_DOMAIN }),
    };
  }

  const ctx = await auth.$context;

  if (input.password.length < ctx.password.config.minPasswordLength) {
    return {
      success: false,
      message: t("passwordTooShort", {
        min: ctx.password.config.minPasswordLength,
      }),
    };
  }
  if (input.password.length > ctx.password.config.maxPasswordLength) {
    return {
      success: false,
      message: t("passwordTooLong", {
        max: ctx.password.config.maxPasswordLength,
      }),
    };
  }

  const hash = await ctx.password.hash(input.password);

  // The bootstrap user owns Menara — promote to admin so they can manage
  // users/servers. Subsequent users get their role from their invitation.
  const created = await ctx.internalAdapter.createUser(
    {
      name,
      email,
      emailVerified: true,
      image: null,
      role: "admin",
    },
    { method: "email-password" }
  );

  // better-auth's createUser + linkAccount don't share a transaction. If the
  // credential link fails, roll the user back so we don't leave an account that
  // can never sign in (and that would block re-running setup).
  try {
    await ctx.internalAdapter.linkAccount({
      userId: created.id,
      accountId: created.id,
      providerId: "credential",
      password: hash,
    });
  } catch (err) {
    await ctx.internalAdapter.deleteUser(created.id).catch(() => {});
    throw err;
  }

  await recordActivity({
    actorId: created.id,
    action: "user.initialAdminCreated",
    entityType: "access",
    entityId: created.id,
    // created.name: the user-create hook may have made the name unique.
    data: { user: created.name, email, role: "admin" },
  });

  return { success: true, message: t("accountCreated") };
}

export type AssignableUserRow = UserRef & {
  email: string;
  status: { emoji: string | null; text: string | null } | null;
};

const assignableColumns = {
  id: userTable.id,
  name: userTable.name,
  image: userTable.image,
  email: userTable.email,
  statusEmoji: userTable.statusEmoji,
  statusText: userTable.statusText,
  statusExpiresAt: userTable.statusExpiresAt,
};

function toAssignableUser({
  statusEmoji,
  statusText,
  statusExpiresAt,
  ...u
}: {
  id: string;
  name: string;
  image: string | null;
  email: string;
  statusEmoji: string | null;
  statusText: string | null;
  statusExpiresAt: Date | null;
}): AssignableUserRow {
  const s = activeStatus({ statusEmoji, statusText, statusExpiresAt });
  return { ...u, status: s ? { emoji: s.emoji, text: s.text } : null };
}

/**
 * Minimal user list for a project's assignment pickers — id + name of
 * non-banned users who can work on it: org admin/infra, or a member of the
 * project. Needs read access to the project.
 */
export async function listAssignableUsers(
  projectId: string
): Promise<AssignableUserRow[]> {
  await requireProjectPermission({ projectId }, { project: ["read"] });
  const rows = await db
    .select(assignableColumns)
    .from(userTable)
    .where(assignableUsersWhere(eq(projectMembers.projectId, projectId)))
    .orderBy(userTable.name);
  return rows.map(toAssignableUser);
}

/**
 * An assignee on the global issues list: who it is and where they may be
 * assigned. `projectIds` is null for org admin/infra (every project), otherwise
 * their memberships among the projects the caller can see.
 */
export type CrossProjectAssignableUser = AssignableUserRow & {
  projectIds: string[] | null;
};

/**
 * The cross-project variant for the global issues list, which has no single
 * project in scope: org admin/infra, or a member of any project the caller can
 * see. Deliberately never wider than that, so the picker can't enumerate users
 * or memberships from projects the caller can't reach. Staff sees no project,
 * yet the admin/infra branch does not depend on the caller's projects, so it
 * is refused outright rather than handed every admin's name and email.
 */
export async function listAssignableUsersAcrossProjects(): Promise<
  CrossProjectAssignableUser[]
> {
  await requireProjectUser();
  const scope = await projectScope(projectMembers.projectId);
  const rows = await db
    .select({ ...assignableColumns, role: userTable.role })
    .from(userTable)
    .where(assignableUsersWhere(scope))
    .orderBy(userTable.name);
  const memberships =
    rows.length === 0
      ? []
      : await db
          .select({
            userId: projectMembers.userId,
            projectId: projectMembers.projectId,
          })
          .from(projectMembers)
          .where(
            and(
              inArray(
                projectMembers.userId,
                rows.map((r) => r.id)
              ),
              scope
            )
          );
  const byUser = new Map<string, string[]>();
  for (const m of memberships) {
    byUser.set(m.userId, [...(byUser.get(m.userId) ?? []), m.projectId]);
  }
  return rows.map(({ role, ...row }) => ({
    ...toAssignableUser(row),
    projectIds: ORG_WIDE_ASSIGNEE_ROLES.includes(role)
      ? null
      : (byUser.get(row.id) ?? []),
  }));
}

export async function listUsersFor(scope: AccessScope) {
  requireOrgPermissionIn(scope, { user: ["list"] });
  // Last-active is derived from the most recent session touch per user
  // (better-auth bumps sessions.updatedAt on activity/refresh); users with no
  // session yet come back null ("never signed in"). projectCount counts
  // explicit memberships (admin/infra reach every project without one). Both
  // LEFT JOINs fan out rows, so MAX and COUNT(DISTINCT) keep the aggregates
  // exact in one query; GROUP BY the users PK lets Postgres carry the other
  // user columns without listing each.
  return db
    .select({
      id: userTable.id,
      name: userTable.name,
      email: userTable.email,
      emailVerified: userTable.emailVerified,
      image: userTable.image,
      title: userTable.title,
      role: userTable.role,
      banned: userTable.banned,
      twoFactorEnabled: userTable.twoFactorEnabled,
      jiraAccountId: userTable.jiraAccountId,
      createdAt: userTable.createdAt,
      lastActiveAt: max(sessions.updatedAt),
      projectCount: countDistinct(projectMembers.projectId),
    })
    .from(userTable)
    .leftJoin(sessions, eq(sessions.userId, userTable.id))
    .leftJoin(projectMembers, eq(projectMembers.userId, userTable.id))
    .groupBy(userTable.id)
    .orderBy(userTable.name);
}

export async function listUsers() {
  return listUsersFor(await accessScopeFromSession());
}

export type UserListRow = Awaited<ReturnType<typeof listUsers>>[number];

/**
 * The pending invitations (a strong read: an agent reads them under its
 * strong-read grant). The columns are listed so the invitation's token, which
 * lets its holder accept it, never leaves the server, for the UI or an agent.
 */
export async function listPendingInvitationsFor(
  scope: AccessScope,
  via?: WriteVia
) {
  await requireStrongOrgPermissionIn(scope, { user: ["invite"] }, via, "read");
  // Include expired invitations too — admins should be able to see them and
  // either resend or revoke. The UI flags expired rows with a badge.
  return db
    .select({
      id: invitations.id,
      email: invitations.email,
      name: invitations.name,
      role: invitations.role,
      invitedById: invitations.invitedById,
      expiresAt: invitations.expiresAt,
      createdAt: invitations.createdAt,
    })
    .from(invitations)
    .where(isNull(invitations.acceptedAt))
    .orderBy(invitations.createdAt);
}

export async function listPendingInvitations() {
  return listPendingInvitationsFor(await accessScopeFromSession());
}

/** The signed-in person's name, as an invitation email names its sender. */
async function inviterNameOf(userId: string): Promise<string> {
  return (await userNameOf(userId)) ?? "";
}

/** The email an invitation sends: a failure leaves the invitation stored. */
async function sendInvitation(
  inviterId: string,
  invitation: { email: string; name: string; token: string }
): Promise<boolean> {
  const baseUrl = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
  // Inherit the inviter's current locale so the recipient lands on the same
  // language they were invited in.
  const locale = getLocale();
  try {
    await sendInvitationEmail(invitation.email, {
      recipientName: invitation.name,
      inviterName: await inviterNameOf(inviterId),
      inviteUrl: `${baseUrl}/${locale}/accept-invite/${invitation.token}`,
      expiresInHours: INVITE_EXPIRES_HOURS,
    });
    return true;
  } catch (err) {
    console.error("Failed to send invitation email:", err);
    return false;
  }
}

export async function inviteUserFor(
  scope: AccessScope,
  input: { email: string; name: string; role: string },
  via?: WriteVia
): Promise<PeopleOutcome<{ email: string; role: OrgRole }>> {
  await requireStrongOrgPermissionIn(scope, { user: ["invite"] }, via, "write");

  // The invite must name one of the ORG_ROLES; an unknown string is refused
  // rather than quietly turned into the `staff` floor.
  if (!isOrgRole(input.role)) return refusedPeople("invalidInput");
  const role: OrgRole = input.role;

  const email = input.email.trim().toLowerCase();
  const name = input.name.trim();

  if (!email || !name) return refusedPeople("nameAndEmailRequired");
  if (!isAllowedEmail(email)) {
    return refusedPeople("domainNotAllowed", { domain: ALLOWED_EMAIL_DOMAIN });
  }

  const existing = await db
    .select()
    .from(userTable)
    .where(eq(userTable.email, email))
    .limit(1);

  if (existing.length > 0) return refusedPeople("emailAlreadyRegistered");

  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(
    Date.now() + INVITE_EXPIRES_HOURS * 60 * 60 * 1000
  );

  // Replace any pending invite for this email atomically so a failure between
  // the delete and insert can't leave the user with no usable invitation.
  await db.transaction(async (tx) => {
    await tx
      .delete(invitations)
      .where(and(eq(invitations.email, email), isNull(invitations.acceptedAt)));
    await tx.insert(invitations).values({
      // id defaults to uuidv7() in DB
      email,
      name,
      role,
      token,
      invitedById: scope.userId,
      expiresAt,
    });
  });

  if (!(await sendInvitation(scope.userId, { email, name, token }))) {
    return refusedPeople("emailSendFailed");
  }

  await recordActivity({
    actorId: scope.userId,
    action: "user.invited",
    entityType: "access",
    data: { email, role, ...viaActivityData(via) },
  });

  return { ok: true, email, role };
}

export async function inviteUser(input: {
  email: string;
  name: string;
  role: string;
}): Promise<ActionResponse> {
  return respondPeople(
    await inviteUserFor(await accessScopeFromSession(), input),
    "emailSent"
  );
}

export async function updateUserRoleFor(
  scope: AccessScope,
  input: { userId: string; role: string },
  via?: WriteVia
): Promise<PeopleOutcome<{ from: string; to: OrgRole }>> {
  await requireStrongOrgPermissionIn(
    scope,
    { user: ["set-role"] },
    via,
    "write"
  );

  if (scope.userId === input.userId) {
    return refusedPeople("cannotChangeOwnRole");
  }

  // Only the org roles (lib/permissions ORG_ROLES) are assignable.
  // An unrecognised string is rejected outright instead of being silently
  // rewritten, so a bad client can't quietly change a role.
  if (!isOrgRole(input.role)) return refusedPeople("invalidInput");
  const role: OrgRole = input.role;

  if (!assertNotLastAdmin(await listActiveAdminIds(), input.userId, role)) {
    return refusedPeople("cannotRemoveLastAdmin");
  }
  const [before] = await db
    .select({ role: userTable.role, name: userTable.name })
    .from(userTable)
    .where(eq(userTable.id, input.userId))
    .limit(1);

  // Direct Drizzle update: the admin plugin's `setRole` API only accepts its
  // built-in role names in TypeScript types, but our roles are custom.
  // Updating our own users table avoids that mismatch and is what `setRole`
  // does internally anyway.
  const result = await db.transaction(async (tx) => {
    const updated = await tx
      .update(userTable)
      .set({ role, updatedAt: new Date() })
      .where(eq(userTable.id, input.userId))
      .returning({ id: userTable.id });
    if (!mayImpersonate(role)) await endImpersonationsBy(tx, input.userId);
    return updated;
  });

  if (result.length === 0) return refusedPeople("errorGeneric");

  await recordActivity({
    actorId: scope.userId,
    action: "user.roleChanged",
    entityType: "access",
    entityId: input.userId,
    data: {
      user: before?.name ?? "?",
      from: before?.role ?? "?",
      to: role,
      ...viaActivityData(via),
    },
  });

  return { ok: true, from: before?.role ?? "?", to: role };
}

export async function updateUserRole(input: {
  userId: string;
  role: string;
}): Promise<ActionResponse> {
  return respondPeople(
    await updateUserRoleFor(await accessScopeFromSession(), input),
    "roleUpdated"
  );
}

// Admin recovery for a user who lost their authenticator: remove the TOTP
// secret and backup codes, clear the flag and drop their sessions, so the next
// sign-in is a fresh one. A user without two-factor is left alone and nothing
// is logged.
export async function resetTwoFactor(userId: string): Promise<void> {
  const session = await requireOrgPermission({ user: ["update"] });
  if (session.user.id === userId) {
    const t = await getServerTranslator("actionErrors");
    badRequest(t("cannotResetOwnTwoFactor"), "cannotResetOwnTwoFactor");
  }
  const [target] = await db
    .select({
      name: userTable.name,
      twoFactorEnabled: userTable.twoFactorEnabled,
    })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .limit(1);
  if (!target?.twoFactorEnabled) return;

  await db.transaction(async (tx) => {
    await tx.delete(twoFactors).where(eq(twoFactors.userId, userId));
    await tx
      .update(userTable)
      .set({ twoFactorEnabled: false, updatedAt: new Date() })
      .where(eq(userTable.id, userId));
    await tx.delete(sessions).where(sessionsHeldBy(userId));
  });

  await recordActivity({
    actorId: session.user.id,
    action: "auth.two_factor_reset",
    entityType: "access",
    entityId: userId,
    data: { target: target.name },
  });
}

/**
 * Deletes the user; their assistant uploads' rows go with them (ON DELETE
 * CASCADE), so the stored objects' keys are read first and the objects
 * removed after the delete. One that cannot be removed is logged, never
 * failing the delete (removeStoredUpload).
 */
async function deleteUserWithUploads(
  ctx: Awaited<typeof auth.$context>,
  userId: string
): Promise<void> {
  const keys = await uploadStorageKeysOfUser(userId);
  await ctx.internalAdapter.deleteUser(userId);
  await Promise.all(keys.map(removeStoredUpload));
}

export async function deleteUserFor(
  scope: AccessScope,
  userId: string,
  via?: WriteVia
): Promise<PeopleOutcome> {
  await requireStrongOrgPermissionIn(scope, { user: ["delete"] }, via, "write");

  if (scope.userId === userId) return refusedPeople("cannotDeleteSelf");

  // Snapshot the name before the row is gone, for the activity feed.
  const [target] = await db
    .select({ name: userTable.name, email: userTable.email })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .limit(1);
  if (!target) return refusedPeople("unknownUser");

  const ctx = await auth.$context;
  await deleteUserWithUploads(ctx, userId);

  await recordActivity({
    actorId: scope.userId,
    action: "user.deleted",
    entityType: "access",
    entityId: userId,
    data: { user: target.name, email: target.email, ...viaActivityData(via) },
  });

  return { ok: true };
}

export async function deleteUser(userId: string): Promise<ActionResponse> {
  return respondPeople(
    await deleteUserFor(await accessScopeFromSession(), userId),
    "userDeleted"
  );
}

export async function revokeInvitationFor(
  scope: AccessScope,
  invitationId: string,
  via?: WriteVia
): Promise<PeopleOutcome<{ revoked: number }>> {
  await requireStrongOrgPermissionIn(scope, { user: ["invite"] }, via, "write");
  const removed = await db
    .delete(invitations)
    .where(eq(invitations.id, invitationId))
    .returning({ id: invitations.id, email: invitations.email });
  await recordRevoked(scope.userId, removed, via);
  return { ok: true, revoked: removed.length };
}

async function recordRevoked(
  actorId: string,
  removed: { id: string; email: string }[],
  via: WriteVia | undefined
): Promise<void> {
  for (const inv of removed) {
    await recordActivity({
      actorId,
      action: "user.invitationRevoked",
      entityType: "access",
      entityId: inv.id,
      data: { email: inv.email, ...viaActivityData(via) },
    });
  }
}

export async function revokeInvitation(
  invitationId: string
): Promise<ActionResponse> {
  return respondPeople(
    await revokeInvitationFor(await accessScopeFromSession(), invitationId),
    "invitationRevoked"
  );
}

export async function resendInvitationFor(
  scope: AccessScope,
  invitationId: string,
  via?: WriteVia
): Promise<PeopleOutcome<{ email: string }>> {
  await requireStrongOrgPermissionIn(scope, { user: ["invite"] }, via, "write");

  const [inv] = await db
    .select()
    .from(invitations)
    .where(eq(invitations.id, invitationId))
    .limit(1);

  if (!inv || inv.acceptedAt) return refusedPeople("invitationInvalid");

  const existing = await db
    .select({ id: userTable.id })
    .from(userTable)
    .where(eq(userTable.email, inv.email))
    .limit(1);

  if (existing.length > 0) return refusedPeople("emailAlreadyRegistered");

  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(
    Date.now() + INVITE_EXPIRES_HOURS * 60 * 60 * 1000
  );

  await db
    .update(invitations)
    .set({ token, expiresAt })
    .where(eq(invitations.id, invitationId));

  if (
    !(await sendInvitation(scope.userId, {
      email: inv.email,
      name: inv.name,
      token,
    }))
  ) {
    return refusedPeople("emailSendFailed");
  }

  await recordActivity({
    actorId: scope.userId,
    action: "user.invitationResent",
    entityType: "access",
    entityId: inv.id,
    data: { email: inv.email, ...viaActivityData(via) },
  });

  return { ok: true, email: inv.email };
}

export async function resendInvitation(
  invitationId: string
): Promise<ActionResponse> {
  return respondPeople(
    await resendInvitationFor(await accessScopeFromSession(), invitationId),
    "emailSent"
  );
}

export type BulkUsersResult =
  | {
      success: true;
      deleted: number;
      skippedSelf: boolean;
      failed: { id: string; message: string }[];
    }
  | { success: false; message: string };

/**
 * Bulk-delete users. Skips the caller's own account (UI prevents selecting
 * self, but enforce on the server too — a tampered client could still POST
 * its own ID). Partial success is allowed: one failure doesn't block the
 * rest, matching the bulk-servers behavior.
 */
export async function bulkDeleteUsersFor(
  scope: AccessScope,
  ids: string[],
  via?: WriteVia
): Promise<
  PeopleOutcome<{ deleted: number; skippedSelf: boolean; failedIds: string[] }>
> {
  await requireStrongOrgPermissionIn(scope, { user: ["delete"] }, via, "write");

  const targets = ids.filter((id) => id !== scope.userId);
  const skippedSelf = targets.length !== ids.length;

  if (targets.length === 0) {
    return { ok: true, deleted: 0, skippedSelf, failedIds: [] };
  }

  // Snapshot names before the rows are gone, for the activity feed.
  const names = new Map(
    (
      await db
        .select({
          id: userTable.id,
          name: userTable.name,
          email: userTable.email,
        })
        .from(userTable)
        .where(inArray(userTable.id, targets))
    ).map((u) => [u.id, u])
  );

  const ctx = await auth.$context;
  let deleted = 0;
  const failedIds: string[] = [];
  for (const id of targets) {
    try {
      await deleteUserWithUploads(ctx, id);
      deleted += 1;
      const target = names.get(id);
      if (target) {
        await recordActivity({
          actorId: scope.userId,
          action: "user.deleted",
          entityType: "access",
          entityId: id,
          data: {
            user: target.name,
            email: target.email,
            ...viaActivityData(via),
          },
        });
      }
    } catch (error) {
      console.error(`Failed to delete user ${id}:`, error);
      failedIds.push(id);
    }
  }
  return { ok: true, deleted, skippedSelf, failedIds };
}

export async function bulkDeleteUsers(ids: string[]): Promise<BulkUsersResult> {
  const outcome = await bulkDeleteUsersFor(await accessScopeFromSession(), ids);
  if (!outcome.ok) {
    return { success: false, message: await refusalMessage(outcome) };
  }
  const t = await getServerTranslator("actionErrors");
  return {
    success: true,
    deleted: outcome.deleted,
    skippedSelf: outcome.skippedSelf,
    failed: outcome.failedIds.map((id) => ({ id, message: t("errorGeneric") })),
  };
}

export type BulkInvitationsResult =
  { success: true; revoked: number } | { success: false; message: string };

export async function bulkRevokeInvitationsFor(
  scope: AccessScope,
  ids: string[],
  via?: WriteVia
): Promise<PeopleOutcome<{ revoked: number }>> {
  await requireStrongOrgPermissionIn(scope, { user: ["invite"] }, via, "write");
  if (ids.length === 0) return { ok: true, revoked: 0 };
  try {
    const result = await db
      .delete(invitations)
      .where(inArray(invitations.id, ids))
      .returning({ id: invitations.id, email: invitations.email });
    await recordRevoked(scope.userId, result, via);
    return { ok: true, revoked: result.length };
  } catch (error) {
    console.error("Failed to bulk-revoke invitations:", error);
    return refusedPeople("errorGeneric");
  }
}

export async function bulkRevokeInvitations(
  ids: string[]
): Promise<BulkInvitationsResult> {
  const outcome = await bulkRevokeInvitationsFor(
    await accessScopeFromSession(),
    ids
  );
  return outcome.ok
    ? { success: true, revoked: outcome.revoked }
    : { success: false, message: await refusalMessage(outcome) };
}

/**
 * Verify an invitation token and return the invitation if it is still valid.
 * Used by the accept-invite page (no auth required).
 */
export async function getInvitationByToken(token: string) {
  const now = new Date();
  const [row] = await db
    .select()
    .from(invitations)
    .where(eq(invitations.token, token))
    .limit(1);

  if (!row) return null;
  if (row.acceptedAt) return null;
  if (row.expiresAt < now) return null;
  return row;
}

export async function acceptInvitation(input: {
  token: string;
  password: string;
}): Promise<ActionResponse> {
  const t = await getServerTranslator("actionErrors");

  const inv = await getInvitationByToken(input.token);
  if (!inv) {
    return { success: false, message: t("invitationInvalid") };
  }

  if (!isAllowedEmail(inv.email)) {
    return {
      success: false,
      message: t("domainNotAllowed", { domain: ALLOWED_EMAIL_DOMAIN }),
    };
  }

  const ctx = await auth.$context;

  if (input.password.length < ctx.password.config.minPasswordLength) {
    return {
      success: false,
      message: t("passwordTooShort", {
        min: ctx.password.config.minPasswordLength,
      }),
    };
  }
  if (input.password.length > ctx.password.config.maxPasswordLength) {
    return {
      success: false,
      message: t("passwordTooLong", {
        max: ctx.password.config.maxPasswordLength,
      }),
    };
  }

  const existing = await ctx.internalAdapter.findUserByEmail(inv.email);
  if (existing?.user) {
    return { success: false, message: t("emailAlreadyRegistered") };
  }

  const hash = await ctx.password.hash(input.password);

  // Promote per the invitation's stored role. Validate against known roles
  // in case the row was tampered with directly in the DB.
  const role: OrgRole = normalizeOrgRole(inv.role);

  const created = await ctx.internalAdapter.createUser(
    {
      name: inv.name,
      email: inv.email,
      emailVerified: true,
      image: null,
      role,
    },
    { method: "email-password" }
  );

  // createUser + linkAccount aren't transactional in better-auth; if the
  // credential link fails, roll the user back so the invite can be retried
  // instead of being stuck on a half-created, unusable account.
  try {
    await ctx.internalAdapter.linkAccount({
      userId: created.id,
      accountId: created.id,
      providerId: "credential",
      password: hash,
    });
  } catch (err) {
    await ctx.internalAdapter.deleteUser(created.id).catch(() => {});
    throw err;
  }

  await db
    .update(invitations)
    .set({ acceptedAt: new Date() })
    .where(eq(invitations.id, inv.id));

  // The new user's own row; never the invite token or the password.
  await recordActivity({
    actorId: created.id,
    action: "user.invitationAccepted",
    entityType: "access",
    entityId: created.id,
    data: {
      user: created.name,
      email: inv.email,
      role,
      invitationId: inv.id,
      inviter: await userNameOf(inv.invitedById),
    },
  });

  return { success: true, message: t("accountCreated") };
}
