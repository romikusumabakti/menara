import { asc, eq } from "drizzle-orm";
import {
  type AccessScope,
  accessScopeFromSession,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { requireSession } from "@/lib/auth-session";
import { db } from "@/lib/db";
import { issueLabels, type Label, labels } from "@/lib/db/schema";
import { issueKey } from "@/lib/issue-key";
import { labelsValue, recordIssueEvents } from "@/server/services/issue-events";

/** All workspace labels, name-ordered — for chips and the label filter/picker. */
export async function listLabels(): Promise<Label[]> {
  await requireSession();
  return listAllLabels();
}

/** listLabels for a scope (an agent's): the labels are the workspace's. */
export async function listLabelsFor(_scope: AccessScope): Promise<Label[]> {
  return listAllLabels();
}

async function listAllLabels(): Promise<Label[]> {
  try {
    return await db.select().from(labels).orderBy(asc(labels.name));
  } catch (error) {
    console.error("Failed to list labels:", error);
    return [];
  }
}

/** Replace an issue's label set with `labelIds` (transactional). */
export async function setIssueLabels(
  issueId: string,
  labelIds: string[]
): Promise<{ success: boolean }> {
  return setIssueLabelsFor(await accessScopeFromSession(), issueId, labelIds);
}

/**
 * setIssueLabels for a scope (the session's, or an MCP token's). Records
 * `issue.labelsChanged`, naming the client when an MCP tool made the change.
 */
export async function setIssueLabelsFor(
  scope: AccessScope,
  issueId: string,
  labelIds: string[],
  via?: WriteVia
): Promise<{ success: boolean }> {
  await requireProjectPermissionIn(scope, { issueId }, { issue: ["write"] });
  try {
    await db.transaction(async (tx) => {
      const previous = await tx
        .select({ labelId: issueLabels.labelId })
        .from(issueLabels)
        .where(eq(issueLabels.issueId, issueId));
      await tx.delete(issueLabels).where(eq(issueLabels.issueId, issueId));
      if (labelIds.length > 0) {
        await tx
          .insert(issueLabels)
          .values(labelIds.map((labelId) => ({ issueId, labelId })));
      }
      // Stored as sorted label ids, resolved to names on read.
      const from = labelsValue(previous.map((p) => p.labelId));
      const to = labelsValue(labelIds);
      if (from !== to) {
        await recordIssueEvents(
          tx,
          issueId,
          scope.userId,
          [{ field: "labels", from, to }],
          "menara"
        );
      }
    });
  } catch (error) {
    console.error("Failed to set issue labels:", error);
    return { success: false };
  }
  const issue = await db.query.issues.findFirst({
    where: { id: issueId },
    columns: { number: true, jiraKey: true },
    with: { project: { columns: { key: true } } },
  });
  if (issue?.project) {
    await recordActivity({
      actorId: scope.userId,
      action: "issue.labelsChanged",
      entityType: "issue",
      entityId: issueId,
      data: {
        key: issueKey({
          projectKey: issue.project.key,
          number: issue.number,
          jiraKey: issue.jiraKey,
        }),
        ...viaActivityData(via),
      },
    });
  }
  return { success: true };
}
