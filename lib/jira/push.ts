import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { recordActivity } from "@/lib/activity";
import { COMMENT_PUSH_STUCK_AFTER_MS } from "@/lib/comment-push-state";
import { db } from "@/lib/db";
import {
  issueAttachments,
  issueComments,
  issues,
  projects,
  users,
} from "@/lib/db/schema";
import { getBranding } from "@/lib/instance-branding";
import { issueKey } from "@/lib/issue-key";
import {
  mentionedUserIds,
  mentionLink,
  mentionLinkPattern,
  unescapeMentionLabel,
} from "@/lib/mentions";
import { notifyJiraPushFailed } from "@/lib/notifications";
import { pendingJobData } from "@/lib/queue";
import { getObjectBytes } from "@/lib/storage";
import { ISSUE_ATTACHMENT_MAX_BYTES } from "@/lib/validation";
import { loadAccountByUserId } from "./accounts";
import { type AttachmentPushOptions, markdownToRichText } from "./adf";
import { addAttribution } from "./attribution";
import { JiraClient, JiraError } from "./client";
import {
  mapStatus,
  pickStatusTransition,
  pickTransitionTo,
  priorityNameCandidates,
} from "./mapping";
import { resolveLink } from "./sync";

/**
 * The push half: write a small, explicit allowlist of Menara edits back to
 * Jira. Only runs for links with `pushEnabled` (off by default).
 *
 * Two rules keep this from becoming a merge engine:
 *
 *  1. **Jira wins.** If the remote issue moved since the revision we last
 *     applied, the local edit is discarded, recorded in the activity log as
 *     `issue.jira_conflict`, and the editor gets a `jira_push_failed`
 *     notification. There is no merge UI and no field-level reconcile.
 *  2. **Push reads current state.** The job payload names *which* fields
 *     changed, never their values, so a retried or delayed job writes what the
 *     issue says now instead of resurrecting a stale value.
 *
 * Echo suppression falls out of rule 2's epilogue: after a successful write we
 * store the remote's new `updated` in `jiraUpdatedAt`, so the webhook our own
 * push triggers hits the stale-skip in ./sync.ts and does nothing.
 */

/** The only fields Menara is allowed to write back. */
export type PushableField =
  "title" | "description" | "status" | "priority" | "assignee";

export type PushResult =
  | { pushed: true; fields: PushableField[] }
  | {
      pushed: false;
      reason: "not-linked" | "push-disabled" | "conflict" | "failed";
    };

type PushFailureReason =
  "conflict" | "no_transition" | "ambiguous_transition" | "no_matching_value";

/** Record a refused push in the activity log and tell the editor. */
type ReportFailure = (
  fields: PushableField[],
  reason: PushFailureReason,
  data?: Record<string, string>
) => Promise<void>;

