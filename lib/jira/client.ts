import type { z } from "zod";
import {
  ISSUE_FIELDS,
  type JiraAttachmentMeta,
  type JiraChangelogEntry,
  type JiraComment,
  type JiraCreateMetaField,
  type JiraIssue,
  jiraAccountListSchema,
  jiraAccountSchema,
  jiraAttachmentSchema,
  jiraChangelogPageSchema,
  jiraCommentPageSchema,
  jiraCommentSchema,
  jiraCreatedIssueSchema,
  jiraCreateMetaFieldsSchema,
  jiraCreateMetaIssueTypesSchema,
  jiraIssueAttachmentsSchema,
  jiraIssueChangelogSchema,
  jiraIssueSchema,
  jiraMyselfSchema,
  jiraProjectSchema,
  jiraProjectStatusesSchema,
  jiraSearchPageSchema,
  jiraTransitionsSchema,
} from "./types";

/**
 * Minimal Jira REST client.
 *
 * Covers both deployments behind one interface: Cloud speaks API v3 (ADF rich
 * text, token-cursor search) and Data Center speaks v2 (wiki markup, offset
 * search). The differences are confined to `apiBase`, the auth header, and
 * `searchIssues` — everything above this file is deployment-agnostic.
 *
 * Credentials arrive already decrypted. Nothing here reads the database or
 * `process.env`: the caller (a server action or a job handler) loads the
 * connection row and decrypts the token, so a token never lands in a queue
 * payload.
 */

export type JiraCredentials = {
  baseUrl: string;
  flavor: "cloud" | "datacenter";
  /** Cloud only — the Basic-auth username paired with the API token. */
  email: string | null;
  /** Decrypted API token (Cloud) or personal access token (Data Center). */
  token: string;
};

/** A failed Jira call, carrying the HTTP status so callers can branch on it. */
export class JiraError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, message?: string) {
    super(message ?? `Jira request failed (${status}): ${truncate(body, 300)}`);
    this.name = "JiraError";
    this.status = status;
    this.body = body;
  }

  /** 401/403 — bad credentials or missing scope. Retrying will not help. */
  get isAuth(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** Strip a trailing slash so path joins never produce `//`. */
export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

/** A download larger than the caller's cap; nothing past the cap is buffered. */
export class AttachmentTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`Attachment exceeds ${maxBytes} bytes`);
    this.name = "AttachmentTooLargeError";
  }
}

/** Default and hard ceiling for `downloadAttachment`. */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 5;

// The media file id in an attachment content redirect (`…/file/<uuid>/…`).
const MEDIA_FILE_ID =
  /\/file\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?]|$)/i;

const MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 30_000;
// Jira caps page size at 100 for both search and comments.
const PAGE_SIZE = 100;
// A thread longer than this many comment pages is mirrored only in part.
const MAX_COMMENT_PAGES = 50;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * How long to wait before retry `attempt` (1-based). Honors Jira's
 * `Retry-After` (seconds) when present — it is authoritative during a 429 —
 * and otherwise backs off exponentially with jitter so several concurrent
 * syncs against one site don't re-collide in lockstep.
 */
function retryDelayMs(attempt: number, retryAfter: string | null): number {
  const seconds = retryAfter ? Number.parseInt(retryAfter, 10) : Number.NaN;
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 60_000);
  }
  return 2 ** attempt * 500 + Math.floor(Math.random() * 250);
}

