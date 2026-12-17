import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Editing and deleting a comment, the Jira half: the client's DELETE and the
// overall timeout of a comment write, how pushCommentEdit/pushCommentDelete
// turn Jira's answers into JiraWriteRefusedError codes, and the rights rule
// (commentWriteAccess). The database and the Jira client of the push half are
// stand-ins; the Postgres side is comment-edit-delete-scratch.test.ts.

const ADA = "0197f3a0-1b2c-7def-8000-00000000f102";
const BO = "0197f3a0-1b2c-7def-8000-00000000f103";

const state = vi.hoisted(() => ({
  // Rows the next `select … limit()` calls return, in order.
  selects: [] as unknown[][],
  calls: [] as { method: string; args: unknown[] }[],
  fail: null as null | (() => Error),
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => state.selects.shift() ?? [] }),
      }),
    }),
  },
  pgClient: vi.fn(),
}));
vi.mock("@/lib/instance-branding", () => ({
  getBranding: async () => ({ name: "Acme Cloud" }),
}));
vi.mock("@/lib/jira/accounts", () => ({
  loadAccountByUserId: async () => new Map(),
}));
vi.mock("@/lib/jira/sync", () => ({
  resolveLink: async () => ({
    link: { enabled: true, pushEnabled: true, mappingOverrides: null },
    connection: { flavor: "cloud" },
    credentials: {},
  }),
}));
vi.mock("@/lib/jira/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/jira/client")>();
  return {
    ...actual,
    JiraClient: class {
      async updateComment(...args: unknown[]) {
        state.calls.push({ method: "update", args });
        if (state.fail) throw state.fail();
      }
      async deleteComment(...args: unknown[]) {
        state.calls.push({ method: "delete", args });
        if (state.fail) throw state.fail();
      }
    },
  };
});

const { JiraError } = await import("@/lib/jira/client");
const { JiraClient: RealJiraClient } =
  await vi.importActual<typeof import("@/lib/jira/client")>(
    "@/lib/jira/client"
  );
const { pushCommentEdit, pushCommentDelete, JiraWriteRefusedError } =
  await import("@/lib/jira/push");
const { commentWriteAccess } = await import("@/server/services/issues");

const menaraComment = (values: Record<string, unknown> = {}) => ({
  id: "c1",
  issueId: "i1",
  authorId: ADA,
  body: "old",
  jiraCommentId: "19001",
  parentId: null,
  origin: "menara",
  deletedAt: null,
  ...values,
});
const linkedIssue = [{ jiraIssueId: "9001", projectId: "p1" }];

beforeEach(() => {
  state.selects = [];
  state.calls = [];
  state.fail = null;
});

describe("JiraClient comment writes", () => {
  const credentials = {
    baseUrl: "https://acme.example.com/",
    flavor: "cloud" as const,
    email: "bot@example.com",
    token: "token",
  };
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("deletes a comment with DELETE and reads the empty 204", async () => {
    const seen: { url: string; method?: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL, init?: RequestInit) => {
        seen.push({ url: String(url), method: init?.method });
        return new Response(null, { status: 204 });
      })
    );
    await new RealJiraClient(credentials).deleteComment("9001", "19001");
    expect(seen).toEqual([
      {
        url: "https://acme.example.com/rest/api/3/issue/9001/comment/19001",
        method: "DELETE",
      },
    ]);
  });

  it("fails at once when a Retry-After would outlast timeoutMs", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response("busy", { status: 429, headers: { "Retry-After": "30" } })
    );
    vi.stubGlobal("fetch", fetchMock);
    const started = Date.now();
    const error = await new RealJiraClient(credentials)
      .updateComment("9001", "19001", { type: "doc" }, { timeoutMs: 10_000 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JiraError);
    expect((error as InstanceType<typeof JiraError>).status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("gives up after timeoutMs in all, retries included", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(init.signal?.reason)
            );
          })
      )
    );
    const client = new RealJiraClient(credentials);
    const started = Date.now();
    const error = await client
      .updateComment("9001", "19001", { type: "doc" }, { timeoutMs: 50 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JiraError);
    expect((error as InstanceType<typeof JiraError>).status).toBe(0);
    expect(Date.now() - started).toBeLessThan(1_000);
    const deleted = await client
      .deleteComment("9001", "19001", { timeoutMs: 50 })
      .catch((e: unknown) => e);
    expect((deleted as InstanceType<typeof JiraError>).status).toBe(0);
  });
});

