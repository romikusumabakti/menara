import type { Job } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DatabasePreviousCopy,
  EnvironmentWithServers,
} from "@/lib/db/schema";
import {
  previousName,
  retiringName,
  scratchName,
} from "@/lib/db-restore/names";
import {
  mssqlDropScratchQuery,
  pgCopyDatabaseSettingsSql,
  pgCreateScratchSql,
  pgDropDatabaseIfExistsSql,
  pgFinalizeDatabaseSql,
} from "@/lib/db-restore/sql";
import { pgPsqlPipeline } from "@/lib/jobs/commands";
import { RemoteCommandError } from "@/lib/remote-command-error";

// The swap mechanism of a restore (dedicated PostgreSQL, SQL Server): load
// into a scratch database next to D, swap it in, keep one previous copy.
// The database server is simulated from the commands themselves (renames,
// creates and drops change its set of databases), so every test asserts both
// the command sequence and the state it leaves.

const copies = vi.hoisted(() => {
  const rows = new Map<string, DatabasePreviousCopy>();
  const key = (loc: { serverId: string; dbLocation: string }, d: string) =>
    `${loc.serverId}|${loc.dbLocation}|${d}`;
  return {
    rows,
    key,
    getPreviousCopy: vi.fn(
      async (loc: { serverId: string; dbLocation: string }, d: string) =>
        rows.get(key(loc, d)) ?? null
    ),
    setPreviousCopy: vi.fn(
      async (
        loc: { serverId: string; dbLocation: string },
        d: string,
        input: Record<string, unknown>
      ) => {
        const replaced = rows.get(key(loc, d)) ?? null;
        rows.set(key(loc, d), {
          id: "row",
          ...loc,
          database: d,
          createdAt: new Date(),
          ...input,
        } as DatabasePreviousCopy);
        return replaced;
      }
    ),
  };
});
vi.mock("@/lib/db-restore/copies", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db-restore/copies")>()),
  getPreviousCopy: copies.getPreviousCopy,
  setPreviousCopy: copies.setPreviousCopy,
}));

// processJob-level tests (bottom) talk SSH through this mock.
const ssh = vi.hoisted(() => ({
  executeRemoteCommand: vi.fn(),
  downloadRemoteFile: vi.fn(),
  uploadRemoteFile: vi.fn(),
}));
vi.mock("@/lib/ssh", () => ssh);
const progress = vi.hoisted(() => ({
  appendRunOutput: vi.fn(async () => {}),
  completeRun: vi.fn(async () => {}),
  failRun: vi.fn(async () => true),
  claimRun: vi.fn(async () => true),
}));
vi.mock("@/lib/run-progress", () => progress);
// lockConnection's advisory locks, shared by every fake session.
const locks = vi.hoisted(() => {
  const held = new Set<string>();
  return {
    held,
    lockConnection: () => {
      const mine = new Set<string>();
      const conn = async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        const text = strings.join("?");
        const key = String(values[0]);
        if (text.includes("pg_try_advisory_lock")) {
          if (held.has(key)) return [{ locked: false }];
          held.add(key);
          mine.add(key);
          return [{ locked: true }];
        }
        if (text.includes("pg_advisory_unlock")) {
          held.delete(key);
          mine.delete(key);
          return [{ pg_advisory_unlock: true }];
        }
        throw new Error(`unexpected lock query: ${text}`);
      };
      // Ending the session drops whatever it still held.
      conn.end = async () => {
        for (const key of mine) held.delete(key);
      };
      return conn;
    },
  };
});
vi.mock("@/lib/db", () => ({
  lockConnection: locks.lockConnection,
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [{ name: "ACME DB 1" }] }),
      }),
    }),
  },
}));
vi.mock("@/lib/deploy/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/deploy/repository")>()),
  getRunActor: async () => ({ userId: USER, triggeredBy: null }),
}));

const { restoreBySwap } = await import("@/lib/jobs/restore-swap");
type SwapContext = Parameters<typeof restoreBySwap>[0];
type SwapCommand = Parameters<SwapContext["exec"]>[0];

const USER = "0190a000-0000-7000-8000-0000000000a1";
const RUN = "01a157b8-794f-7f5c-8a72-59f1cdc6808a";
const RUN_2 = "01a157b8-794f-7f5c-8a72-59f1cdc6808b";
const LOC = { serverId: "s1", dbLocation: "service:acme-db" };
const NOW = new Date("2026-12-05T10:20:30Z");
const D = "acme";
const SOURCE = "/backups/acme_2026-12-01.sql.gz";

const PG_SCRATCH = scratchName("postgres", D, NOW);
const PG_PREVIOUS = previousName("postgres", D);
const PG_RETIRING = retiringName("postgres", D);
const MS_SCRATCH = scratchName("mssql", D, NOW);
const MS_PREVIOUS = previousName("mssql", D);
const MS_RETIRING = retiringName("mssql", D);

/** A pg_database row as the list query prints it. */
function hex(s: string): string {
  return Buffer.from(s, "utf8").toString("hex");
}

function recordCopy(copyName: string, sizeBytes: number | null = 1000) {
  copies.rows.set(copies.key(LOC, D), {
    id: "old",
    ...LOC,
    database: D,
    mechanism: "swap",
    copyName,
    copyFolder: null,
    sizeBytes,
    sourceBackup: "acme_2026-11-01.sql.gz",
    runId: null,
    restoredBy: null,
    createdAt: new Date("2026-11-01T00:00:00Z"),
  });
}

type Fail = Error | ((server: FakeServer) => Error | undefined);

/**
 * A database server reduced to its set of databases. `fail[label]` is a
 * queue of failures for the next calls of that label (undefined = succeed).
 */
type FakeServer = {
  dbs: Map<string, { state: string }>;
  labels: string[];
  commands: SwapCommand[];
  fail: Record<string, (Fail | undefined)[]>;
  exec: SwapContext["exec"];
  names: () => string[];
  fileList?: string;
  targetDirs?: string;
};

const renamesIn = (sql: string, re: RegExp) =>
  [...sql.matchAll(re)].map((m) => [m[1] ?? "", m[2] ?? ""] as const);

function classifyPg(inner: string): string {
  if (inner.includes("count(*) FROM pg_stat_activity")) return "activity";
  if (inner.includes("encode(convert_to(datname")) return "list";
  if (inner.includes("pg_database_size")) return "size";
  if (inner.startsWith("set -o pipefail; roles=")) return "load";
  if (inner.includes("pg_db_role_setting")) return "copy";
  if (inner.includes("SECURITY LABEL")) return "finalize";
  if (inner.includes("CREATE DATABASE")) return "create";
  if (inner.includes("DROP DATABASE IF EXISTS")) {
    const m = /DROP DATABASE IF EXISTS "([^"]+)"/.exec(inner);
    return `drop:${m?.[1]}`;
  }
  if (inner.includes("BEGIN;")) return "swap";
  if (inner.includes("RENAME TO")) return "rename";
  return `unknown:${inner}`;
}

