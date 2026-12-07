import { and, eq, like, ne, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { runs } from "@/lib/db/schema";
import { restoreNeedsReview } from "@/lib/db-restore/errors";

// The database jobs that change or drop a database or its previous copy
// (restore, undo, delete of a copy, drop, rename) run their work at most
// once. BullMQ moves a job whose worker stopped back to the queue (a
// stall); re-running a restore whose swap already happened would retire
// the copy it just made — the only copy of the data as it was. So the
// first delivery claims the run (claimRun with DATABASE_RUN_CLAIM) and
// every later one is refused, and at boot, before the worker takes any job,
// the runs a stopped worker left running are failed for someone to check.

/** The first line of a claimed database run (see claimRun). */
export const DATABASE_RUN_CLAIM =
  "▶ Started (database runs are never repeated on their own)";

/**
 * Fails every database run a stopped worker left `started`: claimed ones
 * (their log starts with DATABASE_RUN_CLAIM), and restore runs that logged
 * anything (a long log may have cut the claim line off its kept tail). A
 * run still waiting in the queue has logged nothing and is left to run.
 * Call before the worker starts taking jobs. Returns how many it failed.
 */
export async function failInterruptedDatabaseRuns(): Promise<number> {
  const failure = restoreNeedsReview("", [], "interrupted");
  const failed = await db
    .update(runs)
    .set({
      status: "failed",
      errorMessage: failure.message,
      errorCode: failure.code,
      errorParams: failure.params,
      completedAt: new Date(),
    })
    .where(
      and(
        eq(runs.status, "started"),
        or(
          like(runs.output, `%${DATABASE_RUN_CLAIM}%`),
          and(eq(runs.kind, "restore"), ne(runs.output, ""))
        )
      )
    )
    .returning({ id: runs.id });
  return failed.length;
}
