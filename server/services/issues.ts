import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  max,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { type AnyPgColumn, alias } from "drizzle-orm/pg-core";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  type AccessScope,
  accessScopeFromSession,
  can,
  requireProjectPermissionForAllIn,
  requireProjectPermissionIn,
  roleOn,
  scopedProjectFilter,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { changedFields } from "@/lib/activity-diff";
import {
  bestEffort,
  environmentNameOf,
  issueKeyOf,
  issueKeysOf,
  joinNames,
  projectNameOf,
  userNameOf,
} from "@/lib/activity-names";
import { viaActivityData } from "@/lib/activity-via";
import {
  assignableUsersWhere,
  projectVisibleUsersWhere,
} from "@/lib/assignees";
import { requireSession } from "@/lib/auth-session";
import { projectScope, requireProjectPermission } from "@/lib/authz";
import { COMMENT_PUSH_RETRYABLE_AFTER_MS } from "@/lib/comment-push-state";
import { db } from "@/lib/db";
import { one } from "@/lib/db/one";
import {
  environments,
  type Issue,
  type IssueComment,
  type IssuePriority,
  type IssueStatus,
  type IssueType,
  issueAttachments,
  issueCommentReactions,
  issueComments,
  issueLabels,
  issuePriorityEnum,
  issueStatusEnum,
  issues,
  type JiraStatusMapEntry,
  jiraProjectLinks,
  type LabelLite,
  labels,
  projectMembers,
  projects,
  users as userTable,
} from "@/lib/db/schema";
import { normalizeEmoji } from "@/lib/emoji";
import { issueKey, parseIssueKey } from "@/lib/issue-key";
import { insertIssueWithNextNumber } from "@/lib/issue-number";
import {
  type IssueSort,
  type IssueView,
  OPEN_STATUSES,
  resolveStatusFilter,
} from "@/lib/issue-query";
import { resolveStatusTarget, statusEditColumns } from "@/lib/jira/mapping";
import {
  commentPushJobLive,
  deleteJiraAttachments,
  JiraWriteRefusedError,
  loadCommentFiles,
  type PushableField,
  pushCommentDelete,
  pushCommentEdit,
  pushStateValues,
} from "@/lib/jira/push";
import {
  decodeKeysetCursor,
  encodeCursor,
  InvalidCursorError,
  type KeysetKey,
  keysetAfter,
  keysetOrderBy,
  keysetPosition,
} from "@/lib/keyset";
import { mentionedUsers } from "@/lib/mentions";
import {
  createBulkNotifications,
  issueNotification,
  notifyIssueAssigned,
  notifyIssueCommented,
  notifyIssueMention,
  notifyIssueStatusChanged,
  recipientsExcept,
} from "@/lib/notifications";
import { enqueue, type JobMap } from "@/lib/queue";
import { deleteStoredObjects } from "@/lib/storage";
import type { ActionResponse, IssueCard, UserRef } from "@/lib/types";
import {
  issueInputSchema,
  issuePrioritySchema,
  issueStatusSchema,
  issueTypeSchema,
  issueUpdateSchema,
  uuidSchema,
} from "@/lib/validation";
import { badRequest, CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";
import {
  attachDrafts,
  draftFiles,
  referencedAttachmentIds,
} from "@/server/services/comment-attachments";
import {
  type IssueEventChange,
  type IssueEventView,
  issueFieldChanges,
  labelsValue,
  listIssueEvents,
  recordIssueEvents,
} from "@/server/services/issue-events";
import { getProjectWithEnvironments } from "@/server/services/project-catalog";
import {
  type AssignableUserRow,
  listAssignableUsers,
} from "@/server/services/users";

/**
 * Which local field edits are mirrored to Jira, and under which name.
 * Everything absent from this map (type, parent, environment) is
 * Menara-only by design — see lib/jira/push.ts for why the allowlist is small.
 */
const JIRA_PUSHABLE: Record<string, PushableField> = {
  title: "title",
  description: "description",
  status: "status",
  priority: "priority",
  assigneeId: "assignee",
};

/**
 * Queue a write-back. Deliberately fire-and-forget from the action's point of
 * view: the handler re-checks that the project is linked and has `pushEnabled`,
 * so an unlinked project just costs one no-op job rather than a lookup on every
 * issue edit. A Redis outage must not fail the edit that already committed, so
 * the enqueue swallows its own errors — the reconcile sweep is the backstop.
 */
async function enqueueJiraPush<N extends "jira/push.issue">(
  name: N,
  data: JobMap[N]
): Promise<void> {
  try {
    await enqueue(name, data, { attempts: 3, backoffMs: 5_000 });
  } catch (error) {
    console.error("Failed to enqueue Jira push:", error);
  }
}

/**
 * Queue the Jira push of a comment. The first push is keyed by the comment
 * (`jira-push-comment-<id>`); a Retry (`retry`) gets a job id of its own, so
 * it is not swallowed by the last try's job still holding that key while it
 * finishes. Retry only runs once no push job for the comment is live, or
 * after one failed (which ends its job's writes), so the comment is never
 * posted twice. Throws when the queue is down.
 */
async function enqueueCommentPush(
  commentId: string,
  retry = false
): Promise<void> {
  await enqueue(
    "jira/push.comment",
    { commentId },
    {
      attempts: 3,
      backoffMs: 5_000,
      jobId: retry
        ? `jira-push-comment-${commentId}-retry-${randomUUID()}`
        : `jira-push-comment-${commentId}`,
    }
  );
}

/** The project of `issueId` sends comments to Jira (linked, pushing). */
async function commentPushOn(issueId: string): Promise<boolean> {
  const [row] = await db
    .select({
      enabled: jiraProjectLinks.enabled,
      pushEnabled: jiraProjectLinks.pushEnabled,
    })
    .from(issues)
    .innerJoin(
      jiraProjectLinks,
      eq(jiraProjectLinks.projectId, issues.projectId)
    )
    .where(and(eq(issues.id, issueId), isNotNull(issues.jiraIssueId)))
    .limit(1);
  return Boolean(row?.enabled && row.pushEnabled);
}

/**
 * Attach each issue's labels in one round-trip (avoids relational M2M). Returns
 * the same rows with a `labels` array added.
 */
async function attachLabels<T extends { id: string }>(
  rows: T[]
): Promise<(T & { labels: LabelLite[] })[]> {
  if (rows.length === 0) return [];
  const pairs = await db
    .select({
      issueId: issueLabels.issueId,
      id: labels.id,
      name: labels.name,
      color: labels.color,
    })
    .from(issueLabels)
    .innerJoin(labels, eq(labels.id, issueLabels.labelId))
    .where(
      inArray(
        issueLabels.issueId,
        rows.map((r) => r.id)
      )
    );
  const byIssue = new Map<string, LabelLite[]>();
  for (const p of pairs) {
    const arr = byIssue.get(p.issueId) ?? [];
    arr.push({ id: p.id, name: p.name, color: p.color });
    byIssue.set(p.issueId, arr);
  }
  return rows.map((r) => ({ ...r, labels: byIssue.get(r.id) ?? [] }));
}

/** Look up a project's issue-key prefix (for notification text). */
async function projectKeyOf(projectId: string): Promise<string> {
  const [row] = await db
    .select({ key: projects.key })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  return row?.key ?? "";
}

/** projectKeyOf for each distinct project of a bulk action. */
async function projectKeysOf(
  projectIds: readonly string[]
): Promise<Map<string, string>> {
  const keys = new Map<string, string>();
  for (const projectId of new Set(projectIds)) {
    keys.set(projectId, await projectKeyOf(projectId));
  }
  return keys;
}

// An issue plus the display names needed by the list, credential-free.
export type IssueWithMeta = Issue & {
  createdBy: UserRef | null;
  assignee: UserRef | null;
  environment: { id: string; name: string } | null;
  labels: LabelLite[];
};

// Adds the owning project — for the cross-project (global) issues view.
export type GlobalIssue = IssueWithMeta & {
  project: { id: string; name: string; key: string };
  /** The Jira status is the project link's default for the Menara status. */
  jiraStatusIsDefault: boolean;
};

/** Map of projectId → count of not-yet-resolved issues, for the grid badges. */
export async function getOpenIssueCounts(): Promise<Record<string, number>> {
  await requireSession();
  try {
    const rows = await db
      .select({
        projectId: issues.projectId,
        count: sql<number>`count(*)::int`,
      })
      .from(issues)
      .where(
        and(
          inArray(issues.status, [...OPEN_STATUSES]),
          await projectScope(issues.projectId)
        )
      )
      .groupBy(issues.projectId);
    const map: Record<string, number> = {};
    for (const r of rows) map[r.projectId] = Number(r.count);
    return map;
  } catch (error) {
    console.error("Failed to count open issues:", error);
    return {};
  }
}

/** Assigned-and-unresolved counts for the sidebar badges. */
export type AssignedIssueCounts = {
  /** Across every project — the global "Issues" badge. */
  total: number;
  /** projectId → count, for the environment group's "Issues" badge. */
  byProject: Record<string, number>;
};

/**
 * Counts the caller's own unresolved issues, grouped by project. Deliberately
 * *assigned to me* rather than "all open": the global sidebar badge has to mean
 * "you owe work here", and a total-open count would light up permanently on any
 * backlog. The per-environment Issues badge is the opposite on purpose: it
 * shows every open issue in the project (see `getOpenIssueCounts`), matching
 * the list that page opens onto. The total is summed client-side rather than
 * costing a second round-trip.
 */
export async function getAssignedIssueCounts(): Promise<AssignedIssueCounts> {
  const session = await requireSession();
  try {
    const rows = await db
      .select({
        projectId: issues.projectId,
        count: sql<number>`count(*)::int`,
      })
      .from(issues)
      .where(
        and(
          eq(issues.assigneeId, session.user.id),
          inArray(issues.status, [...OPEN_STATUSES]),
          await projectScope(issues.projectId)
        )
      )
      .groupBy(issues.projectId);
    const byProject: Record<string, number> = {};
    let total = 0;
    for (const r of rows) {
      const n = Number(r.count);
      byProject[r.projectId] = n;
      total += n;
    }
    return { total, byProject };
  } catch (error) {
    console.error("Failed to count assigned issues:", error);
    return { total: 0, byProject: {} };
  }
}

/**
 * projectId → its Jira link's status map, for the issue list's status cell:
 * only the projects the caller sees (the same filter as the counts above),
 * and only links the issue page would offer Jira statuses for (enabled,
 * pushing, with a non-empty map). A pull-only link's map would let the list
 * send a Jira status the server then refuses to move Jira to.
 */
export async function listJiraStatusMaps(): Promise<
  Record<string, JiraStatusMapEntry[]>
> {
  await requireSession();
  const rows = await db
    .select({
      projectId: jiraProjectLinks.projectId,
      statusMap: jiraProjectLinks.statusMap,
    })
    .from(jiraProjectLinks)
    .where(
      and(
        eq(jiraProjectLinks.enabled, true),
        eq(jiraProjectLinks.pushEnabled, true),
        await projectScope(jiraProjectLinks.projectId)
      )
    );
  // An empty or absent map is dropped here: few links, one row each.
  const maps: Record<string, JiraStatusMapEntry[]> = {};
  for (const r of rows) {
    if (Array.isArray(r.statusMap) && r.statusMap.length) {
      maps[r.projectId] = r.statusMap;
    }
  }
  return maps;
}

// A subtask/child or the parent, in the minimal shape the detail page links to.
export type IssueRef = {
  id: string;
  number: number;
  title: string;
  status: string;
  type: string;
  jiraKey: string | null;
};

export type IssueDetail = Issue & {
  project: { id: string; name: string; key: string };
  environment: { id: string; name: string } | null;
  assignee: UserRef | null;
  createdBy: UserRef | null;
  labels: LabelLite[];
  parent: IssueRef | null;
  children: IssueRef[];
  /** The project link's status map, for a synced issue whose link pushes
   *  edits back; null otherwise (the four Menara statuses apply). */
  jiraStatusMap: JiraStatusMapEntry[] | null;
  /** Field change history, oldest first (the newest 500). */
  events: IssueEventView[];
  /** Oldest first; a reply's `parentId` names its root (one level). */
  comments: (IssueComment & {
    author: UserRef | null;
    reactions: ReactionSummary[];
    /** The viewer may edit and delete it (commentWriteAccess, issue:write). */
    canEdit: boolean;
  })[];
};

/** One emoji's reactions on a comment, as the viewer sees them. */
export type ReactionSummary = {
  emoji: string;
  count: number;
  /** The viewer is among the reactors. */
  mine: boolean;
  names: string[];
};

/**
 * The reactions on the comments `where` selects, per comment id, in one
 * query: grouped by emoji in the order each emoji first appeared, reactors
 * oldest first. A Menara user is named by their current name, a reactor
 * mirrored from Jira (no user) by the display name kept with the row.
 */
async function reactionSummaries(
  where: SQL,
  viewerId: string
): Promise<Map<string, ReactionSummary[]>> {
  const rows = await db
    .select({
      commentId: issueCommentReactions.commentId,
      emoji: issueCommentReactions.emoji,
      userId: issueCommentReactions.userId,
      userName: userTable.name,
      displayName: issueCommentReactions.displayName,
    })
    .from(issueCommentReactions)
    .innerJoin(
      issueComments,
      eq(issueComments.id, issueCommentReactions.commentId)
    )
    .leftJoin(userTable, eq(userTable.id, issueCommentReactions.userId))
    .where(where)
    .orderBy(
      asc(issueCommentReactions.createdAt),
      asc(issueCommentReactions.id)
    );
  const byComment = new Map<string, Map<string, ReactionSummary>>();
  for (const row of rows) {
    const byEmoji =
      byComment.get(row.commentId) ?? new Map<string, ReactionSummary>();
    byComment.set(row.commentId, byEmoji);
    const summary = byEmoji.get(row.emoji) ?? {
      emoji: row.emoji,
      count: 0,
      mine: false,
      names: [],
    };
    byEmoji.set(row.emoji, summary);
    summary.count += 1;
    if (row.userId !== null && row.userId === viewerId) summary.mine = true;
    const name = row.userName ?? row.displayName;
    if (name) summary.names.push(name);
  }
  return new Map(
    [...byComment].map(([id, byEmoji]) => [id, [...byEmoji.values()]])
  );
}

/** Resolve a single issue by its human key (`CMEM` + number) with its thread. */
export async function getIssueDetail(
  projectKey: string,
  number: number
): Promise<IssueDetail | null> {
  let scope: AccessScope;
  try {
    scope = await accessScopeFromSession();
  } catch (error) {
    // A refusal (no session) propagates; a failed lookup reads as no issue,
    // like a failed query below.
    if (error instanceof HTTPException) throw error;
    console.error("Failed to load issue detail:", error);
    return null;
  }
  return getIssueDetailFor(scope, projectKey, number);
}

/**
 * getIssueDetail for an explicit scope (the assistant worker has no session):
 * null when the project or issue is missing or the project is invisible.
 */
export async function getIssueDetailFor(
  scope: AccessScope,
  projectKey: string,
  number: number
): Promise<IssueDetail | null> {
  try {
    const project = await db.query.projects.findFirst({
      where: { key: projectKey.toUpperCase() },
      columns: { id: true },
    });
    if (!project) return null;
    if (!roleOn(scope, project.id)) return null;
    const issue = await db.query.issues.findFirst({
      where: { projectId: project.id, number },
      with: {
        project: { columns: { id: true, name: true, key: true } },
        environment: { columns: { id: true, name: true } },
        assignee: { columns: { id: true, name: true, image: true } },
        createdBy: { columns: { id: true, name: true, image: true } },
        comments: {
          with: { author: { columns: { id: true, name: true, image: true } } },
          orderBy: { createdAt: "asc" },
        },
      },
    });
    if (!issue) return null;
    const [withLabels] = await attachLabels([issue]);

    const refCols = {
      id: issues.id,
      number: issues.number,
      title: issues.title,
      status: issues.status,
      type: issues.type,
      jiraKey: issues.jiraKey,
    };
    const children = await db
      .select(refCols)
      .from(issues)
      .where(eq(issues.parentId, issue.id))
      .orderBy(asc(issues.number));
    let parent: IssueRef | null = null;
    if (issue.parentId) {
      const [p] = await db
        .select(refCols)
        .from(issues)
        .where(eq(issues.id, issue.parentId))
        .limit(1);
      parent = p ?? null;
    }
    let jiraStatusMap: JiraStatusMapEntry[] | null = null;
    let jiraPushOn = false;
    if (issue.jiraIssueId) {
      const [link] = await db
        .select({
          statusMap: jiraProjectLinks.statusMap,
          enabled: jiraProjectLinks.enabled,
          pushEnabled: jiraProjectLinks.pushEnabled,
        })
        .from(jiraProjectLinks)
        .where(eq(jiraProjectLinks.projectId, project.id))
        .limit(1);
      jiraPushOn = Boolean(link?.enabled && link.pushEnabled);
      if (jiraPushOn && link?.statusMap?.length) {
        jiraStatusMap = link.statusMap;
      }
    }
    const reactions = await reactionSummaries(
      eq(issueComments.issueId, issue.id),
      scope.userId
    );
    const canWrite = can(scope, project.id, { issue: ["write"] });
    const events = await listIssueEvents(issue.id);
    return {
      ...withLabels,
      events,
      comments: issue.comments.map((c) => ({
        ...c,
        // A tombstone shows no text, whatever the row still holds.
        body: c.deletedAt ? "" : c.body,
        reactions: reactions.get(c.id) ?? [],
        canEdit:
          canWrite && commentWriteAccess(scope, { ...c, jiraPushOn }) === "ok",
      })),
      parent,
      children,
      jiraStatusMap,
    } as unknown as IssueDetail;
  } catch (error) {
    console.error("Failed to load issue detail:", error);
    return null;
  }
}

/**
 * Where an issue key people wrote points: a Menara key (project key + number)
 * first, else a Jira key mirrored on an issue, newest sync first when two
 * issues carry the same one. Only projects the viewer sees count, so a hidden
 * key answers like a missing one.
 */
export async function resolveIssueKeyFor(
  scope: AccessScope,
  raw: string
): Promise<{ projectKey: string; number: number } | null> {
  const parsed = parseIssueKey(raw);
  if (!parsed) return null;
  const project = await db.query.projects.findFirst({
    where: { key: parsed.prefix },
    columns: { id: true, key: true },
  });
  if (project && roleOn(scope, project.id)) {
    const issue = await db.query.issues.findFirst({
      where: { projectId: project.id, number: parsed.number },
      columns: { number: true },
    });
    if (issue) return { projectKey: project.key, number: issue.number };
  }
  const visible = Object.keys(scope.projectRoles);
  if (!scope.seesAllProjects && visible.length === 0) return null;
  const [mirrored] = await db
    .select({ projectKey: projects.key, number: issues.number })
    .from(issues)
    .innerJoin(projects, eq(projects.id, issues.projectId))
    .where(
      and(
        eq(issues.jiraKey, parsed.key),
        scope.seesAllProjects ? undefined : inArray(issues.projectId, visible)
      )
    )
    .orderBy(sql`${issues.jiraSyncedAt} desc nulls last`, desc(issues.number))
    .limit(1);
  return mirrored ?? null;
}

/** The hover card of the issue a key names, if the viewer can see it. */
export async function getIssueCardFor(
  scope: AccessScope,
  raw: string
): Promise<IssueCard | null> {
  const target = await resolveIssueKeyFor(scope, raw);
  if (!target) return null;
  const [row] = await db
    .select({
      number: issues.number,
      jiraKey: issues.jiraKey,
      title: issues.title,
      status: issues.status,
      type: issues.type,
      priority: issues.priority,
      projectKey: projects.key,
      projectName: projects.name,
      assigneeId: userTable.id,
      assigneeName: userTable.name,
      assigneeImage: userTable.image,
    })
    .from(issues)
    .innerJoin(projects, eq(projects.id, issues.projectId))
    .leftJoin(userTable, eq(userTable.id, issues.assigneeId))
    .where(
      and(eq(projects.key, target.projectKey), eq(issues.number, target.number))
    )
    .limit(1);
  if (!row) return null;
  return {
    key: issueKey(row),
    title: row.title,
    status: row.status,
    type: row.type,
    priority: row.priority,
    projectName: row.projectName,
    assignee: row.assigneeId
      ? {
          id: row.assigneeId,
          name: row.assigneeName ?? "",
          image: row.assigneeImage ?? null,
        }
      : null,
  };
}

export async function getIssueCard(raw: string): Promise<IssueCard | null> {
  return getIssueCardFor(await accessScopeFromSession(), raw);
}

/**
 * The key prefixes worth linking in text for this viewer: the keys of the
 * projects they see and the Jira project keys mirrored on those projects'
 * issues. Tokens with any other prefix ("UTF-8", "SHA-256") stay text.
 */
export async function listIssueKeyPrefixesFor(
  scope: AccessScope
): Promise<string[]> {
  const visible = Object.keys(scope.projectRoles);
  if (!scope.seesAllProjects && visible.length === 0) return [];
  const inScope = (column: typeof projects.id | typeof issues.projectId) =>
    scope.seesAllProjects ? undefined : inArray(column, visible);
  const own = await db
    .select({ prefix: projects.key })
    .from(projects)
    .where(inScope(projects.id));
  const mirrored = await db
    .selectDistinct({
      prefix: sql<string>`split_part(${issues.jiraKey}, '-', 1)`,
    })
    .from(issues)
    .where(and(isNotNull(issues.jiraKey), inScope(issues.projectId)));
  return [...new Set([...own, ...mirrored].map((r) => r.prefix))];
}

/** listIssueKeyPrefixesFor for the signed-in user. */
export async function listIssueKeyPrefixes(): Promise<string[]> {
  return listIssueKeyPrefixesFor(await accessScopeFromSession());
}

/** resolveIssueKeyFor for the signed-in user. */
export async function resolveIssueKey(
  raw: string
): Promise<{ projectKey: string; number: number } | null> {
  return resolveIssueKeyFor(await accessScopeFromSession(), raw);
}

export async function addComment(
  issueId: string,
  body: string,
  parentCommentId?: string,
  attachmentIds?: readonly string[]
): Promise<{ success: boolean; message?: string; id?: string }> {
  return addCommentFor(
    await accessScopeFromSession(),
    issueId,
    body,
    undefined,
    parentCommentId,
    attachmentIds
  );
}

/**
 * The root a reply to `parentCommentId` belongs under: threads are one level
 * deep (Jira's model), so a reply to a reply goes under that reply's root. A
 * parent missing or on another issue is a 404; a tombstone takes no new
 * replies (409 commentDeleted).
 */
async function replyRootId(
  issueId: string,
  parentCommentId: string
): Promise<string> {
  const [parent] = await db
    .select({
      id: issueComments.id,
      parentId: issueComments.parentId,
      deletedAt: issueComments.deletedAt,
    })
    .from(issueComments)
    .where(
      and(
        eq(issueComments.id, parentCommentId),
        eq(issueComments.issueId, issueId)
      )
    )
    .limit(1);
  if (!parent) {
    const t = await getServerTranslator("actionErrors");
    throw new CodedHTTPException(404, "commentNotFound", t("commentNotFound"));
  }
  if (parent.deletedAt) return commentDeleted();
  return parent.parentId ?? parent.id;
}

/** A refusal to reply or react to a tombstone ("Comment deleted"). */
async function commentDeleted(): Promise<never> {
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(409, "commentDeleted", t("commentDeleted"));
}

/** A refusal for a comment that is missing or the scope cannot see. */
async function commentNotFound(): Promise<never> {
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(404, "commentNotFound", t("commentNotFound"));
}

/**
 * The comment a reaction names, checked, and the emoji's stored form
 * (lib/emoji normalizeEmoji: `❤` and `❤️` are one reaction). `emoji` must be
 * one emoji (else a coded 400), and the comment must exist on an issue the scope can read (on `issueId`,
 * when the caller named the issue). A comment the scope cannot see answers
 * exactly like a missing one, so the refusal never tells it exists. With
 * `refuseDeleted` (adding a reaction) a tombstone is refused, coded
 * commentDeleted; taking a reaction back stays a no-op there.
 */
async function reactableComment(
  scope: AccessScope,
  commentId: string,
  emoji: string,
  issueId?: string,
  { refuseDeleted = false }: { refuseDeleted?: boolean } = {}
): Promise<string> {
  const stored = normalizeEmoji(emoji);
  if (stored === null) {
    const t = await getServerTranslator("actionErrors");
    throw new CodedHTTPException(400, "invalidEmoji", t("invalidEmoji"));
  }
  if (!uuidSchema.safeParse(commentId).success) return commentNotFound();
  const [row] = await db
    .select({
      issueId: issueComments.issueId,
      projectId: issues.projectId,
      deletedAt: issueComments.deletedAt,
    })
    .from(issueComments)
    .innerJoin(issues, eq(issues.id, issueComments.issueId))
    .where(eq(issueComments.id, commentId))
    .limit(1);
  if (
    !row ||
    (issueId !== undefined && row.issueId !== issueId) ||
    !can(scope, row.projectId, { project: ["read"] })
  ) {
    return commentNotFound();
  }
  if (refuseDeleted && row.deletedAt) return commentDeleted();
  return stored;
}

export type CommentReactionResult = {
  success: true;
  /** The comment's reactions after the change, as the viewer sees them. */
  reactions: ReactionSummary[];
};

/**
 * React to a comment with one emoji. Anyone who can read the issue may;
 * adding the same emoji twice keeps one reaction. Menara-only (not mirrored to
 * Jira), no notification and no activity row: a reaction is not news.
 * `issueId` pins the comment to the issue an agent named.
 */
export async function addCommentReactionFor(
  scope: AccessScope,
  commentId: string,
  emoji: string,
  issueId?: string
): Promise<CommentReactionResult> {
  const stored = await reactableComment(scope, commentId, emoji, issueId, {
    refuseDeleted: true,
  });
  await db
    .insert(issueCommentReactions)
    .values({ commentId, userId: scope.userId, emoji: stored })
    .onConflictDoNothing({
      target: [
        issueCommentReactions.commentId,
        issueCommentReactions.userId,
        issueCommentReactions.emoji,
      ],
      where: sql`${issueCommentReactions.userId} is not null`,
    });
  return commentReactions(commentId, scope.userId);
}

/** Take back one's own reaction; removing one that isn't there is a no-op. */
export async function removeCommentReactionFor(
  scope: AccessScope,
  commentId: string,
  emoji: string,
  issueId?: string
): Promise<CommentReactionResult> {
  const stored = await reactableComment(scope, commentId, emoji, issueId);
  await db
    .delete(issueCommentReactions)
    .where(
      and(
        eq(issueCommentReactions.commentId, commentId),
        eq(issueCommentReactions.userId, scope.userId),
        eq(issueCommentReactions.emoji, stored)
      )
    );
  return commentReactions(commentId, scope.userId);
}

async function commentReactions(
  commentId: string,
  viewerId: string
): Promise<CommentReactionResult> {
  const summaries = await reactionSummaries(
    eq(issueCommentReactions.commentId, commentId),
    viewerId
  );
  return { success: true, reactions: summaries.get(commentId) ?? [] };
}

export async function addCommentReaction(
  commentId: string,
  emoji: string
): Promise<CommentReactionResult> {
  return addCommentReactionFor(
    await accessScopeFromSession(),
    commentId,
    emoji
  );
}

export async function removeCommentReaction(
  commentId: string,
  emoji: string
): Promise<CommentReactionResult> {
  return removeCommentReactionFor(
    await accessScopeFromSession(),
    commentId,
    emoji
  );
}

/** Why a comment can or cannot be edited or deleted by the scope. */
export type CommentWriteAccess =
  "ok" | "notAuthor" | "pushDisabled" | "deleted";

/**
 * The rights rule for editing and deleting a comment: only its author, never
 * an admin on their behalf (a Jira comment counts as the author's when sync
 * mapped its Jira account to them), never a tombstone, and a comment that is
 * in Jira only while the project's link pushes (`jiraPushOn`), because the
 * change must reach Jira first. Issue write rights are checked separately.
 */
export function commentWriteAccess(
  scope: Pick<AccessScope, "userId">,
  comment: Pick<IssueComment, "authorId" | "deletedAt" | "jiraCommentId"> & {
    jiraPushOn: boolean;
  }
): CommentWriteAccess {
  if (comment.deletedAt) return "deleted";
  if (comment.authorId === null || comment.authorId !== scope.userId) {
    return "notAuthor";
  }
  if (comment.jiraCommentId && !comment.jiraPushOn) return "pushDisabled";
  return "ok";
}

const COMMENT_ACCESS_REFUSALS = {
  notAuthor: { status: 403, code: "commentNotAuthor" },
  pushDisabled: { status: 409, code: "commentPushDisabled" },
  deleted: { status: 409, code: "commentDeleted" },
} as const;

/** A Jira refusal of a comment write, as the coded refusal the user sees. */
async function jiraWriteRefusal(error: JiraWriteRefusedError): Promise<never> {
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(
    error.code === "jiraCommentRefused" ? 409 : 502,
    error.code,
    t(error.code)
  );
}

/** Run a Jira comment write, its failure turned into a coded refusal. */
async function writeToJira<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof JiraWriteRefusedError) {
      await jiraWriteRefusal(error);
    }
    throw error;
  }
}