function classifyMs(query: string): string {
  if (query.includes("DECLARE orphans CURSOR")) return "orphans";
  if (query.includes("FROM sys.databases;")) return "list";
  if (query.includes("WHERE name IN (")) return "state";
  if (query.includes("RESTORE FILELISTONLY")) return "filelist";
  if (query.includes("InstanceDefaultDataPath")) return "dirs";
  if (query.includes("RESTORE DATABASE")) return "restore";
  if (query.includes("sys.master_files")) return "size";
  if (query.includes("DROP DATABASE")) {
    const m = /DROP DATABASE \[([^\]]+)\]/.exec(query);
    return `drop:${m?.[1]}`;
  }
  const renames = renamesIn(
    query,
    /ALTER DATABASE \[([^\]]+)\] MODIFY NAME = \[([^\]]+)\]/g
  );
  if (renames.length > 0) {
    return `rename:${renames.map(([f, t]) => `${f}->${t}`).join(",")}`;
  }
  return `unknown:${query}`;
}

function fakeServer(
  engine: "postgres" | "mssql",
  initial: (string | [string, string])[]
): FakeServer {
  const server: FakeServer = {
    dbs: new Map(
      initial.map((e) =>
        typeof e === "string"
          ? [e, { state: "ONLINE" }]
          : [e[0], { state: e[1] }]
      )
    ),
    labels: [],
    commands: [],
    fail: {},
    names: () => [...server.dbs.keys()].sort(),
    exec: async (cmd) => {
      server.commands.push(cmd);
      const label =
        cmd.kind === "pg" ? classifyPg(cmd.inner) : classifyMs(cmd.query);
      server.labels.push(label);
      // A failure is looked up by the exact label, then by its kind.
      const kind = label.split(":")[0] ?? label;
      const queue = server.fail[label] ?? server.fail[kind];
      const next = queue?.shift();
      if (next) {
        const err = typeof next === "function" ? next(server) : next;
        if (err) throw err;
      }
      return engine === "postgres"
        ? applyPg(server, label, cmd)
        : applyMs(server, label, cmd);
    },
  };
  return server;
}

function applyPg(server: FakeServer, label: string, cmd: SwapCommand): string {
  const inner = cmd.kind === "pg" ? cmd.inner : "";
  if (label === "list") return server.names().map(hex).join("\n");
  if (label === "size") return "123456\n";
  if (label === "activity") return `${activeSessions}\n`;
  if (label === "create") {
    server.dbs.set(PG_SCRATCH, { state: "ONLINE" });
  } else if (label.startsWith("drop:")) {
    server.dbs.delete(label.slice(5));
  } else if (label === "swap" || label === "rename") {
    for (const [from, to] of renamesIn(
      inner,
      /ALTER DATABASE "([^"]+)" RENAME TO "([^"]+)"/g
    )) {
      const entry = server.dbs.get(from);
      if (!entry) throw new Error(`no ${from}`);
      server.dbs.delete(from);
      server.dbs.set(to, entry);
    }
  }
  return "";
}

function applyMs(server: FakeServer, label: string, cmd: SwapCommand): string {
  const query = cmd.kind === "sqlcmd" ? cmd.query : "";
  const row = (name: string, i: number) =>
    `${name}~${i + 5}~${server.dbs.get(name)?.state ?? "ONLINE"}~MULTI_USER`;
  if (label === "list") return server.names().map(row).join("\n");
  if (label === "state") {
    return server
      .names()
      .filter((n) => query.includes(`N'${n}'`))
      .map(row)
      .join("\n");
  }
  if (label === "filelist") {
    return (
      server.fileList ??
      "acme~/var/opt/mssql/data/acme.mdf~D\nacme_log~/var/opt/mssql/data/acme_log.ldf~L"
    );
  }
  if (label === "dirs") {
    return (
      server.targetDirs ??
      "file~/var/opt/mssql/data/acme.mdf~/var/opt/mssql/data/acme_log.ldf"
    );
  }
  if (label === "size") return "2048000\n";
  if (label === "restore") server.dbs.set(MS_SCRATCH, { state: "ONLINE" });
  else if (label.startsWith("drop:")) server.dbs.delete(label.slice(5));
  else if (label.startsWith("rename:")) {
    for (const [from, to] of renamesIn(
      query,
      /ALTER DATABASE \[([^\]]+)\] MODIFY NAME = \[([^\]]+)\]/g
    )) {
      const entry = server.dbs.get(from);
      if (!entry) throw new Error(`no ${from}`);
      server.dbs.delete(from);
      server.dbs.set(to, entry);
    }
  }
  return "";
}

let output: string[] = [];
let sleeps: number[] = [];
let lockLost = false;
/** Sessions still running this run's swap script, as pg_stat_activity counts them. */
let activeSessions = "0";

function context(server: FakeServer): SwapContext {
  return {
    runId: RUN,
    loc: LOC,
    restoredBy: USER,
    now: () => NOW,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    assertLockHeld: () => {
      if (lockLost) {
        throw Object.assign(new Error("lock lost"), {
          code: "restoreLocationLockLost",
        });
      }
    },
    log: async (line) => {
      output.push(line);
    },
    step: async (label, fn) => {
      output.push(label);
      try {
        return await fn();
      } catch (err) {
        output.push(`✗ ${label}`);
        throw err;
      }
    },
    exec: server.exec,
  };
}

const pgRestore = {
  engine: "postgres" as const,
  d: D,
  filename: "acme_2026-12-01.sql.gz",
  source: SOURCE,
};
const msRestore = {
  engine: "mssql" as const,
  d: D,
  filename: "acme_2026-12-01.bak",
  source: "/backups/acme_2026-12-01.bak",
};

const loadError = () =>
  new RemoteCommandError(3, "", 'ERROR:  relation "x" does not exist');
const inUse = () =>
  new RemoteCommandError(
    3,
    "",
    `ERROR:  55006: database "${D}" is being accessed by other users`
  );

beforeEach(() => {
  sleeps = [];
  lockLost = false;
  activeSessions = "0";
  copies.rows.clear();
  copies.getPreviousCopy.mockClear();
  copies.setPreviousCopy.mockClear();
  output = [];
});

