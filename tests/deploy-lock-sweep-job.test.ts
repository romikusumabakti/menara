import { beforeEach, expect, it, vi } from "vitest";

// The minute job that releases expired deploy locks also looks for deploy
// results that chat missed, and neither may keep the other waiting.
const locks = vi.hoisted(() => ({ sweepExpiredLocks: vi.fn() }));
vi.mock("@/lib/deploy/lock-release", async (original) => ({
  ...(await original<typeof import("@/lib/deploy/lock-release")>()),
  ...locks,
}));
const chat = vi.hoisted(() => ({
  postDeployResult: vi.fn(),
  postMissedDeployResults: vi.fn(),
}));
vi.mock("@/lib/chat/deploy-messages", () => chat);

const { processJob } = await import("@/lib/jobs/processor");
const sweep = () =>
  processJob({ name: "deploy/lock-sweep", data: {} } as never);

beforeEach(() => {
  vi.clearAllMocks();
});

it("ends with the locks, however long chat takes", async () => {
  locks.sweepExpiredLocks.mockResolvedValue(2);
  chat.postMissedDeployResults.mockReturnValue(new Promise(() => {}));
  await expect(sweep()).resolves.toBe(2);
  expect(chat.postMissedDeployResults.mock.calls).toEqual([[expect.any(Date)]]);
});

it("looks for missed results when the locks fail, and still fails", async () => {
  locks.sweepExpiredLocks.mockRejectedValue(new Error("db down"));
  chat.postMissedDeployResults.mockResolvedValue(undefined);
  await expect(sweep()).rejects.toThrow("db down");
  expect(chat.postMissedDeployResults).toHaveBeenCalledTimes(1);
});
