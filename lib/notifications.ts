import { db } from "@/lib/db";
import {
  type NewNotification,
  notifications,
  type runKindEnum,
} from "@/lib/db/schema";
import { issueKey, parseIssueKey } from "@/lib/issue-key";

type RunKind = (typeof runKindEnum.enumValues)[number];

// SERVER-ONLY write helpers. Emitting a notification must never break the action
// that triggered it, so failures are logged and swallowed.
async function createNotification(
  input: Pick<NewNotification, "userId" | "type" | "data" | "href">
): Promise<void> {
  try {
    await db.insert(notifications).values(input);
  } catch (error) {
    console.error("Failed to create notification:", error);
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
  });
}

/** Notify a user mentioned in an issue comment. No-op for self-mention. */
export async function notifyIssueMention(input: {
  userId: string;
  actorId: string;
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
  });
}

/** Notify the user who initiated a run when it fails. */
export async function notifyRunFailed(input: {
  userId: string | null | undefined;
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
  });
}

/**
 * Tell the editor that their change didn't reach Jira. The push runs in a
 * background job, so by the time Jira refuses the edit the user has moved on.
 */
export async function notifyJiraPushFailed(input: {
  userId: string | null | undefined;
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
  });
}
