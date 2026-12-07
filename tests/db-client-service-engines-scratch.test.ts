import { spawn, spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import { type OrgRole, projectRoleForOrgRole } from "@/lib/permissions";
import { type ScratchSshd, startScratchSshd } from "./support/scratch-sshd";

// The DB client's cores on real MariaDB and SQL Server engines, in
// throwaway containers this suite starts from images already on the
// machine (never pulled), memory-capped and removed by name. An in-process
// sshd forwards to each container's published 127.0.0.1 port (a
// systemd-style target). Three scratch logins mirror the provisioned ones
// (full: ALL / db_owner; data: DML / db_datareader + db_datawriter; read:
// SELECT / db_datareader). Proven per engine: the read login's INSERT and
// the data login's CREATE TABLE are refused by the engine and reported as
// dbClientPermissionDenied, the data login can UPDATE, the full login can
// CREATE TABLE, a transaction begun in SQL is seen (@@in_transaction /
// @@TRANCOUNT) and rolled back when idle, grid edits commit, and the
// catalog lists the primary key. For agents (batch 12a Ruling 24): an
// agent's query_database is enforced by the engine — on MariaDB one READ
// ONLY transaction (a writing function called from a SELECT is refused,
// refused outright while the agent's transaction is open), on SQL Server the
// read-only login (dbClientReadOnlyLoginMissing while it is off).
//
//   DB_CLIENT_SCRATCH_DB=1 bun --bun vitest run tests/db-client-service-engines-scratch.test.ts
const enabled = process.env.DB_CLIENT_SCRATCH_DB === "1";
const MARIADB_IMAGE = "docker.io/library/mariadb:11";
const MSSQL_IMAGE = "mcr.microsoft.com/mssql/server:2022-latest";
const MARIADB = "menara-dbc-t4-mariadb";
const MSSQL = "menara-dbc-t4-mssql";
const SSH_PASSWORD = "engines-scratch-pw";
const ENV_ID = "0197f3a0-1b2c-7def-8000-00000000e0e1";
const PROJECT = "0197f3a0-1b2c-7def-8000-0000000000a1";
const DB = "t4db";
// Fictional, local throwaway credentials.
const ROOT_PW = "ThrowawayRoot0123456789abcdefAB";
const SA_PW = "Throwaway-Sa-0123456789abcdefAB";
const LOGINS = {
  full: { user: "menara_t4_rw", password: "T4Rw-Scratch0123456789abcdefABCD" },
  data: { user: "menara_t4_dw", password: "T4Dw-Scratch0123456789abcdefABCD" },
  read: { user: "menara_t4_ro", password: "T4Ro-Scratch0123456789abcdefABCD" },
};

// An MCP agent's calls: its own sessions, apart from the person's.
const AGENT = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-engines",
};

