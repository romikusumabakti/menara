import { readFileSync } from "node:fs";
import { IntlMessageFormat } from "intl-messageformat";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { locales } from "@/i18n/locales";
import type { AccessScope } from "@/lib/access-scope";
import {
  type OrgRole,
  projectRoleForOrgRole,
  seesAllProjects,
} from "@/lib/permissions";

// The DB client's cores (spec Goals 3, 5, 7-10) with the database server
// faked at the handle: permission and access level per role and
// environment kind, the login each level uses (the boundary and grant
// before the credentials), the typed confirm, one statement at a time,
// cancel, paging, grid edits by primary key in a held transaction,
// commit/rollback and the idle rollback, and the audit rows (no literal,
// no password). The engines themselves run in
// tests/db-client-service-scratch.test.ts.

const ENV_ID = "0197f3a0-1b2c-7def-8000-00000000e0e1";
const PROJECT = "0197f3a0-1b2c-7def-8000-0000000000a1";
const DB = "acme_qa";
const RW_PW = "RwSecret0123456789abcdefABCDEFgh";
const DW_PW = "DwSecret0123456789abcdefABCDEFgh";
const RO_PW = "RoSecret0123456789abcdefABCDEFgh";

type Response = {
  columns?: { name: string; type: string }[];
  rows?: unknown[][];
  rowsAffected?: number | null;
};

const state = vi.hoisted(() => ({
  kind: "dev" as string | null,
  engine: "postgres" as "postgres" | "mssql" | "mysql",
  dbKind: "dedicated" as string,
  calls: [] as string[],
  activity: [] as { action: string; data: Record<string, unknown> }[],
  handles: [] as unknown[],
  opened: [] as { user: string; password: string; opts: unknown }[],
  respond: null as null | ((sql: string, params: unknown[]) => unknown),
  grantError: null as Error | null,
  released: 0,
  // The db service's login columns (what enables each login).
  logins: {} as Record<string, unknown>,
  // A shared binding's password variable exists, is a secret and is set.
  bindingPassword: true,
  tearingDown: false,
  // Held open: openDbHandle and the handle's commit wait for these.
  openGate: null as Promise<void> | null,
  commitGate: null as Promise<void> | null,
  // Another statement that hangs like SLEEP(60), and what a MySQL cancel
  // answers it with.
  hangSql: null as string | null,
  cancelAnswer: null as unknown,
  // The page sizes the cores asked the handle's stream for.
  streamPageSizes: [] as number[],
  // Other environments' databases on the same server and service.
  coLocated: [] as string[],
}));

vi.mock("@/lib/db-client/co-located", () => ({
  coLocatedDatabaseNames: vi.fn(async () => state.coLocated),
}));

const LOGINS_ON = {
  dbClientEnabled: true,
  dbClientLogin: "menara_rw_acme_qa",
  dbClientDataLogin: "menara_dw_acme_qa",
  assistantDbEnabled: true,
  assistantDbLogin: "menara_ro_acme_qa",
  dbRole: "acme_app",
  dbPasswordVariable: "DB_PASSWORD",
};

vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: vi.fn(async (id: string) =>
    id === "0197f3a0-1b2c-7def-8000-00000000e0e1"
      ? {
          id,
          name: "QA",
          projectId: "0197f3a0-1b2c-7def-8000-0000000000a1",
          kind: state.kind,
          services: [
            {
              id: "svc-1",
              role: "db",
              serverId: "srv-1",
              environmentId: id,
              dbType: state.engine,
              dbName: "acme_qa",
              dbKind: state.dbKind,
              ...state.logins,
            },
          ],
        }
      : null
  ),
  environmentName: vi.fn(async () => "ACME / QA"),
}));

vi.mock("@/server/services/db-client-access", () => ({
  ensureDatabaseGrant: vi.fn(async (_s: unknown, db: string, kind: string) => {
    state.calls.push(`grant ${db} ${kind}`);
    if (state.grantError) throw state.grantError;
  }),
  dbClientCredentials: vi.fn(async (_s: unknown, kind: string) => {
    state.calls.push(`credentials ${kind}`);
    return kind === "full"
      ? {
          user: "menara_rw_acme_qa",
          password: "RwSecret0123456789abcdefABCDEFgh",
        }
      : kind === "data"
        ? {
            user: "menara_dw_acme_qa",
            password: "DwSecret0123456789abcdefABCDEFgh",
          }
        : {
            user: "menara_ro_acme_qa",
            password: "RoSecret0123456789abcdefABCDEFgh",
          };
  }),
  dbServiceRowOf: vi.fn(async () => ({})),
  // As the real one: the login while it is on (see db-client-access).
  dbClientLoginName: (s: Record<string, unknown>, kind: string) =>
    kind === "read"
      ? s.assistantDbEnabled
        ? s.assistantDbLogin
        : null
      : kind === "data"
        ? s.dbKind !== "shared" && s.dbClientEnabled
          ? s.dbClientDataLogin
          : null
        : !s.dbClientEnabled
          ? null
          : s.dbKind === "shared"
            ? s.dbPasswordVariable && state.bindingPassword
              ? s.dbRole
              : null
            : s.dbClientLogin,
}));

vi.mock("@/lib/teardown/guard", () => ({
  teardownBlocks: vi.fn(async () => state.tearingDown),
  createRunUnlessTearingDown: vi.fn(),
}));

vi.mock("@/lib/db-client/ssh-pool", () => ({
  acquireSsh: vi.fn(async () => ({
    client: {},
    release: () => {
      state.released += 1;
    },
  })),
}));

vi.mock("@/lib/db-client/target", () => ({
  resolveTarget: vi.fn(async (_row: unknown, database: string) => ({
    engine: state.engine,
    database,
    via: { kind: "tunnel", host: "10.0.4.2", port: 5432 },
  })),
}));

vi.mock("@/lib/activity", () => ({
  recordActivity: vi.fn(
    async (input: { action: string; data: Record<string, unknown> }) => {
      state.activity.push({ action: input.action, data: input.data });
    }
  ),
}));

type Fake = {
  tx: boolean;
  // A transaction begun by a statement (not the handle's begin()).
  engineTx: boolean;
  ran: { sql: string; params: unknown[] }[];
  cancels: number;
  closed: number;
  hang: null | ((error: unknown) => void);
  // MySQL: KILL QUERY makes SLEEP() return 1 instead of failing.
  hangAnswer: null | ((value: unknown) => void);
};

vi.mock("@/lib/db-client/handle", () => ({
  openDbHandle: vi.fn(
    async (
      _target: unknown,
      creds: { user: string; password: string },
      _ssh: unknown,
      opts: unknown
    ) => {
      state.calls.push(`open ${creds.user}`);
      state.opened.push({ ...creds, opts });
      if (state.openGate) await state.openGate;
      const fake: Fake = {
        tx: false,
        engineTx: false,
        ran: [],
        cancels: 0,
        closed: 0,
        hang: null,
        hangAnswer: null,
      };
      const answer = async (sql: string, params: unknown[]) => {
        fake.ran.push({ sql, params });
        if (sql.startsWith("savepoint menara_db_client_probe")) {
          if (!(fake.tx || fake.engineTx)) {
            throw Object.assign(new Error("no transaction block"), {
              code: "25P01",
            });
          }
          return { columns: [], rows: [], rowsAffected: null };
        }
        if (/@@TRANCOUNT|@@in_transaction/.test(sql)) {
          return {
            columns: [],
            rows: [[fake.tx || fake.engineTx]],
            rowsAffected: null,
          };
        }
        if (/^(begin( transaction)?|start transaction)$/i.test(sql)) {
          fake.engineTx = true;
        }
        if (sql === "rollback" || sql === "commit") fake.engineTx = false;
        if (
          sql === "select pg_sleep(60)" ||
          sql === "SELECT SLEEP(60)" ||
          sql === state.hangSql
        ) {
          return new Promise((resolve, reject) => {
            fake.hang = reject;
            fake.hangAnswer = resolve;
          });
        }
        const custom = state.respond?.(sql, params);
        if (custom instanceof Error) throw custom;
        const r = (custom ?? {}) as Response;
        return {
          columns: r.columns ?? [],
          rows: r.rows ?? [],
          rowsAffected:
            r.rowsAffected === undefined
              ? /^(update|delete|insert)/i.test(sql)
                ? 1
                : null
              : r.rowsAffected,
        };
      };
      const handle = {
        fake,
        async run(sql: string, params: unknown[] = []) {
          const r = (await answer(sql, params)) as Required<Response>;
          return {
            ...r,
            truncated: false,
            moreResultSets: false,
            durationMs: 1,
          };
        },
        async stream(
          sql: string,
          onRows: (rows: unknown[][], columns: unknown[]) => void,
          opts: { pageSize: number; maxRows: number }
        ) {
          state.streamPageSizes.push(opts.pageSize);
          const r = (await answer(sql, [])) as Required<Response>;
          const rows = r.rows.slice(0, opts.maxRows);
          for (let i = 0; i < rows.length; i += opts.pageSize) {
            onRows(rows.slice(i, i + opts.pageSize), r.columns);
          }
          return {
            columns: r.columns,
            rowCount: rows.length,
            rowsAffected: r.rowsAffected,
            truncated: r.rows.length > opts.maxRows,
            moreResultSets: false,
            durationMs: 1,
          };
        },
        async cancel() {
          fake.cancels += 1;
          if (state.engine === "mysql") {
            fake.hangAnswer?.(
              state.cancelAnswer ?? {
                columns: [{ name: "SLEEP(60)", type: "bigint" }],
                rows: [[1]],
                rowsAffected: null,
              }
            );
            return;
          }
          fake.hang?.(
            Object.assign(
              new Error("canceling statement due to user request"),
              {
                code: "57014",
              }
            )
          );
        },
        async begin() {
          fake.tx = true;
        },
        async commit() {
          if (state.commitGate) await state.commitGate;
          fake.tx = false;
        },
        async rollback() {
          fake.ran.push({ sql: "<rollback>", params: [] });
          fake.tx = false;
        },
        get inTransaction() {
          return fake.tx;
        },
        async close() {
          fake.closed += 1;
        },
      };
      state.handles.push(handle);
      return handle;
    }
  ),
}));

