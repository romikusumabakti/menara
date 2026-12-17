import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dropEchoes,
  echoComparator,
  mapChangelog,
  newerChangelogId,
} from "@/lib/jira/changelog";
import { JiraClient } from "@/lib/jira/client";
import {
  type JiraChangelogEntry,
  jiraChangelogEntrySchema,
} from "@/lib/jira/types";

// The pure half of the changelog import (lib/jira/changelog.ts): Jira
// changelog entries → issue_events rows, the echo rule that drops Menara's own
// pushes coming back, and the client's changelog call on both flavors. The DB
// half (re-import, the echo end to end, the backfill) is in
// jira-changelog-scratch.test.ts.

const ISSUE = "00000000-0000-7000-8000-0000000000a1";
const ADA = "00000000-0000-7000-8000-0000000000b1";
const usersByAccount = new Map([["acc-ada", { id: ADA, name: "Ada" }]]);

const entry = (raw: unknown): JiraChangelogEntry =>
  jiraChangelogEntrySchema.parse(raw);

const statusAndAssignee = entry({
  id: "10500",
  author: { accountId: "acc-ada", displayName: "Ada Lovelace" },
  created: "2026-03-01T10:00:00.000+0000",
  items: [
    {
      field: "status",
      fieldtype: "jira",
      fieldId: "status",
      from: "1",
      fromString: "To Do",
      to: "3",
      toString: "In Progress",
    },
    {
      field: "assignee",
      fieldtype: "jira",
      fieldId: "assignee",
      from: null,
      fromString: null,
      to: "acc-bo",
      toString: "Bo Example",
    },
  ],
});

describe("mapChangelog", () => {
  it("maps status and assignee to two events with Jira's display names", () => {
    expect(
      mapChangelog([statusAndAssignee], { issueId: ISSUE, usersByAccount })
    ).toEqual([
      {
        issueId: ISSUE,
        actorId: ADA,
        jiraAccountId: "acc-ada",
        actorName: "Ada Lovelace",
        field: "status",
        fromValue: "To Do",
        toValue: "In Progress",
        at: new Date("2026-03-01T10:00:00.000Z"),
        source: "jira",
        jiraChangelogId: "10500",
      },
      {
        issueId: ISSUE,
        actorId: ADA,
        jiraAccountId: "acc-ada",
        actorName: "Ada Lovelace",
        field: "assignee",
        fromValue: null,
        toValue: "Bo Example",
        at: new Date("2026-03-01T10:00:00.000Z"),
        source: "jira",
        jiraChangelogId: "10500",
      },
    ]);
  });

  it("drops fields it does not track", () => {
    const events = mapChangelog(
      [
        entry({
          id: "10501",
          author: { accountId: "acc-ada", displayName: "Ada" },
          created: "2026-03-01T10:00:00.000+0000",
          items: [
            {
              field: "Sprint",
              fieldtype: "custom",
              fieldId: "customfield_10020",
              toString: "S1",
            },
            {
              field: "resolution",
              fieldtype: "jira",
              fieldId: "resolution",
              toString: "Done",
            },
            // A custom field that only happens to be called "Status".
            {
              field: "Status",
              fieldtype: "custom",
              fieldId: "customfield_10099",
              toString: "x",
            },
          ],
        }),
      ],
      { issueId: ISSUE, usersByAccount }
    );
    expect(events).toEqual([]);
  });

  it("maps type, parent, labels, title and description", () => {
    const events = mapChangelog(
      [
        entry({
          id: "10502",
          author: { accountId: "acc-ada", displayName: "Ada" },
          created: "2026-03-01T10:00:00.000+0000",
          items: [
            {
              field: "issuetype",
              fieldId: "issuetype",
              fieldtype: "jira",
              fromString: "Task",
              toString: "Bug",
            },
            {
              field: "IssueParentAssociation",
              fieldId: "parent",
              fieldtype: "jira",
              toString: "ACME-1",
            },
            {
              field: "labels",
              fieldId: "labels",
              fieldtype: "jira",
              fromString: "",
              toString: "auth billing",
            },
            {
              field: "summary",
              fieldId: "summary",
              fieldtype: "jira",
              fromString: "Old",
              toString: "New",
            },
            {
              field: "description",
              fieldId: "description",
              fieldtype: "jira",
              fromString: "long text",
              toString: "longer text",
            },
          ],
        }),
        // Data Center: no fieldId, and the Advanced Roadmaps parent field.
        entry({
          id: "10503",
          author: { name: "ada", displayName: "Ada" },
          created: "2026-03-01T11:00:00.000+0000",
          items: [
            { field: "Parent Link", fieldtype: "custom", toString: "ACME-2" },
            {
              field: "priority",
              fieldtype: "jira",
              fromString: "Medium",
              toString: "High",
            },
          ],
        }),
      ],
      { issueId: ISSUE, usersByAccount }
    );
    expect(events.map((e) => [e.field, e.fromValue, e.toValue])).toEqual([
      ["type", "Task", "Bug"],
      ["parent", null, "ACME-1"],
      ["labels", null, "auth, billing"],
      ["title", "Old", "New"],
      ["description", null, null],
      ["parent", null, "ACME-2"],
      ["priority", "Medium", "High"],
    ]);
  });

  it("resolves a mapped author to the user and keeps the name of an unmapped one", () => {
    const [mapped] = mapChangelog([statusAndAssignee], {
      issueId: ISSUE,
      usersByAccount,
    });
    expect(mapped).toMatchObject({ actorId: ADA, jiraAccountId: "acc-ada" });

    const [unmapped] = mapChangelog(
      [
        entry({
          id: "10504",
          author: { accountId: "acc-zed", displayName: "Zed Example" },
          created: "2026-03-01T10:00:00.000+0000",
          items: [
            {
              field: "status",
              fieldId: "status",
              fieldtype: "jira",
              toString: "Done",
            },
          ],
        }),
      ],
      { issueId: ISSUE, usersByAccount }
    );
    expect(unmapped).toMatchObject({
      actorId: null,
      jiraAccountId: "acc-zed",
      actorName: "Zed Example",
    });
  });
});