const state = vi.hoisted(() => ({
  sshPort: 0,
  engine: "mysql" as "mysql" | "mssql",
  port: 0,
  kind: "dev",
  // The read-only login is off (dbClientLoginName answers null for it).
  readLoginOff: false,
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
    password: "engines-scratch-pw",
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
    password: "engines-scratch-pw",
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
        dbType: state.engine,
        dbName: "t4db",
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
    kind === "read" && state.readLoginOff
      ? null
      : `menara_t4_${{ full: "rw", data: "dw", read: "ro" }[kind]}`,
  dbClientCredentials: async (_s: unknown, kind: "full" | "data" | "read") =>
    ({
      full: {
        user: "menara_t4_rw",
        password: "T4Rw-Scratch0123456789abcdefABCD",
      },
      data: {
        user: "menara_t4_dw",
        password: "T4Dw-Scratch0123456789abcdefABCD",
      },
      read: {
        user: "menara_t4_ro",
        password: "T4Ro-Scratch0123456789abcdefABCD",
      },
    })[kind],
  dbServiceRowOf: async () => ({
    serviceType: "systemd",
    serviceName: "db",
    dbType: state.engine,
    databaseHost: null,
    runtime: null,
    dbPort: state.port,
    trustServerCertificate: true,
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

type Result = { code: number; stdout: string; stderr: string };

function podman(args: string[], stdin?: string): Promise<Result> {
  return new Promise((resolve, reject) => {
    const proc = spawn("podman", args, {
      stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (d) => {
      stdout += d;
    });
    proc.stderr?.on("data", (d) => {
      stderr += d;
    });
    proc.on("error", reject);
    proc.on("close", (code) =>
      resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() })
    );
    if (stdin !== undefined) proc.stdin?.end(stdin);
  });
}

const hasImage = (image: string) =>
  spawnSync("podman", ["image", "exists", image]).status === 0;
const remove = (name: string) =>
  spawnSync("podman", ["rm", "-f", "-t", "0", name], { stdio: "ignore" });
const mappedPort = (name: string, port: number) =>
  Number(
    spawnSync("podman", ["port", name, String(port)], { encoding: "utf8" })
      .stdout.trim()
      .split(":")
      .pop()
  );

async function waitFor(check: () => Promise<boolean>, seconds: number) {
  for (let i = 0; i < seconds; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("engine did not come up");
}

function scope(orgRole: OrgRole): AccessScope {
  return {
    userId: `user-${orgRole}`,
    orgRole,
    projectRoles: { [PROJECT]: projectRoleForOrgRole(orgRole) },
    seesAllProjects: false,
  };
}

let sshd: ScratchSshd | null = null;
async function sshdPort(): Promise<number> {
  sshd ??= await startScratchSshd({
    password: SSH_PASSWORD,
    allowed: () => false,
  });
  return sshd.port;
}

/** The common checks, run once per engine. */
function engineChecks(opts: {
  createTable: string;
  denied: { read: string; data: string };
  beginSql: string;
  updateTwo: string;
  label: (id: number) => Promise<string>;
  schema: string;
  // Creates `pages` (at <timestamp with 6-7 digits>, seq, note; key (at, seq))
  // with the rows of PAGE_ROWS below.
  createPages: () => Promise<{ code: number | null }>;
  // Creates `big` (id bigint key, label) with ids 2^53 .. 2^53 + 2.
  createBig: () => Promise<{ code: number | null }>;
  stamp: (micro: string) => string;
  // Creates `big_cells` (id key, body: 2,000,000 × 'é' in an unbounded
  // text type, data: 2,000,000 bytes, doc: a ~2 MB JSON/XML value, small:
  // a short text) with row 1 big and row 2 short.
  createBigCells: () => Promise<{ code: number | null }>;
  // Creates another database the full login may USE; the statement that
  // switches to it.
  createOther: () => Promise<{ code: number | null }>;
  useOther: string;
  currentDatabase: string;
}) {
  let svc: typeof import("@/server/services/db-client");

  beforeAll(async () => {
    svc = await import("@/server/services/db-client");
  });

  it("the read login's INSERT is refused by the engine, coded", async () => {
    await svc.resetDbClientSessionsForTests();
    // A read session: the qa set on prod.
    state.kind = "prod";
    try {
      const run = await svc.runQueryFor(
        scope("qa"),
        ENV_ID,
        DB,
        "SELECT COUNT(*) FROM items; INSERT INTO items VALUES (99, 'Jane Roe')"
      );
      const last = run.results.at(-1) as {
        error?: { code: string; params: Record<string, unknown> };
      };
      expect(last.error).toMatchObject({
        code: "dbClientPermissionDenied",
        params: { engineCode: opts.denied.read },
      });
      expect(JSON.stringify(state.activity)).not.toContain("Jane Roe");
    } finally {
      state.kind = "dev";
      await svc.resetDbClientSessionsForTests();
    }
  }, 60_000);

  it("the data login can UPDATE but not CREATE TABLE (coded)", async () => {
    const updated = await svc.runQueryFor(
      scope("qa"),
      ENV_ID,
      DB,
      opts.updateTwo
    );
    expect(updated.results.at(-1)).toMatchObject({ rowsAffected: 1 });
    expect(await opts.label(2)).toBe("b2");
    const created = await svc.runQueryFor(
      scope("qa"),
      ENV_ID,
      DB,
      opts.createTable.replace("{name}", "qa_made")
    );
    expect(created.results.at(-1)).toMatchObject({
      error: {
        code: "dbClientPermissionDenied",
        params: { engineCode: opts.denied.data },
      },
    });
  }, 60_000);

  it("the full login can CREATE TABLE", async () => {
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      opts.createTable.replace("{name}", "engineer_made")
    );
    expect(run.results.at(-1)).not.toHaveProperty("error");
  }, 60_000);

  it("lists the table with its primary key", async () => {
    const catalog = await svc.listObjectsFor(scope("qa"), ENV_ID, DB);
    const items = catalog.schemas
      .find((s) => s.name === opts.schema)
      ?.objects.find((o) => o.name === "items");
    expect(items).toMatchObject({ type: "table", primaryKey: ["id"] });
    expect(items?.columns.map((c) => c.name)).toEqual(["id", "label"]);
  }, 60_000);

  it("commits grid edits made by primary key", async () => {
    state.activity = [];
    const applied = await svc.applyEditsFor(scope("qa"), ENV_ID, DB, [
      {
        table: { schema: opts.schema, name: "items" },
        op: "update",
        key: { id: 1 },
        values: { label: "Edited Label" },
      },
    ]);
    expect(applied).toMatchObject({ inTransaction: true });
    expect(applied.results[0]).toMatchObject({ rowsAffected: 1 });
    await svc.commitFor(scope("qa"), ENV_ID, DB);
    expect(await opts.label(1)).toBe("Edited Label");
    expect(state.activity.map((a) => a.action)).toEqual([
      "database.queryRun",
      "database.transactionCommitted",
    ]);
    expect(JSON.stringify(state.activity)).not.toContain("Edited Label");
  }, 60_000);

  it("sees a transaction begun in SQL and rolls it back when idle", async () => {
    await svc.resetDbClientSessionsForTests({ txIdleMs: 700 });
    state.activity = [];
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      opts.beginSql
    );
    expect(run.results.every((r) => !("error" in r))).toBe(true);
    expect(run.inTransaction).toBe(true);
    await vi.waitFor(
      () =>
        expect(state.activity.at(-1)).toMatchObject({
          action: "database.transactionRolledBack",
          data: { reason: "idle" },
        }),
      { timeout: 5_000, interval: 100 }
    );
    expect(await opts.label(2)).toBe("b2");
    await svc.resetDbClientSessionsForTests();
  }, 60_000);

  it("readTableFor gets 2 MB cells cut inside the engine (chars for text, bytes for binary) and marks them cut", async () => {
    expect(await opts.createBigCells()).toMatchObject({ code: 0 });
    await svc.resetDbClientSessionsForTests();
    state.raw.maxCell = 0;
    const page = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
      schema: opts.schema,
      table: "big_cells",
    });
    expect(state.raw.maxCell).toBe(64 * 1024 + 1);
    const [first, second] = page.rows;
    expect(String(first?.[1]).length).toBe(64 * 1024);
    expect(String(first?.[1]).slice(0, 2)).toBe("\u00e9\u00e9");
    expect((first?.[2] as Uint8Array | undefined)?.byteLength).toBe(64 * 1024);
    expect(String(first?.[3]).length).toBe(64 * 1024);
    expect(first?.[4]).toBe("kept");
    expect(page.truncatedCells).toEqual([
      [0, 1],
      [0, 2],
      [0, 3],
    ]);
    expect(second?.[1]).toBe("short");
    expect(page.next).toBeNull();
  }, 60_000);

  it("the SQL tab hands whole rows over 50 at a time", async () => {
    state.raw.maxBatch = 0;
    const run = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      "SELECT a.id FROM big_cells a CROSS JOIN big_cells b CROSS JOIN big_cells c CROSS JOIN big_cells d CROSS JOIN big_cells e CROSS JOIN big_cells f CROSS JOIN big_cells g"
    );
    expect(run.results[0]).toMatchObject({ rowCount: 128 });
    expect(state.raw.maxBatch).toBeGreaterThan(0);
    expect(state.raw.maxBatch).toBeLessThanOrEqual(50);
  }, 60_000);

  it("a USE to another database closes the session, rolls its transaction back (recorded) and answers dbClientDatabaseChanged", async () => {
    expect(await opts.createOther()).toMatchObject({ code: 0 });
    await svc.resetDbClientSessionsForTests();
    const before = await opts.label(2);
    await svc.runQueryFor(scope("engineer"), ENV_ID, DB, opts.beginSql);
    state.activity = [];
    await expect(
      svc.runQueryFor(scope("engineer"), ENV_ID, DB, opts.useOther, {
        confirmDatabase: DB,
      })
    ).rejects.toMatchObject({
      code: "dbClientDatabaseChanged",
      params: { database: DB },
    });
    expect(await opts.label(2)).toBe(before);
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "database.transactionRolledBack",
        data: expect.objectContaining({ reason: "sessionClosed" }),
      }),
      expect.objectContaining({
        action: "database.queryRun",
        data: expect.objectContaining({
          outcome: "error",
          errorCode: "dbClientDatabaseChanged",
        }),
      }),
    ]);
    // A new session, on the session's own database again.
    const again = await svc.runQueryFor(
      scope("engineer"),
      ENV_ID,
      DB,
      opts.currentDatabase
    );
    expect((again.results[0] as { rows: unknown[][] }).rows[0]?.[0]).toBe(DB);
  }, 60_000);

  it("readTableFor pages by a fractional-second key exactly at a page boundary and filters by parameters (read login)", async () => {
    expect(await opts.createPages()).toMatchObject({ code: 0 });
    state.kind = "prod";
    try {
      const read = (request: Record<string, unknown>) =>
        svc.readTableFor(scope("qa"), ENV_ID, DB, {
          schema: opts.schema,
          table: "pages",
          ...request,
        });
      const first = await read({ limit: 2 });
      expect(first.paging).toBe("keyset");
      expect(first.primaryKey).toEqual(["at", "seq"]);
      expect(first.rows.map((r) => [r[0], r[1]])).toEqual([
        [opts.stamp("5"), 1],
        [opts.stamp("6"), 1],
      ]);
      const second = await read({
        limit: 2,
        after: first.next as { key: string[] },
      });
      expect(second.rows.map((r) => [r[0], r[1]])).toEqual([
        [opts.stamp("6"), 2],
        [opts.stamp("7"), 1],
      ]);
      expect(second.next).toBeNull();
      const desc = await read({
        limit: 2,
        sort: [
          { column: "at", dir: "desc" },
          { column: "seq", dir: "desc" },
        ],
      });
      const descRest = await read({
        limit: 2,
        sort: [
          { column: "at", dir: "desc" },
          { column: "seq", dir: "desc" },
        ],
        after: desc.next as { key: string[] },
      });
      expect([...desc.rows, ...descRest.rows].map((r) => r[1])).toEqual([
        1, 2, 1, 1,
      ]);
      const like = await read({
        filters: [{ column: "note", op: "contains", value: "50%" }],
      });
      expect(like.rows.map((r) => r[2])).toEqual(["50% off"]);
      const bracket = await read({
        filters: [{ column: "note", op: "startsWith", value: "[a" }],
      });
      expect(bracket.rows.map((r) => r[2])).toEqual(["[a]"]);
      const later = await read({
        filters: [{ column: "at", op: "ge", value: opts.stamp("6") }],
        sort: [{ column: "note", dir: "asc" }],
        limit: 1,
      });
      expect(later.paging).toBe("offset");
      expect(later.next).toEqual({ offset: 1 });
      const injected = await read({
        filters: [{ column: "note", op: "eq", value: "x' OR '1'='1" }],
      });
      expect(injected.rows).toEqual([]);
    } finally {
      state.kind = "dev";
      await svc.resetDbClientSessionsForTests();
    }
  }, 60_000);

  it("pages and edits a bigint key past 2^53 exactly, and refuses non-numeric filter text", async () => {
    expect(await opts.createBig()).toMatchObject({ code: 0 });
    const read = (request: Record<string, unknown>) =>
      svc.readTableFor(scope("engineer"), ENV_ID, DB, {
        schema: opts.schema,
        table: "big",
        ...request,
      });
    const first = await read({ limit: 1 });
    expect(first.rows.map((r) => r[0])).toEqual(["9007199254740992"]);
    expect(first.next).toEqual({ key: ["9007199254740992"] });
    const second = await read({ limit: 1, after: first.next });
    expect(second.rows.map((r) => r[0])).toEqual(["9007199254740993"]);
    const third = await read({ limit: 1, after: second.next });
    expect(third.rows.map((r) => r[0])).toEqual(["9007199254740994"]);
    const exact = await read({
      filters: [{ column: "id", op: "eq", value: "9007199254740993" }],
    });
    expect(exact.rows.map((r) => r[0])).toEqual(["9007199254740993"]);
    for (const value of ["abc", "1.5", "1e3"]) {
      await expect(
        read({ filters: [{ column: "id", op: "eq", value }] }),
        value
      ).rejects.toMatchObject({
        code: "dbClientInvalidRead",
        params: { reason: "filterValue", column: "id" },
      });
    }
    await svc.applyEditsFor(scope("engineer"), ENV_ID, DB, [
      {
        table: { schema: opts.schema, name: "big" },
        op: "update",
        key: { id: "9007199254740993" },
        values: { label: "edited" },
      },
    ]);
    await svc.commitFor(scope("engineer"), ENV_ID, DB);
    const after = await read({});
    expect(after.rows.map((r) => [r[0], r[1]])).toEqual([
      ["9007199254740992", "a"],
      ["9007199254740993", "edited"],
      ["9007199254740994", "c"],
    ]);
  }, 60_000);
}

