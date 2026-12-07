import type { Job } from "bullmq";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DatabasePreviousCopy,
  EnvironmentWithServers,
} from "@/lib/db/schema";
import {
  restoreLocationBusy,
  restoreLocationLockLost,
} from "@/lib/db-restore/errors";
import { previousName, safetyDumpFilename } from "@/lib/db-restore/names";

// The undo, delete, rename and drop jobs around a previous copy, through
// processJob: each runs under the location lock of every name it changes,
// carries or keeps the bookkeeping, and refuses what the bookkeeping says
// is a previous copy. SSH is a fake server over the generated commands.

const copies = vi.hoisted(() => {
  const rows = new Map<string, DatabasePreviousCopy>();
  const key = (loc: { serverId: string; dbLocation: string }, d: string) =>
    `${loc.serverId}|${loc.dbLocation}|${d}`;
  /** Which locks were held at each bookkeeping check. */
  const checks: string[][] = [];
  return { rows, key, checks };
});
vi.mock("@/lib/db-restore/copies", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db-restore/copies")>();
  type Loc = { serverId: string; dbLocation: string };
  return {
    ...real,
    getPreviousCopy: async (loc: Loc, d: string) =>
      copies.rows.get(copies.key(loc, d)) ?? null,
    setPreviousCopy: async (loc: Loc, d: string, input: object) => {
      const replaced = copies.rows.get(copies.key(loc, d)) ?? null;
      copies.rows.set(copies.key(loc, d), {
        id: "row",
        ...loc,
        database: d,
        createdAt: new Date(),
        ...input,
      } as DatabasePreviousCopy);
      return replaced;
    },
    deletePreviousCopy: async (loc: Loc, d: string) => {
      copies.rows.delete(copies.key(loc, d));
    },
    renamePreviousCopyDatabase: async (
      loc: Loc,
      from: string,
      to: string,
      copyName: string
    ) => {
      const row = copies.rows.get(copies.key(loc, from));
      if (!row) return;
      copies.rows.delete(copies.key(loc, from));
      copies.rows.set(copies.key(loc, to), { ...row, database: to, copyName });
    },
    recordedSwapCopies: async (loc: Loc) => {
      copies.checks.push([...lock.held]);
      return recordedAt(loc);
    },
  };
  function recordedAt(loc: Loc) {
    return [...copies.rows.values()]
      .filter(
        (r) =>
          r.serverId === loc.serverId &&
          r.dbLocation === loc.dbLocation &&
          r.mechanism === "swap"
      )
      .map((r) => ({ database: r.database, copyName: r.copyName }));
  }
});

const ssh = vi.hoisted(() => ({
  executeRemoteCommand: vi.fn(),
  downloadRemoteFile: vi.fn(),
  uploadRemoteFile: vi.fn(),
}));
vi.mock("@/lib/ssh", () => ssh);
const progress = vi.hoisted(() => ({
  output: [] as string[],
  appendRunOutput: vi.fn(async (_run: string, line: string) => {
    progress.output.push(line);
  }),
  completeRun: vi.fn(async () => {}),
  failRun: vi.fn(async () => true),
  claimRun: vi.fn(async () => true),
}));
vi.mock("@/lib/run-progress", () => progress);
const lock = vi.hoisted(() => ({
  calls: [] as unknown[][],
  held: new Set<string>(),
}));
vi.mock("@/lib/db-restore/lock", async (importOriginal) => {
  const withLock = async (
    loc: unknown,
    engine: unknown,
    database: unknown,
    fn: (l: unknown) => Promise<unknown>
  ) => {
    lock.calls.push([loc, engine, database]);
    // Keyed as the real lock keys it: SQL Server and MySQL fold case.
    const name =
      engine === "postgres" ? String(database) : String(database).toLowerCase();
    if (lock.held.has(name)) throw restoreLocationBusy(String(database));
    lock.held.add(name);
    try {
      return await fn({
        held: () => lock.held.has(name),
        assertHeld: () => {
          if (!lock.held.has(name)) throw restoreLocationLockLost(name);
        },
      });
    } finally {
      lock.held.delete(name);
    }
  };
  return {
    ...(await importOriginal<typeof import("@/lib/db-restore/lock")>()),
    withDatabaseLocationLock: withLock,
    withWorkerLocationLock: withLock,
  };
});
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [{ name: "ACME DB 1" }] }),
      }),
    }),
  },
}));
const USER = "0190a000-0000-7000-8000-0000000000a1";
vi.mock("@/lib/deploy/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/deploy/repository")>()),
  getRunActor: async () => ({ userId: USER, triggeredBy: null }),
}));

