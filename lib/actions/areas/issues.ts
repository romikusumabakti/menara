import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type {
  ActionContext,
  ActionPermission,
  ActionRisk,
  AgentOutputFilter,
} from "@/lib/actions/types";
import type { WriteVia } from "@/lib/activity";
import { ISSUE_FILTER_KEYS } from "@/lib/issue-query";
import {
  resolveIssue,
  resolveProject,
  type ToolSpec,
  unknownName,
  type ViewerRef,
} from "@/lib/mcp/tool-kit";
import {
  bulkUpdateCore,
  bulkUpdateSpec,
  recordTestRunCore,
  recordTestRunSpec,
  resolveIssues,
} from "@/lib/mcp/tools/issues";
import {
  addCommentCore,
  addCommentSpec,
  createIssueCore,
  createIssueSpec,
  updateIssueCore,
  updateIssueSpec,
} from "@/lib/mcp/write-tools";
import { canOrgAccess } from "@/lib/permissions";
import { issueStatusSchema, jiraProjectKeySchema } from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import {
  deleteIssueAttachmentFor,
  listIssueAttachmentsFor,
  readIssueAttachmentTextFor,
} from "@/server/services/issue-attachments";
import {
  bulkDeleteIssuesFor,
  deleteIssueFor,
  setIssueStatusFor,
} from "@/server/services/issues";
import {
  jiraConnectionByName,
  jiraConnectionNames,
  saveJiraLinkFor,
  syncJiraProjectNowFor,
  unlinkJiraProjectFor,
} from "@/server/services/jira";
import { listLabelsFor } from "@/server/services/labels";
import {
  createSavedViewFor,
  deleteSavedViewFor,
  listSavedViewsFor,
} from "@/server/services/saved-views";
import {
  definedParams,
  refusingCoded,
  toolRefused,
  viewerRef,
  writeViaOf,
} from "./shared";
import { WRITE_PERMISSIONS } from "./write-permissions";

// The issue write tools as actions: approval-free (nothing irreversible, no
// environment rule), checked on the project or issue the input names before
// the core runs its own checks.

type IssueCore<I extends z.ZodType> = (
  who: ViewerRef,
  input: z.infer<I>,
  via: WriteVia | undefined
) => Promise<Record<string, unknown>>;

type IssueToolName =
  | "create_issue"
  | "update_issue"
  | "add_issue_comment"
  | "bulk_update_issues"
  | "record_test_run";

function issueAction<I extends z.ZodType>(def: {
  id: `${string}.${string}`;
  spec: ToolSpec<I> & { name: IssueToolName };
  core: IssueCore<I>;
  target(
    who: ViewerRef,
    input: z.infer<I>
  ): Promise<{ projectId: string } | { issueId: string }>;
  params(input: z.infer<I>): Record<string, string | number | undefined>;
}): AnyActionDefinition {
  return defineAction({
    id: def.id,
    area: "issues",
    titleKey: `actions.${def.id}`,
    description: def.spec.description,
    input: def.spec.input,
    permission: WRITE_PERMISSIONS[def.spec.name],
    strong: false,
    environment: "none",
    risk: "write",
    mcpName: def.spec.name,
    ...(def.spec.idempotent && { idempotent: true }),
    ...(def.spec.destructiveHint && { destructiveHint: true }),
    mcpTitle: def.spec.title,
    projectOf: (input: z.infer<I>, scope: AccessScope) =>
      refusingCoded(() => def.target(viewerRef(scope), input)),
    summary: (input: z.infer<I>) => ({
      titleKey: `actions.${def.id}`,
      params: definedParams(def.params(input)),
    }),
    run: (scope: AccessScope, input: z.infer<I>, ctx: ActionContext) =>
      refusingCoded(() => def.core(viewerRef(scope), input, writeViaOf(ctx))),
  });
}

const byIssueKey = async (who: ViewerRef, input: { key: string }) => ({
  issueId: (await resolveIssue(who, input.key)).id,
});

