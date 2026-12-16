import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type { OrgRole } from "@/lib/permissions";

// People, invitations and access for agents (batch 12b Task 5): the actions
// run the scope-taking cores the users, access and profile routes call
// (`…For(scope, …, via?)`), against a fake database that projects a row to
// the columns the query selects (so a core that selects the invitation's
// token would leak it here too). Every org right is strong except the user
// list and the access matrix: the invitation list reads under a strong-read
// grant, every write waits for its own strong approval, removals are
// irreversible. The self-protections (own role, own delete or offboard, the
// last admin) hold for the agent exactly as for the UI.

const ME = "0197f3a0-1b2c-7def-8000-0123456789a9";
const ANA = "0197f3a0-1b2c-7def-8000-0123456789b1";
const BEN = "0197f3a0-1b2c-7def-8000-0123456789b2";
const INVITATION = "0197f3a0-1b2c-7def-8000-0123456789c1";
const TOKEN = "f3b1c0de5ec2e7-live-invitation-token";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  activity: [] as Record<string, unknown>[],
  tables: new Map<string, Record<string, unknown>[]>(),
  /** The rows the next \`limit(1)\` lookups answer, in call order (the fake ignores \`where\`). */
  lookups: [] as Record<string, unknown>[][],
  selected: [] as { table: string; columns: string[] | null }[],
  writes: [] as { op: string; table: string }[],
  adminIds: [] as string[],
  deleted: [] as string[],
  failDelete: new Set<string>(),
  mails: [] as { to: string; url: string; inviter: string }[],
  mailFails: false,
  removedAvatars: [] as string[],
  /** What each update wrote, in call order. */
  sets: [] as { table: string; values: Record<string, unknown> }[],
  /** What Jira answers about an account id (lib/jira/accounts verifyJiraAccount). */
  jiraVerdict: "found" as "found" | "notConnected" | "unknown" | "checkFailed",
  jiraChecked: [] as string[],
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => {
    throw new Error("An agent call has no session");
  }),
  getServerSession: vi.fn(async () => null),
}));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.activity.push(input);
  },
}));

vi.mock("@/lib/db", async () => {
  const { getTableName: nameOf } = await import("drizzle-orm");
  const rowsOf = (table: unknown) =>
    state.tables.get(nameOf(table as never)) ?? [];
  const project = (rows: Record<string, unknown>[], columns: string[] | null) =>
    rows.map((row) =>
      columns
        ? Object.fromEntries(columns.map((c) => [c, row[c] ?? null]))
        : row
    );
  const query = (table: string, columns: string[] | null) => {
    let limited = false;
    const q: Record<string, unknown> = {};
    for (const m of ["where", "orderBy", "groupBy", "leftJoin"]) {
      q[m] = () => q;
    }
    q.limit = () => {
      limited = true;
      return q;
    };
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve(
        project(
          limited
            ? (state.lookups.shift() ?? [])
            : (state.tables.get(table) ?? []),
          columns
        )
      ).then(resolve);
    return q;
  };
  const write = (op: string) => (table: unknown) => {
    state.writes.push({ op, table: nameOf(table as never) });
    const q: Record<string, unknown> = {};
    q.set = (values: Record<string, unknown>) => {
      state.sets.push({ table: nameOf(table as never), values });
      return q;
    };
    q.values = async () => undefined;
    q.where = () => q;
    q.returning = async () =>
      op === "update" ? [{ id: ANA }] : rowsOf(table).map((r) => ({ ...r }));
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve(undefined).then(resolve);
    return q;
  };
  const handle: Record<string, unknown> = {
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        const name = nameOf(table as never);
        const columns = fields ? Object.keys(fields) : null;
        state.selected.push({ table: name, columns });
        return query(name, columns);
      },
    }),
    insert: write("insert"),
    update: write("update"),
    delete: write("delete"),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(handle),
  };
  return { db: handle, pgClient: vi.fn() };
});
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));
vi.mock("@/lib/admins", () => ({
  listActiveAdminIds: async () => state.adminIds,
}));
vi.mock("@/lib/auth", () => ({
  ALLOWED_EMAIL_DOMAIN: "acme.test",
  isAllowedEmail: (email: string) => email.endsWith("@acme.test"),
  auth: {
    $context: Promise.resolve({
      internalAdapter: {
        deleteUser: async (id: string) => {
          if (state.failDelete.has(id)) throw new Error("nope");
          state.deleted.push(id);
        },
      },
    }),
  },
}));
vi.mock("@/lib/assistant/file-store", () => ({
  uploadStorageKeysOfUser: vi.fn(async () => []),
  removeStoredUpload: vi.fn(async () => undefined),
}));
vi.mock("@/lib/email/send", () => ({
  sendInvitationEmail: vi.fn(
    async (
      to: string,
      data: { inviteUrl: string; inviterName: string }
    ): Promise<void> => {
      if (state.mailFails) throw new Error("smtp down");
      state.mails.push({ to, url: data.inviteUrl, inviter: data.inviterName });
    }
  ),
}));
vi.mock("@/lib/jira/accounts", () => ({
  verifyJiraAccount: vi.fn(async (accountId: string) => {
    state.jiraChecked.push(accountId);
    return state.jiraVerdict;
  }),
}));
vi.mock("@/lib/avatars", () => ({
  removeAvatar: vi.fn(async (userId: string) => {
    state.removedAvatars.push(userId);
  }),
}));

