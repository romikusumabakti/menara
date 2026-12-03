import type { Job } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvironmentWithServers } from "@/lib/db/schema";

// A successful backup records its metadata (final file name, size, creator,
// run, note) after the file is in place; a failed one records nothing.

const ssh = vi.hoisted(() => ({ executeRemoteCommand: vi.fn() }));
vi.mock("@/lib/ssh", () => ssh);

const progress = vi.hoisted(() => ({
  appendRunOutput: vi.fn(async () => {}),
  completeRun: vi.fn(async () => {}),
  failRun: vi.fn(async () => true),
}));
vi.mock("@/lib/run-progress", () => progress);

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/disk/monitor-repository", () => ({
  listSweepServers: vi.fn(async () => []),
  backupFoldersOn: vi.fn(async () => []),
  updateServerDisk: vi.fn(async () => null),
}));

const metadata = vi.hoisted(() => ({ upsertBackupRecord: vi.fn() }));
vi.mock("@/lib/backups/metadata", () => metadata);

const deployRepo = vi.hoisted(() => ({ getRunActor: vi.fn() }));
vi.mock("@/lib/deploy/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/deploy/repository")>()),
  getRunActor: deployRepo.getRunActor,
}));

const ENV = "01a157bd-38bd-7b91-a3f3-c14d8dfffbd1";
const USER = "01a157bd-38bd-7b91-a3f3-c14d8dfffbd9";
const runId = "01a157b8-794f-7f5c-8a72-59f1cdc6808a";
vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: async () =>
    ({
      id: ENV,
      name: "sandbox",
      services: [
        {
          role: "db",
          serverId: "s1",
          dbType: "postgres",
          dbName: "acme",
          dbRole: null,
          dbKind: null,
          dbPassword: "pw",
          dbBackupPath: "/backups",
          serviceType: "docker",
          serviceName: "acme-db",
          server: {
            id: "s1",
            host: "192.0.2.10",
            username: "ops",
            password: "pw",
          },
        },
      ],
    }) as unknown as EnvironmentWithServers,
}));

const { processJob } = await import("@/lib/jobs/processor");
const job = (data: Record<string, unknown>) =>
  ({ name: "db/backup.requested", data }) as unknown as Job;

let dumpFails = false;
beforeEach(() => {
  vi.clearAllMocks();
  dumpFails = false;
  deployRepo.getRunActor.mockResolvedValue({ userId: USER, triggeredBy: null });
  ssh.executeRemoteCommand.mockImplementation(
    async (_creds: unknown, command: string) => {
      if (command.includes("pg_dump") && dumpFails)
        throw new Error("pg_dump: boom");
      if (command.includes("stat -c %s")) return "123456\n";
      return "";
    }
  );
});

describe("backup metadata", () => {
  it("records the row with size, creator, run and note after success", async () => {
    await processJob(
      job({ environmentId: ENV, runId, note: "before ACME fix" })
    );
    expect(metadata.upsertBackupRecord).toHaveBeenCalledTimes(1);
    expect(metadata.upsertBackupRecord).toHaveBeenCalledWith({
      environmentId: ENV,
      fileName: expect.stringMatching(/^acme_.*\.sql\.gz$/),
      databaseName: "acme",
      sizeBytes: 123456,
      createdById: USER,
      runId,
      note: "before ACME fix",
    });
  });

  it("records no note for a pre-deploy style job and keeps a null size when stat fails", async () => {
    ssh.executeRemoteCommand.mockImplementation(
      async (_c: unknown, command: string) => {
        if (command.includes("stat -c %s")) throw new Error("no stat");
        return "";
      }
    );
    await processJob(job({ environmentId: ENV, runId }));
    expect(metadata.upsertBackupRecord).toHaveBeenCalledWith(
      expect.objectContaining({ sizeBytes: null, note: null })
    );
    expect(progress.completeRun).toHaveBeenCalledWith(runId);
  });

  it("records nothing when the dump fails", async () => {
    dumpFails = true;
    await expect(
      processJob(job({ environmentId: ENV, runId }))
    ).rejects.toThrow();
    expect(metadata.upsertBackupRecord).not.toHaveBeenCalled();
  });

  it("does not fail a finished backup when recording the row fails", async () => {
    metadata.upsertBackupRecord.mockRejectedValueOnce(new Error("db down"));
    await processJob(job({ environmentId: ENV, runId }));
    expect(progress.completeRun).toHaveBeenCalledWith(runId);
  });
});
