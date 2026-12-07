import type { Job } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DatabasePreviousCopy,
  EnvironmentWithServers,
} from "@/lib/db/schema";
import { previousCopySource } from "@/lib/db-restore/copies";
import { restoreLocationLockLost } from "@/lib/db-restore/errors";
import { safetyDumpFilename } from "@/lib/db-restore/names";
import { RemoteCommandError } from "@/lib/remote-command-error";

// The safety-dump mechanism of a restore (MySQL/MariaDB, shared PostgreSQL
// bindings): dump D into the backup folder first, restore in place, keep the
// dump as the previous copy and remove the one it replaces.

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
    previousCopyRunSucceeded: vi.fn(async (_runId: string | null) => true),
  };
});
vi.mock("@/lib/db-restore/copies", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db-restore/copies")>()),
  getPreviousCopy: copies.getPreviousCopy,
  setPreviousCopy: copies.setPreviousCopy,
  previousCopyRunSucceeded: copies.previousCopyRunSucceeded,
  deletePreviousCopy: async (
    loc: { serverId: string; dbLocation: string },
    d: string
  ) => {
    copies.rows.delete(copies.key(loc, d));
  },
}));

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
  held: true,
}));
vi.mock("@/lib/db-restore/lock", async (importOriginal) => {
  const withLock = async (
    loc: unknown,
    engine: unknown,
    database: unknown,
    fn: (l: unknown) => Promise<unknown>
  ) => {
    lock.calls.push([loc, engine, database]);
    return await fn({
      held: () => lock.held,
      assertHeld: () => {
        if (!lock.held) throw restoreLocationLockLost(String(database));
      },
    });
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
vi.mock("@/lib/deploy/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/deploy/repository")>()),
  getRunActor: async () => ({ userId: USER, triggeredBy: null }),
}));

const { restoreWithSafetyDump } = await import("@/lib/jobs/restore-dump");
type DumpContext = Parameters<typeof restoreWithSafetyDump>[0];

const USER = "0190a000-0000-7000-8000-0000000000a1";
const RUN = "01a157b8-794f-7f5c-8a72-59f1cdc6808a";
const LOC = { serverId: "s1", dbLocation: "binding:h1" };
const NOW = new Date("2026-12-05T10:20:30Z");
const D = "acme";
const FILE = safetyDumpFilename(D, NOW, "sql.gz");
const OLD = "acme_previous_20261201080000.sql.gz";
const BACKUP = "acme_2026-12-01T01-00-00-000Z.sql.gz";

const FOLDER = "/backups";

function oldRow(
  copyName = OLD,
  mechanism: "dump" | "swap" = "dump",
  copyFolder: string | null = mechanism === "dump" ? FOLDER : null
): DatabasePreviousCopy {
  return {
    id: "old",
    ...LOC,
    database: D,
    mechanism,
    copyName,
    copyFolder,
    sizeBytes: 10,
    sourceBackup: "x.sql.gz",
    runId: null,
    restoredBy: null,
    createdAt: new Date("2026-12-01T08:00:00Z"),
  } as DatabasePreviousCopy;
}

type Fake = {
  events: string[];
  labels: string[];
  logs: string[];
  /** Files in FOLDER, by name. */
  files: Set<string>;
  /** Files in other folders, by path. */
  elsewhere: Set<string>;
  ctx: DumpContext;
};

/**
 * A backup folder and a database simulated from the context's calls; each
 * hook can be overridden to fail.
 */
function fake(
  over: Partial<{
    exists: boolean;
    dump: (file: string) => Promise<void>;
    restore: () => Promise<void>;
    remove: (files: string[]) => Promise<void>;
    elsewhere: string[];
    /** Whether the run that recorded the current copy succeeded. */
    runOk: boolean;
  }> = {}
): Fake {
  const events: string[] = [];
  const labels: string[] = [];
  const logs: string[] = [];
  const files = new Set<string>([BACKUP, OLD]);
  const elsewhere = new Set<string>(over.elsewhere ?? []);
  const ctx: DumpContext = {
    runId: RUN,
    loc: LOC,
    restoredBy: USER,
    folder: FOLDER,
    now: () => NOW,
    log: async (line) => {
      logs.push(line);
    },
    step: async (label, fn) => {
      labels.push(label);
      return await fn();
    },
    assertLockHeld: () => {
      if (!lock.held) throw restoreLocationLockLost(D);
    },
    databaseExists: async () => {
      events.push("exists?");
      return over.exists ?? true;
    },
    copyRunSucceeded: async () => over.runOk ?? true,
    dump: async (file) => {
      events.push(`dump:${file}`);
      if (over.dump) return await over.dump(file);
      files.add(file);
    },
    restoreInPlace: async () => {
      events.push("restore");
      if (over.restore) await over.restore();
    },
    fileBytes: async (file) => (files.has(file) ? 4096 : null),
    fileExists: async (folder, file) =>
      folder === FOLDER ? files.has(file) : elsewhere.has(`${folder}/${file}`),
    removeFiles: async (folder, names) => {
      events.push(
        `remove:${folder === FOLDER ? "" : `${folder}:`}${names.join(",")}`
      );
      if (over.remove) return await over.remove(names);
      for (const n of names) {
        if (folder === FOLDER) files.delete(n);
        else elsewhere.delete(`${folder}/${n}`);
      }
    },
  };
  return { events, labels, logs, files, elsewhere, ctx };
}

