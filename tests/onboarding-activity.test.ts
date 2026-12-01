import { beforeEach, describe, expect, it, vi } from "vitest";

// Onboarding happens on Menara's own routes, not better-auth's, so the auth
// hooks never see it: users.ts records the first admin and each accepted
// invitation itself. Neither row may carry the password or the invite token.

const PASSWORD = "Setup-Secret-77";
const INVITE_TOKEN = "inv_TOKEN_5f2c";

const mocks = vi.hoisted(() => ({
  userCount: 0,
  invitation: null as Record<string, unknown> | null,
  activity: [] as Record<string, unknown>[],
  created: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/db", () => {
  const select = () => {
    const chain: Record<string, unknown> = {};
    // hasAnyUser awaits `select().from()`; getInvitationByToken continues
    // with where().limit().
    chain.from = () =>
      Object.assign(Promise.resolve([{ value: mocks.userCount }]), chain);
    chain.where = () => chain;
    chain.limit = async () => (mocks.invitation ? [mocks.invitation] : []);
    return chain;
  };
  const update = () => {
    const chain: Record<string, unknown> = {};
    chain.set = () => chain;
    chain.where = async () => undefined;
    return chain;
  };
  return { db: { select, update } };
});
vi.mock("@/lib/activity", () => ({
  recordActivity: async (entry: Record<string, unknown>) => {
    mocks.activity.push(entry);
  },
}));
vi.mock("@/lib/activity-names", () => ({
  userNameOf: async (id: string | null | undefined) =>
    id === "inviter1" ? "Rina" : "",
}));
vi.mock("@/lib/auth", () => ({
  ALLOWED_EMAIL_DOMAIN: "example.com",
  isAllowedEmail: () => true,
  auth: {
    $context: Promise.resolve({
      password: {
        config: { minPasswordLength: 8, maxPasswordLength: 128 },
        hash: async () => "hashed",
      },
      internalAdapter: {
        createUser: async (user: Record<string, unknown>) => {
          mocks.created.push(user);
          return { id: "new1", ...user };
        },
        linkAccount: async () => undefined,
        findUserByEmail: async () => null,
        deleteUser: async () => undefined,
      },
    }),
  },
}));
vi.mock("@/lib/admins", () => ({ listActiveAdminIds: async () => [] }));
vi.mock("@/lib/email/send", () => ({ sendInvitationEmail: vi.fn() }));
vi.mock("@/lib/assignees", () => ({ assignableUsersWhere: vi.fn() }));
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));

import { acceptInvitation, createInitialUser } from "@/server/services/users";

beforeEach(() => {
  mocks.userCount = 0;
  mocks.invitation = null;
  mocks.activity.length = 0;
  mocks.created.length = 0;
});

describe("createInitialUser", () => {
  it("records the first admin under themself, without the password", async () => {
    const result = await createInitialUser({
      name: " Ana ",
      email: "Ana@Example.com",
      password: PASSWORD,
    });
    expect(result.success).toBe(true);
    expect(mocks.activity).toEqual([
      {
        actorId: "new1",
        action: "user.initialAdminCreated",
        entityType: "access",
        entityId: "new1",
        data: { user: "Ana", email: "ana@example.com", role: "admin" },
      },
    ]);
    expect(JSON.stringify(mocks.activity)).not.toContain(PASSWORD);
  });

  it("records nothing once setup is done", async () => {
    mocks.userCount = 1;
    const result = await createInitialUser({
      name: "Ana",
      email: "ana@example.com",
      password: PASSWORD,
    });
    expect(result.success).toBe(false);
    expect(mocks.activity).toEqual([]);
  });
});

describe("acceptInvitation", () => {
  const invitation = {
    id: "inv1",
    email: "dana@example.com",
    name: "Dana",
    role: "qa",
    token: INVITE_TOKEN,
    invitedById: "inviter1",
    expiresAt: new Date(Date.now() + 3_600_000),
    acceptedAt: null,
  };

  it("records the new user joining, without the password or invite token", async () => {
    mocks.invitation = invitation;
    const result = await acceptInvitation({
      token: INVITE_TOKEN,
      password: PASSWORD,
    });
    expect(result.success).toBe(true);
    expect(mocks.activity).toEqual([
      {
        actorId: "new1",
        action: "user.invitationAccepted",
        entityType: "access",
        entityId: "new1",
        data: {
          user: "Dana",
          email: "dana@example.com",
          role: "qa",
          invitationId: "inv1",
          inviter: "Rina",
        },
      },
    ]);
    const json = JSON.stringify(mocks.activity);
    expect(json).not.toContain(PASSWORD);
    expect(json).not.toContain(INVITE_TOKEN);
  });

  it("records nothing for an unknown invitation", async () => {
    const result = await acceptInvitation({
      token: INVITE_TOKEN,
      password: PASSWORD,
    });
    expect(result.success).toBe(false);
    expect(mocks.activity).toEqual([]);
  });
});
