import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

// Push delivery has its own queue and worker: a push never waits behind a
// deploy or a restore, and a push service outage (retries, slow answers)
// never takes the deploy worker's slots.

const bull = vi.hoisted(() => ({
  added: [] as { queue: string; name: string }[],
  workers: [] as {
    queue: string;
    processor: (job: unknown) => Promise<unknown>;
    opts: { concurrency?: number };
  }[],
}));
vi.mock("ioredis", () => ({ default: class {} }));
vi.mock("bullmq", () => ({
  Queue: class {
    constructor(readonly queueName: string) {}
    async add(name: string) {
      bull.added.push({ queue: this.queueName, name });
    }
  },
  Worker: class {
    constructor(
      queue: string,
      processor: (job: unknown) => Promise<unknown>,
      opts: { concurrency?: number }
    ) {
      bull.workers.push({ queue, processor, opts });
    }
    on() {}
    async close() {}
  },
}));
const push = vi.hoisted(() => ({
  handleNotificationPush: vi.fn(async () => ({ sent: 1 })),
  handleSummaryPush: vi.fn(async () => ({ sent: 1 })),
}));
vi.mock("@/lib/notifications/push-job", () => push);
vi.mock("@/lib/db", () => ({ db: {} }));

process.env.REDIS_URL ??= "redis://test";
const { enqueue, NOTIFICATIONS_QUEUE, TASKS_QUEUE } = await import(
  "@/lib/queue"
);

const ID = "0197f3a0-1b2c-7def-8000-0123456789ab";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the notifications queue", () => {
  it("is its own queue, apart from the tasks queue", () => {
    expect(NOTIFICATIONS_QUEUE).toBe("menara-notifications");
    expect(NOTIFICATIONS_QUEUE).not.toBe(TASKS_QUEUE);
  });

  it("carries both push jobs; every other job stays on the tasks queue", async () => {
    bull.added = [];
    await enqueue("notifications/push", { notificationId: ID });
    await enqueue("notifications/push.summary", {
      userId: ID,
      type: "issue_assigned",
      count: 2,
      href: "/issues",
    });
    await enqueue("deploy/lock-sweep", {});
    expect(bull.added).toEqual([
      { queue: NOTIFICATIONS_QUEUE, name: "notifications/push" },
      { queue: NOTIFICATIONS_QUEUE, name: "notifications/push.summary" },
      { queue: TASKS_QUEUE, name: "deploy/lock-sweep" },
    ]);
  });
});

describe("startNotificationWorker", () => {
  it("drains the notifications queue, ten pushes at a time, once per process", async () => {
    vi.spyOn(process, "once").mockImplementation(() => process);
    bull.workers = [];
    const { startNotificationWorker } = await import(
      "@/lib/notifications/worker"
    );
    expect(startNotificationWorker()).not.toBeNull();
    expect(startNotificationWorker()).not.toBeNull();
    expect(bull.workers).toHaveLength(1);
    expect(bull.workers[0]?.queue).toBe(NOTIFICATIONS_QUEUE);
    expect(bull.workers[0]?.opts.concurrency).toBe(10);

    // Its processor delivers both push jobs.
    const processor = bull.workers[0]?.processor;
    await processor?.({
      name: "notifications/push",
      data: { notificationId: ID },
    });
    expect(push.handleNotificationPush).toHaveBeenCalledWith(
      { notificationId: ID },
      expect.anything()
    );
    await processor?.({
      name: "notifications/push.summary",
      data: { userId: ID, type: "issue_assigned", count: 2, href: "/x" },
    });
    expect(push.handleSummaryPush).toHaveBeenCalledTimes(1);
    await expect(
      processor?.({ name: "deploy/lock-sweep", data: {} })
    ).rejects.toThrow(/notifications queue/);
  });

  it("starts at boot next to the tasks worker", () => {
    const boot = readFileSync("server/index.ts", "utf8");
    expect(boot).toContain("startNotificationWorker();");
  });
});

describe("the tasks worker", () => {
  it("no longer delivers pushes", async () => {
    push.handleNotificationPush.mockClear();
    const { processJob } = await import("@/lib/jobs/processor");
    await expect(
      processJob({
        name: "notifications/push",
        data: { notificationId: ID },
      } as never)
    ).rejects.toThrow();
    expect(push.handleNotificationPush).not.toHaveBeenCalled();
  });
});
