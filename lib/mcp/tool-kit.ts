import type { CallToolResult } from "@modelcontextprotocol/server";
import { and, asc, eq, sql } from "drizzle-orm";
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
import { issueKey } from "@/lib/issue-key";
import { resolveIssueKeyFor } from "@/server/services/issues";

// What the agent tool cores share: the refusal type, the result shapes, and
// the name resolvers that work inside the viewer's scope.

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

/** A core's ActionResponse failure: its code, or a generic one. */
export function refuseAction(response: {
  message: string;
  code?: string;
}): never {
  throw new ToolRefusal(response.code ?? "invalidRequest", response.message);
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

/**
 * A tool as agents see it: its name, MCP title, description and input, and
 * the MCP hints it has always carried (idempotent; destructive for a write
 * that changes what is running). The action registry (lib/actions/areas)
 * defines each tool from its spec; the MCP adapter (lib/mcp/action-tools)
 * lists it from the action.
 */
export type ToolSpec<I extends z.ZodType> = {
  name: string;
  title: string;
  description: string;
  input: I;
  idempotent?: true;
  destructiveHint?: true;
};

/**
 * The agent environment rule (lib/actions/environment-rule) as the
 * description of every tool that acts on an environment states it.
 */
export const AGENT_ENVIRONMENT_RULE =
  "On a dev, qa or sandbox environment it runs at once; on a demo environment it waits for the person's approval. Release and prod environments, and environments without a kind, are refused (agentEnvironmentReadOnly), except for an org admin or infra, whose call waits for an approval.";
