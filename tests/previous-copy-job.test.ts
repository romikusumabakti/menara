import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabasePreviousCopy } from "@/lib/db/schema";
import {
  exchangeTempName,
  previousName,
  retiringName,
} from "@/lib/db-restore/names";
import { RemoteCommandError } from "@/lib/remote-command-error";

// Undo, delete and rename-carry of a swap restore's previous copy
// (lib/jobs/previous-copy). The database server is simulated from the
// commands themselves: every database has an id (PostgreSQL oid / SQL
// Server database_id) that follows it through renames, so the tests assert
// which database ends up under which name, not only the command sequence.

const copies = vi.hoisted(() => {
  const rows = new Map<string, DatabasePreviousCopy>();
  const key = (loc: { serverId: string; dbLocation: string }, d: string) =>
    `${loc.serverId}|${loc.dbLocation}|${d}`;
  return {
    rows,
    key,
    failSet: 0,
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
        if (copies.failSet > 0) {
          copies.failSet--;
          throw new Error("bookkeeping down");
        }
        const replaced = rows.get(key(loc, d)) ?? null;
        rows.set(key(loc, d), {
          id: "row",
          ...loc,
          database: d,
          createdAt: new Date("2026-12-05T12:00:00Z"),
          ...input,
        } as DatabasePreviousCopy);
        return replaced;
      }
    ),
    deletePreviousCopy: vi.fn(
      async (loc: { serverId: string; dbLocation: string }, d: string) => {
        rows.delete(key(loc, d));
      }
    ),
    renamePreviousCopyDatabase: vi.fn(
      async (
        loc: { serverId: string; dbLocation: string },
        from: string,
        to: string,
        copyName: string
      ) => {
        const row = rows.get(key(loc, from));
        if (!row) return;
        rows.delete(key(loc, from));
        rows.set(key(loc, to), { ...row, database: to, copyName });
      }
    ),
  };
});
vi.mock("@/lib/db-restore/copies", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db-restore/copies")>()),
  getPreviousCopy: copies.getPreviousCopy,
  setPreviousCopy: copies.setPreviousCopy,
  deletePreviousCopy: copies.deletePreviousCopy,
  renamePreviousCopyDatabase: copies.renamePreviousCopyDatabase,
}));
vi.mock("@/lib/db", () => ({ db: {} }));

const { undoBySwap, deleteSwapCopy, renameWithSwapCopy } = await import(
  "@/lib/jobs/previous-copy"
);
type CopyContext = Parameters<typeof undoBySwap>[0];
type Command = Parameters<CopyContext["exec"]>[0];

const USER = "0190a000-0000-7000-8000-0000000000a1";
const RUN = "01a157b8-794f-7f5c-8a72-59f1cdc6808a";
const LOC = { serverId: "s1", dbLocation: "service:acme-db" };
const D = "acme";
const E = "acme_renamed";

const PG = {
  previous: previousName("postgres", D),
  tmp: exchangeTempName("postgres", D),
  retiring: retiringName("postgres", D),
  ePrevious: previousName("postgres", E),
};
const MS = {
  previous: previousName("mssql", D),
  tmp: exchangeTempName("mssql", D),
  ePrevious: previousName("mssql", E),
};

function recordCopy(database = D, copyName = PG.previous) {
  copies.rows.set(copies.key(LOC, database), {
    id: "old",
    ...LOC,
    database,
    mechanism: "swap",
    copyName,
    copyFolder: null,
    sizeBytes: 1000,
    sourceBackup: "acme_2026-12-01.sql.gz",
    runId: null,
    restoredBy: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
  });
}

const hex = (s: string) => Buffer.from(s, "utf8").toString("hex");
const renamesIn = (sql: string, re: RegExp) =>
  [...sql.matchAll(re)].map((m) => [m[1] ?? "", m[2] ?? ""] as const);

type Fail = Error | ((server: FakeServer) => Error | undefined);

/** A server reduced to name → id; `fail[label]` queues failures. */
type FakeServer = {
  dbs: Map<string, number>;
  labels: string[];
  commands: Command[];
  fail: Record<string, (Fail | undefined)[]>;
  exec: CopyContext["exec"];
  /** The id under each name, sorted by name. */
  ids: () => Record<string, number>;
};

