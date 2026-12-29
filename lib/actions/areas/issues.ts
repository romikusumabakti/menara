import { z } from "zod";
import {
  type AccessScope,
  ForbiddenError,
  requireProjectPermissionForAllIn,
} from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { AnyActionDefinition } from "@/lib/actions/registry";
import type {
  ActionContext,
  ActionPermission,
  ActionRisk,
  AgentOutputFilter,
} from "@/lib/actions/types";
import type { WriteVia } from "@/lib/activity";
import { commentBodyShownWhole } from "@/lib/assistant/tools/issues";
import { MAX_EMOJI_INPUT_LENGTH } from "@/lib/emoji";
import { ISSUE_FILTER_KEYS } from "@/lib/issue-query";
import {
  resolveIssue,
  resolveProject,
  type ToolSpec,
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
import { requireApprovedOrgPermissionIn } from "@/server/services/database-actor";
import {
  deleteIssueAttachmentFor,
  listIssueAttachmentsFor,
  readIssueAttachmentTextFor,
} from "@/server/services/issue-attachments";
import {
  addCommentReactionFor,
  bulkDeleteIssuesFor,
  deleteCommentFor,
  deleteIssueFor,
  removeCommentReactionFor,
  retryCommentPushFor,
  setIssueStatusFor,
  updateCommentFor,
} from "@/server/services/issues";
import {
  getJiraAttachmentCopyFor,
  getJiraLinkFor,
  importJiraHistoryFor,
  jiraConnectionByName,
  refreshJiraStatusMapFor,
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
import { listIssueTestRunsFor } from "@/server/services/test-runs";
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
// labels are the workspace's. A project's Jira link is the UI's settings
// card, which only org integration managers get (its sites need a strong
// sign-in to load): the link is read on integration:manage, and changed on
// a strong approval (the core still checks environment:update on the
// project). A Jira site is named by its name.

const ISSUE_WRITE: ActionPermission = { project: { issue: ["write"] } };
const ISSUE_DELETE: ActionPermission = { project: { issue: ["delete"] } };
const PROJECT_READ: ActionPermission = { project: { project: ["read"] } };
const INTEGRATION_MANAGE = { integration: ["manage"] } as const;
const INTEGRATION_ADMIN: ActionPermission = {
  org: { integration: ["manage"] },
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
  /** The UI requires a strong sign-in (the call waits for a strong approval). */
  strong?: boolean;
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
    strong: spec.strong ?? false,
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

/** The keys once each (any case), as written first. */
function uniqueKeys(keys: readonly string[]): string[] {
  const seen = new Set<string>();
  return keys.filter((key) => {
    const normal = key.toUpperCase();
    if (seen.has(normal)) return false;
    seen.add(normal);
    return true;
  });
}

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
  // Every issue's project is checked here, before any approval is asked
  // for (the runner checks the first issue's); the core checks them again.
  target: async (scope, input) => {
    const found = await resolveIssues(viewerRef(scope), uniqueKeys(input.keys));
    requireProjectPermissionForAllIn(
      scope,
      found.map((issue) => issue.projectId),
      { issue: ["delete"] }
    );
    const [first] = found;
    if (!first) throw new Error("resolveIssues returned no issue");
    return { issueId: first.id };
  },
  params: (input) => {
    const keys = uniqueKeys(input.keys);
    return { count: keys.length, issues: keys.join(", ") };
  },
  run: async (scope, input, via) => {
    const found = await resolveIssues(viewerRef(scope), uniqueKeys(input.keys));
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

/**
 * A Jira link change's org check: integration:manage on the strong approval
 * the call consumed (verified against the store), as the UI's card asks.
 */
const requireJiraAdmin = (scope: AccessScope, via: WriteVia | undefined) =>
  requireApprovedOrgPermissionIn(scope, INTEGRATION_MANAGE, via);

/**
 * The Jira site an agent names. An unknown name is refused as a missing
 * permission is, so the refusal tells nothing about which sites exist.
 */
async function connectionNamed(
  name: string
): Promise<{ id: string; name: string }> {
  const found = await jiraConnectionByName(name);
  if (!found) throw new ForbiddenError();
  return found;
}

const jiraActions = [
  issueAreaAction({
    id: "jira.get",
    mcpName: "get_jira_link",
    outputFilter: { secretLines: ["lastSyncError"] },
    mcpTitle: "Get Jira link",
    description:
      "A project's Jira link, for org integration admins (as the project settings show it): the Jira site's name, the Jira project key, the JQL filter, whether sync and push are on, the last sweep's time and outcome, how many of the mirrored attachments are stored in Menara (the others open only while sync is on) and whether a sync or file copy is still running (the counts can then change; null when unknown), and the status map (Jira status to Menara status). null when the project is not linked.",
    input: jiraProject,
    permission: INTEGRATION_ADMIN,
    risk: "read",
    params: (input) => ({ project: input.project }),
    run: async (scope, input) => {
      // A read runs without the runner's permission pre-check (Ruling 12).
      if (!canOrgAccess(scope.orgRole, INTEGRATION_MANAGE)) {
        throw new ForbiddenError();
      }
      const project = await resolveProject(viewerRef(scope), input.project);
      const [link, { total, stored, running }] = await Promise.all([
        getJiraLinkFor(scope, project.id),
        getJiraAttachmentCopyFor(scope, project.id),
      ]);
      return {
        link: link && {
          project: project.key,
          connection: link.connection.name,
          jiraProject: link.jiraProjectKey,
          jqlFilter: link.jqlFilter,
          enabled: link.enabled,
          pushEnabled: link.pushEnabled,
          lastSyncAt: link.lastSyncAt?.toISOString() ?? null,
          lastSyncStatus: link.lastSyncStatus ?? null,
          lastSyncError: link.lastSyncError ?? null,
          attachments: { total, stored, running },
          statusMap: (link.statusMap ?? []).map((entry) => ({
            jiraStatus: entry.name,
            status: entry.status,
            isDefault: entry.isDefault,
          })),
        },
      };
    },
  }),
  issueAreaAction({
    id: "jira.refreshStatusMap",
    mcpName: "refresh_jira_status_map",
    mcpTitle: "Refresh Jira status map",
    description:
      "Re-read a linked project's statuses from Jira and store the merged status map (choices already made are kept). For org integration admins with environment update rights on the project; waits for the person's approval with a strong sign-in.",
    input: jiraProject,
    permission: INTEGRATION_ADMIN,
    risk: "write",
    strong: true,
    idempotent: true,
    params: (input) => ({ project: input.project }),
    run: async (scope, input, via) => {
      await requireJiraAdmin(scope, via);
      const project = await resolveProject(viewerRef(scope), input.project);
      const result = await refreshJiraStatusMapFor(scope, project.id);
      if (!result.success) {
        throw toolRefused("refresh_jira_status_map", result.message);
      }
      return {
        statusMap: result.data.map((entry) => ({
          jiraStatus: entry.name,
          status: entry.status,
          isDefault: entry.isDefault,
        })),
      };
    },
  }),
  issueAreaAction({
    id: "jira.link",
    mcpName: "link_jira_project",
    mcpTitle: "Link project to Jira",
    description:
      "Link a project to a Jira project on one of Menara's Jira sites (by the site's name), or change its link: Menara then mirrors that Jira project's issues (a sweep starts at once when enabled) and, with push, sends issue edits back. With sync off, files not yet stored in Menara stop opening: check get_jira_link first. The Jira project key is checked against Jira first. For org integration admins with environment update rights on the project; waits for the person's approval with a strong sign-in.",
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
    permission: INTEGRATION_ADMIN,
    risk: "write",
    strong: true,
    params: (input) => ({
      project: input.project,
      connection: input.connection,
      jiraProject: input.jiraProjectKey,
    }),
    run: async (scope, input, via) => {
      await requireJiraAdmin(scope, via);
      const project = await resolveProject(viewerRef(scope), input.project);
      const connection = await connectionNamed(input.connection);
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
      "Remove a project's Jira link: syncing stops; the mirrored issues stay in Menara and a later link re-imports cleanly. Files not yet stored in Menara stop opening: check get_jira_link first.",
    input: jiraProject,
    permission: INTEGRATION_ADMIN,
    risk: "write",
    strong: true,
    idempotent: true,
    params: (input) => ({ project: input.project }),
    run: async (scope, input, via) => {
      await requireJiraAdmin(scope, via);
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
    permission: INTEGRATION_ADMIN,
    risk: "write",
    strong: true,
    idempotent: true,
    params: (input) => ({ project: input.project, full: String(input.full) }),
    run: async (scope, input, via) => {
      await requireJiraAdmin(scope, via);
      const project = await resolveProject(viewerRef(scope), input.project);
      succeeded(
        "sync_jira_project",
        await syncJiraProjectNowFor(scope, project.id, input.full, via),
        "Failed to queue the sync"
      );
      return { queued: project.key, full: input.full };
    },
  }),
  issueAreaAction({
    id: "jira.importHistory",
    mcpName: "import_jira_history",
    mcpTitle: "Import Jira history",
    description:
      "Queue the import of a linked project's Jira change history (status, assignee, priority and other field changes) into the issues' activity; a stopped import resumes, stored changes are skipped.",
    input: jiraProject,
    permission: INTEGRATION_ADMIN,
    risk: "write",
    strong: true,
    idempotent: true,
    params: (input) => ({ project: input.project }),
    run: async (scope, input, via) => {
      await requireJiraAdmin(scope, via);
      const project = await resolveProject(viewerRef(scope), input.project);
      succeeded(
        "import_jira_history",
        await importJiraHistoryFor(scope, project.id, via),
        "Failed to queue the history import"
      );
      return { queued: project.key };
    },
  }),
];

// Emoji reactions on a comment: anyone who reads the issue may react, as on
// the issue page. Idempotent both ways; Menara-only, no notification.
const reactionInput = z.object({
  key: issueKey,
  commentId: z
    .uuid()
    .describe("The comment's id, from get_issue (a reply's id works too)"),
  // Loosely capped: the core refuses anything but one emoji, coded
  // (invalidEmoji), which tells the agent what to fix.
  emoji: z
    .string()
    .max(MAX_EMOJI_INPUT_LENGTH)
    .describe('Exactly one emoji, e.g. "👍" or "🎉"'),
});

const reactionActions = [
  issueAreaAction({
    id: "issues.addReaction",
    mcpName: "add_comment_reaction",
    mcpTitle: "React to a comment",
    description:
      "Add the person's emoji reaction to a comment on an issue (one emoji, e.g. 👍). Adding one they already gave changes nothing. Answers the comment's reactions: each emoji with its count, whether the person reacted and who did. Anyone who can read the issue may react; nobody is notified.",
    input: reactionInput,
    permission: PROJECT_READ,
    risk: "write",
    idempotent: true,
    target: issueTarget,
    params: (input) => ({ issue: input.key, emoji: input.emoji }),
    run: async (scope, input) => {
      const issue = await issueOf(scope, input.key);
      const { reactions } = await addCommentReactionFor(
        scope,
        input.commentId,
        input.emoji,
        issue.id
      );
      return { issue: issue.key, commentId: input.commentId, reactions };
    },
  }),
  issueAreaAction({
    id: "issues.removeReaction",
    mcpName: "remove_comment_reaction",
    mcpTitle: "Remove a comment reaction",
    description:
      "Take back the person's own emoji reaction from a comment on an issue. Removing one they never gave changes nothing. Answers the comment's reactions after the change.",
    input: reactionInput,
    permission: PROJECT_READ,
    risk: "write",
    idempotent: true,
    target: issueTarget,
    params: (input) => ({ issue: input.key, emoji: input.emoji }),
    run: async (scope, input) => {
      const issue = await issueOf(scope, input.key);
      const { reactions } = await removeCommentReactionFor(
        scope,
        input.commentId,
        input.emoji,
        issue.id
      );
      return { issue: issue.key, commentId: input.commentId, reactions };
    },
  }),
];

// Editing and deleting the person's own comment, as on the issue page: the
// author only (an admin gets no extra right), never a deleted one, and a comment
// that is in Jira only while the project's link pushes. Jira takes the
// change first; a refusal changes nothing. Deleting cannot be undone
// (approval).
const commentId = z
  .uuid()
  .describe("The comment's id, from get_issue (a reply's id works too)");

const commentEditActions = [
  issueAreaAction({
    id: "issues.updateComment",
    mcpName: "update_issue_comment",
    mcpTitle: "Edit a comment",
    description:
      "Replace the text of one of the person's own comments on an issue (Markdown, mentions as [@Name](/people/<id>)). Start from the body get_issue shows and keep its file links (/api/issues/attachments/<id>); files the new text no longer links stay attached. A comment get_issue marks bodyComplete false (cut or with redacted lines) cannot be edited here: refused, coded commentBodyIncomplete (the person edits it on the issue page). Only the comment's author may; a comment synced with Jira is changed in Jira first, and only while the project's Jira link sends changes back (else refused, coded commentPushDisabled). If Jira refuses (jiraCommentRefused) or cannot be reached (jiraUnavailable), nothing changes. People newly mentioned are notified.",
    input: z.object({
      key: issueKey,
      commentId,
      body: z
        .string()
        .trim()
        .min(1)
        .max(20_000)
        .describe("The comment's new text, in Markdown"),
    }),
    permission: ISSUE_WRITE,
    risk: "write",
    target: issueTarget,
    params: (input) => ({ issue: input.key }),
    run: async (scope, input) => {
      const issue = await issueOf(scope, input.key);
      // The agent read the body through get_issue: it keeps the files its
      // text no longer links, and may not rewrite a body it saw cut.
      const { editedAt } = await updateCommentFor(
        scope,
        input.commentId,
        input.body,
        issue.id,
        [],
        { sawWholeBody: commentBodyShownWhole }
      );
      return { issue: issue.key, commentId: input.commentId, editedAt };
    },
  }),
  issueAreaAction({
    id: "issues.deleteComment",
    mcpName: "delete_issue_comment",
    mcpTitle: "Delete a comment",
    description:
      "Delete one of the person's own comments on an issue, for good. A comment with replies stays as \"Comment deleted\" so its thread is kept; its reactions and attached files go. Only the comment's author may; a comment synced with Jira is deleted in Jira first (same rules and refusals as update_issue_comment). Waits for the person's approval.",
    input: z.object({ key: issueKey, commentId }),
    permission: ISSUE_WRITE,
    risk: "destructive",
    target: issueTarget,
    params: (input) => ({ issue: input.key }),
    run: async (scope, input) => {
      const issue = await issueOf(scope, input.key);
      const { mode } = await deleteCommentFor(scope, input.commentId, issue.id);
      return { issue: issue.key, commentId: input.commentId, mode };
    },
  }),
  issueAreaAction({
    id: "issues.retryCommentPush",
    mcpName: "retry_comment_push",
    mcpTitle: "Retry sending a comment to Jira",
    description:
      "Send a comment to Jira again after its push failed (get_issue shows it with pushState failed and the reason in pushError, e.g. jiraAttachmentUploadFailed or jiraUnavailable). The comment goes back to pending and is sent in the background. Refused (commentPushNotFailed) when the comment's push did not fail.",
    input: z.object({ key: issueKey, commentId }),
    permission: ISSUE_WRITE,
    risk: "write",
    target: issueTarget,
    params: (input) => ({ issue: input.key }),
    run: async (scope, input) => {
      const issue = await issueOf(scope, input.key);
      const { pushState } = await retryCommentPushFor(
        scope,
        input.commentId,
        issue.id
      );
      return { issue: issue.key, commentId: input.commentId, pushState };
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
    id: "issueTestRuns.list",
    mcpName: "list_issue_test_runs",
    mcpTitle: "List issue test runs",
    description:
      "List the test runs QA recorded against an issue, newest first (status pass or fail, the tester's note, when), as the issue page shows them. Record one with record_test_run.",
    input: z.object({ key: issueKey }),
    permission: PROJECT_READ,
    risk: "read",
    outputFilter: { secretLines: ["description"] },
    target: issueTarget,
    params: (input) => ({ issue: input.key }),
    run: async (scope, input) => {
      const issue = await issueOf(scope, input.key);
      const rows = await listIssueTestRunsFor(scope, issue.id);
      return {
        issue: input.key,
        testRuns: rows.map((row) => ({
          runId: row.id,
          status: row.status,
          description: row.description,
          runAt: row.runAt.toISOString(),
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
      "Delete a file uploaded to an issue in Menara, for good. Attachments mirrored from Jira cannot be deleted here (they are deleted in Jira). Name it by its id and file name from list_issue_attachments. Waits for the person's approval.",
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
  ...reactionActions,
  ...commentEditActions,
];