const service = (dbType: string, extra = {}) => ({
  role: "db",
  serverId: "s1",
  dbType,
  dbName: "acme",
  dbRole: null,
  dbKind: null,
  databaseHostId: null,
  dbUser: "root",
  dbPassword: "pw",
  dbBackupPath: "/backups",
  serviceType: "docker",
  serviceName: "acme-db",
  server: { id: "s1", host: "192.0.2.10", username: "ops", password: "pw" },
  ...extra,
});
const PG_ENV = "01a157bd-38bd-7b91-a3f3-c14d8dfffbf1";
const MY_ENV = "01a157bd-38bd-7b91-a3f3-c14d8dfffbf2";
const environments: Record<string, EnvironmentWithServers> = {
  [PG_ENV]: {
    id: PG_ENV,
    name: "pg",
    services: [service("postgres")],
  } as unknown as EnvironmentWithServers,
  [MY_ENV]: {
    id: MY_ENV,
    name: "mysql",
    services: [service("mysql")],
  } as unknown as EnvironmentWithServers,
};
vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: async (id: string) => environments[id],
}));

const { processJob } = await import("@/lib/jobs/processor");
const job = (name: string, data: Record<string, unknown>) =>
  ({ name, data }) as unknown as Job;

const RUN = "01a157b8-794f-7f5c-8a72-59f1cdc6808a";
const LOC = { serverId: "s1", dbLocation: "service:acme-db" };
const D = "sales";
const E = "sales_2025";
const PREV = previousName("postgres", D);
const E_PREV = previousName("postgres", E);
const hex = (s: string) => Buffer.from(s, "utf8").toString("hex");

function record(over: Partial<DatabasePreviousCopy> = {}) {
  const row = {
    id: "row-1",
    ...LOC,
    database: D,
    mechanism: "swap",
    copyName: PREV,
    copyFolder: null,
    sizeBytes: 1,
    sourceBackup: "sales_2026-12-01.sql.gz",
    runId: null,
    restoredBy: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    ...over,
  } as DatabasePreviousCopy;
  copies.rows.set(copies.key(LOC, row.database), row);
}

/** A PostgreSQL server over SSH: names with oids, renames, drops. */
function pgServer(initial: string[]) {
  const commands: string[] = [];
  let next = 1;
  const dbs = new Map(initial.map((n) => [n, next++]));
  ssh.executeRemoteCommand.mockImplementation(
    async (_c: unknown, command: string) => {
      commands.push(command);
      if (/\|\| oid FROM pg_database/.test(command)) {
        return [...dbs.entries()]
          .filter(([n]) => command.includes(n))
          .map(([n, id]) => `${hex(n)} ${id}`)
          .join("\n");
      }
      if (command.includes("encode(convert_to(datname")) {
        return [...dbs.keys()].map(hex).join("\n");
      }
      const renames = [
        ...command.matchAll(
          /ALTER DATABASE \\?"([^"\\]+)\\?" RENAME TO \\?"([^"\\]+)\\?"/g
        ),
      ];
      const after = new Map(dbs);
      for (const [, from, to] of renames) {
        const id = after.get(from ?? "");
        if (id === undefined) throw new Error(`no ${from}`);
        after.delete(from ?? "");
        after.set(to ?? "", id);
      }
      dbs.clear();
      for (const [k, v] of after) dbs.set(k, v);
      const drop = /DROP DATABASE IF EXISTS \\?"([^"\\]+)\\?"/.exec(command);
      if (drop?.[1]) dbs.delete(drop[1]);
      return "";
    }
  );
  return { commands, dbs };
}

beforeEach(() => {
  copies.rows.clear();
  ssh.executeRemoteCommand.mockReset();
  progress.output.length = 0;
  progress.completeRun.mockClear();
  progress.failRun.mockClear();
  progress.claimRun.mockClear();
  progress.claimRun.mockResolvedValue(true);
  lock.calls.length = 0;
  copies.checks.length = 0;
});

