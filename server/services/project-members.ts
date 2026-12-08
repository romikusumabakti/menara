import { and, eq, inArray } from "drizzle-orm";
import {
  type AccessScope,
  accessScopeFromSession,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { MEMBERSHIP_VISIBLE_ROLES } from "@/lib/assignees";
import { db } from "@/lib/db";
import { projectMembers, projects, users as userTable } from "@/lib/db/schema";
import { normalizeOrgRole, type OrgRole } from "@/lib/permissions";
import type { ActionResponse } from "@/lib/types";
import { uuidSchema } from "@/lib/validation";
import { getServerTranslator } from "@/server/i18n";

// A membership carries no role: it lists the person on the project, and what
// they may do there comes from their global role, shown as `orgRole`.
export type ProjectMemberRow = {
  userId: string;
  name: string;
  image: string | null;
  email: string;
  orgRole: OrgRole;
};

// Managing membership needs member:manage on the project (engineer, or an
// admin/infra org role).
export async function listProjectMembers(
  projectId: string
): Promise<ProjectMemberRow[]> {
  return listProjectMembersFor(await accessScopeFromSession(), projectId);
}

/**
 * listProjectMembers for an explicit scope (the assistant worker has no
 * session): the Members page, so member:manage (404 when the project is
 * invisible, 403 without the right).
 */
export async function listProjectMembersFor(
  scope: AccessScope,
  projectId: string
): Promise<ProjectMemberRow[]> {
  await requireProjectPermissionIn(
    scope,
    { projectId },
    { member: ["manage"] }
  );
  const rows = await db
    .select({
      userId: projectMembers.userId,
      name: userTable.name,
      image: userTable.image,
      email: userTable.email,
      role: userTable.role,
    })
    .from(projectMembers)
    .innerJoin(userTable, eq(userTable.id, projectMembers.userId))
    .where(eq(projectMembers.projectId, projectId))
    .orderBy(userTable.name);
  return rows.map(({ role, ...row }) => ({
    ...row,
    orgRole: normalizeOrgRole(role),
  }));
}

// Everyone who could be added to the project: every non-banned user except
// staff (a membership gives them nothing), by name. Exact role match, as in
// lib/assignees: a junk or legacy role string floors to staff and matches
// nothing. The picker drops current members itself. Membership is how an
// engineer or QA gains a project, so this list deliberately reaches beyond the
// project's current members (unlike listAssignableUsers).
export async function listMemberCandidates(
  projectId: string
): Promise<MemberCandidate[]> {
  return listMemberCandidatesFor(await accessScopeFromSession(), projectId);
}

export type MemberCandidate = {
  id: string;
  name: string;
  email: string;
  image: string | null;
};

export async function listMemberCandidatesFor(
  scope: AccessScope,
  projectId: string
): Promise<MemberCandidate[]> {
  await requireProjectPermissionIn(
    scope,
    { projectId },
    { member: ["manage"] }
  );
  return db
    .select({
      id: userTable.id,
      name: userTable.name,
      email: userTable.email,
      image: userTable.image,
    })
    .from(userTable)
    .where(
      and(
        eq(userTable.banned, false),
        inArray(userTable.role, MEMBERSHIP_VISIBLE_ROLES)
      )
    )
    .orderBy(userTable.name);
}

// Snapshot the user + project display names for the activity feed so it reads
// without joins even after a membership row changes.
async function memberNames(projectId: string, userId: string) {
  const [[u], [p]] = await Promise.all([
    db
      .select({ name: userTable.name })
      .from(userTable)
      .where(eq(userTable.id, userId))
      .limit(1),
    db
      .select({ name: projects.name })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1),
  ]);
  return { user: u?.name ?? "?", project: p?.name ?? "?" };
}

/** What the member cores answer: done, or why not (an actionErrors key). */
export type MemberOutcome =
  | { ok: true }
  | { ok: false; error: "invalidInput" | "errorGeneric" };

type MemberInput = { projectId: string; userId: string };

/** How the UI words an outcome (projectMembers namespace). */
async function respondMember(
  outcome: MemberOutcome,
  success: "addedSuccess" | "removedSuccess"
): Promise<ActionResponse> {
  const t = await getServerTranslator("projectMembers");
  if (outcome.ok) return { success: true, message: t(success) };
  return {
    success: false,
    message: t(
      outcome.error === "invalidInput" ? "errorInvalidInput" : "errorAddFailed"
    ),
  };
}

export async function addProjectMember(
  input: MemberInput
): Promise<ActionResponse> {
  return respondMember(
    await addProjectMemberFor(await accessScopeFromSession(), input),
    "addedSuccess"
  );
}

export async function addProjectMemberFor(
  scope: AccessScope,
  input: MemberInput,
  via?: WriteVia
): Promise<MemberOutcome> {
  await requireProjectPermissionIn(
    scope,
    { projectId: input.projectId },
    { member: ["manage"] }
  );
  if (
    !uuidSchema.safeParse(input.projectId).success ||
    !uuidSchema.safeParse(input.userId).success
  ) {
    return { ok: false, error: "invalidInput" };
  }
  let inserted: { userId: string }[];
  try {
    // Idempotent: re-adding an existing member is a no-op on the
    // (project_id, user_id) primary key, not an error.
    inserted = await db
      .insert(projectMembers)
      .values({ projectId: input.projectId, userId: input.userId })
      .onConflictDoNothing()
      .returning({ userId: projectMembers.userId });
  } catch {
    return { ok: false, error: "errorGeneric" };
  }
  // Only a row that was really added is logged.
  if (inserted.length > 0) {
    await recordActivity({
      actorId: scope.userId,
      action: "member.added",
      entityType: "member",
      entityId: input.userId,
      data: {
        ...(await memberNames(input.projectId, input.userId)),
        ...viaActivityData(via),
      },
    });
  }
  return { ok: true };
}

export async function removeProjectMember(
  input: MemberInput
): Promise<ActionResponse> {
  return respondMember(
    await removeProjectMemberFor(await accessScopeFromSession(), input),
    "removedSuccess"
  );
}

export async function removeProjectMemberFor(
  scope: AccessScope,
  input: MemberInput,
  via?: WriteVia
): Promise<MemberOutcome> {
  await requireProjectPermissionIn(
    scope,
    { projectId: input.projectId },
    { member: ["manage"] }
  );
  // Capture names before the row is gone.
  const names = await memberNames(input.projectId, input.userId);
  await db
    .delete(projectMembers)
    .where(
      and(
        eq(projectMembers.projectId, input.projectId),
        eq(projectMembers.userId, input.userId)
      )
    );
  await recordActivity({
    actorId: scope.userId,
    action: "member.removed",
    entityType: "member",
    entityId: input.userId,
    data: { ...names, ...viaActivityData(via) },
  });
  return { ok: true };
}