const consumed = vi.hoisted(() => ({
  consumedApproval: vi.fn(
    async (): Promise<{ strong: boolean } | null> => null
  ),
  verifiedStrongReadGrant: vi.fn(async () => false),
}));
vi.mock("@/lib/approvals/consumed", () => consumed);
const approvals = vi.hoisted(() => ({
  requestApproval: vi.fn(async () => ({
    id: "approval-1",
    url: "https://ops.example.com/approvals/approval-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
    reused: false,
  })),
  consumeApproval: vi.fn(
    async (): Promise<{ status: string; id?: string }> => ({ status: "none" })
  ),
  peekApproval: vi.fn(async () => "none"),
  activeStrongReadGrant: vi.fn(
    async (): Promise<{
      id: string;
      proof: { id: string; actionId: string; inputHash: string };
    } | null> => null
  ),
  recentlyDeniedStrongReadGrant: vi.fn(async () => null),
  requestStrongReadGrant: vi.fn(async () => ({
    id: "grant-1",
    url: "https://ops.example.com/approvals/grant-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
  })),
}));
vi.mock("@/lib/approvals/store", () => approvals);

const { REFUSALS } = await import("@/lib/actions/areas/people");
const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");
const users = await import("@/server/services/users");
const access = await import("@/server/services/access");
const profile = await import("@/server/services/profile");

function scopeOf(orgRole: OrgRole, strongSignIn?: boolean): AccessScope {
  return {
    userId: ME,
    orgRole,
    projectRoles: {},
    seesAllProjects: orgRole === "admin",
    ...(strongSignIn !== undefined && { strongSignIn }),
  };
}
const admin = scopeOf("admin");
const engineer = scopeOf("engineer");
const strongAdminUi = scopeOf("admin", true);
const weakAdminUi = scopeOf("admin", false);
const caller = (scope: AccessScope) => ({
  scope,
  via: VIA,
  bindingKey: "client-1",
});

function action(id: string) {
  const def = getAction(id);
  if (!def) throw new Error(`missing action ${id}`);
  return def;
}

/** A consumed approval the store reads back (strong or not). */
function approved(strong: boolean) {
  approvals.consumeApproval.mockResolvedValue({
    status: "consumed",
    id: "approval-7",
  });
  consumed.consumedApproval.mockResolvedValue({ strong });
}

/** An active strong-read grant the store confirms. */
function grant() {
  approvals.activeStrongReadGrant.mockResolvedValue({
    id: "grant-1",
    proof: { id: "grant-1", actionId: "grant.strongReads", inputHash: "g" },
  });
  consumed.verifiedStrongReadGrant.mockResolvedValue(true);
}

