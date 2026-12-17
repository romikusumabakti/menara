import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { issueEvents, type JiraProjectLink } from "@/lib/db/schema";
import type { IssueEventField } from "@/lib/issue-events";
import type { JiraClient } from "./client";
import { mapPriority, mapStatus } from "./mapping";
import type { JiraChangelogEntry, JiraChangelogItem } from "./types";

/**
 * Jira's changelog → `issue_events` (source 'jira').
 *
 * Jira rows hold display strings, never ids: Jira's `fromString`/`toString`
 * (a status name, a person's display name, a parent key), labels as a
 * comma-joined list, and no value for a description (as Menara's own events).
 * The author is the Menara user linked to the Jira account when there is one;
 * the display name is kept either way, for when that user is deleted.
 *
 * Idempotent by `(issue_id, jira_changelog_id, field)` (changelog ids are per
 * Jira site, so the key is scoped to the issue): rows are inserted with
 * `on conflict do nothing`, so a re-read, the sweep and the backfill can
 * overlap freely.
 */

export type NewIssueEvent = typeof issueEvents.$inferInsert;

type LocalUser = { id: string; name: string };

/** Jira field id (Cloud), or name (Data Center, lowercased) → tracked field. */
const FIELD_BY_JIRA: Record<string, IssueEventField> = {
  status: "status",
  assignee: "assignee",
  priority: "priority",
  issuetype: "type",
  parent: "parent",
  labels: "labels",
  summary: "title",
  description: "description",
};

/**
 * The tracked field a changelog item changes, or null for any other field.
 * Cloud names the field by id; Data Center only by name, so a custom field
 * there is never taken for a system one of the same name. The Advanced
 * Roadmaps "Parent Link" custom field is a parent on both.
 */
function eventFieldOf(item: JiraChangelogItem): IssueEventField | null {
  if (item.field === "Parent Link") return "parent";
  if (item.fieldId) return FIELD_BY_JIRA[item.fieldId] ?? null;
  if (item.fieldtype === "custom") return null;
  return FIELD_BY_JIRA[item.field.toLowerCase()] ?? null;
}

function displayValue(
  field: IssueEventField,
  text: string | null
): string | null {
  if (field === "description") return null;
  if (field === "labels") {
    const names = (text ?? "").split(/\s+/).filter(Boolean);
    return names.length > 0 ? names.join(", ") : null;
  }
  return text && text.length > 0 ? text : null;
}

/** Cloud's account id, else Data Center's username. */
function accountOf(entry: JiraChangelogEntry): string | null {
  return entry.author?.accountId ?? entry.author?.name ?? null;
}

/**
 * Map changelog entries to event rows. Fields Menara does not track are
 * dropped; an entry changing a field twice keeps its first item (the unique
 * key is per issue, entry and field).
 */
export function mapChangelog(
  entries: readonly JiraChangelogEntry[],
  ctx: { issueId: string; usersByAccount: ReadonlyMap<string, LocalUser> }
): NewIssueEvent[] {
  const out: NewIssueEvent[] = [];
  for (const entry of entries) {
    const account = accountOf(entry);
    const user = account ? ctx.usersByAccount.get(account) : undefined;
    const seen = new Set<IssueEventField>();
    for (const item of entry.items) {
      const field = eventFieldOf(item);
      if (!field || seen.has(field)) continue;
      seen.add(field);
      out.push({
        issueId: ctx.issueId,
        actorId: user?.id ?? null,
        jiraAccountId: account,
        actorName: entry.author?.displayName ?? user?.name ?? null,
        field,
        fromValue: displayValue(field, item.fromText),
        toValue: displayValue(field, item.toText),
        at: new Date(entry.created),
        source: "jira",
        jiraChangelogId: entry.id,
      });
    }
  }
  return out;
}

/**
 * Whether changelog id `id` is newer than `newest` (null: nothing stored).
 * Jira's ids are increasing integers sent as strings: compared by length,
 * then as text, so "10500" > "9999" without parsing.
 */
