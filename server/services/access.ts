import { and, eq, isNull, sql } from "drizzle-orm";
import { assertNotLastAdmin } from "@/lib/access";
import {
  type AccessScope,
  accessScopeFromSession,
  requireOrgPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { listActiveAdminIds } from "@/lib/admins";
import { db } from "@/lib/db";
import {
  invitations,
  projectMembers,
  projects,
  sessions,
  users,
} from "@/lib/db/schema";
import { sessionsHeldBy } from "@/lib/session-guard";
import type { ActionResponse } from "@/lib/types";
import { uuidSchema } from "@/lib/validation";
import { requireStrongOrgPermissionIn } from "@/server/services/database-actor";
import {
  type PeopleOutcome,
  refusedPeople,
  respondPeople,
} from "@/server/services/people-outcome";

// The Project access tab of /admin/users: every project plus each user's
// project memberships (which projects each user is a member of). User rows
// (name, role, last active, banned) come from listUsers, which the page
// already fetches, so they aren't read twice.
export type AccessMatrix = {
  projects: { id: string; key: string; name: string }[];
  memberships: Record<string, string[]>;
};

export async function getAccessMatrixFor(
  scope: AccessScope
): Promise<AccessMatrix> {
  requireOrgPermissionIn(scope, { audit: ["read"] });
  const [projectRows, memberRows] = await Promise.all([
    db
      .select({ id: projects.id, key: projects.key, name: projects.name })
      .from(projects)
      .orderBy(projects.key),
    db
      .select({
        userId: projectMembers.userId,
        projectId: projectMembers.projectId,
      })
      .from(projectMembers),
  ]);
  const memberships: AccessMatrix["memberships"] = {};
  for (const m of memberRows) {
    const byUser = memberships[m.userId] ?? [];
    byUser.push(m.projectId);
    memberships[m.userId] = byUser;
  }
  return { projects: projectRows, memberships };
}

export async function getAccessMatrix(): Promise<AccessMatrix> {
  return getAccessMatrixFor(await accessScopeFromSession());
}

// Remove a leaver's access in one step: ban (blocks every sign-in path, via the
// admin plugin's session hook), drop their sessions and the impersonations they
// hold, memberships and pending invitations. The user row stays so issues and history keep their author.
export async function offboardUserFor(
  scope: AccessScope,
  userId: string,
  via?: WriteVia
): Promise<PeopleOutcome<{ user: string; memberships: number }>> {
  await requireStrongOrgPermissionIn(
    scope,
    { user: ["offboard"] },
    via,
    "write"
  );
  if (!uuidSchema.safeParse(userId).success) {
    return refusedPeople("unknownUser");
  }
  if (userId === scope.userId) return refusedPeople("cannotOffboardSelf");
  if (!assertNotLastAdmin(await listActiveAdminIds(), userId, null)) {
    return refusedPeople("cannotOffboardLastAdmin");
  }
  const [target] = await db
    .select({ email: users.email, name: users.name })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!target) return refusedPeople("unknownUser");

  const removed = await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({
        banned: true,
        banReason: "offboarded",
        banExpires: null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));
    await tx.delete(sessions).where(sessionsHeldBy(userId));
    const memberships = await tx
      .delete(projectMembers)
      .where(eq(projectMembers.userId, userId))
      .returning({ projectId: projectMembers.projectId });
    await tx
      .delete(invitations)
      .where(
        and(
          eq(sql`lower(${invitations.email})`, target.email.toLowerCase()),
          isNull(invitations.acceptedAt)
        )
      );
    return memberships.length;
  });

  await recordActivity({
    actorId: scope.userId,
    action: "user.offboarded",
    entityType: "access",
    entityId: userId,
    data: {
      user: target.name,
      memberships: removed,
      ...viaActivityData(via),
    },
  });
  return { ok: true, user: target.name, memberships: removed };
}

export async function offboardUser(userId: string): Promise<ActionResponse> {
  return respondPeople(
    await offboardUserFor(await accessScopeFromSession(), userId),
    "offboarded",
    "access"
  );
}
