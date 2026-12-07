import type { Job } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EnvironmentWithServers } from "@/lib/db/schema";

// Every remote command the worker issues, with the wall-clock bound it passed.
const calls: { command: string; timeoutMs: number | undefined }[] = [];

vi.mock("@/lib/ssh", () => ({
  executeRemoteCommand: async (
    _creds: unknown,
    command: string,
    timeoutMs?: number
  ) => {
    calls.push({ command, timeoutMs });
    return "";
  },
  downloadRemoteFile: async () => {},
  uploadRemoteFile: async () => {},
}));

const environment = {
  id: "01a157bd-38bd-7b91-a3f3-c14d8dfffbda",
  name: "dev",
  services: [
    {
      role: "db",
      dbType: "postgres",
      dbName: "app",
      dbBackupPath: "/var/backups",
      serviceType: "docker",
      serviceName: "pg",
      server: { host: "db.test", username: "ops", password: "pw" },
    },
  ],
} as unknown as EnvironmentWithServers;

vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: async () => environment,
}));
vi.mock("@/lib/run-progress", () => ({
  appendRunOutput: async () => {},
  completeRun: async () => {},
  failRun: async () => {},
  claimRun: async () => true,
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

function job(name: string, data: Record<string, unknown>): Job {
  return { name, data } as unknown as Job;
}

// A dump of a real database takes far longer than the 10s default that keeps
// page renders snappy. Restores of an ~20s dump failed with "SSH command timed
// out after 10000ms" once the load step alone crossed 10s.
const MIN_DATA_TIMEOUT_MS = 10 * 60_000;

describe("worker data commands are not bound by the page-render timeout", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it("restore: every step that moves or drops data gets the long bound", async () => {
    await processJob(
      job("db/restore.requested", {
        environmentId: environment.id,
        filename: "app_2026-10-20T05-06-50-923Z.sql.gz",
        runId,
      })
    );
    // The free-space preflight's probes (file size, data dir, df) and the
    // swap's reads of the database list are short reads with their own
    // bound; only the data steps count here: create the scratch, load it,
    // rename it into place.
    const data = calls.filter(
      (c) =>
        !/__menara_df_|stat -c %s|SHOW data_directory|FROM pg_database"?'?$/.test(
          c.command
        ) && !c.command.includes("encode(convert_to(datname")
    );
    expect(data.map((c) => c.command)).toEqual([
      expect.stringContaining("CREATE DATABASE"),
      expect.stringContaining("gunzip -c"),
      expect.stringContaining("RENAME TO"),
    ]);
    for (const call of data) {
      expect(call.timeoutMs).toBeGreaterThanOrEqual(MIN_DATA_TIMEOUT_MS);
    }
  });

  it("backup: the dump gets the long bound", async () => {
    await processJob(
      job("db/backup.requested", { environmentId: environment.id, runId })
    );
    const dump = calls.find((c) => c.command.includes("pg_dump"));
    expect(dump?.timeoutMs).toBeGreaterThanOrEqual(MIN_DATA_TIMEOUT_MS);
  });
});
