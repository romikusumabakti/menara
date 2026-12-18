import { afterEach, describe, expect, it, vi } from "vitest";

// The 5-minute health sweep is skipped while an earlier one still holds the lock.

const queue = vi.hoisted(() => ({
  runExclusive: vi.fn(),
  HEALTH_CHECK_LOCK_KEY: "menara:health-check:lock",
  HEALTH_CHECK_LOCK_TTL_MS: 30 * 60_000,
}));
const monitor = vi.hoisted(() => ({ checkAllEnvironmentsHealth: vi.fn() }));
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...queue,
}));
vi.mock("@/lib/health/monitor", () => monitor);

describe("runHealthCheck", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns without probing while the lock is held", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    queue.runExclusive.mockResolvedValue(false);
    const { runHealthCheck } = await import("@/lib/jobs/processor");
    await runHealthCheck();
    expect(queue.runExclusive).toHaveBeenCalledWith(
      "menara:health-check:lock",
      30 * 60_000,
      monitor.checkAllEnvironmentsHealth
    );
    expect(monitor.checkAllEnvironmentsHealth).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(
      "Health check skipped: the previous one is still running"
    );
  });
});
