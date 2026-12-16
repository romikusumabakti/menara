import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import type { JiraClient } from "./client";

/**
 * Links Menara users to their Jira accounts by email, during a scheduled sweep
 * (Cloud only: Data Center's handle is a username, learned from issue
 * authors). Webhook deliveries never look anyone up, so a burst of events
 * costs Jira no user searches.
 *
 * A user is looked up when they are active, have no account id and were not
 * looked up in the last day; found or not, `jira_account_checked_at` records
 * the lookup, so a person without a Jira account costs one request a day.
 * A match is a single, active account whose email equals the user's
 * (case-insensitive): Jira hides emails by privacy setting, and a result
 * without one cannot be told apart from a namesake, so it is no match. At
 * most LOOKUPS_PER_RUN users are looked up per sync, so a first run on a
 * large instance stays inside Jira's rate limits; the rest go next run. Due
 * users are taken never-checked first, then oldest check, then by id, so a
 * capped run makes progress through everyone. The first failed lookup
 * (network, 403, timeout) is logged and ends the run: that user and the rest
 * stay unchecked for the next sweep instead of each paying the client's
 * retries. It never fails the sync.
 */

export const LOOKUPS_PER_RUN = 50;
export const LOOKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type LookupCandidate = {
  id: string;
  email: string;
  banned: boolean;
  jiraAccountId: string | null;
  jiraAccountCheckedAt: Date | null;
};

type LookupClient = Pick<JiraClient, "flavor" | "findUsersByEmail">;

/** Writes one lookup's result: the account id found (or null) and when. */
export type SaveLookup = (
  userId: string,
  accountId: string | null,
  checkedAt: Date
) => Promise<void>;

/**
 * The users due a lookup at `now`, at most `limit`: never-checked first, then
 * by oldest check, ties by id.
 */
export function dueForLookup(
  rows: readonly LookupCandidate[],
  now: Date,
  limit = LOOKUPS_PER_RUN
): LookupCandidate[] {
  const since = now.getTime() - LOOKUP_INTERVAL_MS;
  return rows
    .filter(
      (row) =>
        !row.banned &&
        !row.jiraAccountId &&
        row.email.length > 0 &&
        (!row.jiraAccountCheckedAt ||
          row.jiraAccountCheckedAt.getTime() < since)
    )
    .sort(byCheckedThenId)
    .slice(0, limit);
}

function byCheckedThenId(a: LookupCandidate, b: LookupCandidate): number {
  const at = a.jiraAccountCheckedAt?.getTime() ?? null;
  const bt = b.jiraAccountCheckedAt?.getTime() ?? null;
  if (at !== bt) {
    if (at === null) return -1;
    if (bt === null) return 1;
    return at - bt;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The one account `results` holds for `email`, else null. */
export function matchAccount(
  email: string,
  results: readonly {
    accountId: string;
    emailAddress?: string;
    active?: boolean;
  }[]
): string | null {
  if (results.length !== 1) return null;
  const [only] = results;
  if (only?.active !== true) return null;
  if (only.emailAddress?.toLowerCase() !== email.toLowerCase()) return null;
  return only.accountId;
}

/**
 * Look up the users due a lookup and save each result. Answers user id →
 * account id for the users linked by this run, so the caller can put them in
 * its maps before it applies anything.
 */
export async function lookupJiraAccounts(
  client: LookupClient,
  rows: readonly LookupCandidate[],
  options: { now?: Date; limit?: number; save?: SaveLookup } = {}
): Promise<Map<string, string>> {
  const linked = new Map<string, string>();
  if (client.flavor !== "cloud") return linked;
  const now = options.now ?? new Date();
  const save = options.save ?? saveLookup;
  for (const row of dueForLookup(rows, now, options.limit)) {
    let accountId: string | null;
    try {
      accountId = matchAccount(
        row.email,
        await client.findUsersByEmail(row.email)
      );
    } catch (error) {
      // Jira is failing or throttling: stop here rather than spend the
      // client's retries on every remaining user; they go next sweep.
      console.error(
        `Jira account lookup failed for user ${row.id}; stopping this run:`,
        error instanceof Error ? error.message : error
      );
      break;
    }
    await save(row.id, accountId, now);
    if (accountId) linked.set(row.id, accountId);
  }
  return linked;
}

/**
 * Records a lookup. The account id is written only while the user still has
 * none, so an admin's id saved meanwhile is never overwritten.
 */
const saveLookup: SaveLookup = async (userId, accountId, checkedAt) => {
  await db
    .update(users)
    .set({
      jiraAccountCheckedAt: checkedAt,
      ...(accountId && {
        jiraAccountId: sql`coalesce(${users.jiraAccountId}, ${accountId})`,
      }),
    })
    .where(eq(users.id, userId));
};