describe("a redelivered database job (Ruling 27)", () => {
  const jobs: [string, Record<string, unknown>][] = [
    [
      "db/restore.requested",
      { environmentId: PG_ENV, filename: "sales_2026-12-01.sql.gz" },
    ],
    ["db/previous-copy.undo.requested", { environmentId: PG_ENV, database: D }],
    [
      "db/previous-copy.delete.requested",
      { environmentId: PG_ENV, database: D },
    ],
    ["db/database.drop.requested", { environmentId: PG_ENV, database: D }],
    ["db/database.rename.requested", { environmentId: PG_ENV, from: D, to: E }],
  ];

  it.each(jobs)(
    "%s: refuses a run that already started, before any command",
    async (name, data) => {
      record();
      const server = pgServer([D, PREV]);
      progress.claimRun.mockResolvedValueOnce(false);
      await expect(
        processJob(job(name, { ...data, runId: RUN }))
      ).rejects.toMatchObject({
        code: "restoreNeedsReview",
        params: { reason: "rerun" },
      });
      expect(progress.claimRun).toHaveBeenCalledWith(RUN, expect.any(String));
      expect(server.commands).toEqual([]);
      expect(lock.calls).toEqual([]);
      expect(copies.rows.get(copies.key(LOC, D))?.copyName).toBe(PREV);
      // A run still marked started is closed; a closed one is left alone.
      expect(progress.failRun).toHaveBeenCalledWith(
        RUN,
        expect.objectContaining({ code: "restoreNeedsReview" }),
        { onlyIfStarted: true }
      );
      expect(progress.completeRun).not.toHaveBeenCalled();
    }
  );

  it.each(jobs)(
    "%s: refuses a job BullMQ moved back from a stall, without claiming it",
    async (name, data) => {
      const server = pgServer([D, PREV]);
      await expect(
        processJob({
          name,
          data: { ...data, runId: RUN },
          stalledCounter: 1,
        } as unknown as Job)
      ).rejects.toMatchObject({ code: "restoreNeedsReview" });
      expect(progress.claimRun).not.toHaveBeenCalled();
      expect(server.commands).toEqual([]);
    }
  );
});

describe("the undo job", () => {
  it("swaps D and its previous copy back under D's lock", async () => {
    record();
    const server = pgServer([D, PREV]);
    const before = new Map(server.dbs);
    await processJob(
      job("db/previous-copy.undo.requested", {
        environmentId: PG_ENV,
        database: D,
        runId: RUN,
      })
    );
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
    expect(lock.calls).toEqual([[LOC, "postgres", D]]);
    expect(server.dbs.get(D)).toBe(before.get(PREV));
    expect(server.dbs.get(PREV)).toBe(before.get(D));
    expect(copies.rows.get(copies.key(LOC, D))).toMatchObject({
      sourceBackup: "undo",
      restoredBy: USER,
      runId: RUN,
    });
  });

  it("fails for a database that keeps a safety dump instead", async () => {
    await expect(
      processJob(
        job("db/previous-copy.undo.requested", {
          environmentId: MY_ENV,
          database: D,
          runId: RUN,
        })
      )
    ).rejects.toThrow(/safety dump/);
    expect(progress.failRun).toHaveBeenCalled();
  });
});

describe("the delete job", () => {
  it("drops the recorded copy and its record, under D's lock", async () => {
    record();
    const server = pgServer([D, PREV]);
    await processJob(
      job("db/previous-copy.delete.requested", {
        environmentId: PG_ENV,
        database: D,
        runId: RUN,
      })
    );
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
    expect([...server.dbs.keys()]).toEqual([D]);
    expect(copies.rows.size).toBe(0);
  });
});

