import { describe, expect, it, vi } from "vitest";

// openToAuditors against a stubbed permission table: an audit role that does
// not hold knowledge:read can never open a collection, so nothing is open.
const table = vi.hoisted(() => ({
  holders: {} as Record<string, string[]>,
}));
vi.mock("@/lib/permissions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/permissions")>()),
  canOrg: (role: string, perms: Record<string, string[]>) =>
    Object.entries(perms).every(([resource, actions]) =>
      actions.every((a) => table.holders[`${resource}:${a}`]?.includes(role))
    ),
}));

import { openToAuditors } from "@/lib/activity-names";

describe("openToAuditors with a stubbed role table", () => {
  it("is open when every non-manage audit role reads and is listed", () => {
    table.holders = {
      "audit:read": ["admin", "infra"],
      "knowledge:manage": ["admin"],
      "knowledge:read": ["admin", "infra"],
    };
    expect(openToAuditors(["infra"])).toBe(true);
    expect(openToAuditors(["qa"])).toBe(false);
  });

  it("is never open when an audit role cannot read knowledge", () => {
    table.holders = {
      "audit:read": ["admin", "infra", "observer"],
      "knowledge:manage": ["admin"],
      "knowledge:read": ["admin", "infra"],
    };
    expect(openToAuditors(["infra", "observer"])).toBe(false);
    expect(openToAuditors([])).toBe(false);
  });
});
