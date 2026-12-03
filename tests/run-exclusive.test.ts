import { beforeEach, expect, it, vi } from "vitest";

// runExclusive: a Redis lock (SET NX PX) so a job never overlaps itself; the
// lock is released only by its holder, also when the work throws.

const redis = vi.hoisted(() => ({
  set: vi.fn(),
  eval: vi.fn(async () => 1),
}));
vi.mock("ioredis", () => ({
  default: class {
    set = redis.set;
    eval = redis.eval;
  },
}));
vi.mock("bullmq", () => ({ Queue: class {} }));

process.env.REDIS_URL ??= "redis://test";
const { runExclusive } = await import("@/lib/queue");

beforeEach(() => {
  vi.clearAllMocks();
});

it("runs the work under a SET NX PX lock and releases it with its own token", async () => {
  redis.set.mockResolvedValue("OK");
  const work = vi.fn(async () => {});
  await expect(runExclusive("acme:lock", 60_000, work)).resolves.toBe(true);
  expect(work).toHaveBeenCalledTimes(1);
  const [key, token, px, ttl, nx] = redis.set.mock.calls[0] ?? [];
  expect([key, px, ttl, nx]).toEqual(["acme:lock", "PX", 60_000, "NX"]);
  expect(typeof token).toBe("string");
  // Compare-and-delete: a lock that expired and was taken by another holder
  // is not removed.
  expect(redis.eval).toHaveBeenCalledWith(
    expect.stringContaining('redis.call("get", KEYS[1]) == ARGV[1]'),
    1,
    "acme:lock",
    token
  );
});

it("skips the work while another holder has the lock", async () => {
  redis.set.mockResolvedValue(null);
  const work = vi.fn(async () => {});
  await expect(runExclusive("acme:lock", 60_000, work)).resolves.toBe(false);
  expect(work).not.toHaveBeenCalled();
  expect(redis.eval).not.toHaveBeenCalled();
});

it("releases the lock when the work throws", async () => {
  redis.set.mockResolvedValue("OK");
  await expect(
    runExclusive("acme:lock", 60_000, async () => {
      throw new Error("boom");
    })
  ).rejects.toThrow("boom");
  expect(redis.eval).toHaveBeenCalledTimes(1);
});
