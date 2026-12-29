import { beforeEach, expect, it, vi } from "vitest";

// Whether a project's Jira sync or attachment copy is waiting or running. The
// job shapes are what BullMQ 5 answers for a scheduler, a retry and an add.

const getJobs = vi.hoisted(() => vi.fn());
vi.mock("ioredis", () => ({ default: class {} }));
vi.mock("bullmq", () => ({
  Queue: class {
    getJobs = getJobs;
  },
}));

process.env.REDIS_URL ??= "redis://test";
const { jiraWorkPending } = await import("@/lib/queue");

const job = (over: Record<string, unknown> = {}) => ({
  name: "jira/sync.project",
  data: { projectId: "p1" },
  timestamp: Date.now(),
  delay: 0,
  attemptsMade: 0,
  ...over,
});
/** The scheduler's next sweep always sits in the queue, delayed. */
const nextSweep = job({ repeatJobKey: "jira-sweep-p1", delay: 900_000 });

beforeEach(() => {
  getJobs.mockReset();
});

it.each([
  ["a sync", job()],
  ["a full sync", job({ data: { projectId: "p1", full: true } })],
  ["a copy", job({ name: "jira/attachments.copy" })],
  ["a scheduled sweep that started", job({ repeatJobKey: "jira-sweep-p1" })],
  ["a copy waiting for its retry", job({ delay: 30_000, attemptsMade: 1 })],
  [
    "a scheduled sweep waiting for its retry",
    job({ repeatJobKey: "jira-sweep-p1", delay: 5_000, attemptsMade: 1 }),
  ],
  [
    "a scheduled sweep that is overdue",
    job({
      repeatJobKey: "jira-sweep-p1",
      timestamp: Date.now() - 901_000,
      delay: 900_000,
    }),
  ],
])("counts %s", async (_what, pending) => {
  getJobs.mockResolvedValue([nextSweep, undefined, pending]);
  expect(await jiraWorkPending("p1")).toBe(true);
});

it.each([
  ["the next scheduled sweep", nextSweep],
  ["another project's sync", job({ data: { projectId: "p2" } })],
  ["other work", job({ name: "jira/changelog.backfill" })],
])("does not count %s", async (_what, pending) => {
  getJobs.mockResolvedValue([pending]);
  expect(await jiraWorkPending("p1")).toBe(false);
});

it("never asks for completed or failed jobs, which BullMQ keeps", async () => {
  getJobs.mockResolvedValue([]);
  await jiraWorkPending("p1");
  expect(getJobs).toHaveBeenCalledExactlyOnceWith([
    "active",
    "waiting",
    "delayed",
    "prioritized",
  ]);
});