const ISSUE_TOOL_ACTIONS: AnyActionDefinition[] = [
  issueAction({
    id: "issue.create",
    spec: createIssueSpec,
    core: createIssueCore,
    target: async (who, input) => ({
      projectId: (await resolveProject(who, input.projectKey)).id,
    }),
    params: (input) => ({ project: input.projectKey, title: input.title }),
  }),
  issueAction({
    id: "issue.update",
    spec: updateIssueSpec,
    core: updateIssueCore,
    target: byIssueKey,
    params: (input) => ({ issue: input.key }),
  }),
  issueAction({
    id: "issueComment.add",
    spec: addCommentSpec,
    core: addCommentCore,
    target: byIssueKey,
    params: (input) => ({ issue: input.key }),
  }),
  issueAction({
    id: "issues.bulkUpdate",
    spec: bulkUpdateSpec,
    core: bulkUpdateCore,
    // The first issue's project; the core checks every issue (all or nothing).
    target: async (who, input) => {
      const [first] = await resolveIssues(who, input.keys);
      if (!first) throw new Error("resolveIssues returned no issue");
      return { issueId: first.id };
    },
    params: (input) => ({ count: input.keys.length }),
  }),
  issueAction({
    id: "testRun.record",
    spec: recordTestRunSpec,
    core: recordTestRunCore,
    target: byIssueKey,
    params: (input) => ({ issue: input.key }),
  }),
];

// --- deleting, status, saved views, labels, Jira link, attachments ------------
//
// The issue page's remaining capabilities, on the `…For(scope)` cores the UI
// routes call too (same checks, plus the agent's via on activity rows).
// Deleting an issue, a saved view or an attachment cannot be undone
// (approval); everything else runs at once. Saved views and labels need
// only a session in the UI (`signedIn`): a view is the person's own, the
// labels are the workspace's. Linking a project to Jira is project
// configuration (environment:update), named by the Jira site's name.

const ISSUE_WRITE: ActionPermission = { project: { issue: ["write"] } };
const ISSUE_DELETE: ActionPermission = { project: { issue: ["delete"] } };
const PROJECT_READ: ActionPermission = { project: { project: ["read"] } };
const ENVIRONMENT_UPDATE: ActionPermission = {
  project: { environment: ["update"] },
};
const SIGNED_IN: ActionPermission = { signedIn: true };

type IssueAreaSpec<I extends z.ZodType, O> = {
  id: `${string}.${string}`;
  mcpName: string;
  mcpTitle: string;
  description: string;
  input: I;
  permission: ActionPermission;
  risk: ActionRisk;
  idempotent?: boolean;
  outputFilter?: AgentOutputFilter;
  /** The project or issue the input names (project-scoped actions). */
  target?(
    scope: AccessScope,
    input: z.infer<I>
  ): Promise<{ projectId: string } | { issueId: string }>;
  params(input: z.infer<I>): Record<string, string | number | undefined>;
  run(
    scope: AccessScope,
    input: z.infer<I>,
    via: WriteVia | undefined
  ): Promise<O>;
};

function issueAreaAction<I extends z.ZodType, O>(
  spec: IssueAreaSpec<I, O>
): AnyActionDefinition {
  const { target } = spec;
  return defineAction({
    id: spec.id,
    area: "issues",
    titleKey: `actions.${spec.id}`,
    description: spec.description,
    input: spec.input,
    permission: spec.permission,
    strong: false,
    environment: "none",
    risk: spec.risk,
    mcpName: spec.mcpName,
    mcpTitle: spec.mcpTitle,
    ...(spec.idempotent && { idempotent: true }),
    ...(spec.outputFilter && { outputFilter: spec.outputFilter }),
    ...(target && {
      projectOf: (input: z.infer<I>, scope: AccessScope) =>
        refusingCoded(() => target(scope, input)),
    }),
    summary: (input: z.infer<I>) => ({
      titleKey: `actions.${spec.id}`,
      params: definedParams(spec.params(input)),
    }),
    run: (scope: AccessScope, input: z.infer<I>, ctx: ActionContext) =>
      refusingCoded(() => spec.run(scope, input, writeViaOf(ctx))),
  });
}

const issueKey = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .describe('Issue key, e.g. "ACME-12"');
const projectKey = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .describe('Project key, e.g. "ACME"');

const issueOf = (scope: AccessScope, key: string) =>
  resolveIssue(viewerRef(scope), key);
const issueTarget = async (scope: AccessScope, input: { key: string }) => ({
  issueId: (await issueOf(scope, input.key)).id,
});
const projectTarget = async (
  scope: AccessScope,
  input: { project: string }
) => ({
  projectId: (await resolveProject(viewerRef(scope), input.project)).id,
});

/** A core's ActionResponse refusal as guidance for the agent. */
function succeeded<T extends { success: boolean; message?: string }>(
  tool: string,
  result: T,
  fallback: string
): T {
  if (!result.success) throw toolRefused(tool, result.message ?? fallback);
  return result;
}

