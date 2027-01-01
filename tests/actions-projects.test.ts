import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type { OrgRole, ProjectRole } from "@/lib/permissions";
import en from "@/messages/en.json";

// Projects, groups, members and sources for agents (batch 12b Task 6): the
// actions run the scope-taking cores the project routes call
// (`…For(scope, …, via?)`), against a fake database that answers each query
// from a queue, in call order. Editing a project's default server and
// deleting a project are strong org rights: an agent's call stands on its
// strong approval, as the UI's on a strong sign-in. Merging and deleting a
// group, and deleting a project, cannot be undone.

const ME = "0197f3a0-1b2c-7def-8000-0123456789a9";
const ANA = "0197f3a0-1b2c-7def-8000-0123456789b1";
const P = "0197f3a0-1b2c-7def-8000-0123456789f1";
const SERVER = "0197f3a0-1b2c-7def-8000-0123456789e1";
const G1 = "0197f3a0-1b2c-7def-8000-0123456789d1";
const G2 = "0197f3a0-1b2c-7def-8000-0123456789d2";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};

const state = vi.hoisted(() => ({
  activity: [] as Record<string, unknown>[],
  /** The rows each select answers, in call order (the fake ignores `where`). */
  selects: [] as unknown[][],
  /** The rows each insert/update/delete `returning` answers, in call order. */
  returns: [] as unknown[][],
  writes: [] as { op: string; table: string; values?: unknown }[],
  failInsert: undefined as unknown,
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => {
    throw new Error("An agent call has no session");
  }),
  getServerSession: vi.fn(async () => null),
}));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.activity.push(input);
  },
}));
vi.mock("@/lib/db", async () => {
  const { getTableName: nameOf } = await import("drizzle-orm");
  const select = () => {
    const q: Record<string, unknown> = {};
    for (const m of [
      "from",
      "where",
      "orderBy",
      "groupBy",
      "leftJoin",
      "innerJoin",
      "limit",
      "for",
    ]) {
      q[m] = () => q;
    }
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve(state.selects.shift() ?? []).then(resolve);
    return q;
  };
  const write = (op: string) => (table: unknown) => {
    const entry: { op: string; table: string; values?: unknown } = {
      op,
      table: nameOf(table as never),
    };
    state.writes.push(entry);
    const q: Record<string, unknown> = {};
    q.values = (values: unknown) => {
      entry.values = values;
      return q;
    };
    q.set = (values: unknown) => {
      entry.values = values;
      return q;
    };
    q.where = () => q;
    q.onConflictDoNothing = () => q;
    q.returning = async () => {
      if (op === "insert" && state.failInsert) throw state.failInsert;
      return state.returns.shift() ?? [];
    };
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (resolve: (v: unknown) => unknown) => {
      if (op === "insert" && state.failInsert) {
        return Promise.reject(state.failInsert).then(resolve);
      }
      return Promise.resolve(undefined).then(resolve);
    };
    return q;
  };
  const handle: Record<string, unknown> = {
    select,
    insert: write("insert"),
    update: write("update"),
    delete: write("delete"),
    execute: async () => [],
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(handle),
  };
  return { db: handle, pgClient: vi.fn() };
});
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));

const projectSources = vi.hoisted(() => ({
  loadProjectSources: vi.fn(async () => []),
  insertProjectService: vi.fn(async () => true),
  deleteProjectService: vi.fn(async () => "deleted"),
  getComponentBranch: vi.fn(async () => null),
  upsertComponentBranch: vi.fn(async () => undefined),
}));
vi.mock("@/lib/project-sources", () => projectSources);
const catalog = vi.hoisted(() => ({
  getService: vi.fn(async (): Promise<unknown> => ({ key: "core-web" })),
  isProjectService: vi.fn(async () => true),
}));
vi.mock("@/lib/service-catalog", () => catalog);

const consumed = vi.hoisted(() => ({
  consumedApproval: vi.fn(
    async (): Promise<{ strong: boolean } | null> => null
  ),
  verifiedStrongReadGrant: vi.fn(async () => false),
}));
vi.mock("@/lib/approvals/consumed", () => consumed);
const approvals = vi.hoisted(() => ({
  requestApproval: vi.fn(async () => ({
    id: "approval-1",
    url: "https://ops.example.com/approvals/approval-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
    reused: false,
  })),
  consumeApproval: vi.fn(
    async (): Promise<{ status: string; id?: string }> => ({ status: "none" })
  ),
  peekApproval: vi.fn(async () => "none"),
  activeStrongReadGrant: vi.fn(async () => null),
  recentlyDeniedStrongReadGrant: vi.fn(async () => null),
  requestStrongReadGrant: vi.fn(),
}));
vi.mock("@/lib/approvals/store", () => approvals);