describe("restoreBySwap, PostgreSQL", () => {
  it("restores into a scratch, swaps it in and records the previous copy", async () => {
    const server = fakeServer("postgres", [D, "other"]);
    const result = await restoreBySwap(context(server), pgRestore);

    expect(server.labels).toEqual([
      "list",
      "create",
      "load",
      "copy",
      "finalize",
      "swap",
      "size",
    ]);
    // The real builders, in autocommit psql (never psql -1).
    const pg = server.commands.map((c) => (c.kind === "pg" ? c.inner : ""));
    expect(pg[1]).toBe(pgPsqlPipeline(pgCreateScratchSql(D, PG_SCRATCH)));
    expect(pg[3]).toBe(
      pgPsqlPipeline(pgCopyDatabaseSettingsSql(D, PG_SCRATCH))
    );
    expect(pg[4]).toBe(pgPsqlPipeline(pgFinalizeDatabaseSql(D, PG_SCRATCH)));
    expect(pg[2]).toContain(`-d '${PG_SCRATCH}'`);
    expect(pg[5]).toContain("VERBOSITY verbose");
    // No rename waits on a lock for long; the sessions are ended in the
    // same psql session right before the rename transaction.
    const swapSql = pg[5] ?? "";
    expect(swapSql).toContain("SET lock_timeout = '\\''30s'\\'';");
    expect(swapSql.indexOf("pg_terminate_backend")).toBeLessThan(
      swapSql.indexOf("BEGIN;")
    );
    // D's connection settings are never touched by the swap scripts; only
    // finalize copies D's own (unchanged) datallowconn onto the scratch.
    server.labels.forEach((label, i) => {
      if (label === "swap") expect(pg[i]).not.toContain("ALLOW_CONNECTIONS");
    });
    expect(pg[4]).toContain("NOT d.datallowconn");
    for (const inner of pg) expect(inner).not.toMatch(/psql[^|]* -1\b/);

    expect(server.names()).toEqual([D, PG_PREVIOUS, "other"].sort());
    expect(result).toEqual({ previous: PG_PREVIOUS, replacedCopy: null });
    expect(copies.setPreviousCopy).toHaveBeenCalledWith(LOC, D, {
      mechanism: "swap",
      copyName: PG_PREVIOUS,
      copyFolder: null,
      sizeBytes: 123456,
      sourceBackup: "acme_2026-12-01.sql.gz",
      runId: RUN,
      restoredBy: USER,
    });
    expect(output).toContain(`Restoring into ${PG_SCRATCH}`);
    expect(output).toContain(`Swapping ${PG_SCRATCH} into ${D}`);
    expect(output).not.toContain("Removing older previous copy");
  });

  it("retires the recorded previous copy and drops it only after the swap and the bookkeeping", async () => {
    const server = fakeServer("postgres", [D, PG_PREVIOUS]);
    recordCopy(PG_PREVIOUS);
    const result = await restoreBySwap(context(server), pgRestore);

    const swap = server.labels.indexOf("swap");
    const drop = server.labels.indexOf(`drop:${PG_RETIRING}`);
    expect(swap).toBeGreaterThan(0);
    expect(drop).toBeGreaterThan(swap);
    // Three renames in one transaction.
    const swapSql = server.commands[swap];
    expect(swapSql?.kind === "pg" && swapSql.inner).toContain(
      `ALTER DATABASE "${PG_PREVIOUS}" RENAME TO "${PG_RETIRING}"`
    );
    expect(server.commands[drop]).toEqual({
      kind: "pg",
      inner: pgPsqlPipeline(pgDropDatabaseIfExistsSql(PG_RETIRING)),
    });
    // setPreviousCopy happened before the drop (the drop is the last call).
    expect(server.labels.at(-1)).toBe(`drop:${PG_RETIRING}`);
    expect(copies.setPreviousCopy).toHaveBeenCalledTimes(1);
    expect(server.names()).toEqual([D, PG_PREVIOUS]);
    expect(result).toEqual({
      previous: PG_PREVIOUS,
      replacedCopy: PG_RETIRING,
    });
    expect(output).toContain("Removing older previous copy");
  });

  it("drops the scratch on a load failure and leaves D and the bookkeeping alone", async () => {
    const server = fakeServer("postgres", [D, PG_PREVIOUS]);
    recordCopy(PG_PREVIOUS);
    const err = loadError();
    server.fail.load = [err];
    await expect(restoreBySwap(context(server), pgRestore)).rejects.toBe(err);

    expect(server.labels).toEqual([
      "list",
      "create",
      "load",
      `drop:${PG_SCRATCH}`,
    ]);
    expect(server.names()).toEqual([D, PG_PREVIOUS]);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
    expect(copies.rows.get(copies.key(LOC, D))?.copyName).toBe(PG_PREVIOUS);
  });

  it("does not drop what it did not create when the scratch cannot be created", async () => {
    const server = fakeServer("postgres", [D]);
    server.fail.create = [
      new RemoteCommandError(3, "", "ERROR:  42P04: exists"),
    ];
    await expect(restoreBySwap(context(server), pgRestore)).rejects.toThrow();
    expect(server.labels).toEqual(["list", "create"]);
  });

  it("fails with restoreSwapFailed (unchanged) when the swap fails, dropping only the scratch", async () => {
    const server = fakeServer("postgres", [D, PG_PREVIOUS]);
    recordCopy(PG_PREVIOUS);
    server.fail.swap = [
      new RemoteCommandError(3, "", "ERROR:  42501: must be owner"),
    ];
    await expect(
      restoreBySwap(context(server), pgRestore)
    ).rejects.toMatchObject({
      code: "restoreSwapFailed",
      params: { state: "unchanged" },
    });
    expect(server.labels.filter((l) => l.startsWith("drop:"))).toEqual([
      `drop:${PG_SCRATCH}`,
    ]);
    expect(server.names()).toEqual([D, PG_PREVIOUS]);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
    expect(output.join("\n")).toMatch(/unchanged/);
  });

  it("retries the swap when a session reconnected (55006)", async () => {
    const server = fakeServer("postgres", [D]);
    server.fail.swap = [inUse()];
    await restoreBySwap(context(server), pgRestore);
    expect(server.labels.filter((l) => l === "swap")).toHaveLength(2);
    expect(sleeps).toEqual([1000]);
    expect(server.names()).toEqual([D, PG_PREVIOUS]);
  });

  it("gives up after five attempts with a growing pause (restoreSwapBusy)", async () => {
    const server = fakeServer("postgres", [D, PG_PREVIOUS]);
    recordCopy(PG_PREVIOUS);
    server.fail.swap = [inUse(), inUse(), inUse(), inUse(), inUse()];
    await expect(
      restoreBySwap(context(server), pgRestore)
    ).rejects.toMatchObject({
      code: "restoreSwapBusy",
      params: { database: D, attempts: 5 },
    });
    expect(server.labels.filter((l) => l === "swap")).toHaveLength(5);
    expect(sleeps).toEqual([1000, 2000, 4000, 8000]);
    // D and its copy untouched, the scratch gone, nothing else dropped.
    expect(server.names()).toEqual([D, PG_PREVIOUS]);
    expect(server.labels.filter((l) => l.startsWith("drop:"))).toEqual([
      `drop:${PG_SCRATCH}`,
    ]);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
  });

  it("refuses the next destructive step once the lock is lost", async () => {
    // Before a leftover drop.
    const leftover = scratchName(
      "postgres",
      D,
      new Date("2026-11-01T00:00:00Z")
    );
    let server = fakeServer("postgres", [D, leftover]);
    lockLost = true;
    await expect(
      restoreBySwap(context(server), pgRestore)
    ).rejects.toMatchObject({ code: "restoreLocationLockLost" });
    expect(server.labels).toEqual(["list"]);

    // Before the swap: lost while loading.
    lockLost = false;
    server = fakeServer("postgres", [D]);
    server.fail.finalize = [
      () => {
        lockLost = true;
        return undefined;
      },
    ];
    await expect(
      restoreBySwap(context(server), pgRestore)
    ).rejects.toMatchObject({ code: "restoreLocationLockLost" });
    expect(server.labels).not.toContain("swap");
    // This run's own scratch does not stay behind; D is untouched.
    expect(server.labels.at(-1)).toBe(`drop:${PG_SCRATCH}`);
    expect(server.names()).toEqual([D]);
  });

  it("succeeds when the lock is lost after the swap, leaving the older copy", async () => {
    const server = fakeServer("postgres", [D, PG_PREVIOUS]);
    recordCopy(PG_PREVIOUS);
    server.fail.size = [
      () => {
        lockLost = true;
        return undefined;
      },
    ];
    const result = await restoreBySwap(context(server), pgRestore);
    expect(result).toEqual({
      previous: PG_PREVIOUS,
      replacedCopy: PG_RETIRING,
    });
    expect(server.labels).not.toContain(`drop:${PG_RETIRING}`);
    expect(server.names()).toEqual([D, PG_PREVIOUS, PG_RETIRING]);
    // The record points to the new copy.
    expect(copies.rows.get(copies.key(LOC, D))).toMatchObject({
      copyName: PG_PREVIOUS,
      runId: RUN,
      sourceBackup: "acme_2026-12-01.sql.gz",
    });
    expect(output).toContain(
      `⚠ The lock was lost; ${PG_RETIRING} left in place for the next restore to remove`
    );
    expect(output).not.toContain("Removing older previous copy");
  });

  it("refuses the SQL Server swap once the lock is lost, never stopping between renames", async () => {
    const server = fakeServer("mssql", [D]);
    server.fail.restore = [
      () => {
        lockLost = true;
        return undefined;
      },
    ];
    await expect(
      restoreBySwap(context(server), msRestore)
    ).rejects.toMatchObject({ code: "restoreLocationLockLost" });
    expect(server.labels.some((l) => l.startsWith("rename:"))).toBe(false);
    expect(server.labels.at(-1)).toBe(`drop:${MS_SCRATCH}`);
    expect(server.names()).toEqual([D]);
  });

  it("reads pg_database back when the outcome is unknown, and succeeds when it committed", async () => {
    const server = fakeServer("postgres", [D]);
    server.fail.swap = [
      (s) => {
        // The renames committed, then the connection dropped.
        const entry = s.dbs.get(D);
        s.dbs.set(PG_PREVIOUS, entry ?? { state: "ONLINE" });
        s.dbs.set(D, s.dbs.get(PG_SCRATCH) ?? { state: "ONLINE" });
        s.dbs.delete(PG_SCRATCH);
        return new Error("SSH connection lost");
      },
    ];
    await restoreBySwap(context(server), pgRestore);
    expect(server.labels.filter((l) => l === "swap")).toHaveLength(1);
    expect(copies.setPreviousCopy).toHaveBeenCalledTimes(1);
    // A lost connection: the read-back waits past the lock timeout first.
    expect(sleeps).toEqual([45_000]);
  });

  it("after a lost connection, waits past the lock timeout and reports unknown while the swap's session still runs", async () => {
    const server = fakeServer("postgres", [D, PG_PREVIOUS]);
    recordCopy(PG_PREVIOUS);
    // The connection dropped; on the server the transaction is still
    // waiting, so the names still read as before.
    server.fail.swap = [new Error("SSH connection lost")];
    activeSessions = "1";
    await expect(
      restoreBySwap(context(server), pgRestore)
    ).rejects.toMatchObject({
      code: "restoreSwapFailed",
      params: { state: "unknown" },
    });
    expect(sleeps).toEqual([45_000]);
    const swapSql = server.commands.find(
      (c, i) => server.labels[i] === "swap" && c.kind === "pg"
    );
    expect(swapSql?.kind === "pg" && swapSql.inner).toContain(
      `application_name = '\\''menara_swap_${RUN}'\\''`
    );
    // Never "unchanged": the scratch may be about to become D.
    expect(server.labels).not.toContain(`drop:${PG_SCRATCH}`);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
    expect(output.join("\n")).not.toContain("is unchanged");
  });

  it("after a lost connection, reports unchanged only once the swap's session is gone", async () => {
    const server = fakeServer("postgres", [D]);
    server.fail.swap = [new Error("SSH connection lost")];
    await expect(
      restoreBySwap(context(server), pgRestore)
    ).rejects.toMatchObject({ params: { state: "unchanged" } });
    expect(sleeps).toEqual([45_000]);
    expect(server.labels.at(-1)).toBe(`drop:${PG_SCRATCH}`);
  });

  it("after a lost connection, reports unknown when the sessions cannot be read", async () => {
    const server = fakeServer("postgres", [D]);
    server.fail.swap = [new Error("SSH connection lost")];
    server.fail.activity = [new Error("SSH connection lost")];
    await expect(
      restoreBySwap(context(server), pgRestore)
    ).rejects.toMatchObject({ params: { state: "unknown" } });
    expect(server.labels).not.toContain(`drop:${PG_SCRATCH}`);
  });

  it("reads back at once after a failure with an exit status (the session ended)", async () => {
    const server = fakeServer("postgres", [D]);
    server.fail.swap = [new RemoteCommandError(3, "", "ERROR: boom")];
    await expect(
      restoreBySwap(context(server), pgRestore)
    ).rejects.toMatchObject({ params: { state: "unchanged" } });
    expect(sleeps).toEqual([]);
    expect(server.labels).not.toContain("activity");
  });

  it("fails with state unknown and drops nothing when the outcome cannot be read", async () => {
    const server = fakeServer("postgres", [D, PG_PREVIOUS]);
    recordCopy(PG_PREVIOUS);
    server.fail.swap = [new Error("SSH connection lost")];
    // list #1 is the leftover check; list #2 the read-back.
    server.fail.list = [undefined, new Error("SSH connection lost")];
    await expect(
      restoreBySwap(context(server), pgRestore)
    ).rejects.toMatchObject({ params: { state: "unknown" } });
    expect(server.labels.some((l) => l.startsWith("drop:"))).toBe(false);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
  });

  it("refuses a re-run of the same run after a committed swap and drops nothing (Ruling 27)", async () => {
    // The first attempt swapped and recorded D__previous (the data before
    // the restore), then the worker died before dropping D__retiring.
    const server = fakeServer("postgres", [D, PG_PREVIOUS, PG_RETIRING]);
    recordCopy(PG_PREVIOUS);
    const row = copies.rows.get(copies.key(LOC, D));
    if (row) row.runId = RUN;
    await expect(
      restoreBySwap(context(server), pgRestore)
    ).rejects.toMatchObject({
      code: "restoreNeedsReview",
      params: { reason: "rerun" },
    });
    expect(server.labels).toEqual([]);
    expect(server.names()).toEqual([D, PG_PREVIOUS, PG_RETIRING].sort());
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
  });

  it("refuses a re-run of the same SQL Server run and drops nothing", async () => {
    const server = fakeServer("mssql", [D, MS_PREVIOUS]);
    recordCopy(MS_PREVIOUS);
    const row = copies.rows.get(copies.key(LOC, D));
    if (row) row.runId = RUN;
    await expect(
      restoreBySwap(context(server), msRestore)
    ).rejects.toMatchObject({ code: "restoreNeedsReview" });
    expect(server.labels).toEqual([]);
    expect(server.names()).toEqual([D, MS_PREVIOUS].sort());
  });

  it("drops leftover scratch databases of D first, and only D's", async () => {
    const leftover = scratchName(
      "postgres",
      D,
      new Date("2026-11-01T00:00:00Z")
    );
    const others = [
      scratchName("postgres", "acmex", new Date("2026-11-01T00:00:00Z")),
      `${D}__restoring_123`,
    ];
    const server = fakeServer("postgres", [D, leftover, ...others]);
    await restoreBySwap(context(server), pgRestore);
    expect(server.labels.slice(0, 3)).toEqual([
      "list",
      `drop:${leftover}`,
      "create",
    ]);
    expect(server.names()).toEqual([D, PG_PREVIOUS, ...others].sort());
  });

  it("refuses a restore meant for a new database when D exists, touching nothing (restoreTargetExists)", async () => {
    const server = fakeServer("postgres", [D, PG_PREVIOUS]);
    recordCopy(PG_PREVIOUS);
    await expect(
      restoreBySwap(context(server), { ...pgRestore, expectAbsent: true })
    ).rejects.toMatchObject({
      code: "restoreTargetExists",
      params: { database: D },
    });
    expect(server.labels).toEqual(["list"]);
    expect(server.names()).toEqual([D, PG_PREVIOUS].sort());
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
  });

  it("restores a new database when D is still absent", async () => {
    const server = fakeServer("postgres", ["other"]);
    await restoreBySwap(context(server), { ...pgRestore, expectAbsent: true });
    expect(server.names()).toEqual([D, "other"].sort());
  });

  it("refuses a previous copy the bookkeeping does not know (restoreNameReserved)", async () => {
    const server = fakeServer("postgres", [D, PG_PREVIOUS]);
    await expect(
      restoreBySwap(context(server), pgRestore)
    ).rejects.toMatchObject({
      code: "restoreNameReserved",
      params: { name: PG_PREVIOUS },
    });
    expect(server.labels).toEqual(["list"]);
  });

  it("leaves an unrecorded retiring copy in place and refuses", async () => {
    const server = fakeServer("postgres", [D, PG_RETIRING]);
    await expect(
      restoreBySwap(context(server), pgRestore)
    ).rejects.toMatchObject({
      code: "restoreNameReserved",
      params: { name: PG_RETIRING },
    });
    expect(server.labels).toEqual(["list"]);
    expect(server.names()).toEqual([D, PG_RETIRING]);
  });

  for (const [label, extra] of [
    ["its previous copy", [PG_PREVIOUS]],
    ["a retiring copy", [PG_RETIRING]],
    [
      "a scratch of it",
      [scratchName("postgres", D, new Date("2026-11-01T00:00:00Z"))],
    ],
  ] as const) {
    it(`refuses a missing D while ${label} exists (restoreNeedsReview)`, async () => {
      const server = fakeServer("postgres", ["other", ...extra]);
      recordCopy(PG_PREVIOUS);
      await expect(
        restoreBySwap(context(server), pgRestore)
      ).rejects.toMatchObject({
        code: "restoreNeedsReview",
        params: { database: D, artifacts: [...extra] },
      });
      expect(server.labels).toEqual(["list"]);
    });
  }

  it("retries the bookkeeping once", async () => {
    const server = fakeServer("postgres", [D]);
    copies.setPreviousCopy.mockRejectedValueOnce(new Error("db blip"));
    await restoreBySwap(context(server), pgRestore);
    expect(copies.setPreviousCopy).toHaveBeenCalledTimes(2);
    expect(copies.rows.get(copies.key(LOC, D))?.copyName).toBe(PG_PREVIOUS);
  });

  it("says the next restore will be refused when the bookkeeping fails twice", async () => {
    const server = fakeServer("postgres", [D]);
    copies.setPreviousCopy
      .mockRejectedValueOnce(new Error("db down"))
      .mockRejectedValueOnce(new Error("db down"));
    await restoreBySwap(context(server), pgRestore);
    expect(copies.setPreviousCopy).toHaveBeenCalledTimes(2);
    expect(output.join("\n")).toContain(
      `The next restore of ${D} will be refused until the previous copy is resolved`
    );
  });

  it("says the record keeps the older run's details when the bookkeeping fails after a retire", async () => {
    const server = fakeServer("postgres", [D, PG_PREVIOUS]);
    recordCopy(PG_PREVIOUS);
    copies.setPreviousCopy
      .mockRejectedValueOnce(new Error("db down"))
      .mockRejectedValueOnce(new Error("db down"));
    await restoreBySwap(context(server), pgRestore);
    const text = output.join("\n");
    expect(text).toContain(
      "keeps the details (time, backup, size) of the older run"
    );
    expect(text).not.toContain("will be refused");
    // Without the record the older copy is not dropped either.
    expect(server.labels.some((l) => l === `drop:${PG_RETIRING}`)).toBe(false);
  });

  it("refuses a dump that switches or creates databases (restoreDumpUnsupported)", async () => {
    const server = fakeServer("postgres", [D]);
    server.fail.load = [
      new RemoteCommandError(3, "", "restoreDumpUnsupported: \\connect\n"),
    ];
    await expect(
      restoreBySwap(context(server), pgRestore)
    ).rejects.toMatchObject({
      code: "restoreDumpUnsupported",
      params: { statement: "\\connect" },
    });
    expect(server.labels.at(-1)).toBe(`drop:${PG_SCRATCH}`);
    expect(server.names()).toEqual([D]);
  });

  it("renames a leftover retiring copy back when there is no previous copy", async () => {
    const server = fakeServer("postgres", [D, PG_RETIRING]);
    recordCopy(PG_PREVIOUS);
    await restoreBySwap(context(server), pgRestore);
    expect(server.labels.slice(0, 3)).toEqual(["list", "rename", "create"]);
    // …and it then retired normally.
    expect(server.labels.at(-1)).toBe(`drop:${PG_RETIRING}`);
    expect(server.names()).toEqual([D, PG_PREVIOUS]);
  });

  it("drops a leftover retiring copy when the bookkeeping records the previous copy", async () => {
    const server = fakeServer("postgres", [D, PG_PREVIOUS, PG_RETIRING]);
    recordCopy(PG_PREVIOUS);
    await restoreBySwap(context(server), pgRestore);
    expect(server.labels.slice(0, 3)).toEqual([
      "list",
      `drop:${PG_RETIRING}`,
      "create",
    ]);
  });

  it("leaves a leftover retiring copy it cannot prove and refuses", async () => {
    const server = fakeServer("postgres", [D, PG_PREVIOUS, PG_RETIRING]);
    recordCopy(PG_PREVIOUS);
    const row = copies.rows.get(copies.key(LOC, D));
    if (row) {
      row.mechanism = "dump";
      row.copyName = "acme_previous_20261101000000.sql.gz";
    }
    await expect(
      restoreBySwap(context(server), pgRestore)
    ).rejects.toMatchObject({ code: "restoreNameReserved" });
    expect(server.labels).toEqual(["list"]);
    expect(output.join("\n")).toContain(PG_RETIRING);
  });

  it("succeeds when the old copy cannot be dropped, and says so", async () => {
    const server = fakeServer("postgres", [D, PG_PREVIOUS]);
    recordCopy(PG_PREVIOUS);
    server.fail[`drop:${PG_RETIRING}`] = [
      new RemoteCommandError(3, "", "ERROR:  database is being accessed"),
    ];
    await restoreBySwap(context(server), pgRestore);
    expect(copies.rows.get(copies.key(LOC, D))?.runId).toBe(RUN);
    expect(output.join("\n")).toMatch(
      new RegExp(
        `${PG_RETIRING}.*could not be removed|could not remove.*${PG_RETIRING}`,
        "i"
      )
    );
  });

  it("records a null size when the size cannot be read", async () => {
    const server = fakeServer("postgres", [D]);
    server.fail.size = [new Error("timeout")];
    await restoreBySwap(context(server), pgRestore);
    expect(copies.setPreviousCopy).toHaveBeenCalledWith(
      LOC,
      D,
      expect.objectContaining({ sizeBytes: null })
    );
  });

  it("creates D from the scratch when D does not exist, keeping no previous copy", async () => {
    const server = fakeServer("postgres", ["other"]);
    const result = await restoreBySwap(context(server), pgRestore);
    expect(server.labels).toEqual(["list", "create", "load", "swap"]);
    const create = server.commands[1];
    expect(create?.kind === "pg" && create.inner).toBe(
      pgPsqlPipeline(`CREATE DATABASE "${PG_SCRATCH}";`)
    );
    expect(server.names()).toEqual([D, "other"]);
    expect(result).toEqual({ previous: null, replacedCopy: null });
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
  });
});

