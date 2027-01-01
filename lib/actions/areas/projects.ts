import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type {
  ActionContext,
  ActionPermission,
  ActionRisk,
  PerInputPermission,
} from "@/lib/actions/types";
import type { Project, ProjectGroup } from "@/lib/db/schema";
import { branchSchema, componentKeySchema } from "@/lib/deploy/validation";
import type { ActionResponse } from "@/lib/types";
import {
  projectGroupNameSchema,
  projectMetaInputSchema,
  uuidSchema,
} from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import {
  addProjectFor,
  editProjectFor,
  removeProjectFor,
} from "@/server/services/project-catalog";
import {
  createGroupFor,
  deleteGroupFor,
  listGroupsFor,
  mergeGroupsFor,
  renameGroupFor,
  reorderGroupFor,
} from "@/server/services/project-groups";
import {
  addProjectMemberFor,
  listMemberCandidatesFor,
  listProjectMembersFor,
  type MemberOutcome,
  removeProjectMemberFor,
} from "@/server/services/project-members";
import {
  addProjectSourceFor,
  listProjectSourcesFor,
  removeProjectSourceFor,
  setComponentBranchFor,
} from "@/server/services/project-sources";
import { definedParams, newValues, writeViaOf } from "./shared";

// The project catalog as actions (batch 12b): projects, their groups,
// members and sources, on the scope-taking cores the project routes call, so
// an agent meets the UI's rules. Adding a project is for admins and every job
// role that holds the engineer set (the creator becomes a member); editing
// one takes environment:update on it, and setting or clearing its default
// server also takes the strong org right server:manage, so that call waits
// for a strong approval. Deleting a project is a strong org right and cannot
// be undone; confirmEscrowedDeletion also needs the admin's integration:manage
// (without it the delete is refused while escrowed variables exist).
// Groups are managed with the org project:create statement (admin); merging
// and deleting one cannot be undone. Members need member:manage on the
// project; sources need environment:create to add or remove and
// environment:update to read or set a default branch.

const PROJECT_READ: ActionPermission = { project: { project: ["read"] } };
const PROJECT_CREATE: ActionPermission = { engineerAnywhere: true };
const PROJECT_DELETE: ActionPermission = { org: { project: ["delete"] } };
const GROUPS_MANAGE: ActionPermission = { org: { project: ["create"] } };
const ENVIRONMENT_UPDATE: ActionPermission = {
  project: { environment: ["update"] },
};
const ENVIRONMENT_CREATE: ActionPermission = {
  project: { environment: ["create"] },
};
const SERVER_MANAGE: ActionPermission = { org: { server: ["manage"] } };
const MEMBER_MANAGE: ActionPermission = { project: { member: ["manage"] } };

/**
 * The refusals of the cores, by code (each is an `actionErrors` key): the
 * coded ones the cores throw and the codes their `success: false` answers
 * are mapped to.
 */
export const REFUSALS: Record<string, [ContentfulStatusCode, string]> = {
  invalidInput: [422, "The input is invalid"],
  keyTaken: [409, "Another project already has this key"],
  serverNotFound: [404, "No such server"],
  projectNotFound: [404, "No such project"],
  errorGeneric: [502, "The change could not be made"],
  defaultServerForbidden: [
    403,
    "Only admins and infra can change the project's default server",
  ],
  groupNameTaken: [409, "A group with that name already exists"],
  groupNotFound: [404, "That group no longer exists"],
  groupMergeSelf: [400, "Choose another group to merge into"],
  groupReorderInvalid: [400, "That group cannot be moved there"],
  projectHasReleases: [409, "The project has releases"],
  projectHasEscrowedVariables: [
    409,
    "The project has escrowed variables; only an admin can confirm their deletion",
  ],
  projectHasAssistantDbLogins: [
    409,
    "An environment still has the Assistant's database login",
  ],
  projectHasDbClientLogins: [409, "An environment still has a DB client login"],
  componentNotFound: [404, "That service is not registered"],
  componentNotInSources: [409, "That service is not a source of the project"],
  sourceInUse: [409, "An environment of the project still deploys the service"],
};

