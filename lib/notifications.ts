import { canSeeProject, holdsOrgRole } from "@/lib/access-scope";
import { canOpenShare } from "@/lib/assistant/share-access";
import { db } from "@/lib/db";
import {
  type NewNotification,
  type Notification,
  type NotificationType,
  notifications,
  type runKindEnum,
} from "@/lib/db/schema";
import type { HealthCheck } from "@/lib/health/types";
import { issueKey, parseIssueKey } from "@/lib/issue-key";
import { runHref } from "@/lib/nav-path";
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
 * (disk) only to a holder of one of the job roles; a shared chat only to
 * someone who may open it.
 */
export type NotificationAudience =
  | { projectId: string }
  | { orgRoles: readonly OrgRole[] }
  | { shareId: string };

/** How long the bus and the queue may take before a row is left as is. */
const DELIVERY_WAIT_MS = 3_000;

// SERVER-ONLY. The inbox row is the notification; the bus (open tabs) and the
// push job only deliver it. Emitting one must never break the action that
// triggered it, so every failure is logged and swallowed.

/**
 * Writes one inbox row for `userId` if they still may receive it, announces
 * it on the bus and enqueues its push. The row, or null when the recipient
 * was dropped or the insert failed. A bulk action uses
 * createBulkNotifications instead.
 */
export async function createNotification(
  input: Pick<NewNotification, "userId" | "type" | "data" | "href"> & {
    audience: NotificationAudience;
  }
): Promise<Notification | null> {
  const { audience, ...values } = input;
  let row: Notification | undefined;
  try {
    if (!(await mayReceive(values.userId, audience))) return null;
    [row] = await db.insert(notifications).values(values).returning();
  } catch (error) {
    console.error("Failed to create notification:", error);
    return null;
  }
  if (!row) return null;
  const { id, userId } = row;
  await Promise.all([
    bestEffort("publish", () => publishNotification({ userId, id })),
    bestEffort("enqueue push", () => enqueueRowPush(id)),
  ]);
  return row;
}