describe.skipIf(!(enabled && hasImage(MARIADB_IMAGE)))(
  "DB client cores on MariaDB",
  () => {
    const admin = (sql: string) =>
      podman(
        [
          "exec",
          "-i",
          "-e",
          `MYSQL_PWD=${ROOT_PW}`,
          MARIADB,
          "mariadb",
          "-h",
          "127.0.0.1",
          "-u",
          "root",
          "-N",
          "-B",
          DB,
        ],
        sql
      );

    beforeAll(async () => {
      remove(MARIADB);
      const started = spawnSync("podman", [
        "run",
        "-d",
        "--name",
        MARIADB,
        "--memory",
        "768m",
        "-e",
        `MARIADB_ROOT_PASSWORD=${ROOT_PW}`,
        "-e",
        `MARIADB_DATABASE=${DB}`,
        "-p",
        "127.0.0.1::3306",
        MARIADB_IMAGE,
      ]);
      expect(started.status).toBe(0);
      await waitFor(async () => (await admin("SELECT 1;")).code === 0, 90);
      const { full, data, read } = LOGINS;
      const setup = await admin(
        [
          "CREATE TABLE items (id int primary key, label varchar(50));",
          "INSERT INTO items VALUES (1, 'a'), (2, 'b');",
          `CREATE USER '${full.user}'@'%' IDENTIFIED BY '${full.password}';`,
          `GRANT ALL ON ${DB}.* TO '${full.user}'@'%';`,
          `CREATE USER '${data.user}'@'%' IDENTIFIED BY '${data.password}';`,
          `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE TEMPORARY TABLES ON ${DB}.* TO '${data.user}'@'%';`,
          `CREATE USER '${read.user}'@'%' IDENTIFIED BY '${read.password}';`,
          `GRANT SELECT ON ${DB}.* TO '${read.user}'@'%';`,
        ].join("\n")
      );
      expect(setup).toMatchObject({ code: 0 });
      state.engine = "mysql";
      state.port = mappedPort(MARIADB, 3306);
      state.sshPort = await sshdPort();
    }, 180_000);

    afterAll(async () => {
      const svc = await import("@/server/services/db-client");
      await svc.resetDbClientSessionsForTests();
      (await import("@/lib/db-client/ssh-pool")).resetSshPoolForTests();
      remove(MARIADB);
    });

    engineChecks({
      createTable: "CREATE TABLE {name} (id int)",
      denied: {
        read: "ER_TABLEACCESS_DENIED_ERROR",
        data: "ER_TABLEACCESS_DENIED_ERROR",
      },
      beginSql:
        "START TRANSACTION; UPDATE items SET label = 'Typed Begin' WHERE id = 2",
      updateTwo: "UPDATE items SET label = 'b2' WHERE id = 2",
      label: async (id) =>
        (await admin(`SELECT label FROM items WHERE id = ${id};`)).stdout,
      schema: DB,
      createPages: () =>
        admin(
          [
            "CREATE TABLE pages (at datetime(6), seq int, note varchar(20), primary key (at, seq));",
            "INSERT INTO pages VALUES ('2026-01-02 03:04:05.123455', 1, '50% off'), ('2026-01-02 03:04:05.123456', 1, '[a]'), ('2026-01-02 03:04:05.123456', 2, NULL), ('2026-01-02 03:04:05.123457', 1, '50_ off');",
          ].join("\n")
        ),
      stamp: (last) => `2026-01-02 03:04:05.12345${last}`,
      createBig: () =>
        admin(
          "CREATE TABLE big (id bigint primary key, label varchar(20)); INSERT INTO big VALUES (9007199254740992, 'a'), (9007199254740993, 'b'), (9007199254740994, 'c');"
        ),
      // Built inside the engine (no client character set in between).
      createBigCells: () =>
        admin(
          [
            "CREATE TABLE big_cells (id int primary key, body longtext CHARACTER SET utf8mb4, data longblob, doc json, small varchar(20));",
            "INSERT INTO big_cells VALUES (1, REPEAT(_utf8mb4 0xC3A9, 2000000), REPEAT(_binary 'z', 2000000), JSON_OBJECT('n', REPEAT('x', 2000000)), 'kept'), (2, 'short', X'0102', '{\"a\": 1}', NULL);",
          ].join("\n")
        ),
      createOther: () =>
        admin(
          `CREATE DATABASE t4other; GRANT SELECT ON t4other.* TO '${LOGINS.full.user}'@'%';`
        ),
      useOther: "USE t4other",
      currentDatabase: "SELECT DATABASE()",
    });

    it("reports a cancelled SLEEP() as cancelled (KILL QUERY makes it return 1)", async () => {
      const svc = await import("@/server/services/db-client");
      state.activity = [];
      const running = svc.runQueryFor(
        scope("engineer"),
        ENV_ID,
        DB,
        "SELECT SLEEP(30)"
      );
      await vi.waitFor(
        async () =>
          expect(
            (
              await admin(
                "SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE INFO = 'SELECT SLEEP(30)';"
              )
            ).stdout
          ).toBe("1"),
        { timeout: 10_000, interval: 200 }
      );
      await expect(
        svc.cancelQueryFor(scope("engineer"), ENV_ID, DB)
      ).resolves.toEqual({ cancelled: true });
      const run = await running;
      expect(run.results[0]).toMatchObject({
        error: { code: "dbClientCancelled" },
      });
      expect(state.activity.at(-1)?.data).toMatchObject({
        outcome: "cancelled",
      });
    }, 60_000);

    it("sets the session timeouts on connect", async () => {
      const svc = await import("@/server/services/db-client");
      const run = await svc.runQueryFor(
        scope("engineer"),
        ENV_ID,
        DB,
        "SELECT @@session.wait_timeout"
      );
      expect(
        String((run.results[0] as { rows: unknown[][] }).rows[0]?.[0])
      ).toBe("1800");
    }, 60_000);

    it("runs an agent's query_database in a READ ONLY transaction: a writing function called from a SELECT is refused by the engine", async () => {
      const svc = await import("@/server/services/db-client");
      const setup = await admin(
        [
          "CREATE TABLE ro_items (id int primary key);",
          "INSERT INTO ro_items VALUES (1), (2);",
          "DELIMITER //",
          "CREATE FUNCTION purge_ro() RETURNS int MODIFIES SQL DATA BEGIN DELETE FROM ro_items WHERE id = 2; RETURN 1; END//",
          "DELIMITER ;",
        ].join("\n")
      );
      expect(setup).toMatchObject({ code: 0 });
      const engineer = scope("engineer");
      const read = await svc.runQueryFor(
        engineer,
        ENV_ID,
        DB,
        "SELECT purge_ro()",
        { readsOnly: true, via: AGENT }
      );
      expect(read.results[0]).toMatchObject({
        error: { code: "dbClientPermissionDenied" },
      });
      expect(read.inTransaction).toBe(false);
      expect((await admin("SELECT COUNT(*) FROM ro_items;")).stdout).toBe("2");
      // The same statement through execute_sql (no readsOnly) runs.
      const write = await svc.runQueryFor(
        engineer,
        ENV_ID,
        DB,
        "SELECT purge_ro()",
        { via: AGENT }
      );
      expect(write.results[0]).not.toHaveProperty("error");
      expect((await admin("SELECT COUNT(*) FROM ro_items;")).stdout).toBe("1");
    }, 60_000);

    it("refuses an agent's query_database while its transaction is open, then runs it once ended", async () => {
      const svc = await import("@/server/services/db-client");
      const engineer = scope("engineer");
      await svc.runQueryFor(engineer, ENV_ID, DB, "START TRANSACTION", {
        via: AGENT,
      });
      await expect(
        svc.runQueryFor(engineer, ENV_ID, DB, "SELECT 1", {
          readsOnly: true,
          via: AGENT,
        })
      ).rejects.toMatchObject({ code: "dbClientTransactionOpen" });
      await svc.rollbackFor(engineer, ENV_ID, DB, { via: AGENT });
      const run = await svc.runQueryFor(engineer, ENV_ID, DB, "SELECT 1", {
        readsOnly: true,
        via: AGENT,
      });
      expect((run.results[0] as { rows: unknown[][] }).rows).toEqual([[1]]);
    }, 60_000);
  }
);

