import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildSweepJql, mapRemoteFields } from "@/lib/jira/sync";
import { ISSUE_FIELDS } from "@/lib/jira/types";

/**
 * The sweep query is the contract that makes syncing resumable and idempotent,
 * so it is pinned here: always ordered by `updated` ascending, always scoped to
 * the project, and rewound five minutes behind the stored cursor.
 */
describe("buildSweepJql", () => {
  const base = {
    jiraProjectKey: "CMEM",
    jqlFilter: null,
    lastSyncAt: null,
  };

  it("scopes to the project and orders by updated ascending", () => {
    expect(buildSweepJql(base)).toBe('project = "CMEM" ORDER BY updated ASC');
  });

  it("AND-s the extra filter in its own parentheses", () => {
    expect(
      buildSweepJql({ ...base, jqlFilter: "labels = menara OR x = 1" })
    ).toBe(
      'project = "CMEM" AND (labels = menara OR x = 1) ORDER BY updated ASC'
    );
  });

  it("ignores a blank filter rather than emitting empty parentheses", () => {
    expect(buildSweepJql({ ...base, jqlFilter: "   " })).toBe(
      'project = "CMEM" ORDER BY updated ASC'
    );
  });

  it("rewinds the cursor five minutes — JQL `updated` is minute-granular", () => {
    const lastSyncAt = new Date("2026-08-11T10:20:00.000Z");
    expect(buildSweepJql({ ...base, lastSyncAt })).toBe(
      'project = "CMEM" AND updated >= "2026/08/11 10:15" ORDER BY updated ASC'
    );
  });

  it("omits the cursor entirely on a full re-import", () => {
    const lastSyncAt = new Date("2026-08-11T10:20:00.000Z");
    expect(buildSweepJql({ ...base, lastSyncAt }, { full: true })).toBe(
      'project = "CMEM" ORDER BY updated ASC'
    );
  });

  it("escapes a quote in the project key so the clause can't be broken open", () => {
    expect(buildSweepJql({ ...base, jiraProjectKey: 'A"B' })).toContain(
      'project = "A\\"B"'
    );
  });
});

describe("fixVersions are no longer mirrored", () => {
  it("are not requested", () => {
    expect(ISSUE_FIELDS).not.toContain("fixVersions");
  });
  it("the sync no longer touches milestones", () => {
    expect(readFileSync("lib/jira/sync.ts", "utf8")).not.toMatch(
      /milestone|fixVersion/i
    );
  });
});

describe("mapRemoteFields", () => {
  it("carries the remote status and maps it by id", () => {
    const remote = {
      id: "1",
      key: "APP-1",
      fields: {
        summary: "Sample",
        updated: "2026-01-01T00:00:00.000Z",
        status: {
          id: "6",
          name: "Cancelled",
          statusCategory: { key: "done" },
        },
      },
    } as unknown as Parameters<typeof mapRemoteFields>[0];
    const statusMap = [
      {
        id: "6",
        name: "Cancelled",
        category: "done",
        status: "open" as const,
        isDefault: false,
      },
    ];
    expect(mapRemoteFields(remote, null, statusMap)).toMatchObject({
      status: "open",
      jiraStatusId: "6",
      jiraStatusName: "Cancelled",
      jiraStatusCategory: "done",
    });
  });

  it("renders the description's mentions and media for the local issue", () => {
    const ISSUE = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    const ADA = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
    const remote = {
      id: "1",
      key: "BETA-1",
      fields: {
        summary: "Sample",
        updated: "2026-01-01T00:00:00.000Z",
        attachment: [
          { id: "10001", filename: "Plan.pdf", mimeType: "application/pdf" },
        ],
        description: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                { type: "mention", attrs: { id: "acc-ada", text: "@Ada" } },
              ],
            },
            {
              type: "mediaGroup",
              content: [{ type: "media", attrs: { id: "m-1" } }],
            },
          ],
        },
      },
      renderedFields: {
        description:
          '<a href="/rest/api/3/attachment/content/10001" data-media-services-id="m-1">Plan.pdf</a>',
      },
    } as unknown as Parameters<typeof mapRemoteFields>[0];
    expect(
      mapRemoteFields(remote, null, null, {
        usersByAccount: new Map([["acc-ada", { id: ADA, name: "Ada" }]]),
        issueId: ISSUE,
      }).description
    ).toBe(
      `[@Ada](/people/${ADA})\n\n[📎 Plan.pdf](/api/issues/jira-attachments/10001/content?issue=${ISSUE})`
    );
  });
});
