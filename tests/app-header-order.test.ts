import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// The header's right group reads like GitHub's and Vercel's: live status
// (running tasks, clock), then search, then notifications at the far end.
it("puts the search trigger before the notification bell", () => {
  const shell = readFileSync("web/routes/$locale/_app/route.tsx", "utf8");
  const order = [
    "<ActiveRunsIndicator",
    "<ServerTime",
    "<CommandPalette",
    "<NotificationBell",
  ].map((tag) => shell.indexOf(tag));
  expect(order.every((i) => i > 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
});