const svc = await import("@/server/services/db-client");

function scope(orgRole: OrgRole, member = true): AccessScope {
  const all = seesAllProjects(orgRole);
  return {
    userId: `user-${orgRole}`,
    orgRole,
    projectRoles:
      orgRole === "staff" || !(all || member)
        ? {}
        : { [PROJECT]: projectRoleForOrgRole(orgRole) },
    seesAllProjects: all,
  };
}

const lastHandle = () =>
  state.handles.at(-1) as { fake: Fake; inTransaction: boolean };

const allText = () => JSON.stringify(state.activity);

beforeEach(async () => {
  await svc.resetDbClientSessionsForTests();
  state.kind = "dev";
  state.engine = "postgres";
  state.dbKind = "dedicated";
  state.calls = [];
  state.activity = [];
  state.handles = [];
  state.opened = [];
  state.respond = null;
  state.grantError = null;
  state.released = 0;
  state.logins = { ...LOGINS_ON };
  state.bindingPassword = true;
  state.tearingDown = false;
  state.openGate = null;
  state.commitGate = null;
  state.hangSql = null;
  state.cancelAnswer = null;
});

describe("permission and access level", () => {
  it("hides the environment from a user who can't see the project (404)", async () => {
    await expect(
      svc.runQueryFor(scope("engineer", false), ENV_ID, DB, "select 1")
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      svc.runQueryFor(scope("engineer"), "not-a-uuid", DB, "select 1")
    ).rejects.toMatchObject({ status: 404 });
  });

  it("refuses observers (403) without opening anything", async () => {
    await expect(
      svc.runQueryFor(scope("observer"), ENV_ID, DB, "select 1")
    ).rejects.toMatchObject({ status: 403 });
    expect(state.calls).toEqual([]);
  });

  it("opens engineers on dev with the full login, the grant before the credentials", async () => {
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1");
    expect(state.calls).toEqual([
      "grant acme_qa full",
      "credentials full",
      "open menara_rw_acme_qa",
    ]);
  });

  it("opens qa, ba and pm on dev with the data login", async () => {
    for (const role of ["qa", "ba", "pm"] as const) {
      await svc.resetDbClientSessionsForTests();
      state.calls = [];
      await svc.runQueryFor(scope(role), ENV_ID, DB, "select 1");
      expect(state.calls, role).toEqual([
        "grant acme_qa data",
        "credentials data",
        "open menara_dw_acme_qa",
      ]);
    }
  });

  it("falls back to the read-only login for qa on a shared binding", async () => {
    state.dbKind = "shared";
    await svc.runQueryFor(scope("qa"), ENV_ID, DB, "select 1");
    expect(state.calls.at(-1)).toBe("open menara_ro_acme_qa");
  });

  it("opens engineers and qa on prod/release/unset with the read-only login, with the read statement timeout", async () => {
    for (const kind of ["prod", "release", null]) {
      for (const role of ["engineer", "qa"] as const) {
        await svc.resetDbClientSessionsForTests();
        state.kind = kind;
        state.calls = [];
        state.opened = [];
        await svc.runQueryFor(scope(role), ENV_ID, DB, "select 1");
        expect(state.calls, `${role} ${kind}`).toEqual([
          "grant acme_qa read",
          "credentials read",
          "open menara_ro_acme_qa",
        ]);
        expect(state.opened[0]?.opts).toEqual({ statementTimeoutMs: 300_000 });
        expect(lastHandle().fake.ran[0]?.sql).toBe(
          "set statement_timeout = 300000"
        );
      }
    }
  });

  it("opens admin and infra on prod with the full login", async () => {
    state.kind = "prod";
    for (const role of ["admin", "infra"] as const) {
      await svc.resetDbClientSessionsForTests();
      state.calls = [];
      await svc.runQueryFor(scope(role), ENV_ID, DB, "select 1");
      expect(state.calls.at(-1)).toBe("open menara_rw_acme_qa");
    }
  });

  it("falls back to the read-only login for admin and infra on prod while the full login is off", async () => {
    state.kind = "prod";
    state.logins = { ...LOGINS_ON, dbClientEnabled: false };
    for (const role of ["admin", "infra"] as const) {
      await svc.resetDbClientSessionsForTests();
      state.calls = [];
      await svc.runQueryFor(scope(role), ENV_ID, DB, "select 1");
      expect(state.calls, role).toEqual([
        "grant acme_qa read",
        "credentials read",
        "open menara_ro_acme_qa",
      ]);
      expect(await svc.dbClientAccessFor(scope(role), ENV_ID)).toMatchObject({
        level: "full",
        login: "read",
        elevated: false,
      });
    }
    // Neither login on: still refused as access off.
    state.logins = {
      ...LOGINS_ON,
      dbClientEnabled: false,
      assistantDbEnabled: false,
    };
    await svc.resetDbClientSessionsForTests();
    await expect(
      svc.runQueryFor(scope("admin"), ENV_ID, DB, "select 1")
    ).rejects.toMatchObject({ code: "dbClientDisabled" });
    // An engineer on dev is not elevated: no fallback.
    state.kind = "dev";
    state.logins = { ...LOGINS_ON, dbClientEnabled: false };
    await expect(
      svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1")
    ).rejects.toMatchObject({ code: "dbClientDisabled" });
  });

  it("tells the picker which databases it may offer: not other environments' on the same server; only its own on a shared binding", async () => {
    state.coLocated = ["harrier_qa"];
    expect(
      (await svc.dbClientAccessFor(scope("engineer"), ENV_ID)).databaseScope
    ).toEqual({ only: null, others: ["harrier_qa"] });
    state.dbKind = "shared";
    expect(
      (await svc.dbClientAccessFor(scope("engineer"), ENV_ID)).databaseScope
    ).toEqual({ only: "acme_qa", others: [] });
    state.coLocated = [];
  });

  it("passes the boundary's refusal through and opens nothing", async () => {
    const { CodedHTTPException } = await import("@/server/errors");
    state.grantError = new CodedHTTPException(
      409,
      "dbClientDatabaseNotAllowed",
      "no",
      { database: "other_env" }
    );
    await expect(
      svc.runQueryFor(scope("engineer"), ENV_ID, "other_env", "select 1")
    ).rejects.toMatchObject({ code: "dbClientDatabaseNotAllowed" });
    expect(state.opened).toEqual([]);
    expect(state.activity).toEqual([]);
  });

  it("sets MySQL's wait timeout on every session and the statement time on read sessions", async () => {
    state.engine = "mysql";
    state.respond = (sql) =>
      sql === "SELECT VERSION()" ? { rows: [["11.4.2-MariaDB"]] } : undefined;
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1");
    expect(lastHandle().fake.ran[0]?.sql).toBe(
      "SET SESSION wait_timeout = 1800"
    );
    state.kind = "prod";
    await svc.runQueryFor(scope("qa"), ENV_ID, DB, "select 1");
    expect(
      lastHandle()
        .fake.ran.slice(0, 3)
        .map((r) => r.sql)
    ).toEqual([
      "SET SESSION wait_timeout = 1800",
      "SELECT VERSION()",
      "SET SESSION max_statement_time = 300",
    ]);
  });
});

