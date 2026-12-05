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

// Undo, delete and rename-carry of a previous copy against a real Postgres:
// the local menara-postgres container only. Every command the engine
// generates runs as the jobs run it on a database host — the inner shell
// under `bash -c` — here through `podman exec`, so the command strings, the
// exchange transaction, \gexec and the session termination are what is
// under test. Only the bookkeeping is in memory. Creates and drops
// acme_prevcopy_test* databases only.
//
//   SAFE_RESTORE_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/previous-copy-scratch.test.ts
const enabled = process.env.SAFE_RESTORE_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const D = "acme_prevcopy_test";
const E = "acme_prevcopy_test_renamed";
const PREVIOUS = previousName("postgres", D);
const RETIRING = retiringName("postgres", D);
const E_PREVIOUS = previousName("postgres", E);
const LOC = { serverId: "s1", dbLocation: "service:menara-postgres" };

const copies = vi.hoisted(() => ({
  rows: new Map<string, DatabasePreviousCopy>(),
}));
vi.mock("@/lib/db-restore/copies", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db-restore/copies")>()),
  getPreviousCopy: async (_loc: unknown, d: string) =>
    copies.rows.get(d) ?? null,
  setPreviousCopy: async (
    loc: { serverId: string; dbLocation: string },
    d: string,
    input: Record<string, unknown>
  ) => {
    const replaced = copies.rows.get(d) ?? null;
    copies.rows.set(d, {
      id: "row",
      ...loc,
      database: d,
      createdAt: new Date(),
      ...input,
    } as DatabasePreviousCopy);
    return replaced;
  },
  deletePreviousCopy: async (_loc: unknown, d: string) => {
    copies.rows.delete(d);
  },
  renamePreviousCopyDatabase: async (
    _loc: unknown,
    from: string,
    to: string,
    copyName: string
  ) => {
    const row = copies.rows.get(from);
    if (!row) return;
    copies.rows.delete(from);
    copies.rows.set(to, { ...row, database: to, copyName });
  },
}));
vi.mock("@/lib/db", () => ({ db: {} }));

const { undoBySwap, deleteSwapCopy, renameWithSwapCopy } = await import(
  "@/lib/jobs/previous-copy"
);
type CopyContext = Parameters<typeof undoBySwap>[0];