describe("restoreBySwap, SQL Server", () => {
  it("restores into a scratch named after itself and swaps in two renames", async () => {
    const server = fakeServer("mssql", [D]);
    await restoreBySwap(context(server), msRestore);
    expect(server.labels).toEqual([
      "list",
      "filelist",
      "dirs",
      "restore",
      `rename:${D}->${MS_PREVIOUS}`,
      `rename:${MS_SCRATCH}->${D}`,
      "state",
      "orphans",
      "size",
    ]);
    const restore = server.commands[3];
    expect(restore?.kind === "sqlcmd" && restore.query).toContain(
      `RESTORE DATABASE [${MS_SCRATCH}]`
    );
    expect(restore?.kind === "sqlcmd" && restore.query).toContain(
      `/var/opt/mssql/data/${MS_SCRATCH}.mdf`
    );
    expect(server.names()).toEqual([D, MS_PREVIOUS]);
    expect(copies.setPreviousCopy).toHaveBeenCalledWith(
      LOC,
      D,
      expect.objectContaining({ copyName: MS_PREVIOUS, sizeBytes: 2048000 })
    );
  });

  it("puts the scratch's files in the target's directories, not a Windows backup's", async () => {
    const server = fakeServer("mssql", [D]);
    server.fileList =
      "acme~D:\\SQLData\\acme.mdf~D\nacme_log~E:\\SQLLog\\acme_log.ldf~L";
    server.targetDirs = "file~/srv/data/acme.mdf~/srv/log/acme_log.ldf";
    await restoreBySwap(context(server), msRestore);
    const dirs = server.commands[2];
    expect(dirs?.kind === "sqlcmd" && dirs.query).toContain(`DB_ID(N'${D}')`);
    const restore = server.commands[3];
    const query = restore?.kind === "sqlcmd" ? restore.query : "";
    expect(query).toContain(`TO N'/srv/data/${MS_SCRATCH}.mdf'`);
    expect(query).toContain(`TO N'/srv/log/${MS_SCRATCH}_log.ldf'`);
    expect(query).not.toContain("SQLData");
    expect(query).not.toContain("//");
  });

  it("fails before restoring when the target directories cannot be read", async () => {
    const server = fakeServer("mssql", [D]);
    server.targetDirs = "default~NULL~NULL";
    await expect(restoreBySwap(context(server), msRestore)).rejects.toThrow(
      /target data directory/
    );
    expect(server.labels).not.toContain("restore");
    expect(server.names()).toEqual([D]);
  });

  it("drops the Assistant's database user from the previous copy after the swap", async () => {
    const server = fakeServer("mssql", [D]);
    await restoreBySwap(
      { ...context(server), assistantLogin: "menara_ro_acme" },
      msRestore
    );
    const queries = server.commands.map((c) =>
      c.kind === "sqlcmd" ? c.query : ""
    );
    const drop = queries.findIndex(
      (q) => q.includes("DROP USER") && !q.includes("orphans CURSOR")
    );
    const swap = server.labels.findIndex((l) => l.startsWith("rename:"));
    expect(drop).toBeGreaterThan(swap);
    expect(queries[drop]).toContain(`DECLARE @db sysname = N'${MS_PREVIOUS}';`);
    expect(queries[drop]).toContain(
      "DECLARE @login sysname = N'menara_ro_acme';"
    );
    // Never in D, the scratch or anything else.
    expect(
      queries.filter(
        (q) => q.includes("DROP USER") && !q.includes("orphans CURSOR")
      )
    ).toHaveLength(1);
  });

  it("drops the DB client's database user from the previous copy too", async () => {
    const server = fakeServer("mssql", [D]);
    await restoreBySwap(
      {
        ...context(server),
        assistantLogin: "menara_ro_acme",
        dbClientLogin: "menara_rw_acme",
      },
      msRestore
    );
    const drops = server.commands
      .map((c) => (c.kind === "sqlcmd" ? c.query : ""))
      .filter((q) => q.includes("DROP USER") && !q.includes("orphans CURSOR"));
    expect(drops).toHaveLength(2);
    for (const q of drops) {
      expect(q).toContain(`DECLARE @db sysname = N'${MS_PREVIOUS}';`);
    }
    expect(drops[1]).toContain("DECLARE @login sysname = N'menara_rw_acme';");
  });

  it("drops the DB client's data user from the previous copy too", async () => {
    const server = fakeServer("mssql", [D]);
    await restoreBySwap(
      {
        ...context(server),
        dbClientLogin: "menara_rw_acme",
        dbClientDataLogin: "menara_dw_acme",
      },
      msRestore
    );
    const drops = server.commands
      .map((c) => (c.kind === "sqlcmd" ? c.query : ""))
      .filter((q) => q.includes("DROP USER") && !q.includes("orphans CURSOR"));
    expect(drops).toHaveLength(2);
    expect(drops[1]).toContain("DECLARE @login sysname = N'menara_dw_acme';");
    for (const q of drops) {
      expect(q).toContain(`DECLARE @db sysname = N'${MS_PREVIOUS}';`);
    }
  });

  it("drops orphaned Menara users from the restored database after the swap, only there", async () => {
    const server = fakeServer("mssql", [D]);
    await restoreBySwap(context(server), msRestore);
    const at = server.labels.indexOf("orphans");
    expect(at).toBeGreaterThan(
      server.labels.lastIndexOf(`rename:${MS_SCRATCH}->${D}`)
    );
    const orphans = server.commands.filter(
      (c) => c.kind === "sqlcmd" && c.query.includes("orphans CURSOR")
    );
    expect(orphans).toHaveLength(1);
    const query = orphans[0]?.kind === "sqlcmd" ? orphans[0].query : "";
    expect(query).toContain(`DECLARE @db sysname = N'${D}';`);
    expect(query).toContain("NOT EXISTS (SELECT 1 FROM sys.server_principals");
  });

  it("drops orphaned users of a database it created too, and survives a failure", async () => {
    const server = fakeServer("mssql", []);
    server.fail.orphans = [new Error("permission denied")];
    await expect(restoreBySwap(context(server), msRestore)).resolves.toEqual({
      previous: null,
      replacedCopy: null,
    });
    expect(server.labels).toContain("orphans");
    expect(output.join("\n")).toContain(
      `Orphaned Menara database users could not be removed from ${D}`
    );
  });

  it("succeeds when the Assistant's user cannot be dropped, and says so", async () => {
    const server = fakeServer("mssql", [D]);
    const original = server.exec;
    server.exec = async (cmd, opts) => {
      if (cmd.kind === "sqlcmd" && cmd.query.includes("DROP USER")) {
        throw new Error("permission denied");
      }
      return await original(cmd, opts);
    };
    await expect(
      restoreBySwap(
        { ...context(server), assistantLogin: "menara_ro_acme" },
        msRestore
      )
    ).resolves.toEqual({ previous: MS_PREVIOUS, replacedCopy: null });
    expect(output.join("\n")).toContain(
      `could not be removed from ${MS_PREVIOUS}`
    );
  });

  it("drops no Assistant user without a login, nor on PostgreSQL", async () => {
    const ms = fakeServer("mssql", [D]);
    await restoreBySwap(context(ms), msRestore);
    // Another location's run: start from an empty bookkeeping.
    copies.rows.clear();
    const pg = fakeServer("postgres", [D]);
    await restoreBySwap(
      { ...context(pg), assistantLogin: "menara_ro_acme" },
      pgRestore
    );
    for (const c of [...ms.commands, ...pg.commands]) {
      if (c.kind === "sqlcmd" && c.query.includes("orphans CURSOR")) continue;
      expect(c.kind === "sqlcmd" ? c.query : c.inner).not.toContain(
        "DROP USER"
      );
    }
  });

  it("compensates a failed second rename and fails with restoreSwapFailed (restored)", async () => {
    const server = fakeServer("mssql", [D]);
    server.fail[`rename:${MS_SCRATCH}->${D}`] = [
      new RemoteCommandError(1, "Msg 5030, Level 16", ""),
    ];
    await expect(
      restoreBySwap(context(server), msRestore)
    ).rejects.toMatchObject({
      code: "restoreSwapFailed",
      params: { state: "restored" },
    });
    const after = server.labels.slice(server.labels.indexOf("state"));
    expect(after).toEqual([
      "state",
      `rename:${MS_PREVIOUS}->${D}`,
      "state",
      `drop:${MS_SCRATCH}`,
    ]);
    expect(server.names()).toEqual([D]);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
    expect(output.join("\n")).toMatch(/renamed back|restored/i);
  });

  it("puts every name back when the swap with a retiring copy stops half way", async () => {
    const server = fakeServer("mssql", [D, MS_PREVIOUS]);
    recordCopy(MS_PREVIOUS);
    server.fail[`rename:${MS_SCRATCH}->${D}`] = [
      new RemoteCommandError(1, "Msg 5030", ""),
    ];
    await expect(
      restoreBySwap(context(server), msRestore)
    ).rejects.toMatchObject({ params: { state: "restored" } });
    expect(server.names()).toEqual([D, MS_PREVIOUS]);
    expect(server.labels.some((l) => l === `drop:${MS_RETIRING}`)).toBe(false);
    expect(server.labels.some((l) => l === `drop:${MS_PREVIOUS}`)).toBe(false);
  });

  it("fails with state unknown and drops nothing when the names match no known state", async () => {
    const server = fakeServer("mssql", [D]);
    server.fail[`rename:${MS_SCRATCH}->${D}`] = [
      (s) => {
        s.dbs.delete(MS_SCRATCH);
        s.dbs.delete(MS_PREVIOUS);
        return new Error("SSH connection lost");
      },
    ];
    await expect(
      restoreBySwap(context(server), msRestore)
    ).rejects.toMatchObject({ params: { state: "unknown" } });
    expect(server.labels.some((l) => l.startsWith("drop:"))).toBe(false);
  });

  it("drops a scratch left RESTORING with the state-aware drop", async () => {
    const leftover = scratchName("mssql", D, new Date("2026-11-01T00:00:00Z"));
    const server = fakeServer("mssql", [D, [leftover, "RESTORING"]]);
    await restoreBySwap(context(server), msRestore);
    const i = server.labels.indexOf(`drop:${leftover}`);
    expect(i).toBe(1);
    expect(server.commands[i]).toEqual({
      kind: "sqlcmd",
      query: mssqlDropScratchQuery(leftover),
    });
  });

  it("drops its own scratch after a failed RESTORE", async () => {
    const server = fakeServer("mssql", [D]);
    server.fail.restore = [
      (s) => {
        s.dbs.set(MS_SCRATCH, { state: "RESTORING" });
        return new RemoteCommandError(1, "Msg 3013, Level 16", "");
      },
    ];
    await expect(restoreBySwap(context(server), msRestore)).rejects.toThrow();
    expect(server.labels.at(-1)).toBe(`drop:${MS_SCRATCH}`);
    expect(server.commands.at(-1)).toEqual({
      kind: "sqlcmd",
      query: mssqlDropScratchQuery(MS_SCRATCH),
    });
    expect(server.names()).toEqual([D]);
  });
});

