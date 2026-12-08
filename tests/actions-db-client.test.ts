import { readFileSync } from "node:fs";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type {
  ActionDefinition,
  ActionVia,
  EnvironmentKind,
} from "@/lib/actions/types";
import { REDACTED_LINE } from "@/lib/assistant/secret-filter";
import {
  type OrgRole,
  type ProjectPermissions,
  projectRoleForOrgRole,
} from "@/lib/permissions";

// The DB client actions for agents (spec Goal 5b, batch 12a Ruling 3)
// through the agent runner: the old tool names, the DB client's own level
// rule (no agent environment refusal; the read login refuses writes), the
// approval standing in for the typed confirm (and passed back as the
// confirm), the agent's via on every call, and results that are not masked.
// The cores are stubbed here; tests/actions-db-client-scratch.test.ts runs
// them on a real Postgres.

const ENV_ID = "0197f3a0-1b2c-7def-8000-00000000e0e1";
const PROJECT = "0197f3a0-1b2c-7def-8000-0000000000a1";
const DB = "acme_qa";

type Row = {
  id: string;
  userId: string;
  channel: string;
  bindingKey: string;
  actionId: string;
  inputHash: string;
  status: "pending" | "approved" | "denied" | "expired" | "consumed";
  summary: unknown;
  reasons: string[];
};

const state = vi.hoisted(() => ({
  kind: "dev" as string | null,
  // The login the call would run on; undefined: the level's (no fallback).
  login: undefined as "full" | "data" | "read" | null | undefined,
  rows: [] as Row[],
}));

type Binding = Pick<
  Row,
  "userId" | "channel" | "bindingKey" | "actionId" | "inputHash"
>;
const matches = (row: Row, b: Binding) =>
  row.userId === b.userId &&
  row.channel === b.channel &&
  row.bindingKey === b.bindingKey &&
  row.actionId === b.actionId &&
  row.inputHash === b.inputHash;

const requestApproval = vi.fn(
  async (input: {
    scope: AccessScope;
    via: ActionVia;
    action: ActionDefinition;
    input: unknown;
    inputHash: string;
    reasons: string[];
  }) => {
    const binding: Binding = {
      userId: input.scope.userId,
      channel: input.via.channel,
      bindingKey:
        (input.via.channel === "mcp"
          ? input.via.clientId
          : input.via.conversationId) ?? "",
      actionId: input.action.id,
      inputHash: input.inputHash,
    };
    const id = `approval-${state.rows.length + 1}`;
    state.rows.push({
      id,
      ...binding,
      status: "pending",
      summary: input.action.summary(input.input),
      reasons: input.reasons,
    });
    return {
      id,
      url: `https://ops.example.com/approvals/${id}`,
      expiresAt: new Date("2026-12-07T10:10:00Z"),
      reused: false,
    };
  }
);

const consumeApproval = vi.fn(async (binding: Binding) => {
  const approved = state.rows.find(
    (row) => matches(row, binding) && row.status === "approved"
  );
  if (approved) {
    approved.status = "consumed";
    return { status: "consumed" as const, id: approved.id };
  }
  const latest = state.rows.filter((row) => matches(row, binding)).at(-1);
  if (!latest || latest.status === "consumed") return { status: "none" };
  return { status: latest.status, id: latest.id };
});

vi.mock("@/lib/auth-session", () => ({ requireSession: vi.fn() }));
// The store's answer for an approval proof (lib/approvals/consumed).
const consumed = vi.hoisted(() => ({
  consumedApproval: vi.fn(
    async (): Promise<{ strong: boolean } | null> => ({ strong: false })
  ),
}));
vi.mock("@/lib/approvals/consumed", () => consumed);
vi.mock("@/lib/approvals/store", () => ({
  requestApproval,
  consumeApproval,
  peekApproval: vi.fn(async () => "none"),
}));

