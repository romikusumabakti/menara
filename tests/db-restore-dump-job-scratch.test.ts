import { spawnSync } from "node:child_process";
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
import { deleteBackupsCommand, parseBackupListing } from "@/lib/backup-listing";
import type { DatabasePreviousCopy } from "@/lib/db/schema";
import {
  dbBackupExtensionPattern,
  pgQuoteId,
  pgSharedBackupPipeline,
  pgSharedRestorePipeline,
} from "@/lib/jobs/commands";
import { RemoteCommandError } from "@/lib/remote-command-error";

// restoreWithSafetyDump for a shared PostgreSQL binding against a real
// Postgres: the local menara-postgres container only. The dump and the
// in-place restore are the job's own command strings (pgSharedBackupPipeline,
// pgSharedRestorePipeline, deleteBackupsCommand), run as the job runs them
// on a database host — the inner shell under `bash -c` — here through
// `podman exec`, as a role without CREATEDB. Only the bookkeeping is in
// memory. Creates and drops acme_dumpjob_test* databases and roles only.
//
//   SAFE_RESTORE_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/db-restore-dump-job-scratch.test.ts
const enabled = process.env.SAFE_RESTORE_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const D = "acme_dumpjob_test";
const ROLE = `${D}_role`;
const DIR = `/tmp/${D}`;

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

const { restoreWithSafetyDump } = await import("@/lib/jobs/restore-dump");
type DumpContext = Parameters<typeof restoreWithSafetyDump>[0];

function sh(inner: string) {
  return spawnSync("podman", ["exec", CONTAINER, "bash", "-c", inner], {
    encoding: "utf8",
  });
}

function run(inner: string): string {
  const r = sh(inner);
  if (r.status !== 0)
    throw new RemoteCommandError(r.status, r.stdout, r.stderr);
  return r.stdout;
}

