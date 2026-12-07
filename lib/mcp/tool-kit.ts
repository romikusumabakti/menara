import type {
  CallToolResult,
  McpServer,
  ToolAnnotations,
} from "@modelcontextprotocol/server";
import { and, asc, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import { assignableUsersWhere } from "@/lib/assignees";
import {
  type AssistantViewer,
  loadProjectEntries,
  visibleProjects,
} from "@/lib/assistant/viewer";
import { db } from "@/lib/db";
import { environments, issues, projectMembers, users } from "@/lib/db/schema";
import { resolveEnvironmentBySlug } from "@/lib/environment-slug";
import { errorSummary } from "@/lib/error-summary";
import { issueKey } from "@/lib/issue-key";
import { CodedHTTPException, refusalCode } from "@/server/errors";
import { resolveIssueKeyFor } from "@/server/services/issues";
import type { McpCaller } from "./gate";
import { logCall } from "./read-tools";
import { describeWithScope, scopeChallengeFor } from "./tool-access";

// What every MCP write tool shares: the refusal type, the result shapes, the
// per-call runner with its error mapping, and the name resolvers that work
// inside the viewer's scope.

/**
 * Whom a tool core resolves names for: the MCP caller, or the viewer of an
 * agent action (lib/actions/areas).
 */
export type ViewerRef = { viewer: AssistantViewer };

/** How many valid names an "unknown name" error lists. */
const MAX_VALID_NAMES = 20;

/** A refusal the tool answers itself, as `"<code>: <message>"`. */
export class ToolRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly params: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "ToolRefusal";
  }
}

export function unknownName(
  code: string,
  what: string,
  name: string,
  valid: string[]
): ToolRefusal {
  const listed = valid.slice(0, MAX_VALID_NAMES);
  const more = valid.length > listed.length ? ", …" : "";
  return new ToolRefusal(
    code,
    listed.length > 0
      ? `No ${what} "${name}". Valid: ${listed.join(", ")}${more}`
      : `No ${what} "${name}", and none to choose from.`,
    { name, valid: listed }
  );
}

export function toolError(
  code: string,
  message: string,
  params: Record<string, unknown> = {}
): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: `${code}: ${message}` }],
    structuredContent: { code, params },
  };
}

export function toolOk(data: Record<string, unknown>): CallToolResult {
  return {
    structuredContent: data,
    content: [{ type: "text", text: JSON.stringify(data) }],
  };
}

/** A core's ActionResponse failure: its code, or a generic one. */
export function refuseAction(response: {
  message: string;
  code?: string;
}): never {
  throw new ToolRefusal(response.code ?? "invalidRequest", response.message);
}

/** Maps what a tool body threw to its MCP result; anything unknown is logged. */
export function errorResult(tool: string, error: unknown): CallToolResult {
  if (error instanceof ToolRefusal) {
    return toolError(error.code, error.message, error.params);
  }
  if (error instanceof HTTPException) {
    const code = refusalCode(error);
    const params =
      error instanceof CodedHTTPException ? (error.params ?? {}) : {};
    return toolError(code, error.message || code, params);
  }
  console.error(`[mcp] tool ${tool} failed: ${errorSummary(error)}`);
  return {
    isError: true,
    content: [{ type: "text", text: `${tool} failed unexpectedly` }],
  };
}

const ISSUE_KEY = /^([A-Z][A-Z0-9_]*)-([1-9][0-9]{0,8})$/;

export type IssueTarget = { projectKey: string; number: number };

/** The project key and number a key names ("ACME-12", or a mirrored Jira key), else a refusal. */
export async function issueTargetOf(
  caller: ViewerRef,
  key: string
): Promise<IssueTarget> {
  const match = ISSUE_KEY.exec(key.trim().toUpperCase());
  const resolved = await resolveIssueKeyFor(caller.viewer.scope, key);
  const target =
    resolved ??
    (match?.[1] && match[2]
      ? { projectKey: match[1], number: Number(match[2]) }
      : null);
  if (!target) {
    throw new ToolRefusal(
      "invalidIssueKey",
      `"${key}" is not an issue key like ACME-12.`,
      { key }
    );
  }
  return target;
}

