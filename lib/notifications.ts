import { canSeeProject, holdsOrgRole } from "@/lib/access-scope";
import { db } from "@/lib/db";
import {
  type NewNotification,
  type Notification,
  type NotificationType,
  notifications,
  type runKindEnum,
} from "@/lib/db/schema";
import { issueKey, parseIssueKey } from "@/lib/issue-key";
import { publishNotification } from "@/lib/notifications/bus";
import type { OrgRole } from "@/lib/permissions";
import {
  enqueue,
  NOTIFICATION_PUSH_ATTEMPTS,
  NOTIFICATION_PUSH_BACKOFF_MS,
} from "@/lib/queue";

type RunKind = (typeof runKindEnum.enumValues)[number];

/**
 * Who may receive a row, re-checked when it is written: a project-scoped
 * kind goes only to a user who can still see the project; an org-wide kind
 * (disk) only to a holder of one of the job roles.
 */
export type NotificationAudience =
  | { projectId: string }
  | { orgRoles: readonly OrgRole[] };

/** How long the bus and the queue may take before a row is left as is. */
const DELIVERY_WAIT_MS = 3_000;

// SERVER-ONLY. The inbox row is the notification; the bus (open tabs) and the
// push job only deliver it. Emitting one must never break the action that
// triggered it, so every failure is logged and swallowed.

/**
 * Writes one inbox row for `userId` if they still may receive it, announces
 * it on the bus and enqueues its push. The row, or null when the recipient
 * was dropped or the insert failed.
 *
 * `push: false` leaves the push to the caller: a bulk action writes one row
 * per issue but pushes each recipient once (pushOncePerRecipient).
 */
export async function createNotification(
  input: Pick<NewNotification, "userId" | "type" | "data" | "href"> & {
    audience: NotificationAudience;
    push?: boolean;
  }
): Promise<Notification | null> {
  const { audience, push = true, ...values } = input;
  let row: Notification | undefined;
  try {
    const allowed =
      "projectId" in audience
        ? await canSeeProject(values.userId, audience.projectId)
        : await holdsOrgRole(values.userId, audience.orgRoles);
    if (!allowed) return null;
    [row] = await db.insert(notifications).values(values).returning();
  } catch (error) {
    console.error("Failed to create notification:", error);
    return null;
  }
  if (!row) return null;
  const { id, userId } = row;
  await Promise.all([
    bestEffort("publish", () => publishNotification({ userId, id })),
    push && bestEffort("enqueue push", () => enqueueRowPush(id)),
  ]);
  return row;
}

function enqueueRowPush(id: string): Promise<void> {
  return enqueue(
    "notifications/push",
    { notificationId: id },
    {
      jobId: id,
      attempts: NOTIFICATION_PUSH_ATTEMPTS,
      backoffMs: NOTIFICATION_PUSH_BACKOFF_MS,
    }
  );
}

/** The kinds a bulk issue action writes, and so the kinds a summary names. */
export type SummaryKind = "issue_assigned" | "issue_status_changed";

/**
 * The push side of a bulk action whose rows were written with
 * `push: false`: at most one push per recipient. A recipient with one row
 * gets that row's push; one with several gets a single summary ("N issues
 * …", linking to `href`) — the one push that stands for several rows. The
 * summary job applies the recipient's push choice for `type`. Never throws.
 */
export async function pushOncePerRecipient(
  rows: readonly Notification[],
  summary: { type: SummaryKind; href: string }
): Promise<void> {
  const byUser = new Map<string, Notification[]>();
  for (const row of rows) {
    byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row]);
  }
  for (const [userId, own] of byUser) {
    const [first] = own;
    if (!first) continue;
    if (own.length === 1) {
      await bestEffort("enqueue push", () => enqueueRowPush(first.id));
      continue;
    }
    await bestEffort("enqueue summary push", () =>
      enqueue(
        "notifications/push.summary",
        { userId, type: summary.type, count: own.length, href: summary.href },
        {
          // One summary per recipient per action, even if enqueued twice.
          jobId: `summary-${first.id}`,
          attempts: NOTIFICATION_PUSH_ATTEMPTS,
          backoffMs: NOTIFICATION_PUSH_BACKOFF_MS,
        }
      )
    );
  }
}

