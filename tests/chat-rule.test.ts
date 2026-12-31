import { describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import { mayOpen } from "@/lib/chat/access";
import { ORG_ROLES, type OrgRole, seesAllProjects } from "@/lib/permissions";

// The rule for opening a team chat conversation on its own; the routes that
// ask it are covered on a real Postgres in chat-access.test.ts.

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));

describe("mayOpen", () => {
  const PROJECT = "01900000-0000-7000-8000-000000000001";
  const scope = (
    orgRole: OrgRole,
    projectRoles: AccessScope["projectRoles"] = {}
  ): AccessScope => ({
    userId: "01900000-0000-7000-8000-0000000000a1",
    orgRole,
    projectRoles,
    seesAllProjects: seesAllProjects(orgRole),
  });

  it.each(ORG_ROLES)("opens General, and no direct one, to %s", (role) => {
    expect(mayOpen(scope(role), { kind: "general", projectId: null })).toBe(
      true
    );
    expect(mayOpen(scope(role), { kind: "direct", projectId: null })).toBe(
      false
    );
  });

  it("opens a project's conversation by the project's own rule", () => {
    const conversation = { kind: "project", projectId: PROJECT } as const;
    expect(
      mayOpen(scope("observer", { [PROJECT]: "viewer" }), conversation)
    ).toBe(true);
    expect(mayOpen(scope("engineer"), conversation)).toBe(false);
    // A role that sees every project still does not see one that is gone.
    expect(mayOpen(scope("admin"), conversation)).toBe(false);
  });

  it("stays closed for a kind this version does not know", () => {
    expect(
      mayOpen(scope("admin"), { kind: "private" as "direct", projectId: null })
    ).toBe(false);
  });
});