const person = (id: string, name: string, role = "qa"): Row => ({
  id,
  name,
  email: `${name.toLowerCase()}@acme.test`,
  emailVerified: true,
  image: null,
  title: null,
  role,
  banned: false,
  twoFactorEnabled: true,
  createdAt: new Date("2026-11-01T00:00:00Z"),
  lastActiveAt: null,
  projectCount: 0,
});

const invitationRow = (): Row => ({
  id: INVITATION,
  email: "newcomer@acme.test",
  name: "Newcomer",
  role: "qa",
  token: TOKEN,
  invitedById: ME,
  expiresAt: new Date("2026-12-10T00:00:00Z"),
  acceptedAt: null,
  createdAt: new Date("2026-12-08T00:00:00Z"),
});

beforeEach(() => {
  vi.clearAllMocks();
  state.activity = [];
  state.tables = new Map([
    ["users", [person(ME, "Admin", "admin"), person(ANA, "Ana")]],
    ["invitations", [invitationRow()]],
  ]);
  state.lookups = [];
  state.selected = [];
  state.writes = [];
  state.adminIds = [ME, BEN];
  state.deleted = [];
  state.failDelete = new Set();
  state.mails = [];
  state.mailFails = false;
  state.removedAvatars = [];
  state.sets = [];
  state.jiraVerdict = "found";
  state.jiraChecked = [];
  approvals.consumeApproval.mockResolvedValue({ status: "none" });
  approvals.activeStrongReadGrant.mockResolvedValue(null);
  consumed.consumedApproval.mockResolvedValue(null);
  consumed.verifiedStrongReadGrant.mockResolvedValue(false);
});

const IDS = [
  "people.listUsers",
  "people.accessMatrix",
  "people.listInvitations",
  "people.invite",
  "people.resendInvitation",
  "people.revokeInvitation",
  "people.bulkRevokeInvitations",
  "people.updateRole",
  "people.adminUpdateProfile",
  "people.adminRemoveAvatar",
  "people.offboard",
  "people.delete",
  "people.bulkDelete",
];
const REMOVALS = [
  "people.revokeInvitation",
  "people.bulkRevokeInvitations",
  "people.adminRemoveAvatar",
  "people.offboard",
  "people.delete",
  "people.bulkDelete",
];

describe("the people actions' definitions", () => {
  it("registers the thirteen actions under people:write for the writes, read for the weak reads", () => {
    for (const id of IDS) expect(action(id).area).toBe("people");
    expect(actionScope(action("people.listUsers"))).toBe("read");
    expect(actionScope(action("people.accessMatrix"))).toBe("read");
    for (const id of IDS.slice(3)) {
      expect(actionScope(action(id)), id).toBe("people:write");
    }
  });

  it("keeps only the user list and the access matrix weak", () => {
    for (const id of IDS) {
      const def = action(id);
      expect(def.strong, id).toBe(
        id !== "people.listUsers" && id !== "people.accessMatrix"
      );
    }
  });

  it("asks an approval for every write: strong, plus irreversible for removals", () => {
    for (const id of IDS.slice(3)) {
      const reasons = needsApproval(action(id), {}, null, admin).reasons;
      expect(reasons, id).toContain("strong");
      expect(reasons.includes("irreversible"), id).toBe(REMOVALS.includes(id));
    }
  });

  it("reads the invitation list under a strong-read grant, the user list freely", () => {
    expect(
      needsApproval(action("people.listUsers"), {}, null, admin).needed
    ).toBe(false);
    expect(
      needsApproval(action("people.listInvitations"), {}, null, admin).needed
    ).toBe(false);
  });
});