export async function pushIssue(
  issueId: string,
  fields: PushableField[],
  actorId?: string
): Promise<PushResult> {
  const [issue] = await db
    .select()
    .from(issues)
    .where(eq(issues.id, issueId))
    .limit(1);
  if (!issue?.jiraIssueId) return { pushed: false, reason: "not-linked" };

  const resolved = await resolveLink(issue.projectId);
  if (!resolved) return { pushed: false, reason: "not-linked" };
  if (!(resolved.link.enabled && resolved.link.pushEnabled)) {
    return { pushed: false, reason: "push-disabled" };
  }

  const [project] = await db
    .select({ key: projects.key })
    .from(projects)
    .where(eq(projects.id, issue.projectId))
    .limit(1);
  const projectKey = project?.key ?? "";
  const report: ReportFailure = async (failed, reason, data = {}) => {
    await recordActivity({
      action:
        reason === "conflict"
          ? "issue.jira_conflict"
          : "issue.jira_push_failed",
      entityType: "issue",
      entityId: issue.id,
      data: {
        key: issueKey({
          projectKey,
          number: issue.number,
          jiraKey: issue.jiraKey,
        }),
        fields: failed.join(", "),
        reason,
        ...data,
      },
    });
    await notifyJiraPushFailed({
      userId: actorId,
      projectId: issue.projectId,
      projectKey,
      number: issue.number,
      jiraKey: issue.jiraKey,
      fields: failed.join(", "),
      reason,
    });
  };

  const client = new JiraClient(resolved.credentials);
  const before = await client.getIssue(issue.jiraIssueId);

  // Rule 1. Compare against what we last *applied*, not against `updatedAt`:
  // that is the only value that tells us whether Jira has moved underneath us.
  const remoteUpdated = new Date(before.fields.updated);
  if (
    issue.jiraUpdatedAt &&
    remoteUpdated.getTime() > issue.jiraUpdatedAt.getTime()
  ) {
    await report(fields, "conflict");
    return { pushed: false, reason: "conflict" };
  }

  const flavor = resolved.connection.flavor;
  const payload: Record<string, unknown> = {};
  if (fields.includes("title")) payload.summary = issue.title;
  if (fields.includes("description")) {
    payload.description = markdownToRichText(issue.description, flavor, {
      accountByUserId: await loadAccountByUserId(),
    });
  }
  if (Object.keys(payload).length > 0) {
    await client.updateIssueFields(issue.jiraIssueId, payload);
  }

  if (fields.includes("priority")) {
    await pushPriority(client, issue.jiraIssueId, issue.priority, report);
  }

  if (fields.includes("assignee")) {
    await pushAssignee(client, issue.jiraIssueId, issue.assigneeId);
  }
  // Set when the remote cannot reach the requested status: the local row then
  // goes back to the status Jira actually has, so the card and badge don't
  // show a state the remote never reached.
  let revertStatus = false;
  if (fields.includes("status")) {
    revertStatus = await pushStatus(
      client,
      issue.jiraIssueId,
      issue.status,
      resolved.link.mappingOverrides,
      report,
      resolved.link.statusMap && issue.jiraStatusId
        ? {
            targetId: issue.jiraStatusId,
            remoteId: before.fields.status?.id,
          }
        : undefined
    );
  }

  // Epilogue: adopt the revision our own write produced, so its webhook echo
  // is a no-op on the way back in.
  const after = await client.getIssue(issue.jiraIssueId);
  const remoteStatus = before.fields.status;
  const landed = after.fields.status;
  await db
    .update(issues)
    .set({
      // After a failed status push the row goes back to the status Jira
      // actually has.
      ...(revertStatus && remoteStatus
        ? {
            status: mapStatus(
              {
                id: remoteStatus.id,
                name: remoteStatus.name,
                categoryKey: remoteStatus.statusCategory?.key,
              },
              resolved.link.mappingOverrides,
              resolved.link.statusMap
            ),
          }
        : {}),
      // Always record the status Jira is in now: the echo of our own write is
      // suppressed, so nothing else would refresh the badge (a non-exact
      // transition can land on a different status than the one requested).
      ...(landed
        ? {
            jiraStatusId: landed.id ?? null,
            jiraStatusName: landed.name,
            jiraStatusCategory: landed.statusCategory?.key ?? null,
          }
        : {}),
      jiraKey: after.key,
      jiraUpdatedAt: new Date(after.fields.updated),
      jiraSyncedAt: new Date(),
    })
    .where(eq(issues.id, issue.id));

  return { pushed: true, fields };
}

/**
 * Set the remote priority.
 *
 * `priority` is a per-project select whose allowed names vary (Highest/Blocker/
 * Critical all mean "urgent" somewhere), and there is no cheap way to read the
 * project's scheme. So: try the known names for this priority in order and let
 * a 400 mean "that value doesn't exist here". Sent as its own request so a
 * rejected priority can't take the summary/description write down with it.
 */
async function pushPriority(
  client: JiraClient,
  jiraIssueId: string,
  priority: (typeof issues.$inferSelect)["priority"],
  report: ReportFailure
): Promise<void> {
  for (const name of priorityNameCandidates(priority)) {
    try {
      await client.updateIssueFields(jiraIssueId, { priority: { name } });
      return;
    } catch (error) {
      if (error instanceof JiraError && error.status === 400) continue;
      throw error;
    }
  }
  await report(["priority"], "no_matching_value", { target: priority });
}

async function pushAssignee(
  client: JiraClient,
  jiraIssueId: string,
  assigneeId: string | null
): Promise<void> {
  if (!assigneeId) {
    await client.assignIssue(jiraIssueId, null);
    return;
  }
  const [user] = await db
    .select({ jiraAccountId: users.jiraAccountId })
    .from(users)
    .where(eq(users.id, assigneeId))
    .limit(1);
  // No known Atlassian identity: leave the remote assignee alone rather than
  // unassigning someone in Jira because our mapping is incomplete.
  if (!user?.jiraAccountId) return;
  await client.assignIssue(jiraIssueId, user.jiraAccountId);
}

/**
 * Move the remote issue into the status our status maps to.
 *
 * The target is chosen by category plus `pickStatusTransition`'s tie-break,
 * never by transition order: a workflow may list "Cancelled" before "Done".
 * If no available transition lands there, or several do and none is the
 * obvious one, the push is reported as a failure and nothing is retried — a
 * workflow that offers no single path is a configuration fact, not a transient
 * error. Walking several transitions to get there is deliberately not
 * attempted: it would skip steps like review that the workflow puts in the way
 * on purpose.
 */
