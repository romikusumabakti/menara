import { beforeEach, describe, expect, it, vi } from "vitest";

const inserted: unknown[] = [];
vi.mock("@/lib/db", () => ({
  db: {
    insert: () => ({
      values: async (row: unknown) => {
        inserted.push(row);
      },
    }),
  },
}));

const {
  notifyIssueAssigned,
  notifyIssueMention,
  notifyJiraPushFailed,
  notifyRunFailed,
} = await import("@/lib/notifications");

describe("notifyJiraPushFailed", () => {
  beforeEach(() => {
    inserted.length = 0;
  });

  it("tells the editor which issue and field did not reach Jira", async () => {
    await notifyJiraPushFailed({
      userId: "user-1",
      projectKey: "BMEM",
      number: 45,
      fields: "status",
      reason: "no_transition",
    });
    expect(inserted).toEqual([
      {
        userId: "user-1",
        type: "jira_push_failed",
        data: {
          key: "BMEM",
          number: 45,
          fields: "status",
          reason: "no_transition",
        },
        href: "/BMEM/issues/45",
      },
    ]);
  });

  it("does nothing when the edit has no known author", async () => {
    await notifyJiraPushFailed({
      userId: undefined,
      projectKey: "BMEM",
      number: 45,
      fields: "status",
      reason: "conflict",
    });
    expect(inserted).toEqual([]);
  });
});

describe("issue notifications show the key people see", () => {
  beforeEach(() => {
    inserted.length = 0;
  });

  it("stores the Jira key of a mirrored issue and links the Menara URL", async () => {
    await notifyIssueAssigned({
      assigneeId: "user-1",
      actorId: "user-2",
      projectKey: "ACME",
      number: 12,
      jiraKey: "BETA-7",
      title: "Report empty",
    });
    expect(inserted).toEqual([
      {
        userId: "user-1",
        type: "issue_assigned",
        data: { key: "BETA", number: 7, title: "Report empty" },
        href: "/ACME/issues/12",
      },
    ]);
  });

  it("keeps the Menara key of an issue that mirrors nothing", async () => {
    await notifyIssueMention({
      userId: "user-1",
      actorId: "user-2",
      projectKey: "ACME",
      number: 12,
      jiraKey: null,
      title: "Report empty",
    });
    expect(inserted).toEqual([
      {
        userId: "user-1",
        type: "issue_mention",
        data: { key: "ACME", number: 12, title: "Report empty" },
        href: "/ACME/issues/12",
      },
    ]);
  });

  it("stores the Jira key in a push failure", async () => {
    await notifyJiraPushFailed({
      userId: "user-1",
      projectKey: "ACME",
      number: 12,
      jiraKey: "BETA-7",
      fields: "status",
      reason: "conflict",
    });
    expect(inserted).toMatchObject([
      { data: { key: "BETA", number: 7 }, href: "/ACME/issues/12" },
    ]);
  });
});

describe("notifyRunFailed", () => {
  beforeEach(() => {
    inserted.length = 0;
  });

  const base = {
    userId: "u1",
    projectKey: "ACME",
    envSlug: "staging",
    environmentName: "ACME · Staging",
    description: "Deploy web v1 (manual)",
  };

  it("stores the run kind on run_failed", async () => {
    await notifyRunFailed({ ...base, kind: "deploy" });
    expect(inserted).toEqual([
      {
        userId: "u1",
        type: "run_failed",
        data: {
          environment: "ACME · Staging",
          description: "Deploy web v1 (manual)",
          kind: "deploy",
        },
        href: "/ACME/staging/history",
      },
    ]);
  });

  it("stores no kind for a run without one", async () => {
    await notifyRunFailed({ ...base, kind: null });
    expect(inserted).toHaveLength(1);
    expect((inserted[0] as { data: object }).data).not.toHaveProperty("kind");
  });
});
