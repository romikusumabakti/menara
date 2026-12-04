import { and, eq, type SQL, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { one } from "@/lib/db/one";
import { environments, type NewRun, projects, runs } from "@/lib/db/schema";
import type { CodedRunError } from "@/lib/disk/types";
import { qualifiedEnvName } from "@/lib/nav-path";
import { notifyRunFailed } from "@/lib/notifications";

export type CreateRunInput = Omit<
  NewRun,
  | "id"
  | "status"
  | "output"
  | "errorMessage"
  | "errorCode"
  | "errorParams"
  | "completedAt"
  | "runAt"
> & { runAt?: Date };

/** Inserts a `started` run with `executor` (db, or a transaction). */
export async function insertRun(
  executor: Pick<typeof db, "insert">,
  input: CreateRunInput
): Promise<string> {
  const row = one(
    await executor
      .insert(runs)
      .values({
        ...input,
        runAt: input.runAt ?? new Date(),
        status: "started",
        output: "",
      })
      .returning({ id: runs.id }),
    "run"
  );
  return row.id;
}

export async function createRun(input: CreateRunInput): Promise<string> {
  return insertRun(db, input);
}

// Hard cap on stored run output. Bounds the row size and, more importantly,
// the per-poll serialization cost in the SSE stream (which re-reads the whole
// blob each tick — unbounded growth makes that O(n²) over a run's life).
const MAX_OUTPUT_CHARS = 262144; // ~256 KB

export async function appendRunOutput(
  runId: string,
  line: string
): Promise<void> {
  const ts = new Date().toISOString();
  const formatted = `[${ts}] ${line}\n`;
  // Keep the tail (most recent lines). `right` counts characters, so it's
  // multibyte-safe; it may clip the oldest retained line, which is acceptable
  // for a scrolling log.
  await db
    .update(runs)
    .set({
      output: sql`right(${runs.output} || ${formatted}, ${MAX_OUTPUT_CHARS})`,
    })
    .where(eq(runs.id, runId));
}

/**
 * `onlyIfStarted` makes the transition conditional on the run still being
 * `started`, so a job redelivered after the run was closed (provision runs)
 * can't flip a failed run to success or vice versa.
 */
export type FinishRunOptions = { onlyIfStarted?: boolean };

function finishWhere(runId: string, opts: FinishRunOptions): SQL | undefined {
  return opts.onlyIfStarted
    ? and(eq(runs.id, runId), eq(runs.status, "started"))
    : eq(runs.id, runId);
}

/**
 * Returns false only when a guarded (`onlyIfStarted`) call changed nothing.
 * Unguarded calls keep the plain update every other run kind relies on.
 */
export async function completeRun(
  runId: string,
  opts: FinishRunOptions = {}
): Promise<boolean> {
  const update = db
    .update(runs)
    .set({ status: "success", completedAt: new Date() })
    .where(finishWhere(runId, opts));
  if (!opts.onlyIfStarted) {
    await update;
    return true;
  }
  return (await update.returning({ id: runs.id })).length > 0;
}

export async function failRun(
  runId: string,
  error: string | CodedRunError,
  opts: FinishRunOptions = {}
): Promise<boolean> {
  const coded = typeof error === "string" ? null : error;
  const errorMessage = typeof error === "string" ? error : error.message;
  const update = db
    .update(runs)
    .set({
      status: "failed",
      errorMessage,
      errorCode: coded?.code ?? null,
      errorParams: coded?.params ?? null,
      completedAt: new Date(),
    })
    .where(finishWhere(runId, opts));
  if (!opts.onlyIfStarted) {
    await update;
  } else if ((await update.returning({ id: runs.id })).length === 0) {
    // The run was already closed: nothing changed, so don't notify again.
    return false;
  }

  // Best-effort: notify the initiator that their job failed. Never let a
  // notification error mask the original failure.
  try {
    const [run] = await db
      .select({
        userId: runs.userId,
        environmentId: runs.environmentId,
        description: runs.description,
        kind: runs.kind,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);
    if (run?.userId) {
      // The notification links to the environment's readable URL, so pull the
      // owning project's key alongside the env slug in one join.
      const [env] = await db
        .select({
          name: environments.name,
          projectId: projects.id,
          projectName: projects.name,
          slug: environments.slug,
          projectKey: projects.key,
        })
        .from(environments)
        .innerJoin(projects, eq(projects.id, environments.projectId))
        .where(eq(environments.id, run.environmentId))
        .limit(1);
      if (env) {
        await notifyRunFailed({
          userId: run.userId,
          projectId: env.projectId,
          projectKey: env.projectKey,
          envSlug: env.slug,
          environmentName: qualifiedEnvName(env.name, env.projectName),
          description: run.description,
          kind: run.kind,
        });
      }
    }
  } catch (error) {
    console.error("Failed to emit run-failed notification:", error);
  }
  return true;
}
