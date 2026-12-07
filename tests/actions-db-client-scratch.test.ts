import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type { AgentCaller } from "@/lib/actions/run-agent";
import { type OrgRole, projectRoleForOrgRole } from "@/lib/permissions";
import { type ScratchSshd, startScratchSshd } from "./support/scratch-sshd";

// The DB client actions for agents end to end against a real Postgres,
// through the agent runner: an in-process sshd (tests/support/scratch-sshd)
// forwards to the local menara-postgres container's 127.0.0.1:5432, and
// three scratch logins stand in for the provisioned ones (as in
// tests/db-client-service-scratch). Proven here: the agent's session is not
// the person's (a transaction open in one is invisible to the other), a
// read-level write is refused by the engine, query_database refuses a write
// before it runs, a destructive statement waits for the approval and then
// runs confirmed, and the audit rows name the channel.
//
//   DB_CLIENT_SCRATCH_DB=1 bun --bun vitest run tests/actions-db-client-scratch.test.ts
//
// The scratch database and the menara_t8_* roles are created and dropped by
// name; nothing else is touched.
const enabled = process.env.DB_CLIENT_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB = "actions_db_client_scratch";
const SSH_PASSWORD = "actions-scratch-pw";
const ENV_ID = "0197f3a0-1b2c-7def-8000-00000000e0e8";
const PROJECT = "0197f3a0-1b2c-7def-8000-0000000000a8";
// Fictional local passwords.
const LOGINS = {
  full: { user: "menara_t8_rw", password: "T8RwScratch0123456789abcdefABCD" },
  data: { user: "menara_t8_dw", password: "T8DwScratch0123456789abcdefABCD" },
  read: { user: "menara_t8_ro", password: "T8RoScratch0123456789abcdefABCD" },
};

const state = vi.hoisted(() => ({
  sshPort: 0,
  kind: "dev" as string | null,
  activity: [] as { action: string; data: Record<string, unknown> }[],
  approvals: [] as {
    id: string;
    key: string;
    status: "pending" | "approved" | "consumed";
    reasons: string[];
    summary: unknown;
  }[],
}));

vi.mock("@/lib/ssh-connect", () => ({
  connectConfig: async () => ({
    host: "127.0.0.1",
    port: state.sshPort,
    username: "ops",
    password: "actions-scratch-pw",
    hostVerifier: () => true,
  }),
  connectError: (_config: unknown, error: unknown) => error,
  connectSucceeded: () => {},
  HostKeyMismatchError: class extends Error {},
}));
vi.mock("@/lib/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environments")>()),
  loadServerCredentials: async (serverId: string) => ({
    serverId,
    host: "127.0.0.1",
    username: "ops",
    password: "actions-scratch-pw",
    auth: "password",
  }),
  loadEnvironmentWithServers: async (id: string) => ({
    id,
    name: "QA",
    projectId: "0197f3a0-1b2c-7def-8000-0000000000a8",
    kind: state.kind,
    services: [
      {
        id: "svc-1",
        role: "db",
        serverId: "srv-1",
        environmentId: id,
        dbType: "postgres",
        dbName: "actions_db_client_scratch",
        dbKind: "dedicated",
      },
    ],
  }),
  environmentName: async () => "ACME / QA",
}));
vi.mock("@/server/services/db-client-access", () => ({
  ensureDatabaseGrant: async () => {},
  dbClientLoginName: (_s: unknown, kind: "full" | "data" | "read") =>
    `menara_t8_${{ full: "rw", data: "dw", read: "ro" }[kind]}`,
  dbClientCredentials: async (
    _service: unknown,
    kind: "full" | "data" | "read"
  ) =>
    ({
      full: {
        user: "menara_t8_rw",
        password: "T8RwScratch0123456789abcdefABCD",
      },
      data: {
        user: "menara_t8_dw",
        password: "T8DwScratch0123456789abcdefABCD",
      },
      read: {
        user: "menara_t8_ro",
        password: "T8RoScratch0123456789abcdefABCD",
      },
    })[kind],
  dbServiceRowOf: async () => ({
    serviceType: "systemd",
    serviceName: "postgresql",
    dbType: "postgres",
    databaseHost: null,
    runtime: null,
  }),
}));
vi.mock("@/lib/teardown/guard", () => ({
  teardownBlocks: vi.fn(async () => false),
  createRunUnlessTearingDown: vi.fn(),
}));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: {
    action: string;
    data: Record<string, unknown>;
  }) => {
    state.activity.push({ action: input.action, data: input.data });
  },
}));

