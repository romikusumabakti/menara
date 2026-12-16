import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LockedDraft } from "@/lib/assistant/draft-store";

// createJiraIssueFromDraft against a mocked Jira Cloud (fetch) and mocked
// stores: the push switch, the create payload, the local mirror and the link.

const PROJECT = "0197f3a0-1b2c-7def-8000-00000000a001";
const ACTOR = "0197f3a0-1b2c-7def-8000-00000000f001";
const DRAFT = "0197f3a0-1b2c-7def-8000-00000000d001";

const state = vi.hoisted(() => ({
  draft: null as LockedDraft | null,
  link: null as null | {
    enabled: boolean;
    pushEnabled: boolean;
  },
  inserted: [] as Array<{ projectId: string; values: Record<string, unknown> }>,
  linked: [] as Array<{ draftId: string; issueId: string }>,
  activity: [] as Array<Record<string, unknown>>,
  // Menara user id → Jira account id (users linked to Jira).
  accounts: new Map<string, string>(),
  // A mirror the webhook sync already stored, by Jira issue id.
  synced: null as null | { id: string; number: number },
  // What the next insert does instead of succeeding.
  insertError: null as unknown,
  claimed: [] as string[],
  unlinked: null as null | {
    jiraIssueId: string;
    jiraKey: string;
    projectId: string | null;
  },
  recordedUnlinked: [] as Array<{
    jiraIssueId: string;
    jiraKey: string;
    projectId: string;
  }>,
}));

vi.mock("@/lib/db", () => ({
  db: { transaction: async (fn: (tx: unknown) => unknown) => fn({ tx: true }) },
}));

vi.mock("@/lib/instance-branding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instance-branding")>()),
  getBranding: vi.fn(async () => ({ name: "Acme Cloud" })),
}));

vi.mock("@/lib/assistant/draft-store", () => ({
  lockDraft: vi.fn(async () => state.draft),
  linkDraftIssue: vi.fn(
    async (_tx: unknown, draftId: string, issueId: string) => {
      state.linked.push({ draftId, issueId });
    }
  ),
  loadCreateContext: vi.fn(async () => ({
    actorName: "Widya",
    projectKey: "KMEM",
  })),
  findIssueByJiraId: vi.fn(async () => state.synced),
  claimIssueCreator: vi.fn(async (_tx: unknown, issueId: string) => {
    state.claimed.push(issueId);
  }),
  findUnlinkedRemote: vi.fn(async () => state.unlinked),
  recordUnlinkedRemote: vi.fn(
    async (
      _draftId: string,
      _actorId: string,
      remote: { jiraIssueId: string; jiraKey: string; projectId: string }
    ) => {
      state.recordedUnlinked.push(remote);
    }
  ),
}));

vi.mock("@/lib/issue-number", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/issue-number")>()),
  insertIssueWithNextNumber: vi.fn(
    async (
      _tx: unknown,
      projectId: string,
      values: Record<string, unknown>
    ) => {
      if (state.insertError) {
        const error = state.insertError;
        state.insertError = null;
        throw error;
      }
      state.inserted.push({ projectId, values });
      return { id: "issue-1", number: 43 };
    }
  ),
}));

vi.mock("@/lib/jira/sync", async (importOriginal) => ({
  mapRemoteFields: (await importOriginal<typeof import("@/lib/jira/sync")>())
    .mapRemoteFields,
  resolveRemoteUser: vi.fn(async (actor: { accountId?: string } | null) =>
    actor?.accountId === "acc-wulan" ? "user-wulan" : null
  ),
  resolveLink: vi.fn(async () =>
    state.link
      ? {
          link: {
            ...state.link,
            jiraProjectKey: "KST",
            mappingOverrides: null,
          },
          connection: { flavor: "cloud" },
          credentials: {
            baseUrl: "https://acme.atlassian.net",
            flavor: "cloud",
            email: "bot@example.com",
            token: "token",
          },
        }
      : null
  ),
}));

