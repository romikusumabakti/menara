import { beforeEach, describe, expect, it, vi } from "vitest";

// Push sends a mention link of a user linked to Jira as an ADF mention, for
// both a comment and an issue description. Stores and Jira are mocked.

const ADA = "0197f3a0-1b2c-7def-8000-00000000f002";

const state = vi.hoisted(() => ({
  // Rows the next `select … limit()` calls return, in order.
  selects: [] as unknown[][],
  posted: [] as unknown[],
  updatedFields: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => state.selects.shift() ?? [],
          // The comment's files (none here).
          orderBy: async () => [],
        }),
      }),
    }),
    update: () => ({
      set: () => ({
        where: () =>
          // Awaited directly when the push state is stored.
          Object.assign(Promise.resolve(), {
            returning: async () => [{ body: "", changed: false }],
          }),
      }),
    }),
  },
}));
vi.mock("@/lib/activity", () => ({ recordActivity: async () => {} }));
vi.mock("@/lib/notifications", () => ({
  notifyJiraPushFailed: async () => {},
}));
vi.mock("@/lib/instance-branding", () => ({
  getBranding: async () => ({ name: "Acme Cloud" }),
}));
vi.mock("@/lib/jira/accounts", () => ({
  loadAccountByUserId: async () => new Map([[ADA, "acc-ada"]]),
}));
vi.mock("@/lib/jira/sync", () => ({
  resolveLink: async () => ({
    link: { enabled: true, pushEnabled: true, mappingOverrides: null },
    connection: { flavor: "cloud" },
    credentials: {},
  }),
}));
vi.mock("@/lib/jira/client", () => ({
  JiraError: class extends Error {},
  JiraClient: class {
    getIssue = async () => ({
      key: "BETA-1",
      fields: { updated: "2026-01-01T00:00:00.000Z" },
    });
    addComment = async (_issue: string, body: unknown) => {
      state.posted.push(body);
      return { id: "19001" };
    };
    updateIssueFields = async (
      _id: string,
      fields: Record<string, unknown>
    ) => {
      state.updatedFields.push(fields);
    };
  },
}));

const { pushComment, pushIssue } = await import("@/lib/jira/push");

const MENTION = '{"type":"mention","attrs":{"id":"acc-ada","text":"@Ada"}}';

beforeEach(() => {
  state.selects = [];
  state.posted = [];
  state.updatedFields = [];
});

describe("push mentions", () => {
  it("posts a comment's mention link as an ADF mention", async () => {
    state.selects = [
      [
        {
          id: "c1",
          issueId: "i1",
          authorId: "u1",
          body: `cc [@Ada](/people/${ADA})`,
          jiraCommentId: null,
        },
      ],
      [{ jiraIssueId: "9001", projectId: "p1" }],
      [{ name: "Bob" }],
    ];
    expect(await pushComment("c1")).toEqual({ pushed: true, fields: [] });
    expect(JSON.stringify(state.posted[0])).toContain(MENTION);
  });

  it("pushes a description's mention link as an ADF mention", async () => {
    state.selects = [
      [
        {
          id: "i1",
          projectId: "p1",
          number: 1,
          jiraIssueId: "9001",
          jiraKey: "BETA-1",
          jiraUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
          description: `ask [@Ada](/people/${ADA})`,
        },
      ],
      [{ key: "ACME" }],
    ];
    await pushIssue("i1", ["description"]);
    expect(JSON.stringify(state.updatedFields[0]?.description)).toContain(
      MENTION
    );
  });
});
