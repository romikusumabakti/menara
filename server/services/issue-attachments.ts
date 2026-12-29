import { and, eq, ne } from "drizzle-orm";
import {
  type AccessScope,
  accessScopeFromSession,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { issueKeyOf } from "@/lib/activity-names";
import { viaActivityData } from "@/lib/activity-via";
import {
  ExtractionLimitError,
  extractUploadText,
} from "@/lib/assistant/file-text";
import { redactSecretLines } from "@/lib/assistant/secret-filter";
import { claimedKind, uploadLimit } from "@/lib/assistant/upload-types";
import { db } from "@/lib/db";
import { issueAttachments, issueJiraAttachments } from "@/lib/db/schema";
import {
  JiraAttachmentUnavailable,
  mirroredAttachmentBytes,
} from "@/lib/jira/attachment-bytes";
import { AttachmentTooLargeError, JiraError } from "@/lib/jira/client";
import { deleteObject, getObjectBytes } from "@/lib/storage";
import { uuidSchema } from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";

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
  /** The comment the file was posted with; null for a file of the issue. */
  commentId: string | null;
};

/** Attachments on an issue from both sources, newest first. Upload happens via the API route. */
export async function listIssueAttachments(
  issueId: string
): Promise<IssueAttachmentRow[]> {
  return listIssueAttachmentsFor(await accessScopeFromSession(), issueId);
}