// What the catalog core answers (`success: false`), as a code. The messages
// are fixed texts of the cores, not translations.
const CATALOG_FAILURES: Record<string, keyof typeof REFUSALS> = {
  "Invalid project data": "invalidInput",
  keyTaken: "keyTaken",
  serverNotFound: "serverNotFound",
  "Project not found": "projectNotFound",
};

function refused(code: keyof typeof REFUSALS): never {
  const [status, message] = REFUSALS[code] ??
    REFUSALS.errorGeneric ?? [502, ""];
  throw new CodedHTTPException(status, code, message);
}

/** A catalog core's answer: its data, or its failure as a coded refusal. */
function unwrapCatalog<T>(response: ActionResponse<T>): T | undefined {
  if (response.success) return (response as { data?: T }).data;
  return refused(CATALOG_FAILURES[response.message] ?? "errorGeneric");
}

/** A member core's answer: done, or its failure as a coded refusal. */
function unwrapMember(outcome: MemberOutcome): Record<string, never> {
  if (!outcome.ok) refused(outcome.error);
  return {};
}

const projectView = (project: Project) => ({
  id: project.id,
  key: project.key,
  name: project.name,
  description: project.description,
  groupId: project.groupId,
  defaultServerId: project.defaultServerId,
});

const groupView = (group: ProjectGroup) => ({
  id: group.id,
  name: group.name,
  rank: group.rank,
});

const projectId = uuidSchema.describe("The project's id, from list_projects");
const groupId = uuidSchema.describe("The group's id, from list_project_groups");
const userId = uuidSchema.describe(
  "The person's id, from list_member_candidates or list_users"
);
const componentKey = componentKeySchema.describe(
  "The service's key, from list_project_sources"
);

type ProjectSpec<I extends z.ZodType, O> = {
  id: `${string}.${string}`;
  mcpName: string;
  mcpTitle: string;
  description: string;
  input: I;
  permission: ActionPermission | PerInputPermission<z.infer<I>>;
  /** The UI asks a strong sign-in for this input. */
  strong?: boolean | ((input: z.infer<I>) => boolean);
  risk: ActionRisk;
  idempotent?: boolean;
  /** The project the input targets; absent = none (an org action, or a read of the catalog). */
  projectOf?: (input: z.infer<I>) => { projectId: string } | null;
  /** Display params for the approval page. */
  params?: (input: z.infer<I>) => Record<string, string | number | undefined>;
  run(scope: AccessScope, input: z.infer<I>, ctx: ActionContext): Promise<O>;
};

function projectAction<I extends z.ZodType, O>(
  spec: ProjectSpec<I, O>
): AnyActionDefinition {
  const target = spec.projectOf;
  return defineAction({
    id: spec.id,
    area: "projects",
    titleKey: `actions.${spec.id}`,
    description: spec.description,
    input: spec.input,
    permission: spec.permission,
    strong: spec.strong ?? false,
    environment: "none",
    risk: spec.risk,
    mcpName: spec.mcpName,
    mcpTitle: spec.mcpTitle,
    ...(spec.idempotent && { idempotent: true }),
    // A project action names its project for the runner's permission check;
    // an org action has none, and a catalog read null (any visible project).
    projectOf: async (input: z.infer<I>) => target?.(input) ?? null,
    summary: (input: z.infer<I>) => ({
      titleKey: `actions.${spec.id}`,
      params: definedParams(spec.params?.(input) ?? {}),
    }),
    run: spec.run,
  });
}

const ofProject = (input: { projectId: string }) => ({
  projectId: input.projectId,
});

// --- projects ----------------------------------------------------------------------

const addProject = projectAction({
  id: "projects.add",
  mcpName: "create_project",
  mcpTitle: "Create a project",
  description:
    "Create a project with a unique key (2-10 uppercase letters or digits, starting with a letter), a name, an optional group and description. You become a member of it. For admins and engineers.",
  input: projectMetaInputSchema,
  permission: PROJECT_CREATE,
  risk: "write",
  params: (input) => ({ name: input.name, key: input.key }),
  run: async (scope, input, ctx) => {
    const project = unwrapCatalog(
      await addProjectFor(scope, input, writeViaOf(ctx))
    );
    return { project: project ? projectView(project) : null };
  },
});

