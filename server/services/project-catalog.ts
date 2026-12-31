import { and, asc, count, eq, isNotNull, notExists, or } from "drizzle-orm";
import {
  type AccessScope,
  accessScopeFromSession,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { changedFields } from "@/lib/activity-diff";
import { bestEffort, joinNames } from "@/lib/activity-names";
import { viaActivityData } from "@/lib/activity-via";
import { requireSession } from "@/lib/auth-session";
import {
  ForbiddenError,
  getProjectRole,
  projectIdsWhere,
  projectScope,
} from "@/lib/authz";
import { ensureProjectConversation } from "@/lib/chat/store";
import { db } from "@/lib/db";
import { one } from "@/lib/db/one";
import {
  type Environment,
  type EnvironmentOwner,
  type EnvironmentSummaryWithOwner,
  environmentServices,
  environments,
  environmentVariables,
  issues,
  type Project,
  projectGroups,
  projectMembers,
  projects,
  releases,
  servers,
  users,
} from "@/lib/db/schema";
import { pgErrorCode } from "@/lib/domains/errors";
import { drainLegacyConnections } from "@/lib/environment-storage";
import { OWNER_COLUMNS } from "@/lib/environments";
import { canCreateProject } from "@/lib/permissions";
import { isProjectReleasable } from "@/lib/releases/repository";
import { holdEnvironmentExclusive } from "@/lib/teardown/guard";
import type { ActionResponse } from "@/lib/types";
import {
  projectMetaInputSchema,
  projectMetaUpdateSchema,
} from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";
import { requireStrongOrgPermissionIn } from "@/server/services/database-actor";

/** All logical projects, name-ordered. Used by the environment-form picker. */
export async function listProjects(): Promise<Project[]> {
  await requireSession();
  try {
    return await db
      .select()
      .from(projects)
      .where(await projectScope(projects.id))
      .orderBy(asc(projects.name));
  } catch (error) {
    console.error("Failed to list projects:", error);
    return [];
  }
}

export type ProjectWithEnvironments = Project & {
  environments: EnvironmentSummaryWithOwner[];
};

// The relational query loads each environment's `db` service so list views get
// the engine + database name inline, plus its owner. Flattening it here keeps
// every consumer on the same `EnvironmentSummaryWithOwner` shape instead of
// walking `services` themselves.
const WITH_DB_SERVICE = {
  environments: {
    with: { services: true, owner: { columns: OWNER_COLUMNS } },
  },
} as const;

type EnvironmentWithServiceRows = Environment & {
  services: { role: string; dbType: unknown; dbName: string | null }[];
  owner: EnvironmentOwner | null;
};

function flattenDbSummary(row: {
  environments: EnvironmentWithServiceRows[];
}): { environments: EnvironmentSummaryWithOwner[] } {
  return {
    ...row,
    environments: row.environments.map(({ services, ...env }) => {
      const dbSvc = services.find((s) => s.role === "db");
      return {
        ...env,
        dbType: (dbSvc?.dbType ??
          null) as EnvironmentSummaryWithOwner["dbType"],
        dbName: dbSvc?.dbName ?? null,
      };
    }),
  };
}

/**
 * Every project with its deployments nested, for the grouped projects grid and
 * the header switcher. Projects with no environments are included (empty array).
 */
export async function listProjectsWithEnvironments(): Promise<
  ProjectWithEnvironments[]
> {
  await requireSession();
  try {
    const rows = await db.query.projects.findMany({
      where: { id: await projectIdsWhere() },
      with: WITH_DB_SERVICE,
      orderBy: { name: "asc" },
    });
    return rows.map((row) => ({
      ...row,
      ...flattenDbSummary(row as never),
    })) as ProjectWithEnvironments[];
  } catch (error) {
    console.error("Failed to list projects with environments:", error);
    return [];
  }
}

export async function getProject(id: string): Promise<Project | undefined> {
  await requireSession();
  if (!(await getProjectRole({ projectId: id }))) return undefined;
  const [row] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, id))
    .limit(1);
  return row;
}

