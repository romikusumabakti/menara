import { describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import { audienceIn, mayOpen } from "@/lib/chat/access";
import { ORG_ROLES, type OrgRole, seesAllProjects } from "@/lib/permissions";

// The rule for opening a team chat conversation on its own; the routes that
// ask it are covered on a real Postgres in chat-access.test.ts.

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));

describe("mayOpen", () => {
  const PROJECT = "01900000-0000-7000-8000-000000000001";
  const ME = "01900000-0000-7000-8000-0000000000a1";
  const scope = (
    orgRole: OrgRole,
    projectRoles: AccessScope["projectRoles"] = {},
    rest: Partial<AccessScope> = { isActingAs: false }
  ): AccessScope => ({
    userId: ME,
    orgRole,
    projectRoles,
    seesAllProjects: seesAllProjects(orgRole),
    ...rest,
  });
  const direct = (...memberIds: string[]) =>
    ({ kind: "direct", projectId: null, memberIds }) as const;

  it.each(ORG_ROLES)("opens General to %s", (role) => {
    expect(
      mayOpen(scope(role), { kind: "general", projectId: null, memberIds: [] })
    ).toBe(true);
  });

  it.each(ORG_ROLES)("opens a direct one to %s as a member only", (role) => {
    expect(mayOpen(scope(role), direct("other", ME))).toBe(true);
    expect(mayOpen(scope(role), direct("other", "third"))).toBe(false);
    expect(mayOpen(scope(role), direct())).toBe(false);
  });

  it("closes a direct one while acting as a member, and to a scope without a session", () => {
    const conversation = direct("other", ME);
    for (const rest of [{ isActingAs: true }, {}]) {
      expect(mayOpen(scope("admin", {}, rest), conversation)).toBe(false);
    }
  });

  it("counts members among the audience, whatever their scope was read for", () => {
    const scopes = new Map(
      [ME, "other", "third"].map((userId) => [
        userId,
        { ...scope("admin", {}, {}), userId },
      ])
    );
    // "gone" is not active any more.
    expect(audienceIn(scopes, direct("other", ME, "gone")).sort()).toEqual(
      [ME, "other"].sort()
    );
  });

  it("opens a project's conversation by the project's own rule", () => {
    const conversation = {
      kind: "project",
      projectId: PROJECT,
      memberIds: [],
    } as const;
    expect(
      mayOpen(scope("observer", { [PROJECT]: "viewer" }), conversation)
    ).toBe(true);
    expect(mayOpen(scope("engineer"), conversation)).toBe(false);
    // A role that sees every project still does not see one that is gone.
    expect(mayOpen(scope("admin"), conversation)).toBe(false);
  });

  it("stays closed for a kind this version does not know", () => {
    expect(
      mayOpen(scope("admin"), { ...direct(ME), kind: "private" as "direct" })
    ).toBe(false);
  });
});
