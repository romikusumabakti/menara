import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type { ActionDefinition } from "@/lib/actions/types";
import type { ProjectRole } from "@/lib/permissions";

// Runs and the mock clock for agents (batch 12a Task 12): acknowledging an
// environment's failed runs (and undoing one's own acknowledgement), its
// run history, and the state of its mock clock. The session-only cores
// gained `…For(scope, …, via?)` variants (no session exists on an agent
// path: requireSession throws here); acknowledgements record the agent's
// via. Acknowledging is a write under the agent environment rule; the
// listing and the clock are reads. The database, SSH and the clock API are
// stand-ins.

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const OTHER_ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e2";
const PROJECT_ID = "0197f3a0-1b2c-7def-8000-0123456789f1";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const RUN_ID = "0197f3a0-1b2c-7def-8000-0123456789c1";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};
const SECRET = "s3cr3t-value";

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  kind: "qa" as string | null,
  activity: [] as Record<string, unknown>[],
  rows: {} as Record<string, Row[]>,
  updated: [] as string[],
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
  const { getTableName } = await import("drizzle-orm");
  const rowsOf = (table: unknown) => {
    const name = getTableName(table as never);
    if (name === "environments") {
      return [{ id: ENV_ID, projectId: PROJECT_ID, kind: state.kind }];
    }
    return state.rows[name] ?? [];
  };
  const query = (rows: () => unknown[]) => {
    const q: Record<string, unknown> = {};
    for (const m of [
      "where",
      "limit",
      "orderBy",
      "innerJoin",
      "leftJoin",
      "leftJoinLateral",
      "groupBy",
      "returning",
    ]) {
      q[m] = () => q;
    }
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => void) =>
      Promise.resolve(rows()).then(resolve, reject);
    return q;
  };
  const handle: Record<string, unknown> = {
    select: () => ({ from: (table: unknown) => query(() => rowsOf(table)) }),
    selectDistinct: () => ({
      from: (table: unknown) => query(() => rowsOf(table)),
    }),
    update: (table: unknown) => ({
      set: () => {
        state.updated.push(getTableName(table as never));
        return query(() => state.rows.updated ?? []);
      },
    }),
  };
  return { db: handle, pgClient: vi.fn() };
});
vi.mock("@/lib/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environments")>()),
  environmentName: vi.fn(async () => "ACME QA"),
  loadEnvironmentWithServers: vi.fn(async () => ({ id: ENV_ID })),
}));
const clock = vi.hoisted(() => ({
  url: "https://clock.example.com/api/clock" as string | null,
}));
vi.mock("@/lib/services", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/services")>()),
  backendService: () => ({
    mockTimeApiUrl: clock.url,
    mockTimeApiKey: SECRET,
    server: { host: "192.0.2.10" },
  }),
}));
const ssh = vi.hoisted(() => ({
  executeRemoteCommand: vi.fn(async () => "2030-01-01T00:00:00Z\n"),
}));
vi.mock("@/lib/ssh", () => ssh);
vi.mock("@/lib/ssh-connect", () => ({ sshTarget: () => ({}) }));

const approvals = vi.hoisted(() => ({
  requestApproval: vi.fn(async () => ({
    id: "approval-1",
    url: "https://ops.example.com/approvals/approval-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
    reused: false,
  })),
  consumeApproval: vi.fn(async () => ({ status: "none" })),
  peekApproval: vi.fn(async () => "none"),
}));
vi.mock("@/lib/approvals/store", () => approvals);

// The project and environment names an agent's input resolves.
vi.mock("@/lib/assistant/viewer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/viewer")>()),
  loadProjectEntries: vi.fn(async () => [
    {
      id: PROJECT_ID,
      key: "ACME",
      name: "Acme",
      group: null,
      description: null,
    },
  ]),
}));
vi.mock("@/lib/environment-slug", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environment-slug")>()),
  resolveEnvironmentBySlug: vi.fn(async (projectId: string, slug: string) =>
    projectId === PROJECT_ID && slug === "qa"
      ? {
          environment: { id: ENV_ID, projectId: PROJECT_ID, slug: "qa" },
          canonicalSlug: "qa",
          viaAlias: false,
        }
      : null
  ),
}));

const home = await import("@/server/services/home");
const environments = await import("@/lib/environments");
const runsService = await import("@/server/services/runs");
const mockTime = await import("@/server/services/mock-time");
const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { permissionFor } = await import("@/lib/actions/permission");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");

function scopeOf(role: ProjectRole | null, orgRole = "engineer"): AccessScope {
  return {
    userId: USER_ID,
    orgRole: (role === "qa" ? "qa" : orgRole) as AccessScope["orgRole"],
    projectRoles: role ? { [PROJECT_ID]: role } : {},
    seesAllProjects: false,
  };
}
const engineer = scopeOf("engineer");
const qa = scopeOf("qa");
const viewer = scopeOf("viewer");

const fetchMock = vi.fn(
  async () =>
    new Response(
      JSON.stringify({
        now: "2030-01-01T00:00:00Z",
        mocked: true,
        frozen: false,
      }),
      { status: 200 }
    )
);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  state.kind = "qa";
  state.activity = [];
  state.rows = {};
  state.updated = [];
  clock.url = "https://clock.example.com/api/clock";
});