// --- through the job ---------------------------------------------------------

const db = (serverId: string, dbType: string, extra = {}) => ({
  role: "db",
  serverId,
  dbType,
  dbName: D,
  dbRole: null,
  dbKind: null,
  databaseHostId: null,
  dbPassword: "pw",
  dbBackupPath: "/backups",
  serviceType: "docker",
  serviceName: "acme-db",
  server: { id: serverId, host: "192.0.2.10", username: "ops", password: "pw" },
  ...extra,
});
const PG_ENV = "01a157bd-38bd-7b91-a3f3-c14d8dfffbd1";
const MS_ENV = "01a157bd-38bd-7b91-a3f3-c14d8dfffbd3";
const environments: Record<string, EnvironmentWithServers> = {
  [PG_ENV]: {
    id: PG_ENV,
    name: "sandbox",
    services: [db("s1", "postgres")],
  } as unknown as EnvironmentWithServers,
  [MS_ENV]: {
    id: MS_ENV,
    name: "mssql",
    services: [db("s1", "mssql")],
  } as unknown as EnvironmentWithServers,
};
vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: async (id: string) => environments[id],
}));

const { processJob } = await import("@/lib/jobs/processor");
const { workerLockWait } = await import("@/lib/db-restore/lock");
// Worker jobs wait for a busy lock; here every pause is instant.
workerLockWait.sleep = async () => {};
let loadGate: PromiseWithResolvers<void> | null = null;
const job = (name: string, data: Record<string, unknown>) =>
  ({ name, data }) as unknown as Job;

