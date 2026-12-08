import { eq } from "drizzle-orm";
import {
  type AccessScope,
  accessScopeFromSession,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { db } from "@/lib/db";
import { projects } from "@/lib/db/schema";
import {
  deleteProjectService,
  getComponentBranch,
  insertProjectService,
  loadProjectSources,
  type ProjectSource,
  upsertComponentBranch,
} from "@/lib/project-sources";
import { getService, isProjectService } from "@/lib/service-catalog";
import type { ActionResponse } from "@/lib/types";
import { CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";

// A project's sources are its services (project_services): the services its
// environments may deploy. Reading them is part of the Settings page, which
// needs environment:update; adding or removing a service is an
// environment:create decision, and a hand-set default branch is an
// environment:update one. Only these explicit actions reach the activity
// feed: the automatic add on target insert stays silent.

type SourceInput = { projectId: string; componentKey: string };

export async function listProjectSources(
  projectId: string
): Promise<ProjectSource[]> {
  return listProjectSourcesFor(await accessScopeFromSession(), projectId);
}

export async function listProjectSourcesFor(
  scope: AccessScope,
  projectId: string
): Promise<ProjectSource[]> {
  await requireProjectPermissionIn(
    scope,
    { projectId },
    { environment: ["update"] }
  );
  return loadProjectSources(projectId);
}

async function projectName(projectId: string): Promise<string> {
  const [row] = await db
    .select({ name: projects.name })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  return row?.name ?? "?";
}

/** 404 `componentNotFound` for a service that is not registered. */
async function requireService(componentKey: string): Promise<void> {
  if (await getService(componentKey)) return;
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(
    404,
    "componentNotFound",
    t("componentNotFound")
  );
}

export async function addProjectSource(
  input: SourceInput
): Promise<ActionResponse> {
  await addProjectSourceFor(await accessScopeFromSession(), input);
  const t = await getServerTranslator("projectSources");
  return { success: true, message: t("addedSuccess") };
}

/** Whether the service was really added (it may already be a source). */
export async function addProjectSourceFor(
  scope: AccessScope,
  input: SourceInput,
  via?: WriteVia
): Promise<{ added: boolean }> {
  await requireProjectPermissionIn(
    scope,
    { projectId: input.projectId },
    { environment: ["create"] }
  );
  await requireService(input.componentKey);
  // Only a row that was really added is logged.
  const added = await insertProjectService(input.projectId, input.componentKey);
  if (added) {
    await recordActivity({
      actorId: scope.userId,
      action: "project.sourceAdded",
      entityType: "project",
      entityId: input.projectId,
      data: {
        project: await projectName(input.projectId),
        service: input.componentKey,
        ...viaActivityData(via),
      },
    });
  }
  return { added };
}

export async function removeProjectSource(
  input: SourceInput
): Promise<ActionResponse> {
  await removeProjectSourceFor(await accessScopeFromSession(), input);
  const t = await getServerTranslator("projectSources");
  return { success: true, message: t("removedSuccess") };
}

/** 409 sourceInUse while a deploy target of the project uses the service. */
export async function removeProjectSourceFor(
  scope: AccessScope,
  input: SourceInput,
  via?: WriteVia
): Promise<{ removed: boolean }> {
  await requireProjectPermissionIn(
    scope,
    { projectId: input.projectId },
    { environment: ["create"] }
  );
  const outcome = await deleteProjectService(
    input.projectId,
    input.componentKey
  );
  if (outcome === "inUse") {
    const tErr = await getServerTranslator("actionErrors");
    throw new CodedHTTPException(409, "sourceInUse", tErr("sourceInUse"));
  }
  if (outcome === "deleted") {
    await recordActivity({
      actorId: scope.userId,
      action: "project.sourceRemoved",
      entityType: "project",
      entityId: input.projectId,
      data: {
        project: await projectName(input.projectId),
        service: input.componentKey,
        ...viaActivityData(via),
      },
    });
  }
  return { removed: outcome === "deleted" };
}

export async function setComponentBranch(
  input: SourceInput & { branch: string }
): Promise<ActionResponse> {
  await setComponentBranchFor(await accessScopeFromSession(), input);
  const t = await getServerTranslator("projectSources");
  return { success: true, message: t("branchSaved") };
}

export async function setComponentBranchFor(
  scope: AccessScope,
  input: SourceInput & { branch: string },
  via?: WriteVia
): Promise<{ changed: boolean }> {
  await requireProjectPermissionIn(
    scope,
    { projectId: input.projectId },
    { environment: ["update"] }
  );
  await requireService(input.componentKey);
  if (!(await isProjectService(input.projectId, input.componentKey))) {
    const tErr = await getServerTranslator("actionErrors");
    throw new CodedHTTPException(
      409,
      "componentNotInSources",
      tErr("componentNotInSources")
    );
  }
  const from = await getComponentBranch(input.projectId, input.componentKey);
  await upsertComponentBranch({ ...input, userId: scope.userId });
  const changed = from !== input.branch;
  if (changed) {
    await recordActivity({
      actorId: scope.userId,
      action: "project.defaultBranchChanged",
      entityType: "project",
      entityId: input.projectId,
      data: {
        project: await projectName(input.projectId),
        component: input.componentKey,
        from: from ?? "",
        to: input.branch,
        ...viaActivityData(via),
      },
    });
  }
  return { changed };
}