const action = (id: string): ActionDefinition => {
  const def = getAction(id);
  if (!def) throw new Error(`no action ${id}`);
  return def;
};

// --- the scope cores ----------------------------------------------------------

describe("acknowledging runs on a scope", () => {
  it("acknowledges as QA (run:acknowledge) and records the via", async () => {
    state.rows.updated = [{ id: RUN_ID }];
    await expect(
      home.acknowledgeAttentionGroupFor(qa, ENV_ID, "backup", VIA)
    ).resolves.toEqual({ success: true, data: { runIds: [RUN_ID] } });
    expect(state.activity).toEqual([
      expect.objectContaining({
        actorId: USER_ID,
        action: "run.acknowledged",
        data: expect.objectContaining({
          environment: "ACME QA",
          key: "backup",
          count: 1,
          viaClient: "ACME Agent",
        }),
      }),
    ]);
  });

  it.each([
    ["viewer", viewer, 403],
    ["no project", scopeOf(null), 404],
  ] as const)("refuses %s", async (_name, scope, status) => {
    await expect(
      home.acknowledgeAttentionGroupFor(scope, ENV_ID, "backup", VIA)
    ).rejects.toMatchObject({ status });
    await expect(
      home.unacknowledgeRunsFor(scope, ENV_ID, [RUN_ID], VIA)
    ).rejects.toMatchObject({ status });
    expect(state.updated).toEqual([]);
  });

  it("undoes the scope person's own acknowledgement with the via", async () => {
    state.rows.updated = [{ id: RUN_ID, key: "backup" }];
    await expect(
      home.unacknowledgeRunsFor(qa, ENV_ID, [RUN_ID], VIA)
    ).resolves.toEqual({ success: true });
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "run.unacknowledged",
        data: expect.objectContaining({ viaClient: "ACME Agent" }),
      }),
    ]);
  });
});

describe("an environment's runs and clock on a scope", () => {
  it("lists runs for a viewer, refuses an invisible project", async () => {
    state.rows.runs = [
      {
        run: { id: RUN_ID, description: "Backup", status: "failed" },
        position: [],
      },
    ];
    const page = await runsService.listEnvironmentRunsPageFor(viewer, ENV_ID);
    expect(page.rows).toEqual([
      expect.objectContaining({ id: RUN_ID, status: "failed" }),
    ]);
    await expect(
      runsService.listEnvironmentRunsPageFor(scopeOf(null), ENV_ID)
    ).rejects.toMatchObject({ status: 404 });
  });

  it("reads a native clock for a viewer, the API key never returned", async () => {
    const state_ = await mockTime.getMockTimeFor(viewer, ENV_ID);
    expect(state_).toEqual({
      mode: "native",
      clock: { now: "2030-01-01T00:00:00Z", mocked: true, frozen: false },
    });
    expect(JSON.stringify(state_)).not.toContain(SECRET);
  });

  it("reads a legacy clock over SSH", async () => {
    clock.url = null;
    await expect(mockTime.getMockTimeFor(viewer, ENV_ID)).resolves.toEqual({
      mode: "legacy",
      clock: { now: "2030-01-01T00:00:00Z", mocked: true, frozen: false },
    });
    expect(ssh.executeRemoteCommand).toHaveBeenCalled();
  });

  it("answers an unreachable clock as a coded failure", async () => {
    fetchMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    await expect(mockTime.getMockTimeFor(viewer, ENV_ID)).rejects.toMatchObject(
      { status: 502, code: "mockTimeClockFailed" }
    );
  });

  it("refuses an invisible project's clock", async () => {
    await expect(
      mockTime.getMockTimeFor(scopeOf(null), ENV_ID)
    ).rejects.toMatchObject({ status: 404 });
  });
});

// --- the actions ----------------------------------------------------------------

const where = { project: "ACME", environment: "qa" };

type Expected = {
  tool: string;
  area: string;
  permission: unknown;
  risk: "read" | "write";
  input: Record<string, unknown>;
  params: Record<string, string | number>;
};

const ACTIONS: Record<string, Expected> = {
  "runs.acknowledge": {
    tool: "acknowledge_failed_runs",
    area: "runs",
    permission: { project: { run: ["acknowledge"] } },
    risk: "write",
    input: { ...where, key: "backup" },
    params: { ...where, key: "backup" },
  },
  "runs.unacknowledge": {
    tool: "unacknowledge_runs",
    area: "runs",
    permission: { project: { run: ["acknowledge"] } },
    risk: "write",
    input: { ...where, runIds: [RUN_ID] },
    params: { ...where, count: 1 },
  },
  "runs.listForEnvironment": {
    tool: "list_environment_runs",
    area: "runs",
    permission: { project: { project: ["read"] } },
    risk: "read",
    input: where,
    params: where,
  },
  "clock.get": {
    tool: "get_mock_time",
    area: "clock",
    permission: { project: { project: ["read"] } },
    risk: "read",
    input: where,
    params: where,
  },
};

