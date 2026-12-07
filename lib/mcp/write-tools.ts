import type { McpServer } from "@modelcontextprotocol/server";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { WriteVia } from "@/lib/activity";
import { issueUrl } from "@/lib/assistant/tools/links";
import { db } from "@/lib/db";
import { deployTargets, labels } from "@/lib/db/schema";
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
import { mayList, type WriteToolName } from "./tool-access";
import {
  type Project,
  refuseAction,
  registerSpecTool,
  resolveAssignee,
  resolveEnvironment,
  resolveIssue,
  resolveProject,
  runnerFor,
  ToolRefusal,
  type ToolSpec,
  unknownName,
  type ViewerRef,
} from "./tool-kit";
import { registerIssueTools } from "./tools/issues";
import { registerKnowledgeTools } from "./tools/knowledge";
import { registerOperationTools } from "./tools/operations";

// Menara's write tools over MCP. Each one resolves the names an agent knows
// (project key, issue key, environment slug, component, label, email) inside
// the viewer's scope, then calls the same scope-taking core the UI's routes
// call, so permissions, validation and the activity row are the UI's; the
// row also names the MCP client (`via`). Deploy and rollback first pass the
// agent environment rule (lib/mcp/environment-rule). A tool is registered
// when the caller's role could use it (lib/mcp/tool-access#mayList); its
// scope is checked before the call reaches it (server/routes/mcp). Each
// tool's spec and core are exported: the action registry (lib/actions/areas)
// defines the same tools from them.

// --- Name resolution, inside the viewer's scope -----------------------------