describe("pushCommentEdit", () => {
  it("puts the new body with the attribution line, within 10 s", async () => {
    state.selects = [[menaraComment()], linkedIssue, [{ name: "Ada" }]];
    await pushCommentEdit("c1", "new text");
    expect(state.calls).toHaveLength(1);
    const [issueId, commentId, body, options] = state.calls[0]?.args ?? [];
    expect([issueId, commentId, options]).toEqual([
      "9001",
      "19001",
      { timeoutMs: 10_000 },
    ]);
    const text = JSON.stringify(body);
    expect(text).toContain("Written by Ada via Acme Cloud");
    expect(text).toContain("new text");
  });

  it("puts a Jira-written comment's body as is", async () => {
    state.selects = [[menaraComment({ origin: "jira" })], linkedIssue];
    await pushCommentEdit("c1", "new text");
    expect(JSON.stringify(state.calls[0]?.args[2])).not.toContain("Written by");
  });

  it.each([
    [403, "jiraCommentRefused"],
    [404, "jiraCommentRefused"],
    [400, "jiraCommentRefused"],
    [0, "jiraUnavailable"],
    [429, "jiraUnavailable"],
    [503, "jiraUnavailable"],
  ])("Jira answering %i is %s", async (status, code) => {
    state.selects = [[menaraComment()], linkedIssue, [{ name: "Ada" }]];
    state.fail = () => new JiraError(status, "");
    const error = await pushCommentEdit("c1", "x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JiraWriteRefusedError);
    expect((error as InstanceType<typeof JiraWriteRefusedError>).code).toBe(
      code
    );
  });
});

describe("pushCommentDelete", () => {
  it("deletes the remote comment within 10 s", async () => {
    state.selects = [[menaraComment()], linkedIssue];
    await pushCommentDelete("c1");
    expect(state.calls).toEqual([
      { method: "delete", args: ["9001", "19001", { timeoutMs: 10_000 }] },
    ]);
  });

  it("takes a comment Jira no longer has (404) as deleted", async () => {
    state.selects = [[menaraComment()], linkedIssue];
    state.fail = () => new JiraError(404, "");
    await expect(pushCommentDelete("c1")).resolves.toBeUndefined();
  });

  it.each([
    [403, "jiraCommentRefused"],
    [0, "jiraUnavailable"],
    [500, "jiraUnavailable"],
  ])("Jira answering %i is %s", async (status, code) => {
    state.selects = [[menaraComment()], linkedIssue];
    state.fail = () => new JiraError(status, "");
    const error = await pushCommentDelete("c1").catch((e: unknown) => e);
    expect((error as InstanceType<typeof JiraWriteRefusedError>).code).toBe(
      code
    );
  });
});

describe("commentWriteAccess", () => {
  const scope = { userId: ADA } as never;
  const comment = (values: Record<string, unknown> = {}) => ({
    authorId: ADA,
    deletedAt: null as Date | null,
    jiraCommentId: null as string | null,
    jiraPushOn: true,
    ...values,
  });

  it("lets the author change their comment", () => {
    expect(commentWriteAccess(scope, comment())).toBe("ok");
    expect(commentWriteAccess(scope, comment({ jiraCommentId: "19001" }))).toBe(
      "ok"
    );
  });

  it("refuses everyone else, admins included", () => {
    expect(commentWriteAccess(scope, comment({ authorId: BO }))).toBe(
      "notAuthor"
    );
    expect(commentWriteAccess(scope, comment({ authorId: null }))).toBe(
      "notAuthor"
    );
  });

  it("refuses a comment in Jira while the link doesn't push", () => {
    expect(
      commentWriteAccess(
        scope,
        comment({ jiraCommentId: "19001", jiraPushOn: false })
      )
    ).toBe("pushDisabled");
    // Not in Jira: changed locally only.
    expect(commentWriteAccess(scope, comment({ jiraPushOn: false }))).toBe(
      "ok"
    );
  });

  it("refuses a deleted comment first", () => {
    expect(
      commentWriteAccess(
        scope,
        comment({ authorId: BO, deletedAt: new Date() })
      )
    ).toBe("deleted");
  });
});
