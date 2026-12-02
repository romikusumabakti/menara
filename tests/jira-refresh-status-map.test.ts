import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  row: undefined as unknown,
  selectError: null as Error | null,
  updates: 0,
  matched: true,
  remote: null as { id: string; name: string; category: string }[] | null,
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: async () => {
              if (state.selectError) throw state.selectError;
              return state.row ? [state.row] : [];
            },
          }),
        }),
      }),
    }),
    update: () => {
      state.updates++;
      return {
        set: () => ({
          where: () => ({
            returning: async () => (state.matched ? [{ projectId: "p1" }] : []),
          }),
        }),
      };
    },
  },
}));
vi.mock("@/lib/jira/client", () => ({
  JiraClient: class {
    getProjectStatuses = async () => {
      if (state.remote) return state.remote;
      throw new Error("jira down");
    };
  },
}));
vi.mock("@/lib/secrets", () => ({ decryptSecret: () => "secret" }));

import { refreshStatusMap } from "@/lib/jira/sync";

const stored = [
  {
    id: "1",
    name: "Open",
    category: "new",
    status: "open",
    isDefault: true,
  },
];

describe("refreshStatusMap failure handling", () => {
  beforeEach(() => {
    state.selectError = null;
    state.updates = 0;
    state.matched = true;
    state.remote = null;
    state.row = {
      link: {
        jiraProjectKey: "APP",
        statusMap: stored,
        mappingOverrides: null,
      },
      connection: { baseUrl: "https://example.test", email: "a@b.test" },
    };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("keeps the stored map and writes nothing when Jira fails", async () => {
    await expect(refreshStatusMap("p1")).resolves.toEqual(stored);
    expect(state.updates).toBe(0);
  });

  it("resolves to null instead of throwing when the link can't be read", async () => {
    state.selectError = new Error("db down");
    await expect(refreshStatusMap("p1")).resolves.toBeNull();
  });

  it("skips the write when the rebuilt map equals the stored one", async () => {
    state.remote = [{ id: "1", name: "Open", category: "new" }];
    await expect(refreshStatusMap("p1")).resolves.toEqual(stored);
    expect(state.updates).toBe(0);
  });

  it("writes when Jira reports a new status", async () => {
    state.remote = [
      { id: "1", name: "Open", category: "new" },
      { id: "2", name: "Done", category: "done" },
    ];
    const map = await refreshStatusMap("p1");
    expect(map?.map((e) => e.id)).toEqual(["1", "2"]);
    expect(state.updates).toBe(1);
  });

  it("returns the stored map when a concurrent save won the conditional write", async () => {
    state.remote = [{ id: "9", name: "Other", category: "done" }];
    state.matched = false;
    await expect(refreshStatusMap("p1")).resolves.toEqual(stored);
    expect(state.updates).toBe(1);
  });
});
