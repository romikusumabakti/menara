import { desc, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  environments,
  issueEvents,
  issues,
  labels,
  projects,
  users,
} from "@/lib/db/schema";
import type { IssueEventField } from "@/lib/issue-events";
import { issueKey } from "@/lib/issue-key";

/** `db` itself or an open transaction: events commit with the change. */
type EventExecutor = Pick<typeof db, "insert">;

export type IssueEventChange = {
  field: IssueEventField;
  from: string | null;
  to: string | null;
};

export type IssueEventView = {
  id: string;
  field: IssueEventField;
  from: string | null;
  to: string | null;
  /** True when `from` / `to` held an id that no longer resolves (a deleted
   *  user, environment, parent or label): the value reads as null but was not
   *  "none". */
  fromMissing: boolean;
  toMissing: boolean;
  /** A Menara user; a Jira account with no Menara user (name only); null when
   *  the user was deleted and no name was kept. */
  actor:
    | { id: string; name: string; image: string | null }
    | { name: string }
    | null;
  at: string;
  source: "menara" | "jira";
};

/** Newest events the issue detail loads. */
const DETAIL_EVENTS_LIMIT = 500;

/**
 * The stored shape of a Menara event's values (read back by listIssueEvents):
 * assignee, parent and environment hold the row id; labels hold the sorted
 * label ids joined by a comma ("" never occurs: an empty set is null); status,
 * priority and type hold the value itself; title holds the text; description
 * holds null on both sides (the text can be large and is not shown as a diff).
 * Jira-sourced events (Task 7) already hold display strings.
 */
export function labelsValue(labelIds: readonly string[]): string | null {
  return labelIds.length > 0 ? [...new Set(labelIds)].sort().join(",") : null;
}

/** The tracked fields of an issue row that differ between `before` and `after`. */
export function issueFieldChanges(
  before: {
    status: string;
    priority: string;
    type: string;
    title: string;
    description: string;
    assigneeId: string | null;
    parentId: string | null;
    environmentId: string | null;
  },
  after: typeof before
): IssueEventChange[] {
  const out: IssueEventChange[] = [];
  const push = (
    field: IssueEventField,
    from: string | null,
    to: string | null
  ) => {
    if (from !== to) out.push({ field, from, to });
  };
  push("status", before.status, after.status);
  push("assignee", before.assigneeId, after.assigneeId);
  push("priority", before.priority, after.priority);
  push("type", before.type, after.type);
  push("parent", before.parentId, after.parentId);
  push("environment", before.environmentId, after.environmentId);
  push("title", before.title, after.title);
  if (before.description !== after.description) {
    out.push({ field: "description", from: null, to: null });
  }
  return out;
}

/** Insert change events for one issue (a no-op for an empty list). */
export async function recordIssueEvents(
  tx: EventExecutor,
  issueId: string,
  actorId: string | null,
  changes: readonly IssueEventChange[],
  source: "menara"
): Promise<void> {
  if (changes.length === 0) return;
  const at = new Date();
  await tx.insert(issueEvents).values(
    changes.map((c) => ({
      issueId,
      actorId,
      field: c.field,
      fromValue: c.from,
      toValue: c.to,
      at,
      source,
    }))
  );
}

/**
 * An issue's events, oldest first (the newest `limit` of them), with ids of
 * Menara events resolved to display names: assignee to the person's name,
 * environment to its name, parent to its issue key, labels to a comma-joined
 * list of names. An id that no longer resolves reads as null with the matching
 * `fromMissing` / `toMissing` set.
 */
export async function listIssueEvents(
  issueId: string,
  limit = DETAIL_EVENTS_LIMIT
): Promise<IssueEventView[]> {
  const rows = await db
    .select({
      id: issueEvents.id,
      field: issueEvents.field,
      from: issueEvents.fromValue,
      to: issueEvents.toValue,
      at: issueEvents.at,
      source: issueEvents.source,
      actorName: issueEvents.actorName,
      userId: users.id,
      userName: users.name,
      userImage: users.image,
    })
    .from(issueEvents)
    .leftJoin(users, eq(users.id, issueEvents.actorId))
    .where(eq(issueEvents.issueId, issueId))
    .orderBy(desc(issueEvents.at), desc(issueEvents.id))
    .limit(limit);
  rows.reverse();

  const wanted = {
    assignee: new Set<string>(),
    environment: new Set<string>(),
    parent: new Set<string>(),
    labels: new Set<string>(),
  };
  const idsOf = (field: string, value: string | null): string[] =>
    value === null ? [] : field === "labels" ? value.split(",") : [value];
  for (const r of rows) {
    if (r.source !== "menara" || !(r.field in wanted)) continue;
    const set = wanted[r.field as keyof typeof wanted];
    for (const v of [r.from, r.to])
      for (const id of idsOf(r.field, v)) set.add(id);
  }
  const [people, envs, parents, labelNames] = await Promise.all([
    wanted.assignee.size
      ? db
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(inArray(users.id, [...wanted.assignee]))
      : [],
    wanted.environment.size
      ? db
          .select({ id: environments.id, name: environments.name })
          .from(environments)
          .where(inArray(environments.id, [...wanted.environment]))
      : [],
    wanted.parent.size
      ? db
          .select({
            id: issues.id,
            number: issues.number,
            jiraKey: issues.jiraKey,
            projectKey: projects.key,
          })
          .from(issues)
          .innerJoin(projects, eq(projects.id, issues.projectId))
          .where(inArray(issues.id, [...wanted.parent]))
      : [],
    wanted.labels.size
      ? db
          .select({ id: labels.id, name: labels.name })
          .from(labels)
          .where(inArray(labels.id, [...wanted.labels]))
      : [],
  ]);
  const names: Record<string, Map<string, string>> = {
    assignee: new Map(people.map((p) => [p.id, p.name])),
    environment: new Map(envs.map((e) => [e.id, e.name])),
    parent: new Map(parents.map((p) => [p.id, issueKey(p)])),
    labels: new Map(labelNames.map((l) => [l.id, l.name])),
  };
  const resolve = (
    r: { field: string; source: string },
    value: string | null
  ): { value: string | null; missing: boolean } => {
    if (value === null || r.source !== "menara" || !(r.field in names)) {
      return { value, missing: false };
    }
    const map = names[r.field];
    if (!map) return { value, missing: false };
    if (r.field === "labels") {
      const found = value.split(",").flatMap((id) => map.get(id) ?? []);
      return found.length > 0
        ? { value: found.join(", "), missing: false }
        : { value: null, missing: true };
    }
    const name = map.get(value);
    return name === undefined
      ? { value: null, missing: true }
      : { value: name, missing: false };
  };

  return rows.map((r) => {
    const from = resolve(r, r.from);
    const to = resolve(r, r.to);
    return {
      id: r.id,
      field: r.field as IssueEventField,
      from: from.value,
      to: to.value,
      fromMissing: from.missing,
      toMissing: to.missing,
      actor: r.userId
        ? { id: r.userId, name: r.userName ?? "", image: r.userImage }
        : r.actorName
          ? { name: r.actorName }
          : null,
      at: r.at.toISOString(),
      source: r.source as "menara" | "jira",
    };
  });
}
