import { beforeEach, describe, expect, it, vi } from "vitest";

// Pushing a reply: threaded (Jira Cloud `parentId` = the root's remote id) or
// flat (a quote of the root, after a mention of its author). Stores and Jira
// are mocked.

const ADA = "0197f3a0-1b2c-7def-8000-00000000f002";
const BOB = "0197f3a0-1b2c-7def-8000-00000000f003";
const BEA = "0197f3a0-1b2c-7def-8000-00000000f004";

const state = vi.hoisted(() => ({
  // Rows the next `select … limit()` calls return, in order.
  selects: [] as unknown[][],
  posted: [] as { issue: string; body: unknown; options?: unknown }[],
  flavor: "cloud" as "cloud" | "datacenter",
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
  loadAccountByUserId: async () =>
    new Map([
      [ADA, "acc-ada"],
      [BEA, "acc-bea"],
    ]),
}));
vi.mock("@/lib/jira/sync", () => ({
  resolveLink: async () => ({
    link: { enabled: true, pushEnabled: true, mappingOverrides: null },
    connection: { flavor: state.flavor },
    credentials: {},
  }),
}));
vi.mock("@/lib/jira/client", () => ({
  JiraError: class extends Error {},
  JiraClient: class {
    addComment = async (issue: string, body: unknown, options?: unknown) => {
      state.posted.push({ issue, body, options });
      return { id: "19002" };
    };
  },
}));

const { pushComment, REPLY_PUSH_MODE } = await import("@/lib/jira/push");

const reply = (body = "Confirmed on staging") => ({
  id: "c2",
  issueId: "i1",
  authorId: BOB,
  body,
  jiraCommentId: null,
  parentId: "c1",
});
const root = (jiraCommentId: string | null) => ({
  id: "c1",
  body: "Checkout total is wrong\nSecond line stays out",
  authorId: ADA,
  jiraCommentId,
});

/** The selects pushComment runs for a reply, in order. */
function replySelects(
  rootJiraId: string | null,
  replyBody?: string
): unknown[][] {
  return [
    [reply(replyBody)],
    [{ jiraIssueId: "9001", projectId: "p1" }],
    [{ name: "Bob" }],
    [root(rootJiraId)],
    [{ name: "Ada" }],
  ];
}

const text = (body: unknown) => JSON.stringify(body);
type Node = { type: string; content?: Node[] };
/** The inline nodes of the ADF body's blockquote paragraph. */
const quoteOf = (body: unknown) =>
  (body as Node).content?.find((n) => n.type === "blockquote")?.content?.[0]
    ?.content;
const MENTION = '{"type":"mention","attrs":{"id":"acc-ada","text":"@Ada"}}';

beforeEach(() => {
  state.selects = [];
  state.posted = [];
  state.flavor = "cloud";
});