// The approval store: one row per binding, decided by the test.
vi.mock("@/lib/approvals/store", () => {
  const keyOf = (b: {
    userId: string;
    channel: string;
    bindingKey: string;
    actionId: string;
    inputHash: string;
  }) => [b.userId, b.channel, b.bindingKey, b.actionId, b.inputHash].join("|");
  return {
    requestApproval: async (input: {
      scope: { userId: string };
      via: { channel: string; clientId?: string; conversationId?: string };
      action: { id: string; summary(input: unknown): unknown };
      input: unknown;
      inputHash: string;
      reasons: string[];
    }) => {
      const id = `approval-${state.approvals.length + 1}`;
      state.approvals.push({
        id,
        key: keyOf({
          userId: input.scope.userId,
          channel: input.via.channel,
          bindingKey:
            (input.via.channel === "mcp"
              ? input.via.clientId
              : input.via.conversationId) ?? "",
          actionId: input.action.id,
          inputHash: input.inputHash,
        }),
        status: "pending",
        reasons: input.reasons,
        summary: input.action.summary(input.input),
      });
      return {
        id,
        url: `https://ops.example.com/approvals/${id}`,
        expiresAt: new Date(Date.now() + 600_000),
        reused: false,
      };
    },
    consumeApproval: async (binding: Parameters<typeof keyOf>[0]) => {
      const row = state.approvals.find(
        (a) => a.key === keyOf(binding) && a.status !== "consumed"
      );
      if (!row) return { status: "none" };
      if (row.status === "pending") return { status: "pending", id: row.id };
      row.status = "consumed";
      return { status: "consumed", id: row.id };
    },
    peekApproval: async () => "none",
  };
});

// The environment row the actions resolve (any select answers it), and the
// runner's project pre-check on its project.
vi.mock("@/lib/db", () => {
  const rows = () => [
    {
      id: "0197f3a0-1b2c-7def-8000-00000000e0e8",
      projectId: "0197f3a0-1b2c-7def-8000-0000000000a8",
      kind: state.kind,
      engine: "postgres",
    },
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
vi.mock("@/lib/auth-session", () => ({ requireSession: vi.fn() }));
vi.mock("@/lib/access-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/access-scope")>();
  const { canProject } = await import("@/lib/permissions");
  return {
    ...actual,
    requireProjectPermissionIn: async (
      scope: AccessScope,
      _target: unknown,
      perms: Parameters<typeof canProject>[1]
    ) => {
      const role = scope.projectRoles[PROJECT];
      if (!(role && canProject(role, perms))) {
        throw new actual.ForbiddenError();
      }
      return { role, projectId: PROJECT };
    },
  };
});

function psql(db: string, sql: string): string {
  return execFileSync(
    "podman",
    ["exec", CONTAINER, "psql", "-U", "postgres", "-d", db, "-Atqc", sql],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  ).trim();
}

function scope(orgRole: OrgRole): AccessScope {
  return {
    userId: `user-${orgRole}`,
    orgRole,
    projectRoles: { [PROJECT]: projectRoleForOrgRole(orgRole) },
    seesAllProjects: false,
  };
}

const MCP_VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};
const mcp = (s: AccessScope) => ({
  scope: s,
  via: MCP_VIA,
  bindingKey: "client-1",
});

const dropRoles = () => {
  for (const { user } of Object.values(LOGINS)) {
    const exists = psql(
      "postgres",
      `select 1 from pg_roles where rolname = '${user}'`
    );
    if (!exists) continue;
    try {
      psql(DB, `drop owned by ${user}`);
    } catch {
      // The scratch database is already gone.
    }
    psql("postgres", `drop role ${user}`);
  }
};

type RunOutput = {
  results: Array<{
    rows?: unknown[][];
    rowsAffected?: number | null;
    error?: { code: string };
  }>;
  inTransaction: boolean;
};