describe("typed confirm", () => {
  it("refuses a destructive statement without the database name, listing indexes only", async () => {
    const error = await svc
      .runQueryFor(scope("engineer"), ENV_ID, DB, "select 1; drop table items")
      .catch((e: unknown) => e);
    expect(error).toMatchObject({
      status: 409,
      code: "dbClientConfirmRequired",
      params: { database: DB, count: 1, statements: "1" },
    });
    await expect(
      svc.runQueryFor(scope("engineer"), ENV_ID, DB, "drop table items", {
        confirmDatabase: "ACME_QA",
      })
    ).rejects.toMatchObject({ code: "dbClientConfirmRequired" });
    expect(state.opened).toEqual([]);
    expect(state.activity).toEqual([]);
  });

  it("runs it when the exact database name is typed, and audits the confirm", async () => {
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "drop table items",
      { confirmDatabase: DB }
    );
    expect(run.results).toHaveLength(1);
    expect(state.activity[0]?.data).toMatchObject({
      confirmed: "true",
      kinds: "destructive",
    });
  });

  it("asks the data level to confirm destructive statements like full", async () => {
    await expect(
      svc.runQueryFor(scope("qa"), ENV_ID, DB, "delete from items")
    ).rejects.toMatchObject({ code: "dbClientConfirmRequired" });
    await expect(
      svc.runQueryFor(scope("qa"), ENV_ID, DB, "delete from items where id = 1")
    ).resolves.toBeDefined();
  });

  it("asks admin/infra on prod to confirm every non-read statement", async () => {
    state.kind = "prod";
    await expect(
      svc.runQueryFor(
        scope("admin"),
        ENV_ID,
        DB,
        "update items set a = 1 where id = 2"
      )
    ).rejects.toMatchObject({ code: "dbClientConfirmRequired" });
    await expect(
      svc.runQueryFor(scope("admin"), ENV_ID, DB, "select * from items")
    ).resolves.toBeDefined();
  });

  it("asks a read session nothing: the read-only login refuses the write, coded", async () => {
    state.kind = "prod";
    state.respond = (sql) =>
      sql.startsWith("insert")
        ? Object.assign(
            new Error("cannot execute INSERT in a read-only transaction"),
            { code: "25006" }
          )
        : undefined;
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select 1; insert into items values ('Jane Roe', 4242); select 2"
    );
    expect(run.results).toHaveLength(2);
    expect(run.results[1]).toMatchObject({
      index: 1,
      kind: "write",
      error: {
        code: "dbClientPermissionDenied",
        params: { engineCode: "25006" },
      },
    });
    expect(state.activity[0]?.data).toMatchObject({
      outcome: "error",
      errorCode: "dbClientPermissionDenied",
      count: 2,
      access: "read",
    });
  });
});

describe("runs", () => {
  it("returns typed results per statement and stops at the first failure", async () => {
    state.respond = (sql) => {
      if (sql === "select 1") {
        return { columns: [{ name: "n", type: "integer" }], rows: [[1]] };
      }
      if (sql === "update items set a = 1 where id = 2") {
        return { rowsAffected: 3 };
      }
      if (sql.startsWith("select * from missing")) {
        return Object.assign(new Error('relation "missing" does not exist'), {
          code: "42P01",
          position: "15",
        });
      }
      return undefined;
    };
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select 1;\nupdate items set a = 1 where id = 2;\nselect * from missing;\nselect 4"
    );
    expect(run.results).toHaveLength(3);
    expect(run.results[0]).toMatchObject({
      index: 0,
      kind: "read",
      columns: [{ name: "n", type: "integer" }],
      rows: [[1]],
      rowCount: 1,
      cursorId: null,
    });
    expect(run.results[1]).toMatchObject({ kind: "write", rowsAffected: 3 });
    expect(run.results[2]).toMatchObject({
      error: {
        code: "dbClientStatementFailed",
        params: {
          engineCode: "42P01",
          message: "relation ? does not exist",
          position: 15,
        },
      },
    });
    expect(state.activity[0]?.data).toMatchObject({
      count: 3,
      kinds: "read,write,read",
      rowsAffected: 3,
      outcome: "error",
    });
  });

  it("runs SQL Server batches as one request each", async () => {
    state.engine = "mssql";
    await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "declare @n int = 1\nselect @n\nGO\nselect 2"
    );
    const ran = lastHandle().fake.ran.map((r) => r.sql);
    expect(ran).toEqual([
      "declare @n int = 1\nselect @n",
      "select 2",
      "SELECT DB_NAME()",
      "SELECT @@TRANCOUNT",
    ]);
  });

  for (const engine of ["mssql", "mysql"] as const) {
    it(`closes the ${engine} session and answers dbClientDatabaseChanged when a run switched databases (USE)`, async () => {
      state.engine = engine;
      const probe =
        engine === "mssql" ? "SELECT DB_NAME()" : "SELECT DATABASE()";
      let current = DB;
      state.respond = (sql) => {
        if (/^use /i.test(sql)) current = "other_db";
        return sql === probe ? { rows: [[current]] } : undefined;
      };
      // Same database (SQL Server compares names case-insensitively): fine.
      if (engine === "mssql") current = DB.toUpperCase();
      await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1");
      const handle = lastHandle();
      expect(handle.fake.closed).toBe(0);
      await svc.runQueryFor(
        scope("engineer"),
        ENV_ID,
        DB,
        engine === "mssql" ? "begin transaction" : "start transaction",
        { confirmDatabase: DB }
      );
      state.activity = [];
      const onRecorded = vi.fn();
      await expect(
        svc.runQueryFor(scope("engineer"), ENV_ID, DB, "use other_db", {
          confirmDatabase: DB,
          onRecorded,
        })
      ).rejects.toMatchObject({
        code: "dbClientDatabaseChanged",
        status: 409,
        params: { database: DB },
      });
      expect(handle.fake.closed).toBe(1);
      // The run is audited (against the session's database) and in the
      // history; the rollback the close made is recorded.
      expect(state.activity.map((a) => a.action)).toEqual(
        expect.arrayContaining([
          "database.queryRun",
          "database.transactionRolledBack",
        ])
      );
      expect(
        state.activity.find((a) => a.action === "database.queryRun")?.data
      ).toMatchObject({
        outcome: "error",
        errorCode: "dbClientDatabaseChanged",
      });
      expect(
        state.activity.find(
          (a) => a.action === "database.transactionRolledBack"
        )?.data
      ).toMatchObject({ reason: "sessionClosed" });
      expect(onRecorded).toHaveBeenCalledWith(
        expect.objectContaining({ errorCode: "dbClientDatabaseChanged" })
      );
      // The next call opens a new session on the right database.
      current = DB;
      await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1");
      expect(state.handles).toHaveLength(2);
    });
  }

  it("streams a statement's rows in batches of at most 50, each cut before the next arrives", async () => {
    state.streamPageSizes = [];
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1; select 2");
    expect(state.streamPageSizes).toEqual([50, 50]);
  });

  it("pages results past 1,000 rows through fetchMore and forgets them on the next run", async () => {
    const big = "x".repeat(70_000);
    state.respond = (sql) =>
      sql === "select * from big"
        ? {
            columns: [{ name: "v", type: "text" }],
            rows: Array.from({ length: 2500 }, (_, i) => [
              i === 0 || i === 1200 ? big : String(i),
            ]),
          }
        : undefined;
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select * from big"
    );
    const first = run.results[0] as Awaited<
      ReturnType<typeof svc.runQueryFor>
    >["results"][number] & { rows: unknown[][]; cursorId: string };
    expect(first.rows).toHaveLength(1000);
    expect(first).toMatchObject({ rowCount: 2500, truncatedCells: [[0, 0]] });
    expect(String(first.rows[0]?.[0]).length).toBe(64 * 1024);
    const page2 = await svc.fetchMoreFor(
      scope("engineer"),
      ENV_ID,
      DB,
      first.cursorId
    );
    expect(page2).toMatchObject({
      offset: 1000,
      cursorId: first.cursorId,
      truncatedCells: [[200, 0]],
    });
    expect(page2.rows[0]).toEqual(["1000"]);
    const page3 = await svc.fetchMoreFor(
      scope("engineer"),
      ENV_ID,
      DB,
      first.cursorId
    );
    expect(page3.rows).toHaveLength(500);
    expect(page3.cursorId).toBeNull();
    await expect(
      svc.fetchMoreFor(scope("engineer"), ENV_ID, DB, first.cursorId)
    ).rejects.toMatchObject({ code: "dbClientCursorExpired" });

    const again = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select * from big"
    );
    const cursor = (again.results[0] as { cursorId: string }).cursorId;
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1");
    await expect(
      svc.fetchMoreFor(scope("engineer"), ENV_ID, DB, cursor)
    ).rejects.toMatchObject({ code: "dbClientCursorExpired" });
    // Another user's session holds nothing of it.
    await expect(
      svc.fetchMoreFor(scope("admin"), ENV_ID, DB, cursor)
    ).rejects.toMatchObject({ code: "dbClientCursorExpired" });
  });

  it("runs one statement at a time per session; cancel ends the running one", async () => {
    const running = svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select pg_sleep(60)"
    );
    await vi.waitFor(() =>
      expect(lastHandle()?.fake.hang).toBeTypeOf("function")
    );
    await expect(
      svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1")
    ).rejects.toMatchObject({ code: "dbClientBusy", status: 409 });
    await expect(
      svc.listObjectsFor(scope("engineer"), ENV_ID, DB)
    ).rejects.toMatchObject({ code: "dbClientBusy" });
    // Another user is not blocked.
    await expect(
      svc.runQueryFor(scope("admin"), ENV_ID, DB, "select 1")
    ).resolves.toBeDefined();
    await expect(
      svc.cancelQueryFor(scope("engineer"), ENV_ID, DB)
    ).resolves.toEqual({ cancelled: true });
    const run = await running;
    expect(run.results[0]).toMatchObject({
      error: { code: "dbClientCancelled" },
    });
    const audit = state.activity.find((a) => a.data.outcome === "cancelled");
    expect(audit?.data).toMatchObject({ errorCode: "dbClientCancelled" });
    await expect(
      svc.cancelQueryFor(scope("engineer"), ENV_ID, DB)
    ).resolves.toEqual({ cancelled: false });
  });

  it("tracks a transaction the user began in SQL", async () => {
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "begin; update items set a = 1 where id = 2"
    );
    expect(run.inTransaction).toBe(true);
    await svc.rollbackFor(scope("engineer"), ENV_ID, DB);
    expect(lastHandle().fake.ran.map((r) => r.sql)).toContain("rollback");
  });

  it("hands the run to onRecorded", async () => {
    const onRecorded = vi.fn();
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select 1; select 2",
      { onRecorded }
    );
    expect(onRecorded).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: run.runId,
        projectId: PROJECT,
        environmentId: ENV_ID,
        database: DB,
        script: "select 1; select 2",
        kinds: ["read", "read"],
        outcome: "ok",
        errorCode: null,
      })
    );
  });

  it("logs a failed history write by its class and code only, never the script's literals", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const onRecorded = vi.fn(async () => {
        throw Object.assign(
          new Error(
            "Failed query: insert into history values ($1) params: select 'Ada-secret-literal'"
          ),
          { code: "23514" }
        );
      });
      await svc.runQueryFor(
        scope("engineer"),
        ENV_ID,
        DB,
        "select 'Ada-secret-literal'",
        { onRecorded }
      );
      expect(onRecorded).toHaveBeenCalledOnce();
      const lines = logged.mock.calls.map((c) => c.map(String).join(" "));
      expect(lines).toEqual([
        "Recording a DB client run failed: Error (23514)",
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  it("hands over executed runs only: a failed statement is, a refused run isn't", async () => {
    const onRecorded = vi.fn();
    await expect(
      svc.runQueryFor(scope("engineer"), ENV_ID, DB, "drop table items", {
        onRecorded,
      })
    ).rejects.toMatchObject({ code: "dbClientConfirmRequired" });
    expect(onRecorded).not.toHaveBeenCalled();

    state.respond = (sql) =>
      sql.startsWith("update")
        ? Object.assign(new Error("permission denied for table items"), {
            code: "42501",
          })
        : undefined;
    await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "update items set a = 1 where id = 2",
      { onRecorded }
    );
    expect(onRecorded).toHaveBeenCalledOnce();
    expect(onRecorded).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "error",
        errorCode: "dbClientPermissionDenied",
        kinds: ["write"],
      })
    );
  });
});