// The environment row the resolver reads (any select answers it).
vi.mock("@/lib/db", () => {
  const rows = () => [
    { id: ENV_ID, projectId: PROJECT, kind: state.kind, engine: "postgres" },
  ];
  const query = {
    from: () => query,
    innerJoin: () => query,
    leftJoin: () => query,
    where: () => query,
    orderBy: () => query,
    limit: () => query,
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => void) =>
      Promise.resolve(rows()).then(resolve, reject),
  };
  const insert = () => ({
    values: () => ({
      onConflictDoNothing: async () => {},
      onConflictDoUpdate: async () => {},
      returning: async () => [],
    }),
  });
  return { db: { select: () => query, insert }, pgClient: vi.fn() };
});

// The runner's project pre-check (Ruling 2) on the environment's project.
vi.mock("@/lib/access-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/access-scope")>();
  const { canProject } = await import("@/lib/permissions");
  return {
    ...actual,
    requireProjectPermissionIn: async (
      scope: AccessScope,
      _target: unknown,
      perms: ProjectPermissions
    ) => {
      const role = scope.projectRoles[PROJECT];
      if (!role) throw new HTTPException(404, { message: "Not Found" });
      if (!canProject(role, perms)) throw new actual.ForbiddenError();
      return { role, projectId: PROJECT };
    },
  };
});

const cores = vi.hoisted(() => ({
  dbClientTargetFor: vi.fn(),
  dbClientAccessFor: vi.fn(),
  listObjectsFor: vi.fn(),
  runQueryFor: vi.fn(),
  applyEditsFor: vi.fn(),
  commitFor: vi.fn(),
  rollbackFor: vi.fn(),
}));
vi.mock("@/server/services/db-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/db-client")>()),
  ...cores,
}));

const { runAgentAction } = await import("@/lib/actions/run-agent");
const { actionByToolName } = await import("@/lib/actions/registry");
const { requiredScope } = await import("@/lib/mcp/tool-access");
const { scriptRisk } = await import("@/lib/actions/areas/db-client");
const { writeViaOf } = await import("@/lib/activity-via");
const { assistantCaller } = await import("@/lib/assistant/action-tools");
const { dbClientAccess, loginKindFor } = await import("@/lib/db-client/access");
const { agentSessionTag, sessionKey } = await import(
  "@/lib/db-client/sessions"
);

function scope(
  orgRole: OrgRole,
  role: AccessScope["projectRoles"][string] = projectRoleForOrgRole(orgRole)
): AccessScope {
  return {
    userId: "0197f3a0-1b2c-7def-8000-0000000000u1",
    orgRole,
    projectRoles: { [PROJECT]: role },
    seesAllProjects: orgRole === "admin" || orgRole === "infra",
  };
}

const MCP_VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};
// The proof of the call an approval was consumed for, as the runner hands
// it to the core (lib/approvals/consumed): its action and input hash.
const proofOf = (actionId: string) => ({
  actionId,
  inputHash: expect.stringMatching(/^[0-9a-f]{64}$/),
});
const mcp = (s: AccessScope) => ({
  scope: s,
  via: MCP_VIA,
  bindingKey: "client-1",
});
const assistant = (s: AccessScope) => ({
  scope: s,
  via: { channel: "assistant" as const, conversationId: "conversation-1" },
  bindingKey: "conversation-1",
});

const runResult = (rows: unknown[][] = []) => ({
  runId: "0197f3a0-1b2c-7def-8000-0000000000r1",
  results: [
    {
      index: 0,
      kind: "read",
      start: 0,
      end: 1,
      batch: 0,
      columns: [{ name: "email", type: "text" }],
      rows,
      rowCount: rows.length,
      rowsAffected: null,
      truncated: false,
      truncatedBy: null,
      moreResultSets: false,
      durationMs: 1,
      cursorId: null,
      truncatedCells: [],
    },
  ],
  inTransaction: false,
});

const approve = (id: string) => {
  const row = state.rows.find((r) => r.id === id);
  if (row) row.status = "approved";
};