/** A single project with its environments — used by the issues page. */
export async function getProjectWithEnvironments(
  id: string
): Promise<ProjectWithEnvironments | undefined> {
  await requireSession();
  if (!(await getProjectRole({ projectId: id }))) return undefined;
  const row = await db.query.projects.findFirst({
    where: { id },
    with: WITH_DB_SERVICE,
  });
  if (!row) return undefined;
  return {
    ...row,
    ...flattenDbSummary(row as never),
  } as ProjectWithEnvironments;
}

/**
 * Resolve a project by its human `key` (e.g. "CMEM"), with environments — the
 * project-overview page is routed by key for readable, shareable URLs. Key is
 * matched case-insensitively and stored uppercase.
 */
export async function getProjectByKeyWithEnvironments(
  key: string
): Promise<(ProjectWithEnvironments & { releasable: boolean }) | undefined> {
  await requireSession();
  const row = await db.query.projects.findFirst({
    where: { key: key.toUpperCase() },
    with: WITH_DB_SERVICE,
  });
  if (!row || !(await getProjectRole({ projectId: row.id }))) return undefined;
  return {
    ...(row as unknown as ProjectWithEnvironments),
    ...flattenDbSummary(row as never),
    releasable: await isProjectReleasable(row.id),
  };
}

export async function addProject(
  data: unknown
): Promise<ActionResponse<Project>> {
  return addProjectFor(await accessScopeFromSession(), data);
}

/**
 * addProject for an explicit scope (the agent actions): the rule is the
 * UI's, admins and every job role that holds the engineer set create
 * projects, and the creator becomes a member.
 */
export async function addProjectFor(
  scope: AccessScope,
  data: unknown,
  via?: WriteVia
): Promise<ActionResponse<Project>> {
  if (!canCreateProject(scope.orgRole)) {
    throw new ForbiddenError();
  }
  const parsed = projectMetaInputSchema.safeParse(data);
  if (!parsed.success) {
    return { success: false, message: "Invalid project data" };
  }
  try {
    // The creator always becomes a member, in the same transaction: it lists
    // them on the project, and it is what makes the project visible to an
    // engineer.
    const created = await db.transaction(async (tx) => {
      const project = one(
        await tx.insert(projects).values(parsed.data).returning(),
        "project"
      );
      await tx
        .insert(projectMembers)
        .values({ projectId: project.id, userId: scope.userId });
      await ensureProjectConversation(tx, project.id);
      return project;
    });
    // The membership is logged like one added on the Members tab.
    await recordActivity({
      actorId: scope.userId,
      action: "member.added",
      entityType: "member",
      entityId: scope.userId,
      data: {
        user: await userNameOf(scope.userId),
        project: created.name,
        ...viaActivityData(via),
      },
    });
    await recordActivity({
      actorId: scope.userId,
      action: "project.created",
      entityType: "project",
      entityId: created.id,
      data: {
        project: created.name,
        key: created.key,
        group: await groupNameOf(created.groupId),
        ...viaActivityData(via),
      },
    });
    return { success: true, data: created };
  } catch (error) {
    // Unique violation on `key` (pg 23505) → surface a friendly message.
    if (pgErrorCode(error) === "23505") {
      return { success: false, message: "keyTaken" };
    }
    // Foreign-key violation on the group: it does not exist (or was just
    // deleted).
    if (isMissingGroup(error)) await refuseGroupNotFound();
    console.error("Failed to create project:", error);
    return { success: false, message: "Failed to create project" };
  }
}

export async function editProject(
  id: string,
  data: unknown
): Promise<ActionResponse<Project>> {
  return editProjectFor(await accessScopeFromSession(), id, data);
}

/**
 * editProject for an explicit scope (the agent actions). Setting or clearing
 * the default server is a strong-only org right (server:manage): the UI's
 * strong sign-in, or an agent's strong approval.
 */
