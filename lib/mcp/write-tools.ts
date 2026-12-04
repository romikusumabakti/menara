import type { McpServer } from "@modelcontextprotocol/server";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { WriteVia } from "@/lib/activity";
import { issueUrl } from "@/lib/assistant/tools/links";
import { loadProjectEntries, visibleProjects } from "@/lib/assistant/viewer";
import { db } from "@/lib/db";
import { deployTargets, environments, labels } from "@/lib/db/schema";
import { resolveEnvironmentBySlug } from "@/lib/environment-slug";
import { issueKey } from "@/lib/issue-key";
import {
  issuePrioritySchema,
  issueStatusSchema,
  issueTypeSchema,
} from "@/lib/validation";
import { deployTagFor, rollbackTargetFor } from "@/server/services/deploys";
import {
  addCommentFor,
  createIssueFor,
  updateIssueFor,
} from "@/server/services/issues";
import { setIssueLabelsFor } from "@/server/services/labels";
import { assertAgentWritableEnvironment } from "./environment-rule";
import type { McpCaller } from "./gate";
import {
  describeWithScope,
  mayList,
  scopeChallengeFor,
  type WriteToolName,
} from "./tool-access";
import {
  refuseAction,
  resolveAssignee,
  resolveIssue,
  runnerFor,
  ToolRefusal,
  toolOk,
  unknownName,
} from "./tool-kit";
import { registerIssueTools } from "./tools/issues";
import { registerKnowledgeTools } from "./tools/knowledge";

// Menara's write tools over MCP. Each one resolves the names an agent knows
// (project key, issue key, environment slug, component, label, email) inside
// the viewer's scope, then calls the same scope-taking core the UI's routes
// call, so permissions, validation and the activity row are the UI's; the
// row also names the MCP client (`via`). Deploy and rollback first pass the
// agent environment rule (lib/mcp/environment-rule). A tool is registered
// when the caller's role could use it (lib/mcp/tool-access#mayList); its
// scope is checked before the call reaches it (server/routes/mcp).

// --- Name resolution, inside the viewer's scope -----------------------------

type Project = { id: string; key: string };

/** A project the viewer sees, by key (any case). */
async function resolveProject(
  caller: McpCaller,
  projectKey: string
): Promise<Project> {
  const visible = visibleProjects(caller.viewer, await loadProjectEntries());
  const key = projectKey.trim().toUpperCase();
  const project = visible.find((p) => p.key.toUpperCase() === key);
  if (!project) {
    throw unknownName(
      "unknownProject",
      "project",
      projectKey,
      visible.map((p) => p.key)
    );
  }
  return project;
}

/**
 * An environment of the project, by slug: its current one, or one it had
 * before a rename (as a `/KEY/slug` link resolves).
 */
async function resolveEnvironment(
  project: Project,
  slug: string
): Promise<{ id: string }> {
  const resolved = await resolveEnvironmentBySlug(project.id, slug.trim());
  // An alias keeps naming an environment that moved to another project,
  // which the viewer may not see: only this project's count.
  if (resolved && resolved.environment.projectId === project.id) {
    return resolved.environment;
  }
  const rows = await db
    .select({ slug: environments.slug })
    .from(environments)
    .where(eq(environments.projectId, project.id))
    .orderBy(asc(environments.slug));
  throw unknownName(
    "unknownEnvironment",
    `environment in ${project.key}`,
    slug,
    rows.map((row) => row.slug)
  );
}

/** The deploy target of `component` in the environment. */
async function resolveTarget(
  environmentId: string,
  environmentSlug: string,
  component: string
): Promise<{ id: string }> {
  const rows = await db
    .select({ id: deployTargets.id, componentKey: deployTargets.componentKey })
    .from(deployTargets)
    .where(eq(deployTargets.environmentId, environmentId))
    .orderBy(asc(deployTargets.componentKey));
  const target = rows.find((row) => row.componentKey === component.trim());
  if (!target) {
    throw unknownName(
      "unknownComponent",
      `component deployed to ${environmentSlug}`,
      component,
      rows.map((row) => row.componentKey)
    );
  }
  return target;
}

/** Workspace labels by name (any case), in the given order, once each. */
async function resolveLabels(names: string[]): Promise<string[]> {
  const rows = await db
    .select({ id: labels.id, name: labels.name })
    .from(labels)
    .orderBy(asc(labels.name));
  const ids: string[] = [];
  for (const name of names) {
    const wanted = name.trim().toLowerCase();
    const label = rows.find((row) => row.name.toLowerCase() === wanted);
    if (!label) {
      throw unknownName(
        "unknownLabel",
        "label",
        name,
        rows.map((row) => row.name)
      );
    }
    if (!ids.includes(label.id)) ids.push(label.id);
  }
  return ids;
}