const restore = (f: Fake, filename = BACKUP) =>
  restoreWithSafetyDump(f.ctx, { engine: "mysql", d: D, filename });

beforeEach(() => {
  copies.rows.clear();
  copies.getPreviousCopy.mockClear();
  copies.setPreviousCopy.mockClear();
  lock.held = true;
  lock.calls.length = 0;
});

describe("restoreWithSafetyDump", () => {
  it("names the safety file D_previous_<stamp>.sql.gz", () => {
    expect(FILE).toBe("acme_previous_20261205102030.sql.gz");
  });

  it("dumps D first, restores, records the dump and removes the older copy", async () => {
    copies.rows.set(copies.key(LOC, D), oldRow());
    const f = fake();
    await expect(restore(f)).resolves.toEqual({
      safetyFile: FILE,
      replacedCopy: OLD,
    });
    expect(f.events).toEqual([
      "exists?",
      `dump:${FILE}`,
      "restore",
      `remove:${OLD}`,
    ]);
    expect(f.labels).toEqual([
      `Saving the current database as ${FILE}`,
      "Removing older previous copy",
    ]);
    expect(copies.setPreviousCopy).toHaveBeenCalledWith(LOC, D, {
      mechanism: "dump",
      copyName: FILE,
      copyFolder: FOLDER,
      sizeBytes: 4096,
      sourceBackup: BACKUP,
      runId: RUN,
      restoredBy: USER,
    });
    expect([...f.files].sort()).toEqual([BACKUP, FILE].sort());
  });

  it("records the safety dump before the in-place load, so a crash mid-load leaves it recorded", async () => {
    copies.rows.set(copies.key(LOC, D), oldRow());
    const crash = new Error("worker killed mid-load");
    let atLoad: DatabasePreviousCopy | undefined;
    let oldAtLoad = false;
    const f = fake({
      restore: async () => {
        atLoad = copies.rows.get(copies.key(LOC, D));
        oldAtLoad = f.files.has(OLD);
        // The worker dies here: nothing after this line of the run happens.
        throw crash;
      },
    });
    await expect(restore(f)).rejects.toBe(crash);
    // S0 was the recorded previous copy before a single row was loaded.
    expect(atLoad).toMatchObject({
      mechanism: "dump",
      copyName: FILE,
      copyFolder: FOLDER,
      runId: RUN,
    });
    // The older file is only removed after a restore that succeeded.
    expect(oldAtLoad).toBe(true);
    expect(f.files.has(OLD)).toBe(true);
    expect(f.files.has(FILE)).toBe(true);
    expect(copies.setPreviousCopy).toHaveBeenCalledTimes(1);
  });

  it("refuses a re-run of the run that recorded the safety dump, dumping and removing nothing (Ruling 27)", async () => {
    // The first attempt dumped D as S0 and recorded it, then the worker
    // died mid-load: S0 is the only copy of D as it was.
    const s0 = "acme_previous_20261205101500.sql.gz";
    copies.rows.set(copies.key(LOC, D), { ...oldRow(s0), runId: RUN });
    const f = fake();
    f.files.add(s0);
    await expect(restore(f)).rejects.toMatchObject({
      code: "restoreNeedsReview",
      params: { reason: "rerun" },
    });
    expect(f.events).toEqual([]);
    expect(f.files.has(s0)).toBe(true);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
  });

  it("refuses a new restore over a copy whose run did not succeed, leaving it recorded and in place", async () => {
    // A load that failed or was interrupted left D half restored; S0 holds
    // D as it was. Dumping D now and replacing S0 would lose it.
    copies.rows.set(copies.key(LOC, D), { ...oldRow(), runId: "failed-run" });
    const f = fake({ runOk: false });
    await expect(restore(f)).rejects.toMatchObject({
      code: "restoreNeedsReview",
      params: { database: D, artifacts: [OLD], reason: "unfinished" },
    });
    expect(f.events).toEqual(["exists?"]);
    expect(f.files.has(OLD)).toBe(true);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
    expect(copies.rows.get(copies.key(LOC, D))?.copyName).toBe(OLD);
  });

  it("still lets Undo restore the copy a failed run recorded", async () => {
    copies.rows.set(copies.key(LOC, D), { ...oldRow(), runId: "failed-run" });
    const f = fake({ runOk: false });
    await expect(
      restoreWithSafetyDump(f.ctx, {
        engine: "mysql",
        d: D,
        filename: OLD,
        undo: true,
      })
    ).resolves.toEqual({ safetyFile: FILE, replacedCopy: OLD });
    expect(f.events).toEqual([
      "exists?",
      `dump:${FILE}`,
      "restore",
      `remove:${OLD}`,
    ]);
  });

  it("has no older copy to remove on the first restore", async () => {
    const f = fake();
    await expect(restore(f)).resolves.toEqual({
      safetyFile: FILE,
      replacedCopy: null,
    });
    expect(f.labels).toEqual([`Saving the current database as ${FILE}`]);
    expect(f.files.has(OLD)).toBe(true);
  });

  it("does not start the restore when the dump fails, and removes the partial file", async () => {
    copies.rows.set(copies.key(LOC, D), oldRow());
    const boom = new RemoteCommandError(2, "", "mysqldump: Got error: 2013");
    const f = fake({
      dump: async () => {
        throw boom;
      },
    });
    await expect(restore(f)).rejects.toBe(boom);
    expect(f.events).toEqual([
      "exists?",
      `dump:${FILE}`,
      `remove:${FILE}.partial`,
    ]);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
    expect(copies.rows.get(copies.key(LOC, D))?.copyName).toBe(OLD);
    expect(f.files.has(OLD)).toBe(true);
  });

  it("keeps the dump error when removing the partial file fails too", async () => {
    const boom = new Error("dump failed");
    const f = fake({
      dump: async () => {
        throw boom;
      },
      remove: async () => {
        throw new Error("rm failed");
      },
    });
    await expect(restore(f)).rejects.toBe(boom);
    expect(f.events).not.toContain("restore");
  });

  it("keeps and records the dump when the in-place restore fails, keeps the older copy too, and says Undo restores it", async () => {
    copies.rows.set(copies.key(LOC, D), oldRow());
    const boom = new RemoteCommandError(1, "", "ERROR 1064 (42000)");
    const f = fake({
      restore: async () => {
        throw boom;
      },
    });
    await expect(restore(f)).rejects.toBe(boom);
    // D may be half restored: nothing older is removed (Ruling 22).
    expect(f.events).toEqual(["exists?", `dump:${FILE}`, "restore"]);
    expect(f.files.has(OLD)).toBe(true);
    expect(f.logs.join("\n")).toContain(
      `The older previous version ${OLD} in ${FOLDER} was kept`
    );
    expect(copies.rows.get(copies.key(LOC, D))).toMatchObject({
      mechanism: "dump",
      copyName: FILE,
    });
    expect(f.files.has(FILE)).toBe(true);
    expect(f.logs.join("\n")).toContain(
      `The previous version was saved as ${FILE} and can be restored with Undo`
    );
  });

  it("stops before the in-place restore when the lock is lost after the dump, removing its own dump", async () => {
    copies.rows.set(copies.key(LOC, D), oldRow());
    const f = fake({
      dump: async (file) => {
        f.files.add(file);
        lock.held = false;
      },
    });
    await expect(restore(f)).rejects.toMatchObject({
      code: "restoreLocationLockLost",
    });
    expect(f.events).not.toContain("restore");
    expect(f.events.at(-1)).toBe(`remove:${FILE}`);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
    expect(f.files.has(OLD)).toBe(true);
  });

  it("succeeds when the lock is lost after the restore, leaving the older copy", async () => {
    copies.rows.set(copies.key(LOC, D), oldRow());
    const f = fake({
      restore: async () => {
        lock.held = false;
      },
    });
    await expect(restore(f)).resolves.toEqual({
      safetyFile: FILE,
      replacedCopy: OLD,
    });
    expect(f.events.some((e) => e.startsWith("remove:"))).toBe(false);
    expect(f.files.has(OLD)).toBe(true);
    expect(copies.rows.get(copies.key(LOC, D))?.copyName).toBe(FILE);
    expect(f.logs.join("\n")).toMatch(
      /lock was lost.*acme_previous_2026120108/
    );
  });

  it("never removes a replaced copy with the same name as the new one", async () => {
    copies.rows.set(copies.key(LOC, D), oldRow(FILE));
    const f = fake();
    await expect(restore(f)).resolves.toEqual({
      safetyFile: FILE,
      replacedCopy: null,
    });
    expect(f.events.some((e) => e.startsWith("remove:"))).toBe(false);
  });

  it("never removes a replaced row that is not a safety dump", async () => {
    copies.rows.set(copies.key(LOC, D), oldRow("acme__previous", "swap"));
    const f = fake();
    await expect(restore(f)).resolves.toEqual({
      safetyFile: FILE,
      replacedCopy: null,
    });
    expect(f.events.some((e) => e.startsWith("remove:"))).toBe(false);
    expect(f.logs.join("\n")).toContain("acme__previous");
  });

  it("retries the bookkeeping once, then leaves the older copy recorded and in place", async () => {
    copies.rows.set(copies.key(LOC, D), oldRow());
    copies.setPreviousCopy.mockRejectedValueOnce(new Error("db down"));
    copies.setPreviousCopy.mockRejectedValueOnce(new Error("db down"));
    const f = fake();
    await expect(restore(f)).resolves.toEqual({
      safetyFile: FILE,
      replacedCopy: null,
    });
    expect(copies.setPreviousCopy).toHaveBeenCalledTimes(2);
    expect(f.events.some((e) => e.startsWith("remove:"))).toBe(false);
    expect(f.files.has(FILE)).toBe(true);
    const said = f.logs.join("\n");
    expect(said).toContain(`${FILE} in ${FOLDER} is not recorded`);
    expect(said).toContain(`restore ${FILE} from the backup list by hand`);
    expect(said).not.toMatch(/Undo/);
  });

  it("succeeds when the older copy cannot be removed, and says so", async () => {
    copies.rows.set(copies.key(LOC, D), oldRow());
    const f = fake({
      remove: async () => {
        throw new Error("rm: Permission denied");
      },
    });
    await expect(restore(f)).resolves.toEqual({
      safetyFile: FILE,
      replacedCopy: OLD,
    });
    expect(f.logs.join("\n")).toContain(`${OLD} could not be removed`);
  });

  it("restores without a dump when D does not exist, keeping the recorded copy", async () => {
    copies.rows.set(copies.key(LOC, D), oldRow());
    const f = fake({ exists: false });
    await expect(restore(f)).resolves.toEqual({
      safetyFile: null,
      replacedCopy: null,
    });
    expect(f.events).toEqual(["exists?", "restore"]);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
    expect(f.files.has(OLD)).toBe(true);
  });

  it("refuses a restore meant for a new database when D exists (restoreTargetExists), saving and replacing nothing", async () => {
    const f = fake({ exists: true });
    await expect(
      restoreWithSafetyDump(f.ctx, {
        engine: "mysql",
        d: D,
        filename: BACKUP,
        expectAbsent: true,
      })
    ).rejects.toMatchObject({
      code: "restoreTargetExists",
      params: { database: D },
    });
    expect(f.events).toEqual(["exists?"]);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
  });

  it("restores a new database when D is still absent", async () => {
    const f = fake({ exists: false });
    await expect(
      restoreWithSafetyDump(f.ctx, {
        engine: "mysql",
        d: D,
        filename: BACKUP,
        expectAbsent: true,
      })
    ).resolves.toEqual({ safetyFile: null, replacedCopy: null });
    expect(f.events).toEqual(["exists?", "restore"]);
  });

  it("does not restore when the existence check fails", async () => {
    const f = fake();
    f.ctx.databaseExists = async () => {
      throw new Error("Access denied");
    };
    await expect(restore(f)).rejects.toThrow(/Access denied/);
    expect(f.events).toEqual([]);
  });

  it("never deletes a file of the same name when the dump fails: only its .partial", async () => {
    const f = fake({
      dump: async () => {
        throw new Error("dump failed");
      },
    });
    await expect(restore(f)).rejects.toThrow(/dump failed/);
    const removed = f.events.filter((e) => e.startsWith("remove:"));
    expect(removed).toEqual([`remove:${FILE}.partial`]);
  });

  it("refuses with restoreSafetyNameTaken when the safety file already exists", async () => {
    copies.rows.set(copies.key(LOC, D), oldRow(FILE));
    const f = fake();
    f.files.add(FILE);
    await expect(restore(f)).rejects.toMatchObject({
      code: "restoreSafetyNameTaken",
      params: { file: FILE },
    });
    expect(f.events).toEqual(["exists?"]);
    expect(f.files.has(FILE)).toBe(true);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
  });

  it("refuses with restoreSafetyNameTaken when the safety file is the restore source (same-second undo)", async () => {
    const f = fake();
    await expect(restore(f, FILE)).rejects.toMatchObject({
      code: "restoreSafetyNameTaken",
    });
    expect(f.events).toEqual(["exists?"]);
  });

  it("removes the older copy from the folder recorded for it, not the current one", async () => {
    copies.rows.set(copies.key(LOC, D), oldRow(OLD, "dump", "/a"));
    const f = fake({ elsewhere: [`/a/${OLD}`] });
    await expect(restore(f)).resolves.toEqual({
      safetyFile: FILE,
      replacedCopy: OLD,
    });
    expect(f.events.at(-1)).toBe(`remove:/a:${OLD}`);
    expect(f.elsewhere.has(`/a/${OLD}`)).toBe(false);
    // The same name in the current folder is someone else's file.
    expect(f.files.has(OLD)).toBe(true);
    expect(copies.rows.get(copies.key(LOC, D))).toMatchObject({
      copyName: FILE,
      copyFolder: FOLDER,
    });
  });

  it("says not found, never removed, when the older copy is already gone", async () => {
    copies.rows.set(copies.key(LOC, D), oldRow(OLD, "dump", "/a"));
    const f = fake();
    await restore(f);
    expect(f.events.some((e) => e.startsWith("remove:"))).toBe(false);
    expect(f.labels).not.toContain("Removing older previous copy");
    expect(f.logs.join("\n")).toContain(`${OLD} was not found in /a`);
  });

  it("leaves a recorded copy of another database in place", async () => {
    copies.rows.set(
      copies.key(LOC, D),
      oldRow("other_previous_20261201080000.sql.gz")
    );
    const f = fake();
    f.files.add("other_previous_20261201080000.sql.gz");
    await expect(restore(f)).resolves.toMatchObject({ replacedCopy: null });
    expect(f.events.some((e) => e.startsWith("remove:"))).toBe(false);
  });

  it("compares the copy's database as MySQL does, ignoring case", async () => {
    copies.rows.set(
      copies.key(LOC, D),
      oldRow("ACME_previous_20261201080000.sql.gz")
    );
    const f = fake();
    f.files.add("ACME_previous_20261201080000.sql.gz");
    await expect(restore(f)).resolves.toMatchObject({
      replacedCopy: "ACME_previous_20261201080000.sql.gz",
    });
  });

  it("leaves a dump row without a folder in place", async () => {
    copies.rows.set(copies.key(LOC, D), oldRow(OLD, "dump", null));
    const f = fake();
    await expect(restore(f)).resolves.toMatchObject({ replacedCopy: null });
    expect(f.files.has(OLD)).toBe(true);
  });
});