describe.skipIf(!enabled)("DB client actions on a real Postgres", () => {
  let sshd: ScratchSshd;
  let svc: typeof import("@/server/services/db-client");
  let pool: typeof import("@/lib/db-client/ssh-pool");
  let runAgentAction: typeof import("@/lib/actions/run-agent").runAgentAction;

  beforeAll(async () => {
    psql("postgres", `drop database if exists ${DB} with (force)`);
    dropRoles();
    psql("postgres", `create database ${DB}`);
    psql("postgres", `revoke connect, temp on database ${DB} from public`);
    for (const { user, password } of Object.values(LOGINS)) {
      psql(
        "postgres",
        `create role ${user} login nosuperuser noinherit password '${password}'`
      );
    }
    psql(
      DB,
      `create table items (id int primary key, label text);
       insert into items values (1, 'a'), (2, 'b');
       create sequence items_seq;
       create table "Archive2024" (id int);
       create function purge_items() returns int language sql
         as 'delete from items where id = 2 returning 1';
       grant usage, select, update on sequence items_seq to ${LOGINS.full.user};
       alter table "Archive2024" owner to ${LOGINS.full.user};
       grant connect, create, temp on database ${DB} to ${LOGINS.full.user};
       grant usage, create on schema public to ${LOGINS.full.user};
       grant select, insert, update, delete, truncate, references on all tables in schema public to ${LOGINS.full.user};
       grant connect, temp on database ${DB} to ${LOGINS.data.user};
       grant usage on schema public to ${LOGINS.data.user};
       grant select, insert, update, delete on all tables in schema public to ${LOGINS.data.user};
       grant connect on database ${DB} to ${LOGINS.read.user};
       grant usage on schema public to ${LOGINS.read.user};
       grant select on all tables in schema public to ${LOGINS.read.user};
       alter role ${LOGINS.read.user} set default_transaction_read_only = on;`
    );
    sshd = await startScratchSshd({
      password: SSH_PASSWORD,
      allowed: () => false,
    });
    state.sshPort = sshd.port;
    svc = await import("@/server/services/db-client");
    pool = await import("@/lib/db-client/ssh-pool");
    await import("@/lib/actions/index");
    ({ runAgentAction } = await import("@/lib/actions/run-agent"));
  }, 60_000);

  afterAll(async () => {
    await svc?.resetDbClientSessionsForTests();
    pool?.resetSshPoolForTests();
    await sshd?.close();
    psql("postgres", `drop database if exists ${DB} with (force)`);
    dropRoles();
  }, 60_000);

  const run = async (
    s: AccessScope,
    actionId: string,
    input: Record<string, unknown>,
    caller: AgentCaller = mcp(s)
  ) => runAgentAction(caller, actionId, { environment: ENV_ID, ...input });
  const output = (result: Awaited<ReturnType<typeof run>>) => {
    if (result.status !== "ok") {
      throw new Error(`expected ok, got ${JSON.stringify(result)}`);
    }
    return result.output as RunOutput;
  };

  it("keeps the agent's session apart from the person's open transaction", async () => {
    state.kind = "dev";
    const engineer = scope("engineer");
    // The person's UI session holds an uncommitted change.
    await svc.runQueryFor(
      engineer,
      ENV_ID,
      DB,
      "begin; update items set label = 'ui' where id = 1"
    );
    const read = output(
      await run(engineer, "dbClient.query", {
        sql: "select label from items where id = 1",
      })
    );
    expect(read.results[0]?.rows).toEqual([["a"]]);
    expect(read.inTransaction).toBe(false);

    // And the other way round: the agent's transaction is its own.
    output(
      await run(engineer, "dbClient.execute", {
        sql: "begin; update items set label = 'agent' where id = 2",
      })
    );
    const seen = await svc.runQueryFor(
      engineer,
      ENV_ID,
      DB,
      "select label from items where id = 2"
    );
    expect((seen.results[0] as { rows: unknown[][] }).rows).toEqual([["b"]]);

    // Each ends its own transaction.
    output(await run(engineer, "dbClient.rollback", {}));
    await svc.rollbackFor(engineer, ENV_ID, DB);
    expect(
      psql(DB, "select string_agg(label, ',' order by id) from items")
    ).toBe("a,b");
  }, 30_000);

  it("leaves a read-level write (engineer on prod) to the engine, recorded with the via", async () => {
    state.kind = "prod";
    state.activity = [];
    const result = output(
      await run(scope("engineer"), "dbClient.execute", {
        sql: "update items set label = 'x' where id = 1",
      })
    );
    expect(result.results[0]?.error?.code).toBe("dbClientPermissionDenied");
    expect(psql(DB, "select label from items where id = 1")).toBe("a");
    expect(state.approvals).toHaveLength(0);
    expect(state.activity.at(-1)).toMatchObject({
      action: "database.queryRun",
      data: {
        access: "read",
        outcome: "error",
        viaChannel: "mcp",
        viaClient: "ACME Agent",
        viaClientId: "client-1",
      },
    });
  }, 30_000);

  it("refuses a write in query_database before it runs", async () => {
    state.kind = "dev";
    state.activity = [];
    const result = await run(scope("engineer"), "dbClient.query", {
      sql: "select 1; update items set label = 'q' where id = 1",
    });
    expect(result).toMatchObject({
      status: "refused",
      code: "dbClientWriteNeedsExecute",
      params: { count: 1, statements: "1" },
    });
    expect(psql(DB, "select label from items where id = 1")).toBe("a");
    expect(state.activity).toHaveLength(0);
  }, 30_000);

  it("runs a DELETE without a WHERE only after the approval, confirmed", async () => {
    state.kind = "dev";
    const engineer = scope("engineer");
    output(
      await run(engineer, "dbClient.execute", {
        sql: "create table agent_t (id int primary key); insert into agent_t values (1), (2)",
      })
    );
    const asked = await run(engineer, "dbClient.execute", {
      sql: "delete from agent_t",
    });
    expect(asked).toMatchObject({ status: "approvalRequired" });
    expect(psql(DB, "select count(*) from agent_t")).toBe("2");

    const row = state.approvals.at(-1);
    expect(row?.reasons).toEqual(["statement"]);
    if (row) row.status = "approved";
    state.activity = [];
    const done = output(
      await run(engineer, "dbClient.execute", { sql: "delete from agent_t" })
    );
    expect(done.results[0]?.rowsAffected).toBe(2);
    expect(psql(DB, "select count(*) from agent_t")).toBe("0");
    expect(state.activity[0]?.data).toMatchObject({
      kinds: "destructive",
      confirmed: "true",
      viaChannel: "mcp",
      approvalId: row?.id,
    });
  }, 30_000);

  it("keeps query_database read-only in the engine: a writing function or setval is refused", async () => {
    state.kind = "dev";
    const engineer = scope("engineer");
    // Both classify as reads; the full login could run them.
    for (const sql of [
      "select setval('items_seq', 100)",
      "select purge_items()",
    ]) {
      const result = output(await run(engineer, "dbClient.query", { sql }));
      expect(result.results[0]?.error?.code, sql).toBe(
        "dbClientPermissionDenied"
      );
      expect(result.inTransaction, sql).toBe(false);
    }
    expect(psql(DB, "select last_value from items_seq")).toBe("1");
    expect(psql(DB, "select count(*) from items where id = 2")).toBe("1");
  }, 30_000);

  it("refuses query_database while the agent's transaction is open", async () => {
    state.kind = "dev";
    const engineer = scope("engineer");
    output(await run(engineer, "dbClient.execute", { sql: "begin" }));
    expect(
      await run(engineer, "dbClient.query", { sql: "select 1" })
    ).toMatchObject({ status: "refused", code: "dbClientTransactionOpen" });
    output(await run(engineer, "dbClient.rollback", {}));
    expect(
      output(await run(engineer, "dbClient.query", { sql: "select 1" }))
        .results[0]?.rows
    ).toEqual([[1]]);
  }, 30_000);

  it("approves the exact SQL; the activity row redacts literals in Postgres' dialect", async () => {
    state.kind = "dev";
    const engineer = scope("engineer");
    const sql = `drop table "Archive2024"`;
    expect(await run(engineer, "dbClient.execute", { sql })).toMatchObject({
      status: "approvalRequired",
    });
    const row = state.approvals.at(-1);
    expect(row?.summary).toMatchObject({ params: { sql } });
    if (row) row.status = "approved";
    state.activity = [];
    output(await run(engineer, "dbClient.execute", { sql }));
    expect(psql(DB, `select to_regclass('public."Archive2024"') is null`)).toBe(
      "t"
    );
    // Postgres quotes identifiers with ": the name stays, nothing else.
    expect(state.activity[0]?.data.statements).toBe(sql);
    output(
      await run(engineer, "dbClient.execute", {
        sql: "update items set label = 'secret-ish' where id = 1",
      })
    );
    expect(state.activity.at(-1)?.data.statements).toBe(
      "update items set label = ? where id = ?"
    );
  }, 30_000);

  it("records an Assistant conversation on its rows", async () => {
    state.kind = "dev";
    state.activity = [];
    const engineer = scope("engineer");
    const caller = {
      scope: engineer,
      via: { channel: "assistant" as const, conversationId: "conversation-8" },
      bindingKey: "conversation-8",
    };
    output(
      await run(
        engineer,
        "dbClient.execute",
        { sql: "update items set label = 'c' where id = 1" },
        caller
      )
    );
    expect(state.activity.at(-1)?.data).toMatchObject({
      viaChannel: "assistant",
      viaClient: "Assistant",
      viaConversationId: "conversation-8",
    });
    expect(psql(DB, "select label from items where id = 1")).toBe("c");
  }, 30_000);
});