describe("newerChangelogId", () => {
  it("compares Jira's numeric ids by value, not as text", () => {
    expect(newerChangelogId("10500", null)).toBe(true);
    expect(newerChangelogId("10500", "9999")).toBe(true);
    expect(newerChangelogId("9999", "10500")).toBe(false);
    expect(newerChangelogId("10500", "10500")).toBe(false);
  });
});

describe("dropEchoes", () => {
  const OWNER = "acc-bot";
  const link = {
    mappingOverrides: null,
    statusMap: [
      {
        id: "3",
        name: "In Progress",
        category: "indeterminate",
        status: "in_progress" as const,
        isDefault: true,
      },
    ],
  };
  const sameTo = echoComparator({ link, usersByAccount });
  const pushedAt = new Date("2026-03-01T10:00:00.000Z");
  const menaraEvents = [
    { field: "status", toValue: "in_progress", at: pushedAt },
  ];
  const statusEntry = (author: string, created: string) =>
    entry({
      id: "10600",
      author: { accountId: author, displayName: author },
      created,
      items: [
        {
          field: "status",
          fieldId: "status",
          fieldtype: "jira",
          from: "1",
          fromString: "To Do",
          to: "3",
          toString: "In Progress",
        },
      ],
    });
  const kept = (entries: JiraChangelogEntry[]) =>
    mapChangelog(entries, { issueId: ISSUE, usersByAccount }).length;

  it("skips the token owner's entry matching a Menara event 30 s later", () => {
    const entries = dropEchoes(
      [statusEntry(OWNER, "2026-03-01T10:00:30.000+0000")],
      {
        tokenOwner: OWNER,
        menaraEvents,
        sameTo,
      }
    );
    expect(kept(entries)).toBe(0);
  });

  it("keeps the same entry written by another account", () => {
    const entries = dropEchoes(
      [statusEntry("acc-ada", "2026-03-01T10:00:30.000+0000")],
      {
        tokenOwner: OWNER,
        menaraEvents,
        sameTo,
      }
    );
    expect(kept(entries)).toBe(1);
  });

  it("keeps the token owner's entry outside the two-minute window", () => {
    const entries = dropEchoes(
      [statusEntry(OWNER, "2026-03-01T10:02:01.000+0000")],
      {
        tokenOwner: OWNER,
        menaraEvents,
        sameTo,
      }
    );
    expect(kept(entries)).toBe(1);
  });

  it("keeps the token owner's entry when the value differs", () => {
    const entries = dropEchoes(
      [statusEntry(OWNER, "2026-03-01T10:00:30.000+0000")],
      {
        tokenOwner: OWNER,
        menaraEvents: [{ field: "status", toValue: "resolved", at: pushedAt }],
        sameTo,
      }
    );
    expect(kept(entries)).toBe(1);
  });

  it("lets one Menara event absorb only one entry", () => {
    const entries = dropEchoes(
      [
        statusEntry(OWNER, "2026-03-01T10:00:20.000+0000"),
        { ...statusEntry(OWNER, "2026-03-01T10:00:40.000+0000"), id: "10601" },
      ],
      { tokenOwner: OWNER, menaraEvents, sameTo }
    );
    expect(kept(entries)).toBe(1);
  });

  it("compares assignee by account, priority by mapping and title by text", () => {
    const at = "2026-03-01T10:00:10.000+0000";
    const entries = dropEchoes(
      [
        entry({
          id: "10700",
          author: { accountId: OWNER },
          created: at,
          items: [
            {
              field: "assignee",
              fieldId: "assignee",
              fieldtype: "jira",
              to: "acc-ada",
              toString: "Ada",
            },
            {
              field: "priority",
              fieldId: "priority",
              fieldtype: "jira",
              toString: "High",
            },
            {
              field: "summary",
              fieldId: "summary",
              fieldtype: "jira",
              toString: "New title",
            },
            {
              field: "description",
              fieldId: "description",
              fieldtype: "jira",
              toString: "text",
            },
          ],
        }),
      ],
      {
        tokenOwner: OWNER,
        menaraEvents: [
          { field: "assignee", toValue: ADA, at: pushedAt },
          { field: "priority", toValue: "high", at: pushedAt },
          { field: "title", toValue: "New title", at: pushedAt },
          { field: "description", toValue: null, at: pushedAt },
        ],
        sameTo,
      }
    );
    expect(kept(entries)).toBe(0);
  });

  it("skips nothing without a known token owner", () => {
    const entries = dropEchoes(
      [statusEntry(OWNER, "2026-03-01T10:00:30.000+0000")],
      {
        tokenOwner: null,
        menaraEvents,
        sameTo,
      }
    );
    expect(kept(entries)).toBe(1);
  });
});