async function mayReceive(
  userId: string,
  audience: NotificationAudience
): Promise<boolean> {
  if ("projectId" in audience) return canSeeProject(userId, audience.projectId);
  if ("shareId" in audience) return canOpenShare(userId, audience.shareId);
  return holdsOrgRole(userId, audience.orgRoles);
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

/** Rows inserted per statement by a bulk action. */
const BULK_INSERT_BATCH = 500;

/** One row of a bulk action: an issue-scoped kind, re-checked on its project. */
export type BulkNotificationInput = Pick<
  NewNotification,
  "userId" | "type" | "data" | "href"
> & { projectId: string };

/**
 * The rows of one bulk issue action (one per issue per recipient), at a cost
 * bounded for thousands of issues: access is checked once per recipient and
 * project, rows are inserted in batches, the bus hears once per recipient
 * (the bell refetches on any message) and each recipient gets at most one
 * push (pushOncePerRecipient). Publishes and pushes run side by side, so a
 * Valkey outage holds the request for one DELIVERY_WAIT_MS, not one per row.
 * The rows written; never throws.
 */
export async function createBulkNotifications(
  inputs: readonly BulkNotificationInput[],
  summary: { type: SummaryKind; href: string }
): Promise<Notification[]> {
  const rows: Notification[] = [];
  try {
    const access = new Map<string, Promise<boolean>>();
    const allowed = (userId: string, projectId: string) => {
      const key = `${userId}:${projectId}`;
      let decision = access.get(key);
      if (!decision) {
        decision = canSeeProject(userId, projectId);
        access.set(key, decision);
      }
      return decision;
    };
    const values: Pick<NewNotification, "userId" | "type" | "data" | "href">[] =
      [];
    for (const { projectId, ...value } of inputs) {
      if (await allowed(value.userId, projectId)) values.push(value);
    }
    for (let i = 0; i < values.length; i += BULK_INSERT_BATCH) {
      rows.push(
        ...(await db
          .insert(notifications)
          .values(values.slice(i, i + BULK_INSERT_BATCH))
          .returning())
      );
    }
  } catch (error) {
    // Rows of earlier batches stay and are delivered below.
    console.error("Failed to create bulk notifications:", error);
  }
  const lastByUser = new Map(rows.map((row) => [row.userId, row.id]));
  await Promise.all([
    ...[...lastByUser].map(([userId, id]) =>
      bestEffort("publish", () => publishNotification({ userId, id }))
    ),
    pushOncePerRecipient(rows, summary),
  ]);
  return rows;
}

/**
 * The push side of a bulk action: at most one push per recipient. A
 * recipient with one row gets that row's push; one with several gets a
 * single summary ("N issues …", linking to `href`) — the one push that
 * stands for several rows. The summary job applies the recipient's push
 * choice for `type`. Enqueued side by side; never throws.
 */
export async function pushOncePerRecipient(
  rows: readonly Notification[],
  summary: { type: SummaryKind; href: string }
): Promise<void> {
  const byUser = new Map<string, Notification[]>();
  for (const row of rows) {
    const own = byUser.get(row.userId);
    if (own) own.push(row);
    else byUser.set(row.userId, [row]);
  }
  await Promise.all(
    [...byUser].map(([userId, own]) => {
      const [first] = own;
      if (!first) return Promise.resolve();
      if (own.length === 1) {
        return bestEffort("enqueue push", () => enqueueRowPush(first.id));
      }
      return bestEffort("enqueue summary push", () =>
        enqueue(
          "notifications/push.summary",
          {
            userId,
            type: summary.type,
            count: own.length,
            href: summary.href,
          },
          {
            // One summary per recipient per action, even if enqueued twice.
            jobId: `summary-${first.id}`,
            attempts: NOTIFICATION_PUSH_ATTEMPTS,
            backoffMs: NOTIFICATION_PUSH_BACKOFF_MS,
          }
        )
      );
    })
  );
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
 * The row an issue kind writes for `userId`: the shown key, number and
 * title (plus `extra`), linking to the issue.
 */
export function issueNotification(
  type: Extract<
    NotificationType,
    "issue_assigned" | "issue_commented" | "issue_status_changed"
  >,
  issue: IssueRef,
  userId: string,
  extra: Record<string, string | number> = {}
): BulkNotificationInput {
  return {
    userId,
    type,
    data: { ...shownKeyParts(issue), title: issue.title, ...extra },
    href: `/${issue.projectKey}/issues/${issue.number}`,
    projectId: issue.projectId,
  };
}

/** Notify the assignee of an issue. No-op for self-assignment or no assignee. */
export async function notifyIssueAssigned(
  input: IssueRef & {
    assigneeId: string | null | undefined;
    actorId: string;
  }
): Promise<void> {
  if (!input.assigneeId || input.assigneeId === input.actorId) return;
  await createIssueNotification(
    issueNotification("issue_assigned", input, input.assigneeId)
  );
}

async function createIssueNotification({
  projectId,
  ...row
}: BulkNotificationInput): Promise<void> {
  await createNotification({ ...row, audience: { projectId } });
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

/**
 * Tell people following an issue that someone else commented on it. The
 * recipients are handled side by side, so a Valkey outage holds the caller
 * for one DELIVERY_WAIT_MS, not one per recipient.
 */
export async function notifyIssueCommented(
  input: IssueRef & { userIds: string[] }
): Promise<void> {
  await Promise.all(
    input.userIds.map((userId) =>
      createIssueNotification(
        issueNotification("issue_commented", input, userId)
      )
    )
  );
}

/**
 * Tell people following an issue that someone else moved its status.
 * Recipients side by side, like notifyIssueCommented.
 */
export async function notifyIssueStatusChanged(
  input: IssueRef & { userIds: string[]; status: string }
): Promise<void> {
  await Promise.all(
    input.userIds.map((userId) =>
      createIssueNotification(
        issueNotification("issue_status_changed", input, userId, {
          status: input.status,
        })
      )
    )
  );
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
  /** The run's id; the notification opens its run page. */
  runId: string;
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
    href: runHref(`/${input.projectKey}/${input.envSlug}`, input.runId),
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

/** An environment health transition decided under its row lock. */
export type EnvironmentHealthNotice = {
  kind: "down" | "recovered";
  environmentId: string;
  environmentName: string;
  projectId: string;
  projectKey: string;
  envSlug: string;
  ownerId: string;
  failing: HealthCheck[];
};

/** Tell an environment's owner it went down (with why) or recovered. */
export async function notifyEnvironmentHealth(
  notice: EnvironmentHealthNotice
): Promise<void> {
  await createNotification({
    userId: notice.ownerId,
    type: notice.kind === "down" ? "environment_down" : "environment_recovered",
    data:
      notice.kind === "down"
        ? { environment: notice.environmentName, failing: notice.failing }
        : { environment: notice.environmentName },
    href: `/${notice.projectKey}/${notice.envSlug}`,
    audience: { projectId: notice.projectId },
  });
}

/** The job roles told about servers' disks. */
export const DISK_ALERT_ROLES = ["admin", "infra"] as const;

/** A disk transition decided under the server's row lock (monitor-repository). */
export type DiskNotice = {
  kind: "low" | "recovered";
  serverId: string;
  serverName: string;
  status: "ok" | "warning" | "critical";
  userIds: string[];
};

/**
 * Tell admins/infra that a server's disk got worse or recovered. Recipients
 * side by side, like notifyIssueCommented.
 */
export async function notifyServerDisk(notice: DiskNotice): Promise<void> {
  const type: NotificationType =
    notice.kind === "low" ? "server_disk_low" : "server_disk_recovered";
  await Promise.all(
    notice.userIds.map((userId) =>
      createNotification({
        userId,
        type,
        data:
          notice.kind === "low"
            ? { server: notice.serverName, status: notice.status }
            : { server: notice.serverName },
        href: `/servers/${notice.serverId}`,
        audience: { orgRoles: DISK_ALERT_ROLES },
      })
    )
  );
}
