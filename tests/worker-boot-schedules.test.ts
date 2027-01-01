import { describe, expect, it, vi } from "vitest";

// Every recurring job is re-registered on boot (their schedulers live in
// Redis, which may have been flushed). This guards the queue names and the
// per-link Jira sweeps across renames. The daily instance backup is registered
// separately by syncInstanceBackupOnBoot (server/index.ts), not by the worker.
vi.mock("@/lib/jobs/deploy", () => ({
  failStaleDeployments: vi.fn(async () => 0),
}));
vi.mock("@/lib/provisioning/repository", () => ({
  failStaleProvisionRuns: vi.fn(async () => 0),
}));
vi.mock("@/lib/teardown/repository", () => ({
  failStaleTeardownRuns: vi.fn(async () => 0),
}));
vi.mock("@/lib/jobs/processor", () => ({ processJob: vi.fn() }));
const boot = vi.hoisted(() => ({
  order: [] as string[],
  options: [] as unknown[],
}));
vi.mock("@/lib/db-restore/runs", () => ({
  failInterruptedDatabaseRuns: vi.fn(async () => {
    boot.order.push("sweep");
    return 0;
  }),
}));
vi.mock("@/lib/deploy/lock-release", () => ({
  sweepExpiredLocks: vi.fn(async () => 0),
}));
const queue = vi.hoisted(() => ({
  TASKS_QUEUE: "test",
  createRedisConnection: vi.fn(),
  scheduleJiraSweep: vi.fn(async () => {}),
  scheduleDeployLockSweep: vi.fn(async () => {}),
  scheduleDiskCheck: vi.fn(async () => {}),
  scheduleHealthCheck: vi.fn(async () => {}),
  scheduleProxmoxSync: vi.fn(async () => {}),
  scheduleInstanceUpdateCheck: vi.fn(async () => {}),
  scheduleEnvironmentArchivePrune: vi.fn(async () => {}),
  scheduleAssistantUploadPrune: vi.fn(async () => {}),
  scheduleChatFileSweep: vi.fn(async () => {}),
  scheduleCommentDraftPrune: vi.fn(async () => {}),
  scheduleCommentPushSweep: vi.fn(async () => {}),
  scheduleAssistantTemporaryPrune: vi.fn(async () => {}),
  scheduleApprovalExpiry: vi.fn(async () => {}),
}));
vi.mock("@/lib/queue", () => queue);
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => [{ projectId: "p-1" }, { projectId: "p-2" }],
      }),
    }),
  },
}));
vi.mock("bullmq", () => ({
  Worker: class {
    constructor(_queue: string, _fn: unknown, options: unknown) {
      boot.options.push(options);
    }
    on() {}
    async close() {}
    async run() {
      boot.order.push("run");
    }
  },
}));

describe("startWorker schedules", () => {
  it("registers every job scheduler at boot", async () => {
    vi.stubEnv("REDIS_URL", "redis://test:6379");
    vi.spyOn(process, "once").mockImplementation(() => process);
    const { startWorker } = await import("@/lib/jobs/worker");
    expect(startWorker()).not.toBeNull();

    await vi.waitFor(() => {
      expect(queue.scheduleDeployLockSweep).toHaveBeenCalledTimes(1);
      expect(queue.scheduleDiskCheck).toHaveBeenCalledTimes(1);
      expect(queue.scheduleHealthCheck).toHaveBeenCalledTimes(1);
      expect(queue.scheduleProxmoxSync).toHaveBeenCalledTimes(1);
      expect(queue.scheduleInstanceUpdateCheck).toHaveBeenCalledTimes(1);
      expect(queue.scheduleEnvironmentArchivePrune).toHaveBeenCalledTimes(1);
      expect(queue.scheduleAssistantUploadPrune).toHaveBeenCalledTimes(1);
      expect(queue.scheduleChatFileSweep).toHaveBeenCalledTimes(1);
      expect(queue.scheduleCommentDraftPrune).toHaveBeenCalledTimes(1);
      expect(queue.scheduleCommentPushSweep).toHaveBeenCalledTimes(1);
      expect(queue.scheduleAssistantTemporaryPrune).toHaveBeenCalledTimes(1);
      expect(queue.scheduleApprovalExpiry).toHaveBeenCalledTimes(1);
      expect(queue.scheduleJiraSweep).toHaveBeenCalledWith("p-1");
      expect(queue.scheduleJiraSweep).toHaveBeenCalledWith("p-2");
    });
  });

  it("fails interrupted database runs before the worker takes any job (Ruling 27)", async () => {
    // startWorker ran in the test above (one worker per process).
    await vi.waitFor(() => expect(boot.order).toEqual(["sweep", "run"]));
    expect(boot.options[0]).toMatchObject({ autorun: false });
  });
});