describe("audit", () => {
  it("writes one row per run with the statements redacted of every literal", async () => {
    state.respond = (sql) =>
      sql.startsWith("update") ? { rowsAffected: 1 } : undefined;
    await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "update people set name = 'Jane Roe', nik = 3171234567890001 where id = 42;\nselect * from people where email = N'jane@example.com'",
      { via: { channel: "mcp" as const, client: "ACME CLI", clientId: "c1" } }
    );
    expect(state.activity).toHaveLength(1);
    const row = state.activity[0] as {
      action: string;
      data: Record<string, unknown>;
    };
    expect(row.action).toBe("database.queryRun");
    expect(row.data).toMatchObject({
      environment: "ACME / QA",
      database: DB,
      access: "full",
      source: "sql",
      count: 2,
      kinds: "write,read",
      rowsAffected: 1,
      outcome: "ok",
      viaClient: "ACME CLI",
    });
    expect(String(row.data.statements)).toBe(
      "update people set name = ?, nik = ? where id = ?;\nselect * from people where email = ?"
    );
    const text = allText();
    for (const literal of [
      "Jane Roe",
      "3171234567890001",
      "42",
      "jane@example.com",
      RW_PW,
      DW_PW,
      RO_PW,
    ]) {
      expect(text, literal).not.toContain(literal);
    }
  });

  it("keeps the engine's quoted values out of the coded error", async () => {
    state.respond = () =>
      Object.assign(
        new Error(
          'duplicate key value violates unique constraint "people_nik_key"\nDETAIL:  Key (nik)=(3171234567890001) already exists.'
        ),
        { code: "23505" }
      );
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "insert into people (nik) values ('3171234567890001')"
    );
    expect(JSON.stringify(run.results)).not.toContain("3171234567890001");
    expect(allText()).not.toContain("3171234567890001");
  });
});

describe("grid edits", () => {
  const meta = (pk: boolean) => (sql: string, params: unknown[]) =>
    sql.includes("pg_attribute")
      ? {
          rows: [
            ["app", params[1], "id", "integer", false, pk],
            ["app", params[1], "label", "text", true, false],
          ],
        }
      : undefined;

  it("applies edits by primary key with parameters in a held transaction, then commits", async () => {
    state.respond = meta(true);
    const result = await svc.applyEditsFor(scope("qa"), ENV_ID, DB, [
      {
        table: { schema: "app", name: "items" },
        op: "update",
        key: { id: 7 },
        values: { label: "Jane Roe" },
      },
      { table: { schema: "app", name: "items" }, op: "delete", key: { id: 8 } },
    ]);
    expect(result.inTransaction).toBe(true);
    expect(result.results).toEqual([
      {
        index: 0,
        sql: 'UPDATE "app"."items" SET "label" = $1 WHERE "id" = $2',
        rowsAffected: 1,
      },
      {
        index: 1,
        sql: 'DELETE FROM "app"."items" WHERE "id" = $1',
        rowsAffected: 1,
      },
    ]);
    const ran = lastHandle().fake.ran;
    expect(ran.find((r) => r.sql.startsWith("UPDATE"))?.params).toEqual([
      "Jane Roe",
      7,
    ]);
    expect(state.activity[0]?.data).toMatchObject({
      source: "grid",
      kinds: "write,write",
      access: "data",
    });
    expect(allText()).not.toContain("Jane Roe");

    await svc.commitFor(scope("qa"), ENV_ID, DB);
    expect(lastHandle().inTransaction).toBe(false);
    expect(state.activity.at(-1)).toMatchObject({
      action: "database.transactionCommitted",
      data: { database: DB, environment: "ACME / QA" },
    });
    await expect(svc.commitFor(scope("qa"), ENV_ID, DB)).rejects.toMatchObject({
      code: "dbClientNoTransaction",
    });
  });

  it("refuses a table without a primary key before beginning anything", async () => {
    state.respond = meta(false);
    await expect(
      svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [
        {
          table: { schema: "app", name: "logs" },
          op: "delete",
          key: { id: 1 },
        },
      ])
    ).rejects.toMatchObject({
      code: "dbClientNoPrimaryKey",
      params: { table: "app.logs" },
    });
    expect(lastHandle().inTransaction).toBe(false);
    expect(state.activity).toEqual([]);
  });

  it("refuses a key that isn't the primary key and an unknown table", async () => {
    state.respond = meta(true);
    await expect(
      svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [
        {
          table: { schema: "app", name: "items" },
          op: "delete",
          key: { label: "x" },
        },
      ])
    ).rejects.toMatchObject({
      code: "dbClientInvalidEdit",
      params: { reason: "keyMismatch" },
    });
    state.respond = () => ({ rows: [] });
    await expect(
      svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [
        {
          table: { schema: "app", name: "nope" },
          op: "delete",
          key: { id: 1 },
        },
      ])
    ).rejects.toMatchObject({
      code: "dbClientInvalidEdit",
      params: { reason: "unknownTable" },
    });
  });

  it("refuses grid edits on a read session and asks admin on prod to confirm", async () => {
    state.kind = "prod";
    state.respond = meta(true);
    const edit = {
      table: { schema: "app", name: "items" },
      op: "delete" as const,
      key: { id: 1 },
    };
    await expect(
      svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [edit])
    ).rejects.toMatchObject({ code: "dbClientReadOnlyAccess" });
    await expect(
      svc.applyEditsFor(scope("admin"), ENV_ID, DB, [edit])
    ).rejects.toMatchObject({ code: "dbClientConfirmRequired" });
    await expect(
      svc.applyEditsFor(scope("admin"), ENV_ID, DB, [edit], {
        confirmDatabase: DB,
      })
    ).resolves.toMatchObject({ inTransaction: true });
  });

  it("rolls the whole transaction back when an edit fails, and records it", async () => {
    state.respond = (sql, params) =>
      sql.startsWith("DELETE")
        ? Object.assign(new Error("permission denied for table items"), {
            code: "42501",
          })
        : meta(true)(sql, params);
    const result = await svc.applyEditsFor(scope("qa"), ENV_ID, DB, [
      {
        table: { schema: "app", name: "items" },
        op: "update",
        key: { id: 7 },
        values: { label: "b" },
      },
      { table: { schema: "app", name: "items" }, op: "delete", key: { id: 8 } },
    ]);
    expect(result.inTransaction).toBe(false);
    expect(result.results[1]).toMatchObject({
      error: { code: "dbClientPermissionDenied" },
    });
    expect(state.activity.map((a) => [a.action, a.data.reason])).toEqual([
      ["database.transactionRolledBack", "error"],
      ["database.queryRun", undefined],
    ]);
  });

  it("rolls back a user's rollback request and records it", async () => {
    state.respond = meta(true);
    // An agent's call: its edits and its rollback share the agent's session.
    const via = { channel: "mcp" as const, client: "ACME CLI", clientId: "c1" };
    await svc.applyEditsFor(
      scope("engineer"),
      ENV_ID,
      DB,
      [
        {
          table: { schema: "app", name: "items" },
          op: "delete",
          key: { id: 8 },
        },
      ],
      { via }
    );
    await svc.rollbackFor(scope("engineer"), ENV_ID, DB, { via });
    expect(state.activity.at(-1)).toMatchObject({
      action: "database.transactionRolledBack",
      data: { reason: "user", viaClient: "ACME CLI" },
    });
  });

  it("rolls an idle grid transaction back and writes the activity", async () => {
    await svc.resetDbClientSessionsForTests({ txIdleMs: 50 });
    state.respond = meta(true);
    await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [
      { table: { schema: "app", name: "items" }, op: "delete", key: { id: 8 } },
    ]);
    expect(lastHandle().inTransaction).toBe(true);
    await vi.waitFor(
      () =>
        expect(state.activity.at(-1)).toMatchObject({
          action: "database.transactionRolledBack",
          data: {
            reason: "idle",
            database: DB,
            environment: "ACME / QA",
          },
        }),
      { timeout: 2000 }
    );
    expect(lastHandle().inTransaction).toBe(false);
  });
});