describe("JiraClient.getChangelog", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("pages Cloud's changelog endpoint", async () => {
    const urls: URL[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        urls.push(new URL(String(input)));
        return Response.json({
          startAt: 100,
          maxResults: 100,
          total: 101,
          isLast: true,
          values: [
            { id: "10500", created: "2026-03-01T10:00:00.000+0000", items: [] },
          ],
        });
      })
    );
    const client = new JiraClient({
      baseUrl: "https://acme.example.com",
      flavor: "cloud",
      email: "bot@example.com",
      token: "t",
    });
    const page = await client.getChangelog("10001", 100);
    expect(page.isLast).toBe(true);
    expect(page.values.map((v) => v.id)).toEqual(["10500"]);
    expect(urls[0]?.pathname).toBe("/rest/api/3/issue/10001/changelog");
    expect(urls[0]?.searchParams.get("startAt")).toBe("100");
    expect(urls[0]?.searchParams.get("maxResults")).toBe("100");
  });

  it("reads Data Center's histories inline from the issue, in one call", async () => {
    const urls: URL[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        urls.push(new URL(String(input)));
        return Response.json({
          id: "10001",
          changelog: {
            histories: [
              { id: 7, created: "2026-03-01T10:00:00.000+0000", items: [] },
            ],
          },
        });
      })
    );
    const client = new JiraClient({
      baseUrl: "https://jira.example.com",
      flavor: "datacenter",
      email: null,
      token: "t",
    });
    const page = await client.getChangelog("10001", 0);
    expect(page).toEqual({
      values: [{ id: "7", created: "2026-03-01T10:00:00.000+0000", items: [] }],
      isLast: true,
    });
    expect(urls[0]?.pathname).toBe("/rest/api/2/issue/10001");
    expect(urls[0]?.searchParams.get("expand")).toBe("changelog");
  });
});
