import type { McpServer } from "@modelcontextprotocol/server";
import { and, eq, or } from "drizzle-orm";
import { z } from "zod";
import type { WriteVia } from "@/lib/activity";
import { issueUrl } from "@/lib/assistant/tools/links";
import { loadProjectEntries, visibleProjects } from "@/lib/assistant/viewer";
import { db } from "@/lib/db";
import { issues } from "@/lib/db/schema";
import { issueKey } from "@/lib/issue-key";
import { issueStatusSchema } from "@/lib/validation";
import { bulkSetAssigneeFor, bulkSetStatusFor } from "@/server/services/issues";
import { recordTestRunFor } from "@/server/services/test-runs";
import type { McpCaller } from "../gate";
import {
  describeWithScope,
  scopeChallengeFor,
  type WriteToolName,
} from "../tool-access";
import {
  issueTargetOf,
  refuseAction,
  resolveAssignee,
  resolveIssue,
  type runnerFor,
  ToolRefusal,
  toolOk,
} from "../tool-kit";

// Issue write tools beyond the single-issue ones in write-tools: a bulk change
// and a QA test result. Same shape as those: names in, cores called with the
// caller's scope and `via`, compact JSON out.

const MAX_BULK_KEYS = 100;

const bulkInput = z.object({
  keys: z
    .array(z.string().trim().min(1).max(60))
    .min(1)
    .max(MAX_BULK_KEYS)
    .describe("Issue keys, e.g. ACME-12 (1–100)"),
  status: issueStatusSchema.optional(),
  assignee: z
    .string()
    .trim()
    .min(1)
    .max(320)
    .optional()
    .describe('An email, or "none" to unassign'),
});

const testRunInput = z.object({
  key: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .describe(
      "Issue key, e.g. ACME-12; the issue must be pinned to an environment"
    ),
  passed: z.boolean().describe("Whether the test passed"),
  note: z.string().trim().max(20_000).optional().describe("What was observed"),
});

/**
 * The issues the keys name, all inside the viewer's projects, in key order.
 * One refusal lists every key that is invalid or not found, so nothing is
 * changed on a partial match.
 */
async function resolveIssues(
  caller: McpCaller,
  keys: string[]
): Promise<{ id: string; projectId: string; key: string }[]> {
  const visible = visibleProjects(caller.viewer, await loadProjectEntries());
  const wanted: { key: string; projectId: string; number: number }[] = [];
  const unknown: string[] = [];
  for (const key of keys) {
    let target: Awaited<ReturnType<typeof issueTargetOf>>;
    try {
      target = await issueTargetOf(caller, key);
    } catch (error) {
      if (error instanceof ToolRefusal) {
        unknown.push(key);
        continue;
      }
      throw error;
    }
    const project = visible.find(
      (p) => p.key.toUpperCase() === target.projectKey.toUpperCase()
    );
    if (project) {
      wanted.push({ key, projectId: project.id, number: target.number });
    } else {
      unknown.push(key);
    }
  }
  const rows =
    wanted.length === 0
      ? []
      : await db
          .select({
            id: issues.id,
            projectId: issues.projectId,
            number: issues.number,
            jiraKey: issues.jiraKey,
          })
          .from(issues)
          .where(
            or(
              ...wanted.map((w) =>
                and(
                  eq(issues.projectId, w.projectId),
                  eq(issues.number, w.number)
                )
              )
            )
          );
  const found: { id: string; projectId: string; key: string }[] = [];
  for (const w of wanted) {
    const row = rows.find(
      (r) => r.projectId === w.projectId && r.number === w.number
    );
    const project = visible.find((p) => p.id === w.projectId);
    if (!(row && project)) {
      unknown.push(w.key);
      continue;
    }
    found.push({
      id: row.id,
      projectId: w.projectId,
      key: issueKey({
        projectKey: project.key,
        number: w.number,
        jiraKey: row.jiraKey,
      }),
    });
  }
  if (unknown.length > 0) {
    const inOrder = keys.filter((key) => unknown.includes(key));
    throw new ToolRefusal(
      "unknownIssues",
      `No issue found for: ${inOrder.join(", ")}. Nothing was changed.`,
      { keys: inOrder }
    );
  }
  return found;
}