const { PROJECT_ACTIONS, REFUSALS } = await import(
  "@/lib/actions/areas/projects"
);
const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");
const catalogService = await import("@/server/services/project-catalog");

function scopeOf(
  orgRole: OrgRole,
  projectRole?: ProjectRole,
  strongSignIn?: boolean
): AccessScope {
  return {
    userId: ME,
    orgRole,
    projectRoles: projectRole ? { [P]: projectRole } : {},
    seesAllProjects: orgRole === "admin",
    ...(strongSignIn !== undefined && { strongSignIn }),
  };
}
const admin = scopeOf("admin", "engineer");
const infra = scopeOf("infra", "engineer");
const engineer = scopeOf("engineer", "engineer");
const qa = scopeOf("qa", "qa");
const staff = scopeOf("staff");
const strongAdminUi = scopeOf("admin", "engineer", true);
const weakAdminUi = scopeOf("admin", "engineer", false);
const caller = (scope: AccessScope) => ({
  scope,
  via: VIA,
  bindingKey: "client-1",
});

function action(id: string) {
  const def = getAction(id);
  if (!def) throw new Error(`missing action ${id}`);
  return def;
}

/** A consumed approval the store reads back (strong or not). */
function approved(strong: boolean) {
  approvals.consumeApproval.mockResolvedValue({
    status: "consumed",
    id: "approval-7",
  });
  consumed.consumedApproval.mockResolvedValue({ strong });
}

const projectRow = (over: Record<string, unknown> = {}) => ({
  id: P,
  key: "ACME",
  name: "Acme",
  description: null,
  groupId: null,
  defaultServerId: null,
  ...over,
});
const groupRow = (id: string, name: string, rank = "a0") => ({
  id,
  name,
  rank,
});

beforeEach(() => {
  vi.clearAllMocks();
  state.activity = [];
  state.selects = [];
  state.returns = [];
  state.writes = [];
  state.failInsert = undefined;
  approvals.consumeApproval.mockResolvedValue({ status: "none" });
  consumed.consumedApproval.mockResolvedValue(null);
  catalog.getService.mockResolvedValue({ key: "core-web" });
  catalog.isProjectService.mockResolvedValue(true);
  projectSources.insertProjectService.mockResolvedValue(true);
  projectSources.deleteProjectService.mockResolvedValue("deleted");
});

const IDS = [
  "projects.add",
  "projects.edit",
  "projects.remove",
  "projectGroups.list",
  "projectGroups.create",
  "projectGroups.rename",
  "projectGroups.reorder",
  "projectGroups.merge",
  "projectGroups.delete",
  "projectMembers.list",
  "projectMembers.candidates",
  "projectMembers.add",
  "projectMembers.remove",
  "projectSources.list",
  "projectSources.add",
  "projectSources.remove",
  "projectSources.setComponentBranch",
];
const READS = [
  "projectGroups.list",
  "projectMembers.list",
  "projectMembers.candidates",
  "projectSources.list",
];

describe("the project actions' definitions", () => {
  it("registers the seventeen actions in the projects area", () => {
    expect(PROJECT_ACTIONS.map((a) => a.id)).toEqual(IDS);
    for (const id of IDS) expect(action(id).area).toBe("projects");
  });

  it("maps the projects area to people:write for writes, read for reads", () => {
    for (const id of IDS) {
      expect(actionScope(action(id)), id).toBe(
        READS.includes(id) ? "read" : "people:write"
      );
    }
  });

  it("asks an approval only for the strong and the irreversible", () => {
    const reasons = (id: string, input: unknown = {}) =>
      needsApproval(action(id), input, null, admin).reasons;
    expect(reasons("projects.add")).toEqual([]);
    expect(reasons("projects.edit", { projectId: P, name: "Acme" })).toEqual(
      []
    );
    expect(
      reasons("projects.edit", { projectId: P, defaultServerId: SERVER })
    ).toEqual(["strong"]);
    expect(
      reasons("projects.edit", { projectId: P, defaultServerId: null })
    ).toEqual(["strong"]);
    expect(reasons("projects.remove")).toEqual(["irreversible", "strong"]);
    // What the agent reads, and what the person who approves reads.
    expect(action("projects.remove").description).toContain("chat");
    expect(en.actions.projects.remove).toContain("chat");
    expect(reasons("projectGroups.merge")).toEqual(["irreversible"]);
    expect(reasons("projectGroups.delete")).toEqual(["irreversible"]);
    for (const id of [
      "projectGroups.create",
      "projectGroups.rename",
      "projectGroups.reorder",
      "projectMembers.add",
      "projectMembers.remove",
      "projectSources.add",
      "projectSources.remove",
      "projectSources.setComponentBranch",
      ...READS,
    ]) {
      expect(needsApproval(action(id), {}, null, admin).needed, id).toBe(false);
    }
  });
});

