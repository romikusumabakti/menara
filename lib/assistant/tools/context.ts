import { db } from "@/lib/db";
import type { Issue } from "@/lib/db/schema";
import {
  JiraAttachmentUnavailable,
  mirroredAttachmentBytes,
} from "@/lib/jira/attachment-bytes";
import { AttachmentTooLargeError, JiraError } from "@/lib/jira/client";
import {
  HL_START,
  HL_STOP,
  type KnowledgeViewer,
  loadDocumentBySlug,
  searchShownDocuments,
} from "@/lib/knowledge";
import { type AttachmentRef, JIRA_KEY_PATTERN } from "../attachment-refs";
import {
  attachmentFormat,
  type ImageMediaType,
  isPdf,
  MAX_IMAGE_BYTES,
  MAX_PDF_BYTES,
  sniffImage,
} from "../attachment-text";
import { ExtractionLimitError, readWorkbookText } from "../file-text";
import {
  containsSecret,
  REDACTED_LINE,
  redactSecretLines,
} from "../secret-filter";
import type { AssistantViewer } from "../viewer";
import type { ToolMeta, ToolResult } from "./code";

/**
 * Context tools: Menara-mirrored Jira issues, their attachments as Menara
 * mirrored them, and the knowledge base. Every lookup is scoped to the asking
 * user's visibility (AssistantViewer); an issue the user cannot see is "not
 * found" and causes no storage read and no Jira call. Jira is only asked for
 * the bytes of a file Menara has no copy of.
 */

export const MAX_DESCRIPTION_BYTES = 32 * 1024;
export const MAX_COMMENT_BYTES = 8 * 1024;
export const MAX_COMMENTS = 100;
export const MAX_KNOWLEDGE_BYTES = 64 * 1024;
/** Largest workbook (any file but an image or a PDF) read. */
const MAX_WORKBOOK_BYTES = 20 * 1024 * 1024;

function fail(error: string, meta: ToolMeta = {}): ToolResult<never> {
  return { ok: false, error, meta };
}

/** Cut `text` to at most `maxBytes` UTF-8 bytes, on a character boundary. */
export function capBytes(
  text: string,
  maxBytes: number
): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  // TextDecoder drops a split trailing sequence instead of emitting U+FFFD.
  const cut = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, maxBytes))
    .replace(/�$/, "");
  return { text: cut, truncated: true };
}

export function normalizeJiraKey(raw: string): string | null {
  const key = raw.trim().toUpperCase();
  return JIRA_KEY_PATTERN.test(key) ? key : null;
}

export type VisibleIssue = { issue: Issue };

/**
 * Menara issue mirrored from Jira `key`, if its project is visible to the
 * viewer. Only issues Menara stores are reachable: the service account sees
 * the whole Jira site, so a key Menara does not mirror for a visible project
 * is never fetched.
 */
export async function visibleIssueByKey(
  viewer: AssistantViewer,
  rawKey: string
): Promise<VisibleIssue | null> {
  const key = normalizeJiraKey(rawKey);
  if (!key) return null;
  if (viewer.projectIds !== "all" && viewer.projectIds.length === 0) {
    return null;
  }
  const issue = await db.query.issues.findFirst({
    where:
      viewer.projectIds === "all"
        ? { jiraKey: key }
        : { jiraKey: key, projectId: { in: viewer.projectIds } },
    orderBy: { jiraSyncedAt: "desc" },
  });
  return issue ? { issue } : null;
}

function jiraFailure(error: unknown): string {
  if (error instanceof JiraAttachmentUnavailable) return error.message;
  if (error instanceof AttachmentTooLargeError) {
    return "attachment is too large to read";
  }
  if (error instanceof JiraError) {
    return error.status > 0
      ? `Jira request failed (HTTP ${error.status})`
      : "Jira request failed (network error)";
  }
  throw error;
}

export type IssueAttachment = {
  id: string;
  filename: string;
  mime: string;
  sizeBytes: number;
};

type IssueFile = IssueAttachment & { storageKey: string | null };

/**
 * The files Jira has on an issue, from Menara's own rows, newest first: the
 * mirrored ones and the comment files Menara uploaded to Jira, which the sync
 * does not mirror back. Ids are Jira's attachment ids.
 */
