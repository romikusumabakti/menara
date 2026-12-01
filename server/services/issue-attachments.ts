import { eq } from "drizzle-orm";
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
    columns: { storageKey: true, issueId: true },
  });
  if (!row) return { success: false, message: "Not found" };
  await requireProjectPermission(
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
  return { success: true };
}
