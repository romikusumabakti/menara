import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { DatabasePreviousCopy } from "@/lib/db/schema";
import { previousName, retiringName } from "@/lib/db-restore/names";
import { pgQuoteId, pgQuoteLiteral } from "@/lib/jobs/commands";
import { RemoteCommandError } from "@/lib/remote-command-error";

// restoreBySwap against a real Postgres: the local menara-postgres container
// only. Every command it generates runs as the job runs it on a database
// host — the inner shell under `bash -c` (buildDbShellCommand) — here through
// `podman exec`, so the command strings, their order, \gexec, ON_ERROR_STOP
// and the autocommit psql are what is under test. Only the bookkeeping is
// in memory. Creates and drops acme_swapjob_test* databases and roles only.
//
//   SAFE_RESTORE_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/db-restore-swap-job-scratch.test.ts
const enabled = process.env.SAFE_RESTORE_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const D = "acme_swapjob_test";
const OWNER = `${D}_owner`;
const PREVIOUS = previousName("postgres", D);
const RETIRING = retiringName("postgres", D);
const DUMP_DIR = `/tmp/${D}`;

const copies = vi.hoisted(() => {
  const rows = new Map<string, DatabasePreviousCopy>();
  return {
    rows,
    getPreviousCopy: async (_loc: unknown, d: string) => rows.get(d) ?? null,
    setPreviousCopy: async (
      loc: { serverId: string; dbLocation: string },
      d: string,
      input: Record<string, unknown>
    ) => {
      const replaced = rows.get(d) ?? null;
      rows.set(d, {
        id: "row",
        ...loc,
        database: d,
        createdAt: new Date(),
        ...input,
      } as DatabasePreviousCopy);
      return replaced;
    },
  };
});
vi.mock("@/lib/db-restore/copies", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db-restore/copies")>()),
  getPreviousCopy: copies.getPreviousCopy,
  setPreviousCopy: copies.setPreviousCopy,
}));

const { restoreBySwap } = await import("@/lib/jobs/restore-swap");
type SwapContext = Parameters<typeof restoreBySwap>[0];

function sh(inner: string, input?: string) {
  const r = spawnSync(
    "podman",
    ["exec", "-i", CONTAINER, "bash", "-c", inner],
    {
      encoding: "utf8",
      ...(input === undefined ? {} : { input }),
    }
  );
  return r;
}

function value(sql: string, db = "postgres"): string {
  const r = spawnSync(
    "podman",
    [
      "exec",
      CONTAINER,
      "psql",
      "-X",
      "-At",
      "-v",
      "ON_ERROR_STOP=on",
      "-U",
      "postgres",
      "-d",
      db,
      "-c",
      sql,
    ],
    { encoding: "utf8" }
  );
  if (r.status !== 0) throw new Error(`psql exited ${r.status}: ${r.stderr}`);
  return r.stdout.trim();
}

function exists(name: string): boolean {
  return (
    value(
      `select count(*) from pg_database where datname = ${pgQuoteLiteral(name)}`
    ) === "1"
  );
}

/** Our databases, sorted. */
function ours(): string[] {
  return value(
    `select string_agg(datname, ',' order by datname) from pg_database where datname like ${pgQuoteLiteral(`${D}%`)}`
  )
    .split(",")
    .filter(Boolean);
}

function writeDump(file: string, sql: string): void {
  const r = sh(`mkdir -p ${DUMP_DIR} && cat > ${DUMP_DIR}/${file}`, sql);
  if (r.status !== 0) throw new Error(r.stderr);
}

const dump = (marker: string) =>
  `CREATE TABLE marker (v text);\nINSERT INTO marker VALUES ('${marker}');\n`;

const commands: string[] = [];
const output: string[] = [];
let clock = new Date("2026-12-05T10:00:00Z");

