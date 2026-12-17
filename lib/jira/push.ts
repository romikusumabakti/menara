import { and, eq, isNull, sql } from "drizzle-orm";
import { recordActivity } from "@/lib/activity";
import { db } from "@/lib/db";
import { issueComments, issues, projects, users } from "@/lib/db/schema";
import { getBranding } from "@/lib/instance-branding";
import { issueKey } from "@/lib/issue-key";
import {
  mentionedUserIds,
  mentionLink,
  mentionLinkPattern,
  unescapeMentionLabel,
} from "@/lib/mentions";
import { notifyJiraPushFailed } from "@/lib/notifications";
import { loadAccountByUserId } from "./accounts";
import { markdownToRichText } from "./adf";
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
  | { pushed: false; reason: "not-linked" | "push-disabled" | "conflict" };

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
  replyMode: ReplyPushMode
): Promise<{ richText: unknown; parentId?: string }> {
  const flavor = resolved.connection.flavor;
  const convert = async (markdown: string) =>
    markdownToRichText(markdown, flavor, {
      accountByUserId: await loadAccountByUserId(),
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

/** Post a Menara comment to Jira and remember the remote id it got. */
export async function pushComment(
  commentId: string,
  replyMode: ReplyPushMode = REPLY_PUSH_MODE
): Promise<PushResult> {
  const [comment] = await db
    .select()
    .from(issueComments)
    .where(eq(issueComments.id, commentId))
    .limit(1);
  // A comment that already carries a remote id is a mirror of Jira's own — it
  // must never be posted back. A deleted one (a tombstone) is not posted.
  if (!comment || comment.jiraCommentId || comment.deletedAt) {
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
  if (!issue?.jiraIssueId) return { pushed: false, reason: "not-linked" };

  const resolved = await resolveLink(issue.projectId);
  if (!resolved) return { pushed: false, reason: "not-linked" };
  if (!(resolved.link.enabled && resolved.link.pushEnabled)) {
    return { pushed: false, reason: "push-disabled" };
  }

  const { richText, parentId } = await jiraCommentBody(
    comment,
    resolved,
    replyMode
  );
  const client = new JiraClient(resolved.credentials);
  const created = parentId
    ? await client.addComment(issue.jiraIssueId, richText, { parentId })
    : await client.addComment(issue.jiraIssueId, richText);
  // The comment may have been edited or deleted while the post was in
  // flight: it had no remote id yet, so that change stayed local. Catch Jira
  // up now rather than leave a stale or orphaned copy there.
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
    await client.deleteComment(issue.jiraIssueId, created.id).catch((error) => {
      console.error(
        `Failed to delete the Jira copy of deleted comment ${comment.id}:`,
        error
      );
    });
  } else if (landed.changed) {
    const edited = await jiraCommentBody(
      { ...comment, body: landed.body },
      resolved,
      replyMode
    );
    await client.updateComment(issue.jiraIssueId, created.id, edited.richText);
  }

  return { pushed: true, fields: [] };
}

/** How long a person waits on Jira for an edit or a delete of a comment. */
export const COMMENT_WRITE_TIMEOUT_MS = 10_000;

/**
 * Jira refused or failed a comment edit or delete that a person is waiting
 * on: `jiraCommentRefused` when Jira answered no (a 4xx: no permission to
 * edit others' comments, the comment is gone, the body is invalid),
 * `jiraUnavailable` when it could not answer (timeout, network, 429, 5xx,
 * the link or its credentials unusable).
 */
export class JiraWriteRefusedError extends Error {
  constructor(
    readonly code: "jiraCommentRefused" | "jiraUnavailable",
    options?: { cause?: unknown }
  ) {
    super(`Jira comment write failed: ${code}`, options);
    this.name = "JiraWriteRefusedError";
  }
}

function writeRefusal(error: unknown): JiraWriteRefusedError {
  if (error instanceof JiraWriteRefusedError) return error;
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
 * push. A comment not in Jira is a no-op. Throws JiraWriteRefusedError.
 */
export async function pushCommentEdit(
  commentId: string,
  body: string
): Promise<void> {
  try {
    const remote = await remoteComment(commentId);
    if (!remote) return;
    const { richText } = await jiraCommentBody(
      { ...remote.comment, body },
      remote.resolved,
      REPLY_PUSH_MODE
    );
    await remote.client.updateComment(
      remote.jiraIssueId,
      remote.comment.jiraCommentId,
      richText,
      { timeoutMs: COMMENT_WRITE_TIMEOUT_MS }
    );
  } catch (error) {
    throw writeRefusal(error);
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