// Valkey commands wait for a reconnect instead of failing
// (maxRetriesPerRequest: null), so a Valkey outage must not hold the caller:
// give up after DELIVERY_WAIT_MS. The row stays; the bell shows it on the
// next load.
async function bestEffort(
  what: string,
  work: () => Promise<unknown>
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${DELIVERY_WAIT_MS} ms`)),
          DELIVERY_WAIT_MS
        );
      }),
    ]);
  } catch (error) {
    console.error(`Notification ${what} failed:`, error);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The key and number a notification stores so its `{key}-{number}` template
 * renders the key people see: the Jira key for a mirrored issue, split with
 * `parseIssueKey`, else Menara's own project key and number.
 */
function shownKeyParts(issue: {
  projectKey: string;
  number: number;
  jiraKey?: string | null;
}): { key: string; number: number } {
  const parsed = parseIssueKey(issueKey(issue));
  return parsed
    ? { key: parsed.prefix, number: parsed.number }
    : { key: issue.projectKey, number: issue.number };
}

/** What an issue notification names: the issue and its project. */
type IssueRef = {
  projectId: string;
  projectKey: string;
  number: number;
  /** The mirrored Jira key, if any; the notification shows it instead. */
  jiraKey?: string | null;
  title: string;
};

/**
 * Notify the assignee of an issue. No-op (null) for self-assignment or no
 * assignee. `push: false` for a bulk action (see pushOncePerRecipient).
 */
export async function notifyIssueAssigned(
  input: IssueRef & {
    assigneeId: string | null | undefined;
    actorId: string;
    push?: boolean;
  }
): Promise<Notification | null> {
  if (!input.assigneeId || input.assigneeId === input.actorId) return null;
  return createNotification({
    userId: input.assigneeId,
    type: "issue_assigned",
    data: { ...shownKeyParts(input), title: input.title },
    href: `/${input.projectKey}/issues/${input.number}`,
    audience: { projectId: input.projectId },
    push: input.push,
  });
}

/**
 * Each of `userIds` (null and repeated ids allowed) once, without the actor.
 */
export function recipientsExcept(
  userIds: readonly (string | null | undefined)[],
  actorId: string | null | undefined
): string[] {
  return [
    ...new Set(
      userIds.filter((id): id is string => Boolean(id) && id !== actorId)
    ),
  ];
}

/** Tell people following an issue that someone else commented on it. */
export async function notifyIssueCommented(
  input: IssueRef & { userIds: string[] }
): Promise<void> {
  for (const userId of input.userIds) {
    await createNotification({
      userId,
      type: "issue_commented",
      data: { ...shownKeyParts(input), title: input.title },
      href: `/${input.projectKey}/issues/${input.number}`,
      audience: { projectId: input.projectId },
    });
  }
}

/**
 * Tell people following an issue that someone else moved its status. The
 * rows written; `push: false` for a bulk action (see pushOncePerRecipient).
 */
export async function notifyIssueStatusChanged(
  input: IssueRef & { userIds: string[]; status: string; push?: boolean }
): Promise<Notification[]> {
  const rows: Notification[] = [];
  for (const userId of input.userIds) {
    const row = await createNotification({
      userId,
      type: "issue_status_changed",
      data: {
        ...shownKeyParts(input),
        title: input.title,
        status: input.status,
      },
      href: `/${input.projectKey}/issues/${input.number}`,
      audience: { projectId: input.projectId },
      push: input.push,
    });
    if (row) rows.push(row);
  }
  return rows;
}

/** Notify a user mentioned in an issue comment. No-op for self-mention. */
export async function notifyIssueMention(input: {
  userId: string;
  actorId: string;
  projectId: string;
  projectKey: string;
  number: number;
  /** The mirrored Jira key, if any; the notification shows it instead. */
  jiraKey?: string | null;
  title: string;
}): Promise<void> {
  if (input.userId === input.actorId) return;
  await createNotification({
    userId: input.userId,
    type: "issue_mention",
    data: { ...shownKeyParts(input), title: input.title },
    href: `/${input.projectKey}/issues/${input.number}`,
    audience: { projectId: input.projectId },
  });
}

type RunOutcomeInput = {
  userId: string | null | undefined;
  projectId: string;
  projectKey: string;
  envSlug: string;
  environmentName: string;
  description: string;
  /** The run's kind; the bell titles the item by it ("Deploy failed"). */
  kind: RunKind | null;
};

/** Notify the user who initiated a run when it fails. */
export async function notifyRunFailed(input: RunOutcomeInput): Promise<void> {
  await notifyRunOutcome("run_failed", input);
}

/** Notify the user who initiated a run when it succeeds. */
export async function notifyRunSucceeded(
  input: RunOutcomeInput
): Promise<void> {
  await notifyRunOutcome("run_succeeded", input);
}

async function notifyRunOutcome(
  type: "run_failed" | "run_succeeded",
  input: RunOutcomeInput
): Promise<void> {
  if (!input.userId) return;
  await createNotification({
    userId: input.userId,
    type,
    data: {
      environment: input.environmentName,
      description: input.description,
      ...(input.kind && { kind: input.kind }),
    },
    href: `/${input.projectKey}/${input.envSlug}/history`,
    audience: { projectId: input.projectId },
  });
}

/**
 * Tell the editor that their change didn't reach Jira. The push runs in a
 * background job, so by the time Jira refuses the edit the user has moved on.
 */
export async function notifyJiraPushFailed(input: {
  userId: string | null | undefined;
  projectId: string;
  projectKey: string;
  number: number;
  jiraKey?: string | null;
  fields: string;
  reason:
    | "conflict"
    | "no_transition"
    | "ambiguous_transition"
    | "no_matching_value";
}): Promise<void> {
  if (!input.userId) return;
  await createNotification({
    userId: input.userId,
    type: "jira_push_failed",
    data: {
      ...shownKeyParts(input),
      fields: input.fields,
      reason: input.reason,
    },
    href: `/${input.projectKey}/issues/${input.number}`,
    audience: { projectId: input.projectId },
  });
}

/** The job roles told about servers' disks. */
export const DISK_ALERT_ROLES = ["admin", "infra"] as const;

/** A disk transition decided under the server's row lock (monitor-repository). */
export type DiskNotice = {
  kind: "low" | "recovered";
  serverId: string;
  serverName: string;
  status: string;
  userIds: string[];
};

/** Tell admins/infra that a server's disk got worse or recovered. */
export async function notifyServerDisk(notice: DiskNotice): Promise<void> {
  const type: NotificationType =
    notice.kind === "low" ? "server_disk_low" : "server_disk_recovered";
  for (const userId of notice.userIds) {
    await createNotification({
      userId,
      type,
      data:
        notice.kind === "low"
          ? { server: notice.serverName, status: notice.status }
          : { server: notice.serverName },
      href: `/servers/${notice.serverId}`,
      audience: { orgRoles: DISK_ALERT_ROLES },
    });
  }
}