async function pushStatus(
  client: JiraClient,
  jiraIssueId: string,
  status: (typeof issues.$inferSelect)["status"],
  overrides: Parameters<typeof pickStatusTransition>[2],
  report: ReportFailure,
  exact?: { targetId: string; remoteId: string | undefined }
): Promise<boolean> {
  if (exact) {
    // The link has a status map: move to the exact stored Jira status, and
    // not at all when the remote is already there.
    if (exact.remoteId === exact.targetId) return false;
    const transitions = await client.getTransitions(jiraIssueId);
    const exactPick = pickTransitionTo(transitions, exact.targetId);
    if (!exactPick) {
      await report(["status"], "no_transition", {
        status,
        jiraStatusId: exact.targetId,
      });
      return true;
    }
    await client.transitionIssue(jiraIssueId, exactPick.id);
    return false;
  }
  const transitions = await client.getTransitions(jiraIssueId);
  const pick = pickStatusTransition(transitions, status, overrides);
  if (!pick) {
    await report(["status"], "no_transition", { status });
    return true;
  }
  if ("ambiguous" in pick) {
    await report(["status"], "ambiguous_transition", {
      status,
      candidates: pick.ambiguous.join(", "),
    });
    return true;
  }
  await client.transitionIssue(jiraIssueId, pick.id);
  return false;
}

/**
 * How a Menara reply reaches Jira. `push-threaded` posts it with Jira Cloud's
 * undocumented `parentId` (the root's remote id), so Jira shows the thread;
 * `push-flat` posts a plain comment that opens with a mention of the root's
 * author and a quote of its first line. Flat until a live check proves that
 * Jira threads a `parentId` post. Data Center, and a reply whose root has no
 * remote id yet, always go flat. Either way the Menara thread is kept.
 */
export type ReplyPushMode = "push-threaded" | "push-flat";
export const REPLY_PUSH_MODE: ReplyPushMode = "push-flat";

/** Longest root line a flat reply quotes, ellipsis included. */
const QUOTE_MAX_CHARS = 120;

/**
 * One line of Markdown as plain text that markdownToAdf (and Jira wiki
 * text) reads back as plain text: mention links become `@Name`, links and
 * images their text, code and emphasis lose their delimiters, and what is
 * left of the syntax characters is dropped or swapped (`[`/`]` → `(`/`)`).
 * Underscores inside words (`snake_case`) stay; edge ones could start
 * emphasis and go.
 */