// --- Inputs -----------------------------------------------------------------

const projectKey = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .describe("Project key, e.g. ACME");
const issueKeyInput = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .describe("Issue key, e.g. ACME-12, or the Jira key of a mirrored issue");
const environmentSlug = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .describe("Environment slug within the project, e.g. qa");
const labelNames = z
  .array(z.string().trim().min(1).max(100))
  .max(100)
  .describe("Workspace label names");

const createIssueInput = z.object({
  projectKey,
  title: z.string().trim().min(1).max(300),
  description: z.string().max(20_000).optional(),
  type: issueTypeSchema.optional(),
  priority: issuePrioritySchema.optional(),
  assigneeEmail: z.string().trim().min(1).max(320).optional(),
  environmentSlug: environmentSlug.optional(),
  labelNames: labelNames.optional(),
});

const updateIssueInput = z.object({
  key: issueKeyInput,
  title: z.string().trim().min(1).max(300).optional(),
  description: z.string().max(20_000).optional(),
  status: issueStatusSchema.optional(),
  priority: issuePrioritySchema.optional(),
  assigneeEmail: z
    .string()
    .trim()
    .min(1)
    .max(320)
    .nullable()
    .optional()
    .describe("The assignee's email; null unassigns"),
  labelNames: labelNames
    .optional()
    .describe("Replaces the issue's labels; [] removes them all"),
});

const addCommentInput = z.object({
  key: issueKeyInput,
  body: z.string().min(1).max(20_000).describe("Markdown, 1–20,000 characters"),
});

const deployInput = z.object({
  projectKey,
  environmentSlug,
  component: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("Component key of the deploy target"),
  tag: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("A CI build tag of the target's branch"),
});

const rollbackInput = deployInput.omit({ tag: true });

// --- Tools ------------------------------------------------------------------

/** The issue as a write tool returns it. */
function issueSummary(
  key: string,
  issue: { title: string; status: string; type: string; priority: string }
) {
  return {
    key,
    url: issueUrl(key),
    title: issue.title,
    status: issue.status,
    type: issue.type,
    priority: issue.priority,
  };
}