const editInput = projectMetaInputSchema.partial().extend({
  projectId,
  defaultServerId: uuidSchema
    .nullable()
    .optional()
    .describe(
      "The project's default server, where engineers may place its environments even on a restricted server; null clears it. Setting or clearing it waits for a strong approval and needs the server:manage right (admin, infra)"
    ),
});

const editProject = projectAction({
  id: "projects.edit",
  mcpName: "update_project",
  mcpTitle: "Change a project",
  description:
    "Change a project's name, key (a new key renames its issue keys), description, group (null ungroups it) or default server. Only the fields you send change. Needs environment:update on the project; changing the default server also needs server:manage and waits for a strong approval.",
  input: editInput,
  // Setting the default server also takes the org right server:manage, so a
  // role without it is refused before any approval is asked for.
  permission: {
    variants: [ENVIRONMENT_UPDATE, SERVER_MANAGE],
    of: (input: { defaultServerId?: string | null }) =>
      input.defaultServerId !== undefined ? SERVER_MANAGE : ENVIRONMENT_UPDATE,
  },
  strong: (input) => input.defaultServerId !== undefined,
  risk: "write",
  idempotent: true,
  projectOf: ofProject,
  params: (input) => ({
    projectId: input.projectId,
    ...newValues(input, {
      name: "plain",
      key: "plain",
      description: "secret",
      groupId: "plain",
      defaultServerId: "plain",
    }),
  }),
  run: async (scope, { projectId: id, ...data }, ctx) => {
    const project = unwrapCatalog(
      await editProjectFor(scope, id, data, writeViaOf(ctx))
    );
    return { project: project ? projectView(project) : null };
  },
});

const removeProject = projectAction({
  id: "projects.remove",
  mcpName: "delete_project",
  mcpTitle: "Delete a project",
  description:
    "Delete a project for good with its environments, runs, variables, issues and chat messages (cannot be undone; waits for a strong approval). Refused while it has releases, an Assistant or DB client database login, or escrowed variables; an admin can set confirmEscrowedDeletion to delete the escrowed variables too (they exist nowhere else).",
  input: z.object({
    projectId,
    confirmEscrowedDeletion: z
      .boolean()
      .optional()
      .describe(
        "Delete the project's escrowed variables with it (admins only; without the right the delete is refused while any exist)"
      ),
  }),
  permission: PROJECT_DELETE,
  strong: true,
  risk: "destructive",
  params: (input) => ({
    projectId: input.projectId,
    ...(input.confirmEscrowedDeletion && { confirmEscrowedDeletion: "true" }),
  }),
  run: async (scope, input, ctx) => {
    unwrapCatalog(
      await removeProjectFor(
        scope,
        input.projectId,
        { confirmEscrowedDeletion: input.confirmEscrowedDeletion },
        writeViaOf(ctx)
      )
    );
    return {};
  },
});

// --- groups --------------------------------------------------------------------------

const listGroups = projectAction({
  id: "projectGroups.list",
  mcpName: "list_project_groups",
  mcpTitle: "List the project groups",
  description:
    "List the project groups in rank order: id, name, rank and how many of their projects you can see.",
  input: z.object({}),
  permission: PROJECT_READ,
  risk: "read",
  run: async (scope) => ({ groups: await listGroupsFor(scope) }),
});

const createGroup = projectAction({
  id: "projectGroups.create",
  mcpName: "create_project_group",
  mcpTitle: "Create a project group",
  description:
    "Create a project group (a client or a team) ranked last. Names are unique ignoring case; at most 80 characters. Admins only.",
  input: z.object({ name: projectGroupNameSchema }),
  permission: GROUPS_MANAGE,
  risk: "write",
  params: (input) => ({ name: input.name }),
  run: async (scope, input, ctx) => ({
    group: groupView(await createGroupFor(scope, input, writeViaOf(ctx))),
  }),
});