function classifyPg(inner: string): string {
  if (/\|\| oid FROM pg_database/.test(inner)) return "oids";
  if (inner.includes("encode(convert_to(datname")) return "list";
  if (inner.includes("pg_database_size")) return "size";
  if (inner.includes("DROP DATABASE IF EXISTS")) {
    const m = /DROP DATABASE IF EXISTS "([^"]+)"/.exec(inner);
    return `drop:${m?.[1]}`;
  }
  if (inner.includes("BEGIN;")) return "renames";
  return `unknown:${inner}`;
}

function classifyMs(query: string): string {
  if (query.includes("FROM sys.databases;")) return "list";
  if (query.includes("WHERE name IN (")) return "state";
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
  if (query.includes("SET MULTI_USER")) return "multiuser";
  return `unknown:${query}`;
}

function fakeServer(
  engine: "postgres" | "mssql",
  initial: string[]
): FakeServer {
  let next = 100;
  const server: FakeServer = {
    dbs: new Map(initial.map((n) => [n, next++])),
    labels: [],
    commands: [],
    fail: {},
    ids: () =>
      Object.fromEntries(
        [...server.dbs.entries()].sort(([a], [b]) => (a < b ? -1 : 1))
      ),
    exec: async (cmd) => {
      server.commands.push(cmd);
      const label =
        cmd.kind === "pg" ? classifyPg(cmd.inner) : classifyMs(cmd.query);
      server.labels.push(label);
      const kind = label.split(":")[0] ?? label;
      const queue = server.fail[label] ?? server.fail[kind];
      const failure = queue?.shift();
      if (failure) {
        const err = typeof failure === "function" ? failure(server) : failure;
        if (err) throw err;
      }
      const text = cmd.kind === "pg" ? cmd.inner : cmd.query;
      if (engine === "postgres") {
        if (label === "list") return [...server.dbs.keys()].map(hex).join("\n");
        if (label === "oids") {
          return (
            [...server.dbs.entries()]
              // Names are shell-quoted in the command: match them bare.
              .filter(([n]) => text.includes(n))
              .map(([n, id]) => `${hex(n)} ${id}`)
              .join("\n")
          );
        }
        if (label === "size") return "4096\n";
        if (label.startsWith("drop:")) server.dbs.delete(label.slice(5));
        if (label === "renames") {
          applyRenames(
            server,
            renamesIn(text, /ALTER DATABASE "([^"]+)" RENAME TO "([^"]+)"/g)
          );
        }
        return "";
      }
      const row = (n: string) => `${n}~${server.dbs.get(n)}~ONLINE~MULTI_USER`;
      if (label === "list") return [...server.dbs.keys()].map(row).join("\n");
      if (label === "state") {
        return [...server.dbs.keys()]
          .filter((n) => text.includes(`N'${n}'`))
          .map(row)
          .join("\n");
      }
      if (label === "size") return "8192\n";
      if (label.startsWith("drop:")) server.dbs.delete(label.slice(5));
      if (label.startsWith("rename:")) {
        applyRenames(
          server,
          renamesIn(
            text,
            /ALTER DATABASE \[([^\]]+)\] MODIFY NAME = \[([^\]]+)\]/g
          )
        );
      }
      return "";
    },
  };
  return server;
}

/** All renames of one script, or none (a transaction). */
function applyRenames(
  server: FakeServer,
  renames: (readonly [string, string])[]
) {
  const after = new Map(server.dbs);
  for (const [from, to] of renames) {
    const id = after.get(from);
    if (id === undefined) throw new Error(`no ${from}`);
    if (after.has(to)) throw new Error(`${to} exists`);
    after.delete(from);
    after.set(to, id);
  }
  server.dbs = after;
}

let output: string[] = [];
let sleeps: number[] = [];
let lockLost = false;
/** Loses the lock once this many lock checks have passed. */
let loseLockAfter = Number.POSITIVE_INFINITY;

