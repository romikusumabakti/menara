import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import type { JiraClient } from "./client";

/**
 * Links Menara users to their Jira accounts by email, during a sync (Cloud
 * only: Data Center's handle is a username, learned from issue authors).
 *
 * A user is looked up when they are active, have no account id and were not
 * looked up in the last day; found or not, `jira_account_checked_at` records
 * the lookup, so a person without a Jira account costs one request a day.
 * A match is a single, active account whose email equals the user's
 * (case-insensitive): Jira hides emails by privacy setting, and a result
 * without one cannot be told apart from a namesake, so it is no match. At
 * most LOOKUPS_PER_RUN users are looked up per sync, so a first run on a
 * large instance stays inside Jira's rate limits; the rest go next run. A
 * failed lookup (network, 403) is logged and leaves the user unchecked, so it
 * is retried next run; it never fails the sync.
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

/** The users due a lookup at `now`, at most `limit`. */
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
    .slice(0, limit);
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
      console.error(
        `Jira account lookup failed for user ${row.id}:`,
        error instanceof Error ? error.message : error
      );
      continue;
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