function value(sql: string, db = "postgres", user = "postgres"): string {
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
      user,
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

const marker = () => value("select v from marker", D, ROLE);
const setMarker = (v: string) => value(`update marker set v = '${v}'`, D, ROLE);
const files = () =>
  parseBackupListing(
    run(`ls -1 ${DIR} | while read f; do printf '%s\\t1\\t1\\n' "$f"; done`),
    dbBackupExtensionPattern("postgres")
  )
    .map((f) => f.name)
    .sort();

const output: string[] = [];
let clock = new Date("2026-12-05T10:00:00Z");
let source = "";

// Each call is its own run: a run that already recorded the copy is
// refused as a redelivery (Ruling 27).
const context = (over: Partial<DumpContext> = {}): DumpContext => ({
  runId: randomUUID(),
  loc: { serverId: "s1", dbLocation: "binding:h1" },
  restoredBy: null,
  folder: DIR,
  now: () => clock,
  assertLockHeld: () => {},
  log: async (line) => {
    output.push(line);
  },
  step: async (label, fn) => {
    output.push(label);
    return await fn();
  },
  databaseExists: async () => true,
  // Each restore here follows a successful one.
  copyRunSucceeded: async () => true,
  dump: async (file) => {
    run(`mkdir -p ${DIR}`);
    run(pgSharedBackupPipeline(D, ROLE, `${DIR}/${file}`, true));
  },
  restoreInPlace: async () => {
    run(pgSharedRestorePipeline(D, ROLE, `${DIR}/${source}`, true));
  },
  fileBytes: async (file) => {
    const n = Number(run(`stat -c %s -- ${DIR}/${file}`).trim());
    return Number.isSafeInteger(n) ? n : null;
  },
  fileExists: async (folder, file) =>
    run(
      `if [ -e '${folder}/${file}' ]; then echo present; else echo absent; fi`
    ).includes("present"),
  removeFiles: async (folder, names) => {
    const left = new Set(
      parseBackupListing(
        run(deleteBackupsCommand(folder, names)),
        dbBackupExtensionPattern("postgres")
      ).map((f) => f.name)
    );
    const still = names.filter((n) => left.has(n));
    if (still.length > 0) throw new Error(`${still.join(", ")} still there`);
  },
  ...over,
});

function cleanup(): void {
  value(`DROP DATABASE IF EXISTS ${pgQuoteId(D)} WITH (FORCE)`);
  value(`DROP ROLE IF EXISTS ${pgQuoteId(ROLE)}`);
  sh(`rm -rf ${DIR}`);
}

describe.skipIf(!enabled)("restoreWithSafetyDump on a shared binding", () => {
  beforeAll(() => {
    cleanup();
    // As provisioning creates a binding: a login role without CREATEDB that
    // owns its database.
    value(`CREATE ROLE ${pgQuoteId(ROLE)} LOGIN NOCREATEDB NOSUPERUSER`);
    value(`CREATE DATABASE ${pgQuoteId(D)} OWNER ${pgQuoteId(ROLE)}`);
    value(
      "CREATE TABLE marker (v text); INSERT INTO marker VALUES ('backup')",
      D,
      ROLE
    );
    run(`mkdir -p ${DIR}`);
    run(
      pgSharedBackupPipeline(
        D,
        ROLE,
        `${DIR}/${D}_2026-12-01T00-00-00-000Z.sql.gz`,
        true
      )
    );
    // A backup cut short: gunzip -t refuses it before D is touched.
    run(
      `head -c 40 ${DIR}/${D}_2026-12-01T00-00-00-000Z.sql.gz > ${DIR}/${D}_2026-12-02T00-00-00-000Z.sql.gz`
    );
    setMarker("live");
  });
  afterAll(() => {
    cleanup();
  });
  beforeEach(() => {
    output.length = 0;
  });

  it("saves D as a safety dump, restores the backup and records the dump", async () => {
    clock = new Date("2026-12-05T10:00:00Z");
    source = `${D}_2026-12-01T00-00-00-000Z.sql.gz`;
    const result = await restoreWithSafetyDump(context(), {
      engine: "postgres",
      d: D,
      filename: source,
    });
    const first = `${D}_previous_20261205100000.sql.gz`;
    expect(result).toEqual({ safetyFile: first, replacedCopy: null });
    expect(marker()).toBe("backup");
    expect(copies.rows.get(D)).toMatchObject({
      mechanism: "dump",
      copyName: first,
    });
    expect(Number(copies.rows.get(D)?.sizeBytes)).toBeGreaterThan(0);
    expect(files()).toContain(first);
    // No partial file left behind.
    expect(run(`ls -1 ${DIR}`)).not.toContain(".partial");
  });

  it("undo is a restore of the safety dump, which keeps the current state as the next copy", async () => {
    clock = new Date("2026-12-05T11:00:00Z");
    const first = `${D}_previous_20261205100000.sql.gz`;
    const second = `${D}_previous_20261205110000.sql.gz`;
    source = first;
    const result = await restoreWithSafetyDump(context(), {
      engine: "postgres",
      d: D,
      filename: first,
    });
    // The file it restored goes once the restore succeeded (Ruling 24).
    expect(result).toEqual({ safetyFile: second, replacedCopy: first });
    expect(marker()).toBe("live");
    expect(files()).toContain(second);
    expect(files()).not.toContain(first);
    expect(copies.rows.get(D)?.copyName).toBe(second);
    expect(output).toContain("Removing older previous copy");
  });

  it("keeps D and records the new dump when the restore fails; the old dump stays too", async () => {
    clock = new Date("2026-12-05T12:00:00Z");
    const second = `${D}_previous_20261205110000.sql.gz`;
    const third = `${D}_previous_20261205120000.sql.gz`;
    source = `${D}_2026-12-02T00-00-00-000Z.sql.gz`;
    await expect(
      restoreWithSafetyDump(context(), {
        engine: "postgres",
        d: D,
        filename: source,
      })
    ).rejects.toBeInstanceOf(RemoteCommandError);
    // The shared restore is one transaction: D is unchanged.
    expect(marker()).toBe("live");
    expect(copies.rows.get(D)?.copyName).toBe(third);
    expect(files()).toContain(third);
    expect(files()).toContain(second);
    expect(output.join("\n")).toContain(
      `The previous version was saved as ${third} and can be restored with Undo`
    );
  });

  it("does not restore when the dump fails, and leaves no partial file", async () => {
    clock = new Date("2026-12-05T13:00:00Z");
    const before = copies.rows.get(D);
    const listed = files();
    source = `${D}_2026-12-01T00-00-00-000Z.sql.gz`;
    // The role cannot read a table it does not own: pg_dump fails.
    value("CREATE TABLE IF NOT EXISTS secret (v text)", D);
    try {
      await expect(
        restoreWithSafetyDump(context(), {
          engine: "postgres",
          d: D,
          filename: source,
        })
      ).rejects.toBeInstanceOf(RemoteCommandError);
    } finally {
      value("DROP TABLE secret", D);
    }
    expect(marker()).toBe("live");
    expect(copies.rows.get(D)).toBe(before);
    expect(files()).toEqual(listed);
    expect(run(`ls -1 ${DIR}`)).not.toContain(".partial");
  });

  it("refuses a safety name already taken, leaving that file as it was", async () => {
    clock = new Date("2026-12-05T14:00:00Z");
    const taken = `${D}_previous_20261205140000.sql.gz`;
    run(`printf 'keep me' > ${DIR}/${taken}`);
    const before = copies.rows.get(D);
    source = `${D}_2026-12-01T00-00-00-000Z.sql.gz`;
    await expect(
      restoreWithSafetyDump(context(), {
        engine: "postgres",
        d: D,
        filename: source,
      })
    ).rejects.toMatchObject({ code: "restoreSafetyNameTaken" });
    expect(run(`cat ${DIR}/${taken}`)).toBe("keep me");
    expect(marker()).toBe("live");
    expect(copies.rows.get(D)).toBe(before);
  });
});