export async function editProjectFor(
  scope: AccessScope,
  id: string,
  data: unknown,
  via?: WriteVia
): Promise<ActionResponse<Project>> {
  await requireProjectPermissionIn(
    scope,
    { projectId: id },
    { environment: ["update"] }
  );
  const parsed = projectMetaUpdateSchema.safeParse(data);
  if (!parsed.success) {
    return { success: false, message: "Invalid project data" };
  }
  // The default server is where engineers may place this project's
  // environments even when it is restricted, so only server:manage sets or
  // clears it.
  if (parsed.data.defaultServerId !== undefined) {
    await requireDefaultServerRight(scope, via);
  }
  const changesDefaultServer = parsed.data.defaultServerId !== undefined;
  const sendsGroup = parsed.data.groupId !== undefined;
  try {
    const [before] = await db
      .select({
        name: projects.name,
        key: projects.key,
        description: projects.description,
        defaultServerId: projects.defaultServerId,
        groupId: projects.groupId,
      })
      .from(projects)
      .where(eq(projects.id, id))
      .limit(1);
    // Anyone who may edit the project assigns it an existing group (managing
    // groups is admin-only); the form may resend the unchanged group.
    const changesGroup =
      sendsGroup && (parsed.data.groupId ?? null) !== (before?.groupId ?? null);
    const [updated] = await db
      .update(projects)
      .set({ ...parsed.data, updatedAt: new Date() })
      .where(eq(projects.id, id))
      .returning();
    if (!updated) {
      return { success: false, message: "Project not found" };
    }
    if (
      changesDefaultServer &&
      before?.defaultServerId !== updated.defaultServerId
    ) {
      await recordDefaultServerChange(scope.userId, updated, via);
    }
    if (changesGroup) await recordGroupChange(scope.userId, updated, via);
    await recordProjectEdit(scope.userId, before, parsed.data, updated, via);
    return { success: true, data: updated };
  } catch (error) {
    if (pgErrorCode(error) === "23505") {
      return { success: false, message: "keyTaken" };
    }
    // Foreign-key violation: the group or the default server does not exist.
    if (isMissingGroup(error)) await refuseGroupNotFound();
    if (pgErrorCode(error) === "23503") {
      return { success: false, message: "serverNotFound" };
    }
    console.error(`Failed to update project ${id}:`, error);
    return { success: false, message: "Failed to update project" };
  }
}

/**
 * The right to set or clear a project's default server: server:manage, strong
 * only. A role without it gets the coded `defaultServerForbidden`; a role with
 * it and no strong sign-in (or approval) gets the strong sign-in refusal.
 */
async function requireDefaultServerRight(
  scope: AccessScope,
  via: WriteVia | undefined
): Promise<void> {
  try {
    await requireStrongOrgPermissionIn(
      scope,
      { server: ["manage"] },
      via,
      "write"
    );
  } catch (error) {
    if (error instanceof ForbiddenError && error.code === undefined) {
      const t = await getServerTranslator("actionErrors");
      throw new ForbiddenError(
        t("defaultServerForbidden"),
        "defaultServerForbidden"
      );
    }
    throw error;
  }
}

/** A person's display name for the activity ("?" = unknown). */
async function userNameOf(userId: string): Promise<string> {
  const [row] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.name ?? "?";
}

async function refuseGroupNotFound(): Promise<never> {
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(404, "groupNotFound", t("groupNotFound"));
}

// A foreign-key violation on projects.group_id. The constraint name comes
// from postgres.js (drizzle wraps the driver error in `cause`).
function isMissingGroup(error: unknown): boolean {
  const e = error as {
    constraint_name?: string;
    cause?: { constraint_name?: string };
  };
  return (
    pgErrorCode(error) === "23503" &&
    (e?.constraint_name ?? e?.cause?.constraint_name) ===
      "projects_group_id_fkey"
  );
}