/**
 * The comment `commentId` names, checked for an edit or a delete by the
 * scope: it exists on an issue the scope reads (on `issueId`, when the caller
 * named the issue; else it answers like a missing one), the scope has issue
 * write rights there, and commentWriteAccess allows it.
 */
async function writableComment(
  scope: AccessScope,
  commentId: string,
  issueId?: string
) {
  if (!uuidSchema.safeParse(commentId).success) return commentNotFound();
  const [row] = await db
    .select({
      id: issueComments.id,
      issueId: issueComments.issueId,
      authorId: issueComments.authorId,
      body: issueComments.body,
      editedAt: issueComments.editedAt,
      deletedAt: issueComments.deletedAt,
      jiraCommentId: issueComments.jiraCommentId,
      projectId: issues.projectId,
    })
    .from(issueComments)
    .innerJoin(issues, eq(issues.id, issueComments.issueId))
    .where(eq(issueComments.id, commentId))
    .limit(1);
  if (
    !row ||
    (issueId !== undefined && row.issueId !== issueId) ||
    !can(scope, row.projectId, { project: ["read"] })
  ) {
    return commentNotFound();
  }
  await requireProjectPermissionIn(
    scope,
    { projectId: row.projectId },
    { issue: ["write"] }
  );
  let jiraPushOn = false;
  if (row.jiraCommentId) {
    const [link] = await db
      .select({
        enabled: jiraProjectLinks.enabled,
        pushEnabled: jiraProjectLinks.pushEnabled,
      })
      .from(jiraProjectLinks)
      .where(eq(jiraProjectLinks.projectId, row.projectId))
      .limit(1);
    jiraPushOn = Boolean(link?.enabled && link.pushEnabled);
  }
  const access = commentWriteAccess(scope, { ...row, jiraPushOn });
  if (access !== "ok") {
    const { status, code } = COMMENT_ACCESS_REFUSALS[access];
    const t = await getServerTranslator("actionErrors");
    throw new CodedHTTPException(status, code, t(code));
  }
  return row;
}