const context: SwapContext = {
  runId: "01a157b8-794f-7f5c-8a72-59f1cdc6808a",
  loc: { serverId: "s1", dbLocation: "service:menara-postgres" },
  restoredBy: null,
  now: () => clock,
  assertLockHeld: () => {},
  log: async (line) => {
    output.push(line);
  },
  step: async (label, fn) => {
    output.push(label);
    return await fn();
  },
  exec: async (cmd) => {
    if (cmd.kind !== "pg") throw new Error("PostgreSQL only");
    commands.push(cmd.inner);
    const r = sh(cmd.inner);
    if (r.status !== 0)
      throw new RemoteCommandError(r.status, r.stdout, r.stderr);
    return r.stdout;
  },
};

// Each restore, undo or delete is its own run: a run that already recorded
// the copy is refused as a redelivery (Ruling 27).
const aRun = () => ({ ...context, runId: randomUUID() });

function cleanup(): void {
  for (const name of ours()) {
    value(`ALTER DATABASE ${pgQuoteId(name)} IS_TEMPLATE false`);
    value(`DROP DATABASE IF EXISTS ${pgQuoteId(name)} WITH (FORCE)`);
  }
  value(`DROP ROLE IF EXISTS ${pgQuoteId(OWNER)}`);
  sh(`rm -rf ${DUMP_DIR}`);
}