beforeEach(() => {
  vi.clearAllMocks();
  consumed.consumedApproval.mockResolvedValue({ strong: false });
  state.kind = "dev";
  state.login = undefined;
  state.rows = [];
  cores.dbClientTargetFor.mockImplementation(
    async (s: AccessScope, id: string) => {
      const level = dbClientAccess(s, {
        projectId: PROJECT,
        kind: state.kind as EnvironmentKind | null,
      });
      return {
        id,
        kind: state.kind,
        engine: "postgres",
        login:
          state.login !== undefined ? state.login : loginKindFor(level, false),
      };
    }
  );
  cores.dbClientAccessFor.mockResolvedValue({ database: DB });
  cores.runQueryFor.mockResolvedValue(runResult());
  cores.listObjectsFor.mockResolvedValue({ schemas: [], truncated: false });
  cores.commitFor.mockResolvedValue({ inTransaction: false });
  cores.rollbackFor.mockResolvedValue({ inTransaction: false });
  cores.applyEditsFor.mockResolvedValue({
    runId: "r",
    results: [],
    inTransaction: true,
  });
});

describe("the DB client tools", () => {
  it("answers the old names and the new ones, each with its scope", () => {
    expect(actionByToolName("list_tables")?.id).toBe("dbClient.listObjects");
    expect(actionByToolName("query_database")?.id).toBe("dbClient.query");
    expect(actionByToolName("execute_sql")?.id).toBe("dbClient.execute");
    expect(requiredScope("list_tables")).toBe("database:read");
    expect(requiredScope("query_database")).toBe("database:read");
    expect(requiredScope("read_table")).toBe("database:read");
    expect(requiredScope("execute_sql")).toBe("databases:write");
    expect(requiredScope("apply_table_edits")).toBe("databases:write");
    expect(requiredScope("commit_transaction")).toBe("databases:write");
    expect(requiredScope("rollback_transaction")).toBe("database:read");
  });

  it("classifies a script by its highest statement in any dialect", () => {
    expect(scriptRisk("select 1")).toBe("read");
    expect(scriptRisk("update t set x = 1 where id = 1")).toBe("write");
    expect(scriptRisk("select 1; delete from t")).toBe("destructive");
    expect(scriptRisk("drop table t")).toBe("destructive");
  });

  it("classifies in the target's dialect once its engine is known", () => {
    // A T-SQL BEGIN opens a block (unrecognised: destructive); on Postgres
    // and MySQL it begins a transaction.
    const script = "begin; update t set x = 1 where id = 1";
    expect(scriptRisk(script)).toBe("destructive");
    expect(scriptRisk(script, "postgres")).toBe("write");
    expect(scriptRisk(script, "mssql")).toBe("destructive");
  });

  it("keys an agent's sessions apart from the person's and per binding", () => {
    const base = { userId: "u", environmentId: ENV_ID, database: DB };
    const mcpTag = agentSessionTag(MCP_VIA);
    const chatTag = agentSessionTag({
      channel: "assistant",
      client: "Assistant",
      conversationId: "conversation-1",
    });
    expect(mcpTag).toBe("agent:mcp:client-1");
    expect(chatTag).toBe("agent:assistant:conversation-1");
    const keys = new Set([
      sessionKey(base),
      sessionKey({ ...base, agent: { tag: mcpTag, via: MCP_VIA } }),
      sessionKey({ ...base, agent: { tag: chatTag, via: MCP_VIA } }),
    ]);
    expect(keys.size).toBe(3);
  });
});