function context(server: FakeServer): CopyContext {
  return {
    runId: RUN,
    loc: LOC,
    restoredBy: USER,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    assertLockHeld: () => {
      if (loseLockAfter-- <= 0) lockLost = true;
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

const inUse = () =>
  new RemoteCommandError(
    3,
    "",
    `ERROR:  55006: database "${D}" is being accessed by other users`
  );

beforeEach(() => {
  copies.rows.clear();
  copies.failSet = 0;
  for (const fn of [
    copies.getPreviousCopy,
    copies.setPreviousCopy,
    copies.deletePreviousCopy,
    copies.renamePreviousCopyDatabase,
  ]) {
    fn.mockClear();
  }
  output = [];
  sleeps = [];
  lockLost = false;
  loseLockAfter = Number.POSITIVE_INFINITY;
});

describe("undo, PostgreSQL", () => {
  it("exchanges D and its previous copy in one transaction and rewrites the record", async () => {
    recordCopy();
    const server = fakeServer("postgres", [D, PG.previous]);
    const before = server.ids();
    const result = await undoBySwap(context(server), {
      engine: "postgres",
      d: D,
    });
    expect(result).toEqual({ mode: "exchange" });
    // The database that was live is now the previous copy, and back.
    expect(server.ids()).toEqual({
      [D]: before[PG.previous],
      [PG.previous]: before[D],
    });
    const script = server.commands.find(
      (c) => c.kind === "pg" && c.inner.includes("BEGIN;")
    );
    expect(script?.kind === "pg" && script.inner).toContain(
      `ALTER DATABASE "${D}" RENAME TO "${PG.tmp}";`
    );
    expect(script?.kind === "pg" && script.inner).toContain("lock_timeout");
    const row = copies.rows.get(copies.key(LOC, D));
    expect(row).toMatchObject({
      mechanism: "swap",
      copyName: PG.previous,
      sourceBackup: "undo",
      runId: RUN,
      restoredBy: USER,
      sizeBytes: 4096,
    });
  });

  it("undone twice, D is the restored version again and exactly one copy is recorded", async () => {
    recordCopy();
    const server = fakeServer("postgres", [D, PG.previous]);
    const start = server.ids();
    await undoBySwap(context(server), { engine: "postgres", d: D });
    // A second Undo is another run.
    await undoBySwap(
      { ...context(server), runId: "01a157b8-794f-7f5c-8a72-59f1cdc6808b" },
      { engine: "postgres", d: D }
    );
    expect(server.ids()).toEqual(start);
    expect(copies.rows.size).toBe(1);
    expect(copies.rows.get(copies.key(LOC, D))?.copyName).toBe(PG.previous);
  });

  it("restores the previous copy as D when D was dropped, and forgets the copy", async () => {
    recordCopy();
    const server = fakeServer("postgres", [PG.previous]);
    const copyId = server.ids()[PG.previous];
    const result = await undoBySwap(context(server), {
      engine: "postgres",
      d: D,
    });
    expect(result).toEqual({ mode: "restoreAs" });
    expect(server.ids()).toEqual({ [D]: copyId });
    expect(copies.rows.size).toBe(0);
  });

  it("refuses a re-run of the run that recorded the copy (restoreNeedsReview), renaming nothing", async () => {
    recordCopy();
    const row = copies.rows.get(copies.key(LOC, D));
    if (row) row.runId = RUN;
    const server = fakeServer("postgres", [D, PG.previous]);
    const start = server.ids();
    await expect(
      undoBySwap(context(server), { engine: "postgres", d: D })
    ).rejects.toMatchObject({
      code: "restoreNeedsReview",
      params: { reason: "rerun" },
    });
    expect(server.commands).toEqual([]);
    expect(server.ids()).toEqual(start);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
  });

  it("refuses without a recorded copy and runs nothing", async () => {
    const server = fakeServer("postgres", [D, PG.previous]);
    await expect(
      undoBySwap(context(server), { engine: "postgres", d: D })
    ).rejects.toMatchObject({ code: "previousCopyNotFound" });
    expect(server.commands).toEqual([]);
  });

  it("removes the record of a copy that is gone (previousCopyStale) and renames nothing", async () => {
    recordCopy();
    const server = fakeServer("postgres", [D]);
    await expect(
      undoBySwap(context(server), { engine: "postgres", d: D })
    ).rejects.toMatchObject({ code: "previousCopyStale" });
    expect(server.labels).toEqual(["list"]);
    expect(copies.rows.size).toBe(0);
  });

  for (const [label, leftover] of [
    ["the exchange's temporary name", PG.tmp],
    ["a retiring copy", PG.retiring],
  ] as const) {
    it(`refuses with restoreNeedsReview and keeps the record while ${label} exists`, async () => {
      recordCopy();
      const server = fakeServer("postgres", [D, PG.previous, leftover]);
      await expect(
        undoBySwap(context(server), { engine: "postgres", d: D })
      ).rejects.toMatchObject({
        code: "restoreNeedsReview",
        params: { database: D, artifacts: [leftover] },
      });
      expect(server.labels).toEqual(["list"]);
      expect(copies.rows.size).toBe(1);
    });
  }

  it("keeps the record when the copy is gone but a retiring copy exists", async () => {
    recordCopy();
    const server = fakeServer("postgres", [D, PG.retiring]);
    await expect(
      undoBySwap(context(server), { engine: "postgres", d: D })
    ).rejects.toMatchObject({ code: "restoreNeedsReview" });
    expect(copies.rows.size).toBe(1);
  });

  it("retries a busy exchange and gives up after five attempts (restoreSwapBusy), unchanged", async () => {
    recordCopy();
    const server = fakeServer("postgres", [D, PG.previous]);
    const start = server.ids();
    server.fail.renames = [inUse(), inUse(), inUse(), inUse(), inUse()];
    await expect(
      undoBySwap(context(server), { engine: "postgres", d: D })
    ).rejects.toMatchObject({
      code: "restoreSwapBusy",
      params: { attempts: 5 },
    });
    expect(sleeps).toEqual([1000, 2000, 4000, 8000]);
    expect(server.ids()).toEqual(start);
    expect(copies.rows.get(copies.key(LOC, D))?.sourceBackup).toBe(
      "acme_2026-12-01.sql.gz"
    );
  });

  it("reads the oids back after a lost connection and succeeds when the exchange committed", async () => {
    recordCopy();
    const server = fakeServer("postgres", [D, PG.previous]);
    const start = server.ids();
    server.fail.renames = [
      (s) => {
        applyRenames(s, [
          [D, PG.tmp],
          [PG.previous, D],
          [PG.tmp, PG.previous],
        ]);
        return new RemoteCommandError(255, "", "connection reset");
      },
    ];
    await expect(
      undoBySwap(context(server), { engine: "postgres", d: D })
    ).resolves.toEqual({ mode: "exchange" });
    expect(server.ids()[D]).toBe(start[PG.previous]);
    expect(copies.rows.get(copies.key(LOC, D))?.sourceBackup).toBe("undo");
  });

  it("fails with restoreUndoFailed (unchanged) when the exchange did not commit", async () => {
    recordCopy();
    const server = fakeServer("postgres", [D, PG.previous]);
    const start = server.ids();
    server.fail.renames = [new RemoteCommandError(3, "", "ERROR: boom")];
    await expect(
      undoBySwap(context(server), { engine: "postgres", d: D })
    ).rejects.toMatchObject({
      code: "restoreUndoFailed",
      params: { state: "unchanged" },
    });
    expect(server.ids()).toEqual(start);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
  });

  it("renames nothing once the lock is lost", async () => {
    recordCopy();
    lockLost = true;
    const server = fakeServer("postgres", [D, PG.previous]);
    const start = server.ids();
    await expect(
      undoBySwap(context(server), { engine: "postgres", d: D })
    ).rejects.toMatchObject({ code: "restoreLocationLockLost" });
    expect(server.ids()).toEqual(start);
  });

  it("succeeds when the record cannot be rewritten twice, and says so", async () => {
    recordCopy();
    copies.failSet = 2;
    const server = fakeServer("postgres", [D, PG.previous]);
    await expect(
      undoBySwap(context(server), { engine: "postgres", d: D })
    ).resolves.toEqual({ mode: "exchange" });
    expect(output.join("\n")).toContain("still has the details");
  });
});

describe("undo, SQL Server", () => {
  it("exchanges in three rename steps", async () => {
    recordCopy(D, MS.previous);
    const server = fakeServer("mssql", [D, MS.previous]);
    const start = server.ids();
    await undoBySwap(context(server), { engine: "mssql", d: D });
    expect(server.labels.filter((l) => l.startsWith("rename:"))).toEqual([
      `rename:${D}->${MS.tmp}`,
      `rename:${MS.previous}->${D}`,
      `rename:${MS.tmp}->${MS.previous}`,
    ]);
    expect(server.ids()).toEqual({
      [D]: start[MS.previous],
      [MS.previous]: start[D],
    });
    expect(copies.rows.get(copies.key(LOC, D))?.sourceBackup).toBe("undo");
  });

  it("drops the Assistant's database user from the new previous copy after the exchange, never from D", async () => {
    recordCopy(D, MS.previous);
    const server = fakeServer("mssql", [D, MS.previous]);
    await undoBySwap(
      { ...context(server), assistantLogin: "menara_ro_acme" },
      { engine: "mssql", d: D }
    );
    const queries = server.commands.map((c) =>
      c.kind === "sqlcmd" ? c.query : ""
    );
    const drops = queries.filter((q) => q.includes("DROP USER"));
    expect(drops).toHaveLength(1);
    expect(drops[0]).toContain(`DECLARE @db sysname = N'${MS.previous}';`);
    expect(drops[0]).toContain("DECLARE @login sysname = N'menara_ro_acme';");
    const lastRename = server.labels.findLastIndex((l) =>
      l.startsWith("rename:")
    );
    expect(queries.findIndex((q) => q.includes("DROP USER"))).toBeGreaterThan(
      lastRename
    );
  });

  it("succeeds when the Assistant's user cannot be dropped after the exchange, and says so", async () => {
    recordCopy(D, MS.previous);
    const server = fakeServer("mssql", [D, MS.previous]);
    const original = server.exec;
    server.exec = async (cmd, opts) => {
      if (cmd.kind === "sqlcmd" && cmd.query.includes("DROP USER")) {
        throw new Error("permission denied");
      }
      return await original(cmd, opts);
    };
    await expect(
      undoBySwap(
        { ...context(server), assistantLogin: "menara_ro_acme" },
        { engine: "mssql", d: D }
      )
    ).resolves.toEqual({ mode: "exchange" });
    expect(output.join("\n")).toContain(
      `could not be removed from ${MS.previous}`
    );
  });

  it("puts D back when the exchange stops after the first step (restoreUndoFailed restored)", async () => {
    recordCopy(D, MS.previous);
    const server = fakeServer("mssql", [D, MS.previous]);
    const start = server.ids();
    server.fail[`rename:${MS.previous}->${D}`] = [new Error("step 2 failed")];
    await expect(
      undoBySwap(context(server), { engine: "mssql", d: D })
    ).rejects.toMatchObject({
      code: "restoreUndoFailed",
      params: { state: "restored" },
    });
    expect(server.ids()).toEqual(start);
  });

  it("restores the previous copy as D with one rename when D is gone", async () => {
    recordCopy(D, MS.previous);
    const server = fakeServer("mssql", [MS.previous]);
    await expect(
      undoBySwap(context(server), { engine: "mssql", d: D })
    ).resolves.toEqual({ mode: "restoreAs" });
    expect(Object.keys(server.ids())).toEqual([D]);
    expect(copies.rows.size).toBe(0);
  });
});

describe("delete the previous copy", () => {
  it("drops the recorded copy and a leftover retiring copy, then the record", async () => {
    recordCopy();
    const server = fakeServer("postgres", [D, PG.previous, PG.retiring]);
    const result = await deleteSwapCopy(context(server), {
      engine: "postgres",
      d: D,
    });
    expect(result.dropped).toEqual([PG.previous, PG.retiring]);
    expect(Object.keys(server.ids())).toEqual([D]);
    expect(copies.rows.size).toBe(0);
  });

  it("only removes the record of a copy that is already gone", async () => {
    recordCopy();
    const server = fakeServer("postgres", [D]);
    const result = await deleteSwapCopy(context(server), {
      engine: "postgres",
      d: D,
    });
    expect(result.dropped).toEqual([]);
    expect(server.labels).toEqual(["list"]);
    expect(copies.rows.size).toBe(0);
  });

  it("refuses without a record and drops nothing (never by name alone)", async () => {
    const server = fakeServer("postgres", [D, PG.previous]);
    await expect(
      deleteSwapCopy(context(server), { engine: "postgres", d: D })
    ).rejects.toMatchObject({ code: "previousCopyNotFound" });
    expect(server.ids()).toHaveProperty(PG.previous);
  });

  it("drops nothing once the lock is lost", async () => {
    recordCopy();
    lockLost = true;
    const server = fakeServer("postgres", [D, PG.previous]);
    await expect(
      deleteSwapCopy(context(server), { engine: "postgres", d: D })
    ).rejects.toMatchObject({ code: "restoreLocationLockLost" });
    expect(server.ids()).toHaveProperty(PG.previous);
    expect(copies.rows.size).toBe(1);
  });

  it("succeeds when the lock is lost after the copy was dropped, leaving the retiring copy", async () => {
    recordCopy();
    loseLockAfter = 1;
    const server = fakeServer("postgres", [D, PG.previous, PG.retiring]);
    const result = await deleteSwapCopy(context(server), {
      engine: "postgres",
      d: D,
    });
    expect(result.dropped).toEqual([PG.previous]);
    expect(Object.keys(server.ids()).sort()).toEqual([D, PG.retiring].sort());
    expect(copies.rows.size).toBe(0);
  });
});

describe("rename carries the previous copy", () => {
  const renameLive = vi.fn(async () => {});
  beforeEach(() => renameLive.mockClear());

  it("renames D and its copy in one PostgreSQL transaction and moves the record", async () => {
    recordCopy();
    const server = fakeServer("postgres", [D, PG.previous]);
    const start = server.ids();
    const result = await renameWithSwapCopy(context(server), {
      engine: "postgres",
      from: D,
      to: E,
      renameLive,
    });
    expect(result).toEqual({ carried: PG.ePrevious });
    expect(renameLive).not.toHaveBeenCalled();
    expect(server.ids()).toEqual({
      [E]: start[D],
      [PG.ePrevious]: start[PG.previous],
    });
    expect(copies.rows.get(copies.key(LOC, E))).toMatchObject({
      database: E,
      copyName: PG.ePrevious,
    });
    expect(copies.rows.has(copies.key(LOC, D))).toBe(false);
  });

  it("is the ordinary rename without a recorded copy", async () => {
    const server = fakeServer("postgres", [D, PG.previous]);
    await renameWithSwapCopy(context(server), {
      engine: "postgres",
      from: D,
      to: E,
      renameLive,
    });
    expect(renameLive).toHaveBeenCalledOnce();
    expect(server.commands).toEqual([]);
  });

  it("refuses a target that has a previous copy recorded (previousCopyExists)", async () => {
    recordCopy();
    recordCopy(E, PG.ePrevious);
    const server = fakeServer("postgres", [D, PG.previous, PG.ePrevious]);
    await expect(
      renameWithSwapCopy(context(server), {
        engine: "postgres",
        from: D,
        to: E,
        renameLive,
      })
    ).rejects.toMatchObject({ code: "previousCopyExists" });
    expect(renameLive).not.toHaveBeenCalled();
    expect(server.commands).toEqual([]);
  });

  it("refuses when the target's previous-copy name is taken on the server", async () => {
    recordCopy();
    const server = fakeServer("postgres", [D, PG.previous, PG.ePrevious]);
    await expect(
      renameWithSwapCopy(context(server), {
        engine: "postgres",
        from: D,
        to: E,
        renameLive,
      })
    ).rejects.toMatchObject({ code: "restoreNameReserved" });
    expect(server.labels).toEqual(["list"]);
  });

  it("renames the copy back when SQL Server's second step fails (databaseRenameFailed restored)", async () => {
    recordCopy(D, MS.previous);
    const server = fakeServer("mssql", [D, MS.previous]);
    const start = server.ids();
    server.fail[`rename:${D}->${E}`] = [new Error("in use")];
    await expect(
      renameWithSwapCopy(context(server), {
        engine: "mssql",
        from: D,
        to: E,
        renameLive,
      })
    ).rejects.toMatchObject({
      code: "databaseRenameFailed",
      params: { state: "restored" },
    });
    expect(server.ids()).toEqual(start);
    expect(copies.rows.get(copies.key(LOC, D))?.copyName).toBe(MS.previous);
  });

  it("renames on SQL Server copy first, then D", async () => {
    recordCopy(D, MS.previous);
    const server = fakeServer("mssql", [D, MS.previous]);
    await renameWithSwapCopy(context(server), {
      engine: "mssql",
      from: D,
      to: E,
      renameLive,
    });
    expect(server.labels.filter((l) => l.startsWith("rename:"))).toEqual([
      `rename:${MS.previous}->${MS.ePrevious}`,
      `rename:${D}->${E}`,
    ]);
    expect(copies.rows.get(copies.key(LOC, E))?.copyName).toBe(MS.ePrevious);
  });
});