/** The longest comment body, in characters (addCommentFor's cap). */
const MAX_COMMENT_LENGTH = 20_000;

/**
 * Edit one's own comment (commentWriteAccess). A comment that is in Jira is
 * changed there first, synchronously (10 s at most): only when Jira took it
 * is the new body stored, so a refusal or a timeout changes nothing (coded
 * jiraCommentRefused / jiraUnavailable). Sets `edited_at`; the issue's
 * `updated_at` stays (an edit is not news). People the new body mentions and
 * the old one did not are notified, nobody else. An unchanged body changes
 * nothing (`editedAt` stays what it was). `issueId` pins the comment to the
 * issue an agent named.
 *
 * Files: `attachmentIds` are drafts the author uploaded for this edit
 * (attached with it; uploaded to Jira first for a comment in Jira, a refusal
 * is jiraAttachmentUploadFailed). With `dropUnnamedFiles` (the page's
 * editor, which shows the whole body) a file of the comment the new body no
 * longer names is removed: its row, its object and its copy in Jira. Without
 * it (an agent's edit) those files are kept.
 *
 * `sawWholeBody` (an agent's edit) tells whether the caller could read the
 * stored body whole; when not (cut or redacted), the edit would write back
 * a partial text and is refused, 409 commentBodyIncomplete.
 *
 * A comment in Jira whose push had failed is up to date once Jira took the
 * edit: its push state is cleared with it.
 */
export async function updateCommentFor(
  scope: AccessScope,
  commentId: string,
  body: string,
  issueId?: string,
  attachmentIds: readonly string[] = [],
  options: {
    dropUnnamedFiles?: boolean;
    sawWholeBody?: (storedBody: string) => boolean;
  } = {}
): Promise<{ id: string; editedAt: string | null }> {
  const trimmed = (body ?? "").trim();
  if (!trimmed || trimmed.length > MAX_COMMENT_LENGTH) {
    const code = trimmed ? "commentTooLong" : "commentEmpty";
    const t = await getServerTranslator("actionErrors");
    throw new CodedHTTPException(400, code, t(code));
  }
  const named = referencedAttachmentIds(trimmed);
  // Up to two passes: a push job may give the comment its Jira id between
  // our read and our write; the write then misses and the pass is redone.
  for (let pass = 1; ; pass++) {
    const comment = await writableComment(scope, commentId, issueId);
    if (options.sawWholeBody && !options.sawWholeBody(comment.body)) {
      const t = await getServerTranslator("actionErrors");
      throw new CodedHTTPException(
        409,
        "commentBodyIncomplete",
        t("commentBodyIncomplete")
      );
    }
    const current = await loadCommentFiles(comment.id);
    const currentIds = new Set(current.map((f) => f.id));
    const drafts = await draftFiles(
      scope.userId,
      comment.issueId,
      attachmentIds.filter((id) => !currentIds.has(id.toLowerCase()))
    );
    const keeps = (f: { id: string }) =>
      named.has(f.id) || !options.dropUnnamedFiles;
    const kept = current.filter(keeps);
    const dropped = current.filter((f) => !keeps(f));
    if (
      trimmed === comment.body &&
      drafts.length === 0 &&
      dropped.length === 0
    ) {
      return {
        id: comment.id,
        editedAt: comment.editedAt?.toISOString() ?? null,
      };
    }
    const uploaded = comment.jiraCommentId
      ? await writeToJira(() =>
          pushCommentEdit(comment.id, trimmed, [...kept, ...drafts])
        )
      : new Map<string, string>();
    const editedAt = new Date();
    const stored = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(issueComments)
        .set({
          body: trimmed,
          editedAt,
          // Jira took this body (above): nothing is left to send.
          ...(comment.jiraCommentId ? pushStateValues(null) : {}),
        })
        .where(
          and(
            eq(issueComments.id, comment.id),
            isNull(issueComments.deletedAt),
            sameJiraCommentId(comment.jiraCommentId)
          )
        )
        .returning({ id: issueComments.id });
      if (!row) return false;
      await attachDrafts(
        tx,
        comment.id,
        drafts.map((f) => f.id)
      );
      for (const [fileId, jiraAttachmentId] of uploaded) {
        await tx
          .update(issueAttachments)
          .set({ jiraAttachmentId })
          .where(eq(issueAttachments.id, fileId));
      }
      if (dropped.length > 0) {
        await tx.delete(issueAttachments).where(
          inArray(
            issueAttachments.id,
            dropped.map((f) => f.id)
          )
        );
      }
      return true;
    });
    if (!stored) {
      // Deleted (the next pass refuses it) or given another Jira id.
      if (pass < 2) continue;
      return commentChanged();
    }
    await deleteStoredObjects(dropped.map((f) => f.storageKey));
    await deleteJiraAttachments(
      comment.issueId,
      dropped.flatMap((f) => (f.jiraAttachmentId ? [f.jiraAttachmentId] : []))
    );
    await notifyNewMentions(scope, comment, trimmed);
    return { id: comment.id, editedAt: editedAt.toISOString() };
  }
}