describe("listObjectsFor", () => {
  it("lists schemas, objects, columns and primary keys", async () => {
    state.respond = (sql) => {
      if (sql.includes("reltuples")) {
        return {
          rows: [
            ["app", "items", "table", "120"],
            ["app", "v_items", "view", null],
          ],
        };
      }
      if (sql.includes("pg_attribute")) {
        return {
          rows: [
            ["app", "items", "id", "integer", false, true],
            ["app", "items", "label", "text", true, false],
            ["app", "v_items", "id", "integer", true, false],
          ],
        };
      }
      return undefined;
    };
    const catalog = await svc.listObjectsFor(scope("qa"), ENV_ID, DB);
    expect(catalog).toEqual({
      truncated: false,
      schemas: [
        {
          name: "app",
          objects: [
            {
              name: "items",
              type: "table",
              rowEstimate: 120,
              columns: [
                { name: "id", type: "integer", nullable: false },
                { name: "label", type: "text", nullable: true },
              ],
              primaryKey: ["id"],
            },
            {
              name: "v_items",
              type: "view",
              rowEstimate: null,
              columns: [{ name: "id", type: "integer", nullable: true }],
              primaryKey: [],
            },
          ],
        },
      ],
    });
    expect(state.activity).toEqual([]);
  });
});

describe("messages", () => {
  const CODES: [string, string[]][] = [
    ["dbClientBusy", []],
    ["dbClientConfirmRequired", ["{count, plural", "{database}"]],
    ["dbClientNoTransaction", []],
    ["dbClientTransactionAborted", []],
    ["dbClientCursorExpired", []],
    ["dbClientDatabaseChanged", ["{database}"]],
    ["dbClientNoPrimaryKey", ["{table}"]],
    ["dbClientInvalidEdit", ["{table}", "{reason, select", "{column}"]],
    ["dbClientInvalidRead", ["{table}", "{reason, select", "{column}"]],
    ["dbClientReadOnlyAccess", []],
    ["dbClientScriptTooLarge", ["{max}"]],
    ["dbClientPermissionDenied", ["{engineCode}", "{message}"]],
    ["dbClientStatementFailed", ["{engineCode}", "{message}"]],
    ["dbClientCancelled", []],
    ["dbClientStatementTimeout", ["{seconds}"]],
  ];
  const ACTIVITY: [string, string[]][] = [
    [
      "databaseQueryRun",
      [
        "{actor}",
        "{source, select",
        "{count, plural",
        "{database}",
        "{environment}",
        "{outcome, select",
        "{statements}",
      ],
    ],
    [
      "databaseTransactionCommitted",
      ["{actor}", "{database}", "{environment}"],
    ],
    [
      "databaseTransactionRolledBack",
      [
        "{reason, select",
        "user {",
        "idle {",
        "sessionClosed {",
        "error {",
        "connectionLost {",
        "{actor}",
      ],
    ],
  ];

  for (const locale of locales) {
    it(`${locale} words every new code and activity row`, async () => {
      const m = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as Record<string, Record<string, string>>;
      const check = (value: unknown, key: string, tokens: string[]) => {
        expect(typeof value, key).toBe("string");
        const text = String(value);
        expect(text, key).not.toMatch(/<[a-z]+>/i);
        for (const token of tokens)
          expect(text, `${key} ${token}`).toContain(token);
        new IntlMessageFormat(text, locale);
      };
      for (const [code, tokens] of CODES) {
        check(m.actionErrors?.[code], code, tokens);
      }
      for (const [key, tokens] of ACTIVITY) {
        check(m.activity?.[key], key, tokens);
      }
    });
  }

  it("every coded error the DB client's cores throw is worded", async () => {
    const source = readFileSync("lib/db-client/errors.ts", "utf8");
    const codes = [...source.matchAll(/^\s+\| "(dbClient\w+)"/gm)].map(
      (match) => match[1] as string
    );
    expect(codes.length).toBeGreaterThan(20);
    const en = JSON.parse(readFileSync("messages/en.json", "utf8")) as {
      actionErrors: Record<string, string>;
    };
    for (const code of codes) expect(en.actionErrors[code], code).toBeTruthy();
  });
});

describe("fix round 1: access re-checked on every call", () => {
  const editItem = {
    table: { schema: "app", name: "items" },
    op: "delete" as const,
    key: { id: 8 },
  };
  const meta = (sql: string, params: unknown[]) =>
    sql.includes("pg_attribute")
      ? {
          rows: [
            ["app", params[1], "id", "integer", false, true],
            ["app", params[1], "label", "text", true, false],
          ],
        }
      : undefined;

  it("closes the session (rolling back, recorded) once DB client access is off", async () => {
    state.respond = meta;
    await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [editItem]);
    const handle = lastHandle();
    expect(handle.inTransaction).toBe(true);
    state.logins = { ...LOGINS_ON, dbClientEnabled: false };
    state.activity = [];
    await expect(
      svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1")
    ).rejects.toMatchObject({ code: "dbClientDisabled", status: 409 });
    expect(handle.inTransaction).toBe(false);
    expect(handle.fake.closed).toBe(1);
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "database.transactionRolledBack",
        data: expect.objectContaining({ reason: "sessionClosed" }),
      }),
    ]);
    // Commit can't reach the old session either.
    await expect(
      svc.commitFor(scope("engineer"), ENV_ID, DB)
    ).rejects.toMatchObject({
      code: "dbClientDisabled",
    });
  });

  it("closes a read session once the read-only login is off, and a data session once the data login is gone", async () => {
    state.kind = "prod";
    await svc.runQueryFor(scope("qa"), ENV_ID, DB, "select 1");
    const read = lastHandle();
    state.logins = { ...LOGINS_ON, assistantDbEnabled: false };
    await expect(
      svc.fetchMoreFor(
        scope("qa"),
        ENV_ID,
        DB,
        "00000000-0000-4000-8000-000000000000"
      )
    ).rejects.toMatchObject({ code: "dbClientReadOnlyLoginMissing" });
    expect(read.fake.closed).toBe(1);

    state.kind = "dev";
    state.logins = { ...LOGINS_ON };
    await svc.runQueryFor(scope("qa"), ENV_ID, DB, "select 1");
    const data = lastHandle();
    state.logins = { ...LOGINS_ON, dbClientDataLogin: null };
    await expect(
      svc.cancelQueryFor(scope("qa"), ENV_ID, DB)
    ).rejects.toMatchObject({ code: "dbClientDataLoginMissing" });
    expect(data.fake.closed).toBe(1);
  });

  it("opens a new session when the login was replaced (access turned off and on)", async () => {
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1");
    const first = lastHandle();
    state.logins = { ...LOGINS_ON, dbClientLogin: "menara_rw_acme_qa_2" };
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1");
    expect(first.fake.closed).toBe(1);
    expect(state.handles).toHaveLength(2);
  });

  it("closeDbClientSessions closes an environment's sessions of the given logins", async () => {
    state.respond = meta;
    await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [editItem]);
    const full = lastHandle();
    state.kind = "prod";
    await svc.runQueryFor(scope("qa"), ENV_ID, DB, "select 1");
    const read = lastHandle();
    state.activity = [];
    const { closeDbClientSessions } = await import("@/lib/db-client/registry");
    await closeDbClientSessions(ENV_ID, ["full", "data"]);
    expect(full.fake.closed).toBe(1);
    expect(read.fake.closed).toBe(0);
    expect(state.activity.map((a) => [a.action, a.data.reason])).toEqual([
      ["database.transactionRolledBack", "sessionClosed"],
    ]);
    await closeDbClientSessions(ENV_ID);
    expect(read.fake.closed).toBe(1);
  });

  it("refuses commit after a downgrade and rolls the transaction back", async () => {
    state.respond = meta;
    await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [editItem]);
    const handle = lastHandle();
    // The environment became prod: the engineer is read-only there now.
    state.kind = "prod";
    state.activity = [];
    await expect(
      svc.commitFor(scope("engineer"), ENV_ID, DB)
    ).rejects.toMatchObject({
      code: "dbClientNoTransaction",
    });
    expect(handle.fake.ran.map((r) => r.sql)).toContain("<rollback>");
    expect(handle.inTransaction).toBe(false);
    expect(handle.fake.closed).toBe(1);
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "database.transactionRolledBack",
        data: expect.objectContaining({ reason: "sessionClosed" }),
      }),
    ]);
  });

  it("drops kept rows after a downgrade", async () => {
    state.respond = (sql) =>
      sql === "select * from big"
        ? {
            columns: [{ name: "v", type: "text" }],
            rows: Array.from({ length: 1500 }, (_, i) => [String(i)]),
          }
        : undefined;
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select * from big"
    );
    const cursor = (run.results[0] as { cursorId: string }).cursorId;
    state.kind = "prod";
    await expect(
      svc.fetchMoreFor(scope("engineer"), ENV_ID, DB, cursor)
    ).rejects.toMatchObject({ code: "dbClientCursorExpired" });
  });
});