/** Registers the write tools the caller's role could use on `server`. */
export function registerWriteTools(server: McpServer, caller: McpCaller): void {
  const scope = caller.viewer.scope;
  const via: WriteVia = {
    client: caller.clientName,
    clientId: caller.clientId,
  };
  const allowed = (name: WriteToolName) => mayList(caller, name);

  const run = runnerFor(caller);

  if (allowed("create_issue")) {
    server.registerTool(
      "create_issue",
      {
        title: "Create issue",
        description: describeWithScope(
          "create_issue",
          "Create an issue in a project. Names (assignee email, environment slug, label names) are resolved in the project; an unknown one is refused with the valid names."
        ),
        inputSchema: createIssueInput,
        scopeChallenge: scopeChallengeFor(caller, "create_issue"),
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          destructiveHint: false,
        },
      },
      run("create_issue", async (input: z.infer<typeof createIssueInput>) => {
        const project = await resolveProject(caller, input.projectKey);
        const data = {
          projectId: project.id,
          title: input.title,
          ...(input.description !== undefined && {
            description: input.description,
          }),
          ...(input.type && { type: input.type }),
          ...(input.priority && { priority: input.priority }),
          ...(input.assigneeEmail && {
            assigneeId: await resolveAssignee(project.id, input.assigneeEmail),
          }),
          ...(input.environmentSlug && {
            environmentId: (
              await resolveEnvironment(project, input.environmentSlug)
            ).id,
          }),
          ...(input.labelNames && {
            labelIds: await resolveLabels(input.labelNames),
          }),
        };
        const response = await createIssueFor(scope, data, via);
        if (!response.success) refuseAction(response);
        return toolOk(
          issueSummary(
            issueKey({
              projectKey: project.key,
              number: response.data.number,
              jiraKey: response.data.jiraKey,
            }),
            response.data
          )
        );
      })
    );
  }

  if (allowed("update_issue")) {
    server.registerTool(
      "update_issue",
      {
        title: "Update issue",
        description: describeWithScope(
          "update_issue",
          "Change an issue's title, description, status, priority, assignee or labels. Only the fields given change; assigneeEmail null unassigns, labelNames replaces the label set."
        ),
        inputSchema: updateIssueInput,
        scopeChallenge: scopeChallengeFor(caller, "update_issue"),
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      run("update_issue", async (input: z.infer<typeof updateIssueInput>) => {
        const issue = await resolveIssue(caller, input.key);
        const changes = {
          ...(input.title !== undefined && { title: input.title }),
          ...(input.description !== undefined && {
            description: input.description,
          }),
          ...(input.status && { status: input.status }),
          ...(input.priority && { priority: input.priority }),
          ...(input.assigneeEmail !== undefined && {
            assigneeId:
              input.assigneeEmail === null
                ? null
                : await resolveAssignee(issue.projectId, input.assigneeEmail),
          }),
        };
        const labelIds =
          input.labelNames && (await resolveLabels(input.labelNames));
        if (Object.keys(changes).length === 0 && !labelIds) {
          throw new ToolRefusal(
            "nothingToUpdate",
            "Give at least one field to change."
          );
        }
        let summary: Record<string, unknown> = { key: issue.key };
        if (Object.keys(changes).length > 0) {
          const response = await updateIssueFor(scope, issue.id, changes, via);
          if (!response.success) refuseAction(response);
          summary = issueSummary(issue.key, response.data);
        }
        if (labelIds) {
          const labelled = await setIssueLabelsFor(
            scope,
            issue.id,
            labelIds,
            via
          );
          if (!labelled.success) {
            throw new ToolRefusal(
              "labelsNotSaved",
              "Failed to set the labels."
            );
          }
          summary.labelNames = input.labelNames;
        }
        return toolOk(summary);
      })
    );
  }

  if (allowed("add_issue_comment")) {
    server.registerTool(
      "add_issue_comment",
      {
        title: "Comment on issue",
        description: describeWithScope(
          "add_issue_comment",
          "Add a comment (Markdown) to an issue."
        ),
        inputSchema: addCommentInput,
        scopeChallenge: scopeChallengeFor(caller, "add_issue_comment"),
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          destructiveHint: false,
        },
      },
      run(
        "add_issue_comment",
        async (input: z.infer<typeof addCommentInput>) => {
          const issue = await resolveIssue(caller, input.key);
          const response = await addCommentFor(
            scope,
            issue.id,
            input.body,
            via
          );
          if (!response.success) {
            refuseAction({ message: response.message ?? "Comment not added" });
          }
          return toolOk({ key: issue.key, commented: true });
        }
      )
    );
  }

  /** The target of a deploy or rollback, after the agent environment rule. */
  const writableTarget = async (input: z.infer<typeof rollbackInput>) => {
    const project = await resolveProject(caller, input.projectKey);
    const environment = await resolveEnvironment(
      project,
      input.environmentSlug
    );
    await assertAgentWritableEnvironment(environment.id);
    return resolveTarget(
      environment.id,
      input.environmentSlug,
      input.component
    );
  };

  if (allowed("deploy")) {
    server.registerTool(
      "deploy",
      {
        title: "Deploy build",
        description: describeWithScope(
          "deploy",
          "Deploy a CI build tag of the target's branch to a component of a dev, qa or sandbox environment. Other environments are refused (mcpEnvironmentReadOnly); use the web UI for them."
        ),
        inputSchema: deployInput,
        scopeChallenge: scopeChallengeFor(caller, "deploy"),
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          destructiveHint: true,
        },
      },
      run("deploy", async (input: z.infer<typeof deployInput>) => {
        const target = await writableTarget(input);
        const queued = await deployTagFor(scope, target.id, input.tag, via);
        return toolOk({ ...queued, tag: input.tag });
      })
    );
  }

  if (allowed("rollback")) {
    server.registerTool(
      "rollback",
      {
        title: "Roll back",
        description: describeWithScope(
          "rollback",
          "Deploy the component's previous successful tag again, on a dev, qa or sandbox environment. Other environments are refused (mcpEnvironmentReadOnly)."
        ),
        inputSchema: rollbackInput,
        scopeChallenge: scopeChallengeFor(caller, "rollback"),
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          destructiveHint: true,
        },
      },
      run("rollback", async (input: z.infer<typeof rollbackInput>) => {
        const target = await writableTarget(input);
        return toolOk(await rollbackTargetFor(scope, target.id, via));
      })
    );
  }

  registerIssueTools(server, caller, run, allowed);
  registerKnowledgeTools(server, caller, run, allowed);
}