export function plainQuoteText(line: string): string {
  return line
    .replace(mentionLinkPattern(), (_m, label: string) => {
      return `@${unescapeMentionLabel(label)}`;
    })
    .replace(/!?\[((?:\\.|[^\]\\])*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}|>+|[-*+]|\d+[.)])\s+/, "")
    .replace(/\\(.)/g, "$1")
    .replace(/[`*~]/g, "")
    .replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, "")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The root's first non-blank line as plain text (plainQuoteText), then
 * capped at QUOTE_MAX_CHARS code points: cut after the conversion, so a cut
 * never splits a link or leaks a person id.
 */
function quotedFirstLine(body: string): string {
  // Converts line by line and stops at the first with text.
  let line = "";
  for (const raw of body.split("\n")) {
    line = plainQuoteText(raw);
    if (line) break;
  }
  const chars = [...line];
  return chars.length > QUOTE_MAX_CHARS
    ? `${chars
        .slice(0, QUOTE_MAX_CHARS - 1)
        .join("")
        .trimEnd()}…`
    : line;
}

/**
 * A flat reply's body: a mention of the root's author (unless the reply
 * already mentions them, or they wrote the reply: Jira would tell them about
 * their own mention), then the root's first line as a quote.
 */
function flatReplyBody(
  body: string,
  replyAuthorId: string | null,
  root: { body: string; authorId: string | null },
  rootAuthorName: string | null
): string {
  const parts: string[] = [];
  if (
    root.authorId &&
    rootAuthorName &&
    root.authorId !== replyAuthorId &&
    !mentionedUserIds(body).includes(root.authorId)
  ) {
    parts.push(mentionLink(root.authorId, rootAuthorName));
  }
  const quote = quotedFirstLine(root.body);
  if (quote) parts.push(`> ${quote}`);
  parts.push(body);
  return parts.join("\n\n");
}

type CommentRow = typeof issueComments.$inferSelect;
type ResolvedLink = NonNullable<Awaited<ReturnType<typeof resolveLink>>>;

async function userName(userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const [row] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.name ?? null;
}

/**
 * What Jira shows for a Menara comment, as rich text: the attribution line
 * (the connection posts as its token's owner, so it names the real author),
 * and for a reply either the root's remote id (`parentId`, threaded) or a
 * flat body that quotes the root. A comment written in Jira is sent as is:
 * Jira already shows its author.
 */
async function jiraCommentBody(
  comment: Pick<CommentRow, "body" | "authorId" | "parentId" | "origin">,
  resolved: ResolvedLink,
  replyMode: ReplyPushMode,
  attachments: AttachmentPushOptions = {}
): Promise<{ richText: unknown; parentId?: string }> {
  const flavor = resolved.connection.flavor;
  const convert = async (markdown: string) =>
    markdownToRichText(markdown, flavor, {
      accountByUserId: await loadAccountByUserId(),
      ...attachments,
    });
  if (comment.origin === "jira")
    return { richText: await convert(comment.body) };

  const author = await userName(comment.authorId);
  // A reply: threaded under its root's remote id when the mode and the
  // connection allow and the root is in Jira already, else flat.
  let text = comment.body;
  let parentId: string | undefined;
  if (comment.parentId) {
    const [root] = await db
      .select({
        body: issueComments.body,
        authorId: issueComments.authorId,
        jiraCommentId: issueComments.jiraCommentId,
      })
      .from(issueComments)
      .where(eq(issueComments.id, comment.parentId))
      .limit(1);
    if (root) {
      if (
        replyMode === "push-threaded" &&
        flavor === "cloud" &&
        root.jiraCommentId
      ) {
        parentId = root.jiraCommentId;
      } else {
        text = flatReplyBody(
          text,
          comment.authorId,
          root,
          await userName(root.authorId)
        );
      }
    }
  }
  const body = author
    ? addAttribution(text, author, (await getBranding()).name)
    : text;
  return { richText: await convert(body), ...(parentId && { parentId }) };
}

/**
 * How a comment's files show in Jira. `inline`: an image is an ADF `media`
 * node, which needs the file's Media Services id, read from the undocumented
 * redirect of `GET /attachment/content/{id}` (JiraClient#getMediaId). `link`:
 * every file is a link to its documented content URL
 * (`/rest/api/3/attachment/content/<id>`). Link until a live check proves
 * the media node renders. Other files are always links; Data Center always
 * uses its wiki markup (`!name!`, `[^name]`).
 */
export type CommentMediaPushMode = "inline" | "link";
export const COMMENT_MEDIA_PUSH_MODE: CommentMediaPushMode = "link";

/** A comment's file as the Jira push needs it. */
export type CommentFile = {
  id: string;
  storageKey: string;
  filename: string;
  mime: string;
  sizeBytes: number;
  jiraAttachmentId: string | null;
};

/** The files attached to a comment, oldest first. */
export async function loadCommentFiles(
  commentId: string
): Promise<CommentFile[]> {
  return db
    .select({
      id: issueAttachments.id,
      storageKey: issueAttachments.storageKey,
      filename: issueAttachments.filename,
      mime: issueAttachments.mime,
      sizeBytes: issueAttachments.sizeBytes,
      jiraAttachmentId: issueAttachments.jiraAttachmentId,
    })
    .from(issueAttachments)
    .where(eq(issueAttachments.commentId, commentId))
    .orderBy(issueAttachments.createdAt);
}

/** How long one file upload to Jira may take (a 25 MB file on a slow link). */
export const ATTACHMENT_UPLOAD_TIMEOUT_MS = 60_000;

/** A comment file Jira did not take; the comment is not posted. */
class AttachmentUploadError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("Jira attachment upload failed", options);
    this.name = "AttachmentUploadError";
  }
}

/** One file's bytes to Jira; answers its Jira attachment id. */
async function uploadFile(
  client: JiraClient,
  jiraIssueId: string,
  file: CommentFile
): Promise<string> {
  try {
    const bytes = await getObjectBytes(
      file.storageKey,
      ISSUE_ATTACHMENT_MAX_BYTES
    );
    const { id } = await client.uploadAttachment(
      jiraIssueId,
      { name: file.filename, bytes, mime: file.mime },
      { timeoutMs: ATTACHMENT_UPLOAD_TIMEOUT_MS }
    );
    return id;
  } catch (error) {
    throw new AttachmentUploadError({ cause: error });
  }
}

/**
 * Upload the comment's files Jira does not have yet, each stored with its
 * Jira id as soon as Jira took it, so a retry never uploads a file twice. A
 * file whose row went away meanwhile (an edit dropped it, the comment was
 * deleted) is deleted in Jira again. Answers the files with their Jira ids.
 */
async function uploadMissingFiles(
  client: JiraClient,
  jiraIssueId: string,
  files: CommentFile[]
): Promise<CommentFile[]> {
  const out: CommentFile[] = [];
  for (const file of files) {
    if (file.jiraAttachmentId) {
      out.push(file);
      continue;
    }
    const jiraAttachmentId = await uploadFile(client, jiraIssueId, file);
    const [stored] = await db
      .update(issueAttachments)
      .set({ jiraAttachmentId })
      .where(
        and(
          eq(issueAttachments.id, file.id),
          isNull(issueAttachments.jiraAttachmentId)
        )
      )
      .returning({ id: issueAttachments.id });
    if (!stored) {
      await deleteRemoteAttachment(client, jiraAttachmentId);
      continue;
    }
    out.push({ ...file, jiraAttachmentId });
  }
  return out;
}

/** Delete one Jira attachment, best-effort (gone already counts as done). */
async function deleteRemoteAttachment(
  client: JiraClient,
  jiraAttachmentId: string
): Promise<void> {
  try {
    await client.deleteAttachment(jiraAttachmentId, {
      timeoutMs: COMMENT_WRITE_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof JiraError && error.status === 404) return;
    console.error(
      `Failed to delete Jira attachment ${jiraAttachmentId}:`,
      error instanceof Error ? error.name : "unknown error"
    );
  }
}

// Jira attachment proxy links in a body (a Jira-written comment's images).
const PROXIED_IMAGE = /!\[[^\]]*\]\(\/api\/issues\/jira-attachments\/(\d+)\//g;

/**
 * How a comment body's attachments are written for Jira: the comment's
 * files by their Jira ids, and per COMMENT_MEDIA_PUSH_MODE either links to
 * their content URLs or, for images, media nodes (a file whose media id
 * cannot be read falls back to a link).
 */
export async function attachmentPushOptions(
  client: JiraClient,
  files: readonly CommentFile[],
  body: string,
  mode: CommentMediaPushMode = COMMENT_MEDIA_PUSH_MODE
): Promise<AttachmentPushOptions> {
  const byId = new Map(
    files.flatMap((f) =>
      f.jiraAttachmentId
        ? [
            [
              f.id.toLowerCase(),
              { jiraAttachmentId: f.jiraAttachmentId, filename: f.filename },
            ] as const,
          ]
        : []
    )
  );
  if (client.flavor !== "cloud") return { files: byId };
  const contentUrl = (id: string) =>
    `${client.baseUrl}/rest/api/3/attachment/content/${encodeURIComponent(id)}`;
  const mediaIds = new Map<string, string>();
  if (mode === "inline") {
    const images = new Set([
      ...files
        .filter((f) => f.jiraAttachmentId && f.mime.startsWith("image/"))
        .map((f) => f.jiraAttachmentId as string),
      ...[...body.matchAll(PROXIED_IMAGE)].map((m) => m[1] as string),
    ]);
    for (const id of images) {
      const mediaId = await client.getMediaId(id).catch(() => null);
      if (mediaId) mediaIds.set(id, mediaId);
    }
  }
  return { files: byId, contentUrl, mediaIds };
}

/**
 * The push columns of a comment for a new state: `push_state_at` is when it
 * was set (null with the state), so a stuck `pending` can be told apart.
 */
export function pushStateValues(
  pushState: "pending" | "failed" | null,
  pushError: string | null = null
): {
  pushState: "pending" | "failed" | null;
  pushError: string | null;
  pushStateAt: Date | null;
} {
  return { pushState, pushError, pushStateAt: pushState ? new Date() : null };
}

/** A comment's push outcome on its row (a tombstone keeps none). */
async function setPushState(
  commentId: string,
  pushState: "failed" | null,
  pushError: string | null = null
): Promise<void> {
  await db
    .update(issueComments)
    .set(pushStateValues(pushState, pushError))
    .where(
      and(eq(issueComments.id, commentId), isNull(issueComments.deletedAt))
    );
}

/** The comments some push job still waits to run, or is running, for. */
async function commentsWithLivePushJob(): Promise<Set<string>> {
  const jobs = await pendingJobData("jira/push.comment");
  return new Set(jobs.map((job) => job.commentId));
}

/** Whether a push job for the comment is still queued or running. */
export async function commentPushJobLive(commentId: string): Promise<boolean> {
  return (await commentsWithLivePushJob()).has(commentId);
}

/**
 * The push sweep (job `issues/comment-push.sweep`): a comment `pending` for
 * COMMENT_PUSH_STUCK_AFTER_MS whose push job is gone (a worker that died, an
 * older build's worker that never clears the state, a Retry the queue
 * dropped) becomes `failed` / jiraUnavailable, so the page offers Retry
 * instead of "Sending to Jira…" for ever. A state set again meanwhile (a
 * Retry) is left alone. Answers how many it failed.
 */
export async function failStuckCommentPushes(
  now: Date = new Date()
): Promise<number> {
  const stuckBefore = new Date(now.getTime() - COMMENT_PUSH_STUCK_AFTER_MS);
  const stale = and(
    eq(issueComments.pushState, "pending"),
    isNull(issueComments.deletedAt),
    or(
      isNull(issueComments.pushStateAt),
      lt(issueComments.pushStateAt, stuckBefore)
    )
  );
  const candidates = await db
    .select({ id: issueComments.id })
    .from(issueComments)
    .where(stale);
  if (candidates.length === 0) return 0;
  const live = await commentsWithLivePushJob();
  const stuck = candidates.map((c) => c.id).filter((id) => !live.has(id));
  if (stuck.length === 0) return 0;
  const failed = await db
    .update(issueComments)
    .set(pushStateValues("failed", "jiraUnavailable"))
    .where(and(inArray(issueComments.id, stuck), stale))
    .returning({ id: issueComments.id });
  if (failed.length > 0) {
    console.info(
      `[issues] ${failed.length} comment push(es) stuck pending marked failed`
    );
  }
  return failed.length;
}

/** The stable code a failed comment push is stored with. */
function pushFailureCode(
  error: unknown
): "jiraAttachmentUploadFailed" | "jiraCommentRefused" | "jiraUnavailable" {
  if (error instanceof AttachmentUploadError) {
    return "jiraAttachmentUploadFailed";
  }
  return writeRefusal(error).code;
}

/**
 * Worth another automatic try: not a refusal Jira will repeat. A file
 * upload never is: its bytes may have reached Jira (a timeout, a 5xx after
 * the write), so a job retry could attach the same file twice; the comment
 * fails instead and the person's Retry sends it again.
 */
function isTransient(error: unknown): boolean {
  if (error instanceof AttachmentUploadError) return false;
  if (!(error instanceof JiraError)) return true;
  return error.status === 0 || error.status === 429 || error.status >= 500;
}

/**
 * Post a Menara comment to Jira and remember the remote id it got: its files
 * first (uploaded to the issue, their Jira ids stored), then the comment
 * that shows or links them. The comment's `push_state` follows: null once
 * Jira has it, `failed` with a code in `push_error` when it could not
 * (`jiraAttachmentUploadFailed`: a file was refused, the comment is not
 * posted; `jiraCommentRefused`; `jiraUnavailable`). A transient failure
 * while the job has tries left (`final` false) throws instead and leaves the
 * comment `pending` for the next try.
 *
 * A comment already in Jira is a mirror of Jira's own and is never posted
 * back; only one whose push failed after it got its remote id (the catch-up
 * write for an edit made in flight) is written again, with its current body.
 */
export async function pushComment(
  commentId: string,
  replyMode: ReplyPushMode = REPLY_PUSH_MODE,
  options: { final?: boolean; mediaMode?: CommentMediaPushMode } = {}
): Promise<PushResult> {
  const [comment] = await db
    .select()
    .from(issueComments)
    .where(eq(issueComments.id, commentId))
    .limit(1);
  // A deleted comment (a tombstone) is not posted.
  if (!comment || comment.deletedAt) {
    return { pushed: false, reason: "not-linked" };
  }
  if (comment.jiraCommentId && comment.pushState === null) {
    return { pushed: false, reason: "not-linked" };
  }

  const [issue] = await db
    .select({
      jiraIssueId: issues.jiraIssueId,
      projectId: issues.projectId,
    })
    .from(issues)
    .where(eq(issues.id, comment.issueId))
    .limit(1);
  // Nothing to send to: the comment is not waiting on Jira any more.
  if (!issue?.jiraIssueId) {
    if (comment.pushState) await setPushState(comment.id, null);
    return { pushed: false, reason: "not-linked" };
  }
  const jiraIssueId = issue.jiraIssueId;

  try {
    const resolved = await resolveLink(issue.projectId);
    if (!resolved) {
      if (comment.pushState) await setPushState(comment.id, null);
      return { pushed: false, reason: "not-linked" };
    }
    if (!(resolved.link.enabled && resolved.link.pushEnabled)) {
      if (comment.pushState) await setPushState(comment.id, null);
      return { pushed: false, reason: "push-disabled" };
    }
    const client = new JiraClient(resolved.credentials);
    const bodyFor = async (body: string) => {
      const files = await uploadMissingFiles(
        client,
        jiraIssueId,
        await loadCommentFiles(comment.id)
      );
      return jiraCommentBody(
        { ...comment, body },
        resolved,
        replyMode,
        await attachmentPushOptions(client, files, body, options.mediaMode)
      );
    };

    if (comment.jiraCommentId) {
      // A retry of a failed catch-up write: Jira gets the current body.
      const { richText } = await bodyFor(comment.body);
      await client.updateComment(jiraIssueId, comment.jiraCommentId, richText);
      await setPushState(comment.id, null);
      return { pushed: true, fields: [] };
    }

    const { richText, parentId } = await bodyFor(comment.body);
    const created = parentId
      ? await client.addComment(jiraIssueId, richText, { parentId })
      : await client.addComment(jiraIssueId, richText);
    // The comment may have been edited or deleted while the post was in
    // flight: it had no remote id yet, so that change stayed local. Catch
    // Jira up now rather than leave a stale or orphaned copy there.
    const [landed] = await db
      .update(issueComments)
      .set({ jiraCommentId: created.id })
      .where(
        and(eq(issueComments.id, comment.id), isNull(issueComments.deletedAt))
      )
      .returning({
        body: issueComments.body,
        changed: sql<boolean>`${issueComments.body} is distinct from ${comment.body}`,
      });
    if (!landed) {
      await client.deleteComment(jiraIssueId, created.id).catch((error) => {
        console.error(
          `Failed to delete the Jira copy of deleted comment ${comment.id}:`,
          error
        );
      });
      return { pushed: true, fields: [] };
    }
    if (landed.changed) {
      // The comment is in Jira now: a failure here is a failed push of the
      // edit, retried with the current body (see above).
      const edited = await bodyFor(landed.body);
      await client.updateComment(jiraIssueId, created.id, edited.richText);
    }
    await setPushState(comment.id, null);
    return { pushed: true, fields: [] };
  } catch (error) {
    if (options.final === false && isTransient(error)) throw error;
    const code = pushFailureCode(error);
    console.error(
      `Jira push of comment ${comment.id} failed (${code}):`,
      error instanceof Error ? error.message : "unknown error"
    );
    await setPushState(comment.id, "failed", code);
    return { pushed: false, reason: "failed" };
  }
}

/** How long a person waits on Jira for an edit or a delete of a comment. */
export const COMMENT_WRITE_TIMEOUT_MS = 10_000;

/**
 * Jira refused or failed a comment edit or delete that a person is waiting
 * on: `jiraCommentRefused` when Jira answered no (a 4xx: no permission to
 * edit others' comments, the comment is gone, the body is invalid),
 * `jiraUnavailable` when it could not answer (timeout, network, 429, 5xx,
 * the link or its credentials unusable), `jiraAttachmentUploadFailed` when a
 * file of the comment could not be uploaded.
 */
export class JiraWriteRefusedError extends Error {
  constructor(
    readonly code:
      | "jiraCommentRefused"
      | "jiraUnavailable"
      | "jiraAttachmentUploadFailed",
    options?: { cause?: unknown }
  ) {
    super(`Jira comment write failed: ${code}`, options);
    this.name = "JiraWriteRefusedError";
  }
}

function writeRefusal(error: unknown): JiraWriteRefusedError {
  if (error instanceof JiraWriteRefusedError) return error;
  if (error instanceof AttachmentUploadError) {
    return new JiraWriteRefusedError("jiraAttachmentUploadFailed", {
      cause: error,
    });
  }
  const refused =
    error instanceof JiraError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429;
  return new JiraWriteRefusedError(
    refused ? "jiraCommentRefused" : "jiraUnavailable",
    { cause: error }
  );
}

/**
 * The remote side of a comment that is in Jira: its row, the remote issue
 * and a client. Null when the comment is not in Jira (nothing to write). A
 * link that is gone, off, or not pushing, or credentials that don't decrypt,
 * make Jira unavailable for this write.
 */
async function remoteComment(commentId: string): Promise<{
  comment: CommentRow & { jiraCommentId: string };
  jiraIssueId: string;
  resolved: ResolvedLink;
  client: JiraClient;
} | null> {
  const [comment] = await db
    .select()
    .from(issueComments)
    .where(eq(issueComments.id, commentId))
    .limit(1);
  const jiraCommentId = comment?.jiraCommentId;
  if (!comment || !jiraCommentId) return null;
  const [issue] = await db
    .select({ jiraIssueId: issues.jiraIssueId, projectId: issues.projectId })
    .from(issues)
    .where(eq(issues.id, comment.issueId))
    .limit(1);
  if (!issue?.jiraIssueId) {
    throw new JiraWriteRefusedError("jiraUnavailable");
  }
  const resolved = await resolveLink(issue.projectId).catch((error) => {
    throw writeRefusal(error);
  });
  if (!(resolved?.link.enabled && resolved.link.pushEnabled)) {
    throw new JiraWriteRefusedError("jiraUnavailable");
  }
  return {
    comment: { ...comment, jiraCommentId },
    jiraIssueId: issue.jiraIssueId,
    resolved,
    client: new JiraClient(resolved.credentials),
  };
}

/**
 * Write a comment edit to Jira before it is stored: `body` is the new
 * Markdown, sent through the same conversion and attribution as the first
 * push; `files` are the files the comment carries after the edit. Those Jira
 * does not have yet are uploaded first (a failure refuses the edit,
 * jiraAttachmentUploadFailed); they are deleted from Jira again when the
 * edit fails. Answers the uploaded files' Jira ids by file id, for the
 * caller to store with the edit. A comment not in Jira is a no-op. Throws
 * JiraWriteRefusedError.
 */
export async function pushCommentEdit(
  commentId: string,
  body: string,
  files: readonly CommentFile[] = []
): Promise<Map<string, string>> {
  const uploaded = new Map<string, string>();
  let client: JiraClient | undefined;
  try {
    const remote = await remoteComment(commentId);
    if (!remote) return uploaded;
    client = remote.client;
    const withIds: CommentFile[] = [];
    for (const file of files) {
      if (file.jiraAttachmentId) {
        withIds.push(file);
        continue;
      }
      const jiraAttachmentId = await uploadFile(
        remote.client,
        remote.jiraIssueId,
        file
      );
      uploaded.set(file.id, jiraAttachmentId);
      withIds.push({ ...file, jiraAttachmentId });
    }
    const { richText } = await jiraCommentBody(
      { ...remote.comment, body },
      remote.resolved,
      REPLY_PUSH_MODE,
      await attachmentPushOptions(remote.client, withIds, body)
    );
    await remote.client.updateComment(
      remote.jiraIssueId,
      remote.comment.jiraCommentId,
      richText,
      { timeoutMs: COMMENT_WRITE_TIMEOUT_MS }
    );
    return uploaded;
  } catch (error) {
    if (client) {
      for (const jiraAttachmentId of uploaded.values()) {
        await deleteRemoteAttachment(client, jiraAttachmentId);
      }
    }
    throw writeRefusal(error);
  }
}

/**
 * Delete files from the Jira issue `issueId` mirrors, best-effort: after a
 * comment that carried them was deleted, or an edit dropped them. Nothing
 * happens when the issue is not linked or its link does not push.
 */
export async function deleteJiraAttachments(
  issueId: string,
  jiraAttachmentIds: readonly string[]
): Promise<void> {
  if (jiraAttachmentIds.length === 0) return;
  try {
    const [issue] = await db
      .select({ jiraIssueId: issues.jiraIssueId, projectId: issues.projectId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .limit(1);
    if (!issue?.jiraIssueId) return;
    const resolved = await resolveLink(issue.projectId);
    if (!(resolved?.link.enabled && resolved.link.pushEnabled)) return;
    const client = new JiraClient(resolved.credentials);
    for (const id of jiraAttachmentIds) {
      await deleteRemoteAttachment(client, id);
    }
  } catch (error) {
    console.error(
      "Failed to delete comment files from Jira:",
      error instanceof Error ? error.name : "unknown error"
    );
  }
}

/**
 * Delete a comment in Jira before it is deleted (or tombstoned) here. Jira
 * having no such comment any more (404) counts as deleted. A comment not in
 * Jira is a no-op. Throws JiraWriteRefusedError.
 */
export async function pushCommentDelete(commentId: string): Promise<void> {
  try {
    const remote = await remoteComment(commentId);
    if (!remote) return;
    await remote.client.deleteComment(
      remote.jiraIssueId,
      remote.comment.jiraCommentId,
      { timeoutMs: COMMENT_WRITE_TIMEOUT_MS }
    );
  } catch (error) {
    if (error instanceof JiraError && error.status === 404) return;
    throw writeRefusal(error);
  }
}