const deleteIssueAction = issueAreaAction({
  id: "issues.delete",
  mcpName: "delete_issue",
  mcpTitle: "Delete issue",
  description:
    "Delete one Menara issue for good, with its comments, labels and attachments (it cannot be restored). Waits for the person's approval. Needs issue delete rights on its project (engineers).",
  input: z.object({ key: issueKey }),
  permission: ISSUE_DELETE,
  risk: "destructive",
  target: issueTarget,
  params: (input) => ({ issue: input.key }),
  run: async (scope, input, via) => {
    const issue = await issueOf(scope, input.key);
    succeeded(
      "delete_issue",
      await deleteIssueFor(scope, issue.id, via),
      "Failed to delete the issue"
    );
    return { deleted: issue.key };
  },
});

const bulkDeleteInput = z.object({
  keys: z
    .array(issueKey)
    .min(1)
    .max(100)
    .describe('Issue keys to delete, e.g. ["ACME-12", "ACME-13"] (1–100)'),
});

const bulkDeleteIssuesAction = issueAreaAction({
  id: "issues.bulkDelete",
  mcpName: "bulk_delete_issues",
  mcpTitle: "Delete issues",
  description:
    "Delete several Menara issues for good (1–100, all or nothing: an unknown key deletes none). Waits for the person's approval. Needs issue delete rights on every issue's project.",
  input: bulkDeleteInput,
  permission: ISSUE_DELETE,
  risk: "destructive",
  // The first issue's project; the core checks every issue's.
  target: async (scope, input) => {
    const [first] = await resolveIssues(viewerRef(scope), input.keys);
    if (!first) throw new Error("resolveIssues returned no issue");
    return { issueId: first.id };
  },
  params: (input) => ({
    count: input.keys.length,
    issues: input.keys.join(", "),
  }),
  run: async (scope, input, via) => {
    const found = await resolveIssues(viewerRef(scope), input.keys);
    succeeded(
      "bulk_delete_issues",
      await bulkDeleteIssuesFor(
        scope,
        found.map((issue) => issue.id),
        via
      ),
      "Failed to delete the issues"
    );
    return { deleted: found.length, keys: found.map((issue) => issue.key) };
  },
});

const setIssueStatusAction = issueAreaAction({
  id: "issues.setStatus",
  mcpName: "set_issue_status",
  mcpTitle: "Set issue status",
  description:
    "Set one issue's status (open, in_progress, resolved, closed), as the board's status menu does. On a Jira-synced issue the change is pushed to Jira when the project's link pushes.",
  input: z.object({ key: issueKey, status: issueStatusSchema }),
  permission: ISSUE_WRITE,
  risk: "write",
  idempotent: true,
  target: issueTarget,
  params: (input) => ({ issue: input.key, status: input.status }),
  run: async (scope, input, via) => {
    const issue = await issueOf(scope, input.key);
    const result = await setIssueStatusFor(scope, issue.id, input.status, via);
    if (!result.success) {
      throw toolRefused("set_issue_status", result.message);
    }
    return { key: issue.key, status: result.data.status };
  },
});

const viewName = z.string().trim().min(1).max(80);

const savedViewActions = [
  issueAreaAction({
    id: "savedViews.list",
    mcpName: "list_saved_views",
    mcpTitle: "List saved views",
    description:
      "List the person's own saved issue views (name and filters), oldest first.",
    input: z.object({}),
    permission: SIGNED_IN,
    risk: "read",
    params: () => ({}),
    run: async (scope) => ({
      views: (await listSavedViewsFor(scope)).map((view) => ({
        id: view.id,
        name: view.name,
        filters: view.params,
      })),
    }),
  }),
  issueAreaAction({
    id: "savedViews.create",
    mcpName: "create_saved_view",
    mcpTitle: "Save issue view",
    description: `Save an issue view for the person: a name and the issue list's filters (${ISSUE_FILTER_KEYS.join(", ")}; other keys are dropped), as the issues page saves one.`,
    input: z.object({
      name: viewName.describe("The view's name (at most 80 characters)"),
      filters: z
        .record(z.string().max(100), z.string().max(1000))
        .describe(
          'Filter values by key, as the issues page URL has them, e.g. {"status": "open", "project": "ACME"}'
        ),
    }),
    permission: SIGNED_IN,
    risk: "write",
    params: (input) => ({ name: input.name }),
    run: async (scope, input) => {
      const filters = Object.fromEntries(
        Object.entries(input.filters).filter(([key]) =>
          (ISSUE_FILTER_KEYS as readonly string[]).includes(key)
        )
      );
      succeeded(
        "create_saved_view",
        await createSavedViewFor(scope, input.name, filters),
        "Failed to save the view"
      );
      return { created: input.name, filters };
    },
  }),
  issueAreaAction({
    id: "savedViews.delete",
    mcpName: "delete_saved_view",
    mcpTitle: "Delete saved view",
    description:
      "Delete one of the person's saved issue views, by its id and name from list_saved_views. Waits for the person's approval.",
    input: z.object({
      id: z.uuid().describe("The view's id, from list_saved_views"),
      name: viewName.describe("The view's name, from list_saved_views"),
    }),
    permission: SIGNED_IN,
    risk: "destructive",
    params: (input) => ({ name: input.name }),
    run: async (scope, input) => {
      const own = await listSavedViewsFor(scope);
      const view = own.find((v) => v.id === input.id);
      if (!view || view.name !== input.name) {
        throw new CodedHTTPException(
          404,
          "savedViewNotFound",
          `You have no saved view "${input.name}" with that id. Call list_saved_views.`,
          { name: input.name }
        );
      }
      succeeded(
        "delete_saved_view",
        await deleteSavedViewFor(scope, view.id),
        "Failed to delete the view"
      );
      return { deleted: view.name };
    },
  }),
];

