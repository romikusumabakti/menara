import { eq } from "drizzle-orm";
import { z } from "zod";
import { deployLogTail } from "@/lib/assistant/tools/data";
import { safeText } from "@/lib/assistant/tools/data-shared";
import { runUrl } from "@/lib/assistant/tools/links";
import { db } from "@/lib/db";
import { environments, projects, runs } from "@/lib/db/schema";
import { runActorLabel } from "@/lib/deploy/run-actor";
import { getRunSnapshotFor } from "@/server/services/runs";
import { ToolRefusal, type ToolSpec, type ViewerRef } from "../tool-kit";

// get_run: the status of a run a write tool queued (backup, database, service,
// mock time), as the run view of the web UI shows it: only runs of projects
// the person sees, the log through the same secret filter and tail size the
// Assistant's deploy log uses. Spec and core are exported for the action
// registry (lib/actions/areas/read).

export const runInput = z.object({
  runId: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .describe("A run id, as returned by the tools that queue work"),
});

export const getRunSpec = {
  name: "get_run",
  title: "Get run",
  description:
    "Status of a run queued by a tool such as create_backup, create_database, control_service or set_mock_time: kind, status, start and finish time, the coded error if it failed, the tail of its log (secrets redacted), backupFile (the file a backup run made, for restore_database), and runUrl, the run's page in Menara with its live log. Only runs of projects you can see.",
  input: runInput,
} as const satisfies ToolSpec<typeof runInput>;

export async function getRunCore(
  who: ViewerRef,
  input: z.infer<typeof runInput>
): Promise<Record<string, unknown>> {
  const snapshot = await getRunSnapshotFor(who.viewer.scope, input.runId);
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
  return {
    runId: snapshot.id,
    kind: where?.kind ?? null,
    description: snapshot.description,
    status: snapshot.status,
    // Who started it, as the run page and History show it.
    actor: runActorLabel({
      userName: snapshot.user?.name,
      autoUserName: snapshot.autoUser?.name,
      triggeredBy: snapshot.triggeredBy,
    }),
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
    // The file a backup run made, for restore_database; null otherwise.
    backupFile: snapshot.backupFile,
    runUrl: where ? runUrl(where.projectKey, where.slug, snapshot.id) : null,
  };
}