vi.mock("@/lib/jira/accounts", () => ({
  loadAccountByUserId: vi.fn(async () => state.accounts),
}));

vi.mock("@/lib/activity", () => ({
  recordActivity: vi.fn(async (row: Record<string, unknown>) => {
    state.activity.push(row);
  }),
}));

const {
  createJiraIssueFromDraft,
  JiraCreateError,
  jiraDescription,
  JIRA_DESCRIPTION_BUDGET,
} = await import("@/lib/jira/create");
const { JiraClient, JiraError } = await import("@/lib/jira/client");

const ISSUE_TYPES = {
  issueTypes: [
    { id: "10001", name: "Task", subtask: false },
    { id: "10002", name: "Story", subtask: false },
    { id: "10003", name: "Sub-task", subtask: true },
  ],
  maxResults: 50,
  startAt: 0,
  total: 3,
};

const BASE_FIELDS = [
  {
    fieldId: "summary",
    key: "summary",
    name: "Summary",
    required: true,
    schema: { type: "string", system: "summary" },
    operations: ["set"],
  },
  {
    fieldId: "description",
    key: "description",
    name: "Description",
    required: false,
    schema: { type: "string", system: "description" },
    operations: ["set"],
  },
];

type Call = { url: string; method: string; body: unknown };

function mockJira(
  options: {
    fields?: unknown[];
    types?: unknown;
    getIssueFails?: boolean;
    /** What the create POST answers: a status, or a network failure. */
    post?: number | "network";
    issueFields?: Record<string, unknown>;
  } = {}
) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";
      calls.push({
        url: url.pathname,
        method,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      const path = url.pathname;
      if (path === "/rest/api/3/issue/createmeta/KST/issuetypes") {
        return Response.json(options.types ?? ISSUE_TYPES);
      }
      if (path.startsWith("/rest/api/3/issue/createmeta/KST/issuetypes/")) {
        return Response.json({ fields: options.fields ?? BASE_FIELDS });
      }
      if (path === "/rest/api/3/issue" && method === "POST") {
        if (options.post === "network") throw new TypeError("fetch failed");
        if (options.post && options.post !== 201) {
          return new Response('{"errors":{"customfield_1":"required"}}', {
            status: options.post,
          });
        }
        return Response.json(
          { id: "20001", key: "KST-901", self: "x" },
          { status: 201 }
        );
      }
      if (path === "/rest/api/3/issue/20001") {
        if (options.getIssueFails) return new Response("nope", { status: 404 });
        return Response.json({
          id: "20001",
          key: "KST-901",
          fields: {
            updated: "2026-11-16T23:30:00.000+0700",
            ...options.issueFields,
          },
        });
      }
      return new Response("unexpected", { status: 500 });
    })
  );
  return calls;
}

function jiraDraft(content: Record<string, unknown> = {}): LockedDraft {
  return {
    id: DRAFT,
    kind: "jira",
    projectId: PROJECT,
    issueId: null,
    content: {
      summary: "Iuran tambahan dibulatkan ke atas",
      issueType: "Story",
      description: "Saat ini dibulatkan ke bawah (IuranService.java:42).",
      acceptanceCriteria: [
        "Dibulatkan ke atas",
        "Perlu konfirmasi BA: iuran awal",
      ],
      ...content,
    },
  };
}

/** The `fields` of the create request (the third Jira call). */
function postedFields(calls: Call[]): Record<string, unknown> {
  const body = calls[2]?.body as
    | { fields?: Record<string, unknown> }
    | undefined;
  return body?.fields ?? {};
}

/** All text of an ADF document, in order. */
function adfText(node: unknown): string {
  const n = node as { text?: string; content?: unknown[] };
  return (n.text ?? "") + (n.content ?? []).map(adfText).join("\n");
}