/** Buffer a response body, aborting as soon as it passes `maxBytes`. */
async function readCapped(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new AttachmentTooLargeError(maxBytes);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * When a failed call is sent again. `transient`: on 429, 5xx, network errors
 * and timeouts, for reads and idempotent writes. `rate-limit`: on 429 only
 * (Jira processed nothing), for writes a repeat would duplicate, such as
 * creating an issue: a 5xx or a timeout may come after Jira committed it.
 */
export type RetryPolicy = "transient" | "rate-limit";

export class JiraClient {
  /** The site URL without a trailing slash, for links back into Jira. */
  readonly baseUrl: string;
  readonly flavor: "cloud" | "datacenter";
  private readonly authHeader: string;

  constructor(credentials: JiraCredentials) {
    this.baseUrl = normalizeBaseUrl(credentials.baseUrl);
    this.flavor = credentials.flavor;
    this.authHeader =
      credentials.flavor === "cloud"
        ? `Basic ${Buffer.from(
            `${credentials.email ?? ""}:${credentials.token}`
          ).toString("base64")}`
        : `Bearer ${credentials.token}`;
  }

  /** `/rest/api/3` on Cloud, `/rest/api/2` on Data Center. */
  private get apiBase(): string {
    return this.flavor === "cloud" ? "/rest/api/3" : "/rest/api/2";
  }

  /**
   * One authenticated call, retried per `retry` (default `transient`: 429,
   * 5xx, network errors and timeouts). The response is parsed with `schema`
   * so malformed payloads fail here rather than three layers deep in the
   * mapper.
   */
  private async request<S extends z.ZodType>(
    path: string,
    options: {
      method?: "GET" | "POST" | "PUT" | "DELETE";
      body?: unknown;
      /** A multipart body (an attachment upload), sent instead of `body`. */
      form?: FormData;
      query?: Record<string, string | number | undefined>;
      schema: S;
      retry?: RetryPolicy;
      /** A deadline for the whole call, retries included. */
      timeoutMs?: number;
    }
  ): Promise<z.infer<S>> {
    const policy = options.retry ?? "transient";
    const deadline =
      options.timeoutMs === undefined
        ? undefined
        : AbortSignal.timeout(options.timeoutMs);
    const deadlineAt =
      options.timeoutMs === undefined
        ? undefined
        : Date.now() + options.timeoutMs;
    // Under a deadline, a retry whose wait (a Retry-After can ask for a
    // minute) would end past it is not attempted: the call fails now.
    const retryAfter = async (delayMs: number, error: JiraError) => {
      if (deadlineAt !== undefined && Date.now() + delayMs >= deadlineAt) {
        throw error;
      }
      await sleep(delayMs);
    };
    const url = new URL(`${this.baseUrl}${this.apiBase}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    let lastError: JiraError | undefined;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let response: Response;
      try {
        response = await fetch(url, {
          method: options.method ?? "GET",
          headers: {
            Authorization: this.authHeader,
            Accept: "application/json",
            ...(options.body ? { "Content-Type": "application/json" } : {}),
            // Jira refuses a multipart POST without it (XSRF check); fetch
            // sets the multipart Content-Type with its boundary itself.
            ...(options.form ? { "X-Atlassian-Token": "no-check" } : {}),
          },
          body:
            options.form ??
            (options.body ? JSON.stringify(options.body) : undefined),
          signal: deadline
            ? AbortSignal.any([
                AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                deadline,
              ])
            : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          cache: "no-store",
        });
      } catch (error) {
        // Network error / timeout. Treated like a 5xx: worth one more try.
        lastError = new JiraError(
          0,
          error instanceof Error ? error.message : String(error),
          `Jira request failed: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        // The request may have reached Jira: only a policy that allows a
        // repeat retries it.
        if (
          policy !== "transient" ||
          attempt === MAX_ATTEMPTS ||
          deadline?.aborted
        ) {
          throw lastError;
        }
        await retryAfter(retryDelayMs(attempt, null), lastError);
        continue;
      }

      if (response.ok) {
        // 204 on transitions/assignee — no body to parse.
        if (response.status === 204) return options.schema.parse({});
        const text = await response.text();
        return options.schema.parse(text.length > 0 ? JSON.parse(text) : {});
      }

      const body = await response.text().catch(() => "");
      lastError = new JiraError(response.status, body);
      const retryable =
        response.status === 429 ||
        (policy === "transient" && response.status >= 500);
      if (!retryable || attempt === MAX_ATTEMPTS || deadline?.aborted) {
        throw lastError;
      }
      await retryAfter(
        retryDelayMs(attempt, response.headers.get("Retry-After")),
        lastError
      );
    }
    // Unreachable: the loop either returns or throws.
    throw lastError ?? new JiraError(0, "", "Jira request failed");
  }

  /** Credential probe — also the source of "Connected as …" in the UI. */
  async getMyself() {
    return this.request("/myself", { schema: jiraMyselfSchema });
  }

  /**
   * The users whose name or email matches `email` (`GET /user/search`). On
   * Cloud a user's email is only present when their privacy setting shows
   * it, so a caller matching by email must treat a missing one as no match.
   */
  async findUsersByEmail(
    email: string
  ): Promise<
    Array<{ accountId: string; emailAddress?: string; active?: boolean }>
  > {
    const found = await this.request("/user/search", {
      query:
        this.flavor === "cloud"
          ? { query: email, maxResults: 10 }
          : { username: email, maxResults: 10 },
      schema: jiraAccountListSchema,
    });
    return found.flatMap((user) => {
      const accountId = user.accountId ?? user.name;
      if (!accountId) return [];
      return [
        {
          accountId,
          ...(user.emailAddress && { emailAddress: user.emailAddress }),
          ...(user.active !== undefined && { active: user.active }),
        },
      ];
    });
  }

  /**
   * One user by account id (`GET /user`; Data Center: by username). A
   * JiraError with status 404 means no such account.
   */
  async getUser(
    accountId: string
  ): Promise<{ accountId: string; displayName: string | null }> {
    const user = await this.request("/user", {
      query: this.flavor === "cloud" ? { accountId } : { username: accountId },
      schema: jiraAccountSchema,
    });
    return {
      accountId: user.accountId ?? user.name ?? accountId,
      displayName: user.displayName ?? null,
    };
  }

  /** Verify a project key exists and is visible to these credentials. */
  async getProject(key: string) {
    return this.request(`/project/${encodeURIComponent(key)}`, {
      schema: jiraProjectSchema,
    });
  }

  /**
   * Every status a project's workflows can produce, deduped by id (the same
   * status appears under each issue type that uses it), in order of first
   * appearance.
   */
  async getProjectStatuses(
    key: string
  ): Promise<{ id: string; name: string; category: string }[]> {
    const groups = await this.request(
      `/project/${encodeURIComponent(key)}/statuses`,
      { schema: jiraProjectStatusesSchema }
    );
    const byId = new Map<
      string,
      { id: string; name: string; category: string }
    >();
    for (const group of groups) {
      for (const s of group.statuses) {
        if (byId.has(s.id)) continue;
        byId.set(s.id, {
          id: s.id,
          name: s.name,
          category: s.statusCategory?.key ?? "new",
        });
      }
    }
    return [...byId.values()];
  }

  async getIssue(idOrKey: string): Promise<JiraIssue> {
    return this.request(`/issue/${encodeURIComponent(idOrKey)}`, {
      query: {
        fields: ISSUE_FIELDS.join(","),
        // The description's HTML says which attachment each media node shows.
        expand: this.flavor === "cloud" ? "renderedFields" : undefined,
      },
      schema: jiraIssueSchema,
    });
  }

  /**
   * Page through a JQL query, yielding one page at a time so the caller can
   * apply and commit incrementally instead of buffering a whole project.
   *
   * Cloud uses the token-cursor `/search/jql` endpoint (the offset-based
   * `/search` was retired); Data Center still uses offset paging. Both are
   * driven by the same `ORDER BY updated ASC` contract from lib/jira/sync.ts,
   * which is what makes a partial sweep resumable.
   */
  async *searchIssues(jql: string): AsyncGenerator<JiraIssue[]> {
    if (this.flavor === "cloud") {
      let nextPageToken: string | undefined;
      do {
        const page = await this.request("/search/jql", {
          method: "POST",
          body: {
            jql,
            fields: [...ISSUE_FIELDS],
            // A comma-separated string on this endpoint, not a list.
            expand: "renderedFields",
            maxResults: PAGE_SIZE,
            nextPageToken,
          },
          schema: jiraSearchPageSchema,
        });
        if (page.issues.length > 0) yield page.issues;
        nextPageToken = page.nextPageToken ?? undefined;
        // `isLast` is authoritative when present; otherwise an absent cursor
        // ends the walk.
        if (page.isLast === true) nextPageToken = undefined;
      } while (nextPageToken);
      return;
    }

    let startAt = 0;
    for (;;) {
      const page = await this.request("/search", {
        method: "POST",
        body: {
          jql,
          fields: [...ISSUE_FIELDS],
          maxResults: PAGE_SIZE,
          startAt,
        },
        schema: jiraSearchPageSchema,
      });
      if (page.issues.length === 0) return;
      yield page.issues;
      startAt += page.issues.length;
      if (page.total != null && startAt >= page.total) return;
    }
  }

  /**
   * Every comment on an issue, oldest first, each with its HTML rendering
   * (`renderedBody`, which maps the body's media to attachment ids). Pages by
   * `startAt` until Jira's `total` is reached or, with no `total`, a page
   * comes back shorter than the page size Jira applied (`maxResults` in the
   * response: Jira may cap the size we asked for).
   *
   * `complete` says whether the whole thread was read. The walk stops after
   * MAX_COMMENT_PAGES pages; the caller prunes local mirrors whose remote
   * counterpart is gone only on a complete listing, or a truncated one would
   * delete every comment past the window on every sweep.
   *
   * `total` is the largest `total` any page reported (absent when Jira sent
   * none). Offset paging skips a comment when an earlier one is deleted
   * mid-walk, so fewer comments than `total` means the listing has a hole.
   */
  async getComments(
    issueId: string
  ): Promise<{ comments: JiraComment[]; complete: boolean; total?: number }> {
    const comments: JiraComment[] = [];
    let startAt = 0;
    let total: number | undefined;
    for (let page = 0; page < MAX_COMMENT_PAGES; page++) {
      const result = await this.request(
        `/issue/${encodeURIComponent(issueId)}/comment`,
        {
          query: {
            startAt,
            maxResults: PAGE_SIZE,
            orderBy: "created",
            expand: "renderedBody",
          },
          schema: jiraCommentPageSchema,
        }
      );
      comments.push(...result.comments);
      startAt += result.comments.length;
      if (result.total != null) total = Math.max(total ?? 0, result.total);
      const done =
        result.comments.length === 0 ||
        (result.total != null
          ? startAt >= result.total
          : result.comments.length < (result.maxResults ?? PAGE_SIZE));
      if (done) return { comments, complete: true, total };
    }
    return { comments, complete: false, total };
  }

  /**
   * One page of an issue's changelog, oldest first, starting at `startAt`.
   *
   * Cloud pages `GET /issue/{id}/changelog` by offset (100 per page). Data
   * Center has no such endpoint in every supported version, so it reads the
   * histories inline with `GET /issue/{id}?expand=changelog`, which returns the
   * whole history in one answer: page 0 is everything and the last page.
   */
  async getChangelog(
    issueId: string,
    startAt: number
  ): Promise<{ values: JiraChangelogEntry[]; isLast: boolean }> {
    if (this.flavor === "datacenter") {
      if (startAt > 0) return { values: [], isLast: true };
      const issue = await this.request(
        `/issue/${encodeURIComponent(issueId)}`,
        {
          // Any one field: the answer is wanted for its changelog only.
          query: { expand: "changelog", fields: "summary" },
          schema: jiraIssueChangelogSchema,
        }
      );
      return { values: issue.changelog?.histories ?? [], isLast: true };
    }
    const page = await this.request(
      `/issue/${encodeURIComponent(issueId)}/changelog`,
      {
        query: { startAt, maxResults: PAGE_SIZE },
        schema: jiraChangelogPageSchema,
      }
    );
    const read = startAt + page.values.length;
    const isLast =
      page.values.length === 0 ||
      (page.isLast ??
        (page.total != null
          ? read >= page.total
          : page.values.length < (page.maxResults ?? PAGE_SIZE)));
    return { values: page.values, isLast };
  }

  /** The issue's attachment list (metadata only), from its `attachment` field. */
  async getAttachments(idOrKey: string): Promise<JiraAttachmentMeta[]> {
    const result = await this.request(`/issue/${encodeURIComponent(idOrKey)}`, {
      query: { fields: "attachment" },
      schema: jiraIssueAttachmentsSchema,
    });
    return (result.fields.attachment ?? []).map((a) => ({
      id: a.id,
      filename: a.filename,
      mimeType: a.mimeType ?? "application/octet-stream",
      sizeBytes: a.size ?? 0,
      created: a.created ?? null,
    }));
  }

  /**
   * Download one attachment's bytes, at most `maxBytes` (default and ceiling
   * 20 MiB). Cloud answers `/attachment/content/{id}` with a redirect to the
   * media host; redirects are followed by hand so the Authorization header is
   * only ever sent to the Jira site's own origin, never to another host.
   */
  async downloadAttachment(
    id: string,
    options: { maxBytes?: number } = {}
  ): Promise<{ mime: string; bytes: Uint8Array }> {
    const maxBytes = Math.min(
      options.maxBytes ?? MAX_ATTACHMENT_BYTES,
      MAX_ATTACHMENT_BYTES
    );
    const siteOrigin = new URL(this.baseUrl).origin;
    const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    let url = new URL(
      `${this.baseUrl}${this.apiBase}/attachment/content/${encodeURIComponent(id)}`
    );

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const sameOrigin = url.origin === siteOrigin;
      const response = await fetch(url, {
        method: "GET",
        headers: {
          Accept: "*/*",
          ...(sameOrigin ? { Authorization: this.authHeader } : {}),
        },
        redirect: "manual",
        signal,
        cache: "no-store",
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("Location");
        await response.body?.cancel();
        if (!location) {
          throw new JiraError(response.status, "", "Redirect without Location");
        }
        const next = new URL(location, url);
        if (next.protocol !== "https:" && next.protocol !== url.protocol) {
          throw new JiraError(
            response.status,
            "",
            "Refusing insecure redirect"
          );
        }
        url = next;
        continue;
      }

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new JiraError(response.status, body);
      }

      const declared = Number(response.headers.get("Content-Length"));
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel();
        throw new AttachmentTooLargeError(maxBytes);
      }
      const bytes = await readCapped(response, maxBytes);
      const mime =
        response.headers.get("Content-Type")?.split(";")[0]?.trim() ||
        "application/octet-stream";
      return { mime, bytes };
    }
    throw new JiraError(0, "", "Too many redirects");
  }

  // --- Write side (only reached when a link has pushEnabled) ---

  async updateIssueFields(
    idOrKey: string,
    fields: Record<string, unknown>
  ): Promise<void> {
    await this.request(`/issue/${encodeURIComponent(idOrKey)}`, {
      method: "PUT",
      body: { fields },
      schema: jiraIssueSchema.partial().loose(),
    });
  }

  async getTransitions(idOrKey: string) {
    const result = await this.request(
      `/issue/${encodeURIComponent(idOrKey)}/transitions`,
      { schema: jiraTransitionsSchema }
    );
    return result.transitions;
  }

  async transitionIssue(idOrKey: string, transitionId: string): Promise<void> {
    await this.request(`/issue/${encodeURIComponent(idOrKey)}/transitions`, {
      method: "POST",
      body: { transition: { id: transitionId } },
      schema: jiraTransitionsSchema.partial().loose(),
    });
  }

  /**
   * Reassign. `accountId` is Cloud's identifier and `name` is Data Center's;
   * passing `null` unassigns on both.
   */
  async assignIssue(idOrKey: string, account: string | null): Promise<void> {
    const body =
      this.flavor === "cloud" ? { accountId: account } : { name: account };
    await this.request(`/issue/${encodeURIComponent(idOrKey)}/assignee`, {
      method: "PUT",
      body,
      schema: jiraIssueSchema.partial().loose(),
    });
  }

  /**
   * Post a comment. `body` is already in the flavor's rich-text shape.
   * `parentId` (a root comment's id) posts it as a threaded reply: Jira
   * Cloud only, and undocumented, so callers send it only when told to.
   */
  async addComment(
    idOrKey: string,
    body: unknown,
    options: { parentId?: string } = {}
  ): Promise<JiraComment> {
    return this.request(`/issue/${encodeURIComponent(idOrKey)}/comment`, {
      method: "POST",
      body: options.parentId ? { body, parentId: options.parentId } : { body },
      schema: jiraCommentSchema,
    });
  }

  /** One comment of an issue, its body as Jira stores it now. */
  async getComment(issueId: string, commentId: string): Promise<JiraComment> {
    return this.request(
      `/issue/${encodeURIComponent(issueId)}/comment/${encodeURIComponent(commentId)}`,
      { schema: jiraCommentSchema }
    );
  }

  /**
   * Replace a comment's body (already in the flavor's rich-text shape). A
   * repeat writes the same body, so it is retried like a read. `timeoutMs`
   * bounds the whole call, retries included (a person is waiting on it).
   */
  async updateComment(
    issueId: string,
    commentId: string,
    body: unknown,
    options: { timeoutMs?: number } = {}
  ): Promise<void> {
    await this.request(
      `/issue/${encodeURIComponent(issueId)}/comment/${encodeURIComponent(commentId)}`,
      {
        method: "PUT",
        body: { body },
        schema: jiraCommentSchema.partial().loose(),
        timeoutMs: options.timeoutMs,
      }
    );
  }

  /**
   * Delete a comment. Retried like a read: a repeat after a delete that
   * landed answers 404, which the caller reads as gone. `timeoutMs` as for
   * updateComment.
   */
  async deleteComment(
    issueId: string,
    commentId: string,
    options: { timeoutMs?: number } = {}
  ): Promise<void> {
    await this.request(
      `/issue/${encodeURIComponent(issueId)}/comment/${encodeURIComponent(commentId)}`,
      {
        method: "DELETE",
        schema: jiraCommentSchema.partial().loose(),
        timeoutMs: options.timeoutMs,
      }
    );
  }

  /**
   * Upload one file to an issue (`POST /issue/{id}/attachments`, multipart).
   * Retried on 429 only: a repeat after a 5xx or a timeout could attach the
   * file twice. `timeoutMs` bounds the whole call.
   */
  async uploadAttachment(
    issueId: string,
    file: { name: string; bytes: Uint8Array; mime: string },
    options: { timeoutMs?: number } = {}
  ): Promise<{ id: string }> {
    const form = new FormData();
    form.append(
      "file",
      new Blob([file.bytes as BlobPart], { type: file.mime }),
      file.name
    );
    const created = await this.request(
      `/issue/${encodeURIComponent(issueId)}/attachments`,
      {
        method: "POST",
        form,
        schema: jiraAttachmentSchema.array().min(1),
        retry: "rate-limit",
        timeoutMs: options.timeoutMs,
      }
    );
    // `.min(1)` above: the first entry is there.
    return { id: (created[0] as { id: string }).id };
  }

  /**
   * Delete one attachment (`DELETE /attachment/{id}`). A JiraError with
   * status 404 means it is gone already.
   */
  async deleteAttachment(
    id: string,
    options: { timeoutMs?: number } = {}
  ): Promise<void> {
    await this.request(`/attachment/${encodeURIComponent(id)}`, {
      method: "DELETE",
      schema: jiraAttachmentSchema.partial().loose(),
      timeoutMs: options.timeoutMs,
    });
  }

  /**
   * The Media Services file id of an attachment, which an ADF `media` node
   * needs (Jira Cloud only; null on Data Center). Undocumented: read from the
   * redirect `GET /attachment/content/{id}` answers with, whose `Location`
   * is `…/file/<uuid>/binary…`. Null when there is no such redirect.
   */
  async getMediaId(attachmentId: string): Promise<string | null> {
    if (this.flavor !== "cloud") return null;
    const url = `${this.baseUrl}${this.apiBase}/attachment/content/${encodeURIComponent(attachmentId)}`;
    const response = await fetch(url, {
      method: "GET",
      headers: { Authorization: this.authHeader, Accept: "*/*" },
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      cache: "no-store",
    });
    await response.body?.cancel();
    if (response.status < 300 || response.status >= 400) {
      if (response.ok) return null;
      throw new JiraError(response.status, "");
    }
    const location = response.headers.get("Location") ?? "";
    return MEDIA_FILE_ID.exec(location)?.[1]?.toLowerCase() ?? null;
  }

  /**
   * Create an issue; `fields` are already in the flavor's shapes. Retried on
   * 429 only: any other failure may follow a committed create, and a repeat
   * would make a second issue.
   */
  async createIssue(
    fields: Record<string, unknown>
  ): Promise<{ id: string; key: string }> {
    const created = await this.request("/issue", {
      method: "POST",
      body: { fields },
      schema: jiraCreatedIssueSchema,
      retry: "rate-limit",
    });
    return { id: created.id, key: created.key };
  }

  /**
   * What creating an issue in `projectKey` takes: the issue type named
   * `issueTypeName` (case-insensitive), else "Task", else the first
   * non-subtask type, with the fields that type offers on the create screen.
   * Null when the project offers no issue type at all.
   */
  async getCreateMeta(
    projectKey: string,
    issueTypeName: string
  ): Promise<{
    issueType: { id: string; name: string };
    fields: JiraCreateMetaField[];
  } | null> {
    const base = `/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes`;
    const page = await this.request(base, {
      query: { maxResults: 200 },
      schema: jiraCreateMetaIssueTypesSchema,
    });
    const types = (page.issueTypes ?? page.values ?? []).filter(
      (t) => t.subtask !== true
    );
    const named = (name: string) =>
      types.find((t) => t.name.toLowerCase() === name.toLowerCase());
    const issueType = named(issueTypeName) ?? named("Task") ?? types[0];
    if (!issueType) return null;
    const fieldPage = await this.request(
      `${base}/${encodeURIComponent(issueType.id)}`,
      { query: { maxResults: 200 }, schema: jiraCreateMetaFieldsSchema }
    );
    return {
      issueType: { id: issueType.id, name: issueType.name },
      fields: fieldPage.fields ?? fieldPage.results ?? fieldPage.values ?? [],
    };
  }
}