describe("query_database", () => {
  it("runs reads only, in the agent's session, on the configured database", async () => {
    const result = await runAgentAction(
      mcp(scope("engineer")),
      "dbClient.query",
      { environment: ENV_ID, sql: "select 1" }
    );
    expect(result.status).toBe("ok");
    expect(cores.runQueryFor).toHaveBeenCalledWith(
      expect.objectContaining({ orgRole: "engineer" }),
      ENV_ID,
      DB,
      "select 1",
      { readsOnly: true, via: MCP_VIA }
    );
  });

  it("is a read on any environment: no approval, no refusal (prod engineer)", async () => {
    state.kind = "prod";
    const result = await runAgentAction(
      mcp(scope("engineer")),
      "dbClient.query",
      { environment: ENV_ID, database: "other_db", sql: "select 1" }
    );
    expect(result.status).toBe("ok");
    expect(requestApproval).not.toHaveBeenCalled();
    expect(cores.dbClientAccessFor).not.toHaveBeenCalled();
    expect(cores.runQueryFor.mock.calls[0]?.[2]).toBe("other_db");
  });

  it("returns cells unmasked; text lines that hold a secret are redacted", async () => {
    cores.runQueryFor.mockResolvedValue(
      runResult([["jane.roe@example.com"], ["password=hunter2"]])
    );
    const result = await runAgentAction(
      mcp(scope("engineer")),
      "dbClient.query",
      { environment: ENV_ID, sql: "select email from people" }
    );
    const output = (result as { output: ReturnType<typeof runResult> }).output;
    const rows = output.results[0]?.rows as string[][];
    expect(rows[0]?.[0]).toBe("jane.roe@example.com");
    expect(rows[1]?.[0]).not.toContain("hunter2");
  });

  it("records the Assistant conversation as the via", async () => {
    await runAgentAction(assistant(scope("engineer")), "dbClient.query", {
      environment: ENV_ID,
      sql: "select 1",
    });
    expect(cores.runQueryFor.mock.calls[0]?.[4]).toEqual({
      readsOnly: true,
      via: {
        channel: "assistant",
        client: "Assistant",
        conversationId: "conversation-1",
      },
    });
  });

  it("never runs an Assistant call without its conversation", async () => {
    // Its DB client session and approvals would be every chat's.
    await expect(
      runAgentAction(
        {
          scope: scope("engineer"),
          via: { channel: "assistant" },
          bindingKey: "",
        },
        "dbClient.query",
        { environment: ENV_ID, sql: "select 1" }
      )
    ).rejects.toThrow(/binding key/);
    expect(() => writeViaOf({ via: { channel: "assistant" } })).toThrow(
      /conversationId/
    );
    expect(() =>
      assistantCaller({ conversationId: undefined } as never)
    ).toThrow(/conversationId/);
    expect(cores.runQueryFor).not.toHaveBeenCalled();
  });

  it("is not offered to a role without database:query (viewer)", async () => {
    const result = await runAgentAction(
      mcp(scope("engineer", "viewer")),
      "dbClient.execute",
      { environment: ENV_ID, sql: "update t set x = 1 where id = 1" }
    );
    expect(result).toMatchObject({ status: "refused", code: "forbidden" });
    expect(cores.runQueryFor).not.toHaveBeenCalled();
  });
});