describe.skipIf(!(enabled && hasImage(MSSQL_IMAGE)))(
  "DB client cores on SQL Server",
  () => {
    const sqlcmd = (sql: string) =>
      podman(
        [
          "exec",
          "-i",
          "-e",
          `SQLCMDPASSWORD=${SA_PW}`,
          MSSQL,
          "/opt/mssql-tools18/bin/sqlcmd",
          "-S",
          "localhost",
          "-U",
          "sa",
          "-C",
          "-b",
          "-r0",
          "-x",
          "-h",
          "-1",
          "-W",
          "-d",
          "master",
        ],
        sql
      );

    beforeAll(async () => {
      remove(MSSQL);
      const started = spawnSync("podman", [
        "run",
        "-d",
        "--name",
        MSSQL,
        "--memory",
        "2g",
        "-e",
        "ACCEPT_EULA=Y",
        "-e",
        `MSSQL_SA_PASSWORD=${SA_PW}`,
        "-p",
        "127.0.0.1::1433",
        MSSQL_IMAGE,
      ]);
      expect(started.status).toBe(0);
      await waitFor(async () => (await sqlcmd("SELECT 1")).code === 0, 150);
      const { full, data, read } = LOGINS;
      const login = (l: { user: string; password: string }) =>
        `CREATE LOGIN ${l.user} WITH PASSWORD = '${l.password}', CHECK_POLICY = OFF; CREATE USER ${l.user} FOR LOGIN ${l.user};`;
      const setup = await sqlcmd(
        [
          `CREATE DATABASE ${DB};`,
          "GO",
          `USE ${DB};`,
          "CREATE TABLE dbo.items (id int primary key, label nvarchar(50));",
          "INSERT INTO dbo.items VALUES (1, N'a'), (2, N'b');",
          login(full),
          `ALTER ROLE db_owner ADD MEMBER ${full.user};`,
          login(data),
          `ALTER ROLE db_datareader ADD MEMBER ${data.user}; ALTER ROLE db_datawriter ADD MEMBER ${data.user};`,
          login(read),
          `ALTER ROLE db_datareader ADD MEMBER ${read.user};`,
          "GO",
        ].join("\n")
      );
      expect(setup).toMatchObject({ code: 0 });
      state.engine = "mssql";
      state.port = mappedPort(MSSQL, 1433);
      state.sshPort = await sshdPort();
    }, 240_000);

    afterAll(async () => {
      const svc = await import("@/server/services/db-client");
      await svc.resetDbClientSessionsForTests();
      (await import("@/lib/db-client/ssh-pool")).resetSshPoolForTests();
      await sshd?.close();
      remove(MSSQL);
    });

    engineChecks({
      createTable: "CREATE TABLE dbo.{name} (id int)",
      denied: { read: "229", data: "262" },
      beginSql:
        "BEGIN TRANSACTION; UPDATE dbo.items SET label = N'Typed Begin' WHERE id = 2",
      updateTwo: "UPDATE dbo.items SET label = N'b2' WHERE id = 2",
      label: async (id) =>
        (
          await sqlcmd(
            `SET NOCOUNT ON; SELECT label FROM ${DB}.dbo.items WHERE id = ${id};`
          )
        ).stdout,
      schema: "dbo",
      createPages: () =>
        sqlcmd(
          [
            `USE ${DB};`,
            "CREATE TABLE dbo.pages (at datetime2(7), seq int, note nvarchar(20), primary key (at, seq));",
            "INSERT INTO dbo.pages VALUES ('2026-01-02 03:04:05.1234565', 1, N'50% off'), ('2026-01-02 03:04:05.1234566', 1, N'[a]'), ('2026-01-02 03:04:05.1234566', 2, NULL), ('2026-01-02 03:04:05.1234567', 1, N'50_ off');",
            "GO",
          ].join("\n")
        ),
      stamp: (last) => `2026-01-02 03:04:05.123456${last}`,
      createBig: () =>
        sqlcmd(
          [
            `USE ${DB};`,
            "CREATE TABLE dbo.big (id bigint primary key, label nvarchar(20));",
            "INSERT INTO dbo.big VALUES (9007199254740992, N'a'), (9007199254740993, N'b'), (9007199254740994, N'c');",
            "GO",
          ].join("\n")
        ),
      // Built inside the engine (no client character set in between).
      createBigCells: () =>
        sqlcmd(
          [
            `USE ${DB};`,
            "CREATE TABLE dbo.big_cells (id int primary key, body nvarchar(max), data varbinary(max), doc xml, small nvarchar(20));",
            "INSERT INTO dbo.big_cells VALUES (1, REPLICATE(CAST(NCHAR(233) AS nvarchar(max)), 2000000), CAST(REPLICATE(CAST('z' AS varchar(max)), 2000000) AS varbinary(max)), CAST(N'<n>' + REPLICATE(CAST(N'x' AS nvarchar(max)), 2000000) + N'</n>' AS xml), N'kept'), (2, N'short', 0x0102, N'<a/>', NULL);",
            "GO",
          ].join("\n")
        ),
      createOther: () =>
        sqlcmd(
          [
            "CREATE DATABASE t4other;",
            "GO",
            `USE t4other; CREATE USER ${LOGINS.full.user} FOR LOGIN ${LOGINS.full.user};`,
            "GO",
          ].join("\n")
        ),
      useOther: "USE t4other",
      currentDatabase: "SELECT DB_NAME()",
    });

    it("routes an agent's query_database to the read-only login, refused while that login is off", async () => {
      const svc = await import("@/server/services/db-client");
      const engineer = scope("engineer");
      const who = async (readsOnly: boolean) => {
        const run = await svc.runQueryFor(
          engineer,
          ENV_ID,
          DB,
          "SELECT SUSER_NAME()",
          { readsOnly, via: AGENT }
        );
        return (run.results[0] as { rows: unknown[][] }).rows[0]?.[0];
      };
      // The engineer's level is full; query_database still reads as the
      // read-only login, execute_sql runs on the full one.
      expect(await who(true)).toBe(LOGINS.read.user);
      expect(await who(false)).toBe(LOGINS.full.user);
      state.readLoginOff = true;
      try {
        await expect(
          svc.runQueryFor(engineer, ENV_ID, DB, "SELECT 1", {
            readsOnly: true,
            via: AGENT,
          })
        ).rejects.toMatchObject({ code: "dbClientReadOnlyLoginMissing" });
      } finally {
        state.readLoginOff = false;
      }
    }, 60_000);

    it("keeps the duplicate key value out of a unique-key error", async () => {
      const svc = await import("@/server/services/db-client");
      const run = await svc.runQueryFor(
        scope("engineer"),
        ENV_ID,
        DB,
        "INSERT INTO dbo.items VALUES (1, N'Jane Roe')"
      );
      const error = (
        run.results[0] as {
          error: { code: string; params: Record<string, unknown> };
        }
      ).error;
      expect(error).toMatchObject({
        code: "dbClientStatementFailed",
        params: { engineCode: "2627" },
      });
      expect(String(error.params.message)).toContain(
        "The duplicate key value is (?)"
      );
      expect(JSON.stringify(run.results)).not.toMatch(/\(1\)|Jane Roe/);
    }, 60_000);

    it("returns datetime2(7) as the engine's text and edits a row keyed on it", async () => {
      const svc = await import("@/server/services/db-client");
      const tz = process.env.TZ;
      process.env.TZ = "Asia/Jakarta";
      try {
        const setup = await sqlcmd(
          [
            `USE ${DB};`,
            "CREATE TABLE dbo.stamps (at datetime2(7) primary key, d date, t time(3), label nvarchar(20));",
            "INSERT INTO dbo.stamps VALUES ('2026-01-02 03:04:05.1234567', '2026-01-02', '13:14:15.678', N'a');",
            "GO",
          ].join("\n")
        );
        expect(setup).toMatchObject({ code: 0 });
        const run = await svc.runQueryFor(
          scope("qa"),
          ENV_ID,
          DB,
          "SELECT at, d, t FROM dbo.stamps"
        );
        const rows = (run.results[0] as { rows: unknown[][] }).rows;
        expect(rows[0]).toEqual([
          "2026-01-02 03:04:05.1234567",
          "2026-01-02",
          "13:14:15.678",
        ]);
        const applied = await svc.applyEditsFor(scope("qa"), ENV_ID, DB, [
          {
            table: { schema: "dbo", name: "stamps" },
            op: "update",
            key: { at: rows[0]?.[0] },
            values: { label: "edited" },
          },
        ]);
        expect(
          applied.results.map((r) => ("rowsAffected" in r ? r.rowsAffected : r))
        ).toEqual([1]);
        await svc.commitFor(scope("qa"), ENV_ID, DB);
        expect(
          (await sqlcmd(`SET NOCOUNT ON; SELECT label FROM ${DB}.dbo.stamps;`))
            .stdout
        ).toContain("edited");
      } finally {
        if (tz === undefined) delete process.env.TZ;
        else process.env.TZ = tz;
      }
    }, 60_000);

    it("pages a varchar key under a SQL collation in ORDER BY order, every row exactly once", async () => {
      const svc = await import("@/server/services/db-client");
      const setup = await sqlcmd(
        [
          `USE ${DB};`,
          "CREATE TABLE dbo.codes (code varchar(20) COLLATE SQL_Latin1_General_CP1_CI_AS primary key, n int);",
          "INSERT INTO dbo.codes VALUES ('a-b', 1), ('ab', 2), ('a b', 3), ('a''b', 4), ('a_b', 5), ('aa', 6), ('a-a', 7), ('a''a', 8);",
          "GO",
        ].join("\n")
      );
      expect(setup).toMatchObject({ code: 0 });
      const ordered = (
        await sqlcmd(
          `SET NOCOUNT ON; SELECT code FROM ${DB}.dbo.codes ORDER BY code;`
        )
      ).stdout
        .split("\n")
        .map((l) => l.trimEnd())
        .filter(Boolean);
      expect(ordered).toHaveLength(8);
      for (const limit of [1, 2, 3]) {
        const seen: unknown[] = [];
        let after: unknown;
        for (let guard = 0; guard < 20; guard++) {
          const page = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
            schema: "dbo",
            table: "codes",
            limit,
            ...(after ? { after } : {}),
          } as never);
          seen.push(...page.rows.map((r) => r[0]));
          if (!page.next) break;
          after = page.next;
        }
        expect(seen, `limit ${limit}`).toEqual(ordered);
      }
    }, 60_000);

    it("pages an alias-typed varchar key by its base type, every row exactly once", async () => {
      const svc = await import("@/server/services/db-client");
      const setup = await sqlcmd(
        [
          `USE ${DB};`,
          "CREATE TYPE dbo.Code FROM varchar(20) NOT NULL;",
          "GO",
          "CREATE TABLE dbo.aliased (code dbo.Code primary key, n int);",
          "INSERT INTO dbo.aliased VALUES ('a-b', 1), ('ab', 2), ('a b', 3), ('a''b', 4), ('a_b', 5), ('aa', 6), ('a-a', 7), ('a''a', 8);",
          "GO",
        ].join("\n")
      );
      expect(setup).toMatchObject({ code: 0 });
      const ordered = (
        await sqlcmd(
          `SET NOCOUNT ON; SELECT code FROM ${DB}.dbo.aliased ORDER BY code;`
        )
      ).stdout
        .split("\n")
        .map((l) => l.trimEnd())
        .filter(Boolean);
      const seen: unknown[] = [];
      let after: unknown;
      for (let guard = 0; guard < 20; guard++) {
        const page = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
          schema: "dbo",
          table: "aliased",
          limit: 1,
          ...(after ? { after } : {}),
        } as never);
        expect(page.columns[0]).toMatchObject({
          type: "Code",
          baseType: "varchar(20)",
        });
        seen.push(...page.rows.map((r) => r[0]));
        if (!page.next) break;
        after = page.next;
      }
      expect(seen).toEqual(ordered);
    }, 60_000);

    it("cuts ~100 KB text, ntext and image cells at CELL_LIMIT + 1 inside the engine (cast to their max types first) and marks them cut", async () => {
      const svc = await import("@/server/services/db-client");
      expect(
        await sqlcmd(
          [
            `USE ${DB};`,
            "CREATE TABLE dbo.legacy_cells (id int primary key, t text, n ntext, i image);",
            "INSERT INTO dbo.legacy_cells VALUES (1, REPLICATE(CAST('a' AS varchar(max)), 100000), REPLICATE(CAST(NCHAR(233) AS nvarchar(max)), 100000), CAST(REPLICATE(CAST('c' AS varchar(max)), 100000) AS varbinary(max))), (2, 'short', N'short', 0x0102);",
            "GO",
          ].join("\n")
        )
      ).toMatchObject({ code: 0 });
      state.raw.maxCell = 0;
      const page = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
        schema: "dbo",
        table: "legacy_cells",
      });
      // Without the cast SUBSTRING stops at 8,000 bytes, unmarked.
      expect(state.raw.maxCell).toBe(64 * 1024 + 1);
      const [first, second] = page.rows;
      expect(String(first?.[1]).length).toBe(64 * 1024);
      expect(String(first?.[2]).length).toBe(64 * 1024);
      expect(String(first?.[2]).slice(0, 2)).toBe("\u00e9\u00e9");
      expect((first?.[3] as Uint8Array | undefined)?.byteLength).toBe(
        64 * 1024
      );
      expect(page.truncatedCells).toEqual([
        [0, 1],
        [0, 2],
        [0, 3],
      ]);
      expect(second?.slice(1, 3)).toEqual(["short", "short"]);
    }, 60_000);

    it("returns decimal(38,10) as exact text", async () => {
      const svc = await import("@/server/services/db-client");
      const setup = await sqlcmd(
        [
          `USE ${DB};`,
          "CREATE TABLE dbo.money_t (id int primary key, amount decimal(38,10));",
          "INSERT INTO dbo.money_t VALUES (1, 12345678901234567890.0123456789), (2, 0.1);",
          "GO",
        ].join("\n")
      );
      expect(setup).toMatchObject({ code: 0 });
      const page = await svc.readTableFor(scope("engineer"), ENV_ID, DB, {
        schema: "dbo",
        table: "money_t",
        sort: [{ column: "amount", dir: "desc" }],
      });
      expect(page.rows).toEqual([
        [1, "12345678901234567890.0123456789"],
        [2, "0.1000000000"],
      ]);
      expect(page.columns[1]).toMatchObject({ type: "decimal(38,10)" });
    }, 60_000);

    it("runs GO batches as one request each, variables shared inside one", async () => {
      const svc = await import("@/server/services/db-client");
      const run = await svc.runQueryFor(
        scope("engineer"),
        ENV_ID,
        DB,
        "DECLARE @n int = 41\nSELECT @n + 1 AS n\nGO\nSELECT 2 AS m"
      );
      expect(run.results).toHaveLength(2);
      expect(run.results[0]).toMatchObject({ rows: [[42]] });
      expect(run.results[1]).toMatchObject({ rows: [[2]] });
    }, 60_000);
  }
);
