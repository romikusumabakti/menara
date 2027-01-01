import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  writes: [] as { op: string; table: unknown }[],
}));

vi.mock("@/lib/db", () => {
  const select = () => {
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.where = () => chain;
    chain.limit = async () => [];
    chain.orderBy = async () => [];
    return chain;
  };
  const write = (op: string) => (table: unknown) => {
    db.writes.push({ op, table });
    const chain: Record<string, unknown> = {};
    chain.set = () => chain;
    chain.values = async () => undefined;
    chain.where = () => Object.assign(Promise.resolve(), chain);
    chain.returning = async () => [{ id: "u2" }];
    return chain;
  };
  const writers = {
    insert: write("insert"),
    update: write("update"),
    delete: write("delete"),
  };
  return {
    db: {
      select,
      ...writers,
      transaction: async (fn: (tx: typeof writers) => Promise<void>) =>
        fn(writers),
    },
  };
});
// The admin's session scope; the strong seam (covered by its own tests) lets
// it through.
vi.mock("@/lib/access-scope", () => ({
  accessScopeFromSession: async () => ({
    userId: "me",
    orgRole: "admin",
    projectRoles: {},
    seesAllProjects: true,
    strongSignIn: true,
  }),
  requireOrgPermissionIn: () => undefined,
}));
vi.mock("@/server/services/database-actor", () => ({
  requireStrongOrgPermissionIn: async () => undefined,
}));
vi.mock("@/lib/authz", () => ({
  requireOrgPermission: async () => ({
    user: { id: "me", name: "Admin", role: "admin" },
  }),
  requireProjectPermission: vi.fn(),
  projectScope: vi.fn(),
}));
vi.mock("@/lib/admins", () => ({
  listActiveAdminIds: async () => ["me", "u2"],
}));
vi.mock("@/lib/activity", () => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/email/send", () => ({ sendInvitationEmail: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  ALLOWED_EMAIL_DOMAIN: "acme.test",
  isAllowedEmail: () => true,
  auth: {},
}));
vi.mock("@/lib/auth-session", () => ({ requireSession: vi.fn() }));
vi.mock("@/lib/assignees", () => ({ assignableUsersWhere: vi.fn() }));
vi.mock("@/server/context", () => ({ getLocale: () => "en" }));
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));

import * as schema from "@/lib/db/schema";
import { ORG_ROLES } from "@/lib/permissions";
import { inviteUser, updateUserRole } from "@/server/services/users";

beforeEach(() => {
  db.writes.length = 0;
});

describe("changing a role", () => {
  it("demoting an admin to qa touches the users row and ends their impersonations", async () => {
    const result = await updateUserRole({ userId: "u2", role: "qa" });
    expect(result.success).toBe(true);
    expect(db.writes.map((w) => w.table)).toEqual([
      schema.users,
      schema.sessions,
    ]);
    expect(db.writes.some((w) => w.table === schema.projectMembers)).toBe(
      false
    );
  });
});

describe("setting admin", () => {
  it("ends no impersonation: the role may still impersonate", async () => {
    const result = await updateUserRole({ userId: "u2", role: "admin" });
    expect(result.success).toBe(true);
    expect(db.writes.map((w) => w.table)).toEqual([schema.users]);
  });
});

describe("setting pm", () => {
  it("sets a user to pm", async () => {
    const result = await updateUserRole({ userId: "u2", role: "pm" });
    expect(result.success).toBe(true);
    expect(db.writes.map((w) => w.table)).toEqual([
      schema.users,
      schema.sessions,
    ]);
  });
});

describe("setting ba and staff", () => {
  it.each(["ba", "staff"])("sets a user to %s", async (role) => {
    const result = await updateUserRole({ userId: "u2", role });
    expect(result.success).toBe(true);
    expect(db.writes.map((w) => w.table)).toEqual([
      schema.users,
      schema.sessions,
    ]);
  });
});

describe("inviting", () => {
  it.each(["member", "viewer", "", "toString"])(
    "refuses to invite with role %j",
    async (role) => {
      const result = await inviteUser({
        email: "new@acme.test",
        name: "New",
        role,
      });
      expect(result).toEqual({ success: false, message: "invalidInput" });
      expect(db.writes).toEqual([]);
    }
  );

  it("invites with each of the eight roles, ba and staff included", async () => {
    expect(ORG_ROLES).toContain("ba");
    expect(ORG_ROLES).toContain("staff");
    for (const role of ORG_ROLES) {
      const result = await inviteUser({
        email: `${role}@acme.test`,
        name: role,
        role,
      });
      expect(result.success).toBe(true);
    }
  });
});
