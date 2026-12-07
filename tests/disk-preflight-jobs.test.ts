import type { Job } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvironmentWithServers } from "@/lib/db/schema";
import { GiB } from "@/lib/disk/status";

// Backups, restores and legacy mock time check free disk space on the server
// they write to before doing any work; a short disk fails the run with the
// diskFull code, a measurement that fails lets the job proceed.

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

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [{ name: "ACME DB 1" }] }),
      }),
    }),
  },
}));

const diskRepo = vi.hoisted(() => ({
  listSweepServers: vi.fn(async () => []),
  backupFoldersOn: vi.fn(async () => []),
  updateServerDisk: vi.fn(
    async (_id: string, _update: (stored: null) => unknown) => null
  ),
}));
vi.mock("@/lib/disk/monitor-repository", () => diskRepo);

const copies = vi.hoisted(() => ({
  getPreviousCopy: vi.fn(async (): Promise<unknown> => null),
  setPreviousCopy: vi.fn(async () => null),
}));
vi.mock("@/lib/db-restore/copies", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db-restore/copies")>()),
  ...copies,
}));
vi.mock("@/lib/deploy/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/deploy/repository")>()),
  getRunActor: async () => null,
}));

vi.mock("@/lib/db-restore/lock", async (importOriginal) => {
  const withLock = async (
    _loc: unknown,
    _engine: unknown,
    _database: unknown,
    fn: (lock: unknown) => Promise<unknown>
  ) => await fn({ held: () => true, assertHeld: () => {} });
  return {
    ...(await importOriginal<typeof import("@/lib/db-restore/lock")>()),
    withDatabaseLocationLock: withLock,
    withWorkerLocationLock: withLock,
  };
});

const queue = vi.hoisted(() => ({
  runExclusive: vi.fn(
    async (_key: string, _ttlMs: number, fn: () => Promise<void>) => {
      await fn();
      return true;
    }
  ),
}));
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  ...queue,
}));

const db = (serverId: string, host: string, dbType = "postgres") => ({
  role: "db",
  serverId,
  dbType,
  dbName: "acme",
  dbRole: null,
  dbKind: null,
  dbPassword: "pw",
  dbBackupPath: "/backups",
  serviceType: "docker",
  serviceName: "acme-db",
  server: { id: serverId, host, username: "ops", password: "pw" },
});
const backend = {
  role: "backend",
  serverId: "s3",
  serviceType: "systemd",
  serviceName: "acme-backend",
  server: { id: "s3", host: "192.0.2.30", username: "ops", password: "pw" },
};
const PG = "01a157bd-38bd-7b91-a3f3-c14d8dfffbd1";
const SOURCE = "01a157bd-38bd-7b91-a3f3-c14d8dfffbd2";
const MSSQL = "01a157bd-38bd-7b91-a3f3-c14d8dfffbd3";
const environments: Record<string, EnvironmentWithServers> = {
  [PG]: {
    id: PG,
    name: "sandbox",
    services: [db("s1", "192.0.2.10"), backend],
  } as unknown as EnvironmentWithServers,
  [SOURCE]: {
    id: SOURCE,
    name: "legacy",
    services: [db("s2", "192.0.2.20")],
  } as unknown as EnvironmentWithServers,
  [MSSQL]: {
    id: MSSQL,
    name: "mssql",
    services: [db("s4", "192.0.2.40", "mssql"), backend],
  } as unknown as EnvironmentWithServers,
};
vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: async (id: string) => environments[id],
}));

const proxmoxSync = vi.hoisted(() => ({ syncAll: vi.fn(async () => []) }));
vi.mock("@/lib/proxmox/sync", () => proxmoxSync);

const { processJob } = await import("@/lib/jobs/processor");
const runId = "01a157b8-794f-7f5c-8a72-59f1cdc6808a";
const job = (name: string, data: Record<string, unknown>) =>
  ({ name, data }) as unknown as Job;

const HEADER =
  "Filesystem        1-blocks        Used   Available Capacity Mounted on";
const dfRow = (free: number, mount = "/") =>
  `/dev/sda1 ${100 * GiB} ${100 * GiB - free} ${free} 50% ${mount}`;

type Reply = {
  free?: number[];
  dfFails?: boolean;
  dbSize?: string;
  dataDir?: string;
  fileSize?: string;
};
let replies: Reply = {};
let commands: { host: string; command: string }[] = [];