/** listIssueAttachments for a scope (the session's, or an agent's). */
export async function listIssueAttachmentsFor(
  scope: AccessScope,
  issueId: string
): Promise<IssueAttachmentRow[]> {
  await requireProjectPermissionIn(scope, { issueId }, { project: ["read"] });
  try {
    const [uploads, mirrored] = await Promise.all([
      db
        .select({
          id: issueAttachments.id,
          filename: issueAttachments.filename,
          mime: issueAttachments.mime,
          sizeBytes: issueAttachments.sizeBytes,
          createdAt: issueAttachments.createdAt,
          commentId: issueAttachments.commentId,
          jiraAttachmentId: issueAttachments.jiraAttachmentId,
        })
        .from(issueAttachments)
        // A draft (uploaded while a comment is written) is not posted yet.
        .where(
          and(
            eq(issueAttachments.issueId, issueId),
            ne(issueAttachments.state, "draft")
          )
        ),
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
    // A file Menara uploaded to Jira with a comment is listed once, as ours.
    const pushed = new Set(
      uploads.flatMap((a) => (a.jiraAttachmentId ? [a.jiraAttachmentId] : []))
    );
    const rows: IssueAttachmentRow[] = [
      ...uploads.map((a) => ({
        id: a.id,
        filename: a.filename,
        mime: a.mime,
        sizeBytes: a.sizeBytes,
        createdAt: a.createdAt,
        source: "menara" as const,
        href: `/api/issues/attachments/${a.id}`,
        commentId: a.commentId,
      })),
      ...mirrored
        .filter((a) => !pushed.has(a.jiraAttachmentId))
        .map((a) => ({
          id: a.id,
          source: "jira" as const,
          filename: a.filename,
          mime: a.mime,
          sizeBytes: a.sizeBytes,
          createdAt: a.jiraCreatedAt ?? a.createdAt,
          // `issue` pins the row: Jira ids are only unique per Jira site.
          href: `/api/issues/jira-attachments/${a.jiraAttachmentId}/content?issue=${issueId}`,
          commentId: null,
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
  // Signed-in callers only (the session's scope) before the lookup, which
  // reveals whether the id exists.
  return deleteIssueAttachmentFor(await accessScopeFromSession(), id);
}

/**
 * deleteIssueAttachment for a scope (the session's, or an agent's).
 * `expected` is the issue and file name an agent's call names (what its
 * approval showed): an attachment that is not that one is not found and
 * nothing is deleted.
 */
export async function deleteIssueAttachmentFor(
  scope: AccessScope,
  id: string,
  via?: WriteVia,
  expected?: { issueId: string; filename: string }
): Promise<{ success: boolean; message?: string }> {
  // A non-uuid id is "not found" rather than a Postgres error.
  if (!uuidSchema.safeParse(id).success) {
    return { success: false, message: "Not found" };
  }
  const row = await db.query.issueAttachments.findFirst({
    where: { id },
    columns: {
      storageKey: true,
      issueId: true,
      filename: true,
      commentId: true,
    },
  });
  if (!row) return { success: false, message: "Not found" };
  if (
    expected &&
    (row.issueId !== expected.issueId || row.filename !== expected.filename)
  ) {
    return { success: false, message: "Not found" };
  }
  await requireProjectPermissionIn(
    scope,
    { issueId: row.issueId },
    { issue: ["write"] }
  );
  // A comment's file goes with the comment (edit it out, or delete it).
  if (row.commentId) {
    const t = await getServerTranslator("actionErrors");
    throw new CodedHTTPException(
      409,
      "attachmentInComment",
      t("attachmentInComment"),
      { commentId: row.commentId }
    );
  }
  try {
    // Best-effort object delete — if it fails we still drop the row so the UI
    // doesn't keep showing a broken attachment; the orphan can be swept later.
    await deleteObject(row.storageKey);
  } catch (error) {
    console.error(`Failed to delete attachment object for ${id}:`, error);
  }
  await db.delete(issueAttachments).where(eq(issueAttachments.id, id));
  await recordActivity({
    actorId: scope.userId,
    action: "issue.attachmentDeleted",
    entityType: "issue",
    entityId: row.issueId,
    data: {
      key: await issueKeyOf(row.issueId),
      filename: row.filename,
      attachmentId: id,
      ...viaActivityData(via),
    },
  });
  return { success: true };
}

export type AttachmentText = {
  filename: string;
  mime: string;
  source: "menara" | "jira";
  /** The file's text, lines holding credentials redacted. */
  text: string;
  truncated: boolean;
};

const attachmentNotFound = (attachmentId: string) =>
  new CodedHTTPException(404, "attachmentNotFound", "Attachment not found", {
    attachmentId,
  });

/**
 * One attachment of an issue as text, for a scope that can read the issue
 * (an agent's; the UI downloads the file): an upload from storage, or a
 * mirrored Jira attachment from its copy or its project's link. PDF, Word,
 * XLSX and text files are read as read_upload reads them (bounded, lines
 * holding credentials redacted); images and other files are refused, coded.
 */
export async function readIssueAttachmentTextFor(
  scope: AccessScope,
  issueId: string,
  attachmentId: string
): Promise<AttachmentText> {
  const { projectId } = await requireProjectPermissionIn(
    scope,
    { issueId },
    { project: ["read"] }
  );
  if (!uuidSchema.safeParse(attachmentId).success) {
    throw attachmentNotFound(attachmentId);
  }
  const file = await attachmentFile(issueId, attachmentId);
  const kind = claimedKind(file.filename);
  if (!kind || kind === "image") {
    throw new CodedHTTPException(
      422,
      "attachmentNotText",
      `${file.filename} cannot be read as text; PDF, Word, XLSX and text files can.`,
      { filename: file.filename }
    );
  }
  const bytes = await file.bytes(uploadLimit(kind), projectId);
  let extracted: { text: string; truncated: boolean };
  try {
    extracted = await extractUploadText(bytes, kind);
  } catch (error) {
    throw new CodedHTTPException(
      422,
      "attachmentUnreadable",
      `${file.filename} could not be read as ${kind}.`,
      {
        filename: file.filename,
        reason:
          error instanceof ExtractionLimitError ? "tooComplex" : "invalid",
      }
    );
  }
  return {
    filename: file.filename,
    mime: file.mime,
    source: file.source,
    text: redactSecretLines(extracted.text).text,
    truncated: extracted.truncated,
  };
}

type AttachmentFile = {
  filename: string;
  mime: string;
  source: "menara" | "jira";
  bytes(maxBytes: number, projectId: string): Promise<Uint8Array>;
};

/** The upload or mirrored Jira attachment `attachmentId` of the issue. */
async function attachmentFile(
  issueId: string,
  attachmentId: string
): Promise<AttachmentFile> {
  const [upload] = await db
    .select({
      issueId: issueAttachments.issueId,
      filename: issueAttachments.filename,
      mime: issueAttachments.mime,
      storageKey: issueAttachments.storageKey,
    })
    .from(issueAttachments)
    .where(eq(issueAttachments.id, attachmentId))
    .limit(1);
  if (upload) {
    if (upload.issueId !== issueId) throw attachmentNotFound(attachmentId);
    return {
      filename: upload.filename,
      mime: upload.mime,
      source: "menara",
      bytes: async (maxBytes) => {
        try {
          return await getObjectBytes(upload.storageKey, maxBytes);
        } catch (error) {
          console.error(
            `Failed to read attachment ${attachmentId}:`,
            error instanceof Error ? error.name : "unknown error"
          );
          throw new CodedHTTPException(
            502,
            "attachmentUnavailable",
            "The attachment could not be read from storage, or is too large."
          );
        }
      },
    };
  }
  const [mirrored] = await db
    .select({
      issueId: issueJiraAttachments.issueId,
      jiraAttachmentId: issueJiraAttachments.jiraAttachmentId,
      filename: issueJiraAttachments.filename,
      mime: issueJiraAttachments.mime,
      storageKey: issueJiraAttachments.storageKey,
    })
    .from(issueJiraAttachments)
    .where(eq(issueJiraAttachments.id, attachmentId))
    .limit(1);
  if (!mirrored || mirrored.issueId !== issueId) {
    throw attachmentNotFound(attachmentId);
  }
  return {
    filename: mirrored.filename,
    mime: mirrored.mime,
    source: "jira",
    bytes: (maxBytes, projectId) =>
      jiraAttachmentBytes({ ...mirrored, projectId }, maxBytes),
  };
}

/** A mirrored attachment's bytes, from Menara's copy or else from Jira. */
async function jiraAttachmentBytes(
  row: Parameters<typeof mirroredAttachmentBytes>[0],
  maxBytes: number
): Promise<Uint8Array> {
  try {
    return await mirroredAttachmentBytes(row, { maxBytes });
  } catch (error) {
    if (error instanceof JiraError && error.status === 404) {
      throw attachmentNotFound(row.jiraAttachmentId);
    }
    if (
      !(
        error instanceof AttachmentTooLargeError ||
        error instanceof JiraAttachmentUnavailable
      )
    ) {
      // Name only: the error text can carry request details.
      console.error(
        `Failed to read Jira attachment ${row.jiraAttachmentId}:`,
        error instanceof Error ? error.name : "unknown error"
      );
    }
    throw new CodedHTTPException(
      502,
      "attachmentUnavailable",
      row.storageKey
        ? "The attachment could not be read from storage, or is too large."
        : "The attachment could not be loaded from Jira, or is too large."
    );
  }
}