describe("previousCopySource", () => {
  it("gives the recorded folder and file of a dump copy, nothing for a swap copy", () => {
    expect(previousCopySource(oldRow(OLD, "dump", "/a"))).toEqual({
      folder: "/a",
      filename: OLD,
    });
    expect(previousCopySource(oldRow("acme__previous", "swap"))).toBeNull();
    expect(previousCopySource(oldRow(OLD, "dump", null))).toBeNull();
  });
});

// --- through the job ---------------------------------------------------------

const service = (dbType: string, extra = {}) => ({
  role: "db",
  serverId: "s1",
  dbType,
  dbName: D,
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
const MY_ENV = "01a157bd-38bd-7b91-a3f3-c14d8dfffbe1";
const SH_ENV = "01a157bd-38bd-7b91-a3f3-c14d8dfffbe2";
// Same MySQL service as MY_ENV, its own backup folder.
const MY_ENV_B = "01a157bd-38bd-7b91-a3f3-c14d8dfffbe3";
// A shared binding whose database host is gone.
const SH_ORPHAN = "01a157bd-38bd-7b91-a3f3-c14d8dfffbe4";
// A backup path that is not absolute.
const MY_RELATIVE = "01a157bd-38bd-7b91-a3f3-c14d8dfffbe5";
const environments: Record<string, EnvironmentWithServers> = {
  [MY_ENV]: {
    id: MY_ENV,
    name: "mysql",
    services: [service("mysql")],
  } as unknown as EnvironmentWithServers,
  [MY_RELATIVE]: {
    id: MY_RELATIVE,
    name: "mysql-relative",
    services: [service("mysql", { dbBackupPath: "backups" })],
  } as unknown as EnvironmentWithServers,
  [MY_ENV_B]: {
    id: MY_ENV_B,
    name: "mysql-b",
    services: [service("mysql", { dbBackupPath: "/b" })],
  } as unknown as EnvironmentWithServers,
  [SH_ORPHAN]: {
    id: SH_ORPHAN,
    name: "orphan",
    services: [
      service("postgres", {
        dbKind: "shared",
        dbRole: "acme_role",
        databaseHostId: null,
        serviceName: "shared-pg",
      }),
    ],
  } as unknown as EnvironmentWithServers,
  [SH_ENV]: {
    id: SH_ENV,
    name: "shared",
    services: [
      service("postgres", {
        dbKind: "shared",
        dbRole: "acme_role",
        databaseHostId: "h1",
        serviceName: "shared-pg",
      }),
    ],
  } as unknown as EnvironmentWithServers,
};
vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: async (id: string) => environments[id],
}));