const renameGroup = projectAction({
  id: "projectGroups.rename",
  mcpName: "rename_project_group",
  mcpTitle: "Rename a project group",
  description:
    "Rename a project group. Names are unique ignoring case. Admins only.",
  input: z.object({ groupId, name: projectGroupNameSchema }),
  permission: GROUPS_MANAGE,
  risk: "write",
  idempotent: true,
  params: (input) => ({ groupId: input.groupId, name: input.name }),
  run: async (scope, input, ctx) => ({
    group: groupView(
      await renameGroupFor(
        scope,
        input.groupId,
        { name: input.name },
        writeViaOf(ctx)
      )
    ),
  }),
});

const reorderGroup = projectAction({
  id: "projectGroups.reorder",
  mcpName: "reorder_project_group",
  mcpTitle: "Move a project group",
  description:
    "Move a project group between new neighbors: after `after` and/or before `before` (give at least one; with one, the other side is the group next to it). Admins only.",
  input: z.object({
    groupId,
    before: groupId.optional().describe("The group it should come before"),
    after: groupId.optional().describe("The group it should come after"),
  }),
  permission: GROUPS_MANAGE,
  risk: "write",
  params: (input) => ({ groupId: input.groupId }),
  run: async (scope, input, ctx) => ({
    group: groupView(
      await reorderGroupFor(
        scope,
        input.groupId,
        { before: input.before, after: input.after },
        writeViaOf(ctx)
      )
    ),
  }),
});

const mergeGroups = projectAction({
  id: "projectGroups.merge",
  mcpName: "merge_project_groups",
  mcpTitle: "Merge project groups",
  description:
    "Move every project of one group into another and delete the first (cannot be undone; waits for approval). Admins only.",
  input: z.object({
    from: groupId.describe("The group to empty and delete"),
    into: groupId.describe("The group that receives its projects"),
  }),
  permission: GROUPS_MANAGE,
  risk: "destructive",
  params: (input) => ({ from: input.from, into: input.into }),
  run: async (scope, input, ctx) => ({
    group: groupView(await mergeGroupsFor(scope, input, writeViaOf(ctx))),
  }),
});

const deleteGroup = projectAction({
  id: "projectGroups.delete",
  mcpName: "delete_project_group",
  mcpTitle: "Delete a project group",
  description:
    "Delete a project group; its projects become ungrouped (cannot be undone; waits for approval). Admins only.",
  input: z.object({ groupId }),
  permission: GROUPS_MANAGE,
  risk: "destructive",
  params: (input) => ({ groupId: input.groupId }),
  run: async (scope, input, ctx) =>
    deleteGroupFor(scope, input.groupId, writeViaOf(ctx)),
});

// --- members -------------------------------------------------------------------------

const memberInput = z.object({ projectId, userId });

const listMembers = projectAction({
  id: "projectMembers.list",
  mcpName: "list_project_members",
  mcpTitle: "List a project's members",
  description:
    "List the people who are explicit members of a project: id, name, email and job role. Needs member:manage on the project.",
  input: z.object({ projectId }),
  permission: MEMBER_MANAGE,
  risk: "read",
  projectOf: ofProject,
  run: async (scope, input) => ({
    members: (await listProjectMembersFor(scope, input.projectId)).map((m) => ({
      userId: m.userId,
      name: m.name,
      email: m.email,
      orgRole: m.orgRole,
    })),
  }),
});

const memberCandidates = projectAction({
  id: "projectMembers.candidates",
  mcpName: "list_member_candidates",
  mcpTitle: "List who can be added to a project",
  description:
    "List everyone who could be added to a project (every active person except staff): id, name and email. Current members are included. Needs member:manage on the project.",
  input: z.object({ projectId }),
  permission: MEMBER_MANAGE,
  risk: "read",
  projectOf: ofProject,
  run: async (scope, input) => ({
    candidates: (await listMemberCandidatesFor(scope, input.projectId)).map(
      (c) => ({ id: c.id, name: c.name, email: c.email })
    ),
  }),
});

const addMember = projectAction({
  id: "projectMembers.add",
  mcpName: "add_project_member",
  mcpTitle: "Add a project member",
  description:
    "Make a person an explicit member of a project, so an engineer or QA sees it. Adding an existing member changes nothing. Needs member:manage on the project.",
  input: memberInput,
  permission: MEMBER_MANAGE,
  risk: "write",
  idempotent: true,
  projectOf: ofProject,
  params: (input) => ({ projectId: input.projectId, userId: input.userId }),
  run: async (scope, input, ctx) =>
    unwrapMember(await addProjectMemberFor(scope, input, writeViaOf(ctx))),
});

