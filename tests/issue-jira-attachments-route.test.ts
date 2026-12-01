import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  visible: true,
  link: null as Record<string, unknown> | null,
  download: vi.fn(),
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
        innerJoin: () => ({ where: async () => [...state.rows] }),
      }),
    }),
  },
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
    expect(state.download).toHaveBeenCalledWith("10001");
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
    ]) {
      state.rows = [row({ mime, filename: "x.bin" })];
      const res = await app.request(`${PATH}?inline=1`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
      expect(res.headers.get("content-type")).toBe(mime);
      expect(res.headers.get("content-security-policy")).toBe("sandbox");
    }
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
});