export function newerChangelogId(id: string, newest: string | null): boolean {
  if (newest === null) return true;
  if (id.length !== newest.length) return id.length > newest.length;
  return id > newest;
}

// --- Echo rule -------------------------------------------------------------

/**
 * How far apart a Menara event and the Jira change its push made may be. The
 * push job usually lands within seconds; a queue backlog or a retry stretches
 * it, a person repeating the same change by hand within this window does not.
 */
export const ECHO_WINDOW_MS = 2 * 60 * 1000;

/** The fields lib/jira/push.ts writes back: the only ones that can echo. */
const PUSHED_FIELDS: ReadonlySet<IssueEventField> = new Set([
  "title",
  "description",
  "status",
  "priority",
  "assignee",
]);

export type MenaraEventRef = {
  field: string;
  toValue: string | null;
  at: Date;
};

/** Whether a Jira item's new value is the value a Menara event set. */
export type SameTo = (
  field: IssueEventField,
  item: JiraChangelogItem,
  menaraTo: string | null
) => boolean;

/**
 * Compare in Menara's terms, since a Menara event stores Menara values:
 * status through the link's status map (by Jira status id, then name), as the
 * sweep maps it; priority through the link's mapping; assignee by the Jira
 * account's linked user; title as text; description has no value on either
 * side, so the field alone matches.
 */
export function echoComparator(ctx: {
  link: Pick<JiraProjectLink, "mappingOverrides" | "statusMap">;
  usersByAccount: ReadonlyMap<string, { id: string }>;
}): SameTo {
  return (field, item, menaraTo) => {
    switch (field) {
      case "status":
        return (
          mapStatus(
            { id: item.to ?? undefined, name: item.toText ?? "" },
            ctx.link.mappingOverrides,
            ctx.link.statusMap
          ) === menaraTo
        );
      case "priority":
        return mapPriority(item.toText, ctx.link.mappingOverrides) === menaraTo;
      case "assignee":
        if (!item.to) return menaraTo === null;
        return ctx.usersByAccount.get(item.to)?.id === menaraTo;
      case "title":
        return (item.toText ?? "").trim() === (menaraTo ?? "").trim();
      case "description":
        return true;
      default:
        return false;
    }
  };
}

/**
 * Drop the changelog items that are Menara's own pushes coming back.
 *
 * Menara records its event when the change is made and then pushes it, and
 * Jira logs the push as a change by the connection's token owner. An item is
 * that echo when all hold:
 *  1. the entry's author is the token owner;
 *  2. its field is one Menara pushes (title, description, status, priority,
 *     assignee);
 *  3. a 'menara' event of the same field on the issue lies within
 *     ECHO_WINDOW_MS of the entry, either side;
 *  4. the item's new value is that event's new value (`sameTo`).
 * Each Menara event absorbs at most one item, so a second, real change by
 * the same account in the window is kept. Entries whose items all drop stay
 * in the list with no items (they map to nothing).
 */
export function dropEchoes(
  entries: readonly JiraChangelogEntry[],
  options: {
    tokenOwner: string | null;
    menaraEvents: readonly MenaraEventRef[];
    sameTo: SameTo;
  }
): JiraChangelogEntry[] {
  const { tokenOwner } = options;
  if (!tokenOwner) return [...entries];
  const unmatched = [...options.menaraEvents];
  return entries.map((entry) => {
    if (accountOf(entry) !== tokenOwner) return entry;
    const at = new Date(entry.created).getTime();
    const items = entry.items.filter((item) => {
      const field = eventFieldOf(item);
      if (!field || !PUSHED_FIELDS.has(field)) return true;
      const match = unmatched.findIndex(
        (event) =>
          event.field === field &&
          Math.abs(event.at.getTime() - at) <= ECHO_WINDOW_MS &&
          options.sameTo(field, item, event.toValue)
      );
      if (match < 0) return true;
      unmatched.splice(match, 1);
      return false;
    });
    return { ...entry, items };
  });
}