function sh(inner: string) {
  return spawnSync("podman", ["exec", "-i", CONTAINER, "bash", "-c", inner], {
    encoding: "utf8",
  });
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

function ours(): string[] {
  return value(
    `select string_agg(datname, ',' order by datname) from pg_database where datname like ${pgQuoteLiteral(`${D}%`)}`
  )
    .split(",")
    .filter(Boolean);
}

const marker = (db: string) => value("select v from marker", db);

function create(name: string, mark: string): void {
  value(`CREATE DATABASE ${pgQuoteId(name)}`);
  value(
    `CREATE TABLE marker (v text); INSERT INTO marker VALUES (${pgQuoteLiteral(mark)})`,
    name
  );
}

function record(database = D, copyName = PREVIOUS): void {
  copies.rows.set(database, {
    id: "row",
    ...LOC,
    database,
    mechanism: "swap",
    copyName,
    copyFolder: null,
    sizeBytes: 1,
    sourceBackup: "acme_2026-12-01.sql",
    runId: null,
    restoredBy: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
  });
}

const output: string[] = [];
const context: CopyContext = {
  runId: "01a157b8-794f-7f5c-8a72-59f1cdc6808a",
  loc: LOC,
  restoredBy: null,
  assertLockHeld: () => {},
  sleep: async () => {},
  log: async (line) => {
    output.push(line);
  },
  step: async (label, fn) => {
    output.push(label);
    return await fn();
  },
  exec: async (cmd) => {
    if (cmd.kind !== "pg") throw new Error("PostgreSQL only");
    const r = sh(cmd.inner);
    if (r.status !== 0) {
      throw new RemoteCommandError(r.status, r.stdout, r.stderr);
    }
    return r.stdout;
  },
};

// Each restore, undo or delete is its own run: a run that already recorded
// the copy is refused as a redelivery (Ruling 27).
const aRun = () => ({ ...context, runId: randomUUID() });

function cleanup(): void {
  for (const name of ours()) {
    value(`DROP DATABASE IF EXISTS ${pgQuoteId(name)} WITH (FORCE)`);
  }
}

describe.skipIf(!enabled)("previous copies on a real Postgres", () => {
  beforeAll(cleanup);
  afterAll(cleanup);
  beforeEach(() => {
    cleanup();
    copies.rows.clear();
    output.length = 0;
    // As a restore leaves it: D is the restored version, the copy the old one.
    create(D, "restored");
    create(PREVIOUS, "original");
    record();
  });

  it("undoes the restore, and undoes the undo, ending sessions on D each time", async () => {
    // An application session on D: the exchange must end it, not wait.
    const app = spawn("podman", [
      "exec",
      CONTAINER,
      "psql",
      "-U",
      "postgres",
      "-d",
      D,
      "-c",
      "SELECT pg_sleep(60)",
    ]);
    await vi.waitFor(
      () =>
        expect(
          value(
            `select count(*) from pg_stat_activity where datname = ${pgQuoteLiteral(D)}`
          )
        ).toBe("1"),
      { timeout: 10_000 }
    );
    await expect(
      undoBySwap(aRun(), { engine: "postgres", d: D })
    ).resolves.toEqual({
      mode: "exchange",
    });
    app.kill();
    expect(ours()).toEqual([D, PREVIOUS].sort());
    expect(marker(D)).toBe("original");
    expect(marker(PREVIOUS)).toBe("restored");
    expect(copies.rows.get(D)).toMatchObject({
      copyName: PREVIOUS,
      sourceBackup: "undo",
    });
    expect(copies.rows.get(D)?.sizeBytes).toBeGreaterThan(0);

    await undoBySwap(aRun(), { engine: "postgres", d: D });
    expect(ours()).toEqual([D, PREVIOUS].sort());
    expect(marker(D)).toBe("restored");
    expect(marker(PREVIOUS)).toBe("original");
    expect(copies.rows.size).toBe(1);
  });

  it("restores the previous version as D after D was dropped", async () => {
    value(`DROP DATABASE ${pgQuoteId(D)} WITH (FORCE)`);
    await expect(
      undoBySwap(aRun(), { engine: "postgres", d: D })
    ).resolves.toEqual({
      mode: "restoreAs",
    });
    expect(ours()).toEqual([D]);
    expect(marker(D)).toBe("original");
    expect(copies.rows.size).toBe(0);
  });

  it("carries the previous copy through a rename of D", async () => {
    const renameLive = vi.fn(async () => {});
    await expect(
      renameWithSwapCopy(aRun(), {
        engine: "postgres",
        from: D,
        to: E,
        renameLive,
      })
    ).resolves.toEqual({ carried: E_PREVIOUS });
    expect(renameLive).not.toHaveBeenCalled();
    expect(ours()).toEqual([E, E_PREVIOUS].sort());
    expect(marker(E)).toBe("restored");
    expect(marker(E_PREVIOUS)).toBe("original");
    expect(copies.rows.get(E)).toMatchObject({ copyName: E_PREVIOUS });
    // …and Undo works on the new name.
    await undoBySwap(aRun(), { engine: "postgres", d: E });
    expect(marker(E)).toBe("original");
  });

  it("deletes the previous copy and a leftover retiring copy, keeping D", async () => {
    create(RETIRING, "older");
    const result = await deleteSwapCopy(aRun(), { engine: "postgres", d: D });
    expect(result.dropped).toEqual([PREVIOUS, RETIRING]);
    expect(ours()).toEqual([D]);
    expect(marker(D)).toBe("restored");
    expect(copies.rows.size).toBe(0);
  });

  it("never touches an unrecorded copy", async () => {
    copies.rows.clear();
    await expect(
      deleteSwapCopy(aRun(), { engine: "postgres", d: D })
    ).rejects.toMatchObject({ code: "previousCopyNotFound" });
    await expect(
      undoBySwap(aRun(), { engine: "postgres", d: D })
    ).rejects.toMatchObject({ code: "previousCopyNotFound" });
    expect(ours()).toEqual([D, PREVIOUS].sort());
  });
});