describe("fix round 1: bounded cells and buffers", () => {
  it("serializes JSON-like cells to text before cutting them", async () => {
    const big = { note: "x".repeat(70_000), n: 1 };
    state.respond = (sql) =>
      sql === "select doc from docs"
        ? {
            columns: [{ name: "doc", type: "jsonb" }],
            rows: [[big], [{ a: 1, b: [1, 2] }], [[1, "two"]], [new Date(0)]],
          }
        : undefined;
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select doc from docs"
    );
    const result = run.results[0] as {
      rows: unknown[][];
      truncatedCells: unknown;
    };
    expect(typeof result.rows[0]?.[0]).toBe("string");
    expect(String(result.rows[0]?.[0]).length).toBe(64 * 1024);
    expect(String(result.rows[0]?.[0]).startsWith('{"note":"xxx')).toBe(true);
    expect(result.rows[1]?.[0]).toBe('{"a":1,"b":[1,2]}');
    expect(result.rows[2]?.[0]).toBe('[1,"two"]');
    expect(result.rows[3]?.[0]).toEqual(new Date(0));
    expect(result.truncatedCells).toEqual([[0, 0]]);
  });

  it("counts the first page against the session budget", async () => {
    await svc.resetDbClientSessionsForTests({}, { sessionBytes: 1024 * 1024 });
    const cell = "y".repeat(60_000);
    state.respond = (sql) =>
      sql === "select * from wide"
        ? {
            columns: [{ name: "v", type: "text" }],
            rows: Array.from({ length: 100 }, () => [cell]),
          }
        : undefined;
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select * from wide"
    );
    const result = run.results[0] as {
      rows: unknown[][];
      truncated: boolean;
      truncatedBy: string | null;
      cursorId: string | null;
    };
    expect(result.rows.length).toBeLessThan(100);
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result).toMatchObject({
      truncated: true,
      truncatedBy: "memory",
      cursorId: null,
    });
  });

  it("caps the rows kept across all sessions of the process", async () => {
    await svc.resetDbClientSessionsForTests(
      {},
      { sessionBytes: 64 * 1024 * 1024, processBytes: 2 * 1024 * 1024 }
    );
    const cell = "z".repeat(1000);
    state.respond = (sql) =>
      sql === "select * from many"
        ? {
            columns: [{ name: "v", type: "text" }],
            rows: Array.from({ length: 5000 }, () => [cell]),
          }
        : undefined;
    // About 2 MB kept by one user's session...
    const first = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select * from many"
    );
    expect(first.results[0]).toMatchObject({
      truncated: true,
      truncatedBy: "memory",
    });
    // ...leaves the next user's run almost nothing.
    const second = await svc.runQueryFor(
      scope("admin"),
      ENV_ID,
      DB,
      "select * from many"
    );
    const result = second.results[0] as {
      rows: unknown[][];
      truncatedBy: string | null;
    };
    expect(result.truncatedBy).toBe("memory");
    expect(result.rows.length).toBeLessThan(100);
  });

  it("keeps SQL Server's duplicate key value out of the error", async () => {
    state.engine = "mssql";
    state.respond = () =>
      Object.assign(
        new Error(
          "Violation of PRIMARY KEY constraint 'PK__people__3213E83F'. Cannot insert duplicate key in object 'dbo.people'. The duplicate key value is (3171234567890001, Jane Roe)."
        ),
        { code: "EREQUEST", number: 2627 }
      );
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "insert into people (nik) values (@x)"
    );
    const text = JSON.stringify(run.results);
    expect(text).not.toContain("3171234567890001");
    expect(text).not.toContain("Jane Roe");
    expect(run.results[0]).toMatchObject({
      error: {
        code: "dbClientStatementFailed",
        params: { engineCode: "2627" },
      },
    });
    expect(
      String(
        (
          run.results[0] as unknown as {
            error: { params: { message: string } };
          }
        ).error.params.message
      )
    ).toContain("The duplicate key value is (?)");
  });

  it("reports a cancelled MySQL SLEEP() as cancelled, not as its result", async () => {
    state.engine = "mysql";
    const running = svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "SELECT SLEEP(60)"
    );
    await vi.waitFor(() =>
      expect(lastHandle()?.fake.hangAnswer).toBeTypeOf("function")
    );
    await expect(
      svc.cancelQueryFor(scope("engineer"), ENV_ID, DB)
    ).resolves.toEqual({
      cancelled: true,
    });
    const run = await running;
    expect(run.results[0]).toMatchObject({
      error: { code: "dbClientCancelled" },
    });
    expect(state.activity.at(-1)?.data).toMatchObject({ outcome: "cancelled" });
  });
});