/** A group's name for the activity ("" = none or unreadable). */
const groupNameOf = (groupId: string | null) =>
  groupId
    ? bestEffort(async () => {
        const [group] = await db
          .select({ name: projectGroups.name })
          .from(projectGroups)
          .where(eq(projectGroups.id, groupId))
          .limit(1);
        return group?.name ?? "";
      }, "")
    : Promise.resolve("");

/**
 * The activity entry for a changed name, key or description. The group and the
 * default server have their own entries, so an edit that changes only those
 * writes none. Name and key show before → after (a new key renames the
 * project's issue keys); the description never leaves the database.
 */
async function recordProjectEdit(
  actorId: string,
  before: { name: string; key: string; description: string | null } | undefined,
  sent: { name?: string; key?: string; description?: string | null },
  project: Project,
  via: WriteVia | undefined
): Promise<void> {
  if (!before) return;
  // "" and null are both an empty description.
  const text = (value: string | null | undefined) => value || null;
  const diff = changedFields(
    {
      name: before.name,
      key: before.key,
      description: text(before.description),
    },
    {
      name: sent.name,
      key: sent.key,
      description:
        sent.description === undefined ? undefined : text(sent.description),
    },
    { show: ["name", "key"], secret: ["description"] }
  );
  if (!diff.changed) return;
  await recordActivity({
    actorId,
    action: "project.edited",
    entityType: "project",
    entityId: project.id,
    data: { project: project.name, ...diff, ...viaActivityData(via) },
  });
}

/** The activity entry for a project's new group (`group: ""` = none). */
async function recordGroupChange(
  actorId: string,
  project: Project,
  via: WriteVia | undefined
): Promise<void> {
  const [group] = project.groupId
    ? await db
        .select({ name: projectGroups.name })
        .from(projectGroups)
        .where(eq(projectGroups.id, project.groupId))
        .limit(1)
    : [];
  await recordActivity({
    actorId,
    action: "project.groupChanged",
    entityType: "project",
    entityId: project.id,
    data: {
      project: project.name,
      group: group?.name ?? "",
      ...viaActivityData(via),
    },
  });
}

/** The activity entry for a new (or cleared, `server: ""`) default server. */
async function recordDefaultServerChange(
  actorId: string,
  project: Project,
  via: WriteVia | undefined
): Promise<void> {
  const [server] = project.defaultServerId
    ? await db
        .select({ name: servers.name })
        .from(servers)
        .where(eq(servers.id, project.defaultServerId))
        .limit(1)
    : [];
  await recordActivity({
    actorId,
    action: "project.defaultServerChanged",
    entityType: "project",
    entityId: project.id,
    data: {
      project: project.name,
      server: server?.name ?? "",
      ...viaActivityData(via),
    },
  });
}

class DeleteRefused extends Error {}

/** Whether the caller may delete escrowed variables with the project (an admin: integration:manage). */
async function mayConfirmEscrowedDeletion(
  scope: AccessScope,
  via: WriteVia | undefined
): Promise<boolean> {
  try {
    await requireStrongOrgPermissionIn(
      scope,
      { integration: ["manage"] },
      via,
      "write"
    );
    return true;
  } catch (error) {
    if (error instanceof ForbiddenError) return false;
    throw error;
  }
}