/** The comment still has the Jira id `jiraCommentId` (null: still none). */
function sameJiraCommentId(jiraCommentId: string | null): SQL {
  return sql`${issueComments.jiraCommentId} is not distinct from ${jiraCommentId}`;
}

/** A comment that kept changing under an edit or a delete (two passes). */
async function commentChanged(): Promise<never> {
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(409, "commentChanged", t("commentChanged"));
}

/** After an edit: notify the people the new body mentions and the old not. */
async function notifyNewMentions(
  scope: AccessScope,
  comment: { issueId: string; body: string },
  body: string
): Promise<void> {
  try {
    const context = await mentionContext(comment.issueId);
    if (context) {
      const before = new Set(
        mentionedUsers(comment.body, context.users).map((u) => u.id)
      );
      await notifyMentions(context, body, scope.userId, before);
    }
  } catch (error) {
    // The edit is stored; a failed notification must not report it failed.
    console.error("Failed to notify mentions of an edited comment:", error);
  }
}

/**
 * Delete one's own comment (commentWriteAccess). A comment that is in Jira is
 * deleted there first, synchronously, as for updateCommentFor; a refusal
 * changes nothing. A root with replies becomes a tombstone (`tombstone`: body
 * cleared, `deleted_at` set, its reactions and attached files removed, the
 * replies keep their thread); any other comment is deleted with its
 * reactions and files (`deleted`). Files leave object storage best-effort.
 * No notification; the issue's `updated_at` stays.
 */
export async function deleteCommentFor(
  scope: AccessScope,
  commentId: string,
  issueId?: string
): Promise<{ id: string; mode: "tombstone" | "deleted" }> {
  // Two passes at most, as in updateCommentFor: a write that misses because
  // the comment got (another) Jira id meanwhile is redone with that id.
  for (let pass = 1; ; pass++) {
    const comment = await writableComment(scope, commentId, issueId);
    const [reply] = await db
      .select({ id: issueComments.id })
      .from(issueComments)
      .where(eq(issueComments.parentId, comment.id))
      .limit(1);
    if (comment.jiraCommentId) {
      await writeToJira(() => pushCommentDelete(comment.id));
    }
    const mode = reply ? "tombstone" : "deleted";
    const unchanged = and(
      eq(issueComments.id, comment.id),
      isNull(issueComments.deletedAt),
      sameJiraCommentId(comment.jiraCommentId)
    );
    const removed = await db.transaction(async (tx) => {
      const files = await tx
        .select({
          storageKey: issueAttachments.storageKey,
          jiraAttachmentId: issueAttachments.jiraAttachmentId,
        })
        .from(issueAttachments)
        .where(eq(issueAttachments.commentId, comment.id));
      if (mode === "deleted") {
        // Reactions and files go with the row (cascade).
        const [gone] = await tx
          .delete(issueComments)
          .where(unchanged)
          .returning({ id: issueComments.id });
        if (!gone) return null;
      } else {
        const [kept] = await tx
          .update(issueComments)
          // A queued push skips a tombstone (pushComment), so nothing is
          // pending for it any more.
          .set({
            body: "",
            deletedAt: new Date(),
            ...pushStateValues(null),
          })
          .where(unchanged)
          .returning({ id: issueComments.id });
        if (!kept) return null;
        await tx
          .delete(issueCommentReactions)
          .where(eq(issueCommentReactions.commentId, comment.id));
        await tx
          .delete(issueAttachments)
          .where(eq(issueAttachments.commentId, comment.id));
      }
      return files;
    });
    if (removed === null) {
      if (pass < 2) continue;
      return commentChanged();
    }
    await deleteStoredObjects(removed.map((f) => f.storageKey));
    // The comment's files Menara uploaded to Jira go too (best-effort), so
    // Jira keeps no orphaned copies.
    await deleteJiraAttachments(
      comment.issueId,
      removed.flatMap((f) => (f.jiraAttachmentId ? [f.jiraAttachmentId] : []))
    );
    return { id: comment.id, mode };
  }
}

/** The page's edit: its editor shows the whole body, so it may drop files. */
export async function updateComment(
  commentId: string,
  body: string,
  attachmentIds?: readonly string[]
): Promise<{ id: string; editedAt: string | null }> {
  return updateCommentFor(
    await accessScopeFromSession(),
    commentId,
    body,
    undefined,
    attachmentIds,
    { dropUnnamedFiles: true }
  );
}

/**
 * Send a comment whose Jira push failed again (the "Not sent to Jira ·
 * Retry" badge): it goes back to `pending` and a push job is queued. Anyone
 * who may write the issue can retry. A comment `pending` for
 * COMMENT_PUSH_RETRYABLE_AFTER_MS with no live push job (a worker that died,
 * a job that never cleared it) counts as failed. Any other comment is 409
 * commentPushNotFailed; a deleted one 409 commentDeleted. `issueId` pins
 * the comment to the issue an agent named.
 */
export async function retryCommentPushFor(
  scope: AccessScope,
  commentId: string,
  issueId?: string
): Promise<{ id: string; pushState: "pending" }> {
  if (!uuidSchema.safeParse(commentId).success) return commentNotFound();
  const [row] = await db
    .select({
      id: issueComments.id,
      issueId: issueComments.issueId,
      deletedAt: issueComments.deletedAt,
      pushState: issueComments.pushState,
      pushStateAt: issueComments.pushStateAt,
      projectId: issues.projectId,
    })
    .from(issueComments)
    .innerJoin(issues, eq(issues.id, issueComments.issueId))
    .where(eq(issueComments.id, commentId))
    .limit(1);
  if (
    !row ||
    (issueId !== undefined && row.issueId !== issueId) ||
    !can(scope, row.projectId, { project: ["read"] })
  ) {
    return commentNotFound();
  }
  await requireProjectPermissionIn(
    scope,
    { projectId: row.projectId },
    { issue: ["write"] }
  );
  if (row.deletedAt) return commentDeleted();
  const t = await getServerTranslator("actionErrors");
  const staleBefore = new Date(Date.now() - COMMENT_PUSH_RETRYABLE_AFTER_MS);
  const stalePending = and(
    eq(issueComments.pushState, "pending"),
    or(
      isNull(issueComments.pushStateAt),
      lt(issueComments.pushStateAt, staleBefore)
    )
  );
  // A stale `pending` whose job is still queued or running is left to it.
  const live =
    row.pushState === "pending" &&
    (row.pushStateAt === null || row.pushStateAt < staleBefore) &&
    (await commentPushJobLive(row.id));
  const [claimed] = live
    ? []
    : await db
        .update(issueComments)
        .set(pushStateValues("pending"))
        .where(
          and(
            eq(issueComments.id, row.id),
            or(eq(issueComments.pushState, "failed"), stalePending),
            isNull(issueComments.deletedAt)
          )
        )
        .returning({ id: issueComments.id });
  if (!claimed) {
    throw new CodedHTTPException(
      409,
      "commentPushNotFailed",
      t("commentPushNotFailed")
    );
  }
  try {
    await enqueueCommentPush(row.id, true);
  } catch (error) {
    console.error("Failed to queue a comment push retry:", error);
    await db
      .update(issueComments)
      .set(pushStateValues("failed", "jiraUnavailable"))
      .where(eq(issueComments.id, row.id));
    throw new CodedHTTPException(502, "jiraUnavailable", t("jiraUnavailable"));
  }
  return { id: row.id, pushState: "pending" };
}

export async function retryCommentPush(
  commentId: string
): Promise<{ id: string; pushState: "pending" }> {
  return retryCommentPushFor(await accessScopeFromSession(), commentId);
}

export async function deleteComment(
  commentId: string
): Promise<{ id: string; mode: "tombstone" | "deleted" }> {
  return deleteCommentFor(await accessScopeFromSession(), commentId);
}

/**
 * What a mention notification needs about an issue: its reference and the
 * people who can see its project (only they are candidates: the notification
 * carries the issue's key and title). Null when the issue is gone.
 */
async function mentionContext(issueId: string) {
  const issue = await db.query.issues.findFirst({
    where: { id: issueId },
    columns: {
      number: true,
      title: true,
      projectId: true,
      jiraKey: true,
      createdById: true,
      assigneeId: true,
    },
    with: { project: { columns: { key: true } } },
  });
  if (!issue?.project) return null;
  const users = await db
    .select({ id: userTable.id, name: userTable.name })
    .from(userTable)
    .where(
      projectVisibleUsersWhere(eq(projectMembers.projectId, issue.projectId))
    );
  const ref = {
    projectId: issue.projectId,
    projectKey: issue.project.key,
    number: issue.number,
    jiraKey: issue.jiraKey,
    title: issue.title,
  };
  return { issue, users, ref };
}

/**
 * Notify the people `body` mentions (see lib/mentions: person links by id,
 * legacy `@name` by name), except the actor and those in `skip`. Answers
 * everyone mentioned, notified or not.
 */
async function notifyMentions(
  context: NonNullable<Awaited<ReturnType<typeof mentionContext>>>,
  body: string,
  actorId: string,
  skip: ReadonlySet<string> = new Set()
): Promise<Set<string>> {
  const mentioned = new Set<string>();
  for (const u of mentionedUsers(body, context.users)) {
    mentioned.add(u.id);
    if (u.id === actorId || skip.has(u.id)) continue;
    await notifyIssueMention({ ...context.ref, userId: u.id, actorId });
  }
  return mentioned;
}

/**
 * addComment for a scope (the session's, or an MCP token's): the same checks,
 * Jira push and mention notifications, plus an `issue.commented` row. With
 * `parentCommentId` the comment is a reply, stored under the thread's root.
 */