const listLabelsAction = issueAreaAction({
  id: "labels.list",
  mcpName: "list_labels",
  mcpTitle: "List labels",
  description:
    "List the workspace's issue labels (name and color), name-ordered. Set an issue's labels with update_issue.",
  input: z.object({}),
  permission: SIGNED_IN,
  risk: "read",
  params: () => ({}),
  run: async (scope) => ({
    labels: (await listLabelsFor(scope)).map((label) => ({
      name: label.name,
      color: label.color,
    })),
  }),
});

const jiraProject = z.object({ project: projectKey });

/** The Jira site an agent names; the names are listed to integration admins. */
async function connectionNamed(
  scope: AccessScope,
  name: string
): Promise<{ id: string; name: string }> {
  const found = await jiraConnectionByName(name);
  if (found) return found;
  const valid = canOrgAccess(scope.orgRole, { integration: ["manage"] })
    ? (await jiraConnectionNames()).map((connection) => connection.name)
    : [];
  throw unknownName("unknownJiraConnection", "Jira site", name, valid);
}

const jiraActions = [
  issueAreaAction({
    id: "jira.link",
    mcpName: "link_jira_project",
    mcpTitle: "Link project to Jira",
    description:
      "Link a project to a Jira project on one of Menara's Jira sites (by the site's name), or change its link: Menara then mirrors that Jira project's issues (a sweep starts at once when enabled) and, with push, sends issue edits back. The Jira project key is checked against Jira first. Needs environment update rights on the project (engineers).",
    input: jiraProject.extend({
      connection: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .describe("The Jira site's name in Menara"),
      jiraProjectKey: jiraProjectKeySchema.describe(
        'The Jira project key, e.g. "KST"'
      ),
      jqlFilter: z
        .string()
        .trim()
        .max(1000)
        .nullish()
        .describe("Optional JQL AND-ed into the sweep, e.g. labels = menara"),
      enabled: z.boolean().default(true).describe("Sync on (default true)"),
      pushEnabled: z
        .boolean()
        .default(false)
        .describe("Push Menara edits to Jira (default false)"),
    }),
    permission: ENVIRONMENT_UPDATE,
    risk: "write",
    target: projectTarget,
    params: (input) => ({
      project: input.project,
      connection: input.connection,
      jiraProject: input.jiraProjectKey,
    }),
    run: async (scope, input, via) => {
      const project = await resolveProject(viewerRef(scope), input.project);
      const connection = await connectionNamed(scope, input.connection);
      succeeded(
        "link_jira_project",
        await saveJiraLinkFor(
          scope,
          {
            projectId: project.id,
            connectionId: connection.id,
            jiraProjectKey: input.jiraProjectKey,
            jqlFilter: input.jqlFilter ?? null,
            enabled: input.enabled,
            pushEnabled: input.pushEnabled,
          },
          via
        ),
        "Failed to save the Jira link"
      );
      return {
        project: project.key,
        connection: connection.name,
        jiraProject: input.jiraProjectKey,
        enabled: input.enabled,
        pushEnabled: input.pushEnabled,
      };
    },
  }),
  issueAreaAction({
    id: "jira.unlink",
    mcpName: "unlink_jira_project",
    mcpTitle: "Unlink project from Jira",
    description:
      "Remove a project's Jira link: syncing stops; the mirrored issues stay in Menara and a later link re-imports cleanly.",
    input: jiraProject,
    permission: ENVIRONMENT_UPDATE,
    risk: "write",
    idempotent: true,
    target: projectTarget,
    params: (input) => ({ project: input.project }),
    run: async (scope, input, via) => {
      const project = await resolveProject(viewerRef(scope), input.project);
      succeeded(
        "unlink_jira_project",
        await unlinkJiraProjectFor(scope, project.id, via),
        "Failed to remove the Jira link"
      );
      return { unlinked: project.key };
    },
  }),
  issueAreaAction({
    id: "jira.sync",
    mcpName: "sync_jira_project",
    mcpTitle: "Sync project with Jira",
    description:
      "Queue a Jira sweep of a linked project now; full re-reads the whole Jira project instead of the changes since the last sweep.",
    input: jiraProject.extend({
      full: z
        .boolean()
        .default(false)
        .describe("Re-read everything (default false)"),
    }),
    permission: ENVIRONMENT_UPDATE,
    risk: "write",
    idempotent: true,
    target: projectTarget,
    params: (input) => ({ project: input.project, full: String(input.full) }),
    run: async (scope, input, via) => {
      const project = await resolveProject(viewerRef(scope), input.project);
      succeeded(
        "sync_jira_project",
        await syncJiraProjectNowFor(scope, project.id, input.full, via),
        "Failed to queue the sync"
      );
      return { queued: project.key, full: input.full };
    },
  }),
];