/**
 * Delete a project. Cascades to its environments (their runs and variables)
 * and to its issues — the caller must confirm this destructive action first.
 * Escrowed variables exist nowhere else, so while any environment of the
 * project has one the delete is refused (409) unless an admin with org
 * integration:manage passes `confirmEscrowedDeletion`. The delete itself
 * re-checks escrow, so a variable escrowed after the check still blocks it.
 * Each environment that loses variables is recorded in the activity feed with
 * their names and count, never their values.
 * Releases are never cascaded (their files live in Garage, and the foreign
 * key is RESTRICT): while the project has any, the delete is refused (409
 * `projectHasReleases`) for everyone until they are deleted on its Releases
 * page.
 * While any environment of the project records an Assistant read-only
 * database login, the delete is refused (409 `projectHasAssistantDbLogins`)
 * for everyone: the cascade would leave the login on the database server
 * with nothing tracking it. Turning the access off drops it first. The DB
 * client's full and data logins likewise (409 `projectHasDbClientLogins`). The
 * delete holds every environment's lock exclusively (as a Menara-only
 * environment delete does), so an enable in flight finishes first, and its
 * WHERE re-checks for a recorded login.
 * Each environment's old s3_connections rows are drained in the same
 * transaction (drainLegacyConnections), so the cascade leaves no
 * unassigned connection with its secret behind.
 */
export async function removeProject(
  id: string,
  options: { confirmEscrowedDeletion?: boolean } = {}
): Promise<ActionResponse> {
  return removeProjectFor(await accessScopeFromSession(), id, options);
}

/**
 * removeProject for an explicit scope (the agent actions): project:delete and
 * integration:manage are strong-only org rights, so an agent's call stands on
 * its strong approval, as the UI's on a strong sign-in.
 */
