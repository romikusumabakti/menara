import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import { type OrgRole, projectRoleForOrgRole } from "@/lib/permissions";
import { type ScratchSshd, startScratchSshd } from "./support/scratch-sshd";

// The DB client's cores end to end against a real Postgres: an in-process
// sshd (tests/support/scratch-sshd.ts) forwards to the local menara-postgres
// container's published 127.0.0.1:5432 (a systemd-style target), and three
// scratch logins stand in for the provisioned ones (their grants mirror
// lib/db-client/provision and the Assistant's read-only login; the
// provisioning SQL itself runs in tests/db-client-provision-scratch).
// Proven here: a read session's INSERT is refused by the engine (coded),
// a data session can UPDATE but not CREATE TABLE (coded), a full session
// can CREATE TABLE, an idle grid transaction is rolled back (with its
// activity row), cancel ends pg_sleep, one statement at a time, and the
// audit row holds no literal.
//
//   DB_CLIENT_SCRATCH_DB=1 bun --bun vitest run tests/db-client-service-scratch.test.ts
//
// The scratch database and the menara_t4_* roles are created and dropped by
// name; nothing else is touched.
const enabled = process.env.DB_CLIENT_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB = "db_client_service_scratch";
const SSH_PASSWORD = "service-scratch-pw";
const ENV_ID = "0197f3a0-1b2c-7def-8000-00000000e0e1";
const PROJECT = "0197f3a0-1b2c-7def-8000-0000000000a1";
// Fictional local passwords.
const LOGINS = {
  full: { user: "menara_t4_rw", password: "T4RwScratch0123456789abcdefABCD" },
  data: { user: "menara_t4_dw", password: "T4DwScratch0123456789abcdefABCD" },
  read: { user: "menara_t4_ro", password: "T4RoScratch0123456789abcdefABCD" },
};

const state = vi.hoisted(() => ({
  sshPort: 0,
  kind: "dev" as string | null,
  activity: [] as { action: string; data: Record<string, unknown> }[],
  // What the driver handed over before the cores cut it.
  raw: { maxCell: 0, maxBatch: 0 },
}));

vi.mock("@/lib/db-client/handle", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/db-client/handle")>();
  const { spyRawCells } = await import("./support/raw-cells");
  return {
    ...actual,
    openDbHandle: async (...args: Parameters<typeof actual.openDbHandle>) =>
      spyRawCells(await actual.openDbHandle(...args), state.raw),
  };
});

