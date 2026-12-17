import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { accessScopeFromSession } from "@/lib/access-scope";
import { routeProjectGuard } from "@/lib/authz";
import { db } from "@/lib/db";
import { one } from "@/lib/db/one";
import {
  issueAttachments,
  issueJiraAttachments,
  issues,
} from "@/lib/db/schema";
import { isInlineImageMime, mimeEssence } from "@/lib/inline-image";
import {
  AttachmentTooLargeError,
  JiraClient,
  JiraError,
} from "@/lib/jira/client";
import { resolveLink } from "@/lib/jira/sync";
import { getObject, putObject } from "@/lib/storage";
import {
  ISSUE_ATTACHMENT_MAX_BYTES,
  issueIdSchema,
  uuidSchema,
} from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import { sessionRouter } from "@/server/router";
import { uploadDraftAttachmentFor } from "@/server/services/comment-attachments";
import {
  deleteIssueAttachment,
  listIssueAttachments,
  recordIssueAttachmentUploaded,
} from "@/server/services/issue-attachments";
import { json, query } from "@/server/validation";

export const issueAttachmentsRouter = sessionRouter()
  .get(
    "/list-issue-attachments",
    query(z.object({ issueId: uuidSchema })),
    async (c) =>
      c.json(await listIssueAttachments(c.req.valid("query").issueId))
  )
  .post(
    "/delete-issue-attachment",
    json(z.object({ id: uuidSchema })),
    async (c) => c.json(await deleteIssueAttachment(c.req.valid("json").id))
  );

// Keep only the basename and an allowlist of safe characters, cap length. The
// name is display-only (the object key is a server-generated uuid), but it lands
// in a Content-Disposition header on download, so anything outside word chars,
// dot, dash, and space is collapsed to `_` — no quotes/control chars to escape.
function sanitizeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "file";
  const clean = base.replace(/[^\w.\- ]+/g, "_").trim();
  return (clean || "file").slice(0, 255);
}

const JIRA_ATTACHMENT_ID = /^\d{1,20}$/;

/**
 * An RFC 9110 media type essence (`type/subtype`, token characters only). A
 * stored value that is anything else — Jira supplies it — would make the
 * response headers throw after the download, so it is served as
 * application/octet-stream instead.
 */
const MEDIA_TYPE = /^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/;

function jiraUnavailable(status: 502 | 503) {
  return new CodedHTTPException(
    status,
    "jira_unavailable",
    "Jira is not available right now."
  );
}

/**
 * The upload and download endpoints ported from app/api/issues/**. They keep
 * their paths (mounted at /api/issues) because rendered issue bodies and the
 * attachment list link to them; responses are byte-for-byte what the Next
 * handlers sent, except that a signed-out caller is stopped by the session
 * router (JSON 401) before any id check.
 */
