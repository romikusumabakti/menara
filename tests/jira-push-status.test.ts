import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  issue: {} as Record<string, unknown>,
  link: {} as Record<string, unknown>,
  remoteStatusId: "1",
  current: null as null | { id: string; name: string; category: string },
  transitions: [] as unknown[],
  transitioned: [] as string[],
  activities: [] as { data: Record<string, string> }[],
  sets: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () =>
            // First select is the issue, the second the project.
            state.issue.id ? [state.issue] : [{ key: "APP" }],
        }),
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        state.sets.push(values);
        return { where: async () => undefined };
      },
    }),
  },
}));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (entry: { data: Record<string, string> }) => {
    state.activities.push(entry);
  },
}));
vi.mock("@/lib/notifications", () => ({
  notifyJiraPushFailed: async () => {},
}));
vi.mock("@/lib/instance-branding", () => ({ getBranding: async () => ({}) }));
vi.mock("@/lib/jira/sync", () => ({
  resolveLink: async () => ({
    link: state.link,
    connection: { flavor: "cloud" },
    credentials: {},
  }),
}));
vi.mock("@/lib/jira/client", () => ({
  JiraError: class extends Error {},
  JiraClient: class {
    getIssue = async () => ({
      key: "APP-1",
      fields: {
        updated: "2026-01-01T00:00:00.000Z",
        status: state.current
          ? {
              id: state.current.id,
              name: state.current.name,
              statusCategory: { key: state.current.category },
            }
          : {
              id: state.remoteStatusId,
              name: "Open",
              statusCategory: { key: "new" },
            },
      },
    });
    getTransitions = async () => state.transitions;
    transitionIssue = async (_id: string, transitionId: string) => {
      state.transitioned.push(transitionId);
      const to = (
        state.transitions as {
          id: string;
          to: { id: string; name: string; statusCategory?: { key: string } };
        }[]
      ).find((tr) => tr.id === transitionId)?.to;
      if (to)
        state.current = {
          id: to.id,
          name: to.name,
          category: to.statusCategory?.key ?? "done",
        };
    };
  },
}));

import { pushIssue } from "@/lib/jira/push";

const map = [
  { id: "1", name: "Open", category: "new", status: "open", isDefault: true },
  {
    id: "5",
    name: "Won't do",
    category: "done",
    status: "closed",
    isDefault: true,
  },
];
const toFive = { id: "t5", to: { id: "5", name: "Won't do" } };
const toClosedDone = {
  id: "tdone",
  to: { id: "6", name: "Done", statusCategory: { key: "done" } },
};

describe("pushStatus", () => {
  beforeEach(() => {
    state.transitioned = [];
    state.activities = [];
    state.sets = [];
    state.remoteStatusId = "1";
    state.current = null;
    state.transitions = [toFive, toClosedDone];
    state.issue = {
      id: "i1",
      jiraIssueId: "10",
      projectId: "p1",
      number: 1,
      jiraKey: "APP-1",
      status: "closed",
      jiraStatusId: "5",
      jiraUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
    };
    state.link = {
      enabled: true,
      pushEnabled: true,
      statusMap: map,
      mappingOverrides: null,
    };
  });

  it("transitions to the exact stored Jira status when a map exists", async () => {
    await pushIssue("i1", ["status"]);
    expect(state.transitioned).toEqual(["t5"]);
  });

  it("makes no call when the remote is already at the target", async () => {
    state.remoteStatusId = "5";
    await pushIssue("i1", ["status"]);
    expect(state.transitioned).toEqual([]);
    expect(state.activities).toEqual([]);
  });

  it("reports no_transition when no transition leads to the target", async () => {
    state.transitions = [toClosedDone];
    await pushIssue("i1", ["status"]);
    expect(state.transitioned).toEqual([]);
    expect(state.activities[0]?.data).toMatchObject({
      fields: "status",
      reason: "no_transition",
    });
  });

  it("reverts the local row to the remote's status after no_transition", async () => {
    state.transitions = [toClosedDone];
    await pushIssue("i1", ["status"]);
    expect(state.sets[0]).toMatchObject({
      status: "open",
      jiraStatusId: "1",
      jiraStatusName: "Open",
      jiraStatusCategory: "new",
    });
  });

  it("records the status Jira landed in after a successful transition", async () => {
    await pushIssue("i1", ["status"]);
    expect(state.sets[0]).toMatchObject({
      jiraStatusId: "5",
      jiraStatusName: "Won't do",
      jiraStatusCategory: "done",
    });
    expect(state.sets[0]).not.toHaveProperty("status");
  });

  it("records the landed status of a non-exact (category) transition", async () => {
    state.link = { ...state.link, statusMap: null };
    await pushIssue("i1", ["status"]);
    expect(state.sets[0]).toMatchObject({
      jiraStatusId: "6",
      jiraStatusName: "Done",
      jiraStatusCategory: "done",
    });
  });

  it("reverts to the remote's status by category when the link has no map", async () => {
    state.link = { ...state.link, statusMap: null };
    state.transitions = [];
    await pushIssue("i1", ["status"]);
    expect(state.sets[0]).toMatchObject({
      status: "open",
      jiraStatusId: "1",
      jiraStatusCategory: "new",
    });
  });

  it("falls back to the category pick when the link has no map", async () => {
    state.link = { ...state.link, statusMap: null };
    await pushIssue("i1", ["status"]);
    expect(state.transitioned).toEqual(["tdone"]);
  });
});
