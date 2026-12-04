import { canSeeProject, holdsOrgRole } from "@/lib/access-scope";
import { db } from "@/lib/db";
import {
  type NewNotification,
  type Notification,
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
 */
export async function createNotification(
  input: Pick<NewNotification, "userId" | "type" | "data" | "href"> & {
    audience: NotificationAudience;
  }
): Promise<Notification | null> {
  const { audience, ...values } = input;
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
    bestEffort("enqueue push", () =>
      enqueue(
        "notifications/push",
        { notificationId: id },
        {
          jobId: id,
          attempts: NOTIFICATION_PUSH_ATTEMPTS,
          backoffMs: NOTIFICATION_PUSH_BACKOFF_MS,
        }
      )
    ),
  ]);
  return row;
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

/** Notify the assignee of an issue. No-op for self-assignment or no assignee. */
export async function notifyIssueAssigned(input: {
  assigneeId: string | null | undefined;
  actorId: string;
  projectId: string;
  projectKey: string;
  number: number;
  /** The mirrored Jira key, if any; the notification shows it instead. */
  jiraKey?: string | null;
  title: string;
}): Promise<void> {
  if (!input.assigneeId || input.assigneeId === input.actorId) return;
  await createNotification({
    userId: input.assigneeId,
    type: "issue_assigned",
    data: { ...shownKeyParts(input), title: input.title },
    href: `/${input.projectKey}/issues/${input.number}`,
    audience: { projectId: input.projectId },
  });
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

/** Notify the user who initiated a run when it fails. */
export async function notifyRunFailed(input: {
  userId: string | null | undefined;
  projectId: string;
  projectKey: string;
  envSlug: string;
  environmentName: string;
  description: string;
  /** The run's kind; the bell titles the item by it ("Deploy failed"). */
  kind: RunKind | null;
}): Promise<void> {
  if (!input.userId) return;
  await createNotification({
    userId: input.userId,
    type: "run_failed",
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
