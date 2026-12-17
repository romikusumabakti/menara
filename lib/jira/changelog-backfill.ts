import { and, asc, eq, gt, isNotNull } from "drizzle-orm";
import { ZodError } from "zod";
import { db } from "@/lib/db";
import { issues, jiraProjectLinks } from "@/lib/db/schema";
import { enqueue } from "@/lib/queue";
import { importIssueChangelog } from "./changelog";
import { JiraClient, JiraError } from "./client";
import { createContext, resolveLink } from "./sync";

/**
 * The one-off changelog import for issues mirrored before the sweep read
 * changelogs (job `jira/changelog.backfill`, one project per run).
 *
 * Walks the project's mirrored issues in id order and imports each one's
 * changelog (lib/jira/changelog.ts, idempotent), storing the last finished
 * issue on the link as its cursor: a run that fails part way resumes after
 * that issue. An issue whose history Jira refuses or answers unreadably is
 * logged and skipped (skipsIssue). Requests are spaced to at most two per second, so a project of
 * a thousand issues takes about ten minutes and leaves the rate limit to the
 * sweeps and pushes.
 *
 * Started after a sweep whenever the link has never finished one (so the
 * first sweep after the deploy that added it, and the one after a new link's
 * import), and on demand from the project's Jira settings ("Import history").
 */

/** Minimum time between two Jira requests: two per second. */
export const BACKFILL_MIN_INTERVAL_MS = 500;
const BATCH = 50;

export type BackfillOutcome =
  { issues: number; events: number } | { skipped: "not-linked" | "disabled" };

function pacer(minIntervalMs: number): () => Promise<void> {
  let last = 0;
  return async () => {
    const wait = last + minIntervalMs - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    last = Date.now();
  };
}

/**
 * A failure that belongs to one issue, which the backfill skips: a Jira 4xx
 * (gone, no permission, bad request) other than 429 and 401, or an answer
 * that does not parse. Rate limits, 5xx, network errors and bad credentials
 * (401: every issue would fail) throw, so the job retries from the cursor.
 */
function skipsIssue(error: unknown): boolean {
  if (error instanceof JiraError) {
    return (
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 429 &&
      error.status !== 401
    );
  }
  return error instanceof ZodError || error instanceof SyntaxError;
}

export async function backfillChangelog(
  projectId: string,
  options: { minIntervalMs?: number } = {}
): Promise<BackfillOutcome> {
  const resolved = await resolveLink(projectId);
  if (!resolved) return { skipped: "not-linked" };
  if (!resolved.link.enabled) return { skipped: "disabled" };
  const client = new JiraClient(resolved.credentials);
  const ctx = await createContext(projectId, resolved.link, client);
  const pace = pacer(options.minIntervalMs ?? BACKFILL_MIN_INTERVAL_MS);

  let cursor = resolved.link.changelogBackfillCursor;
  const outcome = { issues: 0, events: 0 };
  for (;;) {
    const batch = await db
      .select({ id: issues.id, jiraIssueId: issues.jiraIssueId })
      .from(issues)
      .where(
        and(
          eq(issues.projectId, projectId),
          isNotNull(issues.jiraIssueId),
          cursor ? gt(issues.id, cursor) : undefined
        )
      )
      .orderBy(asc(issues.id))
      .limit(BATCH);
    for (const issue of batch) {
      if (!issue.jiraIssueId) continue;
      try {
        outcome.events += await importIssueChangelog(
          ctx,
          issue.id,
          issue.jiraIssueId,
          { pace }
        );
      } catch (error) {
        if (!skipsIssue(error)) throw error;
        // This issue's history can't be read (deleted or out of reach in
        // Jira, refused, or an answer we can't parse): log it and move on,
        // so one bad issue does not stop the backfill at the same cursor on
        // every run.
        console.warn(
          `[jira] changelog backfill skipped issue ${issue.id}:`,
          error instanceof Error ? error.message : "unknown error"
        );
      }
      outcome.issues++;
      cursor = issue.id;
      await db
        .update(jiraProjectLinks)
        .set({ changelogBackfillCursor: cursor })
        .where(eq(jiraProjectLinks.projectId, projectId));
    }
    if (batch.length < BATCH) break;
  }

  await db
    .update(jiraProjectLinks)
    .set({ changelogBackfillCursor: null, changelogBackfilledAt: new Date() })
    .where(eq(jiraProjectLinks.projectId, projectId));
  return outcome;
}

/** Whether a sweep of this project should start the backfill: never finished. */
export async function shouldStartChangelogBackfill(
  projectId: string
): Promise<boolean> {
  const [link] = await db
    .select({
      enabled: jiraProjectLinks.enabled,
      backfilledAt: jiraProjectLinks.changelogBackfilledAt,
    })
    .from(jiraProjectLinks)
    .where(eq(jiraProjectLinks.projectId, projectId))
    .limit(1);
  return !!link && link.enabled && link.backfilledAt === null;
}

/**
 * Queue the backfill. One per project at a time (`jobId`); retries resume
 * from the stored cursor.
 */
export async function enqueueChangelogBackfill(
  projectId: string
): Promise<void> {
  await enqueue(
    "jira/changelog.backfill",
    { projectId },
    {
      attempts: 3,
      backoffMs: 30_000,
      jobId: `jira-changelog-backfill-${projectId}`,
    }
  );
}