function route(creds: { host: string }, command: string): string {
  commands.push({ host: creds.host, command });
  if (command.includes("__menara_df_")) {
    if (replies.dfFails) throw new Error("df: connection reset");
    const free = replies.free ?? [];
    const count = (command.match(/echo __menara_df_/g) ?? []).length;
    return Array.from(
      { length: count },
      (_, i) =>
        `__menara_df_${i}__\n${HEADER}\n${dfRow(free[i] ?? free.at(-1) ?? 100 * GiB)}`
    ).join("\n");
  }
  if (command.includes("pg_database_size") || command.includes("FILEPROPERTY"))
    return replies.dbSize ?? "";
  if (
    command.includes("data_directory") ||
    command.includes("InstanceDefaultDataPath")
  )
    return replies.dataDir ?? "";
  if (command.includes("stat -c %s")) return replies.fileSize ?? "";
  return "";
}

const dfCommands = () =>
  commands.filter((c) => c.command.includes("__menara_df_"));
const output = () =>
  progress.appendRunOutput.mock.calls.map((c) => (c as unknown[])[1] as string);
const failure = () =>
  (progress.failRun.mock.calls[0] as unknown[] | undefined)?.[1];

beforeEach(() => {
  vi.clearAllMocks();
  copies.getPreviousCopy.mockResolvedValue(null);
  replies = {};
  commands = [];
  ssh.executeRemoteCommand.mockImplementation(async (creds, command) =>
    route(creds, command)
  );
});