beforeEach(() => {
  state.accounts = new Map();
  state.synced = null;
  state.insertError = null;
  state.claimed = [];
  state.unlinked = null;
  state.recordedUnlinked = [];
  state.draft = jiraDraft();
  state.link = { enabled: true, pushEnabled: true };
  state.inserted = [];
  state.linked = [];
  state.activity = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createJiraIssueFromDraft guards", () => {
  it("push disabled: assistant.jira_push_disabled and no HTTP call", async () => {
    const calls = mockJira();
    for (const link of [
      { enabled: true, pushEnabled: false },
      { enabled: false, pushEnabled: true },
      null,
    ]) {
      state.link = link;
      const error = await createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT).catch(
        (e: unknown) => e
      );
      expect(error).toBeInstanceOf(JiraCreateError);
      expect(error).toMatchObject({ code: "assistant.jira_push_disabled" });
    }
    expect(calls).toEqual([]);
    expect(state.inserted).toEqual([]);
  });

  it("uses the push switch of the draft's own project; none chosen is assistant.draft_project_required", async () => {
    const calls = mockJira();
    const { resolveLink } = await import("@/lib/jira/sync");
    state.link = { enabled: true, pushEnabled: false };
    const OTHER_PROJECT = "0197f3a0-1b2c-7def-8000-00000000a002";
    state.draft = { ...jiraDraft(), projectId: OTHER_PROJECT };
    await expect(
      createJiraIssueFromDraft(DRAFT, ACTOR, OTHER_PROJECT)
    ).rejects.toMatchObject({
      code: "assistant.jira_push_disabled",
    });
    expect(resolveLink).toHaveBeenLastCalledWith(OTHER_PROJECT);

    vi.mocked(resolveLink).mockClear();
    state.draft = { ...jiraDraft(), projectId: null };
    await expect(
      createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT)
    ).rejects.toMatchObject({
      code: "assistant.draft_project_required",
    });
    expect(resolveLink).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("refuses a second create for a draft that already has an issue", async () => {
    const calls = mockJira();
    state.draft = { ...jiraDraft(), issueId: "issue-0" };
    await expect(
      createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT)
    ).rejects.toMatchObject({
      code: "assistant.draft_already_created",
    });
    expect(calls).toEqual([]);
  });

  it("refuses a BRD draft or invalid content as assistant.invalid_draft", async () => {
    const calls = mockJira();
    state.draft = { ...jiraDraft(), kind: "brd" };
    await expect(
      createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT)
    ).rejects.toMatchObject({
      code: "assistant.invalid_draft",
    });
    state.draft = jiraDraft({ summary: "" });
    await expect(
      createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT)
    ).rejects.toMatchObject({
      code: "assistant.invalid_draft",
    });
    expect(calls).toEqual([]);
  });
});