const { processJob } = await import("@/lib/jobs/processor");
const job = (name: string, data: Record<string, unknown>) =>
  ({ name, data }) as unknown as Job;

/**
 * A server over SSH; `fail` decides which command throws, `present` lists the
 * paths an existence check finds (by default the recorded old copy).
 */
function server(
  fail: (command: string) => Error | null = () => null,
  present: string[] = [`/backups/${OLD}`]
) {
  const commands: string[] = [];
  ssh.executeRemoteCommand.mockImplementation(
    async (_c: unknown, command: string) => {
      commands.push(command);
      const err = fail(command);
      if (err) throw err;
      if (command.includes("echo present")) {
        return present.some((p) => command.includes(p))
          ? "present\n"
          : "absent\n";
      }
      if (command.includes("information_schema.SCHEMATA")) return "1\n";
      if (command.includes("stat -c %s")) return "4096\n";
      return "";
    }
  );
  return commands;
}

const MY_LOC = { serverId: "s1", dbLocation: "service:acme-db" };
const SH_LOC = { serverId: "s1", dbLocation: "binding:h1" };
const isDump = (c: string) =>
  /mysqldump|pg_dump/.test(c) && /_previous_\d{14}\.sql\.gz/.test(c);

describe("the restore job, MySQL", () => {
  beforeEach(() => {
    ssh.executeRemoteCommand.mockReset();
    progress.failRun.mockClear();
    progress.completeRun.mockClear();
    progress.output.length = 0;
  });

  const run = () =>
    processJob(
      job("db/restore.requested", {
        environmentId: MY_ENV,
        filename: BACKUP,
        runId: RUN,
      })
    );

  it("dumps D into the backup folder before dropping it, under the location lock", async () => {
    copies.rows.set(copies.key(MY_LOC, D), oldRow());
    const commands = server();
    await run();
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
    expect(lock.calls).toEqual([[MY_LOC, "mysql", D]]);
    const dump = commands.findIndex(isDump);
    const drop = commands.findIndex((c) => c.includes("DROP DATABASE"));
    expect(dump).toBeGreaterThanOrEqual(0);
    expect(drop).toBeGreaterThan(dump);
    // The backup pipeline: written to .partial and moved into place.
    expect(commands[dump]).toMatch(
      /\/backups\/acme_previous_\d{14}\.sql\.gz\.partial/
    );
    expect(commands[dump]).toContain("--single-transaction");
    const row = copies.rows.get(copies.key(MY_LOC, D));
    expect(row).toMatchObject({
      mechanism: "dump",
      sizeBytes: 4096,
      sourceBackup: BACKUP,
      runId: RUN,
      restoredBy: USER,
    });
    expect(row?.copyName).toMatch(/^acme_previous_\d{14}\.sql\.gz$/);
    // The older copy goes last, by its recorded name only.
    const rm = commands.filter((c) => /rm -f -- "\$d"/.test(c));
    expect(rm).toHaveLength(1);
    expect(rm[0]).toContain(`'${OLD}'`);
    expect(commands.indexOf(rm[0] ?? "")).toBeGreaterThan(drop);
    expect(progress.output).toContain(
      `Saving the current database as ${row?.copyName}`
    );
    expect(progress.output).toContain("Removing older previous copy");
  });

  it("checks the backup folder has room for the dump", async () => {
    const commands = server();
    await run();
    const df = commands.filter((c) => c.includes("__menara_df_"));
    expect(df.join("\n")).toContain("/backups");
  });

  it("never drops D when the dump fails, failing with the coded disk error", async () => {
    copies.rows.set(copies.key(MY_LOC, D), oldRow());
    const commands = server((c) =>
      isDump(c)
        ? new RemoteCommandError(1, "", "gzip: stdout: No space left on device")
        : null
    );
    await expect(run()).rejects.toThrow();
    expect(commands.some((c) => c.includes("DROP DATABASE"))).toBe(false);
    expect(progress.failRun).toHaveBeenCalledWith(
      RUN,
      expect.objectContaining({ code: "diskFull" }),
      {}
    );
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
    // Only its own partial file is removed.
    const rm = commands.filter((c) => /rm -f -- "\$d"/.test(c));
    expect(rm).toHaveLength(1);
    expect(rm[0]).toMatch(/acme_previous_\d{14}\.sql\.gz\.partial/);
    expect(rm[0]).not.toContain(OLD);
  });

  it("records the dump when the restore fails after dropping D", async () => {
    copies.rows.set(copies.key(MY_LOC, D), oldRow());
    const commands = server((c) =>
      c.includes("gunzip -c") && !isDump(c)
        ? new RemoteCommandError(1, "", "ERROR 1064 (42000) at line 3")
        : null
    );
    await expect(run()).rejects.toThrow(/1064/);
    const row = copies.rows.get(copies.key(MY_LOC, D));
    expect(row?.mechanism).toBe("dump");
    expect(row?.copyName).toMatch(/^acme_previous_\d{14}\.sql\.gz$/);
    // The older copy stays when the restore failed (Ruling 22).
    expect(
      commands.some((c) => /rm -f -- "\$d"/.test(c) && c.includes(OLD))
    ).toBe(false);
    expect(progress.output.join("\n")).toContain(
      `The previous version was saved as ${row?.copyName} and can be restored with Undo`
    );
    expect(progress.failRun).toHaveBeenCalled();
  });

  it("fails a backup path that is not absolute with the coded unsafeBackupFolder, before any dump", async () => {
    const commands = server();
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: MY_RELATIVE,
          filename: BACKUP,
          runId: RUN,
        })
      )
    ).rejects.toMatchObject({ code: "unsafeBackupFolder" });
    expect(progress.failRun).toHaveBeenCalledWith(
      RUN,
      expect.objectContaining({ code: "unsafeBackupFolder" }),
      expect.anything()
    );
    expect(commands.some(isDump)).toBe(false);
    expect(commands.some((c) => c.includes("DROP DATABASE"))).toBe(false);
  });

  it("refuses over a copy a failed run recorded, before any dump or drop", async () => {
    copies.rows.set(copies.key(MY_LOC, D), {
      ...oldRow(),
      runId: "failed-run",
    });
    copies.previousCopyRunSucceeded.mockResolvedValueOnce(false);
    const commands = server();
    await expect(run()).rejects.toMatchObject({
      code: "restoreNeedsReview",
      params: { reason: "unfinished", artifacts: [OLD] },
    });
    expect(copies.previousCopyRunSucceeded).toHaveBeenCalledWith("failed-run");
    expect(commands.some(isDump)).toBe(false);
    expect(commands.some((c) => c.includes("DROP DATABASE"))).toBe(false);
  });

  it("refuses a restore meant for a new database once D exists, before any dump or drop", async () => {
    const commands = server();
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: MY_ENV,
          filename: BACKUP,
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
    expect(commands.some(isDump)).toBe(false);
    expect(commands.some((c) => c.includes("DROP DATABASE"))).toBe(false);
  });

  it("restores a missing D without a dump", async () => {
    const commands = server();
    ssh.executeRemoteCommand.mockImplementation(
      async (_c: unknown, command: string) => {
        commands.push(command);
        if (command.includes("information_schema.SCHEMATA")) return "0\n";
        return "";
      }
    );
    await run();
    expect(commands.some(isDump)).toBe(false);
    expect(commands.some((c) => c.includes("DROP DATABASE"))).toBe(true);
    expect(copies.setPreviousCopy).not.toHaveBeenCalled();
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
  });
});