describe("push a reply", () => {
  it("defaults to flat until the Jira spike proves threads", () => {
    expect(REPLY_PUSH_MODE).toBe("push-flat");
  });

  it("threaded: posts with parentId = the root's Jira id, no quote", async () => {
    state.selects = replySelects("18001");
    expect(await pushComment("c2", "push-threaded")).toEqual({
      pushed: true,
      fields: [],
    });
    expect(state.posted).toHaveLength(1);
    expect(state.posted[0]?.options).toEqual({ parentId: "18001" });
    expect(text(state.posted[0]?.body)).not.toContain("Checkout total");
    expect(text(state.posted[0]?.body)).toContain("Confirmed on staging");
  });

  it("flat: a mention of the root author and the root's first line quoted", async () => {
    state.selects = replySelects("18001");
    await pushComment("c2", "push-flat");
    const posted = state.posted[0];
    expect(posted?.options).toBeUndefined();
    const body = text(posted?.body);
    expect(body).toContain(MENTION);
    expect(body).toContain('"type":"blockquote"');
    expect(body).toContain("Checkout total is wrong");
    expect(body).not.toContain("Second line stays out");
    // Attribution first, then the mention, quote, and the reply itself.
    expect(body.indexOf("Written by Bob")).toBeLessThan(body.indexOf(MENTION));
    expect(body.indexOf(MENTION)).toBeLessThan(
      body.indexOf("Checkout total is wrong")
    );
    expect(body.indexOf("Checkout total is wrong")).toBeLessThan(
      body.indexOf("Confirmed on staging")
    );
  });

  it("threaded mode goes flat while the root is not in Jira yet", async () => {
    state.selects = replySelects(null);
    await pushComment("c2", "push-threaded");
    expect(state.posted[0]?.options).toBeUndefined();
    expect(text(state.posted[0]?.body)).toContain("Checkout total is wrong");
  });

  it("threaded mode goes flat on Data Center (no parentId there)", async () => {
    state.flavor = "datacenter";
    state.selects = replySelects("18001");
    await pushComment("c2", "push-threaded");
    expect(state.posted[0]?.options).toBeUndefined();
    expect(text(state.posted[0]?.body)).toContain("Checkout total is wrong");
  });

  it("flat: no second mention when the reply already mentions the root author", async () => {
    state.selects = replySelects(
      "18001",
      `[@Ada](/people/${ADA}) confirmed on staging`
    );
    await pushComment("c2", "push-flat");
    const body = text(state.posted[0]?.body);
    expect(body.split(MENTION)).toHaveLength(2);
    expect(body).toContain("Checkout total is wrong");
  });

  it("flat: no mention of the root author when they wrote the reply", async () => {
    state.selects = replySelects("18001");
    state.selects[0] = [{ ...reply(), authorId: ADA }];
    state.selects[2] = [{ name: "Ada" }];
    await pushComment("c2", "push-flat");
    const body = text(state.posted[0]?.body);
    expect(body).not.toContain('"type":"mention"');
    expect(body).toContain("Checkout total is wrong");
    expect(body).toContain("Confirmed on staging");
  });

  it("caps the quoted line at 120 characters", async () => {
    state.selects = replySelects("18001");
    state.selects[3] = [{ ...root(null), body: "x".repeat(300) }];
    await pushComment("c2", "push-flat");
    const body = text(state.posted[0]?.body);
    expect(body).toContain(`${"x".repeat(119)}…`);
    expect(body).not.toContain("x".repeat(120));
  });

  it("quotes a root's mention as plain @Name, never a Jira mention", async () => {
    state.selects = replySelects("18001");
    state.selects[3] = [
      {
        ...root(null),
        body: `[@Bea Example](/people/${BEA}) please check **the total** and \`sum()\``,
      },
    ];
    await pushComment("c2", "push-flat");
    const body = text(state.posted[0]?.body);
    expect(quoteOf(state.posted[0]?.body)).toEqual([
      { type: "text", text: "@Bea Example please check the total and sum()" },
    ]);
    expect(body).not.toContain("acc-bea");
    expect(body).not.toContain("/people/");
    // Only the root author's own mention is a mention node.
    expect(body.split('"type":"mention"')).toHaveLength(2);
  });

  it("cuts the quote after converting to text, so no link syntax or id leaks", async () => {
    state.selects = replySelects("18001");
    state.selects[3] = [
      {
        ...root(null),
        body: `${"x".repeat(100)} [the docs](https://example.com/guide) and [@Bea Example](/people/${BEA}) too`,
      },
    ];
    await pushComment("c2", "push-flat");
    const body = text(state.posted[0]?.body);
    expect(body).toContain("the docs and @Bea…");
    expect(body).not.toContain("example.com/guide");
    expect(body).not.toContain("/people/");
    expect(body).not.toContain("](");
    expect(body).not.toContain('"type":"link"');
  });

  it("plain-text quote cannot turn back into markup", async () => {
    state.selects = replySelects("18001");
    state.selects[3] = [
      {
        ...root(null),
        body: "Use snake_case and a_b_c, not \\*stars\\* or [brackets]",
      },
    ];
    await pushComment("c2", "push-flat");
    // The quote is one unmarked text node.
    expect(quoteOf(state.posted[0]?.body)).toEqual([
      {
        type: "text",
        text: "Use snake_case and a_b_c, not stars or (brackets)",
      },
    ]);
  });

  it("a root comment posts as before, without options", async () => {
    state.selects = [
      [{ ...reply(), parentId: null }],
      [{ jiraIssueId: "9001", projectId: "p1" }],
      [{ name: "Bob" }],
    ];
    await pushComment("c2");
    expect(state.posted[0]?.options).toBeUndefined();
    expect(text(state.posted[0]?.body)).not.toContain("blockquote");
  });
});