export async function addCommentFor(
  scope: AccessScope,
  issueId: string,
  body: string,
  via?: WriteVia,
  parentCommentId?: string,
  attachmentIds: readonly string[] = []
): Promise<{ success: boolean; message?: string; id?: string }> {
  await requireProjectPermissionIn(scope, { issueId }, { issue: ["write"] });
  const actorId = scope.userId;
  const trimmed = (body ?? "").trim();
  if (!trimmed) return { success: false, message: "Empty comment" };
  if (trimmed.length > 20_000) {
    return { success: false, message: "Comment too long" };
  }
  const parentId = parentCommentId
    ? await replyRootId(issueId, parentCommentId)
    : null;
  // Refuses (coded) a file that is not the author's own draft on this issue.
  const drafts = await draftFiles(actorId, issueId, attachmentIds);
  const pushOn = await commentPushOn(issueId);
  try {
    const created = await db.transaction(async (tx) => {
      const row = one(
        await tx
          .insert(issueComments)
          .values({
            issueId,
            authorId: actorId,
            body: trimmed,
            parentId,
            // Waiting on its push job (lib/jira/push#pushComment).
            ...pushStateValues(pushOn ? "pending" : null),
          })
          .returning({ id: issueComments.id }),
        "issue comment"
      );
      await attachDrafts(
        tx,
        row.id,
        drafts.map((f) => f.id)
      );
      return row;
    });
    // Mirror it to Jira if the project is linked with push on. The job
    // re-checks the link and skips comments that already carry a remote id,
    // so it is queued for every comment.
    try {
      await enqueueCommentPush(created.id);
    } catch (error) {
      console.error("Failed to enqueue Jira push:", error);
      // The comment is stored; a linked one shows "Not sent to Jira · Retry".
      if (pushOn) {
        await db
          .update(issueComments)
          .set(pushStateValues("failed", "jiraUnavailable"))
          .where(eq(issueComments.id, created.id));
      }
    }
    const context = await mentionContext(issueId);
    if (context) {
      const { issue, ref } = context;
      const mentioned = await notifyMentions(context, trimmed, actorId);
      // Everyone else following the issue: its reporter, assignee and earlier
      // commenters, minus the author and whoever the mention already told.
      // For a reply that already takes in the root's author and everyone in
      // its thread (they all commented on this issue).
      const earlier = await db
        .selectDistinct({ authorId: issueComments.authorId })
        .from(issueComments)
        .where(
          and(
            eq(issueComments.issueId, issueId),
            ne(issueComments.id, created.id),
            isNotNull(issueComments.authorId)
          )
        );
      await notifyIssueCommented({
        ...ref,
        userIds: recipientsExcept(
          [
            issue.createdById,
            issue.assigneeId,
            ...earlier.map((c) => c.authorId),
          ],
          actorId
        ).filter((id) => !mentioned.has(id)),
      });
      await recordActivity({
        actorId,
        action: "issue.commented",
        entityType: "issue",
        entityId: issueId,
        data: {
          key: issueKey({
            projectKey: ref.projectKey,
            number: issue.number,
            jiraKey: issue.jiraKey,
          }),
          ...viaActivityData(via),
        },
      });
    }
    return { success: true, id: created.id };
  } catch (error) {
    console.error("Failed to add comment:", error);
    return { success: false, message: "Failed to add comment" };
  }
}

/** Filter/sort/page state of the global issue list — mirrors the URL query. */
export type IssueQuery = {
  /** Free text over the title, description, comments and key (`CMEM-42`). */
  q?: string;
  status?: string;
  /** Any of these statuses; wins over `status` and `view` when non-empty. */
  statuses?: IssueStatus[];
  types?: IssueType[];
  priorities?: IssuePriority[];
  /** Only issues with no assignee. */
  unassigned?: boolean;
  createdById?: string;
  environmentId?: string;
  /** Issues carrying any of these labels. */
  labelIds?: string[];
  /** Created at or after / before (exclusive). */
  createdFrom?: Date;
  createdTo?: Date;
  /** Updated at or after / before (exclusive). */
  updatedFrom?: Date;
  updatedTo?: Date;
  /** The board shows every status by default; the table defaults to active. */
  view?: IssueView;
  projectId?: string;
  labelId?: string;
  priority?: string;
  /** Restrict to one assignee — the "assigned to me" toggle. */
  assigneeId?: string;
  sort?: IssueSort;
  desc?: boolean;
  /** Offset paging, for callers that never scroll (assistant, MCP). */
  offset?: number;
  limit?: number;
  /** The previous page's `nextCursor`; wins over `offset`. */
  cursor?: string;
};

export type IssuePage = {
  rows: GlobalIssue[];
  /** Rows matching the filter before paging; null on a cursor page. */
  total: number | null;
  /** Pass as `cursor` for the next page; null on the last one. */
  nextCursor: string | null;
};

const DEFAULT_PAGE_LIMIT = 50;

// Hard ceiling on one page so a crafted `?ps=100000` can't ask the database for
// the whole table.
const MAX_PAGE_SIZE = 200;

/**
 * One page of issues across all projects.
 *
 * Filtering, searching, sorting and paging all happen in SQL: the list is
 * unbounded by nature (every project, forever), so pulling it into memory to
 * filter client-side stops working long before the product does.
 *
 * Written with the core query builder rather than the relational API because it
 * needs a search predicate spanning `projects.key`, an EXISTS sub-query for the
 * label filter, and a matching COUNT — none of which the relational `where`
 * shorthand expresses.
 */
export async function listAllIssues(
  query: IssueQuery = {}
): Promise<IssuePage> {
  return listAllIssuesFor(await accessScopeFromSession(), query);
}

/** Issues per status: the board's column totals. */
export type IssueStatusCounts = Record<IssueStatus, number>;

/**
 * How many issues of each status match `query` (every filter but the status
 * and the paging): the board's column headers, so a column can say how many
 * it holds before it has loaded them.
 */
export async function countIssuesByStatus(
  query: IssueQuery = {}
): Promise<IssueStatusCounts> {
  return countIssuesByStatusFor(await accessScopeFromSession(), query);
}

export async function countIssuesByStatusFor(
  scope: AccessScope,
  query: IssueQuery = {}
): Promise<IssueStatusCounts> {
  const rows = await db
    .select({ status: issues.status, count: sql<number>`count(*)::int` })
    .from(issues)
    .innerJoin(projects, eq(projects.id, issues.projectId))
    .where(issueListWhere(scope, query, false))
    .groupBy(issues.status);
  const counts = Object.fromEntries(
    issueStatusEnum.enumValues.map((status) => [status, 0])
  ) as IssueStatusCounts;
  for (const row of rows) counts[row.status] = Number(row.count);
  return counts;
}

/**
 * Issue counts per project and status over the scope's projects, one grouped
 * query: how many issues, how many were updated at or after `since`, and the
 * latest update. The assistant's overview reads it.
 */
export async function countIssuesByProjectFor(
  scope: AccessScope,
  since: Date
): Promise<
  Array<{
    projectId: string;
    status: IssueStatus;
    count: number;
    updatedSince: number;
    lastUpdatedAt: Date;
  }>
> {
  const visible = scopedProjectFilter(scope, issues.projectId);
  const rows = await db
    .select({
      projectId: issues.projectId,
      status: issues.status,
      count: count(),
      updatedSince: count(
        sql`CASE WHEN ${issues.updatedAt} >= ${since} THEN 1 END`
      ),
      lastUpdatedAt: max(issues.updatedAt),
    })
    .from(issues)
    .where(visible)
    .groupBy(issues.projectId, issues.status);
  return rows.flatMap((r) =>
    r.lastUpdatedAt ? [{ ...r, lastUpdatedAt: r.lastUpdatedAt }] : []
  );
}

/**
 * ILIKE's pattern for a text anywhere, literally: `%`, `_` and `\` are escaped
 * (`\` is ILIKE's default escape character), so "user_id" does not also find
 * "userXid".
 */
const containsPattern = (text: string) =>
  `%${text.replace(/[\\%_]/g, "\\$&")}%`;

/**
 * By the key the user sees. "CMEM-42" exists only as a composite, so match it
 * as one: searching "CMEM-42" should find exactly that issue.
 */
const keyMatches = (pattern: string) =>
  or(
    sql`(${projects.key} || '-' || ${issues.number}) ILIKE ${pattern}`,
    ilike(issues.jiraKey, pattern)
  );

/** A comment on the issue, not a deleted one, by its text. */
const commentMatches = (pattern: string) =>
  and(
    eq(issueComments.issueId, issues.id),
    isNull(issueComments.deletedAt),
    ilike(issueComments.body, pattern)
  );

/**
 * The WHERE of the issue list for `query` over the scope's projects (joined
 * with `projects`, which the search reads). `byStatus: false` leaves the
 * status out: the board's counts group by it instead.
 */
function issueListWhere(
  scope: AccessScope,
  query: IssueQuery,
  byStatus = true
): SQL | undefined {
  const conditions: SQL[] = [];
  const visible = scopedProjectFilter(scope, issues.projectId);
  if (visible) conditions.push(visible);
  const q = query.q?.trim();
  if (q) {
    const pattern = containsPattern(q);
    const search = or(
      ilike(issues.title, pattern),
      // Bug reports bury the searchable detail (an error string, a route, a
      // ticket ref) in the body, so the description is part of the haystack.
      ilike(issues.description, pattern),
      keyMatches(pattern),
      // What was only written in the discussion. EXISTS, so several matching
      // comments still count their issue once; a deleted one is not searched.
      exists(
        db
          .select({ one: sql`1` })
          .from(issueComments)
          .where(commentMatches(pattern))
      )
    );
    if (search) conditions.push(search);
  }
  // Every filter value arrives from the URL: validate before it reaches SQL so
  // a junk enum value is ignored rather than throwing a 22P02 from Postgres.
  if (byStatus) {
    const listed = enumMembers(issueStatusSchema, query.statuses);
    const statuses = listed.length
      ? listed
      : resolveStatusFilter(query.status, query.view ?? "table");
    if (statuses) conditions.push(inArray(issues.status, [...statuses]));
  }
  const priority = issuePrioritySchema.safeParse(query.priority);
  if (priority.success) conditions.push(eq(issues.priority, priority.data));
  const types = enumMembers(issueTypeSchema, query.types);
  if (types.length) conditions.push(inArray(issues.type, types));
  const priorities = enumMembers(issuePrioritySchema, query.priorities);
  if (priorities.length) conditions.push(inArray(issues.priority, priorities));
  if (query.unassigned) conditions.push(isNull(issues.assigneeId));
  if (isUuid(query.createdById)) {
    conditions.push(eq(issues.createdById, query.createdById));
  }
  if (isUuid(query.environmentId)) {
    conditions.push(eq(issues.environmentId, query.environmentId));
  }
  if (query.createdFrom) {
    conditions.push(gte(issues.createdAt, query.createdFrom));
  }
  if (query.createdTo) conditions.push(lt(issues.createdAt, query.createdTo));
  if (query.updatedFrom) {
    conditions.push(gte(issues.updatedAt, query.updatedFrom));
  }
  if (query.updatedTo) conditions.push(lt(issues.updatedAt, query.updatedTo));
  if (isUuid(query.projectId)) {
    conditions.push(eq(issues.projectId, query.projectId));
  }
  if (isUuid(query.assigneeId)) {
    conditions.push(eq(issues.assigneeId, query.assigneeId));
  }
  if (isUuid(query.labelId)) {
    // EXISTS, not a join: a join through the M2M table would multiply rows and
    // corrupt both the COUNT and the page size.
    conditions.push(
      exists(
        db
          .select({ one: sql`1` })
          .from(issueLabels)
          .where(
            and(
              eq(issueLabels.issueId, issues.id),
              eq(issueLabels.labelId, query.labelId)
            )
          )
      )
    );
  }
  const labelIds = (query.labelIds ?? []).filter(isUuid);
  if (labelIds.length) {
    conditions.push(
      exists(
        db
          .select({ one: sql`1` })
          .from(issueLabels)
          .where(
            and(
              eq(issueLabels.issueId, issues.id),
              inArray(issueLabels.labelId, labelIds)
            )
          )
      )
    );
  }
  return conditions.length ? and(...conditions) : undefined;
}

export type IssueListOptions = {
  /**
   * The text without what its reader may not see. The search then finds
   * nothing by the rest, which could be guessed letter by letter otherwise.
   */
  hide?: (text: string) => string;
};

/** So many issues' texts are read at a time. */
const SEARCH_BATCH = 500;

