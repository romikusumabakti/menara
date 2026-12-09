import type { Job } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvironmentWithServers } from "@/lib/db/schema";
import { RemoteCommandError } from "@/lib/remote-command-error";

// A failed job always fails its run, and a full disk is recorded with the
// stable `diskFull` code instead of the raw command output.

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

const db = (serverId: string, host: string) => ({
  role: "db",
  serverId,
  dbType: "postgres",
  dbName: "acme",
  dbRole: null,
  dbKind: null,
  dbBackupPath: "/var/lib/postgresql/backups",
  serviceType: "docker",
  serviceName: "acme-postgres",
  server: { id: serverId, host, username: "ops", password: "pw" },
});
const TARGET = "01a157bd-38bd-7b91-a3f3-c14d8dfffbd1";
const SOURCE = "01a157bd-38bd-7b91-a3f3-c14d8dfffbd2";
const backend = {
  role: "backend",
  serverId: "s3",
  serviceType: "systemd",
  serviceName: "acme-backend",
  server: { id: "s3", host: "192.0.2.30", username: "ops", password: "pw" },
};
const environments: Record<string, EnvironmentWithServers> = {
  [TARGET]: {
    id: TARGET,
    name: "sandbox",
    services: [db("s1", "192.0.2.10"), backend],
  } as unknown as EnvironmentWithServers,
  [SOURCE]: {
    id: SOURCE,
    name: "legacy",
    services: [db("s2", "192.0.2.20")],
  } as unknown as EnvironmentWithServers,
};
vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: async (id: string) => environments[id],
}));

// The swap restore's bookkeeping, location lock and run actor.
vi.mock("@/lib/db-restore/copies", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db-restore/copies")>()),
  getPreviousCopy: async () => null,
  setPreviousCopy: async () => null,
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
vi.mock("@/lib/deploy/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/deploy/repository")>()),
  getRunActor: async () => null,
}));

const { processJob } = await import("@/lib/jobs/processor");
const runId = "01a157b8-794f-7f5c-8a72-59f1cdc6808a";
const job = (name: string, data: Record<string, unknown>) =>
  ({ name, data }) as unknown as Job;

beforeEach(() => {
  vi.clearAllMocks();
  ssh.executeRemoteCommand.mockResolvedValue("");
});

describe("restore failures before the main step", () => {
  it("fails the run when the source environment does not exist", async () => {
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: TARGET,
          sourceEnvironmentId: "01a157bd-38bd-7b91-a3f3-c14d8dfffbd9",
          filename: "acme.sql.gz",
          runId,
        })
      )
    ).rejects.toThrow(/not found/);
    expect(progress.failRun).toHaveBeenCalledWith(
      runId,
      expect.stringContaining("not found"),
      {}
    );
  });

  it("fails the run when the cross-server transfer fails", async () => {
    ssh.downloadRemoteFile.mockRejectedValue(new Error("connection reset"));
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: TARGET,
          sourceEnvironmentId: SOURCE,
          filename: "acme.sql.gz",
          runId,
        })
      )
    ).rejects.toThrow();
    expect(progress.failRun).toHaveBeenCalledTimes(1);
  });

  it("records a full disk during the transfer with the diskFull code", async () => {
    ssh.executeRemoteCommand.mockRejectedValue(
      new RemoteCommandError(
        1,
        "",
        "cp: error writing: No space left on device"
      )
    );
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: TARGET,
          sourceEnvironmentId: SOURCE,
          filename: "acme.sql.gz",
          runId,
        })
      )
    ).rejects.toThrow();
    expect(progress.failRun).toHaveBeenCalledWith(
      runId,
      expect.objectContaining({ code: "diskFull" }),
      {}
    );
  });
});

describe("restore step failures", () => {
  const diskFull = new RemoteCommandError(1, "", "No space left on device");

  it("names the source server when only the source extract fills its disk", async () => {
    ssh.executeRemoteCommand.mockImplementation(
      async (creds: { host: string }) => {
        if (creds.host === "192.0.2.20") throw diskFull;
        return "";
      }
    );
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: TARGET,
          sourceEnvironmentId: SOURCE,
          filename: "acme.sql.gz",
          runId,
        })
      )
    ).rejects.toThrow();
    expect(progress.failRun).toHaveBeenCalledWith(
      runId,
      expect.objectContaining({
        code: "diskFull",
        params: { server: "ACME DB 1", host: "192.0.2.20" },
      }),
      {}
    );
  });

  it("names the backend server when its restart fills the disk", async () => {
    ssh.executeRemoteCommand.mockImplementation(
      async (creds: { host: string }) => {
        if (creds.host === "192.0.2.30") throw diskFull;
        return "";
      }
    );
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: TARGET,
          filename: "acme.sql.gz",
          restartBackend: true,
          runId,
        })
      )
    ).rejects.toThrow();
    expect(
      (progress.failRun.mock.calls[0] as unknown[] | undefined)?.[1]
    ).toMatchObject({
      code: "diskFull",
      params: { host: "192.0.2.30" },
    });
  });
});

describe("an environment without a backend service", () => {
  // SOURCE has only a database service.
  const restartCommand = () =>
    ssh.executeRemoteCommand.mock.calls.some(([, cmd]) =>
      /\brestart\b/.test(String(cmd))
    );

  it("restore job without a backend never restarts one", async () => {
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: SOURCE,
          filename: "acme.sql.gz",
          restartBackend: false,
          runId,
        })
      )
    ).resolves.toMatchObject({ success: true });
    expect(restartCommand()).toBe(false);
    expect(progress.completeRun).toHaveBeenCalledWith(runId);
    expect(progress.failRun).not.toHaveBeenCalled();
  });

  it("refuses a restore asked to restart a backend it does not have, before touching the database", async () => {
    await expect(
      processJob(
        job("db/restore.requested", {
          environmentId: SOURCE,
          filename: "acme.sql.gz",
          restartBackend: true,
          runId,
        })
      )
    ).rejects.toThrow(/no backend service/);
    expect(ssh.executeRemoteCommand).not.toHaveBeenCalled();
    expect(progress.failRun).toHaveBeenCalledWith(
      runId,
      expect.objectContaining({ code: "noBackendService" }),
      {}
    );
  });

  it.each([
    ["environment/mock-time.legacy", { mockedAt: "2026-03-01T00:00:00.000Z" }],
    ["environment/mock-time.reset-legacy", {}],
  ])(
    "%s fails the run with noBackendService, not a TypeError",
    async (name, extra) => {
      const error = await processJob(
        job(name, { environmentId: SOURCE, runId, ...extra })
      ).catch((e: unknown) => e);
      expect(error).not.toBeInstanceOf(TypeError);
      expect((error as Error).message).toMatch(/no backend service/);
      expect(ssh.executeRemoteCommand).not.toHaveBeenCalled();
      expect(progress.failRun).toHaveBeenCalledWith(
        runId,
        expect.objectContaining({ code: "noBackendService" }),
        {}
      );
    }
  );
});

describe("backup on a full disk", () => {
  it("fails the run with diskFull and the server name", async () => {
    ssh.executeRemoteCommand.mockRejectedValue(
      new RemoteCommandError(
        1,
        "",
        "pg_dump: error: could not write to file: No space left on device"
      )
    );
    await expect(
      processJob(job("db/backup.requested", { environmentId: TARGET, runId }))
    ).rejects.toThrow();
    expect(progress.failRun).toHaveBeenCalledWith(
      runId,
      expect.objectContaining({
        code: "diskFull",
        params: { server: "ACME DB 1", host: "192.0.2.10" },
      }),
      {}
    );
  });
});
