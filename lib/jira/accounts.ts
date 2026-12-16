import { isNotNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";

/**
 * Menara user id → Jira account id, for every user linked to Jira: what turns
 * a mention link into an ADF mention (which notifies in Jira) on push.
 */
export async function loadAccountByUserId(): Promise<Map<string, string>> {
  const rows = await db
    .select({ id: users.id, jiraAccountId: users.jiraAccountId })
    .from(users)
    .where(isNotNull(users.jiraAccountId));
  const map = new Map<string, string>();
  for (const row of rows) {
    if (row.jiraAccountId) map.set(row.id, row.jiraAccountId);
  }
  return map;
}