const removeMember = projectAction({
  id: "projectMembers.remove",
  mcpName: "remove_project_member",
  mcpTitle: "Remove a project member",
  description:
    "Remove a person's explicit membership of a project: an engineer or QA loses it unless they are a member again (admins, infra and observers still see every project). It can be added back.",
  input: memberInput,
  permission: MEMBER_MANAGE,
  risk: "write",
  idempotent: true,
  projectOf: ofProject,
  params: (input) => ({ projectId: input.projectId, userId: input.userId }),
  run: async (scope, input, ctx) =>
    unwrapMember(await removeProjectMemberFor(scope, input, writeViaOf(ctx))),
});

// --- sources -------------------------------------------------------------------------

const sourceInput = z.object({ projectId, componentKey });

const listSources = projectAction({
  id: "projectSources.list",
  mcpName: "list_project_sources",
  mcpTitle: "List a project's sources",
  description:
    "List the services a project's environments may deploy: key, repository, default branch, whether an environment still deploys it (it cannot be removed then) and the environments with a target of it. Needs environment:update on the project.",
  input: z.object({ projectId }),
  permission: ENVIRONMENT_UPDATE,
  risk: "read",
  projectOf: ofProject,
  run: async (scope, input) => ({
    sources: await listProjectSourcesFor(scope, input.projectId),
  }),
});

const addSource = projectAction({
  id: "projectSources.add",
  mcpName: "add_project_source",
  mcpTitle: "Add a service to a project's sources",
  description:
    "Add a registered service to a project's sources, so its environments can deploy it. Adding an existing source changes nothing. Needs environment:create on the project.",
  input: sourceInput,
  permission: ENVIRONMENT_CREATE,
  risk: "write",
  idempotent: true,
  projectOf: ofProject,
  params: (input) => ({
    projectId: input.projectId,
    componentKey: input.componentKey,
  }),
  run: async (scope, input, ctx) =>
    addProjectSourceFor(scope, input, writeViaOf(ctx)),
});

const removeSource = projectAction({
  id: "projectSources.remove",
  mcpName: "remove_project_source",
  mcpTitle: "Remove a service from a project's sources",
  description:
    "Remove a service from a project's sources (its default branches go too; add it again to restore it). Refused while an environment of the project deploys it. Needs environment:create on the project.",
  input: sourceInput,
  permission: ENVIRONMENT_CREATE,
  risk: "write",
  idempotent: true,
  projectOf: ofProject,
  params: (input) => ({
    projectId: input.projectId,
    componentKey: input.componentKey,
  }),
  run: async (scope, input, ctx) =>
    removeProjectSourceFor(scope, input, writeViaOf(ctx)),
});

const setBranch = projectAction({
  id: "projectSources.setComponentBranch",
  mcpName: "set_component_branch",
  mcpTitle: "Set a source's default branch",
  description:
    "Set the default branch of a project's source: the branch new environments of the project deploy it from. The service must be a source of the project. Needs environment:update on the project.",
  input: z.object({
    projectId,
    componentKey,
    branch: branchSchema.describe("The branch, e.g. main"),
  }),
  permission: ENVIRONMENT_UPDATE,
  risk: "write",
  idempotent: true,
  projectOf: ofProject,
  params: (input) => ({
    projectId: input.projectId,
    componentKey: input.componentKey,
    branch: input.branch,
  }),
  run: async (scope, input, ctx) =>
    setComponentBranchFor(scope, input, writeViaOf(ctx)),
});

export const PROJECT_ACTIONS: readonly AnyActionDefinition[] = [
  addProject,
  editProject,
  removeProject,
  listGroups,
  createGroup,
  renameGroup,
  reorderGroup,
  mergeGroups,
  deleteGroup,
  listMembers,
  memberCandidates,
  addMember,
  removeMember,
  listSources,
  addSource,
  removeSource,
  setBranch,
];