/**
 * An issue the viewer sees, by Menara key ("ACME-12") or the Jira key of a
 * mirrored one ("BETA-7"). `key` is the key to show: the Jira key when mirrored.
 */
export async function resolveIssue(
  caller: ViewerRef,
  key: string
): Promise<{ id: string; projectId: string; key: string }> {
  const target = await issueTargetOf(caller, key);
  const notFound = new ToolRefusal("issueNotFound", `Issue ${key} not found.`, {
    key,
  });
  const visible = visibleProjects(caller.viewer, await loadProjectEntries());
  const project = visible.find(
    (p) => p.key.toUpperCase() === target.projectKey.toUpperCase()
  );
  if (!project) throw notFound;
  const [issue] = await db
    .select({ id: issues.id, jiraKey: issues.jiraKey })
    .from(issues)
    .where(
      and(eq(issues.projectId, project.id), eq(issues.number, target.number))
    )
    .limit(1);
  if (!issue) throw notFound;
  return {
    id: issue.id,
    projectId: project.id,
    key: issueKey({
      projectKey: project.key,
      number: target.number,
      jiraKey: issue.jiraKey,
    }),
  };
}

export type Project = { id: string; key: string };

/** A project the viewer sees, by key (any case). */
export async function resolveProject(
  caller: ViewerRef,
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
export async function resolveEnvironment(
  project: Project,
  slug: string
): Promise<{ id: string; slug: string }> {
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

/** A user the issue may be assigned to in the project, by email (any case). */
export async function resolveAssignee(
  projectId: string,
  email: string
): Promise<string> {
  const rows = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(assignableUsersWhere(eq(projectMembers.projectId, projectId)))
    .orderBy(asc(sql`lower(${users.email})`));
  const wanted = email.trim().toLowerCase();
  const user = rows.find((row) => row.email.toLowerCase() === wanted);
  if (!user) {
    throw unknownName(
      "unknownAssignee",
      "assignable user with the email",
      email,
      rows.map((row) => row.email)
    );
  }
  return user.id;
}

/** Runs a tool body with the per-call log line and the error mapping. */
export const runnerFor =
  (caller: McpCaller) =>
  <I>(name: string, body: (input: I) => Promise<CallToolResult>) =>
  async (input: I): Promise<CallToolResult> => {
    const startedAt = performance.now();
    let result: CallToolResult;
    try {
      result = await body(input);
    } catch (error) {
      result = errorResult(name, error);
    }
    logCall(name, caller, startedAt, result.isError ? "error" : "ok");
    return result;
  };

/**
 * A tool as agents see it: its name, title, description, input and MCP
 * annotations. The MCP server registers it (registerSpecTool); the action
 * registry (lib/actions/areas) defines the same tool from it.
 */
export type ToolSpec<I extends z.ZodType> = {
  name: string;
  title: string;
  description: string;
  input: I;
  annotations: ToolAnnotations;
};

/** Registers `spec` on `server`, answering with what `body` returns. */
export function registerSpecTool<I extends z.ZodType>(
  server: McpServer,
  caller: McpCaller,
  run: ReturnType<typeof runnerFor>,
  spec: ToolSpec<I>,
  body: (input: z.infer<I>) => Promise<Record<string, unknown>>
): void {
  server.registerTool(
    spec.name,
    {
      title: spec.title,
      description: describeWithScope(spec.name, spec.description),
      // Widened for the SDK's overloads; the SDK validates with it before
      // the handler, so the handler's input is the schema's output.
      inputSchema: spec.input as z.ZodType,
      scopeChallenge: scopeChallengeFor(caller, spec.name),
      annotations: spec.annotations,
    },
    run(spec.name, async (input: unknown) =>
      toolOk(await body(input as z.infer<I>))
    )
  );
}
