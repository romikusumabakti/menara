import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  issueJiraAttachments,
  issues,
  jiraProjectLinks,
} from "@/lib/db/schema";
import { safeMediaType } from "@/lib/inline-image";
import { enqueue } from "@/lib/queue";
import { deleteStoredObjects, putObject } from "@/lib/storage";
import { ISSUE_ATTACHMENT_MAX_BYTES } from "@/lib/validation";
import { BACKFILL_MIN_INTERVAL_MS, pacer, skipsItem } from "./backfill";
import { AttachmentTooLargeError, JiraClient, JiraError } from "./client";
import { resolveLink } from "./sync";

/**
 * Copies the files of a project's mirrored issues from Jira to object
 * storage, so they outlive the Jira site (job `jira/attachments.copy`, one
 * project per run, queued after a sweep or a webhook sync).
 *
 * Walks the rows without a `storage_key` in id order, one file at a time and
 * at most two downloads per second, and sets the key once the object is
 * stored: a run that fails part way resumes with what is still missing. A
 * file Jira refuses (skipsItem), that is over the upload cap or whose length
 * is not the one Jira lists is logged and skipped; it keeps its null key, so a
 * later run tries it again.
 *
 * Any other failed download (5xx, timeout, network) fails the run so the job
 * retries, but only after the files behind it had their turn: one broken file
 * must not keep all later ones out. After MAX_FAILURES_IN_A_ROW Jira is taken
 * to be down and the run stops. Bad credentials, a rate limit and storage or
 * database errors stop it at once.
 */

const BATCH = 50;
const MAX_FAILURES_IN_A_ROW = 3;

export type CopyOutcome =
  { copied: number; skipped: number } | { skipped: "not-linked" | "disabled" };

/** Bad credentials or a rate limit: every further request would fail too. */
function stopsRun(error: unknown): boolean {
  return (
    error instanceof JiraError && (error.status === 401 || error.status === 429)
  );
}

function logSkipped(fileId: string, reason: string): void {
  console.warn(`[jira] attachment copy skipped file ${fileId}: ${reason}`);
}

function uncopiedIn(projectId: string) {
  return and(
    eq(issues.projectId, projectId),
    isNull(issueJiraAttachments.storageKey)
  );
}

export async function copyAttachments(
  projectId: string,
  options: { minIntervalMs?: number } = {}
): Promise<CopyOutcome> {
  const resolved = await resolveLink(projectId);
  if (!resolved) return { skipped: "not-linked" };
  if (!resolved.link.enabled) return { skipped: "disabled" };
  const client = new JiraClient(resolved.credentials);
  const pace = pacer(options.minIntervalMs ?? BACKFILL_MIN_INTERVAL_MS);

  // Past the last file seen, not only the last one copied: a skipped file
  // still has no key and would come back in every batch.
  let cursor: string | undefined;
  const outcome = { copied: 0, skipped: 0 };
  let failure: { first: unknown } | undefined;
  let failuresInARow = 0;
  for (;;) {
    const batch = await db
      .select({
        id: issueJiraAttachments.id,
        jiraAttachmentId: issueJiraAttachments.jiraAttachmentId,
        mime: issueJiraAttachments.mime,
        sizeBytes: issueJiraAttachments.sizeBytes,
      })
      .from(issueJiraAttachments)
      .innerJoin(issues, eq(issues.id, issueJiraAttachments.issueId))
      .where(
        and(
          uncopiedIn(projectId),
          cursor ? gt(issueJiraAttachments.id, cursor) : undefined
        )
      )
      .orderBy(asc(issueJiraAttachments.id))
      .limit(BATCH);
    for (const file of batch) {
      cursor = file.id;
      await pace();
      let bytes: Uint8Array;
      try {
        ({ bytes } = await client.downloadAttachment(file.jiraAttachmentId, {
          maxBytes: ISSUE_ATTACHMENT_MAX_BYTES,
        }));
      } catch (error) {
        if (stopsRun(error)) throw error;
        logSkipped(
          file.id,
          error instanceof Error ? error.message : "unknown error"
        );
        if (error instanceof AttachmentTooLargeError || skipsItem(error)) {
          outcome.skipped++;
          continue;
        }
        failure ??= { first: error };
        if (++failuresInARow === MAX_FAILURES_IN_A_ROW) throw failure.first;
        continue;
      }
      failuresInARow = 0;
      // Not the file: an empty, cut-off or HTML answer with status 200. A
      // listed size of 0 may mean Jira sent none.
      if (file.sizeBytes > 0 && file.sizeBytes !== bytes.byteLength) {
        logSkipped(
          file.id,
          `${bytes.byteLength} bytes, Jira lists ${file.sizeBytes}`
        );
        outcome.skipped++;
        continue;
      }
      if (await storeCopy(file, bytes)) outcome.copied++;
    }
    if (batch.length < BATCH) {
      if (failure) throw failure.first;
      return outcome;
    }
  }
}

/**
 * Store one file and point its row at the object. False when the row was
 * deleted (the file is gone from Jira) or got a key while the object was
 * being stored: nothing would name the new object, so it is removed.
 */
async function storeCopy(
  file: { id: string; mime: string },
  bytes: Uint8Array
): Promise<boolean> {
  const storageKey = `issues/${randomUUID()}`;
  await putObject(storageKey, Buffer.from(bytes), safeMediaType(file.mime));
  const updated = await db
    .update(issueJiraAttachments)
    .set({ storageKey })
    .where(
      and(
        eq(issueJiraAttachments.id, file.id),
        isNull(issueJiraAttachments.storageKey)
      )
    )
    .returning({ id: issueJiraAttachments.id });
  if (updated.length > 0) return true;
  await deleteStoredObjects([storageKey]);
  return false;
}

/** Whether any mirrored file of the project has no copy yet. */
export async function hasUncopiedAttachments(
  projectId: string
): Promise<boolean> {
  const [row] = await db
    .select({ id: issueJiraAttachments.id })
    .from(issueJiraAttachments)
    .innerJoin(issues, eq(issues.id, issueJiraAttachments.issueId))
    .where(uncopiedIn(projectId))
    .limit(1);
  return row !== undefined;
}

/** Whether a sync of this project should queue a copy: files are missing. */
export async function shouldStartAttachmentCopy(
  projectId: string
): Promise<boolean> {
  const [link] = await db
    .select({ enabled: jiraProjectLinks.enabled })
    .from(jiraProjectLinks)
    .where(eq(jiraProjectLinks.projectId, projectId))
    .limit(1);
  return !!link && link.enabled && (await hasUncopiedAttachments(projectId));
}

/** Queue the copy. One per project at a time (`jobId`). */
export async function enqueueAttachmentCopy(projectId: string): Promise<void> {
  await enqueue(
    "jira/attachments.copy",
    { projectId },
    {
      attempts: 3,
      backoffMs: 30_000,
      jobId: `jira-attachments-copy-${projectId}`,
    }
  );
}