describe("the restore job, recorded folders", () => {
  beforeEach(() => {
    ssh.executeRemoteCommand.mockReset();
    progress.failRun.mockClear();
    progress.completeRun.mockClear();
    progress.output.length = 0;
  });

  const rmOf = (commands: string[]) =>
    commands.filter((c) => /rm -f -- "\$d"/.test(c));

  it("removes the older copy from the folder another environment of the same service wrote it to", async () => {
    copies.rows.set(copies.key(MY_LOC, D), oldRow(OLD, "dump", "/a"));
    const commands = server(() => null, [`/a/${OLD}`]);
    await processJob(
      job("db/restore.requested", {
        environmentId: MY_ENV_B,
        filename: BACKUP,
        runId: RUN,
      })
    );
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
    const rm = rmOf(commands);
    expect(rm).toHaveLength(1);
    expect(rm[0]).toContain("/a");
    expect(rm[0]).toContain(OLD);
    expect(rm[0]).not.toContain("/b");
    expect(copies.rows.get(copies.key(MY_LOC, D))).toMatchObject({
      copyFolder: "/b",
    });
  });

  it("removes the older copy from its old folder after the backup path changed", async () => {
    copies.rows.set(copies.key(MY_LOC, D), oldRow(OLD, "dump", "/srv/old"));
    const commands = server(() => null, [`/srv/old/${OLD}`]);
    await processJob(
      job("db/restore.requested", {
        environmentId: MY_ENV,
        filename: BACKUP,
        runId: RUN,
      })
    );
    const rm = rmOf(commands);
    expect(rm).toHaveLength(1);
    expect(rm[0]).toContain("/srv/old");
    expect(rm[0]).not.toContain("/backups");
  });

  it("fails a shared binding without a database host with restoreLocationUnknown", async () => {
    const commands = server();
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: SH_ORPHAN,
          filename: BACKUP,
          runId: RUN,
        })
      )
    ).rejects.toMatchObject({ code: "restoreLocationUnknown" });
    expect(progress.failRun).toHaveBeenCalledWith(
      RUN,
      expect.objectContaining({ code: "restoreLocationUnknown" }),
      {}
    );
    expect(commands.some(isDump)).toBe(false);
    expect(commands.some((c) => c.includes("DROP OWNED"))).toBe(false);
  });
});