/** The deploy target of `component` in the environment. */
export async function resolveTarget(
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

export const createIssueInput = z.object({
  projectKey,
  title: z.string().trim().min(1).max(300),
  description: z.string().max(20_000).optional(),
  type: issueTypeSchema.optional(),
  priority: issuePrioritySchema.optional(),
  assigneeEmail: z.string().trim().min(1).max(320).optional(),
  environmentSlug: environmentSlug.optional(),
  labelNames: labelNames.optional(),
});

export const updateIssueInput = z.object({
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

export const addCommentInput = z.object({
  key: issueKeyInput,
  body: z.string().min(1).max(20_000).describe("Markdown, 1–20,000 characters"),
});

export const deployInput = z.object({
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

export const rollbackInput = deployInput.omit({ tag: true });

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

const WRITE = {
  readOnlyHint: false,
  openWorldHint: false,
  destructiveHint: false,
} as const;

export const createIssueSpec = {
  name: "create_issue",
  title: "Create issue",
  description:
    "Create an issue in a project. Names (assignee email, environment slug, label names) are resolved in the project; an unknown one is refused with the valid names.",
  input: createIssueInput,
  annotations: WRITE,
} as const satisfies ToolSpec<typeof createIssueInput>;

export async function createIssueCore(
  who: ViewerRef,
  input: z.infer<typeof createIssueInput>,
  via: WriteVia | undefined
): Promise<Record<string, unknown>> {
  const project = await resolveProject(who, input.projectKey);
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
      environmentId: (await resolveEnvironment(project, input.environmentSlug))
        .id,
    }),
    ...(input.labelNames && {
      labelIds: await resolveLabels(input.labelNames),
    }),
  };
  const response = await createIssueFor(who.viewer.scope, data, via);
  if (!response.success) refuseAction(response);
  return issueSummary(
    issueKey({
      projectKey: project.key,
      number: response.data.number,
      jiraKey: response.data.jiraKey,
    }),
    response.data
  );
}

export const updateIssueSpec = {
  name: "update_issue",
  title: "Update issue",
  description:
    "Change an issue's title, description, status, priority, assignee or labels. Only the fields given change; assigneeEmail null unassigns, labelNames replaces the label set.",
  input: updateIssueInput,
  annotations: { ...WRITE, idempotentHint: true },
} as const satisfies ToolSpec<typeof updateIssueInput>;

export async function updateIssueCore(
  who: ViewerRef,
  input: z.infer<typeof updateIssueInput>,
  via: WriteVia | undefined
): Promise<Record<string, unknown>> {
  const scope = who.viewer.scope;
  const issue = await resolveIssue(who, input.key);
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
  const labelIds = input.labelNames && (await resolveLabels(input.labelNames));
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
    const labelled = await setIssueLabelsFor(scope, issue.id, labelIds, via);
    if (!labelled.success) {
      throw new ToolRefusal("labelsNotSaved", "Failed to set the labels.");
    }
    summary.labelNames = input.labelNames;
  }
  return summary;
}

export const addCommentSpec = {
  name: "add_issue_comment",
  title: "Comment on issue",
  description: "Add a comment (Markdown) to an issue.",
  input: addCommentInput,
  annotations: WRITE,
} as const satisfies ToolSpec<typeof addCommentInput>;

export async function addCommentCore(
  who: ViewerRef,
  input: z.infer<typeof addCommentInput>,
  via: WriteVia | undefined
): Promise<Record<string, unknown>> {
  const issue = await resolveIssue(who, input.key);
  const response = await addCommentFor(
    who.viewer.scope,
    issue.id,
    input.body,
    via
  );
  if (!response.success) {
    refuseAction({ message: response.message ?? "Comment not added" });
  }
  return { key: issue.key, commented: true };
}

/** A deploy or rollback's environment, by project key and slug. */
export type DeployEnvironment = { project: Project; id: string };

/** The environment a deploy or rollback names, without the environment rule. */
export async function resolveDeployEnvironment(
  who: ViewerRef,
  input: { projectKey: string; environmentSlug: string }
): Promise<DeployEnvironment> {
  const project = await resolveProject(who, input.projectKey);
  const environment = await resolveEnvironment(project, input.environmentSlug);
  return { project, id: environment.id };
}

export const deploySpec = {
  name: "deploy",
  title: "Deploy build",
  description:
    "Deploy a CI build tag of the target's branch to a component of a dev, qa or sandbox environment. Other environments are refused (mcpEnvironmentReadOnly); use the web UI for them.",
  input: deployInput,
  annotations: { ...WRITE, destructiveHint: true },
} as const satisfies ToolSpec<typeof deployInput>;

/** Deploys the tag; the environment rule has been applied by the caller. */
export async function deployCore(
  who: ViewerRef,
  env: { id: string },
  input: z.infer<typeof deployInput>,
  via: WriteVia | undefined
): Promise<Record<string, unknown>> {
  const target = await resolveTarget(
    env.id,
    input.environmentSlug,
    input.component
  );
  const queued = await deployTagFor(
    who.viewer.scope,
    target.id,
    input.tag,
    via
  );
  return { ...queued, tag: input.tag };
}

export const rollbackSpec = {
  name: "rollback",
  title: "Roll back",
  description:
    "Deploy the component's previous successful tag again, on a dev, qa or sandbox environment. Other environments are refused (mcpEnvironmentReadOnly).",
  input: rollbackInput,
  annotations: { ...WRITE, destructiveHint: true },
} as const satisfies ToolSpec<typeof rollbackInput>;

/** Rolls back; the environment rule has been applied by the caller. */
export async function rollbackCore(
  who: ViewerRef,
  env: { id: string },
  input: z.infer<typeof rollbackInput>,
  via: WriteVia | undefined
): Promise<Record<string, unknown>> {
  const target = await resolveTarget(
    env.id,
    input.environmentSlug,
    input.component
  );
  return rollbackTargetFor(who.viewer.scope, target.id, via);
}

/** Registers the write tools the caller's role could use on `server`. */
export function registerWriteTools(server: McpServer, caller: McpCaller): void {
  const via: WriteVia = {
    client: caller.clientName,
    clientId: caller.clientId,
  };
  const allowed = (name: WriteToolName) => mayList(caller, name);

  const run = runnerFor(caller);

  if (allowed("create_issue")) {
    registerSpecTool(server, caller, run, createIssueSpec, (input) =>
      createIssueCore(caller, input, via)
    );
  }

  if (allowed("update_issue")) {
    registerSpecTool(server, caller, run, updateIssueSpec, (input) =>
      updateIssueCore(caller, input, via)
    );
  }

  if (allowed("add_issue_comment")) {
    registerSpecTool(server, caller, run, addCommentSpec, (input) =>
      addCommentCore(caller, input, via)
    );
  }

  /** The environment of a deploy or rollback, after the agent environment rule. */
  const writable = async (input: z.infer<typeof rollbackInput>) => {
    const env = await resolveDeployEnvironment(caller, input);
    await assertAgentWritableEnvironment(env.id);
    return env;
  };

  if (allowed("deploy")) {
    registerSpecTool(server, caller, run, deploySpec, async (input) =>
      deployCore(caller, await writable(input), input, via)
    );
  }

  if (allowed("rollback")) {
    registerSpecTool(server, caller, run, rollbackSpec, async (input) =>
      rollbackCore(caller, await writable(input), input, via)
    );
  }

  registerIssueTools(server, caller, run, allowed);
  registerKnowledgeTools(server, caller, run, allowed);
  registerOperationTools(server, caller, run, allowed);
}