const attachmentId = z
  .uuid()
  .describe("The attachment's id, from list_issue_attachments");

const attachmentActions = [
  issueAreaAction({
    id: "attachments.list",
    mcpName: "list_issue_attachments",
    mcpTitle: "List issue attachments",
    description:
      "List an issue's attachments, newest first: the files uploaded in Menara and those mirrored from Jira (id, source, file name, type, size, date). Read one with read_issue_attachment.",
    input: z.object({ key: issueKey }),
    permission: PROJECT_READ,
    risk: "read",
    target: issueTarget,
    params: (input) => ({ issue: input.key }),
    run: async (scope, input) => {
      const issue = await issueOf(scope, input.key);
      const rows = await listIssueAttachmentsFor(scope, issue.id);
      return {
        attachments: rows.map((row) => ({
          id: row.id,
          source: row.source,
          filename: row.filename,
          mime: row.mime,
          sizeBytes: row.sizeBytes,
          createdAt: row.createdAt.toISOString(),
        })),
      };
    },
  }),
  issueAreaAction({
    id: "attachments.readText",
    mcpName: "read_issue_attachment",
    mcpTitle: "Read issue attachment",
    description:
      "Read one attachment of an issue as text (an upload or one mirrored from Jira): PDF, Word, XLSX (CSV text per sheet) and text files, at most 100,000 characters, marked when truncated. Lines holding credentials and personal identifiers are redacted. Images and other files are refused.",
    input: z.object({ key: issueKey, attachmentId }),
    permission: PROJECT_READ,
    risk: "read",
    outputFilter: { secretLines: ["text"], pii: ["text"] },
    target: issueTarget,
    params: (input) => ({ issue: input.key }),
    run: async (scope, input) => {
      const issue = await issueOf(scope, input.key);
      return readIssueAttachmentTextFor(scope, issue.id, input.attachmentId);
    },
  }),
  issueAreaAction({
    id: "attachments.delete",
    mcpName: "delete_issue_attachment",
    mcpTitle: "Delete issue attachment",
    description:
      "Delete a file uploaded to an issue in Menara, for good (attachments mirrored from Jira are deleted in Jira). Name it by its id and file name from list_issue_attachments. Waits for the person's approval.",
    input: z.object({
      key: issueKey,
      attachmentId,
      filename: z
        .string()
        .min(1)
        .max(300)
        .describe("The attachment's file name, from list_issue_attachments"),
    }),
    permission: ISSUE_WRITE,
    risk: "destructive",
    target: issueTarget,
    params: (input) => ({ issue: input.key, filename: input.filename }),
    run: async (scope, input, via) => {
      const issue = await issueOf(scope, input.key);
      const result = await deleteIssueAttachmentFor(
        scope,
        input.attachmentId,
        via,
        { issueId: issue.id, filename: input.filename }
      );
      if (!result.success) {
        throw new CodedHTTPException(
          404,
          "attachmentNotFound",
          `${issue.key} has no uploaded attachment ${input.filename} with that id. Call list_issue_attachments.`,
          { attachmentId: input.attachmentId }
        );
      }
      return { deleted: input.filename };
    },
  }),
];

export const ISSUE_ACTIONS: AnyActionDefinition[] = [
  ...ISSUE_TOOL_ACTIONS,
  deleteIssueAction,
  bulkDeleteIssuesAction,
  setIssueStatusAction,
  ...savedViewActions,
  listLabelsAction,
  ...jiraActions,
  ...attachmentActions,
];
