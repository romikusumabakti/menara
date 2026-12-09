import { expect, it, vi } from "vitest";

// Pending restores are read the way the worker reads them: a job queued
// before the project→environment rename carries projectId/sourceProjectId.

const getJobs = vi.hoisted(() => vi.fn());
vi.mock("ioredis", () => ({ default: class {} }));
vi.mock("bullmq", () => ({
  Queue: class {
    getJobs = getJobs;
  },
}));

process.env.REDIS_URL ??= "redis://test";
const { pendingJobData } = await import("@/lib/queue");

it("returns unfinished jobs of one name, legacy payloads normalized", async () => {
  getJobs.mockResolvedValue([
    {
      name: "db/restore.requested",
      data: { environmentId: "e1", filename: "a.sql", runId: "r1" },
    },
    {
      name: "db/restore.requested",
      data: {
        projectId: "e2",
        sourceProjectId: "e3",
        filename: "b.sql",
        runId: "r2",
      },
    },
    { name: "db/backup.requested", data: { environmentId: "e1" } },
    undefined,
  ]);
  expect(await pendingJobData("db/restore.requested")).toEqual([
    { environmentId: "e1", filename: "a.sql", runId: "r1" },
    {
      environmentId: "e2",
      sourceEnvironmentId: "e3",
      filename: "b.sql",
      runId: "r2",
    },
  ]);
  expect(getJobs).toHaveBeenCalledWith([
    "active",
    "waiting",
    "delayed",
    "prioritized",
    "waiting-children",
  ]);
});
