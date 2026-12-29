import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  visible: true,
  link: null as Record<string, unknown> | null,
  download: vi.fn(),
  getObjectBytes: vi.fn(),
  guard: vi.fn(),
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => ({ user: { id: "user-1" } })),
}));

vi.mock("@/lib/authz", () => ({
  routeProjectGuard: state.guard,
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({ orderBy: async () => [...state.rows] }),
        }),
      }),
    }),
  },
}));

vi.mock("@/lib/storage", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getObjectBytes: state.getObjectBytes,
}));

vi.mock("@/lib/jira/sync", () => ({
  resolveLink: vi.fn(async () => state.link),
}));

vi.mock("@/lib/jira/client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  JiraClient: class {
    downloadAttachment = state.download;
  },
}));

const { Hono } = await import("hono");
const { onError } = await import("@/server/errors");
const { issueAttachmentFilesRouter } = await import(
  "@/server/routes/issue-attachments"
);

const app = new Hono()
  .route("/api/issues", issueAttachmentFilesRouter)
  .onError(onError);
const PATH = "/api/issues/jira-attachments/10001/content";

function row(over: Record<string, unknown> = {}) {
  return {
    issueId: "issue-1",
    projectId: "project-1",
    jiraAttachmentId: "10001",
    storageKey: null,
    filename: "shot.png",
    mime: "image/png",
    ...over,
  };
}

beforeEach(() => {
  state.rows = [row()];
  state.link = { link: { enabled: true }, credentials: { token: "t" } };
  state.download.mockReset();
  state.download.mockResolvedValue({
    mime: "application/octet-stream",
    bytes: new Uint8Array([1, 2, 3]),
  });
  state.getObjectBytes.mockReset();
  state.getObjectBytes.mockResolvedValue(new Uint8Array([7, 8, 9]));
  state.guard.mockReset();
  state.guard.mockResolvedValue({ ok: true });
});