/** The issues of `where` that `q` finds by their key or by what `hide` leaves. */
async function findByShownText(
  where: SQL | undefined,
  q: string,
  hide: (text: string) => string
): Promise<string[]> {
  const pattern = containsPattern(q);
  const wanted = q.toLowerCase();
  const isShown = (text: string | null) =>
    text !== null && hide(text).toLowerCase().includes(wanted);
  /** The text, only where it has to be looked at. */
  const ifFound = (text: AnyPgColumn) =>
    sql<string | null>`case when ${text} ilike ${pattern} then ${text} end`;
  const found: string[] = [];
  let last: string | undefined;
  while (true) {
    const rows = await db
      .select({
        id: issues.id,
        byKey: sql<boolean>`coalesce(${keyMatches(pattern)}, false)`,
        title: ifFound(issues.title),
        description: ifFound(issues.description),
        comments: sql<string[]>`array(${db
          .select({ body: issueComments.body })
          .from(issueComments)
          .where(commentMatches(pattern))})`,
      })
      .from(issues)
      .innerJoin(projects, eq(projects.id, issues.projectId))
      .where(and(where, last ? gt(issues.id, last) : undefined))
      .orderBy(issues.id)
      .limit(SEARCH_BATCH);
    for (const { id, byKey, title, description, comments } of rows) {
      if (byKey || [title, description, ...comments].some(isShown)) {
        found.push(id);
      }
    }
    last = rows.at(-1)?.id;
    if (rows.length < SEARCH_BATCH) return found;
  }
}

/**
 * listAllIssues for an explicit scope (the assistant worker has no session):
 * the global Issues page's list and search over the scope's projects. A
 * `projectId` filter naming an invisible project matches nothing.
 */
export async function listAllIssuesFor(
  scope: AccessScope,
  query: IssueQuery = {},
  { hide }: IssueListOptions = {}
): Promise<IssuePage> {
  const assigneeUser = alias(userTable, "assignee_user");
  const creatorUser = alias(userTable, "creator_user");

  let where = issueListWhere(scope, query);
  const q = query.q?.trim();
  if (q && hide) {
    const ids = await findByShownText(where, q, hide);
    where = and(where, sql`${issues.id} = any(${sql.param(ids)}::uuid[])`);
  }

  const ascending = query.desc === false;
  const dir = ascending ? "asc" : "desc";
  // Every sort ends on `id` so the order is total and a cursor can point at
  // exactly one row. Enum columns order by declaration order (low → urgent),
  // the urgency ranking users expect, not alphabetical. Unassigned rows sort
  // last in both directions: an empty cell is never the most interesting row.
  const idKey: KeysetKey = { expr: issues.id, cast: "uuid" };
  const keys: KeysetKey[] = [
    ...{
      key: [
        { expr: projects.key, cast: "text" },
        { expr: issues.number, cast: "int" },
      ],
      title: [{ expr: issues.title, cast: "text" }],
      project: [{ expr: projects.name, cast: "text" }],
      status: [
        {
          expr: issues.status,
          cast: "issue_status",
          values: issueStatusEnum.enumValues,
        },
      ],
      priority: [
        {
          expr: issues.priority,
          cast: "issue_priority",
          values: issuePriorityEnum.enumValues,
        },
      ],
      assignee: [{ expr: assigneeUser.name, cast: "text", nullsLast: true }],
      createdAt: [{ expr: issues.createdAt, cast: "timestamp" }],
      updatedAt: [{ expr: issues.updatedAt, cast: "timestamp" }],
    }[query.sort ?? "updatedAt"],
    idKey,
  ];

  // Decoded before the try below: a bad cursor must answer 400, not an empty
  // page.
  let after: SQL | undefined;
  if (query.cursor) {
    try {
      after = keysetAfter(keys, dir, decodeKeysetCursor(query.cursor, keys));
    } catch (error) {
      if (error instanceof InvalidCursorError) {
        badRequest("Invalid cursor", "invalid_cursor");
      }
      throw error;
    }
  }
  const pageWhere = after ? and(where, after) : where;

  const limit = Math.min(
    Math.max(1, query.limit ?? DEFAULT_PAGE_LIMIT),
    MAX_PAGE_SIZE
  );
  const offset = query.cursor ? 0 : Math.max(0, query.offset ?? 0);

  try {
    const [rows, [counted]] = await Promise.all([
      db
        .select({
          issue: getTableColumns(issues),
          projectName: projects.name,
          projectKey: projects.key,
          assigneeName: assigneeUser.name,
          assigneeImage: assigneeUser.image,
          creatorName: creatorUser.name,
          creatorImage: creatorUser.image,
          environmentName: environments.name,
          // True when the issue's Jira status is the default entry for the
          // issue's own Menara status in its project link's map (the board's
          // chip adds nothing then). False when they disagree (moved in
          // Menara, Jira not caught up: the chip shows), and without a link,
          // a map or a Jira status.
          jiraStatusIsDefault: sql<boolean>`coalesce((
            select bool_or((entry ->> 'isDefault')::boolean)
            from ${jiraProjectLinks} as link,
              jsonb_array_elements(link.status_map) as entry
            where link.project_id = ${issues.projectId}
              and entry ->> 'id' = ${issues.jiraStatusId}
              and entry ->> 'status' = ${issues.status}::text
          ), false)`,
          position: keysetPosition(keys),
        })
        .from(issues)
        .innerJoin(projects, eq(projects.id, issues.projectId))
        .leftJoin(assigneeUser, eq(assigneeUser.id, issues.assigneeId))
        .leftJoin(creatorUser, eq(creatorUser.id, issues.createdById))
        .leftJoin(environments, eq(environments.id, issues.environmentId))
        .where(pageWhere)
        .orderBy(...keysetOrderBy(keys, dir))
        .limit(limit + 1)
        .offset(offset),
      // Counted once, on the first page; later pages must not pay for it.
      query.cursor
        ? Promise.resolve([{ count: null }])
        : db
            .select({ count: sql<number>`count(*)::int` })
            .from(issues)
            .innerJoin(projects, eq(projects.id, issues.projectId))
            .where(where),
    ]);
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const last = pageRows.at(-1);

    const shaped = pageRows.map((r) => ({
      ...r.issue,
      jiraStatusIsDefault: r.jiraStatusIsDefault,
      project: {
        id: r.issue.projectId,
        name: r.projectName,
        key: r.projectKey,
      },
      assignee: r.issue.assigneeId
        ? {
            id: r.issue.assigneeId,
            name: r.assigneeName ?? "",
            image: r.assigneeImage ?? null,
          }
        : null,
      createdBy: r.issue.createdById
        ? {
            id: r.issue.createdById,
            name: r.creatorName ?? "",
            image: r.creatorImage ?? null,
          }
        : null,
      environment: r.issue.environmentId
        ? { id: r.issue.environmentId, name: r.environmentName ?? "" }
        : null,
    }));

    return {
      rows: await attachLabels(shaped),
      total: query.cursor ? null : Number(counted?.count ?? 0),
      nextCursor: hasMore && last ? encodeCursor(last.position) : null,
    };
  } catch (error) {
    // Not an empty page: in an infinite list that would end the list
    // silently mid-scroll. The caller gets the failure and can retry.
    console.error("Failed to list all issues:", error);
    throw error;
  }
}