describe.skipIf(!enabled)("restoreBySwap on a real Postgres", () => {
  beforeAll(() => {
    cleanup();
    value(`CREATE ROLE ${pgQuoteId(OWNER)}`);
    value(`CREATE DATABASE ${pgQuoteId(D)} OWNER ${pgQuoteId(OWNER)}`);
    value(`ALTER DATABASE ${pgQuoteId(D)} SET work_mem TO '7MB'`);
    value(
      "CREATE TABLE marker (v text); INSERT INTO marker VALUES ('original')",
      D
    );
    writeDump("first.sql", dump("first"));
    writeDump("second.sql", dump("second"));
    writeDump("bad.sql", `${dump("bad")}SELECT * FROM no_such_table;\n`);
  });
  afterAll(() => {
    cleanup();
  });
  beforeEach(() => {
    commands.length = 0;
    output.length = 0;
  });

  it("restores with no previous copy: D is the backup, the old D is the previous copy", async () => {
    clock = new Date("2026-12-05T10:00:00Z");
    const result = await restoreBySwap(aRun(), {
      engine: "postgres",
      d: D,
      filename: "first.sql",
      source: `${DUMP_DIR}/first.sql`,
    });
    expect(result).toEqual({ previous: PREVIOUS, replacedCopy: null });
    expect(ours()).toEqual([D, PREVIOUS].sort());
    expect(value("select v from marker", D)).toBe("first");
    expect(value("select v from marker", PREVIOUS)).toBe("original");
    // Owner and database-level settings followed D.
    expect(
      value(
        `select pg_get_userbyid(datdba) from pg_database where datname = ${pgQuoteLiteral(D)}`
      )
    ).toBe(OWNER);
    expect(
      value(
        `select array_to_string(setconfig, ',') from pg_db_role_setting s join pg_database d on d.oid = s.setdatabase where d.datname = ${pgQuoteLiteral(D)} and s.setrole = 0`
      )
    ).toBe("work_mem=7MB");
    expect(Number(copies.rows.get(D)?.sizeBytes)).toBeGreaterThan(0);
    for (const c of commands) expect(c).not.toMatch(/psql[^|]* -1\b/);
  });

  it("a second restore retires the first copy and drops it after the swap", async () => {
    clock = new Date("2026-12-05T11:00:00Z");
    const result = await restoreBySwap(aRun(), {
      engine: "postgres",
      d: D,
      filename: "second.sql",
      source: `${DUMP_DIR}/second.sql`,
    });
    expect(result).toEqual({ previous: PREVIOUS, replacedCopy: RETIRING });
    expect(ours()).toEqual([D, PREVIOUS].sort());
    expect(value("select v from marker", D)).toBe("second");
    expect(value("select v from marker", PREVIOUS)).toBe("first");
    expect(exists(RETIRING)).toBe(false);
    expect(copies.rows.get(D)?.sourceBackup).toBe("second.sql");
    expect(output).toContain("Removing older previous copy");
  });

  it("a bad dump leaves D, its previous copy and the bookkeeping untouched", async () => {
    clock = new Date("2026-12-05T12:00:00Z");
    const before = copies.rows.get(D);
    await expect(
      restoreBySwap(aRun(), {
        engine: "postgres",
        d: D,
        filename: "bad.sql",
        source: `${DUMP_DIR}/bad.sql`,
      })
    ).rejects.toBeInstanceOf(RemoteCommandError);
    expect(ours()).toEqual([D, PREVIOUS].sort());
    expect(value("select v from marker", D)).toBe("second");
    expect(value("select v from marker", PREVIOUS)).toBe("first");
    expect(copies.rows.get(D)).toBe(before);
  });

  it("drops a scratch a crashed run left behind before the next restore", async () => {
    const leftover = `${D}__restoring_20261101000000`;
    value(`CREATE DATABASE ${pgQuoteId(leftover)}`);
    clock = new Date("2026-12-05T13:00:00Z");
    await restoreBySwap(aRun(), {
      engine: "postgres",
      d: D,
      filename: "first.sql",
      source: `${DUMP_DIR}/first.sql`,
    });
    expect(exists(leftover)).toBe(false);
    expect(ours()).toEqual([D, PREVIOUS].sort());
    expect(value("select v from marker", D)).toBe("first");
    expect(value("select v from marker", PREVIOUS)).toBe("second");
  });

  it("wins the swap while clients keep reconnecting to D", async () => {
    // Three clients connect to D over and over (as app pools do after their
    // sessions are ended) until told to stop.
    const stop = `${DUMP_DIR}/stop-clients`;
    sh(`rm -f ${stop}`);
    const loop =
      `while [ ! -e ${stop} ]; do ` +
      `psql -X -q -U postgres -d ${D} -c 'select pg_sleep(0.2)' >/dev/null 2>&1; done`;
    const clients = [1, 2, 3].map(() =>
      spawn("podman", ["exec", CONTAINER, "bash", "-c", loop], {
        stdio: "ignore",
      })
    );
    const exited = clients.map(
      (c) => new Promise<void>((resolve) => c.on("exit", () => resolve()))
    );
    try {
      // Wait until the clients are really connected to D.
      for (let i = 0; i < 50; i++) {
        if (
          Number(
            value(
              `select count(*) from pg_stat_activity where datname = ${pgQuoteLiteral(D)}`
            )
          ) > 0
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(
        Number(
          value(
            `select count(*) from pg_stat_activity where datname = ${pgQuoteLiteral(D)}`
          )
        )
      ).toBeGreaterThan(0);
      clock = new Date("2026-12-05T14:00:00Z");
      await restoreBySwap(aRun(), {
        engine: "postgres",
        d: D,
        filename: "second.sql",
        source: `${DUMP_DIR}/second.sql`,
      });
    } finally {
      sh(`mkdir -p ${DUMP_DIR} && touch ${stop}`);
      await Promise.all(exited);
    }
    const attempts = commands.filter((c) => c.includes("BEGIN;")).length;
    console.log(
      `swap with reconnecting clients: ${attempts} attempt(s); ` +
        output.filter((l) => l.includes("in use again")).join(" | ")
    );
    expect(attempts).toBeLessThanOrEqual(5);
    expect(value("select v from marker", D)).toBe("second");
    expect(value("select v from marker", PREVIOUS)).toBe("first");
    // Both accept connections again.
    expect(
      value(
        `select string_agg(datallowconn::text, ',' order by datname) from pg_database where datname in (${pgQuoteLiteral(D)}, ${pgQuoteLiteral(PREVIOUS)})`
      )
    ).toBe("true,true");
  });
});
