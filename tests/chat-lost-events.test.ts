import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLostEvents } from "@/lib/chat/lost-events";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("tells once about a burst of losses, and again only after a while", async () => {
  const events = createLostEvents();
  const told: number[] = [];
  const start = Date.now();
  events.onLost(() => told.push(Date.now() - start));
  for (let i = 0; i < 600; i++) {
    events.lost();
    await vi.advanceTimersByTimeAsync(100);
  }
  const lastLoss = Date.now() - start;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(told[0]).toBeLessThanOrEqual(1_000);
  for (let i = 1; i < told.length; i++) {
    expect((told[i] ?? 0) - (told[i - 1] ?? 0)).toBeGreaterThanOrEqual(30_000);
  }
  // The last loss is covered, and nothing follows it.
  expect(told.at(-1)).toBeGreaterThanOrEqual(lastLoss - 100);
  expect(told.length).toBeLessThanOrEqual(4);
});

it("stays silent without a loss, and after unsubscribing", async () => {
  const events = createLostEvents();
  const told = vi.fn();
  const off = events.onLost(told);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(told).not.toHaveBeenCalled();
  off();
  events.lost();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(told).not.toHaveBeenCalled();
});