async function issueFiles(issueId: string): Promise<IssueFile[]> {
  const columns = {
    jiraAttachmentId: true,
    filename: true,
    mime: true,
    sizeBytes: true,
    storageKey: true,
    createdAt: true,
  } as const;
  const [mirrored, uploads] = await Promise.all([
    db.query.issueJiraAttachments.findMany({
      where: { issueId },
      columns: { ...columns, jiraCreatedAt: true },
    }),
    db.query.issueAttachments.findMany({
      where: {
        issueId,
        state: "attached",
        jiraAttachmentId: { isNotNull: true },
      },
      columns,
    }),
  ]);
  // By id: a sync that ran while an upload was sent may have mirrored it too,
  // and then the upload, whose bytes are always here, wins.
  const files = new Map<string, IssueFile & { created: Date }>();
  for (const a of [
    ...mirrored.map((m) => ({
      ...m,
      createdAt: m.jiraCreatedAt ?? m.createdAt,
    })),
    ...uploads,
  ]) {
    if (!a.jiraAttachmentId) continue;
    files.set(a.jiraAttachmentId, {
      id: a.jiraAttachmentId,
      filename: a.filename,
      mime: a.mime,
      sizeBytes: a.sizeBytes,
      storageKey: a.storageKey,
      created: a.createdAt,
    });
  }
  return [...files.values()].sort(
    (a, b) => b.created.getTime() - a.created.getTime()
  );
}

/**
 * The attachments of a visible issue (from visibleIssueByKey), whatever the
 * state of its project's Jira link. Shared by get_issue and the API's
 * attachment tick list, so both list the same files.
 */
export async function listIssueAttachments(
  visible: VisibleIssue
): Promise<IssueAttachment[]> {
  const files = await issueFiles(visible.issue.id);
  return files.map(({ id, filename, mime, sizeBytes }) => ({
    id,
    filename,
    mime,
    sizeBytes,
  }));
}

export type AttachmentContent =
  | { kind: "document"; mediaType: "application/pdf"; base64: string }
  | { kind: "image"; mediaType: ImageMediaType; base64: string }
  | { kind: "text"; text: string };

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    "base64"
  );
}

/**
 * Read one attachment the user ticked on this message. The (issue key,
 * attachment id) pair must be one of the ticked pairs, and the tick list
 * alone is not trusted: the attachment must also be on an issue the viewer
 * can see. Reading a workbook ends on `signal`.
 */
export async function readAttachmentTool(
  viewer: AssistantViewer,
  tickedAttachments: readonly AttachmentRef[],
  input: { issueKey: string; attachmentId: string },
  signal?: AbortSignal
): Promise<ToolResult<AttachmentContent>> {
  const attachmentId = input.attachmentId.trim();
  const issueKey = normalizeJiraKey(input.issueKey);
  const ticked = tickedAttachments.some(
    (a) => a.issueKey === issueKey && a.attachmentId === attachmentId
  );
  if (!ticked) {
    return fail(
      `attachment ${attachmentId} on ${input.issueKey.trim()} was not selected by the user for this message; ask them to tick it`
    );
  }
  const visible = await visibleIssueByKey(viewer, input.issueKey);
  if (!visible) return fail(`issue ${input.issueKey.trim()} not found`);
  const key = visible.issue.jiraKey ?? input.issueKey.trim().toUpperCase();
  const meta: ToolMeta = { issueKeys: [key] };

  const files = await issueFiles(visible.issue.id);
  const found = files.find((a) => a.id === attachmentId);
  if (!found)
    return fail(`attachment ${attachmentId} not found on ${key}`, meta);

  const format = attachmentFormat({
    mimeType: found.mime,
    filename: found.filename,
  });
  if (format === "unsupported") {
    return fail(
      `format not supported in v1 (${found.filename}); PDF, PNG, JPEG, GIF, WebP and XLSX can be read`,
      meta
    );
  }
  const limit =
    format === "image"
      ? MAX_IMAGE_BYTES
      : format === "pdf"
        ? MAX_PDF_BYTES
        : MAX_WORKBOOK_BYTES;
  if (found.sizeBytes > limit)
    return fail("attachment is too large to read", meta);

  let bytes: Uint8Array;
  try {
    bytes = await mirroredAttachmentBytes(
      {
        jiraAttachmentId: found.id,
        storageKey: found.storageKey,
        projectId: visible.issue.projectId,
      },
      { maxBytes: limit }
    );
  } catch (error) {
    if (found.storageKey) {
      // Name only: the error text can carry the storage key.
      console.error(
        `Failed to read attachment ${attachmentId} on ${key}:`,
        error instanceof Error ? error.name : "unknown error"
      );
      return fail(
        "the attachment could not be read from storage, or is too large",
        meta
      );
    }
    return fail(jiraFailure(error), meta);
  }
  const readMeta: ToolMeta = { ...meta, attachmentIds: [attachmentId] };

  if (format === "pdf") {
    if (!isPdf(bytes)) return fail("attachment is not a valid PDF", meta);
    return {
      ok: true,
      data: {
        kind: "document",
        mediaType: "application/pdf",
        base64: base64(bytes),
      },
      meta: readMeta,
    };
  }
  if (format === "image") {
    const mediaType = sniffImage(bytes);
    if (!mediaType) return fail("attachment is not a readable image", meta);
    return {
      ok: true,
      data: { kind: "image", mediaType, base64: base64(bytes) },
      meta: readMeta,
    };
  }

  let text: string;
  try {
    ({ text } = await readWorkbookText(bytes, undefined, { signal }));
  } catch (error) {
    if (error instanceof ExtractionLimitError) {
      return fail(
        "the attachment is too large or too complex to read; ask the user for a smaller file or the part that matters",
        meta
      );
    }
    return fail("attachment is not a readable XLSX workbook", meta);
  }
  if (containsSecret(text, "config")) {
    return fail("attachment withheld: contains credentials", meta);
  }
  return {
    ok: true,
    data: { kind: "text", text: `# ${found.filename}\n\n${text}` },
    meta: readMeta,
  };
}