describe("jira attachment proxy", () => {
  it("streams a visible attachment with safe headers", async () => {
    const res = await app.request(`${PATH}?inline=1`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-disposition")).toBe(
      `inline; filename="shot.png"; filename*=UTF-8''shot.png`
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("private, max-age=300");
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([1, 2, 3]);
    expect(state.download).toHaveBeenCalledWith("10001", {
      maxBytes: 25 * 1024 * 1024,
    });
    expect(state.getObjectBytes).not.toHaveBeenCalled();
    expect(state.guard).toHaveBeenCalledWith(
      { issueId: "issue-1" },
      { project: ["read"] }
    );
  });

  it("is an attachment download without inline=1", async () => {
    const res = await app.request(PATH);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
  });

  it("answers 404 for an attachment of an invisible issue", async () => {
    state.guard.mockResolvedValue({
      ok: false,
      response: Response.json({ error: "Forbidden" }, { status: 403 }),
    });
    const hidden = await app.request(PATH);
    state.rows = [];
    const unknown = await app.request(PATH);
    expect(hidden.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await hidden.text()).toBe(await unknown.text());
    expect(state.download).not.toHaveBeenCalled();
  });

  it("answers 404 for a non-numeric id without a lookup", async () => {
    const res = await app.request("/api/issues/jira-attachments/abc/content");
    expect(res.status).toBe(404);
    expect(state.guard).not.toHaveBeenCalled();
  });

  it("never serves html or svg inline", async () => {
    for (const mime of [
      "text/html",
      "image/svg+xml",
      "application/pdf",
      "text/plain",
      "image/svg+xml; charset=utf-8",
      "Image/SVG+XML",
      "image/svg+xml ",
    ]) {
      state.rows = [row({ mime, filename: "x.bin" })];
      const res = await app.request(`${PATH}?inline=1`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
      expect(res.headers.get("content-type")).toBe(
        mime.split(";")[0]?.trim().toLowerCase()
      );
      expect(res.headers.get("content-security-policy")).toBe("sandbox");
    }
  });

  it("serves a raster image with parameters inline as its essence", async () => {
    state.rows = [row({ mime: "Image/PNG; charset=binary" })];
    const res = await app.request(`${PATH}?inline=1`);
    expect(res.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(res.headers.get("content-type")).toBe("image/png");
  });

  it("selects the row of the issue named by ?issue=", async () => {
    const A = "0197f3a0-1b2c-7def-8000-0123456789a1";
    const B = "0197f3a0-1b2c-7def-8000-0123456789a2";
    state.rows = [
      row({ issueId: A, filename: "first.png" }),
      row({ issueId: B, filename: "second.png" }),
    ];
    const picked = await app.request(`${PATH}?issue=${B}`);
    expect(picked.headers.get("content-disposition")).toContain("second.png");
    expect(state.guard).toHaveBeenCalledWith(
      { issueId: B },
      { project: ["read"] }
    );
    const first = await app.request(PATH);
    expect(first.headers.get("content-disposition")).toContain("first.png");
  });

  it("answers 404 for an invalid or foreign ?issue=", async () => {
    const OTHER = "0197f3a0-1b2c-7def-8000-0123456789ff";
    expect((await app.request(`${PATH}?issue=nope`)).status).toBe(404);
    expect((await app.request(`${PATH}?issue=${OTHER}`)).status).toBe(404);
    expect(state.download).not.toHaveBeenCalled();
  });

  it("falls back to the sanitized name for a lone-surrogate filename", async () => {
    state.rows = [row({ filename: "bad\ud800name.png" })];
    const res = await app.request(PATH);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
  });

  it("escapes reserved characters in the RFC 5987 name", async () => {
    state.rows = [row({ filename: "a'(b)*.png" })];
    const res = await app.request(PATH);
    expect(res.headers.get("content-disposition")).toContain(
      "filename*=UTF-8''a%27%28b%29%2A.png"
    );
  });

  it("answers jira_unavailable when Jira fails", async () => {
    state.download.mockRejectedValue(new Error("secret upstream body"));
    const res = await app.request(PATH);
    expect(res.status).toBe(502);
    const body = await res.text();
    expect(JSON.parse(body).code).toBe("jira_unavailable");
    expect(body).not.toContain("secret");
  });

  it("answers 503 jira_unavailable when the link is missing or disabled", async () => {
    state.link = null;
    const missing = await app.request(PATH);
    expect(missing.status).toBe(503);
    expect((await missing.json()).code).toBe("jira_unavailable");

    state.link = { link: { enabled: false }, credentials: {} };
    const disabled = await app.request(PATH);
    expect(disabled.status).toBe(503);
    expect(state.download).not.toHaveBeenCalled();
  });

  it("answers 413 jira_attachment_too_large over the size cap", async () => {
    const { AttachmentTooLargeError } = await import("@/lib/jira/client");
    state.download.mockRejectedValue(new AttachmentTooLargeError(20));
    const res = await app.request(PATH);
    expect(res.status).toBe(413);
    expect((await res.json()).code).toBe("jira_attachment_too_large");
  });

  it("answers the plain 404 when Jira no longer has the attachment", async () => {
    const { JiraError } = await import("@/lib/jira/client");
    state.download.mockRejectedValue(new JiraError(404, "gone"));
    const gone = await app.request(PATH);
    state.rows = [];
    const unknown = await app.request(PATH);
    expect(gone.status).toBe(404);
    expect(await gone.text()).toBe(await unknown.text());
  });

  it("falls back to octet-stream for a stored mime that is no media type", async () => {
    for (const mime of [
      "image/p\u0100ng",
      "image/png\u0001",
      "text/ html",
      "png",
    ]) {
      state.rows = [row({ mime })];
      const res = await app.request(`${PATH}?inline=1`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
    }
  });
});

describe("a copied jira attachment", () => {
  const COPY = "issues/0197f3a0-1b2c-7def-8000-0123456789c1";
  const HEADERS = [
    "content-type",
    "content-disposition",
    "x-content-type-options",
    "cache-control",
    "content-security-policy",
  ];
  const headersOf = (res: Response) =>
    HEADERS.map((name) => [name, res.headers.get(name)]);

  it("serves a copied file from storage with sync off", async () => {
    for (const [mime, query] of [
      ["Image/PNG; charset=binary", "?inline=1"],
      ["image/svg+xml", "?inline=1"],
      ["text/ html", ""],
    ] as const) {
      state.link = { link: { enabled: true }, credentials: {} };
      state.rows = [row({ mime })];
      const proxied = await app.request(`${PATH}${query}`);
      state.download.mockClear();

      state.link = { link: { enabled: false }, credentials: {} };
      state.rows = [row({ mime, storageKey: COPY })];
      const res = await app.request(`${PATH}${query}`);
      expect(res.status).toBe(200);
      expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([7, 8, 9]);
      expect(headersOf(res)).toEqual(headersOf(proxied));
      expect(headersOf(res).every(([, value]) => value)).toBe(true);
      expect(state.getObjectBytes).toHaveBeenLastCalledWith(
        COPY,
        25 * 1024 * 1024
      );
      expect(state.download).not.toHaveBeenCalled();
    }
  });

  it("serves a copied file when the project is unlinked", async () => {
    state.link = null;
    state.rows = [row({ storageKey: COPY })];
    const res = await app.request(PATH);
    expect(res.status).toBe(200);
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([7, 8, 9]);
  });

  it("still answers 503 for a file without a copy when sync is off", async () => {
    state.link = { link: { enabled: false }, credentials: {} };
    const res = await app.request(PATH);
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("jira_unavailable");
    expect(state.getObjectBytes).not.toHaveBeenCalled();
  });

  it("answers 502 when a copied file cannot be read from storage, without asking Jira", async () => {
    state.rows = [row({ storageKey: COPY })];
    state.getObjectBytes.mockRejectedValue(new Error(`no such key ${COPY}`));
    const res = await app.request(PATH);
    expect(res.status).toBe(502);
    const body = await res.text();
    // Not a jira_ code: the page would blame Jira for it.
    expect(JSON.parse(body).code).toBe("attachmentUnavailable");
    expect(body).not.toContain(COPY);
    expect(state.download).not.toHaveBeenCalled();
  });

  it("answers 404 for a copied file of an invisible issue, without reading storage", async () => {
    state.rows = [row({ storageKey: COPY })];
    state.guard.mockResolvedValue({
      ok: false,
      response: Response.json({ error: "Forbidden" }, { status: 403 }),
    });
    const hidden = await app.request(PATH);
    state.rows = [];
    const unknown = await app.request(PATH);
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).toBe(await unknown.text());
    expect([...hidden.headers]).toEqual([...unknown.headers]);
    expect(state.getObjectBytes).not.toHaveBeenCalled();
    expect(state.download).not.toHaveBeenCalled();
  });
});