describe("the rename job", () => {
  it("carries D's previous copy to E in one transaction, under both locks", async () => {
    record();
    const server = pgServer([D, PREV]);
    const before = new Map(server.dbs);
    await processJob(
      job("db/database.rename.requested", {
        environmentId: PG_ENV,
        from: D,
        to: E,
        runId: RUN,
      })
    );
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
    expect(lock.calls).toEqual([
      [LOC, "postgres", D],
      [LOC, "postgres", E],
    ]);
    expect(Object.fromEntries(server.dbs)).toEqual({
      [E]: before.get(D),
      [E_PREV]: before.get(PREV),
    });
    const tx = server.commands.filter((c) => c.includes("BEGIN;"));
    expect(tx).toHaveLength(1);
    expect(copies.rows.get(copies.key(LOC, E))?.copyName).toBe(E_PREV);
    expect(progress.output).toContain(`Previous version renamed to ${E_PREV}`);
  });

  it("refuses a target that has a previous copy recorded, renaming nothing", async () => {
    record({ database: E, copyName: E_PREV });
    const server = pgServer([D, E_PREV]);
    await expect(
      processJob(
        job("db/database.rename.requested", {
          environmentId: PG_ENV,
          from: D,
          to: E,
          runId: RUN,
        })
      )
    ).rejects.toMatchObject({ code: "previousCopyExists" });
    expect(server.commands.join("\n")).not.toContain("RENAME TO");
  });

  it("renames a MySQL safety dump after its database, in its recorded folder", async () => {
    const old = safetyDumpFilename(
      D,
      new Date("2026-12-04T10:00:00Z"),
      "sql.gz"
    );
    const renamed = safetyDumpFilename(
      E,
      new Date("2026-12-04T10:00:00Z"),
      "sql.gz"
    );
    record({ mechanism: "dump", copyName: old, copyFolder: "/srv/old" });
    const commands: string[] = [];
    ssh.executeRemoteCommand.mockImplementation(
      async (_c: unknown, command: string) => {
        commands.push(command);
        return command.includes("mv -n") ? "moved\n" : "";
      }
    );
    await processJob(
      job("db/database.rename.requested", {
        environmentId: MY_ENV,
        from: D,
        to: E,
        runId: RUN,
      })
    );
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
    const mv = commands.find((c) => c.includes("mv -n"));
    expect(mv).toContain(`/srv/old/${old}`);
    expect(mv).toContain(`/srv/old/${renamed}`);
    expect(copies.rows.get(copies.key(LOC, E))).toMatchObject({
      database: E,
      copyName: renamed,
      copyFolder: "/srv/old",
    });
  });
});

describe("a rename that changes only the case (Sales → sales)", () => {
  it("takes one lock where both names fold to the same key, and renames", async () => {
    const commands: string[] = [];
    ssh.executeRemoteCommand.mockImplementation(
      async (_c: unknown, command: string) => {
        commands.push(command);
        return "";
      }
    );
    await processJob(
      job("db/database.rename.requested", {
        environmentId: MY_ENV,
        from: "Sales",
        to: "sales",
        runId: RUN,
      })
    );
    expect(progress.failRun).not.toHaveBeenCalled();
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
    expect(lock.calls).toEqual([[LOC, "mysql", "Sales"]]);
  });
});

describe("the drop job", () => {
  it("drops D under its lock and keeps its previous copy", async () => {
    record();
    const server = pgServer([D, PREV]);
    await processJob(
      job("db/database.drop.requested", {
        environmentId: PG_ENV,
        database: D,
        runId: RUN,
      })
    );
    expect(lock.calls).toEqual([[LOC, "postgres", D]]);
    expect([...server.dbs.keys()]).toEqual([PREV]);
    expect(copies.rows.get(copies.key(LOC, D))?.copyName).toBe(PREV);
  });

  it("checks a copy-shaped name under its base's lock, then drops it under its own (Ruling 23)", async () => {
    // An unrecorded sales__previous, e.g. one a person chose to remove.
    const server = pgServer([D, PREV]);
    await processJob(
      job("db/database.drop.requested", {
        environmentId: PG_ENV,
        database: PREV,
        runId: RUN,
      })
    );
    expect(lock.calls).toEqual([
      [LOC, "postgres", D],
      [LOC, "postgres", PREV],
    ]);
    expect(copies.checks).toEqual([[D]]);
    expect([...server.dbs.keys()]).toEqual([D]);
  });

  it("finds the database of a shortened copy name on the server and checks under its lock", async () => {
    const long = `sales_${"x".repeat(58)}`;
    const shortened = previousName("postgres", long);
    expect(shortened.startsWith(long)).toBe(false);
    const server = pgServer([long, shortened]);
    await processJob(
      job("db/database.drop.requested", {
        environmentId: PG_ENV,
        database: shortened,
        runId: RUN,
      })
    );
    expect(lock.calls).toEqual([
      [LOC, "postgres", long],
      [LOC, "postgres", shortened],
    ]);
    expect(copies.checks).toEqual([[long]]);
    expect([...server.dbs.keys()]).toEqual([long]);
  });

  it("drops a shortened copy-shaped name whose database is gone under its own lock only", async () => {
    const long = `sales_${"x".repeat(58)}`;
    const shortened = previousName("postgres", long);
    const server = pgServer([shortened]);
    await processJob(
      job("db/database.drop.requested", {
        environmentId: PG_ENV,
        database: shortened,
        runId: RUN,
      })
    );
    expect(lock.calls).toEqual([[LOC, "postgres", shortened]]);
    expect([...server.dbs.keys()]).toEqual([]);
  });

  it("refuses to drop a recorded previous copy (databaseIsPreviousCopy)", async () => {
    record();
    const server = pgServer([D, PREV]);
    await expect(
      processJob(
        job("db/database.drop.requested", {
          environmentId: PG_ENV,
          database: PREV,
          runId: RUN,
        })
      )
    ).rejects.toMatchObject({ code: "databaseIsPreviousCopy" });
    expect(server.commands).toEqual([]);
  });
});