// --- Import ----------------------------------------------------------------

export type ChangelogContext = {
  client: Pick<JiraClient, "getChangelog" | "getMyself">;
  link: Pick<JiraProjectLink, "mappingOverrides" | "statusMap">;
  usersByAccount: Map<string, LocalUser>;
  /**
   * The connection's token owner (account id, or username on Data Center),
   * read with `getMyself` the first time an echo is possible and kept for the
   * rest of the sweep.
   */
  tokenOwner?: Promise<string | null>;
};

function tokenOwnerOf(ctx: ChangelogContext): Promise<string | null> {
  if (!ctx.tokenOwner) {
    const pending = ctx.client
      .getMyself()
      .then((me) => me.accountId ?? me.name ?? null);
    ctx.tokenOwner = pending;
    // A failed read is not kept: the next issue asks again.
    pending.catch(() => {
      if (ctx.tokenOwner === pending) ctx.tokenOwner = undefined;
    });
  }
  return ctx.tokenOwner;
}

/** The newest changelog id stored for an issue, or null. */
async function newestStoredId(issueId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: issueEvents.jiraChangelogId })
    .from(issueEvents)
    .where(
      and(
        eq(issueEvents.issueId, issueId),
        sql`${issueEvents.jiraChangelogId} is not null`
      )
    )
    .orderBy(
      desc(sql`length(${issueEvents.jiraChangelogId})`),
      desc(issueEvents.jiraChangelogId)
    )
    .limit(1);
  return row?.id ?? null;
}

/**
 * Read an issue's changelog entries newer than the newest one stored, drop
 * Menara's echoes and store the rest. `pace` runs before every Jira request
 * (the backfill's rate limit). Returns the number of events stored.
 */
export async function importIssueChangelog(
  ctx: ChangelogContext,
  issueId: string,
  remoteIssueId: string,
  options: { pace?: () => Promise<void> } = {}
): Promise<number> {
  const newest = await newestStoredId(issueId);
  const entries: JiraChangelogEntry[] = [];
  for (let startAt = 0; ; ) {
    await options.pace?.();
    const page = await ctx.client.getChangelog(remoteIssueId, startAt);
    entries.push(
      ...page.values.filter((entry) => newerChangelogId(entry.id, newest))
    );
    startAt += page.values.length;
    if (page.isLast) break;
  }
  if (entries.length === 0) return 0;

  const times = entries.map((entry) => new Date(entry.created).getTime());
  const menaraEvents = await db
    .select({
      field: issueEvents.field,
      toValue: issueEvents.toValue,
      at: issueEvents.at,
    })
    .from(issueEvents)
    .where(
      and(
        eq(issueEvents.issueId, issueId),
        eq(issueEvents.source, "menara"),
        inArray(issueEvents.field, [...PUSHED_FIELDS]),
        gte(issueEvents.at, new Date(Math.min(...times) - ECHO_WINDOW_MS)),
        lte(issueEvents.at, new Date(Math.max(...times) + ECHO_WINDOW_MS))
      )
    )
    .orderBy(issueEvents.at);
  const kept =
    menaraEvents.length > 0
      ? dropEchoes(entries, {
          tokenOwner: await tokenOwnerOf(ctx),
          menaraEvents,
          sameTo: echoComparator(ctx),
        })
      : entries;

  const rows = mapChangelog(kept, {
    issueId,
    usersByAccount: ctx.usersByAccount,
  });
  if (rows.length === 0) return 0;
  const inserted = await db
    .insert(issueEvents)
    .values(rows)
    .onConflictDoNothing({
      target: [
        issueEvents.issueId,
        issueEvents.jiraChangelogId,
        issueEvents.field,
      ],
      // The unique index is partial; Postgres infers it as the arbiter only
      // when the conflict target repeats its predicate.
      where: sql`${issueEvents.jiraChangelogId} is not null`,
    })
    .returning({ id: issueEvents.id });
  return inserted.length;
}
