import { beforeEach, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";

const read = vi.hoisted(() => vi.fn());
vi.mock("@/lib/access-scope", async (original) => ({
  ...(await original<typeof import("@/lib/access-scope")>()),
  accessScopesOfActiveUsers: read,
}));

import { accessScopesAskedTogether } from "@/lib/chat/access";

beforeEach(() => {
  read.mockReset();
});

it("reads once for who asks at the same moment, and anew for the next", async () => {
  const pending = Promise.withResolvers<Map<string, AccessScope>>();
  read
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(new Map<string, AccessScope>());
  const first = Promise.all([
    accessScopesAskedTogether(),
    accessScopesAskedTogether(),
  ]);
  await Promise.resolve();
  expect(read).toHaveBeenCalledTimes(1);
  // The first read has begun: it may be older than what this one follows.
  await accessScopesAskedTogether();
  expect(read).toHaveBeenCalledTimes(2);
  pending.resolve(new Map<string, AccessScope>());
  await first;
});

it("does not keep a failure", async () => {
  read.mockRejectedValueOnce(new Error("no database"));
  await expect(accessScopesAskedTogether()).rejects.toThrow("no database");
  read.mockResolvedValue(new Map<string, AccessScope>());
  await expect(accessScopesAskedTogether()).resolves.toEqual(
    new Map<string, AccessScope>()
  );
});
