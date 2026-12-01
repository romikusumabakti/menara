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

const { notifyJiraPushFailed, notifyRunFailed } = await import(
  "@/lib/notifications"
);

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
