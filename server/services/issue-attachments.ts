import { eq } from "drizzle-orm";
import { recordActivity } from "@/lib/activity";
import { issueKeyOf } from "@/lib/activity-names";
import { requireSession } from "@/lib/auth-session";
import { requireProjectPermission } from "@/lib/authz";
import { db } from "@/lib/db";
import { issueAttachments, issueJiraAttachments } from "@/lib/db/schema";
import { deleteObject } from "@/lib/storage";
import { uuidSchema } from "@/lib/validation";

export type IssueAttachmentRow = {
  id: string;
  /** "menara" rows are uploads (deletable); "jira" rows are mirrored, read-only. */
  source: "menara" | "jira";
  filename: string;
  mime: string;
  sizeBytes: number;
  createdAt: Date;
  /** Where the bytes are served from (a session-gated route for both sources). */
  href: string;
};

/** Attachments on an issue from both sources, newest first. Upload happens via the API route. */
export async function listIssueAttachments(
  issueId: string
): Promise<IssueAttachmentRow[]> {
  await requireProjectPermission({ issueId }, { project: ["read"] });
  try {
    const [uploads, mirrored] = await Promise.all([
      db
        .select({
          id: issueAttachments.id,
          filename: issueAttachments.filename,
          mime: issueAttachments.mime,
          sizeBytes: issueAttachments.sizeBytes,
          createdAt: issueAttachments.createdAt,
        })
        .from(issueAttachments)
        .where(eq(issueAttachments.issueId, issueId)),
      db
        .select({
          id: issueJiraAttachments.id,
          jiraAttachmentId: issueJiraAttachments.jiraAttachmentId,
          filename: issueJiraAttachments.filename,
          mime: issueJiraAttachments.mime,
          sizeBytes: issueJiraAttachments.sizeBytes,
          jiraCreatedAt: issueJiraAttachments.jiraCreatedAt,
          createdAt: issueJiraAttachments.createdAt,
        })
        .from(issueJiraAttachments)
        .where(eq(issueJiraAttachments.issueId, issueId)),
    ]);
    const rows: IssueAttachmentRow[] = [
      ...uploads.map((a) => ({
        ...a,
        source: "menara" as const,
        href: `/api/issues/attachments/${a.id}`,
      })),
      ...mirrored.map((a) => ({
        id: a.id,
        source: "jira" as const,
        filename: a.filename,
        mime: a.mime,
        sizeBytes: a.sizeBytes,
        createdAt: a.jiraCreatedAt ?? a.createdAt,
        // `issue` pins the row: Jira ids are only unique per Jira site.
        href: `/api/issues/jira-attachments/${a.jiraAttachmentId}/content?issue=${issueId}`,
      })),
    ];
    return rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  } catch (error) {
    console.error("Failed to list issue attachments:", error);
    return [];
  }
}

/**
 * The activity row of an upload (the route stores the object and the row
 * first). The filename and size are shown; never the storage key or bytes.
 */
export async function recordIssueAttachmentUploaded(input: {
  actorId: string;
  issueId: string;
  attachmentId: string;
  filename: string;
  mime: string;
  sizeBytes: number;
}): Promise<void> {
  await recordActivity({
    actorId: input.actorId,
    action: "issue.attachmentUploaded",
    entityType: "issue",
    entityId: input.issueId,
    data: {
      key: await issueKeyOf(input.issueId),
      filename: input.filename,
      mime: input.mime,
      sizeBytes: input.sizeBytes,
      attachmentId: input.attachmentId,
    },
  });
}

export async function deleteIssueAttachment(
  id: string
): Promise<{ success: boolean; message?: string }> {
  // Signed-in callers only before the lookup, which reveals whether the id
  // exists; a non-uuid id is "not found" rather than a Postgres error.
  await requireSession();
  if (!uuidSchema.safeParse(id).success) {
    return { success: false, message: "Not found" };
  }
  const row = await db.query.issueAttachments.findFirst({
    where: { id },
    columns: { storageKey: true, issueId: true, filename: true },
  });
  if (!row) return { success: false, message: "Not found" };
  const { session } = await requireProjectPermission(
    { issueId: row.issueId },
    { issue: ["write"] }
  );
  try {
    // Best-effort object delete — if it fails we still drop the row so the UI
    // doesn't keep showing a broken attachment; the orphan can be swept later.
    await deleteObject(row.storageKey);
  } catch (error) {
    console.error(`Failed to delete attachment object for ${id}:`, error);
  }
  await db.delete(issueAttachments).where(eq(issueAttachments.id, id));
  await recordActivity({
    actorId: session.user.id,
    action: "issue.attachmentDeleted",
    entityType: "issue",
    entityId: row.issueId,
    data: {
      key: await issueKeyOf(row.issueId),
      filename: row.filename,
      attachmentId: id,
    },
  });
  return { success: true };
}