vi.mock("@/lib/ssh-connect", () => ({
  connectConfig: async () => ({
    host: "127.0.0.1",
    port: state.sshPort,
    username: "ops",
    password: "service-scratch-pw",
    hostVerifier: () => true,
  }),
  connectError: (_config: unknown, error: unknown) => error,
  connectSucceeded: () => {},
  HostKeyMismatchError: class extends Error {},
}));
vi.mock("@/lib/environments", () => ({
  loadServerCredentials: async (serverId: string) => ({
    serverId,
    host: "127.0.0.1",
    username: "ops",
    password: "service-scratch-pw",
    auth: "password",
  }),
  loadEnvironmentWithServers: async (id: string) => ({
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
        dbType: "postgres",
        dbName: "db_client_service_scratch",
        dbKind: "dedicated",
      },
    ],
  }),
  environmentName: async () => "ACME / QA",
}));
vi.mock("@/server/services/db-client-access", () => ({
  ensureDatabaseGrant: async () => {},
  // Every login is on in these suites.
  dbClientLoginName: (_s: unknown, kind: "full" | "data" | "read") =>
    `menara_t4_${{ full: "rw", data: "dw", read: "ro" }[kind]}`,
  dbClientCredentials: async (
    _service: unknown,
    kind: "full" | "data" | "read"
  ) =>
    ({
      full: {
        user: "menara_t4_rw",
        password: "T4RwScratch0123456789abcdefABCD",
      },
      data: {
        user: "menara_t4_dw",
        password: "T4DwScratch0123456789abcdefABCD",
      },
      read: {
        user: "menara_t4_ro",
        password: "T4RoScratch0123456789abcdefABCD",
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
// No teardown under way (the cores check it on every call).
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

describe.skipIf(!enabled)("DB client cores on a real Postgres", () => {
  let sshd: ScratchSshd;
  let svc: typeof import("@/server/services/db-client");
  let pool: typeof import("@/lib/db-client/ssh-pool");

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
       grant connect, create, temp on database ${DB} to ${LOGINS.full.user};
       grant usage, create on schema public to ${LOGINS.full.user};
       grant select, insert, update, delete, truncate, references on all tables in schema public to ${LOGINS.full.user};
       grant connect, temp on database ${DB} to ${LOGINS.data.user};
       grant usage on schema public to ${LOGINS.data.user};
       grant select, insert, update, delete on all tables in schema public to ${LOGINS.data.user};
       grant connect on database ${DB} to ${LOGINS.read.user};
       grant usage on schema public to ${LOGINS.read.user};
       grant select on all tables in schema public to ${LOGINS.read.user};
       alter role ${LOGINS.read.user} set default_transaction_read_only = on;
       alter role ${LOGINS.read.user} set statement_timeout = '10s';`
    );
    sshd = await startScratchSshd({
      password: SSH_PASSWORD,
      allowed: () => false,
    });
    state.sshPort = sshd.port;
    svc = await import("@/server/services/db-client");
    pool = await import("@/lib/db-client/ssh-pool");
  }, 60_000);

  afterAll(async () => {
    await svc?.resetDbClientSessionsForTests();
    pool?.resetSshPoolForTests();
    await sshd?.close();
    psql("postgres", `drop database if exists ${DB} with (force)`);
    dropRoles();
  }, 60_000);

  it("a read session can't INSERT: the engine refuses, coded, and nothing is written", async () => {
    state.kind = "prod";
    state.activity = [];
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select count(*) from items; insert into items values (99, 'Jane Roe'); select 2"
    );
    expect(run.results).toHaveLength(2);
    expect(String((run.results[0] as { rows: unknown[][] }).rows[0]?.[0])).toBe(
      "2"
    );
    expect(run.results[1]).toMatchObject({
      kind: "write",
      error: {
        code: "dbClientPermissionDenied",
        params: { engineCode: "25006" },
      },
    });
    expect(psql(DB, "select count(*) from items where id = 99")).toBe("0");
    expect(state.activity[0]?.data).toMatchObject({
      access: "read",
      outcome: "error",
      errorCode: "dbClientPermissionDenied",
    });
    expect(JSON.stringify(state.activity)).not.toContain("Jane Roe");

    // The DB client's statement timeout, not the Assistant's 10 s.
    const shown = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "show statement_timeout"
    );
    expect(shown.results[0]).toMatchObject({ rows: [["5min"]] });
  }, 30_000);

  it("a data session can UPDATE but not CREATE TABLE (coded permission error)", async () => {
    state.kind = "dev";
    const updated = await svc.runQueryFor(
      scope("qa"),
      ENV_ID,
      DB,
      "update items set label = 'b2' where id = 2"
    );
    expect(updated.results[0]).toMatchObject({ rowsAffected: 1 });
    expect(psql(DB, "select label from items where id = 2")).toBe("b2");
    const created = await svc.runQueryFor(
      scope("qa"),
      ENV_ID,
      DB,
      "create table qa_made (id int)"
    );
    expect(created.results[0]).toMatchObject({
      error: {
        code: "dbClientPermissionDenied",
        params: {
          engineCode: "42501",
          message: "permission denied for schema public",
        },
      },
    });
    expect(psql(DB, "select to_regclass('public.qa_made') is null")).toBe("t");
  }, 30_000);

  it("a full session can CREATE TABLE", async () => {
    state.kind = "dev";
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "create table engineer_made (id int primary key)"
    );
    expect(run.results[0]).not.toHaveProperty("error");
    expect(
      psql(DB, "select to_regclass('public.engineer_made') is not null")
    ).toBe("t");
  }, 30_000);

  it("lists the objects with their primary keys", async () => {
    state.kind = "dev";
    const catalog = await svc.listObjectsFor(scope("qa"), ENV_ID, DB);
    const items = catalog.schemas
      .find((s) => s.name === "public")
      ?.objects.find((o) => o.name === "items");
    expect(items).toMatchObject({
      type: "table",
      primaryKey: ["id"],
      columns: [
        { name: "id", type: "integer", nullable: false },
        { name: "label", type: "text", nullable: true },
      ],
    });
  }, 30_000);

  it("applies grid edits in a held transaction and commits them", async () => {
    state.kind = "dev";
    state.activity = [];
    const applied = await svc.applyEditsFor(scope("qa"), ENV_ID, DB, [
      {
        table: { schema: "public", name: "items" },
        op: "update",
        key: { id: "1" },
        values: { label: "Edited Label" },
      },
      {
        table: { schema: "public", name: "items" },
        op: "insert",
        values: { id: "3", label: "c" },
      },
    ]);
    expect(applied.inTransaction).toBe(true);
    expect(
      applied.results.map((r) => ("rowsAffected" in r ? r.rowsAffected : r))
    ).toEqual([1, 1]);
    // Not visible to others before the commit.
    expect(psql(DB, "select label from items where id = 1")).toBe("a");
    await svc.commitFor(scope("qa"), ENV_ID, DB);
    expect(psql(DB, "select label from items where id = 1")).toBe(
      "Edited Label"
    );
    expect(psql(DB, "select count(*) from items where id = 3")).toBe("1");
    expect(state.activity.map((a) => a.action)).toEqual([
      "database.queryRun",
      "database.transactionCommitted",
    ]);
    expect(JSON.stringify(state.activity)).not.toContain("Edited Label");
  }, 30_000);

  it("returns dates and times as the engine's text and edits a row keyed on a timestamp(6)", async () => {
    // A process clock far from UTC: a Date in between would shift the wall
    // clock and drop the microseconds.
    const tz = process.env.TZ;
    process.env.TZ = "Asia/Jakarta";
    try {
      expect(new Date("2026-01-02T00:00:00Z").getTimezoneOffset()).toBe(-420);
      psql(
        DB,
        `create table stamps (at timestamp(6) primary key, d date, t time(6), tz timestamptz(6), label text);
         insert into stamps values ('2026-01-02 03:04:05.123456', '2026-01-02', '13:14:15.654321', '2026-01-02 03:04:05.123456+00', 'a');
         grant select, insert, update, delete on stamps to ${LOGINS.data.user}, ${LOGINS.full.user};
         grant select on stamps to ${LOGINS.read.user};`
      );
      state.kind = "dev";
      const run = await svc.runQueryFor(
        scope("qa"),
        ENV_ID,
        DB,
        "set timezone = 'UTC'; select at, d, t, tz from stamps"
      );
      const result = run.results[1] as { rows: unknown[][] };
      expect(result.rows[0]).toEqual([
        "2026-01-02 03:04:05.123456",
        "2026-01-02",
        "13:14:15.654321",
        "2026-01-02 03:04:05.123456+00",
      ]);
      const applied = await svc.applyEditsFor(scope("qa"), ENV_ID, DB, [
        {
          table: { schema: "public", name: "stamps" },
          op: "update",
          key: { at: result.rows[0]?.[0] },
          values: { label: "edited" },
        },
      ]);
      expect(
        applied.results.map((r) => ("rowsAffected" in r ? r.rowsAffected : r))
      ).toEqual([1]);
      await svc.commitFor(scope("qa"), ENV_ID, DB);
      expect(psql(DB, "select label from stamps")).toBe("edited");
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  }, 30_000);

  it("rolls an idle transaction back after the (shortened) idle time and records it", async () => {
    await svc.resetDbClientSessionsForTests({ txIdleMs: 700 });
    state.kind = "dev";
    state.activity = [];
    const applied = await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [
      {
        table: { schema: "public", name: "items" },
        op: "update",
        key: { id: "2" },
        values: { label: "Never Committed" },
      },
    ]);
    expect(applied.inTransaction).toBe(true);
    expect(
      psql(
        "postgres",
        `select count(*) from pg_stat_activity where usename = '${LOGINS.full.user}' and state = 'idle in transaction'`
      )
    ).toBe("1");
    await vi.waitFor(
      () =>
        expect(state.activity.at(-1)).toMatchObject({
          action: "database.transactionRolledBack",
          data: { reason: "idle", database: DB },
        }),
      { timeout: 5_000, interval: 100 }
    );
    expect(
      psql(
        "postgres",
        `select count(*) from pg_stat_activity where usename = '${LOGINS.full.user}' and state = 'idle in transaction'`
      )
    ).toBe("0");
    expect(psql(DB, "select label from items where id = 2")).toBe("b2");
    await svc.resetDbClientSessionsForTests();
  }, 30_000);

  it("a SQL BEGIN left open is rolled back too", async () => {
    await svc.resetDbClientSessionsForTests({ txIdleMs: 700 });
    state.kind = "dev";
    state.activity = [];
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "begin; update items set label = 'Typed Begin' where id = 2"
    );
    expect(run.inTransaction).toBe(true);
    await vi.waitFor(
      () =>
        expect(state.activity.at(-1)).toMatchObject({
          action: "database.transactionRolledBack",
          data: { reason: "idle" },
        }),
      { timeout: 5_000, interval: 100 }
    );
    expect(psql(DB, "select label from items where id = 2")).toBe("b2");
    await svc.resetDbClientSessionsForTests();
  }, 30_000);

  it("cancels pg_sleep, and refuses a second statement while it runs", async () => {
    state.kind = "dev";
    state.activity = [];
    const started = Date.now();
    const running = svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select pg_sleep(30)"
    );
    await vi.waitFor(
      () =>
        expect(
          psql(
            "postgres",
            `select count(*) from pg_stat_activity where usename = '${LOGINS.full.user}' and state = 'active' and query like '%pg_sleep%'`
          )
        ).toBe("1"),
      { timeout: 10_000, interval: 200 }
    );
    await expect(
      svc.runQueryFor(scope("engineer"), ENV_ID, DB, "select 1")
    ).rejects.toMatchObject({ code: "dbClientBusy" });
    await expect(
      svc.cancelQueryFor(scope("engineer"), ENV_ID, DB)
    ).resolves.toEqual({ cancelled: true });
    const run = await running;
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(run.results[0]).toMatchObject({
      error: { code: "dbClientCancelled" },
    });
    expect(state.activity.at(-1)?.data).toMatchObject({ outcome: "cancelled" });
    // The session is usable afterwards.
    const after = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select 1"
    );
    expect(after.results[0]).toMatchObject({ rows: [[1]] });
  }, 30_000);

  it("writes no literal into the audit row and pages a big result", async () => {
    state.kind = "dev";
    state.activity = [];
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select g, 'Secret Text ' || g from generate_series(1, 2500) g where g > 0 and 'Jane Roe' <> $$Dollar Secret$$"
    );
    const first = run.results[0] as {
      rows: unknown[][];
      cursorId: string;
      rowCount: number;
    };
    expect(first.rows).toHaveLength(1000);
    expect(first.rowCount).toBe(2500);
    const more = await svc.fetchMoreFor(
      scope("engineer"),
      ENV_ID,
      DB,
      first.cursorId
    );
    expect(more.rows[0]?.[0]).toBe(1001);
    const text = JSON.stringify(state.activity);
    for (const literal of [
      "Secret Text",
      "Jane Roe",
      "Dollar Secret",
      "2500",
    ]) {
      expect(text, literal).not.toContain(literal);
    }
    expect(state.activity[0]?.data.statements).toBe(
      "select g, ? || g from generate_series(?, ?) g where g > ? and ? <> ?"
    );
  }, 30_000);

  it("returns json/jsonb cells as text cut at 64 KiB", async () => {
    state.kind = "dev";
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select jsonb_build_object('note', repeat('x', 70000)) as big, '{\"a\": [1, 2]}'::json as small, array[1, 2] as arr"
    );
    const result = run.results[0] as {
      rows: unknown[][];
      truncatedCells: [number, number][];
    };
    expect(String(result.rows[0]?.[0]).length).toBe(64 * 1024);
    expect(String(result.rows[0]?.[0]).startsWith('{"note":"xxx')).toBe(true);
    expect(result.rows[0]?.[1]).toBe('{"a":[1,2]}');
    expect(result.rows[0]?.[2]).toBe("[1,2]");
    expect(result.truncatedCells).toEqual([[0, 0]]);
  }, 30_000);

  it("cuts 2 MB text, bytea and jsonb cells inside the engine on the Data tab; the SQL tab streams 50 rows at a time", async () => {
    state.kind = "dev";
    psql(
      DB,
      `create table big_cells (id int primary key, body text, data bytea, doc jsonb, small varchar(20));
       insert into big_cells values
         (1, repeat('é', 2000000), convert_to(repeat('z', 2000000), 'UTF8'), jsonb_build_object('n', repeat('x', 2000000)), 'kept'),
         (2, 'short', '\\x0102', '{"a": 1}', null);
       grant select on big_cells to ${LOGINS.full.user}, ${LOGINS.data.user}, ${LOGINS.read.user};`
    );
    await svc.resetDbClientSessionsForTests();
    state.raw.maxCell = 0;
    const page = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
      schema: "public",
      table: "big_cells",
    });
    // The driver never got more than CELL_LIMIT + 1 of any cell.
    expect(state.raw.maxCell).toBe(64 * 1024 + 1);
    const [first, second] = page.rows;
    expect(String(first?.[1]).length).toBe(64 * 1024);
    expect(String(first?.[1]).startsWith("éé")).toBe(true);
    expect((first?.[2] as Uint8Array | undefined)?.byteLength).toBe(64 * 1024);
    expect(String(first?.[3]).length).toBe(64 * 1024);
    expect(String(first?.[3]).startsWith('{"n": "xxx')).toBe(true);
    expect(first?.[4]).toBe("kept");
    // Cut cells are marked (the grid won't edit them); short ones are whole.
    expect(page.truncatedCells).toEqual([
      [0, 1],
      [0, 2],
      [0, 3],
    ]);
    expect(second?.slice(1)).toEqual([
      "short",
      Buffer.from([1, 2]),
      '{"a": 1}',
      null,
    ]);
    // Sorted by a cut column: the engine sorts the column itself.
    const sorted = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
      schema: "public",
      table: "big_cells",
      sort: [{ column: "body", dir: "desc" }],
    });
    expect(sorted.rows.map((r) => String(r[0]))).toEqual(
      psql(DB, "select id from big_cells order by body desc").split("\n")
    );

    // The SQL tab: whole rows reach the cores in batches of at most 50.
    state.raw.maxBatch = 0;
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "select g, repeat('y', 300000) from generate_series(1, 120) g"
    );
    const result = run.results[0] as { rowCount: number };
    expect(result.rowCount).toBe(120);
    expect(state.raw.maxBatch).toBeLessThanOrEqual(50);
    expect(state.raw.maxBatch).toBeGreaterThan(0);
  }, 60_000);

  it("reads character(n) back exactly, trailing blanks kept (never cut), and cuts varchar(n) only past the limit", async () => {
    state.kind = "dev";
    psql(
      DB,
      `create table padded (id int primary key, code character(10), note character varying(70000), short character varying(20));
       insert into padded values (1, 'ab', repeat('n', 70000), 'kept  ');
       grant select on padded to ${LOGINS.full.user};`
    );
    const page = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
      schema: "public",
      table: "padded",
    });
    const row = page.rows[0];
    expect(row?.[1]).toBe("ab        ");
    expect(String(row?.[2]).length).toBe(64 * 1024);
    expect(row?.[3]).toBe("kept  ");
    expect(page.truncatedCells).toEqual([[0, 2]]);
  }, 30_000);

  it("closing the environment's sessions ends their connections and rolls back", async () => {
    state.kind = "dev";
    state.activity = [];
    await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [
      {
        table: { schema: "public", name: "items" },
        op: "update",
        key: { id: "2" },
        values: { label: "Closed Before Commit" },
      },
    ]);
    const connections = () =>
      psql(
        "postgres",
        `select count(*) from pg_stat_activity where usename = '${LOGINS.full.user}'`
      );
    expect(connections()).toBe("1");
    const { closeDbClientSessions } = await import("@/lib/db-client/registry");
    await closeDbClientSessions(ENV_ID, ["full", "data"]);
    await vi.waitFor(() => expect(connections()).toBe("0"), {
      timeout: 5_000,
      interval: 100,
    });
    expect(psql(DB, "select label from items where id = 2")).toBe("b2");
    expect(state.activity.at(-1)).toMatchObject({
      action: "database.transactionRolledBack",
      data: { reason: "sessionClosed" },
    });
  }, 30_000);

  it("readTableFor pages by a timestamp(6) key exactly at a page boundary, filters by parameters and keeps an open transaction through a failing read", async () => {
    const tz = process.env.TZ;
    process.env.TZ = "Asia/Jakarta";
    try {
      psql(
        DB,
        `create table pages (at timestamp(6), seq int, note text, primary key (at, seq));
         insert into pages values
           ('2026-01-02 03:04:05.123455', 1, '50% off'),
           ('2026-01-02 03:04:05.123456', 1, 'Fifty'),
           ('2026-01-02 03:04:05.123456', 2, null),
           ('2026-01-02 03:04:05.123457', 1, '50_ off');
         create view pages_view as select seq, note from pages;
         grant select, insert, update, delete on pages to ${LOGINS.data.user}, ${LOGINS.full.user};
         grant select on pages, pages_view to ${LOGINS.read.user}, ${LOGINS.full.user};`
      );
      state.kind = "prod";
      const read = (request: Record<string, unknown>) =>
        svc.readTableFor(scope("engineer"), ENV_ID, DB, {
          schema: "public",
          table: "pages",
          ...request,
        });
      const first = await read({ limit: 2 });
      expect(first.paging).toBe("keyset");
      expect(first.rows.map((r) => [r[0], r[1]])).toEqual([
        ["2026-01-02 03:04:05.123455", 1],
        ["2026-01-02 03:04:05.123456", 1],
      ]);
      expect(first.next).toEqual({ key: ["2026-01-02 03:04:05.123456", 1] });
      const second = await read({
        limit: 2,
        after: first.next as { key: string[] },
      });
      expect(second.rows.map((r) => [r[0], r[1]])).toEqual([
        ["2026-01-02 03:04:05.123456", 2],
        ["2026-01-02 03:04:05.123457", 1],
      ]);
      expect(second.next).toBeNull();

      // The key's columns in another order and direction: still keyset.
      const desc = await read({
        limit: 3,
        sort: [
          { column: "seq", dir: "desc" },
          { column: "at", dir: "desc" },
        ],
      });
      expect(desc.paging).toBe("keyset");
      const rest = await read({
        limit: 3,
        sort: [
          { column: "seq", dir: "desc" },
          { column: "at", dir: "desc" },
        ],
        after: desc.next as { key: string[] },
      });
      expect([...desc.rows, ...rest.rows].map((r) => [r[1], r[0]])).toEqual([
        [2, "2026-01-02 03:04:05.123456"],
        [1, "2026-01-02 03:04:05.123457"],
        [1, "2026-01-02 03:04:05.123456"],
        [1, "2026-01-02 03:04:05.123455"],
      ]);

      // Filters: the wildcard in the value is literal, ILIKE ignores case,
      // a timestamp compared as engine text.
      const like = await read({
        filters: [{ column: "note", op: "contains", value: "50%" }],
      });
      expect(like.rows.map((r) => r[2])).toEqual(["50% off"]);
      const ci = await read({
        filters: [{ column: "note", op: "startsWith", value: "fif" }],
      });
      expect(ci.rows.map((r) => r[2])).toEqual(["Fifty"]);
      const after = await read({
        filters: [
          { column: "at", op: "gt", value: "2026-01-02 03:04:05.123455" },
          { column: "note", op: "isNotNull" },
        ],
      });
      expect(after.rows.map((r) => r[2])).toEqual(["Fifty", "50_ off"]);

      // Offset paging for another sort, and for a view.
      const byNote = await read({
        limit: 2,
        sort: [{ column: "note", dir: "asc" }],
      });
      expect(byNote.paging).toBe("offset");
      expect(byNote.next).toEqual({ offset: 2 });
      const view = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
        schema: "public",
        table: "pages_view",
        limit: 3,
      });
      expect(view).toMatchObject({ paging: "offset", primaryKey: [] });
      expect(view.rows).toHaveLength(3);

      // An injection attempt as a value is just a value.
      const injected = await read({
        filters: [{ column: "note", op: "eq", value: "x' or '1'='1" }],
      });
      expect(injected.rows).toEqual([]);

      // A full session with a pending edit: a read the engine refuses
      // (22P02) doesn't doom the transaction.
      state.kind = "dev";
      await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [
        {
          table: { schema: "public", name: "pages" },
          op: "update",
          key: { at: "2026-01-02 03:04:05.123457", seq: 1 },
          values: { note: "edited" },
        },
      ]);
      await expect(
        svc.readTableFor(scope("engineer"), ENV_ID, DB, {
          schema: "public",
          table: "pages",
          filters: [{ column: "at", op: "eq", value: "not a date" }],
        })
      ).rejects.toMatchObject({
        code: "dbClientStatementFailed",
        params: { engineCode: "22007" },
      });
      const pending = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
        schema: "public",
        table: "pages",
        filters: [{ column: "note", op: "eq", value: "edited" }],
      });
      expect(pending.inTransaction).toBe(true);
      expect(pending.rows).toHaveLength(1);
      await svc.commitFor(scope("engineer"), ENV_ID, DB);
      expect(psql(DB, "select count(*) from pages where note = 'edited'")).toBe(
        "1"
      );
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  }, 60_000);

  it("readTableFor pages and edits an int8 key past 2^53 and a numeric exactly", async () => {
    psql(
      DB,
      `create table big (id int8 primary key, amount numeric(38,10), label text);
       insert into big values (9007199254740992, 12345678901234567890.0123456789, 'a'), (9007199254740993, 0.1, 'b');
       grant select, insert, update, delete on big to ${LOGINS.full.user};`
    );
    state.kind = "dev";
    const first = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
      schema: "public",
      table: "big",
      limit: 1,
    });
    expect(first.rows).toEqual([
      ["9007199254740992", "12345678901234567890.0123456789", "a"],
    ]);
    const second = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
      schema: "public",
      table: "big",
      limit: 1,
      after: first.next as { key: string[] },
    });
    expect(second.rows.map((r) => r[0])).toEqual(["9007199254740993"]);
    await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [
      {
        table: { schema: "public", name: "big" },
        op: "update",
        key: { id: "9007199254740993" },
        values: { label: "edited" },
      },
    ]);
    await svc.commitFor(scope("engineer"), ENV_ID, DB);
    expect(psql(DB, "select id || ':' || label from big order by id")).toBe(
      "9007199254740992:a\n9007199254740993:edited"
    );
  }, 60_000);
});