describe("execute_sql", () => {
  const deleteAll = { environment: ENV_ID, sql: "DELETE FROM t" };

  it("asks before a destructive statement, then runs it with the confirm", async () => {
    const caller = mcp(scope("engineer"));
    const first = await runAgentAction(caller, "dbClient.execute", deleteAll);
    expect(first).toMatchObject({ status: "approvalRequired" });
    expect(state.rows[0]?.reasons).toEqual(["statement"]);
    expect(cores.runQueryFor).not.toHaveBeenCalled();

    approve((first as { approvalId: string }).approvalId);
    const second = await runAgentAction(caller, "dbClient.execute", deleteAll);
    expect(second.status).toBe("ok");
    expect(cores.runQueryFor).toHaveBeenCalledWith(
      expect.anything(),
      ENV_ID,
      DB,
      "DELETE FROM t",
      {
        confirmDatabase: DB,
        via: {
          ...MCP_VIA,
          approvalId: "approval-1",
          approvalProof: proofOf("dbClient.execute"),
        },
      }
    );
  });

  it("gives no confirm for an approval id the store does not prove", async () => {
    const caller = mcp(scope("engineer"));
    const first = await runAgentAction(caller, "dbClient.execute", deleteAll);
    approve((first as { approvalId: string }).approvalId);
    consumed.consumedApproval.mockResolvedValue(null);
    await runAgentAction(caller, "dbClient.execute", deleteAll);
    expect(consumed.consumedApproval).toHaveBeenCalledWith(
      { id: "approval-1", ...proofOf("dbClient.execute") },
      caller.scope.userId
    );
    expect(cores.runQueryFor.mock.calls[0]?.[4]).not.toHaveProperty(
      "confirmDatabase"
    );
  });

  it("runs a write with a WHERE on dev without an approval or a confirm", async () => {
    const result = await runAgentAction(
      mcp(scope("engineer")),
      "dbClient.execute",
      { environment: ENV_ID, sql: "UPDATE t SET x = 1 WHERE id = 1" }
    );
    expect(result.status).toBe("ok");
    expect(requestApproval).not.toHaveBeenCalled();
    expect(cores.runQueryFor.mock.calls[0]?.[4]).toEqual({ via: MCP_VIA });
  });

  it("leaves an engineer's write on prod to the read login (no refusal, no approval)", async () => {
    state.kind = "prod";
    const result = await runAgentAction(
      mcp(scope("engineer")),
      "dbClient.execute",
      { environment: ENV_ID, sql: "UPDATE t SET x = 1 WHERE id = 1" }
    );
    expect(result.status).toBe("ok");
    expect(requestApproval).not.toHaveBeenCalled();
    expect(cores.runQueryFor).toHaveBeenCalledTimes(1);
  });

  it("asks an admin before any write on prod (elevated)", async () => {
    state.kind = "prod";
    const result = await runAgentAction(
      mcp(scope("admin")),
      "dbClient.execute",
      { environment: ENV_ID, sql: "UPDATE t SET x = 1 WHERE id = 1" }
    );
    expect(result).toMatchObject({ status: "approvalRequired" });
    expect(state.rows[0]?.reasons).toEqual(["elevated"]);
  });

  it("shows the approval the exact SQL, only credential lines redacted (Ruling 23)", async () => {
    const sql = [
      'DROP TABLE "Archive2024";',
      "DELETE FROM orders WHERE status = 'void';",
      "-- password=hunter2",
    ].join("\n");
    await runAgentAction(mcp(scope("engineer")), "dbClient.execute", {
      environment: ENV_ID,
      sql,
    });
    const summary = state.rows[0]?.summary as {
      titleKey: string;
      params: Record<string, string>;
    };
    expect(summary.titleKey).toBe("actions.dbClient.execute");
    expect(summary.params.sql).toContain('DROP TABLE "Archive2024";');
    expect(summary.params.sql).toContain(
      "DELETE FROM orders WHERE status = 'void';"
    );
    expect(JSON.stringify(summary)).not.toContain("hunter2");
  });

  it("asks nothing when the call runs on the read-only login (Ruling 25)", async () => {
    // An admin on prod whose full login is off reads with the read login.
    state.kind = "prod";
    state.login = "read";
    expect(
      await runAgentAction(mcp(scope("admin")), "dbClient.execute", {
        environment: ENV_ID,
        sql: "DELETE FROM t",
      })
    ).toMatchObject({ status: "ok" });
    // QA on a shared binding: data access falls back to the read login.
    state.kind = "demo";
    expect(
      await runAgentAction(mcp(scope("qa")), "dbClient.execute", {
        environment: ENV_ID,
        sql: "DELETE FROM t",
      })
    ).toMatchObject({ status: "ok" });
    expect(requestApproval).not.toHaveBeenCalled();
  });
});