export async function removeProjectFor(
  scope: AccessScope,
  id: string,
  {
    confirmEscrowedDeletion = false,
  }: { confirmEscrowedDeletion?: boolean } = {},
  via?: WriteVia
): Promise<ActionResponse> {
  await requireStrongOrgPermissionIn(
    scope,
    { project: ["delete"] },
    via,
    "write"
  );
  const refuse = async (
    code:
      | "projectHasReleases"
      | "projectHasEscrowedVariables"
      | "projectHasAssistantDbLogins"
      | "projectHasDbClientLogins"
  ): Promise<never> => {
    const t = await getServerTranslator("actionErrors");
    throw new CodedHTTPException(409, code, t(code));
  };
  const [release] = await db
    .select({ id: releases.id })
    .from(releases)
    .where(eq(releases.projectId, id))
    .limit(1);
  if (release) await refuse("projectHasReleases");

  const withLogin = (
    ...columns: (
      | typeof environmentServices.assistantDbLogin
      | typeof environmentServices.dbClientLogin
      | typeof environmentServices.dbClientDataLogin
    )[]
  ) =>
    db
      .select({ id: environmentServices.id })
      .from(environmentServices)
      .innerJoin(
        environments,
        eq(environments.id, environmentServices.environmentId)
      )
      .where(
        and(
          eq(environments.projectId, id),
          or(...columns.map((column) => isNotNull(column)))
        )
      );
  const dbClientLogins = [
    environmentServices.dbClientLogin,
    environmentServices.dbClientDataLogin,
  ];
  const [login] = await withLogin(environmentServices.assistantDbLogin).limit(
    1
  );
  if (login) await refuse("projectHasAssistantDbLogins");
  // The DB client's logins likewise: turning its access off drops them.
  const [dbClientLogin] = await withLogin(...dbClientLogins).limit(1);
  if (dbClientLogin) await refuse("projectHasDbClientLogins");

  const variables = await db
    .select({
      environmentId: environments.id,
      environment: environments.name,
      name: environmentVariables.name,
      escrow: environmentVariables.escrow,
    })
    .from(environmentVariables)
    .innerJoin(
      environments,
      eq(environments.id, environmentVariables.environmentId)
    )
    .where(eq(environments.projectId, id))
    .orderBy(asc(environments.name), asc(environmentVariables.name));
  const confirmed =
    confirmEscrowedDeletion && (await mayConfirmEscrowedDeletion(scope, via));
  if (!confirmed && variables.some((v) => v.escrow)) {
    await refuse("projectHasEscrowedVariables");
  }

  const escrowed = () =>
    db
      .select({ id: environmentVariables.id })
      .from(environmentVariables)
      .innerJoin(
        environments,
        eq(environments.id, environmentVariables.environmentId)
      )
      .where(
        and(
          eq(environments.projectId, id),
          eq(environmentVariables.escrow, true)
        )
      );

  // Environment names and the issue count for the activity row: they are gone
  // after the cascade. Best-effort; the row's name and key come from the delete.
  const counts = await bestEffort(async () => {
    const envs = await db
      .select({ name: environments.name })
      .from(environments)
      .where(eq(environments.projectId, id))
      .orderBy(asc(environments.name));
    const [issueTotal] = await db
      .select({ total: count() })
      .from(issues)
      .where(eq(issues.projectId, id));
    return {
      environmentCount: envs.length,
      environments: joinNames(envs.map((e) => e.name)),
      issueCount: issueTotal?.total ?? 0,
    };
  }, null);

  let deleted: { id: string; name: string; key: string } | undefined;
  try {
    deleted = await db.transaction(async (tx) => {
      // In id order, so two deletes never wait on each other's locks.
      const owned = await tx
        .select({ id: environments.id })
        .from(environments)
        .where(eq(environments.projectId, id))
        .orderBy(asc(environments.id));
      for (const environment of owned) {
        await holdEnvironmentExclusive(tx, environment.id);
      }
      // Before the cascade: the old connections' FK would only null
      // environment_id, leaving unassigned rows with their secrets.
      for (const environment of owned) {
        await drainLegacyConnections(tx, environment.id);
      }
      const [row] = await tx
        .delete(projects)
        .where(
          and(
            eq(projects.id, id),
            notExists(withLogin(environmentServices.assistantDbLogin)),
            notExists(withLogin(...dbClientLogins)),
            confirmed ? undefined : notExists(escrowed())
          )
        )
        .returning({ id: projects.id, name: projects.name, key: projects.key });
      // Refused (see below): undo the drains too.
      if (!row) throw new DeleteRefused();
      return row;
    });
  } catch (error) {
    if (!(error instanceof DeleteRefused)) {
      // restrict_violation: a release was made since the check. Releases hold
      // the only ON DELETE RESTRICT foreign key a project delete can reach.
      if (pgErrorCode(error) === "23001") await refuse("projectHasReleases");
      console.error(`Failed to delete project ${id}:`, error);
      return { success: false, message: "Failed to delete project" };
    }
  }
  // Nothing deleted: a login is recorded, a variable was escrowed since the
  // check, or the project is gone.
  if (!deleted) {
    const [recorded] = await withLogin(
      environmentServices.assistantDbLogin
    ).limit(1);
    if (recorded) await refuse("projectHasAssistantDbLogins");
    const [recordedDbClient] = await withLogin(...dbClientLogins).limit(1);
    if (recordedDbClient) await refuse("projectHasDbClientLogins");
    if (!confirmed && variables.length > 0) {
      await refuse("projectHasEscrowedVariables");
    }
    return { success: false, message: "Project not found" };
  }
  await recordActivity({
    actorId: scope.userId,
    action: "project.deleted",
    entityType: "project",
    entityId: id,
    data: {
      projectId: deleted.id,
      project: deleted.name,
      key: deleted.key,
      ...counts,
      ...(confirmed &&
        variables.some((v) => v.escrow) && {
          confirmEscrowedDeletion: "true",
        }),
      ...viaActivityData(via),
    },
  });
  const byEnvironment = new Map<
    string,
    { environment: string; names: string[] }
  >();
  for (const v of variables) {
    const entry = byEnvironment.get(v.environmentId) ?? {
      environment: v.environment,
      names: [],
    };
    entry.names.push(v.name);
    byEnvironment.set(v.environmentId, entry);
  }
  for (const [environmentId, { environment, names }] of byEnvironment) {
    await recordActivity({
      actorId: scope.userId,
      action: "environment.deletedWithVariables",
      entityType: "environment",
      entityId: environmentId,
      data: {
        environment,
        count: names.length,
        names: names.join(", "),
        ...viaActivityData(via),
      },
    });
  }
  return { success: true };
}