describe("the invitation list never carries a token", () => {
  it("selects explicit columns for the UI (a strong sign-in)", async () => {
    const rows = await users.listPendingInvitationsFor(strongAdminUi);
    expect(JSON.stringify(rows)).not.toContain(TOKEN);
    expect(rows[0]).toMatchObject({
      id: INVITATION,
      email: "newcomer@acme.test",
    });
    const selection = state.selected.find((s) => s.table === "invitations");
    expect(selection?.columns).not.toBeNull();
    expect(selection?.columns).not.toContain("token");
  });

  it("refuses the UI's weak sign-in", async () => {
    await expect(
      users.listPendingInvitationsFor(weakAdminUi)
    ).rejects.toMatchObject({ code: "strong_sign_in_required" });
  });

  it("asks a strong-read grant of an agent, then answers no token", async () => {
    const first = await runAgentAction(
      caller(admin),
      "people.listInvitations",
      {}
    );
    expect(first).toMatchObject({
      status: "approvalRequired",
      approvalId: "grant-1",
    });
    expect(approvals.requestApproval).not.toHaveBeenCalled();

    grant();
    const result = await runAgentAction(
      caller(admin),
      "people.listInvitations",
      {}
    );
    expect(result).toMatchObject({
      status: "ok",
      output: {
        invitations: [{ id: INVITATION, email: "newcomer@acme.test" }],
      },
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("refuses the core on a grant the store does not confirm", async () => {
    approvals.activeStrongReadGrant.mockResolvedValue({
      id: "grant-1",
      proof: { id: "grant-1", actionId: "grant.strongReads", inputHash: "g" },
    });
    expect(
      await runAgentAction(caller(admin), "people.listInvitations", {})
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
  });

  it("refuses an engineer (no user:invite) before any grant", async () => {
    expect(
      await runAgentAction(caller(engineer), "people.listInvitations", {})
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestStrongReadGrant).not.toHaveBeenCalled();
  });
});

describe("the weak reads", () => {
  it("lists the people for an admin without a grant", async () => {
    const result = await runAgentAction(caller(admin), "people.listUsers", {});
    expect(result).toMatchObject({
      status: "ok",
      output: {
        users: [
          { id: ME, role: "admin", twoFactorEnabled: true },
          { id: ANA, name: "Ana", email: "ana@acme.test" },
        ],
      },
    });
    expect(approvals.requestStrongReadGrant).not.toHaveBeenCalled();
  });

  it("answers the access matrix by person id", async () => {
    state.tables.set("projects", [{ id: "p1", key: "ACME", name: "Acme" }]);
    state.tables.set("project_members", [{ userId: ANA, projectId: "p1" }]);
    expect(
      await runAgentAction(caller(admin), "people.accessMatrix", {})
    ).toMatchObject({
      status: "ok",
      output: {
        projects: [{ id: "p1", key: "ACME", name: "Acme" }],
        memberships: { [ANA]: ["p1"] },
      },
    });
  });

  it("refuses an engineer the user list", async () => {
    expect(
      await runAgentAction(caller(engineer), "people.listUsers", {})
    ).toMatchObject({ status: "refused", code: "forbidden" });
  });
});

describe("inviting", () => {
  const input = { email: "New@Acme.test", name: " Newcomer ", role: "qa" };

  it("waits for a strong approval, then mails the link and answers none", async () => {
    expect(
      await runAgentAction(caller(admin), "people.invite", input)
    ).toMatchObject({ status: "approvalRequired", approvalId: "approval-1" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ strong: true })
    );
    expect(state.mails).toEqual([]);

    approved(true);
    const result = await runAgentAction(caller(admin), "people.invite", input);
    expect(result).toEqual({
      status: "ok",
      output: { email: "new@acme.test", role: "qa" },
    });
    expect(state.mails).toHaveLength(1);
    expect(state.mails[0]?.url).toMatch(/\/accept-invite\/[0-9a-f]{64}$/);
    expect(JSON.stringify(result)).not.toContain("accept-invite");
    expect(state.activity[0]).toMatchObject({
      action: "user.invited",
      actorId: ME,
      data: expect.objectContaining({
        email: "new@acme.test",
        role: "qa",
        viaChannel: "mcp",
        approvalId: "approval-7",
      }),
    });
  });

  it("refuses an approval decided without a strong sign-in", async () => {
    approved(false);
    expect(
      await runAgentAction(caller(admin), "people.invite", input)
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
    expect(state.writes).toEqual([]);
  });

  it("refuses a role no one holds before any approval", async () => {
    expect(
      await runAgentAction(caller(admin), "people.invite", {
        ...input,
        role: "owner",
      })
    ).toMatchObject({ status: "refused", code: "invalidInput" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("refuses another domain and a registered email as the UI does", async () => {
    approved(true);
    expect(
      await runAgentAction(caller(admin), "people.invite", {
        ...input,
        email: "someone@other.example",
      })
    ).toMatchObject({
      status: "refused",
      code: "domainNotAllowed",
      params: { domain: "acme.test" },
    });
    state.lookups = [[{ id: ANA }]];
    expect(
      await runAgentAction(caller(admin), "people.invite", {
        ...input,
        email: "ana@acme.test",
      })
    ).toMatchObject({ status: "refused", code: "emailAlreadyRegistered" });
    expect(state.mails).toEqual([]);
  });

  it("answers the same refusals for the UI's session scope", async () => {
    state.lookups = [[{ id: ANA }]];
    expect(
      await users.inviteUserFor(strongAdminUi, {
        ...input,
        email: "ana@acme.test",
      })
    ).toEqual({ ok: false, error: "emailAlreadyRegistered" });
    expect(await users.inviteUserFor(strongAdminUi, input)).toMatchObject({
      ok: true,
    });
    // A UI call records no via.
    expect(state.activity[0]?.data).not.toHaveProperty("viaChannel");
    await expect(users.inviteUserFor(weakAdminUi, input)).rejects.toMatchObject(
      { code: "strong_sign_in_required" }
    );
  });

  it("refuses when the email cannot be sent (the invitation stays stored)", async () => {
    approved(true);
    state.mailFails = true;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(
      await runAgentAction(caller(admin), "people.invite", input)
    ).toMatchObject({ status: "refused", code: "emailSendFailed" });
    expect(state.activity).toEqual([]);
  });

  it("resends with a new token and answers none of it", async () => {
    approved(true);
    state.lookups = [[invitationRow()], []];
    const result = await runAgentAction(
      caller(admin),
      "people.resendInvitation",
      {
        invitationId: INVITATION,
      }
    );
    expect(result).toEqual({
      status: "ok",
      output: { email: "newcomer@acme.test" },
    });
    expect(state.mails[0]?.url).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain("accept-invite");
    expect(state.activity[0]).toMatchObject({
      action: "user.invitationResent",
    });
  });

  it("refuses to resend an unknown or accepted invitation", async () => {
    approved(true);
    expect(
      await runAgentAction(caller(admin), "people.resendInvitation", {
        invitationId: INVITATION,
      })
    ).toMatchObject({ status: "refused", code: "invitationInvalid" });
  });

  it("revokes one and many only after a strong approval, recording each", async () => {
    const one = { invitationId: INVITATION };
    expect(
      await runAgentAction(caller(admin), "people.revokeInvitation", one)
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        reasons: expect.arrayContaining(["irreversible", "strong"]),
      })
    );
    approved(true);
    expect(
      await runAgentAction(caller(admin), "people.revokeInvitation", one)
    ).toEqual({ status: "ok", output: { revoked: 1 } });
    expect(
      await runAgentAction(caller(admin), "people.bulkRevokeInvitations", {
        invitationIds: [INVITATION],
      })
    ).toEqual({ status: "ok", output: { revoked: 1 } });
    expect(state.activity.map((a) => a.action)).toEqual([
      "user.invitationRevoked",
      "user.invitationRevoked",
    ]);
    expect(state.activity[0]?.data).toMatchObject({ viaChannel: "mcp" });
  });
});

describe("changing a role", () => {
  it("needs a strong approval to make an admin, then records the change", async () => {
    const input = { userId: ANA, role: "admin" };
    expect(
      await runAgentAction(caller(admin), "people.updateRole", input)
    ).toMatchObject({ status: "approvalRequired", approvalId: "approval-1" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ strong: true })
    );
    expect(state.writes).toEqual([]);

    approved(true);
    state.lookups = [[{ role: "qa", name: "Ana" }]];
    expect(
      await runAgentAction(caller(admin), "people.updateRole", input)
    ).toEqual({ status: "ok", output: { from: "qa", to: "admin" } });
    expect(state.writes).toEqual([{ op: "update", table: "users" }]);
    expect(state.activity[0]).toMatchObject({
      action: "user.roleChanged",
      entityId: ANA,
      data: expect.objectContaining({
        from: "qa",
        to: "admin",
        viaChannel: "mcp",
      }),
    });
  });

  it("refuses an approval that is not strong", async () => {
    approved(false);
    expect(
      await runAgentAction(caller(admin), "people.updateRole", {
        userId: ANA,
        role: "admin",
      })
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
    expect(state.writes).toEqual([]);
  });

  it("refuses the agent's own person with the UI's refusal", async () => {
    approved(true);
    expect(
      await runAgentAction(caller(admin), "people.updateRole", {
        userId: ME,
        role: "qa",
      })
    ).toMatchObject({ status: "refused", code: "cannotChangeOwnRole" });
    expect(
      await users.updateUserRoleFor(strongAdminUi, { userId: ME, role: "qa" })
    ).toEqual({ ok: false, error: "cannotChangeOwnRole" });
    expect(state.writes).toEqual([]);
  });

  it("refuses to demote the last admin", async () => {
    approved(true);
    state.adminIds = [ANA];
    expect(
      await runAgentAction(caller(admin), "people.updateRole", {
        userId: ANA,
        role: "qa",
      })
    ).toMatchObject({ status: "refused", code: "cannotRemoveLastAdmin" });
    expect(state.writes).toEqual([]);
  });

  it("refuses a role without user:set-role before any approval", async () => {
    expect(
      await runAgentAction(caller(engineer), "people.updateRole", {
        userId: ANA,
        role: "qa",
      })
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });
});

describe("offboarding and deleting", () => {
  it("offboards after a strong approval and records the memberships dropped", async () => {
    state.tables.set("project_members", [{ projectId: "p1" }]);
    expect(
      await runAgentAction(caller(admin), "people.offboard", { userId: ANA })
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        reasons: expect.arrayContaining(["irreversible", "strong"]),
      })
    );
    approved(true);
    state.lookups = [[{ email: "ana@acme.test", name: "Ana" }]];
    expect(
      await runAgentAction(caller(admin), "people.offboard", { userId: ANA })
    ).toEqual({ status: "ok", output: { user: "Ana", memberships: 1 } });
    expect(state.activity[0]).toMatchObject({
      action: "user.offboarded",
      data: expect.objectContaining({ memberships: 1, viaChannel: "mcp" }),
    });
  });

  it("refuses to offboard the last admin, the agent's own person or an unknown one", async () => {
    approved(true);
    state.adminIds = [ANA];
    expect(
      await runAgentAction(caller(admin), "people.offboard", { userId: ANA })
    ).toMatchObject({ status: "refused", code: "cannotOffboardLastAdmin" });
    expect(
      await runAgentAction(caller(admin), "people.offboard", { userId: ME })
    ).toMatchObject({ status: "refused", code: "cannotOffboardSelf" });
    state.adminIds = [ME, BEN];
    expect(
      await runAgentAction(caller(admin), "people.offboard", { userId: ANA })
    ).toMatchObject({ status: "refused", code: "unknownUser" });
    expect(state.writes).toEqual([]);
  });

  it("refuses the UI the same last-admin offboarding", async () => {
    state.adminIds = [ANA];
    expect(await access.offboardUserFor(strongAdminUi, ANA)).toEqual({
      ok: false,
      error: "cannotOffboardLastAdmin",
    });
  });

  it("deletes after a strong approval and never the agent's own account", async () => {
    approved(true);
    state.lookups = [[{ name: "Ana", email: "ana@acme.test" }]];
    expect(
      await runAgentAction(caller(admin), "people.delete", { userId: ANA })
    ).toEqual({ status: "ok", output: {} });
    expect(state.deleted).toEqual([ANA]);
    expect(state.activity[0]).toMatchObject({
      action: "user.deleted",
      data: expect.objectContaining({ user: "Ana", viaChannel: "mcp" }),
    });
    expect(
      await runAgentAction(caller(admin), "people.delete", { userId: ME })
    ).toMatchObject({ status: "refused", code: "cannotDeleteSelf" });
    expect(state.deleted).toEqual([ANA]);
  });

  it("bulk-deletes: skips the agent's own account and reports the failures", async () => {
    approved(true);
    state.failDelete.add(BEN);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    state.tables.set("users", [
      person(ME, "Admin", "admin"),
      person(ANA, "Ana"),
      person(BEN, "Ben"),
    ]);
    expect(
      await runAgentAction(caller(admin), "people.bulkDelete", {
        userIds: [ME, ANA, BEN],
      })
    ).toEqual({
      status: "ok",
      output: { deleted: 1, skippedSelf: true, failedIds: [BEN] },
    });
    expect(state.deleted).toEqual([ANA]);
  });
});

describe("another person's profile", () => {
  it("changes the name and title after a strong approval", async () => {
    const input = { userId: ANA, name: " Ana  Acme ", title: " Lead " };
    expect(
      await runAgentAction(caller(admin), "people.adminUpdateProfile", input)
    ).toMatchObject({ status: "approvalRequired" });
    approved(true);
    expect(
      await runAgentAction(caller(admin), "people.adminUpdateProfile", input)
    ).toMatchObject({
      status: "ok",
      output: { name: "Ana Acme", title: "Lead" },
    });
    expect(state.activity[0]).toMatchObject({
      action: "profile.updated",
      entityId: ANA,
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
  });

  it("refuses a blank name", async () => {
    approved(true);
    expect(
      await runAgentAction(caller(admin), "people.adminUpdateProfile", {
        userId: ANA,
        name: "   ",
        title: null,
      })
    ).toMatchObject({ status: "refused", code: "nameRequired" });
  });

  it("removes the avatar only after a strong, irreversible approval", async () => {
    expect(
      await runAgentAction(caller(admin), "people.adminRemoveAvatar", {
        userId: ANA,
      })
    ).toMatchObject({ status: "approvalRequired" });
    expect(state.removedAvatars).toEqual([]);
    approved(true);
    state.lookups = [[{ name: "Ana" }]];
    expect(
      await runAgentAction(caller(admin), "people.adminRemoveAvatar", {
        userId: ANA,
      })
    ).toEqual({ status: "ok", output: {} });
    expect(state.removedAvatars).toEqual([ANA]);
  });

  it("serves the UI's strong scope the same cores", async () => {
    expect(
      await profile.adminUpdateProfileFor(strongAdminUi, {
        userId: ANA,
        name: "Ana",
        title: null,
      })
    ).toMatchObject({ ok: true });
    await expect(
      profile.adminRemoveAvatarFor(weakAdminUi, { userId: ANA })
    ).rejects.toMatchObject({ code: "strong_sign_in_required" });
  });
});

describe("another person's Jira account", () => {
  const JIRA_ID = "5f0c0ffee0ddba11ac0ffee1";
  const userSets = () =>
    state.sets.filter((w) => w.table === "users").map((w) => w.values);

  it("saves an id Jira knows after a strong approval, and audits the field", async () => {
    const input = { userId: ANA, jiraAccountId: ` ${JIRA_ID} ` };
    expect(
      await runAgentAction(caller(admin), "people.adminUpdateProfile", input)
    ).toMatchObject({ status: "approvalRequired" });
    expect(state.jiraChecked).toEqual([]);
    approved(true);
    expect(
      await runAgentAction(caller(admin), "people.adminUpdateProfile", input)
    ).toMatchObject({ status: "ok", output: { jiraAccountId: JIRA_ID } });
    expect(state.jiraChecked).toEqual([JIRA_ID]);
    expect(userSets()).toEqual([
      expect.objectContaining({
        jiraAccountId: JIRA_ID,
        jiraAccountCheckedAt: expect.any(Date),
      }),
    ]);
    expect(userSets()[0]).not.toHaveProperty("name");
    expect(userSets()[0]).not.toHaveProperty("title");
    expect(state.activity[0]).toMatchObject({
      action: "profile.updated",
      entityId: ANA,
      data: expect.objectContaining({
        fields: "jiraAccountId",
        viaChannel: "mcp",
      }),
    });
  });

  it.each([
    ["unknown", "jiraAccountUnknown"],
    ["notConnected", "jiraNotConnected"],
    ["checkFailed", "jiraAccountCheckFailed"],
  ] as const)(
    "refuses an id Jira answers %s for with %s and saves nothing",
    async (verdict, code) => {
      approved(true);
      state.jiraVerdict = verdict;
      expect(
        await runAgentAction(caller(admin), "people.adminUpdateProfile", {
          userId: ANA,
          jiraAccountId: "nobody",
        })
      ).toMatchObject({ status: "refused", code });
      expect(userSets()).toEqual([]);
      expect(state.activity).toEqual([]);
    }
  );

  it("unlinks on an empty string or null without asking Jira", async () => {
    approved(true);
    for (const jiraAccountId of ["  ", null]) {
      expect(
        await runAgentAction(caller(admin), "people.adminUpdateProfile", {
          userId: ANA,
          jiraAccountId,
        })
      ).toMatchObject({ status: "ok", output: { jiraAccountId: null } });
    }
    expect(state.jiraChecked).toEqual([]);
    // Marked checked, so the next sweep does not re-link it by email at once.
    expect(userSets()).toEqual([
      expect.objectContaining({
        jiraAccountId: null,
        jiraAccountCheckedAt: expect.any(Date),
      }),
      expect.objectContaining({
        jiraAccountId: null,
        jiraAccountCheckedAt: expect.any(Date),
      }),
    ]);
  });

  it("leaves the lookup mark alone when only the name changes", async () => {
    approved(true);
    expect(
      await runAgentAction(caller(admin), "people.adminUpdateProfile", {
        userId: ANA,
        name: "Ana Maria",
      })
    ).toMatchObject({ status: "ok" });
    expect(userSets()[0]).not.toHaveProperty("jiraAccountCheckedAt");
  });

  it("refuses an engineer (no user:update) before Jira is asked", async () => {
    expect(
      await runAgentAction(caller(engineer), "people.adminUpdateProfile", {
        userId: ANA,
        jiraAccountId: JIRA_ID,
      })
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(state.jiraChecked).toEqual([]);
    expect(userSets()).toEqual([]);
  });

  it("refuses an update that changes nothing", async () => {
    approved(true);
    expect(
      await runAgentAction(caller(admin), "people.adminUpdateProfile", {
        userId: ANA,
      })
    ).toMatchObject({ status: "refused", code: "invalidInput" });
  });

  it("serves the UI's strong scope the same core, and refuses a weak one", async () => {
    expect(
      await profile.adminUpdateProfileFor(strongAdminUi, {
        userId: ANA,
        jiraAccountId: JIRA_ID,
      })
    ).toMatchObject({ ok: true, jiraAccountId: JIRA_ID });
    await expect(
      profile.adminUpdateProfileFor(weakAdminUi, {
        userId: ANA,
        jiraAccountId: JIRA_ID,
      })
    ).rejects.toMatchObject({ code: "strong_sign_in_required" });
  });
});

describe("the refusal codes", () => {
  it.each(["ar", "en", "es", "id", "zh"])(
    "words every code the people actions can emit in %s",
    (locale) => {
      const messages = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as { actionErrors?: Record<string, unknown> };
      for (const code of Object.keys(REFUSALS)) {
        expect(messages.actionErrors?.[code], `${locale} ${code}`).toBeTypeOf(
          "string"
        );
      }
    }
  );

  it("refuses to delete an unknown person without deleting", async () => {
    approved(true);
    expect(
      await runAgentAction(caller(admin), "people.delete", { userId: ANA })
    ).toMatchObject({ status: "refused", code: "unknownUser" });
    expect(state.deleted).toEqual([]);
  });
});