// The knowledge rules (collection visibility by org role, drafts) for the
// asking user, built from their AccessScope since the worker has no session.
function knowledgeViewer(viewer: AssistantViewer): KnowledgeViewer {
  return {
    userId: viewer.userId,
    role: viewer.orgRole,
    canManage: viewer.canManageKnowledge,
  };
}

export type KnowledgeHit = { slug: string; title: string; snippet: string };

export async function searchKnowledgeTool(
  viewer: AssistantViewer,
  query: string
): Promise<ToolResult<{ hits: KnowledgeHit[] }>> {
  if (!query.trim()) return fail("query must not be empty");
  const hits = await searchShownDocuments(query, knowledgeViewer(viewer), {
    hide: (markdown) => redactSecretLines(markdown).text,
    mark: REDACTED_LINE,
  });
  let withheld = 0;
  const data = {
    hits: hits.map((h) => {
      const quoted = h.snippet.replaceAll(HL_START, "").replaceAll(HL_STOP, "");
      // Secrets are gone already. What looks like one only now that the lines
      // are one goes as well.
      const snippet = redactSecretLines(quoted);
      withheld += snippet.redacted || quoted.split(REDACTED_LINE).length - 1;
      return { slug: h.slug, title: h.title, snippet: snippet.text };
    }),
  };
  const docSlugs = hits.map((h) => h.slug);
  return {
    ok: true,
    data,
    meta: withheld > 0 ? { docSlugs, withheld } : { docSlugs },
  };
}

/**
 * The text read_knowledge shows for a stored document: secret lines redacted,
 * then cut at MAX_KNOWLEDGE_BYTES. The one path for the view and for
 * knowledgeViewHidden, so they cannot disagree.
 */
function knowledgeView(content: string): {
  text: string;
  truncated: boolean;
  redacted: number;
} {
  const redacted = redactSecretLines(content);
  const body = capBytes(redacted.text, MAX_KNOWLEDGE_BYTES);
  return {
    text: body.text,
    truncated: body.truncated,
    redacted: redacted.redacted,
  };
}

/**
 * What read_knowledge withholds from this stored content: the redacted secret
 * lines (and key blocks) and whether the tail is cut. An agent must not edit
 * by text replacement when anything is withheld: a match against hidden text
 * could rewrite a redacted line so the filter no longer hides its secret, and
 * whether a quote matches would reveal the hidden text piece by piece.
 */
export function knowledgeViewHidden(content: string): {
  redactedLines: number;
  truncated: boolean;
} {
  const view = knowledgeView(content);
  return { redactedLines: view.redacted, truncated: view.truncated };
}

export async function readKnowledgeTool(
  viewer: AssistantViewer,
  slug: string
): Promise<
  ToolResult<{
    slug: string;
    title: string;
    collection: string | null;
    markdown: string;
    truncated: boolean;
    version: number;
  }>
> {
  const doc = await loadDocumentBySlug(slug.trim(), knowledgeViewer(viewer));
  if (!doc) return fail(`knowledge document ${slug.trim()} not found`);
  const body = knowledgeView(doc.content);
  return {
    ok: true,
    data: {
      slug: doc.slug,
      title: redactSecretLines(doc.title).text,
      collection: doc.collection?.name ?? null,
      markdown: body.text,
      truncated: body.truncated,
      version: doc.version,
    },
    meta:
      body.redacted > 0
        ? { docSlugs: [doc.slug], withheld: body.redacted }
        : { docSlugs: [doc.slug] },
  };
}