describe("createJiraIssueFromDraft", () => {
  it("posts the draft, inserts the local issue with its Jira key and links the draft", async () => {
    const calls = mockJira();
    const result = await createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT);
    expect(result).toEqual({ issueId: "issue-1", jiraKey: "KST-901" });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET /rest/api/3/issue/createmeta/KST/issuetypes",
      "GET /rest/api/3/issue/createmeta/KST/issuetypes/10002",
      "POST /rest/api/3/issue",
      "GET /rest/api/3/issue/20001",
    ]);
    const fields = postedFields(calls);
    expect(fields.project).toEqual({ key: "KST" });
    expect(fields.issuetype).toEqual({ id: "10002" });
    expect(fields.summary).toBe("Iuran tambahan dibulatkan ke atas");
    const description = fields.description as { type: string; version: number };
    expect(description).toMatchObject({ type: "doc", version: 1 });
    const words = adfText(description);
    expect(words).toContain("Written by Widya via Acme Cloud");
    expect(words).toContain("IuranService.java:42");
    expect(words).toContain("Acceptance Criteria");
    expect(words).toContain("Dibulatkan ke atas");
    expect(JSON.stringify(description)).toContain('"bulletList"');

    expect(state.inserted).toHaveLength(1);
    const local = state.inserted[0];
    expect(local?.projectId).toBe(PROJECT);
    expect(local?.values).toMatchObject({
      title: "Iuran tambahan dibulatkan ke atas",
      type: "story",
      createdById: ACTOR,
      jiraIssueId: "20001",
      jiraKey: "KST-901",
      jiraUpdatedAt: new Date("2026-11-16T16:30:00.000Z"),
    });
    // The local copy names no service account: no attribution line.
    expect(local?.values.description).not.toContain("Written by");
    expect(local?.values.description).toContain("- Dibulatkan ke atas");

    expect(state.linked).toEqual([{ draftId: DRAFT, issueId: "issue-1" }]);
    expect(state.activity).toEqual([
      {
        actorId: ACTOR,
        action: "issue.created_from_assistant",
        entityType: "issue",
        entityId: "issue-1",
        data: { key: "KST-901", jiraKey: "KST-901" },
      },
    ]);
  });

  it("posts a mention of a user linked to Jira as an ADF mention", async () => {
    const ada = "0197f3a0-1b2c-7def-8000-00000000f002";
    state.accounts = new Map([[ada, "acc-ada"]]);
    state.draft = jiraDraft({
      description: `Please check, [@Ada](/people/${ada}).`,
    });
    const calls = mockJira();
    await createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT);
    expect(JSON.stringify(postedFields(calls).description)).toContain(
      '{"type":"mention","attrs":{"id":"acc-ada","text":"@Ada"}}'
    );
  });

  it("fills an Acceptance Criteria field when create-meta offers one", async () => {
    const calls = mockJira({
      fields: [
        ...BASE_FIELDS,
        {
          fieldId: "customfield_10050",
          key: "customfield_10050",
          name: "Acceptance Criteria",
          required: false,
          schema: {
            type: "string",
            custom:
              "com.atlassian.jira.plugin.system.customfieldtypes:textarea",
            customId: 10050,
          },
          operations: ["set"],
        },
      ],
    });
    await createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT);
    const fields = postedFields(calls);
    const criteria = fields.customfield_10050;
    expect(criteria).toMatchObject({ type: "doc" });
    expect(adfText(criteria)).toContain("Perlu konfirmasi BA: iuran awal");
    expect(adfText(fields.description)).not.toContain("Acceptance Criteria");
  });

  it("falls back to Task when the draft's issue type is not offered", async () => {
    const calls = mockJira({
      types: {
        issueTypes: [
          { id: "10001", name: "Task" },
          { id: "10009", name: "Epic" },
        ],
      },
    });
    state.draft = jiraDraft({ issueType: "Bug" });
    await createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT);
    expect(calls[1]?.url).toBe(
      "/rest/api/3/issue/createmeta/KST/issuetypes/10001"
    );
    expect(postedFields(calls).issuetype).toEqual({ id: "10001" });
    expect(state.inserted[0]?.values.type).toBe("task");
  });

  it("uses now as jiraUpdatedAt when the created issue cannot be read back", async () => {
    mockJira({ getIssueFails: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const before = Date.now();
    await createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT);
    const at =
      (
        state.inserted[0]?.values.jiraUpdatedAt as Date | undefined
      )?.getTime() ?? 0;
    expect(at).toBeGreaterThanOrEqual(before);
    expect(state.linked).toHaveLength(1);
    warn.mockRestore();
  });
});

const posts = (calls: Call[]) =>
  calls.filter((c) => c.method === "POST" && c.url === "/rest/api/3/issue");