export const issueAttachmentFilesRouter = sessionRouter()
  /**
   * Upload an attachment to an issue. Through-app so auth is enforced here and
   * the bucket stays private. Any file type is accepted (logs, screenshots,
   * PDFs) up to the size ceiling; bytes are stored as-is and served back as a
   * download. Multipart, so no JSON validator.
   */
  .post("/:id/attachments", async (c) => {
    const id = c.req.param("id");
    if (!issueIdSchema.safeParse(id).success) {
      return c.json({ error: "bad_request" }, 400);
    }

    // The guard resolves the issue's project, so an unknown issue is a 404 and
    // a bad id can't leave an orphaned object in the bucket.
    const guard = await routeProjectGuard(
      { issueId: id },
      { issue: ["write"] }
    );
    if (!guard.ok) return guard.response;
    const { session } = guard;

    const form = await c.req.raw.formData().catch(() => null);
    const file = form?.get("file");
    if (!(file instanceof File)) {
      return c.json({ error: "no_file" }, 400);
    }
    if (file.size > ISSUE_ATTACHMENT_MAX_BYTES) {
      return c.json({ error: "too_large" }, 413);
    }

    const bytes = Buffer.from(await file.arrayBuffer());
    const storageKey = `issues/${randomUUID()}`;
    const mime = file.type || "application/octet-stream";
    const filename = sanitizeFilename(file.name || "file");

    try {
      await putObject(storageKey, bytes, mime);
    } catch (error) {
      console.error("Issue attachment upload to storage failed:", error);
      return c.json({ error: "storage" }, 502);
    }

    const row = one(
      await db
        .insert(issueAttachments)
        .values({
          issueId: id,
          storageKey,
          filename,
          mime,
          sizeBytes: bytes.byteLength,
          uploadedById: session.user.id,
        })
        .returning({ id: issueAttachments.id }),
      "issue attachment"
    );

    await recordIssueAttachmentUploaded({
      actorId: session.user.id,
      issueId: id,
      attachmentId: row.id,
      filename,
      mime,
      sizeBytes: bytes.byteLength,
    });

    return c.json({ id: row.id, filename, sizeBytes: bytes.byteLength });
  })
  /**
   * Upload a file for a comment being written on the issue: stored as the
   * caller's draft until a comment names it (add-comment / update-comment
   * `attachmentIds`), swept after a day otherwise. Same size cap and types as
   * an issue upload; refusals are coded (attachmentTooLarge 413,
   * attachmentUploadFailed 502). Answers the route that serves it, for the
   * comment's Markdown.
   */
  .post("/:id/comment-attachments", async (c) => {
    const id = c.req.param("id");
    if (!issueIdSchema.safeParse(id).success) {
      return c.json({ error: "bad_request" }, 400);
    }
    const form = await c.req.raw.formData().catch(() => null);
    const file = form?.get("file");
    if (!(file instanceof File)) {
      return c.json({ error: "no_file" }, 400);
    }
    return c.json(
      await uploadDraftAttachmentFor(await accessScopeFromSession(), id, file)
    );
  })
  /**
   * Serve an issue attachment as a download. The row links here by stable id
   * (never a raw storage URL), so the bucket stays private and every read is
   * session-gated. Bytes are streamed as-is with `Content-Disposition:
   * attachment` so no file type can execute inline in the browser.
   */
  .get("/attachments/:id", async (c) => {
    const id = c.req.param("id");
    if (!issueIdSchema.safeParse(id).success) {
      return new Response("Bad request", { status: 400 });
    }

    const row = await db.query.issueAttachments.findFirst({
      where: { id },
      columns: { storageKey: true, filename: true, mime: true, issueId: true },
    });
    if (!row) return new Response("Not found", { status: 404 });
    const guard = await routeProjectGuard(
      { issueId: row.issueId },
      { project: ["read"] }
    );
    if (!guard.ok) return guard.response;

    let obj: Awaited<ReturnType<typeof getObject>>;
    try {
      obj = await getObject(row.storageKey);
    } catch (error) {
      console.error(`Failed to fetch issue attachment ${id}:`, error);
      return new Response("Storage error", { status: 502 });
    }

    // Both a plain (legacy client) and an RFC 5987 encoded filename so
    // non-ASCII names survive; the sanitizer already stripped quotes/control
    // chars.
    const encoded = encodeURIComponent(row.filename);
    return new Response(obj.body, {
      headers: {
        "Content-Type":
          row.mime || obj.contentType || "application/octet-stream",
        "Content-Disposition": `attachment; filename="${row.filename}"; filename*=UTF-8''${encoded}`,
        "Cache-Control": "private, max-age=31536000, immutable",
      },
    });
  })
  /**
   * Proxy a Jira attachment of a mirrored issue. Jira's own URLs need the
   * link's credentials, so the bytes come through here: the caller must be able
   * to read the issue (an invisible issue answers the same 404 as an unknown
   * id), the server downloads with the stored credentials, and the response is
   * locked down because the content is untrusted (sandboxed, never sniffed, and
   * only a non-SVG image can render inline).
   */
  .get("/jira-attachments/:jiraAttachmentId/content", async (c) => {
    const notFound = () => new Response("Not found", { status: 404 });
    const jiraAttachmentId = c.req.param("jiraAttachmentId");
    if (!JIRA_ATTACHMENT_ID.test(jiraAttachmentId)) return notFound();

    // Jira ids are unique per Jira site, not across links, so the same id can
    // sit on issues of different projects. `?issue=` (set by the attachment
    // list) names the issue; without it the newest row the caller can see wins,
    // in a fixed order.
    const issueParam = c.req.query("issue");
    if (issueParam !== undefined && !uuidSchema.safeParse(issueParam).success) {
      return notFound();
    }
    const found = await db
      .select({
        issueId: issueJiraAttachments.issueId,
        projectId: issues.projectId,
        filename: issueJiraAttachments.filename,
        mime: issueJiraAttachments.mime,
      })
      .from(issueJiraAttachments)
      .innerJoin(issues, eq(issues.id, issueJiraAttachments.issueId))
      .where(eq(issueJiraAttachments.jiraAttachmentId, jiraAttachmentId))
      .orderBy(
        sql`${issueJiraAttachments.jiraCreatedAt} desc nulls last`,
        issueJiraAttachments.id
      );
    const rows = issueParam
      ? found.filter((r) => r.issueId === issueParam)
      : found;
    let row: (typeof rows)[number] | undefined;
    for (const candidate of rows) {
      const guard = await routeProjectGuard(
        { issueId: candidate.issueId },
        { project: ["read"] }
      );
      if (guard.ok) {
        row = candidate;
        break;
      }
    }
    if (!row) return notFound();

    // Everything that can throw on stored (Jira-supplied) text happens before
    // the download.
    const stored = mimeEssence(row.mime);
    const essence = MEDIA_TYPE.test(stored)
      ? stored
      : "application/octet-stream";
    const inline = c.req.query("inline") === "1" && isInlineImageMime(essence);
    const plain = sanitizeFilename(row.filename);
    let encoded: string;
    try {
      encoded = encodeURIComponent(row.filename);
    } catch {
      // A lone surrogate cannot be percent-encoded.
      encoded = encodeURIComponent(plain);
    }
    encoded = encoded.replace(
      /['()*]/g,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
    );

    const resolved = await resolveLink(row.projectId);
    if (!resolved?.link.enabled) throw jiraUnavailable(503);

    let bytes: Uint8Array;
    try {
      ({ bytes } = await new JiraClient(
        resolved.credentials
      ).downloadAttachment(jiraAttachmentId));
    } catch (error) {
      if (error instanceof AttachmentTooLargeError) {
        throw new CodedHTTPException(
          413,
          "jira_attachment_too_large",
          "The attachment is too large to load through Menara."
        );
      }
      // Deleted in Jira since the last sync: the same answer as an unknown id.
      if (error instanceof JiraError && error.status === 404) return notFound();
      // Name only: Jira's error text can carry request details.
      console.error(
        `Jira attachment ${jiraAttachmentId} download failed:`,
        error instanceof Error ? error.name : "unknown error"
      );
      throw jiraUnavailable(502);
    }

    return new Response(bytes as BodyInit, {
      headers: {
        "Content-Type": essence,
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${plain}"; filename*=UTF-8''${encoded}`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, max-age=300",
        "Content-Security-Policy": "sandbox",
      },
    });
  });