/** Registers the bulk and test-run tools the caller's role could use. */
export function registerIssueTools(
  server: McpServer,
  caller: McpCaller,
  run: ReturnType<typeof runnerFor>,
  allowed: (name: WriteToolName) => boolean
): void {
  const scope = caller.viewer.scope;
  const via: WriteVia = {
    client: caller.clientName,
    clientId: caller.clientId,
  };

  if (allowed("bulk_update_issues")) {
    server.registerTool(
      "bulk_update_issues",
      {
        title: "Update issues in bulk",
        description: describeWithScope(
          "bulk_update_issues",
          "Set one status, or one assignee, on up to 100 issues at once. Give exactly one of status and assignee (an email, or none to unassign). All or nothing: an unknown key or an issue you may not change refuses the whole call."
        ),
        inputSchema: bulkInput,
        scopeChallenge: scopeChallengeFor(caller, "bulk_update_issues"),
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      run("bulk_update_issues", async (input: z.infer<typeof bulkInput>) => {
        if ((input.status === undefined) === (input.assignee === undefined)) {
          throw new ToolRefusal(
            "oneChangeRequired",
            "Give exactly one of status and assignee."
          );
        }
        const found = await resolveIssues(caller, input.keys);
        const ids = [...new Set(found.map((issue) => issue.id))];
        const keys = found.map((issue) => ({
          key: issue.key,
          url: issueUrl(issue.key),
        }));
        if (input.status !== undefined) {
          const response = await bulkSetStatusFor(
            scope,
            ids,
            input.status,
            via
          );
          if (!response.success)
            refuseAction({ message: response.message ?? "Status not changed" });
          return toolOk({
            updated: ids.length,
            keys: keys.map((k) => k.key),
            links: keys,
            status: input.status,
          });
        }
        const email = input.assignee as string;
        let assigneeId: string | null = null;
        if (email.toLowerCase() !== "none") {
          for (const projectId of new Set(found.map((i) => i.projectId))) {
            assigneeId = await resolveAssignee(projectId, email);
          }
        }
        const response = await bulkSetAssigneeFor(scope, ids, assigneeId, via);
        if (!response.success)
          refuseAction({ message: response.message ?? "Assignee not changed" });
        return toolOk({
          updated: ids.length,
          keys: keys.map((k) => k.key),
          links: keys,
          assignee: assigneeId === null ? null : email,
        });
      })
    );
  }

  if (allowed("record_test_run")) {
    server.registerTool(
      "record_test_run",
      {
        title: "Record test run",
        description: describeWithScope(
          "record_test_run",
          "Record a QA test result (passed or failed, with an optional note) against an issue. The issue must be pinned to an environment (issueHasNoEnvironment otherwise)."
        ),
        inputSchema: testRunInput,
        scopeChallenge: scopeChallengeFor(caller, "record_test_run"),
        annotations: {
          readOnlyHint: false,
          openWorldHint: false,
          destructiveHint: false,
        },
      },
      run("record_test_run", async (input: z.infer<typeof testRunInput>) => {
        const issue = await resolveIssue(caller, input.key);
        const response = await recordTestRunFor(
          scope,
          {
            issueId: issue.id,
            passed: input.passed,
            ...(input.note !== undefined && { note: input.note }),
          },
          via
        );
        if (!response.success) {
          if (response.message === "no_environment") {
            throw new ToolRefusal(
              "issueHasNoEnvironment",
              `${issue.key} is not pinned to an environment; pin it before recording a test run.`,
              { key: issue.key }
            );
          }
          refuseAction({
            message: response.message ?? "Test run not recorded",
          });
        }
        return toolOk({
          key: issue.key,
          url: issueUrl(issue.key),
          passed: input.passed,
          recorded: true,
        });
      })
    );
  }
}