describe("edits and transactions", () => {
  const target = { environment: ENV_ID };

  it("commits and rolls back on dev without an approval", async () => {
    const caller = mcp(scope("qa"));
    expect(
      (await runAgentAction(caller, "dbClient.commit", target)).status
    ).toBe("ok");
    expect(
      (await runAgentAction(caller, "dbClient.rollback", target)).status
    ).toBe("ok");
    expect(cores.commitFor).toHaveBeenCalledWith(
      expect.anything(),
      ENV_ID,
      DB,
      {
        via: MCP_VIA,
      }
    );
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("never asks for a rollback, even on demo or elevated (Ruling 25)", async () => {
    for (const [kind, role] of [
      ["demo", "engineer"],
      ["prod", "admin"],
    ] as const) {
      state.kind = kind;
      expect(
        await runAgentAction(mcp(scope(role)), "dbClient.rollback", target)
      ).toMatchObject({ status: "ok" });
    }
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("shows each edit on the approval: table, key, new values, secret lines redacted", async () => {
    state.kind = "demo";
    const input = {
      ...target,
      edits: [
        {
          table: { schema: "public", name: "accounts" },
          op: "update",
          key: { id: 7 },
          values: { plan: "pro", note: "password=hunter2" },
        },
        {
          table: { schema: "public", name: "items" },
          op: "insert",
          values: { label: "x".repeat(500) },
        },
        {
          table: { schema: "public", name: "items" },
          op: "delete",
          key: { id: 3 },
        },
      ],
    };
    const first = await runAgentAction(
      mcp(scope("engineer")),
      "dbClient.applyEdits",
      input
    );
    expect(first).toMatchObject({ status: "approvalRequired" });
    const summary = state.rows[0]?.summary as {
      params: Record<string, string | number>;
    };
    expect(summary.params.edits).toBe(3);
    const changes = String(summary.params.changes).split("\n");
    expect(changes).toEqual([
      'update public.accounts {"id":7}',
      '  plan = "pro"',
      REDACTED_LINE,
      "insert public.items",
      // The JSON value cut at 200 code points, its opening quote included.
      `  label = "${"x".repeat(198)}…`,
      'delete public.items {"id":3}',
    ]);
    expect(JSON.stringify(summary)).not.toContain("hunter2");
    expect(summary.params).not.toHaveProperty("moreEdits");
  });

  it("shows the first 50 edits on the approval and counts the rest", () => {
    const def = actionByToolName("apply_table_edits");
    if (!def) throw new Error("apply_table_edits");
    const edits = Array.from({ length: 60 }, (_, i) => ({
      table: { schema: "public", name: "items" },
      op: "delete" as const,
      key: { id: i },
    }));
    const { params } = def.summary({ ...target, edits });
    expect(params.edits).toBe(60);
    expect(String(params.changes).split("\n")).toHaveLength(50);
    expect(params.moreEdits).toBe(10);
  });

  it("asks on demo, then applies the edits with the confirm", async () => {
    state.kind = "demo";
    const caller = mcp(scope("engineer"));
    const input = {
      ...target,
      edits: [
        {
          table: { schema: "public", name: "items" },
          op: "update",
          key: { id: 1 },
          values: { label: "b" },
        },
      ],
    };
    const first = await runAgentAction(caller, "dbClient.applyEdits", input);
    expect(first).toMatchObject({ status: "approvalRequired" });
    expect(state.rows[0]?.reasons).toEqual(["demo"]);
    approve((first as { approvalId: string }).approvalId);
    await runAgentAction(caller, "dbClient.applyEdits", input);
    expect(cores.applyEditsFor).toHaveBeenCalledWith(
      expect.anything(),
      ENV_ID,
      DB,
      input.edits,
      {
        confirmDatabase: DB,
        via: {
          ...MCP_VIA,
          approvalId: "approval-1",
          approvalProof: proofOf("dbClient.applyEdits"),
        },
      }
    );
  });
});

describe("the DB client refusal codes", () => {
  it.each(["ar", "en", "es", "id", "zh"])(
    "words every code the DB client actions can emit in %s",
    async (locale) => {
      const { REFUSALS } = await import("@/lib/actions/areas/db-client");
      const messages = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as { actionErrors?: Record<string, unknown> };
      for (const code of REFUSALS) {
        expect(messages.actionErrors?.[code], `${locale} ${code}`).toBeTypeOf(
          "string"
        );
      }
    }
  );
});