/** The members of `values` the enum accepts: junk is dropped, not an error. */
function enumMembers<T extends string>(
  schema: z.ZodType<T>,
  values: readonly string[] | undefined
): T[] {
  return (values ?? []).flatMap((value) => {
    const parsed = schema.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
}

function isUuid(value: string | undefined): value is string {
  return !!value && z.uuid().safeParse(value).success;
}

// Private helpers: every export is a public
// endpoint.

async function issueExists(id: string): Promise<boolean> {
  const [row] = await db
    .select({ id: issues.id })
    .from(issues)
    .where(eq(issues.id, id))
    .limit(1);
  return !!row;
}

// Projects owning the given issues; the bulk actions authorize against all of
// them so a mixed selection is refused as a whole.
async function owningProjectIds(ids: string[]): Promise<string[]> {
  const owners = await db
    .select({ projectId: issues.projectId })
    .from(issues)
    .where(inArray(issues.id, ids));
  return owners.map((o) => o.projectId);
}

// What an activity row needs to name issues: read before a bulk write or delete.
async function issueRefsOf(ids: string[]) {
  return db
    .select({
      projectId: issues.projectId,
      number: issues.number,
      jiraKey: issues.jiraKey,
      title: issues.title,
    })
    .from(issues)
    .where(inArray(issues.id, ids));
}

// An assignee must be able to work on the issue's project: a non-banned org
// admin/infra or a member of it (the same predicate as listAssignableUsers).
async function canAssignTo(
  assigneeId: string,
  projectId: string
): Promise<boolean> {
  const [row] = await db
    .select({ id: userTable.id })
    .from(userTable)
    .where(
      and(
        eq(userTable.id, assigneeId),
        assignableUsersWhere(eq(projectMembers.projectId, projectId))
      )
    )
    .limit(1);
  return !!row;
}

// environmentId / parentId must belong to the issue's own
// project, or a writer could reach into another project's data by id.
async function referencesInProject(
  projectId: string,
  refs: {
    environmentId?: string | null;
    parentId?: string | null;
  }
): Promise<boolean> {
  const [env, parent] = await Promise.all([
    refs.environmentId
      ? db
          .select({ id: environments.id })
          .from(environments)
          .where(
            and(
              eq(environments.id, refs.environmentId),
              eq(environments.projectId, projectId)
            )
          )
          .limit(1)
      : null,
    refs.parentId
      ? db
          .select({ id: issues.id })
          .from(issues)
          .where(
            and(eq(issues.id, refs.parentId), eq(issues.projectId, projectId))
          )
          .limit(1)
      : null,
  ]);
  return (
    (!refs.environmentId || !!env?.length) &&
    (!refs.parentId || !!parent?.length)
  );
}

// Labels are workspace-wide (any issue may carry any of them, as with
// setIssueLabels); the ids must name existing ones.
async function labelsExist(labelIds: string[]): Promise<boolean> {
  if (labelIds.length === 0) return true;
  const found = await db
    .select({ id: labels.id })
    .from(labels)
    .where(inArray(labels.id, labelIds));
  return found.length === labelIds.length;
}

/**
 * A logical project's issues, newest first. `statuses` narrows the list (the
 * pages pass the open + in-progress default); omitted, every status comes back,
 * which is what the issue detail's parent picker needs.
 */
export async function listIssues(
  projectId: string,
  statuses?: readonly Issue["status"][]
): Promise<IssueWithMeta[]> {
  return listIssuesFor(await accessScopeFromSession(), projectId, statuses);
}

/**
 * listIssues for an explicit scope (the assistant worker has no session): 404
 * when the project is invisible, like the page.
 */
export async function listIssuesFor(
  scope: AccessScope,
  projectId: string,
  statuses?: readonly Issue["status"][]
): Promise<IssueWithMeta[]> {
  await requireProjectPermissionIn(scope, { projectId }, { project: ["read"] });
  try {
    const rows = await db.query.issues.findMany({
      where: statuses
        ? { projectId, status: { in: [...statuses] } }
        : { projectId },
      with: {
        createdBy: { columns: { id: true, name: true, image: true } },
        assignee: { columns: { id: true, name: true, image: true } },
        environment: { columns: { id: true, name: true } },
      },
      orderBy: { number: "desc" },
    });
    return (await attachLabels(rows)) as unknown as IssueWithMeta[];
  } catch (error) {
    console.error("Failed to list issues:", error);
    return [];
  }
}

/**
 * Create an issue with its status, labels and parent in one request. The
 * per-project `number` (→ KEY-N) is assigned as max(number)+1 inside a
 * transaction; a concurrent create can still collide on the unique
 * (project_id, number) index, so retry a few times on 23505. The labels are
 * written in the same transaction: a label deleted meanwhile rolls back the
 * issue too.
 */
export async function createIssue(
  data: unknown
): Promise<ActionResponse<Issue>> {
  return createIssueFor(await accessScopeFromSession(), data);
}

/** createIssue for a scope (the session's, or an MCP token's). */
export async function createIssueFor(
  scope: AccessScope,
  data: unknown,
  via?: WriteVia
): Promise<ActionResponse<Issue>> {
  const parsed = issueInputSchema.safeParse(data);
  if (!parsed.success) {
    return { success: false, message: "Invalid issue data" };
  }
  const input = parsed.data;
  await requireProjectPermissionIn(
    scope,
    { projectId: input.projectId },
    { issue: ["write"] }
  );
  const actorId = scope.userId;
  if (
    input.assigneeId &&
    !(await canAssignTo(input.assigneeId, input.projectId))
  ) {
    return { success: false, message: "Invalid issue data" };
  }
  if (!(await referencesInProject(input.projectId, input))) {
    return { success: false, message: "Invalid issue data" };
  }
  const labelIds = [...new Set(input.labelIds)];
  if (!(await labelsExist(labelIds))) {
    return { success: false, message: "Invalid issue data" };
  }

  try {
    const created = await db.transaction(async (tx) => {
      // The next per-project number, retried on a lost race (lib/issue-number).
      const issue = await insertIssueWithNextNumber(tx, input.projectId, {
        title: input.title,
        description: input.description ?? "",
        type: input.type,
        priority: input.priority,
        status: input.status,
        environmentId: input.environmentId ?? null,
        assigneeId: input.assigneeId ?? null,
        parentId: input.parentId ?? null,
        createdById: actorId,
      });
      if (labelIds.length > 0) {
        await tx
          .insert(issueLabels)
          .values(labelIds.map((labelId) => ({ issueId: issue.id, labelId })));
      }
      // What was set at creation besides the defaults: from nothing to the
      // value, so the history opens with the assignee, parent, environment
      // and labels the issue started with.
      await recordIssueEvents(
        tx,
        issue.id,
        actorId,
        (
          [
            { field: "assignee", from: null, to: issue.assigneeId },
            { field: "parent", from: null, to: issue.parentId },
            { field: "environment", from: null, to: issue.environmentId },
            { field: "labels", from: null, to: labelsValue(labelIds) },
          ] satisfies IssueEventChange[]
        ).filter((c) => c.to !== null),
        "menara"
      );
      return issue;
    });
    const projectKey = await projectKeyOf(input.projectId);
    if (input.assigneeId) {
      await notifyIssueAssigned({
        assigneeId: input.assigneeId,
        actorId,
        projectId: input.projectId,
        projectKey,
        number: created.number,
        jiraKey: created.jiraKey,
        title: created.title,
      });
    }
    await recordActivity({
      actorId,
      action: "issue.created",
      entityType: "issue",
      entityId: created.id,
      data: {
        key: issueKey({
          projectKey,
          number: created.number,
          jiraKey: created.jiraKey,
        }),
        title: created.title,
        ...viaActivityData(via),
      },
    });
    return { success: true, data: created };
  } catch (error) {
    console.error("Failed to create issue:", error);
    return { success: false, message: "Failed to create issue" };
  }
}

/** Most issues a bulk delete names the titles of in its activity row. */
const BULK_TITLES_LIMIT = 20;

type IssueEdit = Partial<
  Pick<
    Issue,
    | "title"
    | "description"
    | "type"
    | "priority"
    | "environmentId"
    | "assigneeId"
    | "parentId"
  >
>;

/**
 * The `data` of an `issue.updated` row: the fields an edit really changed,
 * other than status (that keeps `issue.status_changed`). People, environments
 * and parents show as names and keys, a description only as a flag. Null when
 * nothing besides status changed.
 */
async function issueEditData(
  before: Issue,
  edit: IssueEdit
): Promise<Record<string, string> | null> {
  const shown = (name: string, id: string | null | undefined) =>
    name || id || "";
  const [assigneeFrom, assigneeTo, envFrom, envTo, parentFrom, parentTo] =
    await Promise.all([
      "assigneeId" in edit ? userNameOf(before.assigneeId) : "",
      "assigneeId" in edit ? userNameOf(edit.assigneeId) : "",
      "environmentId" in edit ? environmentNameOf(before.environmentId) : "",
      "environmentId" in edit ? environmentNameOf(edit.environmentId) : "",
      "parentId" in edit ? issueKeyOf(before.parentId) : "",
      "parentId" in edit ? issueKeyOf(edit.parentId) : "",
    ]);
  const view = (
    issue: IssueEdit,
    names: { assignee: string; environment: string; parent: string }
  ) => ({
    title: issue.title,
    description: issue.description,
    priority: issue.priority,
    type: issue.type,
    assignee:
      "assigneeId" in issue
        ? shown(names.assignee, issue.assigneeId)
        : undefined,
    environment:
      "environmentId" in issue
        ? shown(names.environment, issue.environmentId)
        : undefined,
    parent:
      "parentId" in issue ? shown(names.parent, issue.parentId) : undefined,
  });
  const diff = changedFields(
    view(before, {
      assignee: assigneeFrom,
      environment: envFrom,
      parent: parentFrom,
    }),
    view(edit, { assignee: assigneeTo, environment: envTo, parent: parentTo }),
    {
      show: ["title", "priority", "type", "assignee", "environment", "parent"],
      secret: ["description"],
    }
  );
  return Object.keys(diff).length > 0 ? diff : null;
}

/**
 * Update an issue's fields. With `expectedUpdatedAt` (the detail page's title
 * and description saves) the write only applies when the row's `updatedAt`
 * still equals it, checked in the UPDATE itself; otherwise 409 `issueChanged`
 * and nothing is written. Compared at millisecond precision: the client only
 * holds the ISO string the API returned, while a column default keeps
 * microseconds. The returned row carries the new `updatedAt`.
 */
export async function updateIssue(
  id: string,
  data: unknown
): Promise<ActionResponse<Issue>> {
  return updateIssueFor(await accessScopeFromSession(), id, data);
}

/** updateIssue for a scope (the session's, or an MCP token's). */
export async function updateIssueFor(
  scope: AccessScope,
  id: string,
  data: unknown,
  via?: WriteVia
): Promise<ActionResponse<Issue>> {
  const { projectId } = await requireProjectPermissionIn(
    scope,
    { issueId: id },
    { issue: ["write"] }
  );
  const actorId = scope.userId;
  const parsed = issueUpdateSchema.safeParse(data);
  if (!parsed.success) {
    return { success: false, message: "Invalid issue data" };
  }
  if (
    parsed.data.assigneeId &&
    !(await canAssignTo(parsed.data.assigneeId, projectId))
  ) {
    return { success: false, message: "Invalid issue data" };
  }
  // Compared against the issue's stored project, not anything from `data`.
  if (!(await referencesInProject(projectId, parsed.data))) {
    return { success: false, message: "Invalid issue data" };
  }
  // An issue can't be its own parent. (Deeper cycles are avoided in the UI by
  // excluding descendants from the parent picker.)
  if (parsed.data.parentId === id) {
    return { success: false, message: "An issue cannot be its own parent" };
  }
  const { expectedUpdatedAt, jiraStatusId, ...changes } = parsed.data;
  // The row as it was, for the activity row's from -> to.
  const before = await bestEffort(
    async () =>
      (await db.select().from(issues).where(eq(issues.id, id)).limit(1))[0] ??
      null,
    null
  );
  // On a synced issue a status edit targets an exact Jira status of the
  // project's link; the Menara status and the badge follow from that entry.
  let pushStatus = false;
  if (before?.jiraIssueId && (changes.status || jiraStatusId !== undefined)) {
    const [link] = await db
      .select({
        statusMap: jiraProjectLinks.statusMap,
        enabled: jiraProjectLinks.enabled,
        pushEnabled: jiraProjectLinks.pushEnabled,
      })
      .from(jiraProjectLinks)
      .where(eq(jiraProjectLinks.projectId, projectId))
      .limit(1);
    // A pull-only or disabled link never moves Jira, so it must not rewrite
    // the badge to a status Jira did not reach: no map, the plain status edit.
    const map =
      link?.enabled && link.pushEnabled ? (link.statusMap ?? null) : null;
    const target = resolveStatusTarget(
      { status: changes.status, jiraStatusId },
      { status: before.status, jiraStatusId: before.jiraStatusId },
      map
    );
    if (target === "invalid") {
      return { success: false, message: "Invalid issue data" };
    }
    if (target) {
      Object.assign(changes, statusEditColumns(target, map));
      pushStatus =
        target.jiraStatusId !== before.jiraStatusId ||
        target.status !== before.status;
    }
  } else if (jiraStatusId !== undefined) {
    // Not a synced issue: there is no Jira status to target.
    return { success: false, message: "Invalid issue data" };
  }
  try {
    // The change and its history events commit together.
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(issues)
        .set({ ...changes, updatedAt: new Date() })
        .where(
          and(
            eq(issues.id, id),
            expectedUpdatedAt === undefined
              ? undefined
              : sql`date_trunc('milliseconds', ${issues.updatedAt}) = ${new Date(expectedUpdatedAt).toISOString()}::timestamp`
          )
        )
        .returning();
      if (row && before) {
        await recordIssueEvents(
          tx,
          id,
          actorId,
          issueFieldChanges(before, row),
          "menara"
        );
      }
      return row;
    });
    if (!updated) {
      if (expectedUpdatedAt !== undefined && (await issueExists(id))) {
        const t = await getServerTranslator("actionErrors");
        throw new CodedHTTPException(409, "issueChanged", t("issueChanged"));
      }
      return { success: false, message: "Issue not found" };
    }
    // Notify on (re)assignment to someone other than the actor.
    if ("assigneeId" in parsed.data && parsed.data.assigneeId) {
      await notifyIssueAssigned({
        assigneeId: parsed.data.assigneeId,
        actorId,
        projectId: updated.projectId,
        projectKey: await projectKeyOf(updated.projectId),
        number: updated.number,
        jiraKey: updated.jiraKey,
        title: updated.title,
      });
    }
    // A status edit made here (Jira-pulled changes never pass through this
    // function) tells the reporter and assignee. Unknown previous status:
    // no notification. Someone just assigned already hears issue_assigned.
    if (changes.status && before && before.status !== updated.status) {
      await notifyIssueStatusChanged({
        projectId: updated.projectId,
        projectKey: await projectKeyOf(updated.projectId),
        number: updated.number,
        jiraKey: updated.jiraKey,
        title: updated.title,
        status: updated.status,
        userIds: recipientsExcept(
          [updated.createdById, updated.assigneeId],
          actorId
        ).filter((userId) => userId !== parsed.data.assigneeId),
      });
    }
    if (updated.jiraIssueId) {
      // `status` is pushed only when the resolved Jira status moved.
      const fields: PushableField[] = [
        ...new Set(
          Object.keys(changes)
            .map((column) => JIRA_PUSHABLE[column])
            .filter(
              (field): field is PushableField =>
                field !== undefined && field !== "status"
            )
        ),
      ];
      if (pushStatus) fields.push("status");
      if (fields.length > 0) {
        await enqueueJiraPush("jira/push.issue", {
          issueId: updated.id,
          fields,
          actorId,
        });
      }
    }
    const edit = before
      ? await bestEffort(() => issueEditData(before, changes), null)
      : null;
    if (changes.status || edit) {
      const key = issueKey({
        projectKey: await projectKeyOf(updated.projectId),
        number: updated.number,
        jiraKey: updated.jiraKey,
      });
      const viaData = viaActivityData(via);
      if (edit) {
        await recordActivity({
          actorId,
          action: "issue.updated",
          entityType: "issue",
          entityId: updated.id,
          data: { key, ...edit, ...viaData },
        });
      }
      if (changes.status) {
        await recordActivity({
          actorId,
          action: "issue.status_changed",
          entityType: "issue",
          entityId: updated.id,
          data: { key, status: changes.status, ...viaData },
        });
      }
    }
    return { success: true, data: updated };
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    console.error(`Failed to update issue ${id}:`, error);
    return { success: false, message: "Failed to update issue" };
  }
}