describe("the run and clock actions", () => {
  it.each(Object.entries(ACTIONS))(
    "%s: tool name, permission, scope and classification",
    (id, expected) => {
      const def = action(id);
      expect(def.mcpName).toBe(expected.tool);
      expect(def.area).toBe(expected.area);
      // Acknowledging is triage on run records (Ruling 32): no environment
      // rule, checked on the environment's project.
      if (expected.risk === "write") {
        expect(def.environment).toBe("none");
        expect(def.projectOf).toBeTypeOf("function");
      } else {
        expect(def.environment).toBe("agentRule");
        expect(def.environmentOf).toBeTypeOf("function");
      }
      expect(def.strong).toBe(false);
      expect(def.mcpTitle).toMatch(/\S/);
      const input = def.input.parse(expected.input);
      expect(permissionFor(def, input)).toEqual(expected.permission);
      expect(def.risk).toBe(expected.risk);
      // Acknowledging is triage: the issues scope (see lib/mcp/tool-access).
      expect(actionScope(def)).toBe(
        expected.risk === "read" ? "read" : "issues:write"
      );
      expect(needsApproval(def, input, { kind: "qa" }, qa)).toEqual({
        needed: false,
        reasons: [],
      });
      const summary = def.summary(input);
      expect(summary).toMatchObject({
        titleKey: `actions.${id}`,
        params: expected.params,
        target: "ACME/qa",
        environment: "qa",
      });
    }
  );

  it("titles every action in 5 locales", () => {
    for (const locale of ["ar", "en", "es", "id", "zh"]) {
      const messages = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as Record<string, Record<string, Record<string, string>>>;
      for (const id of Object.keys(ACTIONS)) {
        const [area = "", verb = ""] = id.split(".");
        expect(messages.actions?.[area]?.[verb], `${locale} ${id}`).toMatch(
          /\S/
        );
      }
    }
  });

  it("acknowledges on demo and prod without an approval (no environment rule)", () => {
    const def = action("runs.acknowledge");
    const input = def.input.parse(ACTIONS["runs.acknowledge"]?.input);
    for (const kind of ["demo", "prod", null] as const) {
      expect(
        needsApproval(def, input, kind ? { kind } : null, engineer)
      ).toEqual({ needed: false, reasons: [] });
    }
  });
});

describe("running the run and clock actions", () => {
  const caller = (scope: AccessScope) => ({
    scope,
    via: VIA,
    bindingKey: "client-1",
  });

  it("acknowledges a failure group on qa without an approval", async () => {
    state.rows.updated = [{ id: RUN_ID }];
    await expect(
      runAgentAction(caller(qa), "runs.acknowledge", {
        ...where,
        key: "backup",
      })
    ).resolves.toEqual({
      status: "ok",
      output: { acknowledged: 1, runIds: [RUN_ID] },
    });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "run.acknowledged",
        data: expect.objectContaining({ viaClient: "ACME Agent" }),
      }),
    ]);
  });

  it("acknowledges an engineer's prod failures without an approval", async () => {
    state.kind = "prod";
    state.rows.updated = [{ id: RUN_ID }];
    await expect(
      runAgentAction(caller(engineer), "runs.acknowledge", {
        ...where,
        key: "backup",
      })
    ).resolves.toMatchObject({ status: "ok" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("refuses a viewer before anything changes", async () => {
    await expect(
      runAgentAction(caller(viewer), "runs.acknowledge", {
        ...where,
        key: "backup",
      })
    ).resolves.toMatchObject({ status: "refused", code: "forbidden" });
    expect(state.updated).toEqual([]);
  });

  it("lists runs with their descriptions filtered for secrets", async () => {
    state.rows.runs = [
      {
        run: {
          id: RUN_ID,
          kind: "backup",
          description: `Backup with PGPASSWORD=${SECRET}`,
          status: "failed",
          runAt: new Date("2026-12-01T00:00:00Z"),
          completedAt: null,
          acknowledgedAt: null,
        },
        userId: USER_ID,
        userName: "Ada",
        position: [],
      },
    ];
    const listed = await runAgentAction(
      caller(viewer),
      "runs.listForEnvironment",
      where
    );
    expect(listed).toMatchObject({
      status: "ok",
      output: {
        runs: [
          expect.objectContaining({
            runId: RUN_ID,
            kind: "backup",
            status: "failed",
            by: "Ada",
          }),
        ],
      },
    });
    expect(JSON.stringify(listed)).not.toContain(SECRET);
  });

  it("reads the clock of the environment the runner checked", async () => {
    await expect(
      runAgentAction(caller(viewer), "clock.get", where)
    ).resolves.toEqual({
      status: "ok",
      output: {
        mode: "native",
        clock: { now: "2030-01-01T00:00:00Z", mocked: true, frozen: false },
      },
    });
  });

  it("acts on ctx.environment, not a fresh resolution", async () => {
    const def = action("clock.get");
    await def.run(viewer, def.input.parse(where), {
      via: VIA,
      environment: { id: OTHER_ENV_ID, kind: "qa" },
    });
    expect(environments.loadEnvironmentWithServers).toHaveBeenCalledWith(
      OTHER_ENV_ID
    );
  });
});
