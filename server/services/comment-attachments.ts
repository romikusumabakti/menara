import { randomUUID } from "node:crypto";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import {
  type AccessScope,
  requireProjectPermissionIn,
} from "@/lib/access-scope";
import { db } from "@/lib/db";
import { issueAttachments, issueComments } from "@/lib/db/schema";
import type { CommentFile } from "@/lib/jira/push";
import { deleteObject, putObject } from "@/lib/storage";
import { ISSUE_ATTACHMENT_MAX_BYTES } from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";

/**
 * Files in comments. A file pasted, dropped or attached while a comment is
 * written is uploaded at once as a draft of the issue (`state = 'draft'`, no
 * comment yet) and named in the comment's Markdown by its route
 * (`/api/issues/attachments/<id>`): an image as `![name](…)`, any other file
 * as a `[📎 name](…)` chip. Posting or saving the comment attaches the
 * drafts it names (`state = 'attached'`, `comment_id` set); drafts never
 * posted are swept after a day (deleteStaleDrafts). Same size cap and types
 * as an issue upload.
 */

/** Most files one comment write may attach. */
export const MAX_COMMENT_ATTACHMENTS = 20;

/** How long an unposted draft is kept. */
export const DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The route a stored attachment is served from (and named by in Markdown). */
export const attachmentHref = (id: string) => `/api/issues/attachments/${id}`;

const ATTACHMENT_HREF_ID =
  /\/api\/issues\/attachments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

/** The ids of the stored attachments a Markdown body links or shows. */
export function referencedAttachmentIds(markdown: string): Set<string> {
  return new Set(
    [...markdown.matchAll(ATTACHMENT_HREF_ID)].map((m) =>
      (m[1] ?? "").toLowerCase()
    )
  );
}

// Keep only the basename and an allowlist of safe characters, cap length (as
// for issue uploads: the name lands in a Content-Disposition header).
function sanitizeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "file";
  const clean = base.replace(/[^\w.\- ]+/g, "_").trim();
  return (clean || "file").slice(0, 255);
}

async function coded(
  status: 400 | 404 | 409 | 413 | 502,
  code: string
): Promise<never> {
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(status, code, t(code));
}

/**
 * Store a file for a comment being written on `issueId`, as a draft of the
 * scope's user. Needs issue write rights. More than 25 MB is refused
 * (413 attachmentTooLarge); a storage failure is 502 attachmentUploadFailed.
 */
export async function uploadDraftAttachmentFor(
  scope: AccessScope,
  issueId: string,
  file: File
): Promise<{ id: string; href: string; mime: string; filename: string }> {
  await requireProjectPermissionIn(scope, { issueId }, { issue: ["write"] });
  if (file.size > ISSUE_ATTACHMENT_MAX_BYTES) {
    return coded(413, "attachmentTooLarge");
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  const storageKey = `issues/${randomUUID()}`;
  const mime = file.type || "application/octet-stream";
  const filename = sanitizeFilename(file.name || "file");
  try {
    await putObject(storageKey, bytes, mime);
  } catch (error) {
    console.error(
      "Comment attachment upload to storage failed:",
      error instanceof Error ? error.name : "unknown error"
    );
    return coded(502, "attachmentUploadFailed");
  }
  const [row] = await db
    .insert(issueAttachments)
    .values({
      issueId,
      storageKey,
      filename,
      mime,
      sizeBytes: bytes.byteLength,
      uploadedById: scope.userId,
      state: "draft",
    })
    .returning({ id: issueAttachments.id });
  if (!row) throw new Error("comment attachment insert returned no row");
  return { id: row.id, href: attachmentHref(row.id), mime, filename };
}

const fileColumns = {
  id: issueAttachments.id,
  storageKey: issueAttachments.storageKey,
  filename: issueAttachments.filename,
  mime: issueAttachments.mime,
  sizeBytes: issueAttachments.sizeBytes,
  jiraAttachmentId: issueAttachments.jiraAttachmentId,
};

/**
 * The drafts `ids` names, each one `userId` uploaded on `issueId` and not
 * posted yet; any other id (someone else's, another issue's, attached, or
 * gone) refuses the whole write (400 commentAttachmentInvalid).
 */
export async function draftFiles(
  userId: string,
  issueId: string,
  ids: readonly string[]
): Promise<CommentFile[]> {
  const wanted = [...new Set(ids.map((id) => id.toLowerCase()))];
  if (wanted.length === 0) return [];
  if (wanted.length > MAX_COMMENT_ATTACHMENTS) {
    return coded(400, "commentAttachmentInvalid");
  }
  const rows = await db
    .select(fileColumns)
    .from(issueAttachments)
    .where(
      and(
        inArray(issueAttachments.id, wanted),
        eq(issueAttachments.state, "draft"),
        eq(issueAttachments.issueId, issueId),
        eq(issueAttachments.uploadedById, userId)
      )
    );
  if (rows.length !== wanted.length) {
    return coded(400, "commentAttachmentInvalid");
  }
  return rows;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Attach drafts to a comment inside the comment's write: only drafts its
 * author uploaded on its issue. Any id that is not one refuses (400
 * commentAttachmentInvalid), which rolls the write back.
 */
export async function attachDrafts(
  tx: Tx,
  commentId: string,
  ids: readonly string[]
): Promise<void> {
  const wanted = [...new Set(ids.map((id) => id.toLowerCase()))];
  if (wanted.length === 0) return;
  if (wanted.length > MAX_COMMENT_ATTACHMENTS) {
    return coded(400, "commentAttachmentInvalid");
  }
  const attached = await tx
    .update(issueAttachments)
    .set({ commentId, state: "attached" })
    .where(
      and(
        inArray(issueAttachments.id, wanted),
        eq(issueAttachments.state, "draft"),
        sql`(${issueAttachments.issueId}, ${issueAttachments.uploadedById}) = (select ${issueComments.issueId}, ${issueComments.authorId} from ${issueComments} where ${issueComments.id} = ${commentId})`
      )
    )
    .returning({ id: issueAttachments.id });
  if (attached.length !== wanted.length) {
    return coded(400, "commentAttachmentInvalid");
  }
}

/**
 * Delete the drafts older than a day before `now`, rows first, then their
 * objects (best-effort). Answers how many went.
 */
export async function deleteStaleDrafts(now: Date): Promise<number> {
  const gone = await db
    .delete(issueAttachments)
    .where(
      and(
        eq(issueAttachments.state, "draft"),
        lt(
          issueAttachments.createdAt,
          new Date(now.getTime() - DRAFT_MAX_AGE_MS)
        )
      )
    )
    .returning({ storageKey: issueAttachments.storageKey });
  await deleteStoredObjects(gone.map((row) => row.storageKey));
  if (gone.length > 0) {
    console.info(`[issues] pruned ${gone.length} unposted comment files`);
  }
  return gone.length;
}

/** Remove files from object storage, best-effort. */
export async function deleteStoredObjects(
  storageKeys: readonly string[]
): Promise<void> {
  for (const key of storageKeys) {
    try {
      await deleteObject(key);
    } catch (error) {
      // The row is gone either way; an orphaned object can be swept later.
      console.error(
        `Failed to delete comment attachment object ${key}:`,
        error instanceof Error ? error.name : "unknown error"
      );
    }
  }
}