describe("creating a project", () => {
  const input = { name: "Acme", key: "acme" };

  it("lets an engineer create one and makes them its member", async () => {
    state.returns = [[projectRow()]];
    state.selects = [[{ name: "Eve" }], [{ name: "Eve" }]];
    const result = await runAgentAction(
      caller(engineer),
      "projects.add",
      input
    );
    expect(result).toMatchObject({
      status: "ok",
      output: { project: { id: P, key: "ACME", name: "Acme" } },
    });
    expect(state.writes.map((w) => `${w.op} ${w.table}`)).toEqual([
      "insert projects",
      "insert project_members",
      "insert chat_conversations",
    ]);
    expect(state.activity.map((a) => a.action)).toEqual([
      "member.added",
      "project.created",
    ]);
    expect(state.activity[1]?.data).toMatchObject({
      key: "ACME",
      viaChannel: "mcp",
      viaClientId: "client-1",
    });
  });

  it("refuses a QA before anything is written", async () => {
    expect(
      await runAgentAction(caller(qa), "projects.add", input)
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(state.writes).toEqual([]);
  });

  it("answers a taken key as the coded keyTaken", async () => {
    state.failInsert = Object.assign(new Error("duplicate"), {
      code: "23505",
    });
    expect(
      await runAgentAction(caller(admin), "projects.add", input)
    ).toMatchObject({ status: "refused", code: "keyTaken" });
  });

  it("refuses a malformed key by the input schema", async () => {
    expect(
      await runAgentAction(caller(admin), "projects.add", {
        name: "Acme",
        key: "1",
      })
    ).toMatchObject({ status: "refused", code: "invalidInput" });
  });

  it("serves the UI's scope the same core (admins create too)", async () => {
    state.returns = [[projectRow()]];
    state.selects = [[{ name: "Ada" }], [{ name: "Ada" }]];
    expect(
      await catalogService.addProjectFor(strongAdminUi, input)
    ).toMatchObject({ success: true });
    // A UI call records no via.
    expect(state.activity[1]?.data).not.toHaveProperty("viaChannel");
  });
});

describe("editing a project", () => {
  const edit = { projectId: P, name: "Acme Two" };
  // The core reads the project before the update.
  const stored = () => [
    {
      name: "Acme",
      key: "ACME",
      description: null,
      defaultServerId: null,
      groupId: null,
    },
  ];

  it("runs without an approval when the default server stays", async () => {
    state.selects = [stored()];
    state.returns = [[projectRow({ name: "Acme Two" })]];
    const result = await runAgentAction(
      caller(engineer),
      "projects.edit",
      edit
    );
    expect(result).toMatchObject({
      status: "ok",
      output: { project: { name: "Acme Two" } },
    });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(state.activity[0]).toMatchObject({
      action: "project.edited",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
  });

  it("waits for a strong approval when the default server changes", async () => {
    const input = { projectId: P, defaultServerId: SERVER };
    expect(
      await runAgentAction(caller(admin), "projects.edit", input)
    ).toMatchObject({ status: "approvalRequired", approvalId: "approval-1" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ strong: true })
    );
    expect(state.writes).toEqual([]);

    approved(true);
    state.selects = [stored(), [{ name: "Server One" }]];
    state.returns = [[projectRow({ defaultServerId: SERVER })]];
    const result = await runAgentAction(caller(admin), "projects.edit", input);
    expect(result).toMatchObject({
      status: "ok",
      output: { project: { defaultServerId: SERVER } },
    });
    expect(state.activity[0]).toMatchObject({
      action: "project.defaultServerChanged",
      data: expect.objectContaining({
        server: "Server One",
        approvalId: "approval-7",
      }),
    });
  });

  it("refuses an approval decided without a strong sign-in", async () => {
    approved(false);
    expect(
      await runAgentAction(caller(admin), "projects.edit", {
        projectId: P,
        defaultServerId: SERVER,
      })
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
    expect(state.writes).toEqual([]);
  });

  it("refuses a role without server:manage before any approval row exists", async () => {
    expect(
      await runAgentAction(caller(engineer), "projects.edit", {
        projectId: P,
        defaultServerId: SERVER,
      })
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("keeps the core's defaultServerForbidden for the UI's engineer", async () => {
    await expect(
      catalogService.editProjectFor(scopeOf("engineer", "engineer", true), P, {
        defaultServerId: null,
      })
    ).rejects.toMatchObject({ code: "defaultServerForbidden" });
    expect(state.writes).toEqual([]);
  });

  it("lets infra (server:manage) set it behind a strong approval", async () => {
    approved(true);
    state.selects = [stored(), [{ name: "Server One" }]];
    state.returns = [[projectRow({ defaultServerId: SERVER })]];
    expect(
      await runAgentAction(caller(infra), "projects.edit", {
        projectId: P,
        defaultServerId: SERVER,
      })
    ).toMatchObject({ status: "ok" });
  });

  it("refuses a QA, and a project the person cannot see", async () => {
    expect(
      await runAgentAction(caller(qa), "projects.edit", edit)
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(
      await runAgentAction(caller(scopeOf("engineer")), "projects.edit", edit)
    ).toMatchObject({ status: "refused", code: "notFound" });
  });

  it("serves the UI's session scope the same core", async () => {
    state.selects = [stored(), [{ name: "Server One" }]];
    state.returns = [[projectRow({ defaultServerId: SERVER })]];
    expect(
      await catalogService.editProjectFor(strongAdminUi, P, {
        defaultServerId: SERVER,
      })
    ).toMatchObject({ success: true });
    await expect(
      catalogService.editProjectFor(weakAdminUi, P, {
        defaultServerId: SERVER,
      })
    ).rejects.toMatchObject({ code: "strong_sign_in_required" });
  });
});

describe("deleting a project", () => {
  // The core's selects, in order: a release, the Assistant's database login,
  // the DB client's logins, the variables.
  const queries = (variables: unknown[] = []) => [[], [], [], variables];

  it("waits for a strong, irreversible approval, then deletes", async () => {
    expect(
      await runAgentAction(caller(admin), "projects.remove", { projectId: P })
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ strong: true })
    );
    expect(state.writes).toEqual([]);

    approved(true);
    state.selects = queries();
    state.returns = [[{ id: P, name: "Acme", key: "ACME" }]];
    expect(
      await runAgentAction(caller(admin), "projects.remove", { projectId: P })
    ).toEqual({ status: "ok", output: {} });
    expect(state.activity[0]).toMatchObject({
      action: "project.deleted",
      data: expect.objectContaining({ key: "ACME", viaChannel: "mcp" }),
    });
  });

  it("refuses an approval decided without a strong sign-in, and an engineer", async () => {
    approved(false);
    expect(
      await runAgentAction(caller(admin), "projects.remove", { projectId: P })
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
    expect(
      await runAgentAction(caller(engineer), "projects.remove", {
        projectId: P,
      })
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(state.writes).toEqual([]);
  });

  it("refuses while releases exist", async () => {
    approved(true);
    state.selects = [[{ id: "release-1" }]];
    expect(
      await runAgentAction(caller(admin), "projects.remove", { projectId: P })
    ).toMatchObject({ status: "refused", code: "projectHasReleases" });
    expect(state.writes).toEqual([]);
  });

  it("refuses escrowed variables unless the admin confirms their deletion", async () => {
    approved(true);
    const escrowed = [
      {
        environmentId: "env-1",
        environment: "prod",
        name: "KEY",
        escrow: true,
      },
    ];
    state.selects = queries(escrowed);
    expect(
      await runAgentAction(caller(admin), "projects.remove", { projectId: P })
    ).toMatchObject({
      status: "refused",
      code: "projectHasEscrowedVariables",
    });
    expect(state.writes).toEqual([]);

    state.selects = queries(escrowed);
    state.returns = [[{ id: P, name: "Acme", key: "ACME" }]];
    approvals.consumeApproval.mockClear();
    consumed.consumedApproval.mockClear();
    expect(
      await runAgentAction(caller(admin), "projects.remove", {
        projectId: P,
        confirmEscrowedDeletion: true,
      })
    ).toMatchObject({ status: "ok" });
    expect(state.activity[0]?.data).toMatchObject({
      confirmEscrowedDeletion: "true",
    });
    // The integration:manage check re-reads the consumed approval (a select);
    // it never consumes or asks for a second one.
    expect(approvals.consumeApproval).toHaveBeenCalledTimes(1);
    expect(consumed.consumedApproval.mock.calls.length).toBeGreaterThanOrEqual(
      2
    );
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("serves the UI's session scope the same core", async () => {
    state.selects = queries();
    state.returns = [[{ id: P, name: "Acme", key: "ACME" }]];
    expect(await catalogService.removeProjectFor(strongAdminUi, P)).toEqual({
      success: true,
    });
    await expect(
      catalogService.removeProjectFor(weakAdminUi, P)
    ).rejects.toMatchObject({ code: "strong_sign_in_required" });
  });
});

describe("project groups", () => {
  it("lists the groups for anyone who works with projects, not staff", async () => {
    state.selects = [[{ ...groupRow(G1, "Clients"), projectCount: 2 }]];
    expect(
      await runAgentAction(caller(engineer), "projectGroups.list", {})
    ).toMatchObject({
      status: "ok",
      output: { groups: [{ id: G1, name: "Clients", projectCount: 2 }] },
    });
    expect(
      await runAgentAction(caller(staff), "projectGroups.list", {})
    ).toMatchObject({ status: "refused", code: "forbidden" });
  });

  it("creates, renames and reorders without an approval (admin only)", async () => {
    state.selects = [[], []];
    state.returns = [[groupRow(G1, "Clients")]];
    expect(
      await runAgentAction(caller(admin), "projectGroups.create", {
        name: "Clients",
      })
    ).toMatchObject({ status: "ok", output: { group: { name: "Clients" } } });
    expect(state.activity[0]).toMatchObject({
      action: "projectGroup.created",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });

    state.selects = [[groupRow(G1, "Clients")], []];
    state.returns = [[groupRow(G1, "Teams")]];
    expect(
      await runAgentAction(caller(admin), "projectGroups.rename", {
        groupId: G1,
        name: "Teams",
      })
    ).toMatchObject({ status: "ok", output: { group: { name: "Teams" } } });

    state.selects = [[groupRow(G1, "Teams")], [{ rank: "a1" }], []];
    state.returns = [[groupRow(G1, "Teams", "a2")]];
    expect(
      await runAgentAction(caller(admin), "projectGroups.reorder", {
        groupId: G1,
        after: G2,
      })
    ).toMatchObject({ status: "ok", output: { group: { rank: "a2" } } });
    expect(approvals.requestApproval).not.toHaveBeenCalled();

    for (const scope of [engineer, infra]) {
      expect(
        await runAgentAction(caller(scope), "projectGroups.create", {
          name: "Clients",
        })
      ).toMatchObject({ status: "refused", code: "forbidden" });
    }
  });

  it("refuses a taken name, a missing group and a self-merge with their codes", async () => {
    state.selects = [[{ id: G2 }]];
    expect(
      await runAgentAction(caller(admin), "projectGroups.create", {
        name: "Clients",
      })
    ).toMatchObject({ status: "refused", code: "groupNameTaken" });

    state.selects = [[]];
    expect(
      await runAgentAction(caller(admin), "projectGroups.rename", {
        groupId: G1,
        name: "Teams",
      })
    ).toMatchObject({ status: "refused", code: "groupNotFound" });

    approved(false);
    expect(
      await runAgentAction(caller(admin), "projectGroups.merge", {
        from: G1,
        into: G1,
      })
    ).toMatchObject({ status: "refused", code: "groupMergeSelf" });
  });

  it("merges and deletes only after an irreversible approval", async () => {
    expect(
      await runAgentAction(caller(admin), "projectGroups.merge", {
        from: G1,
        into: G2,
      })
    ).toMatchObject({ status: "approvalRequired" });
    expect(
      await runAgentAction(caller(admin), "projectGroups.delete", {
        groupId: G1,
      })
    ).toMatchObject({ status: "approvalRequired" });
    expect(state.writes).toEqual([]);

    approved(false);
    state.selects = [[groupRow(G1, "Old")], [groupRow(G2, "New")]];
    state.returns = [[{ id: P }]];
    expect(
      await runAgentAction(caller(admin), "projectGroups.merge", {
        from: G1,
        into: G2,
      })
    ).toMatchObject({ status: "ok", output: { group: { id: G2 } } });
    expect(state.activity[0]).toMatchObject({
      action: "projectGroup.merged",
      data: expect.objectContaining({ count: 1, approvalId: "approval-7" }),
    });

    state.selects = [[groupRow(G1, "Old")], [{ count: 3 }]];
    expect(
      await runAgentAction(caller(admin), "projectGroups.delete", {
        groupId: G1,
      })
    ).toEqual({ status: "ok", output: { id: G1 } });
  });
});

describe("project members", () => {
  it("lists members and candidates for a member:manage holder", async () => {
    state.selects = [
      [
        {
          userId: ANA,
          name: "Ana",
          image: null,
          email: "ana@acme.test",
          role: "qa",
        },
      ],
    ];
    expect(
      await runAgentAction(caller(engineer), "projectMembers.list", {
        projectId: P,
      })
    ).toMatchObject({
      status: "ok",
      output: { members: [{ userId: ANA, orgRole: "qa" }] },
    });
    state.selects = [
      [{ id: ANA, name: "Ana", email: "ana@acme.test", image: null }],
    ];
    expect(
      await runAgentAction(caller(engineer), "projectMembers.candidates", {
        projectId: P,
      })
    ).toMatchObject({
      status: "ok",
      output: { candidates: [{ id: ANA, email: "ana@acme.test" }] },
    });
    expect(
      await runAgentAction(caller(qa), "projectMembers.list", { projectId: P })
    ).toMatchObject({ status: "refused", code: "forbidden" });
  });

  it("adds and removes a member without an approval, recording the channel", async () => {
    state.returns = [[{ userId: ANA }]];
    state.selects = [[{ name: "Ana" }], [{ name: "Acme" }]];
    expect(
      await runAgentAction(caller(engineer), "projectMembers.add", {
        projectId: P,
        userId: ANA,
      })
    ).toEqual({ status: "ok", output: {} });
    expect(state.activity[0]).toMatchObject({
      action: "member.added",
      data: { user: "Ana", project: "Acme", viaChannel: "mcp" },
    });

    state.selects = [[{ name: "Ana" }], [{ name: "Acme" }]];
    expect(
      await runAgentAction(caller(engineer), "projectMembers.remove", {
        projectId: P,
        userId: ANA,
      })
    ).toEqual({ status: "ok", output: {} });
    expect(state.activity[1]).toMatchObject({ action: "member.removed" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("logs nothing when the person is already a member", async () => {
    state.returns = [[]];
    await runAgentAction(caller(engineer), "projectMembers.add", {
      projectId: P,
      userId: ANA,
    });
    expect(state.activity).toEqual([]);
  });

  it("answers a failed insert as errorGeneric", async () => {
    state.failInsert = new Error("foreign key");
    expect(
      await runAgentAction(caller(engineer), "projectMembers.add", {
        projectId: P,
        userId: ANA,
      })
    ).toMatchObject({ status: "refused", code: "errorGeneric" });
  });

  it("is not found on a project the person cannot see", async () => {
    expect(
      await runAgentAction(caller(scopeOf("engineer")), "projectMembers.add", {
        projectId: P,
        userId: ANA,
      })
    ).toMatchObject({ status: "refused", code: "notFound" });
  });
});

describe("project sources", () => {
  const source = { projectId: P, componentKey: "core-web" };

  it("lists the sources for an environment:update holder", async () => {
    projectSources.loadProjectSources.mockResolvedValue([
      { componentKey: "core-web", inUse: false } as never,
    ]);
    expect(
      await runAgentAction(caller(engineer), "projectSources.list", {
        projectId: P,
      })
    ).toMatchObject({
      status: "ok",
      output: { sources: [{ componentKey: "core-web" }] },
    });
    expect(
      await runAgentAction(caller(qa), "projectSources.list", { projectId: P })
    ).toMatchObject({ status: "refused", code: "forbidden" });
  });

  it("adds a source, logging only a real add", async () => {
    state.selects = [[{ name: "Acme" }]];
    expect(
      await runAgentAction(caller(engineer), "projectSources.add", source)
    ).toEqual({ status: "ok", output: { added: true } });
    expect(state.activity[0]).toMatchObject({
      action: "project.sourceAdded",
      data: expect.objectContaining({
        service: "core-web",
        viaChannel: "mcp",
      }),
    });

    projectSources.insertProjectService.mockResolvedValue(false);
    expect(
      await runAgentAction(caller(engineer), "projectSources.add", source)
    ).toEqual({ status: "ok", output: { added: false } });
    expect(state.activity).toHaveLength(1);
  });

  it("refuses an unregistered service with componentNotFound", async () => {
    catalog.getService.mockResolvedValue(null);
    expect(
      await runAgentAction(caller(engineer), "projectSources.add", source)
    ).toMatchObject({ status: "refused", code: "componentNotFound" });
    expect(projectSources.insertProjectService).not.toHaveBeenCalled();
  });

  it("refuses removing a source an environment still deploys, without an approval", async () => {
    projectSources.deleteProjectService.mockResolvedValue("inUse");
    expect(
      await runAgentAction(caller(engineer), "projectSources.remove", source)
    ).toMatchObject({ status: "refused", code: "sourceInUse" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(state.activity).toEqual([]);
  });

  it("removes a source and sets its default branch", async () => {
    state.selects = [[{ name: "Acme" }]];
    expect(
      await runAgentAction(caller(engineer), "projectSources.remove", source)
    ).toEqual({ status: "ok", output: { removed: true } });

    state.selects = [[{ name: "Acme" }]];
    expect(
      await runAgentAction(
        caller(engineer),
        "projectSources.setComponentBranch",
        { ...source, branch: "release/2026" }
      )
    ).toEqual({ status: "ok", output: { changed: true } });
    expect(projectSources.upsertComponentBranch).toHaveBeenCalledWith({
      ...source,
      branch: "release/2026",
      userId: ME,
    });
    expect(state.activity[1]).toMatchObject({
      action: "project.defaultBranchChanged",
      data: expect.objectContaining({ to: "release/2026" }),
    });
  });

  it("refuses a branch for a service outside the sources, and a bad branch", async () => {
    catalog.isProjectService.mockResolvedValue(false);
    expect(
      await runAgentAction(
        caller(engineer),
        "projectSources.setComponentBranch",
        { ...source, branch: "main" }
      )
    ).toMatchObject({ status: "refused", code: "componentNotInSources" });
    expect(
      await runAgentAction(
        caller(engineer),
        "projectSources.setComponentBranch",
        { ...source, branch: "a..b" }
      )
    ).toMatchObject({ status: "refused", code: "invalidInput" });
  });
});

describe("the refusal codes", () => {
  const SERVICES = [
    "project-catalog",
    "project-groups",
    "project-members",
    "project-sources",
  ].map((name) => readFileSync(`server/services/${name}.ts`, "utf8"));

  it.each(["ar", "en", "es", "id", "zh"])(
    "words every code the project actions can emit in %s",
    (locale) => {
      const messages = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as { actionErrors?: Record<string, unknown> };
      for (const code of Object.keys(REFUSALS)) {
        expect(messages.actionErrors?.[code], `${locale} ${code}`).toBeTypeOf(
          "string"
        );
      }
    }
  );

  it("lists every code the cores throw", () => {
    const thrown = new Set<string>();
    for (const source of SERVICES) {
      for (const match of source.matchAll(
        /CodedHTTPException\(\s*\d+,\s*"(\w+)"/g
      )) {
        if (match[1]) thrown.add(match[1]);
      }
      for (const match of source.matchAll(/refuse\(\s*"(\w+)"\s*\)/g)) {
        if (match[1]) thrown.add(match[1]);
      }
      // A coded ForbiddenError names its code as the last argument.
      for (const match of source.matchAll(
        /ForbiddenError\([^)]*"(\w+)"\s*\)/g
      )) {
        if (match[1]) thrown.add(match[1]);
      }
    }
    for (const code of thrown) {
      expect(Object.keys(REFUSALS), code).toContain(code);
    }
  });
});