describe("backup preflight", () => {
  it("refuses with diskFull when the backup folder has less than the estimate", async () => {
    // 10 GiB database, gzip dump → needs 3 GiB; 2 GiB free.
    replies = { dbSize: String(10 * GiB), free: [2 * GiB] };
    await expect(
      processJob(job("db/backup.requested", { environmentId: PG, runId }))
    ).rejects.toThrow(/full/);
    expect(failure()).toMatchObject({
      code: "diskFull",
      params: {
        server: "ACME DB 1",
        host: "192.0.2.10",
        path: "/backups",
        freeBytes: 2 * GiB,
        neededBytes: Math.ceil(10 * GiB * 0.3),
      },
    });
    // Nothing ran after the check: no mkdir, no dump.
    expect(commands.some((c) => c.command.includes("mkdir"))).toBe(false);
    expect(commands.some((c) => c.command.includes("pg_dump"))).toBe(false);
  });

  it("allows the backup when the folder has enough room", async () => {
    replies = { dbSize: String(10 * GiB), free: [4 * GiB] };
    await processJob(job("db/backup.requested", { environmentId: PG, runId }));
    expect(progress.completeRun).toHaveBeenCalledWith(runId);
    expect(dfCommands()[0]?.command).toContain("docker exec 'acme-db'");
    expect(commands.some((c) => c.command.includes("pg_dump"))).toBe(true);
  });

  it("stores the measured mount on the DB server", async () => {
    replies = { dbSize: String(10 * GiB), free: [4 * GiB] };
    await processJob(job("db/backup.requested", { environmentId: PG, runId }));
    expect(diskRepo.updateServerDisk).toHaveBeenCalledWith(
      "s1",
      expect.any(Function)
    );
    const update = diskRepo.updateServerDisk.mock.calls[0]?.[1] as (
      stored: null
    ) => { mounts: { mount: string; paths: string[] }[] };
    expect(update).toBeTypeOf("function");
    expect(update(null).mounts).toEqual([
      expect.objectContaining({ mount: "acme-db:/", paths: ["/backups"] }),
    ]);
  });

  it("proceeds when storing the measurement fails", async () => {
    replies = { dbSize: String(10 * GiB), free: [4 * GiB] };
    diskRepo.updateServerDisk.mockRejectedValueOnce(new Error("db down"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await processJob(job("db/backup.requested", { environmentId: PG, runId }));
    expect(progress.completeRun).toHaveBeenCalledWith(runId);
    error.mockRestore();
  });

  it("needs 1 GiB when the size query fails", async () => {
    replies = { free: [0.5 * GiB] };
    await expect(
      processJob(job("db/backup.requested", { environmentId: PG, runId }))
    ).rejects.toThrow();
    expect(failure()).toMatchObject({
      code: "diskFull",
      params: { neededBytes: GiB },
    });
  });

  it("proceeds and logs when df fails", async () => {
    replies = { dfFails: true };
    await processJob(job("db/backup.requested", { environmentId: PG, runId }));
    expect(progress.completeRun).toHaveBeenCalledWith(runId);
    expect(
      output().some((l) => /Could not check free disk space/.test(l))
    ).toBe(true);
  });
});

describe("restore preflight", () => {
  it("needs 3x a .gz file in the data directory", async () => {
    replies = {
      fileSize: String(2 * GiB),
      dataDir: "/var/lib/postgresql/data",
      free: [5 * GiB],
    };
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: PG,
          filename: "acme.sql.gz",
          runId,
        })
      )
    ).rejects.toThrow();
    expect(failure()).toMatchObject({
      code: "diskFull",
      params: {
        path: "/var/lib/postgresql/data",
        freeBytes: 5 * GiB,
        neededBytes: 6 * GiB,
      },
    });
    expect(commands.some((c) => c.command.includes("DROP DATABASE"))).toBe(
      false
    );
  });

  it("needs 1.2x a .bak file, so the same room is enough", async () => {
    replies = {
      fileSize: String(2 * GiB),
      dataDir: "/var/opt/mssql/data/",
      free: [5 * GiB],
    };
    // The restore itself fails later on the mocked file list; the preflight
    // must not be what fails it.
    await processJob(
      job("db/restore.requested", {
        environmentId: MSSQL,
        filename: "acme.bak",
        runId,
      })
    ).catch(() => {});
    expect(
      output().some((l) => l.startsWith("✓ /var/opt/mssql/data/: 5.0 GiB free"))
    ).toBe(true);
    // Past the check: the restore read the backup's file list.
    expect(
      commands.some((c) => c.command.includes("RESTORE FILELISTONLY"))
    ).toBe(true);
    expect(JSON.stringify(failure() ?? null)).not.toContain("diskFull");
  });

  it("refuses a 30 GiB .bak over an existing 30 GiB database with 20 GiB free", async () => {
    // The live database stays until the swap: nothing is subtracted.
    replies = {
      fileSize: String(30 * GiB),
      dbSize: String(30 * GiB),
      dataDir: "/var/opt/mssql/data/",
      free: [20 * GiB],
    };
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: MSSQL,
          filename: "acme.bak",
          runId,
        })
      )
    ).rejects.toThrow();
    expect(failure()).toMatchObject({
      code: "diskFull",
      params: { neededBytes: Math.ceil(30 * GiB * 1.2) },
    });
    expect(JSON.stringify(failure())).not.toContain("previousCopyBytes");
  });

  it("names the size of the previous copy when one exists", async () => {
    copies.getPreviousCopy.mockResolvedValue({
      mechanism: "swap",
      copyName: "acme__previous",
      sizeBytes: 7 * GiB,
    });
    replies = {
      fileSize: String(30 * GiB),
      dataDir: "/var/opt/mssql/data/",
      free: [20 * GiB],
    };
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: MSSQL,
          filename: "acme.bak",
          runId,
        })
      )
    ).rejects.toThrow();
    expect(failure()).toMatchObject({
      code: "diskFull",
      params: {
        path: "/var/opt/mssql/data/",
        previousCopyBytes: 7 * GiB,
      },
    });
    expect(copies.getPreviousCopy).toHaveBeenCalledWith(
      { serverId: "s4", dbLocation: "service:acme-db" },
      "acme"
    );
  });

  it("refuses the same .bak when there is no database to replace", async () => {
    replies = {
      fileSize: String(30 * GiB),
      dataDir: "/var/opt/mssql/data/",
      free: [20 * GiB],
    };
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: MSSQL,
          filename: "acme.bak",
          runId,
        })
      )
    ).rejects.toThrow();
    expect(failure()).toMatchObject({
      code: "diskFull",
      params: { neededBytes: Math.ceil(30 * GiB * 1.2) },
    });
    expect(
      commands.some((c) => c.command.includes("RESTORE FILELISTONLY"))
    ).toBe(false);
  });

  it("checks the target backup folder for a cross-environment transfer", async () => {
    replies = {
      fileSize: String(3 * GiB),
      dataDir: "/var/lib/postgresql/data",
      // data dir has plenty, the backup folder only 3.5 GiB (needs 4 GiB)
      free: [50 * GiB, 3.5 * GiB],
    };
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: PG,
          sourceEnvironmentId: SOURCE,
          filename: "acme.sql",
          runId,
        })
      )
    ).rejects.toThrow();
    // The file size is read on the source server.
    expect(commands.find((c) => c.command.includes("stat -c %s"))?.host).toBe(
      "192.0.2.20"
    );
    expect(failure()).toMatchObject({
      code: "diskFull",
      params: { path: "/backups", neededBytes: 4 * GiB },
    });
    expect(ssh.downloadRemoteFile).not.toHaveBeenCalled();
  });

  it("proceeds when nothing can be measured", async () => {
    replies = { dfFails: true };
    await processJob(
      job("db/restore.requested", {
        environmentId: PG,
        filename: "acme.sql.gz",
        runId,
      })
    );
    expect(progress.completeRun).toHaveBeenCalledWith(runId);
  });
});