describe("JiraClient.createIssue retries", () => {
  const client = new JiraClient({
    baseUrl: "https://acme.atlassian.net",
    flavor: "cloud",
    email: "bot@example.com",
    token: "token",
  });

  it("sends the POST exactly once on a 5xx or a network failure", async () => {
    for (const post of [502, 503, "network"] as const) {
      const calls = mockJira({ post });
      await expect(client.createIssue({ summary: "x" })).rejects.toBeInstanceOf(
        JiraError
      );
      expect(posts(calls)).toHaveLength(1);
      vi.unstubAllGlobals();
    }
  });

  it("retries a 429 (nothing was processed)", async () => {
    let attempt = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        ++attempt === 1
          ? new Response("slow down", {
              status: 429,
              headers: { "Retry-After": "0" },
            })
          : Response.json({ id: "20001", key: "KST-901" })
      )
    );
    expect(await client.createIssue({ summary: "x" })).toEqual({
      id: "20001",
      key: "KST-901",
    });
    expect(attempt).toBe(2);
  });

  it("reads still retry a 5xx", async () => {
    let attempt = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        ++attempt === 1
          ? new Response("bad gateway", {
              status: 502,
              headers: { "Retry-After": "0" },
            })
          : Response.json({
              id: "20001",
              key: "KST-901",
              fields: { updated: "2026-11-16T23:30:00.000+0700" },
            })
      )
    );
    await client.getIssue("20001");
    expect(attempt).toBe(2);
  });
});

describe("createJiraIssueFromDraft idempotency", () => {
  it("a 502 on the create POST is one attempt, nothing stored or recorded", async () => {
    const calls = mockJira({ post: 502 });
    await expect(
      createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT)
    ).rejects.toBeInstanceOf(JiraError);
    expect(posts(calls)).toHaveLength(1);
    expect(state.inserted).toEqual([]);
    expect(state.recordedUnlinked).toEqual([]);
  });

  it("a Jira 400 on create is assistant.invalid_draft", async () => {
    const calls = mockJira({ post: 400 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT)
    ).rejects.toMatchObject({
      code: "assistant.invalid_draft",
    });
    expect(posts(calls)).toHaveLength(1);
    warn.mockRestore();
  });

  it("adopts the mirror the webhook sync stored first: draft linked, no insert, one POST", async () => {
    const calls = mockJira();
    state.synced = { id: "issue-synced", number: 44 };
    const result = await createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT);
    expect(result).toEqual({ issueId: "issue-synced", jiraKey: "KST-901" });
    expect(posts(calls)).toHaveLength(1);
    expect(state.inserted).toEqual([]);
    expect(state.claimed).toEqual(["issue-synced"]);
    expect(state.linked).toEqual([{ draftId: DRAFT, issueId: "issue-synced" }]);
    expect(state.activity[0]).toMatchObject({
      entityId: "issue-synced",
      data: { key: "KST-901", jiraKey: "KST-901" },
    });
  });

  it("adopts a mirror committed while the insert waited (jira_issue_id violation)", async () => {
    const calls = mockJira();
    const { findIssueByJiraId } = await import("@/lib/assistant/draft-store");
    vi.mocked(findIssueByJiraId)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "issue-synced", number: 44 });
    state.insertError = Object.assign(new Error("duplicate key"), {
      cause: {
        code: "23505",
        constraint_name: "issues_jira_issue_id_idx",
      },
    });
    const result = await createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT);
    expect(result.issueId).toBe("issue-synced");
    expect(posts(calls)).toHaveLength(1);
    expect(state.linked).toEqual([{ draftId: DRAFT, issueId: "issue-synced" }]);
    expect(state.recordedUnlinked).toEqual([]);
  });

  it("records a Jira issue it could not store, and the next request links it without a second POST", async () => {
    const calls = mockJira();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    state.insertError = new Error("connection reset");
    await expect(
      createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT)
    ).rejects.toThrow("connection reset");
    // With the project it was created in.
    expect(state.recordedUnlinked).toEqual([
      { jiraIssueId: "20001", jiraKey: "KST-901", projectId: PROJECT },
    ]);
    expect(state.linked).toEqual([]);

    // The retry finds the record (in the real store: the activity row).
    state.unlinked = state.recordedUnlinked[0] ?? null;
    const result = await createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT);
    expect(result).toEqual({ issueId: "issue-1", jiraKey: "KST-901" });
    expect(posts(calls)).toHaveLength(1);
    expect(state.linked).toEqual([{ draftId: DRAFT, issueId: "issue-1" }]);
    expect(state.recordedUnlinked).toHaveLength(1);
    error.mockRestore();
  });
});

