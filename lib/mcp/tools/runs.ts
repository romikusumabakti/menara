import type { McpServer } from "@modelcontextprotocol/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { deployLogTail } from "@/lib/assistant/tools/data";
import { safeText } from "@/lib/assistant/tools/data-shared";
import { runUrl } from "@/lib/assistant/tools/links";
import { db } from "@/lib/db";
import { environments, projects, runs } from "@/lib/db/schema";
import { getRunSnapshotFor } from "@/server/services/runs";
import type { McpCaller } from "../gate";
import { describeWithScope, scopeChallengeFor } from "../tool-access";
import { runnerFor, ToolRefusal, toolOk } from "../tool-kit";

// get_run: the status of a run a write tool queued (backup, database, service,
// mock time), as the run view of the web UI shows it: only runs of projects
// the person sees, the log through the same secret filter and tail size the
// Assistant's deploy log uses.

const runInput = z.object({
  runId: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .describe("A run id, as returned by the tools that queue work"),
});

/** Registers get_run: a `read` tool, listed for every caller. */
export function registerRunTools(server: McpServer, caller: McpCaller): void {
  const run = runnerFor(caller);
  server.registerTool(
    "get_run",
    {
      title: "Get run",
      description: describeWithScope(
        "get_run",
        "Status of a run queued by a tool such as create_backup, create_database, control_service or set_mock_time: kind, status, start and finish time, the coded error if it failed, and the tail of its log (secrets redacted). Only runs of projects you can see."
      ),
      inputSchema: runInput,
      scopeChallenge: scopeChallengeFor(caller, "get_run"),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    run("get_run", async (input: z.infer<typeof runInput>) => {
      const snapshot = await getRunSnapshotFor(
        caller.viewer.scope,
        input.runId
      );
      if (!snapshot) {
        throw new ToolRefusal("runNotFound", `Run ${input.runId} not found.`, {
          runId: input.runId,
        });
      }
      const [where] = await db
        .select({
          kind: runs.kind,
          projectKey: projects.key,
          slug: environments.slug,
        })
        .from(runs)
        .innerJoin(environments, eq(environments.id, runs.environmentId))
        .innerJoin(projects, eq(projects.id, environments.projectId))
        .where(eq(runs.id, snapshot.id))
        .limit(1);
      const tail = deployLogTail(snapshot.output);
      const error = safeText(snapshot.errorMessage, 2048);
      return toolOk({
        runId: snapshot.id,
        kind: where?.kind ?? null,
        description: snapshot.description,
        status: snapshot.status,
        startedAt: snapshot.runAt.toISOString(),
        finishedAt: snapshot.completedAt?.toISOString() ?? null,
        error:
          snapshot.errorCode || error.text
            ? {
                code: snapshot.errorCode,
                params: snapshot.errorParams,
                message: error.text,
              }
            : null,
        log: tail.log,
        logTruncated: tail.truncated,
        runUrl: where ? runUrl(where.projectKey, where.slug) : null,
      });
    })
  );
}
