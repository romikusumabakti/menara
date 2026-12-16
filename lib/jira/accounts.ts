import { isNotNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { jiraConnections, users } from "@/lib/db/schema";
import { decryptSecret } from "@/lib/secrets";
import { JiraClient, JiraError } from "./client";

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

/**
 * Whether `accountId` names an account on the instance's Jira: `found` when
 * any connection knows it, `notConnected` without a connection, `unknown`
 * when every connection answers 404, `checkFailed` when none could tell
 * (network, auth).
 */
export async function verifyJiraAccount(
  accountId: string
): Promise<"found" | "notConnected" | "unknown" | "checkFailed"> {
  const connections = await db.select().from(jiraConnections);
  if (connections.length === 0) return "notConnected";
  let failed = false;
  for (const connection of connections) {
    try {
      const client = new JiraClient({
        baseUrl: connection.baseUrl,
        flavor: connection.flavor,
        email: connection.email,
        token: decryptSecret(connection.apiToken),
      });
      await client.getUser(accountId);
      return "found";
    } catch (error) {
      if (error instanceof JiraError && error.status === 404) continue;
      console.error(
        "Jira account check failed:",
        error instanceof Error ? error.message : error
      );
      failed = true;
    }
  }
  return failed ? "checkFailed" : "unknown";
}