describe("fix round 2: session races and teardown", () => {
  const editItem = {
    table: { schema: "app", name: "items" },
    op: "delete" as const,
    key: { id: 8 },
  };
  const meta = (sql: string, params: unknown[]) =>
    sql.includes("pg_attribute")
      ? {
          rows: [
            ["app", params[1], "id", "integer", false, true],
            ["app", params[1], "label", "text", true, false],
          ],
        }
      : undefined;
  const registry = () => import("@/lib/db-client/registry");
  const onlySession = async () => {
    const [session] = (await registry()).dbClientSessions().list();
    if (!session) throw new Error("no session");
    return session;
  };
  const ranSql = () => lastHandle().fake.ran.map((r) => r.sql);
  const transactionRows = () =>
    state.activity
      .filter((a) => a.action.startsWith("database.transaction"))
      .map((a) => [a.action, a.data.reason]);

  it("runs no further unit once a force-close cancels the run between units", async () => {
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 0");
    const session = await onlySession();
    const { forceCloseSession } = await registry();
    let closing: Promise<void> | null = null;
    state.respond = (sql) => {
      if (sql === "select 1") closing = forceCloseSession(session);
      return undefined;
    };
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select 1; select 2; select 3"
    );
    await closing;
    expect(ranSql()).toContain("select 1");
    expect(ranSql()).not.toContain("select 2");
    expect(ranSql()).not.toContain("select 3");
    expect(run.results.at(-1)).toMatchObject({
      error: { code: "dbClientCancelled" },
    });
    expect(state.activity.at(-1)?.data).toMatchObject({
      outcome: "cancelled",
      count: 1,
    });
    expect(lastHandle().fake.closed).toBe(1);
  });

  it("runs no further unit once the session is closed between units", async () => {
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 0");
    const session = await onlySession();
    const { dbClientSessions } = await registry();
    let closing: Promise<void> | null = null;
    state.respond = (sql) => {
      if (sql === "select 1") {
        closing = dbClientSessions().close(session, "sessionClosed");
      }
      return undefined;
    };
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1; select 2");
    await closing;
    expect(ranSql()).not.toContain("select 2");
  });

  it("applies no further grid edit once the session is force-closed", async () => {
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 0");
    const session = await onlySession();
    const { forceCloseSession } = await registry();
    let closing: Promise<void> | null = null;
    state.respond = (sql, params) => {
      if (sql.startsWith("DELETE") && params[0] === 1) {
        closing = forceCloseSession(session);
      }
      return meta(sql, params);
    };
    await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [
      { ...editItem, key: { id: 1 } },
      { ...editItem, key: { id: 2 } },
    ]);
    await closing;
    const deletes = lastHandle().fake.ran.filter((r) =>
      r.sql.startsWith("DELETE")
    );
    expect(deletes.map((r) => r.params)).toEqual([[1]]);
    expect(transactionRows()).toEqual([
      ["database.transactionRolledBack", "sessionClosed"],
    ]);
  });

  it("records one rollback when a force-close hits a failing grid edit", async () => {
    state.respond = meta;
    await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [editItem]);
    const session = await onlySession();
    const { forceCloseSession } = await registry();
    state.activity = [];
    let closing: Promise<void> | null = null;
    state.respond = (sql, params) => {
      if (sql.startsWith("DELETE")) {
        closing = forceCloseSession(session);
        return Object.assign(new Error("canceling statement"), {
          code: "57014",
        });
      }
      return meta(sql, params);
    };
    await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [editItem]);
    await closing;
    expect(transactionRows()).toEqual([
      ["database.transactionRolledBack", "sessionClosed"],
    ]);
  });

  it("records only the commit when a COMMIT in flight completes during a force-close", async () => {
    state.respond = meta;
    await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [editItem]);
    const session = await onlySession();
    const { forceCloseSession } = await registry();
    state.activity = [];
    let open!: () => void;
    state.commitGate = new Promise((resolve) => {
      open = resolve;
    });
    const committing = svc.commitFor(scope("engineer"), ENV_ID, DB);
    await vi.waitFor(() => expect(session.busy).toBe(true));
    const closing = forceCloseSession(session);
    // The close is under way before the engine answers the COMMIT.
    await new Promise((resolve) => setTimeout(resolve, 10));
    open();
    await expect(committing).resolves.toBeDefined();
    await closing;
    expect(transactionRows()).toEqual([
      ["database.transactionCommitted", undefined],
    ]);
    expect(lastHandle().fake.closed).toBe(1);
  });

  it("records only the rollback when a COMMIT in flight fails during a force-close", async () => {
    state.respond = meta;
    await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [editItem]);
    const session = await onlySession();
    const { forceCloseSession } = await registry();
    state.activity = [];
    let fail!: (e: unknown) => void;
    state.commitGate = new Promise((_resolve, reject) => {
      fail = reject;
    });
    const committing = svc.commitFor(scope("engineer"), ENV_ID, DB);
    await vi.waitFor(() => expect(session.busy).toBe(true));
    const closing = forceCloseSession(session);
    await new Promise((resolve) => setTimeout(resolve, 10));
    fail(
      Object.assign(new Error("canceling statement"), {
        code: "57014",
      })
    );
    await expect(committing).rejects.toMatchObject({
      code: "dbClientCancelled",
    });
    await closing;
    expect(transactionRows()).toEqual([
      ["database.transactionRolledBack", "sessionClosed"],
    ]);
  });

  it("reports a MySQL write that completed despite a cancel with its rows affected", async () => {
    state.engine = "mysql";
    const sql = "UPDATE items SET label = 'b' WHERE id = 1";
    state.hangSql = sql;
    state.cancelAnswer = { columns: [], rows: [], rowsAffected: 3 };
    const running = svc.runQueryFor(scope("engineer"), ENV_ID, DB, sql);
    await vi.waitFor(() =>
      expect(lastHandle()?.fake.hangAnswer).toBeTypeOf("function")
    );
    await expect(
      svc.cancelQueryFor(scope("engineer"), ENV_ID, DB)
    ).resolves.toEqual({ cancelled: true });
    const run = await running;
    expect(run.results[0]).toMatchObject({ rowsAffected: 3 });
    expect(run.results[0]).not.toHaveProperty("error");
    expect(state.activity.at(-1)?.data).toMatchObject({
      outcome: "ok",
      rowsAffected: 3,
    });
  });

  it("refuses a shared full session while DB client access is off, and closes an open one when it goes off (ruling 17)", async () => {
    state.dbKind = "shared";
    state.logins = { ...LOGINS_ON, dbClientEnabled: false };
    await expect(
      svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1")
    ).rejects.toMatchObject({ code: "dbClientDisabled", status: 409 });
    expect(state.opened).toHaveLength(0);
    state.logins = { ...LOGINS_ON };
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1");
    const handle = lastHandle();
    // Turned off: the row first, then the close hook (disable's order).
    state.logins = { ...LOGINS_ON, dbClientEnabled: false };
    await (await registry()).closeDbClientSessions(ENV_ID, ["full", "data"]);
    expect(handle.fake.closed).toBe(1);
    await expect(
      svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1")
    ).rejects.toMatchObject({ code: "dbClientDisabled" });
    expect(state.handles).toHaveLength(1);
  });

  it("closes an open shared full session once the binding's password variable is gone", async () => {
    state.dbKind = "shared";
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1");
    const handle = lastHandle();
    state.bindingPassword = false;
    await expect(
      svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1")
    ).rejects.toMatchObject({ code: "dbClientDisabled" });
    expect(handle.fake.closed).toBe(1);
  });

  it("refuses every core while the environment is tearing down, closing its sessions", async () => {
    state.respond = meta;
    await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [editItem]);
    const handle = lastHandle();
    state.tearingDown = true;
    state.activity = [];
    const calls: [string, () => Promise<unknown>][] = [
      ["access", () => svc.dbClientAccessFor(scope("engineer"), ENV_ID)],
      ["objects", () => svc.listObjectsFor(scope("engineer"), ENV_ID, DB)],
      ["run", () => svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1")],
      ["cancel", () => svc.cancelQueryFor(scope("engineer"), ENV_ID, DB)],
      [
        "fetch",
        () =>
          svc.fetchMoreFor(
            scope("engineer"),
            ENV_ID,
            DB,
            "00000000-0000-4000-8000-000000000000"
          ),
      ],
      [
        "edits",
        () => svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [editItem]),
      ],
      ["commit", () => svc.commitFor(scope("engineer"), ENV_ID, DB)],
      ["rollback", () => svc.rollbackFor(scope("engineer"), ENV_ID, DB)],
    ];
    for (const [name, call] of calls) {
      await expect(call(), name).rejects.toMatchObject({
        code: "teardownRunning",
        status: 409,
      });
    }
    expect(handle.fake.closed).toBe(1);
    expect(state.handles).toHaveLength(1);
    expect(transactionRows()).toEqual([
      ["database.transactionRolledBack", "sessionClosed"],
    ]);
  });

  it("closes a session that finishes opening after its environment's sessions were closed", async () => {
    let open!: () => void;
    state.openGate = new Promise((resolve) => {
      open = resolve;
    });
    const running = svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1");
    const failed = expect(running).rejects.toMatchObject({
      code: "dbClientDisabled",
    });
    await vi.waitFor(() => expect(state.opened).toHaveLength(1));
    // DB client access is turned off: the row first, then the close hook.
    state.logins = { ...LOGINS_ON, dbClientEnabled: false };
    await (await registry()).closeDbClientSessions(ENV_ID, ["full", "data"]);
    open();
    await failed;
    expect(lastHandle().fake.closed).toBe(1);
    expect(lastHandle().fake.ran).toEqual([]);
    expect((await registry()).dbClientSessions().list()).toEqual([]);
  });

  it("reports a closed-while-opening session as a lost connection when access is still on", async () => {
    let open!: () => void;
    state.openGate = new Promise((resolve) => {
      open = resolve;
    });
    const running = svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1");
    const failed = expect(running).rejects.toMatchObject({
      code: "dbClientConnectionLost",
    });
    await vi.waitFor(() => expect(state.opened).toHaveLength(1));
    await (await registry()).closeDbClientSessions(ENV_ID);
    open();
    await failed;
    expect(lastHandle().fake.closed).toBe(1);
    // The next call opens a new session.
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1");
    expect(state.handles).toHaveLength(2);
  });
});