describe("createJiraIssueFromDraft stays in the authorized project", () => {
  it("refuses with assistant.draft_changed when the locked draft moved to another project", async () => {
    const calls = mockJira();
    const { resolveLink } = await import("@/lib/jira/sync");
    vi.mocked(resolveLink).mockClear();
    const MOVED = "0197f3a0-1b2c-7def-8000-00000000a003";
    // issue:write was checked on PROJECT; a save moved the draft meanwhile.
    state.draft = { ...jiraDraft(), projectId: MOVED };
    await expect(
      createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT)
    ).rejects.toMatchObject({ code: "assistant.draft_changed" });
    expect(resolveLink).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(state.inserted).toEqual([]);
  });

  it("refuses to link an unlinked Jira issue created in another project", async () => {
    const calls = mockJira();
    state.unlinked = {
      jiraIssueId: "20001",
      jiraKey: "OTH-1",
      projectId: "0197f3a0-1b2c-7def-8000-00000000a003",
    };
    await expect(
      createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT)
    ).rejects.toMatchObject({ code: "assistant.draft_changed" });
    expect(calls).toEqual([]);
    expect(state.inserted).toEqual([]);
    expect(state.linked).toEqual([]);
    // A record from before projects were stored still links.
    state.unlinked = {
      jiraIssueId: "20001",
      jiraKey: "KST-901",
      projectId: null,
    };
    const result = await createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT);
    expect(result).toMatchObject({ jiraKey: "KST-901" });
  });
});

describe("createJiraIssueFromDraft mirror", () => {
  it("maps status, priority, type and assignee from the read-back issue", async () => {
    mockJira({
      issueFields: {
        status: {
          name: "In Progress",
          statusCategory: { key: "indeterminate" },
        },
        priority: { name: "High" },
        issuetype: { name: "Story" },
        assignee: { accountId: "acc-wulan" },
      },
    });
    await createJiraIssueFromDraft(DRAFT, ACTOR, PROJECT);
    expect(state.inserted[0]?.values).toMatchObject({
      status: "in_progress",
      priority: "high",
      type: "story",
      assigneeId: "user-wulan",
    });
  });
});

describe("jiraDescription", () => {
  it("stays within the budget, cutting the draft text but keeping attribution and criteria", () => {
    const draft = {
      summary: "S",
      issueType: "Task" as const,
      description: "d".repeat(32_000),
      acceptanceCriteria: Array.from({ length: 20 }, (_, i) =>
        `${i}`.padEnd(1000, "c")
      ),
    };
    const text = jiraDescription(draft, {
      criteria: true,
      authorName: "Widya",
      instanceName: "Acme Cloud",
    });
    expect(Array.from(text).length).toBeLessThanOrEqual(
      JIRA_DESCRIPTION_BUDGET
    );
    expect(JIRA_DESCRIPTION_BUDGET).toBeLessThan(32_767);
    expect(text.startsWith("*Written by Widya via Acme Cloud*")).toBe(true);
    expect(text).toContain("[…]");
    expect(text).toContain(`- ${"19".padEnd(1000, "c")}`);
    // Short drafts are untouched.
    const short = jiraDescription(
      { ...draft, description: "pendek", acceptanceCriteria: ["a"] },
      { criteria: false, authorName: null, instanceName: "Acme Cloud" }
    );
    expect(short).toBe("pendek");
  });
});