describe("the restore job holds the location lock", () => {
  beforeEach(() => {
    ssh.executeRemoteCommand.mockReset();
    progress.failRun.mockClear();
    progress.completeRun.mockClear();
    loadGate = null;
  });

  function pgServerOverSsh() {
    const commands: string[] = [];
    let names = [D];
    ssh.executeRemoteCommand.mockImplementation(
      async (_c: unknown, command: string) => {
        commands.push(command);
        if (command.includes("encode(convert_to(datname")) {
          return names.map((n) => hex(n)).join("\n");
        }
        if (command.includes("roles=")) await loadGate?.promise;
        const renamed = [
          ...command.matchAll(/ALTER DATABASE "([^"]+)" RENAME TO "([^"]+)"/g),
        ];
        for (const [, from, to] of renamed) {
          names = names.map((n) => (n === from ? (to ?? n) : n));
        }
        return "";
      }
    );
    return { commands, names: () => names };
  }

  // Each run its own id: a run that already recorded the copy is refused.
  const restore = (runId = RUN) =>
    processJob(
      job("db/restore.requested", {
        environmentId: PG_ENV,
        filename: "acme_2026-12-01.sql.gz",
        runId,
      })
    );

  it("refuses a second restore of the same database while the first runs", async () => {
    const server = pgServerOverSsh();
    loadGate = Promise.withResolvers<void>();
    const first = restore();
    // Let the first run reach its load.
    await vi.waitFor(() =>
      expect(server.commands.some((c) => c.includes("roles="))).toBe(true)
    );
    const before = server.commands.length;
    await expect(restore()).rejects.toMatchObject({
      code: "restoreLocationBusy",
      params: { database: D },
    });
    expect(progress.failRun).toHaveBeenCalledWith(
      RUN,
      expect.objectContaining({ code: "restoreLocationBusy" }),
      {}
    );
    // The second run touched no database: only its free-space probes ran.
    for (const c of server.commands.slice(before)) {
      expect(c).not.toMatch(/DROP DATABASE|RENAME TO|CREATE DATABASE/);
    }
    loadGate.resolve();
    await first;
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
    expect(locks.held.size).toBe(0);
  });

  it("waits for a lock that frees within the wait, then restores (Ruling 24)", async () => {
    const server = pgServerOverSsh();
    loadGate = Promise.withResolvers<void>();
    const gate = loadGate;
    const first = restore();
    await vi.waitFor(() =>
      expect(server.commands.some((c) => c.includes("roles="))).toBe(true)
    );
    // The first restore finishes during the second's first pause.
    const pauses: number[] = [];
    workerLockWait.sleep = async (ms) => {
      pauses.push(ms);
      gate.resolve();
      await first;
      // A fresh server for the second run (the fake does not track the
      // first run's scratch database).
      pgServerOverSsh();
    };
    try {
      await restore(RUN_2);
    } finally {
      workerLockWait.sleep = async () => {};
    }
    expect(pauses).toEqual([500]);
    expect(progress.completeRun).toHaveBeenCalledTimes(2);
    expect(locks.held.size).toBe(0);
  });

  it("releases the lock after a failed restore", async () => {
    pgServerOverSsh();
    // The load fails inside the locked section.
    loadGate = Promise.withResolvers<void>();
    loadGate.promise.catch(() => {});
    loadGate.reject(new RemoteCommandError(3, "", "ERROR:  boom"));
    await expect(restore()).rejects.toThrow(/boom/);
    expect(locks.held.size).toBe(0);
    loadGate = null;
    // …so the next restore runs.
    pgServerOverSsh();
    await restore();
    expect(locks.held.size).toBe(0);
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
  });
});