describe("MySQL rights left on a name that is gone (DB client logins)", () => {
  const withLogins = () => {
    environments[MY_ENV] = {
      id: MY_ENV,
      name: "mysql",
      services: [
        service("mysql", {
          dbClientLogin: "menara_rw_acme",
          dbClientDataLogin: "menara_dw_acme",
          assistantDbLogin: "menara_ro_acme",
        }),
      ],
    } as unknown as EnvironmentWithServers;
  };
  const calls: { command: string; stdin: string }[] = [];
  beforeEach(() => {
    calls.length = 0;
    withLogins();
    ssh.executeRemoteCommand.mockImplementation(
      async (_c: unknown, command: string, opts?: { stdin?: string }) => {
        calls.push({ command, stdin: opts?.stdin ?? "" });
        if ((opts?.stdin ?? "").includes("REVOKE") && failRevoke.on) {
          throw new Error("ERROR 2013: Lost connection");
        }
        return "";
      }
    );
  });
  const failRevoke = { on: false };
  afterEach(() => {
    failRevoke.on = false;
    environments[MY_ENV] = {
      id: MY_ENV,
      name: "mysql",
      services: [service("mysql")],
    } as unknown as EnvironmentWithServers;
  });
  const revokes = () => calls.filter((c) => c.stdin.includes("REVOKE"));

  it("a drop revokes both logins' rights on the dropped name", async () => {
    await processJob(
      job("db/database.drop.requested", {
        environmentId: MY_ENV,
        database: "sales",
        runId: RUN,
      })
    );
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
    expect(revokes()).toHaveLength(1);
    expect(revokes()[0]?.stdin).toContain(
      "REVOKE ALL PRIVILEGES ON `sales`.* FROM 'menara_rw_acme'@'%';"
    );
    expect(revokes()[0]?.stdin).toContain(
      "REVOKE SELECT ON `sales`.* FROM 'menara_ro_acme'@'%';"
    );
    expect(revokes()[0]?.stdin).toContain(
      "REVOKE ALL PRIVILEGES ON `sales`.* FROM 'menara_dw_acme'@'%';"
    );
  });

  it("a rename revokes them on the old name", async () => {
    await processJob(
      job("db/database.rename.requested", {
        environmentId: MY_ENV,
        from: "sales",
        to: "sales_2025",
        runId: RUN,
      })
    );
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
    expect(revokes()).toHaveLength(1);
    expect(revokes()[0]?.stdin).toContain("ON `sales`.*");
    expect(revokes()[0]?.stdin).not.toContain("sales\\_2025");
  });

  it("a failed revoke is logged, never fails the job", async () => {
    failRevoke.on = true;
    await processJob(
      job("db/database.drop.requested", {
        environmentId: MY_ENV,
        database: "sales",
        runId: RUN,
      })
    );
    expect(progress.failRun).not.toHaveBeenCalled();
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
    expect(progress.output.join("\n")).toContain(
      "could not be revoked on sales"
    );
  });

  it("Postgres and logins-free MySQL services revoke nothing", async () => {
    environments[MY_ENV] = {
      id: MY_ENV,
      name: "mysql",
      services: [service("mysql")],
    } as unknown as EnvironmentWithServers;
    await processJob(
      job("db/database.drop.requested", {
        environmentId: MY_ENV,
        database: "sales",
        runId: RUN,
      })
    );
    expect(revokes()).toHaveLength(0);
  });
});