describe("the restore job, shared PostgreSQL binding", () => {
  beforeEach(() => {
    ssh.executeRemoteCommand.mockReset();
    progress.failRun.mockClear();
    progress.completeRun.mockClear();
    progress.output.length = 0;
  });

  it("dumps as the binding role before the in-place restore, never as postgres", async () => {
    const commands = server();
    await processJob(
      job("db/restore.requested", {
        environmentId: SH_ENV,
        filename: BACKUP,
        runId: RUN,
      })
    );
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
    expect(lock.calls).toEqual([[SH_LOC, "postgres", D]]);
    const dump = commands.findIndex(isDump);
    const load = commands.findIndex((c) =>
      c.includes("DROP OWNED BY CURRENT_USER")
    );
    expect(dump).toBeGreaterThanOrEqual(0);
    expect(load).toBeGreaterThan(dump);
    expect(commands[dump]).toMatch(/pg_dump -U '\\''acme_role'\\''/);
    for (const c of commands) expect(c).not.toContain("-U postgres");
    expect(copies.rows.get(copies.key(SH_LOC, D))).toMatchObject({
      mechanism: "dump",
    });
  });
});

// --- Undo of a safety dump: a restore of the recorded file -------------------

describe("the restore job, Undo of a safety dump (sourceFolder)", () => {
  beforeEach(() => {
    ssh.executeRemoteCommand.mockReset();
    progress.failRun.mockClear();
    progress.completeRun.mockClear();
    progress.output.length = 0;
    copies.rows.clear();
  });

  const SOURCE_FOLDER = "/srv/old-backups";
  const undo = (sourceFolder = SOURCE_FOLDER, filename = OLD) =>
    processJob(
      job("db/restore.requested", {
        environmentId: MY_ENV,
        filename,
        sourceFolder,
        runId: RUN,
      })
    );

  it("restores the recorded file from its recorded folder, saving the current state first", async () => {
    copies.rows.set(copies.key(MY_LOC, D), oldRow(OLD, "dump", SOURCE_FOLDER));
    const commands = server(() => null, [`${SOURCE_FOLDER}/${OLD}`]);
    await undo();
    expect(progress.completeRun).toHaveBeenCalledWith(RUN);
    const dump = commands.findIndex(isDump);
    const load = commands.findIndex(
      (c) => c.includes(`${SOURCE_FOLDER}/${OLD}`) && /gunzip|zcat/.test(c)
    );
    expect(dump).toBeGreaterThanOrEqual(0);
    expect(load).toBeGreaterThan(dump);
    // The new safety dump went to the environment's folder and is the
    // previous copy now; the file that was restored is removed from its own
    // folder after the restore succeeded (one copy, Ruling 24).
    expect(commands[dump]).toContain("/backups/acme_previous_");
    const row = copies.rows.get(copies.key(MY_LOC, D));
    expect(row?.copyFolder).toBe("/backups");
    expect(row?.copyName).not.toBe(OLD);
    const rm = commands.filter((c) => /rm -f -- "\$d"/.test(c));
    expect(rm).toHaveLength(1);
    expect(rm[0]).toContain(SOURCE_FOLDER);
    expect(rm[0]).toContain(OLD);
    expect(commands.indexOf(rm[0] ?? "")).toBeGreaterThan(load);
  });

  it("keeps the file it was restoring from when the Undo's restore fails, recording the new dump", async () => {
    copies.rows.set(copies.key(MY_LOC, D), oldRow(OLD, "dump", SOURCE_FOLDER));
    const commands = server(
      (c) =>
        c.includes(`${SOURCE_FOLDER}/${OLD}`) && /gunzip -c/.test(c)
          ? new RemoteCommandError(1, "", "ERROR 1064 (42000) at line 3")
          : null,
      [`${SOURCE_FOLDER}/${OLD}`]
    );
    await expect(undo()).rejects.toThrow(/1064/);
    // S0 is still there: no command removed it.
    expect(
      commands.some((c) => /rm -f -- "\$d"/.test(c) && c.includes(OLD))
    ).toBe(false);
    // S1, the state before the Undo, is the recorded previous copy.
    const row = copies.rows.get(copies.key(MY_LOC, D));
    expect(row?.copyName).toMatch(/^acme_previous_\d{14}\.sql\.gz$/);
    expect(row?.copyName).not.toBe(OLD);
    expect(row?.copyFolder).toBe("/backups");
    expect(progress.output.join("\n")).toContain(
      `The older previous version ${OLD} in ${SOURCE_FOLDER} was kept`
    );
  });

  it("refuses a re-run of the Undo that recorded the current copy (restoreNeedsReview), touching nothing", async () => {
    // The first attempt dumped S1 and recorded it, then the worker died:
    // the record now names this run's own dump, not the Undo's source.
    copies.rows.set(copies.key(MY_LOC, D), {
      ...oldRow("acme_previous_20261205101500.sql.gz", "dump", "/backups"),
      runId: RUN,
    });
    const commands = server(() => null, [`${SOURCE_FOLDER}/${OLD}`]);
    await expect(undo()).rejects.toMatchObject({
      code: "restoreNeedsReview",
      params: { reason: "rerun" },
    });
    expect(commands.some(isDump)).toBe(false);
    expect(commands.some((c) => /rm -f/.test(c))).toBe(false);
    expect(commands.some((c) => c.includes("DROP DATABASE"))).toBe(false);
  });

  it("refuses a folder or file the record does not name (previousCopyNotFound), touching nothing", async () => {
    copies.rows.set(copies.key(MY_LOC, D), oldRow(OLD, "dump", SOURCE_FOLDER));
    const commands = server(() => null, [`/elsewhere/${OLD}`]);
    await expect(undo("/elsewhere")).rejects.toMatchObject({
      code: "previousCopyNotFound",
    });
    expect(commands.some(isDump)).toBe(false);
    expect(commands.some((c) => c.includes("DROP DATABASE"))).toBe(false);
  });

  it("removes the record of a file that is gone (previousCopyStale), touching nothing", async () => {
    copies.rows.set(copies.key(MY_LOC, D), oldRow(OLD, "dump", SOURCE_FOLDER));
    const commands = server(() => null, []);
    await expect(undo()).rejects.toMatchObject({ code: "previousCopyStale" });
    expect(copies.rows.size).toBe(0);
    expect(commands.some(isDump)).toBe(false);
    expect(commands.some((c) => c.includes("DROP DATABASE"))).toBe(false);
  });

  it("refuses a folder that is not absolute before any command", async () => {
    const commands = server();
    await expect(undo("relative/folder")).rejects.toThrow(
      /not a folder Menara restores from/
    );
    expect(commands).toEqual([]);
  });
});