describe("the restore job", () => {
  beforeEach(() => {
    ssh.executeRemoteCommand.mockReset();
    progress.failRun.mockClear();
    progress.completeRun.mockClear();
    loadGate = null;
  });

  it("restores a dedicated PostgreSQL database by swap, never dropping D", async () => {
    const commands: string[] = [];
    ssh.executeRemoteCommand.mockImplementation(
      async (_c: unknown, command: string) => {
        commands.push(command);
        if (command.includes("encode(convert_to(datname")) return hex(D);
        if (command.includes("roles=")) await loadGate?.promise;
        return "";
      }
    );
    await processJob(
      job("db/restore.requested", {
        environmentId: PG_ENV,
        filename: "acme_2026-12-01.sql.gz",
        runId: RUN,
      })
    );
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
    const all = commands.join("\n");
    expect(all).toContain("CREATE DATABASE %I OWNER %I");
    expect(all).toContain("RENAME TO");
    expect(all).not.toMatch(/DROP DATABASE IF EXISTS \\?"acme\\?"/);
    expect(copies.setPreviousCopy).toHaveBeenCalledWith(
      LOC,
      D,
      expect.objectContaining({ restoredBy: USER, runId: RUN })
    );
  });

  it("refuses a restore meant for a new database once D exists, under the lock (restoreTargetExists)", async () => {
    const commands: string[] = [];
    ssh.executeRemoteCommand.mockImplementation(
      async (_c: unknown, command: string) => {
        commands.push(command);
        if (command.includes("encode(convert_to(datname")) return hex(D);
        return "";
      }
    );
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: PG_ENV,
          filename: "acme_2026-12-01.sql.gz",
          runId: RUN,
          expectAbsent: true,
        })
      )
    ).rejects.toMatchObject({ code: "restoreTargetExists" });
    expect(progress.failRun).toHaveBeenCalledWith(
      RUN,
      expect.objectContaining({ code: "restoreTargetExists" }),
      expect.anything()
    );
    for (const c of commands) {
      expect(c).not.toMatch(/DROP DATABASE|RENAME TO|CREATE DATABASE/);
    }
    expect(locks.held.size).toBe(0);
  });

  it("records a failed SQL Server swap with the restoreSwapFailed code", async () => {
    // The job stamps its scratch with the real clock: names are parsed from
    // the commands. Renaming a scratch into D fails.
    const names = new Set([D]);
    ssh.executeRemoteCommand.mockImplementation(
      async (_c: unknown, command: string) => {
        const dropped = /DROP DATABASE \[([^\]]+)\]/.exec(command)?.[1];
        if (dropped) {
          names.delete(dropped);
          return "";
        }
        if (command.includes("FROM sys.databases")) {
          return [...names]
            .map((n, i) => `${n}~${i + 5}~ONLINE~MULTI_USER`)
            .join("\n");
        }
        if (command.includes("RESTORE FILELISTONLY")) {
          return "acme~/var/opt/mssql/data/acme.mdf~D\nacme_log~/var/opt/mssql/data/acme_log.ldf~L";
        }
        if (command.includes("InstanceDefaultDataPath")) {
          return "file~/var/opt/mssql/data/acme.mdf~/var/opt/mssql/data/acme_log.ldf";
        }
        const restored = /RESTORE DATABASE \[([^\]]+)\]/.exec(command)?.[1];
        if (restored) names.add(restored);
        for (const [, from = "", to = ""] of command.matchAll(
          /ALTER DATABASE \[([^\]]+)\] MODIFY NAME = \[([^\]]+)\]/g
        )) {
          if (/__restoring_\d{14}$/.test(from) && to === D) {
            throw new RemoteCommandError(1, "Msg 5030", "");
          }
          names.delete(from);
          names.add(to);
        }
        return "";
      }
    );
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: MS_ENV,
          filename: "acme_2026-12-01.bak",
          runId: RUN,
        })
      )
    ).rejects.toThrow();
    expect(progress.failRun).toHaveBeenCalledWith(
      RUN,
      expect.objectContaining({
        code: "restoreSwapFailed",
        params: { state: "restored" },
      }),
      {}
    );
    expect([...names]).toEqual([D]);
  });
});