describe("readTableFor (Data tab)", () => {
  const META = [
    ["app", "items", "id", "integer", false, true],
    ["app", "items", "label", "text", true, false],
    ["app", "items", "created", "timestamp(6) without time zone", true, false],
  ];
  const rowsOf = (n: number, from = 1) =>
    Array.from({ length: n }, (_, i) => [
      from + i,
      `label ${from + i}`,
      "2026-01-02 03:04:05.123456",
    ]);
  const respond =
    (rows: unknown[][], meta: unknown[][] = META) =>
    (sql: string) =>
      sql.includes("pg_attribute")
        ? { rows: meta }
        : sql.startsWith("SELECT ")
          ? { rows }
          : undefined;
  const ran = () =>
    lastHandle().fake.ran.filter((r) => r.sql.startsWith("SELECT "));

  it("reads a page on every access level (read login on prod), without an audit row or history", async () => {
    state.kind = "prod";
    state.respond = respond(rowsOf(3));
    const page = await svc.readTableFor(scope("qa"), ENV_ID, DB, {
      schema: "app",
      table: "items",
      limit: 2,
    });
    expect(state.calls.at(-1)).toBe("open menara_ro_acme_qa");
    expect(ran()[0]).toEqual({
      sql: 'SELECT "t"."id", substr(CAST("t"."label" AS text), 1, 65537) AS "label", "t"."created" FROM "app"."items" AS "t" ORDER BY "t"."id" ASC LIMIT 3',
      params: [],
    });
    expect(page).toMatchObject({
      columns: [
        { name: "id", type: "integer", nullable: false },
        { name: "label", type: "text", nullable: true },
        {
          name: "created",
          type: "timestamp(6) without time zone",
          nullable: true,
        },
      ],
      primaryKey: ["id"],
      paging: "keyset",
      rows: rowsOf(2),
      next: { key: [2] },
      inTransaction: false,
      truncatedCells: [],
    });
    expect(state.activity).toEqual([]);
  });

  it("continues after the key it handed out and ends without a next cursor", async () => {
    state.respond = respond(rowsOf(1, 3));
    const page = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
      schema: "app",
      table: "items",
      limit: 2,
      after: { key: [2] },
      filters: [{ column: "label", op: "contains", value: "label" }],
    });
    expect(ran()[0]?.params).toEqual(["%label%", 2]);
    expect(page.next).toBeNull();
    expect(page.rows).toHaveLength(1);
  });

  it("pages a view or a table without a primary key by offset", async () => {
    state.respond = respond(
      [
        ["a", 1],
        ["b", 2],
      ],
      [
        ["app", "log", "line", "text", true, false],
        ["app", "log", "n", "integer", true, false],
      ]
    );
    const page = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
      schema: "app",
      table: "log",
      limit: 1,
      after: { offset: 10 },
    });
    expect(page.paging).toBe("offset");
    expect(page.primaryKey).toEqual([]);
    expect(page.next).toEqual({ offset: 11 });
  });

  it("refuses an unknown object, column or operator with dbClientInvalidRead before reading rows", async () => {
    state.respond = respond([], []);
    await expect(
      svc.readTableFor(scope("engineer"), ENV_ID, DB, {
        schema: "app",
        table: "nope",
      })
    ).rejects.toMatchObject({
      status: 422,
      code: "dbClientInvalidRead",
      params: { table: "app.nope", reason: "unknownTable" },
    });
    state.respond = respond([]);
    await expect(
      svc.readTableFor(scope("engineer"), ENV_ID, DB, {
        schema: "app",
        table: "items",
        sort: [{ column: "id; drop table items", dir: "asc" }],
      })
    ).rejects.toMatchObject({
      code: "dbClientInvalidRead",
      params: { reason: "unknownColumn", column: "id; drop table items" },
    });
    expect(ran()).toEqual([]);
  });

  it("shares the session's one-statement rule (dbClientBusy)", async () => {
    state.hangSql = "select pg_sleep(60)";
    const running = svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select pg_sleep(60)"
    );
    await vi.waitFor(() =>
      expect(lastHandle()?.fake.hang).toBeTypeOf("function")
    );
    await expect(
      svc.readTableFor(scope("engineer"), ENV_ID, DB, {
        schema: "app",
        table: "items",
      })
    ).rejects.toMatchObject({ code: "dbClientBusy" });
    await svc.cancelQueryFor(scope("engineer"), ENV_ID, DB);
    await running;
  });

  it("cuts cells at 64 KiB and lists them", async () => {
    state.respond = respond([[1, "x".repeat(70_000), null]]);
    const page = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
      schema: "app",
      table: "items",
    });
    expect(String(page.rows[0]?.[1]).length).toBe(65_536);
    expect(page.truncatedCells).toEqual([[0, 1]]);
  });

  it("sends a binary key part back as bytes", async () => {
    state.respond = respond([], [["app", "blobs", "k", "bytea", false, true]]);
    await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
      schema: "app",
      table: "blobs",
      after: { key: [{ bytes: "00ff" }] },
    });
    const param = ran()[0]?.params[0];
    expect(Buffer.isBuffer(param)).toBe(true);
    expect([...(param as Buffer)]).toEqual([0, 255]);
  });

  it("on Postgres, a failing read inside an open transaction rolls back to a savepoint and keeps the transaction", async () => {
    state.respond = (sql: string, params: unknown[]) => {
      if (sql.includes("pg_attribute")) {
        return params.length ? { rows: META } : { rows: [] };
      }
      if (sql.startsWith("SELECT ")) {
        return Object.assign(
          new Error("invalid input syntax for type integer"),
          {
            code: "22P02",
          }
        );
      }
      return undefined;
    };
    await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [
      {
        table: { schema: "app", name: "items" },
        op: "delete",
        key: { id: 1 },
      },
    ]);
    await expect(
      svc.readTableFor(scope("engineer"), ENV_ID, DB, {
        schema: "app",
        table: "items",
        filters: [{ column: "created", op: "eq", value: "not a date" }],
      })
    ).rejects.toMatchObject({ code: "dbClientStatementFailed" });
    const sqls = lastHandle().fake.ran.map((r) => r.sql);
    const read = sqls.findIndex((s) => s.startsWith("SELECT "));
    expect(sqls[read - 1]).toBe("savepoint menara_db_client_read");
    expect(sqls[read + 1]).toBe("rollback to savepoint menara_db_client_read");
    expect(lastHandle().inTransaction).toBe(true);
  });

  it("reports an open transaction so the tab can show its banner", async () => {
    state.respond = respond(rowsOf(1));
    await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [
      {
        table: { schema: "app", name: "items" },
        op: "delete",
        key: { id: 1 },
      },
    ]);
    const page = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
      schema: "app",
      table: "items",
    });
    expect(page.inTransaction).toBe(true);
    const sqls = lastHandle().fake.ran.map((r) => r.sql);
    expect(sqls).toContain("release savepoint menara_db_client_read");
  });
});

describe("agent calls (batch 12a Rulings 22, 24)", () => {
  const via = { channel: "mcp" as const, client: "ACME CLI", clientId: "c1" };
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => [i, "x".repeat(10)]);

  it("hands an agent 100 rows a page and 32 KiB a cell; a person keeps 1,000 and 64 KiB", async () => {
    const big = "y".repeat(40 * 1024);
    state.respond = (sql) =>
      sql.startsWith("select")
        ? {
            columns: [
              { name: "id", type: "int" },
              { name: "label", type: "text" },
            ],
            rows: [[0, big], ...rows(149).map(([i]) => [Number(i) + 1, "z"])],
          }
        : undefined;
    const agent = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select * from items",
      { via }
    );
    const first = agent.results[0] as {
      rows: unknown[][];
      rowCount: number;
      cursorId: string | null;
      truncatedCells: [number, number][];
    };
    expect(first.rows).toHaveLength(100);
    expect(first.rowCount).toBe(150);
    expect(String(first.rows[0]?.[1])).toHaveLength(32 * 1024);
    expect(first.truncatedCells).toEqual([[0, 1]]);
    const more = await svc.fetchMoreFor(
      scope("engineer"),
      ENV_ID,
      DB,
      first.cursorId as string,
      { via }
    );
    expect(more).toMatchObject({ offset: 100, cursorId: null });
    expect(more.rows).toHaveLength(50);

    const person = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select * from items"
    );
    const page = person.results[0] as {
      rows: unknown[][];
      truncatedCells: unknown[];
    };
    expect(page.rows).toHaveLength(150);
    expect(String(page.rows[0]?.[1])).toHaveLength(40 * 1024);
    expect(page.truncatedCells).toEqual([]);
  });

  it("runs a read-only call in a READ ONLY transaction on Postgres and MySQL", async () => {
    for (const [engine, begin] of [
      ["postgres", "begin transaction read only"],
      ["mysql", "START TRANSACTION READ ONLY"],
    ] as const) {
      await svc.resetDbClientSessionsForTests();
      state.engine = engine;
      const run = await svc.runQueryFor(
        scope("engineer"),
        ENV_ID,
        DB,
        "select 1",
        {
          via,
          readsOnly: true,
        }
      );
      const ran = lastHandle().fake.ran.map((r) => r.sql);
      const at = ran.indexOf(begin);
      expect(at, engine).toBeGreaterThanOrEqual(0);
      expect(ran.indexOf("select 1"), engine).toBeGreaterThan(at);
      expect(ran.slice(ran.indexOf("select 1")), engine).toContain(
        engine === "postgres" ? "rollback" : "ROLLBACK"
      );
      expect(run.inTransaction, engine).toBe(false);
      // Still on the level's login (the transaction is the barrier).
      expect(state.opened.at(-1)?.user, engine).toBe("menara_rw_acme_qa");
    }
  });

  it("refuses a read-only call while the agent's session holds a transaction", async () => {
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "begin", { via });
    await expect(
      svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1", {
        via,
        readsOnly: true,
      })
    ).rejects.toMatchObject({ code: "dbClientTransactionOpen" });
    // The person's own session is another one: not affected.
    const person = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select 1"
    );
    expect(person.inTransaction).toBe(false);
  });

  it("routes a read-only call on SQL Server to the read-only login, in its own session", async () => {
    state.engine = "mssql";
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1", { via });
    expect(state.opened.at(-1)?.user).toBe("menara_rw_acme_qa");
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 2", {
      via,
      readsOnly: true,
    });
    expect(state.opened.at(-1)?.user).toBe("menara_ro_acme_qa");
    // Both stay open: the full session was not replaced.
    expect(state.handles).toHaveLength(2);
    expect((state.handles[0] as { fake: Fake }).fake.closed).toBe(0);

    state.logins = { ...LOGINS_ON, assistantDbEnabled: false };
    await expect(
      svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 3", {
        via,
        readsOnly: true,
      })
    ).rejects.toMatchObject({ code: "dbClientReadOnlyLoginMissing" });
  });

  it("names the login an agent call would run on (dbClientTargetFor)", async () => {
    state.kind = "prod";
    expect(await svc.dbClientTargetFor(scope("admin"), ENV_ID)).toMatchObject({
      kind: "prod",
      engine: "postgres",
      login: "full",
    });
    // The elevation's full login is off: it would read.
    state.logins = { ...LOGINS_ON, dbClientEnabled: false };
    expect(await svc.dbClientTargetFor(scope("admin"), ENV_ID)).toMatchObject({
      login: "read",
    });
    state.kind = "demo";
    state.dbKind = "shared";
    expect(await svc.dbClientTargetFor(scope("qa"), ENV_ID)).toMatchObject({
      login: "read",
    });
    expect(await svc.dbClientTargetFor(scope("staff"), ENV_ID)).toBeNull();
  });
});