describe("legacy mock time preflight", () => {
  it("refuses before touching the clock when the backend's / is short", async () => {
    replies = { free: [0.5 * GiB] };
    await expect(
      processJob(
        job("environment/mock-time.legacy", {
          environmentId: PG,
          mockedAt: "2027-01-01T00:00:00.000Z",
          runId,
        })
      )
    ).rejects.toThrow();
    expect(failure()).toMatchObject({
      code: "diskFull",
      params: { host: "192.0.2.30", path: "/", neededBytes: GiB },
    });
    expect(commands.some((c) => c.command.includes("timedatectl"))).toBe(false);
    // Nothing was changed, so no "inconsistent state" warning.
    expect(output().some((l) => l.includes("inconsistent state"))).toBe(false);
  });

  it("sets the clock when / has room", async () => {
    replies = { free: [10 * GiB] };
    await processJob(
      job("environment/mock-time.legacy", {
        environmentId: PG,
        mockedAt: "2027-01-01T00:00:00.000Z",
        runId,
      })
    );
    expect(dfCommands()[0]?.host).toBe("192.0.2.30");
    expect(progress.completeRun).toHaveBeenCalledWith(runId);
  });
});

describe("disk.check job", () => {
  it("sweeps every server", async () => {
    await processJob(job("disk.check", {}));
    expect(diskRepo.listSweepServers).toHaveBeenCalled();
  });

  it("holds a lock outliving any sweep and skips while another sweep runs", async () => {
    const { DISK_CHECK_INTERVAL_MS } =
      await vi.importActual<typeof import("@/lib/queue")>("@/lib/queue");
    await processJob(job("disk.check", {}));
    const [key, ttlMs] = queue.runExclusive.mock.calls[0] ?? [];
    expect(key).toBe("menara:disk-check:lock");
    expect(ttlMs).toBeGreaterThan(DISK_CHECK_INTERVAL_MS);

    diskRepo.listSweepServers.mockClear();
    queue.runExclusive.mockResolvedValueOnce(false);
    await processJob(job("disk.check", {}));
    expect(diskRepo.listSweepServers).not.toHaveBeenCalled();
  });

  it("rejects a payload with extra fields", async () => {
    await expect(
      processJob(job("disk.check", { serverId: "s1" }))
    ).rejects.toThrow();
    expect(diskRepo.listSweepServers).not.toHaveBeenCalled();
  });
});

describe("proxmox.sync job", () => {
  it("syncs every connection under a lock outliving any sync", async () => {
    queue.runExclusive.mockClear();
    proxmoxSync.syncAll.mockClear();
    await processJob(job("proxmox.sync", {}));
    expect(proxmoxSync.syncAll).toHaveBeenCalledTimes(1);
    const [key, ttlMs] = queue.runExclusive.mock.calls[0] ?? [];
    expect(key).toBe("menara:proxmox-sync:lock");
    expect(ttlMs).toBeGreaterThan(60_000);
  });

  it("skips while another sync holds the lock", async () => {
    proxmoxSync.syncAll.mockClear();
    queue.runExclusive.mockResolvedValueOnce(false);
    await processJob(job("proxmox.sync", {}));
    expect(proxmoxSync.syncAll).not.toHaveBeenCalled();
  });

  it("rejects a payload with extra fields", async () => {
    proxmoxSync.syncAll.mockClear();
    await expect(
      processJob(job("proxmox.sync", { connectionId: "c1" }))
    ).rejects.toThrow();
    expect(proxmoxSync.syncAll).not.toHaveBeenCalled();
  });
});