/**
 * Convenience for the common inline status change on the board/list.
 * updateIssue enforces issue:write on the issue's project.
 */
export async function setIssueStatus(
  id: string,
  status: string
): Promise<ActionResponse<Issue>> {
  return updateIssue(id, { status });
}

/** setIssueStatus for a scope (the session's, or an agent's). */
export async function setIssueStatusFor(
  scope: AccessScope,
  id: string,
  status: string,
  via?: WriteVia
): Promise<ActionResponse<Issue>> {
  return updateIssueFor(scope, id, { status }, via);
}

/** Set the status of many issues at once (bulk triage on the list). */
export async function bulkSetStatus(
  ids: string[],
  status: string
): Promise<{ success: boolean; message?: string }> {
  return bulkSetStatusFor(await accessScopeFromSession(), ids, status);
}

/** bulkSetStatus for a scope (the session's, or an MCP token's). */
export async function bulkSetStatusFor(
  scope: AccessScope,
  ids: string[],
  status: string,
  via?: WriteVia
): Promise<{ success: boolean; message?: string }> {
  const parsed = issueStatusSchema.safeParse(status);
  if (!parsed.success) return { success: false, message: "Invalid status" };
  if (ids.length === 0) return { success: true };
  if (!ids.every(isUuid))
    return { success: false, message: "Invalid issue data" };
  requireProjectPermissionForAllIn(scope, await owningProjectIds(ids), {
    issue: ["write"],
  });
  const actorId = scope.userId;
  try {
    const touched = await bestEffort(() => issueRefsOf(ids), []);
    // The issues whose status really moves, and who follows each.
    const moving = await bestEffort(
      () =>
        db
          .select({
            projectId: issues.projectId,
            number: issues.number,
            jiraKey: issues.jiraKey,
            title: issues.title,
            createdById: issues.createdById,
            assigneeId: issues.assigneeId,
          })
          .from(issues)
          .where(
            and(
              inArray(issues.id, ids),
              sql`${issues.status} is distinct from ${parsed.data}`
            )
          ),
      []
    );
    await db.transaction(async (tx) => {
      const moved = await tx
        .select({ id: issues.id, status: issues.status })
        .from(issues)
        .where(
          and(
            inArray(issues.id, ids),
            sql`${issues.status} is distinct from ${parsed.data}`
          )
        )
        .for("no key update");
      await tx
        .update(issues)
        .set({ status: parsed.data, updatedAt: new Date() })
        .where(inArray(issues.id, ids));
      for (const issue of moved) {
        await recordIssueEvents(
          tx,
          issue.id,
          actorId,
          [{ field: "status", from: issue.status, to: parsed.data }],
          "menara"
        );
      }
    });
    // One row per issue per recipient, but one push per recipient.
    const keys = await projectKeysOf(moving.map((i) => i.projectId));
    await createBulkNotifications(
      moving.flatMap((issue) =>
        recipientsExcept([issue.createdById, issue.assigneeId], actorId).map(
          (userId) =>
            issueNotification(
              "issue_status_changed",
              { ...issue, projectKey: keys.get(issue.projectId) ?? "" },
              userId,
              { status: parsed.data }
            )
        )
      ),
      { type: "issue_status_changed", href: `/issues?status=${parsed.data}` }
    );
    if (touched.length > 0) {
      await recordActivity({
        actorId,
        action: "issue.bulkStatusChanged",
        entityType: "issue",
        data: {
          keys: joinNames(await issueKeysOf(touched)),
          count: touched.length,
          status: parsed.data,
          ...viaActivityData(via),
        },
      });
    }
    return { success: true };
  } catch (error) {
    console.error("Failed to bulk-update issues:", error);
    return { success: false, message: "Failed to update issues" };
  }
}

/**
 * Assign many issues to one person (or unassign them) at once. The assignee
 * must be assignable in every project the issues belong to. Issues that already
 * have that assignee are left untouched, so only real changes bump `updatedAt`,
 * notify the assignee and push to Jira.
 */
export async function bulkSetAssignee(
  ids: string[],
  assigneeId: string | null
): Promise<{ success: boolean; message?: string }> {
  return bulkSetAssigneeFor(await accessScopeFromSession(), ids, assigneeId);
}

/** bulkSetAssignee for a scope (the session's, or an MCP token's). */
export async function bulkSetAssigneeFor(
  scope: AccessScope,
  ids: string[],
  assigneeId: string | null,
  via?: WriteVia
): Promise<{ success: boolean; message?: string }> {
  if (ids.length === 0) return { success: true };
  if (!ids.every(isUuid) || (assigneeId !== null && !isUuid(assigneeId)))
    return { success: false, message: "Invalid issue data" };
  const projectIds = [...new Set(await owningProjectIds(ids))];
  requireProjectPermissionForAllIn(scope, projectIds, { issue: ["write"] });
  const actorId = scope.userId;
  if (assigneeId !== null) {
    const allowed = await Promise.all(
      projectIds.map((projectId) => canAssignTo(assigneeId, projectId))
    );
    if (!allowed.every(Boolean))
      return { success: false, message: "Invalid issue data" };
  }
  try {
    const updated = await db.transaction(async (tx) => {
      const distinct = and(
        inArray(issues.id, ids),
        sql`${issues.assigneeId} is distinct from ${assigneeId}`
      );
      const previous = await tx
        .select({ id: issues.id, assigneeId: issues.assigneeId })
        .from(issues)
        .where(distinct)
        .for("no key update");
      const rows = await tx
        .update(issues)
        .set({ assigneeId, updatedAt: new Date() })
        .where(distinct)
        .returning({
          id: issues.id,
          projectId: issues.projectId,
          number: issues.number,
          title: issues.title,
          jiraKey: issues.jiraKey,
          jiraIssueId: issues.jiraIssueId,
        });
      const was = new Map(previous.map((p) => [p.id, p.assigneeId]));
      for (const issue of rows) {
        await recordIssueEvents(
          tx,
          issue.id,
          actorId,
          [
            {
              field: "assignee",
              from: was.get(issue.id) ?? null,
              to: assigneeId,
            },
          ],
          "menara"
        );
      }
      return rows;
    });
    const keys = await projectKeysOf(updated.map((i) => i.projectId));
    // One row per issue, but one push for the assignee.
    const assignee = recipientsExcept([assigneeId], actorId);
    await createBulkNotifications(
      updated.flatMap((issue) =>
        assignee.map((userId) =>
          issueNotification(
            "issue_assigned",
            { ...issue, projectKey: keys.get(issue.projectId) ?? "" },
            userId
          )
        )
      ),
      { type: "issue_assigned", href: "/issues?mine=1" }
    );
    for (const issue of updated) {
      if (issue.jiraIssueId) {
        await enqueueJiraPush("jira/push.issue", {
          issueId: issue.id,
          fields: ["assignee"],
          actorId,
        });
      }
    }
    if (updated.length > 0) {
      await recordActivity({
        actorId,
        action: "issue.bulkAssigned",
        entityType: "issue",
        data: {
          keys: joinNames(await issueKeysOf(updated)),
          count: updated.length,
          // No assigneeId when the issues were unassigned; the name can be
          // empty when it could not be read.
          assignee: await userNameOf(assigneeId),
          ...(assigneeId ? { assigneeId } : {}),
          ...viaActivityData(via),
        },
      });
    }
    return { success: true };
  } catch (error) {
    console.error("Failed to bulk-assign issues:", error);
    return { success: false, message: "Failed to update issues" };
  }
}

/** Delete many issues at once. */
export async function bulkDeleteIssues(
  ids: string[]
): Promise<{ success: boolean; message?: string }> {
  return bulkDeleteIssuesFor(await accessScopeFromSession(), ids);
}

/** bulkDeleteIssues for a scope (the session's, or an agent's). */
export async function bulkDeleteIssuesFor(
  scope: AccessScope,
  ids: string[],
  via?: WriteVia
): Promise<{ success: boolean; message?: string }> {
  if (ids.length === 0) return { success: true };
  if (!ids.every(isUuid))
    return { success: false, message: "Invalid issue data" };
  requireProjectPermissionForAllIn(scope, await owningProjectIds(ids), {
    issue: ["delete"],
  });
  try {
    // Read before the delete: the rows are gone afterwards.
    const doomed = await bestEffort(() => issueRefsOf(ids), []);
    const keys = await issueKeysOf(doomed);
    await db.delete(issues).where(inArray(issues.id, ids));
    if (doomed.length > 0) {
      await recordActivity({
        actorId: scope.userId,
        action: "issue.bulkDeleted",
        entityType: "issue",
        data: {
          keys: joinNames(keys),
          count: doomed.length,
          ...(doomed.length <= BULK_TITLES_LIMIT && {
            titles: joinNames(doomed.map((i) => i.title)),
          }),
          ...viaActivityData(via),
        },
      });
    }
    return { success: true };
  } catch (error) {
    console.error("Failed to bulk-delete issues:", error);
    return { success: false, message: "Failed to delete issues" };
  }
}

/** Delete an issue; needs issue:delete on its project. */
export async function deleteIssue(id: string): Promise<ActionResponse> {
  return deleteIssueFor(await accessScopeFromSession(), id);
}

/** deleteIssue for a scope (the session's, or an agent's). */
export async function deleteIssueFor(
  scope: AccessScope,
  id: string,
  via?: WriteVia
): Promise<ActionResponse> {
  const { projectId } = await requireProjectPermissionIn(
    scope,
    { issueId: id },
    { issue: ["delete"] }
  );
  try {
    // Read before the delete: the row is gone afterwards.
    const [doomed] = await bestEffort(() => issueRefsOf([id]), []);
    const key = doomed ? ((await issueKeysOf([doomed]))[0] ?? "") : "";
    const project = await projectNameOf(projectId);
    await db.delete(issues).where(and(eq(issues.id, id)));
    if (doomed) {
      await recordActivity({
        actorId: scope.userId,
        action: "issue.deleted",
        entityType: "issue",
        entityId: id,
        data: {
          key,
          title: joinNames([doomed.title]),
          project,
          ...viaActivityData(via),
        },
      });
    }
    return { success: true };
  } catch (error) {
    console.error(`Failed to delete issue ${id}:`, error);
    return { success: false, message: "Failed to delete issue" };
  }
}

/** Most parent candidates the create form lists (newest open issues first). */
const PARENT_OPTIONS_LIMIT = 500;

export type IssueFormOptions = {
  environments: { id: string; name: string }[];
  users: AssignableUserRow[];
  labels: LabelLite[];
  /** The project's open (open + in progress) issues, newest first. */
  parents: {
    id: string;
    number: number;
    jiraKey: string | null;
    title: string;
  }[];
};

/**
 * The pickers of the create-issue form for one project, for callers that
 * choose the project at runtime (Home's New issue). Gated on issue:write: the
 * form is useless without it.
 */
export async function getIssueFormOptions(
  projectId: string
): Promise<IssueFormOptions> {
  await requireProjectPermission({ projectId }, { issue: ["write"] });
  const [project, users, labelRows, parents] = await Promise.all([
    getProjectWithEnvironments(projectId),
    listAssignableUsers(projectId),
    db
      .select({ id: labels.id, name: labels.name, color: labels.color })
      .from(labels)
      .orderBy(asc(labels.name)),
    db
      .select({
        id: issues.id,
        number: issues.number,
        jiraKey: issues.jiraKey,
        title: issues.title,
      })
      .from(issues)
      .where(
        and(
          eq(issues.projectId, projectId),
          inArray(issues.status, [...OPEN_STATUSES])
        )
      )
      .orderBy(desc(issues.number))
      .limit(PARENT_OPTIONS_LIMIT),
  ]);
  return {
    environments: (project?.environments ?? []).map((e) => ({
      id: e.id,
      name: e.name,
    })),
    users,
    labels: labelRows,
    parents,
  };
}
