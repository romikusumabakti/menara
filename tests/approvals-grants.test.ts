import { readFileSync } from "node:fs";
import { IntlMessageFormat } from "intl-messageformat";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { applyBranding } from "@/i18n/branding";
import { locales } from "@/i18n/locales";

// Strong-read grants on the person's side (batch 12b), with the store
// mocked: a grant is decided like any strong approval (a weak session
// cannot approve it), its owner alone revokes it (POST
// /api/approvals/:id/revoke; anyone else gets a 404), only while it is
// active (approvalNotRevocable otherwise), audited as approval.revoked. And
// the words: the grant's card, the revoke refusal and activity row, and the
// new MCP scopes' consent labels in all five locales; every registered
// non-read action maps to a scope at boot. The store's SQL is proven in
// tests/approvals-scratch.test.ts.

const OWNER = "0197f3a0-1b2c-7def-8000-0000000000b1";
const OTHER = "0197f3a0-1b2c-7def-8000-0000000000b2";
const GRANT = "0197f3a0-1b2c-7def-8000-0000000000d9";

const state = vi.hoisted(() => ({
  signedIn: true,
  userId: "0197f3a0-1b2c-7def-8000-0000000000b1",
  signInMethod: "passkey" as string | null,
  impersonatedBy: null as string | null,
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", async () => {
  const { HTTPException } = await import("hono/http-exception");
  const session = async () => {
    if (!state.signedIn) {
      throw new HTTPException(401, { message: "Unauthorized" });
    }
    return {
      user: { id: state.userId, role: "engineer" },
      session: {
        signInMethod: state.signInMethod,
        impersonatedBy: state.impersonatedBy,
      },
    };
  };
  return { requireSession: vi.fn(session), getServerSession: vi.fn(session) };
});

type View = {
  id: string;
  kind: "call" | "strongReads";
  status: string;
  actionId: string;
  strong: boolean;
  channel: "mcp" | "assistant";
  clientName: string | null;
  revokedAt: string | null;
};

const grant = vi.hoisted(() => ({
  view: null as null | View,
  owner: "",
  active: true,
}));

const store = vi.hoisted(() => ({
  expireStaleApprovals: vi.fn(async () => 0),
  findOwnedApproval: vi.fn(async (userId: string, id: string) =>
    grant.view && grant.view.id === id && grant.owner === userId
      ? { view: grant.view, lapsed: false }
      : null
  ),
  setApprovalDecision: vi.fn(
    async (_id: string, _userId: string, status: string) => {
      if (grant.view?.status !== "pending") return null;
      grant.view = { ...grant.view, status };
      return grant.view;
    }
  ),
  revokeStrongReadGrant: vi.fn(async (id: string, userId: string) => {
    const view = grant.view;
    if (
      !view ||
      view.id !== id ||
      grant.owner !== userId ||
      view.kind !== "strongReads" ||
      view.status !== "approved" ||
      !grant.active
    ) {
      return null;
    }
    grant.view = {
      ...view,
      status: "revoked",
      revokedAt: "2026-12-08T09:10:00.000Z",
    };
    return grant.view;
  }),
}));
vi.mock("@/lib/approvals/store", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...store,
}));

const activity = vi.hoisted(() => ({ recordActivity: vi.fn(async () => {}) }));
vi.mock("@/lib/activity", () => activity);

const { app } = await import("@/server/app");

const send = (method: string, path: string, body?: unknown) =>
  app.request(`/api/approvals${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const revoke = (id = GRANT) => send("POST", `/${id}/revoke`);

function seed(overrides: Partial<View> = {}, owner = OWNER) {
  grant.view = {
    id: GRANT,
    kind: "strongReads",
    status: "approved",
    actionId: "grant.strongReads",
    strong: true,
    channel: "mcp",
    clientName: "ACME Agent",
    revokedAt: null,
    ...overrides,
  };
  grant.owner = owner;
  grant.active = true;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.signedIn = true;
  state.userId = OWNER;
  state.signInMethod = "passkey";
  state.impersonatedBy = null;
  seed();
});

describe("POST /api/approvals/:id/revoke", () => {
  it("revokes the owner's active grant and audits it", async () => {
    const res = await revoke();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: GRANT,
      status: "revoked",
      revokedAt: "2026-12-08T09:10:00.000Z",
    });
    expect(store.revokeStrongReadGrant).toHaveBeenCalledWith(GRANT, OWNER);
    expect(activity.recordActivity).toHaveBeenCalledWith({
      actorId: OWNER,
      action: "approval.revoked",
      entityType: "approval",
      entityId: GRANT,
      data: {
        action: "grant.strongReads",
        channel: "mcp",
        client: "ACME Agent",
      },
    });
  });

  it("works on a weak session too: it only takes access away", async () => {
    state.signInMethod = "password";
    expect((await revoke()).status).toBe(200);
  });

  it("answers 401 without a session and 404 to anyone but the owner", async () => {
    state.signedIn = false;
    expect((await revoke()).status).toBe(401);
    state.signedIn = true;
    state.userId = OTHER;
    expect((await revoke()).status).toBe(404);
    expect(store.revokeStrongReadGrant).not.toHaveBeenCalled();
    expect(grant.view?.status).toBe("approved");
  });

  it("refuses anything but an active grant", async () => {
    for (const overrides of [
      { kind: "call" as const, actionId: "database.drop" },
      { status: "pending" },
      { status: "denied" },
      { status: "expired" },
      { status: "revoked" },
    ]) {
      seed(overrides);
      const res = await revoke();
      expect(res.status, JSON.stringify(overrides)).toBe(409);
      expect(await res.json()).toMatchObject({
        code: "approvalNotRevocable",
        params: { approvalId: GRANT },
      });
    }
    // Approved but past its 30 minutes.
    seed();
    grant.active = false;
    expect(await (await revoke()).json()).toMatchObject({
      code: "approvalNotRevocable",
    });
    expect(activity.recordActivity).not.toHaveBeenCalled();
  });

  it("refuses an admin impersonating the owner", async () => {
    state.impersonatedBy = OTHER;
    expect(await (await revoke()).json()).toMatchObject({
      code: "approvalImpersonation",
    });
    expect(store.revokeStrongReadGrant).not.toHaveBeenCalled();
  });
});

describe("GET /api/approvals/:id while impersonating", () => {
  it("asks the store for the list form (sealed params hidden) only then", async () => {
    for (const kind of ["call", "strongReads"] as const) {
      seed({ kind, status: "pending" });
      state.impersonatedBy = null;
      expect((await send("GET", `/${GRANT}`)).status).toBe(200);
      expect(store.findOwnedApproval).toHaveBeenLastCalledWith(OWNER, GRANT, {
        listed: false,
      });
      state.impersonatedBy = OTHER;
      expect((await send("GET", `/${GRANT}`)).status).toBe(200);
      expect(store.findOwnedApproval).toHaveBeenLastCalledWith(OWNER, GRANT, {
        listed: true,
      });
    }
  });
});

describe("deciding a grant", () => {
  it("needs a strong sign-in to approve; the grant stays pending", async () => {
    seed({ status: "pending" });
    state.signInMethod = "password";
    const res = await send("POST", `/${GRANT}/decide`, {
      decision: "approve",
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: "strong_sign_in_required",
    });
    expect(store.setApprovalDecision).not.toHaveBeenCalled();
    expect(grant.view?.status).toBe("pending");
    state.signInMethod = "passkey";
    expect(
      await (
        await send("POST", `/${GRANT}/decide`, { decision: "approve" })
      ).json()
    ).toMatchObject({ status: "approved" });
  });
});

describe("the grant's request", () => {
  it("is a strong approval of the binding showing its 30-minute scope", async () => {
    const actual = await vi.importActual<
      typeof import("@/lib/approvals/store")
    >("@/lib/approvals/store");
    expect(actual.STRONG_READ_GRANT_TTL_MS).toBe(30 * 60 * 1000);
    expect(actual.STRONG_READ_GRANT_ACTION_ID).toBe("grant.strongReads");
    expect(actual.STRONG_READ_GRANT_INPUT_HASH).toBe("grant");
    expect(actual.STRONG_READ_GRANT_SUMMARY).toEqual({
      titleKey: "approvals.grant.strongReads",
      params: { minutes: 30 },
    });
  });
});

describe("scopes", () => {
  it("maps every registered non-read action to a scope at boot", async () => {
    await import("@/lib/actions/index");
    const { listActions } = await import("@/lib/actions/registry");
    const { actionScope, mayWrite } = await import("@/lib/mcp/tool-access");
    const writes = listActions().filter(mayWrite);
    expect(writes.length).toBeGreaterThan(0);
    for (const def of writes) {
      expect(() => actionScope(def), def.id).not.toThrow();
    }
  });

  it("gives each new area its write scope", async () => {
    const { actionScope } = await import("@/lib/mcp/tool-access");
    const { defineAction } = await import("@/lib/actions/define");
    const expected = {
      variables: "variables:write",
      servers: "servers:write",
      files: "files:write",
      commands: "commands:run",
      people: "people:write",
      projects: "people:write",
      profile: "profile:write",
      chat: "chat:write",
      mail: "mail:write",
      admin: "admin:write",
    } as const;
    for (const [area, scope] of Object.entries(expected)) {
      const def = defineAction({
        id: "probe.write",
        area: area as keyof typeof expected,
        titleKey: "probe",
        description: "Probe.",
        input: z.object({}),
        permission: { signedIn: true },
        strong: false,
        environment: "none",
        risk: "write",
        summary: () => ({ titleKey: "probe", params: {} }),
        run: async () => null,
      });
      expect(actionScope(def), area).toBe(scope);
    }
  });

  it("lists the newer scopes with their consent labels", async () => {
    const { MCP_SCOPES, MCP_SCOPE_MESSAGES } = await import("@/lib/mcp/scopes");
    for (const scope of [
      "variables:write",
      "servers:write",
      "files:write",
      "commands:run",
      "people:write",
      "profile:write",
      "chat:read",
      "chat:write",
      "mail:write",
      "admin:write",
    ] as const) {
      expect(MCP_SCOPES).toContain(scope);
      expect(MCP_SCOPE_MESSAGES[scope]).toMatch(/^scope[A-Z]/);
    }
  });
});

type Messages = Record<string, Record<string, unknown>>;
const messages = (locale: string): Messages =>
  JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));

function format(text: unknown, locale: string, params = {}): string {
  expect(typeof text).toBe("string");
  expect(String(text).trim()).not.toBe("");
  expect(String(text)).not.toMatch(/<[a-z]+>/i);
  expect(String(text)).not.toMatch(/\bpanel\b/i);
  return String(
    new IntlMessageFormat(
      applyBranding(String(text), {
        appName: "Menara",
        companyName: null,
        allowedEmailDomain: "example.com",
      }),
      locale
    ).format(params)
  );
}

const NEW_SCOPE_KEYS = [
  "scopeVariablesWrite",
  "scopeServersWrite",
  "scopeFilesWrite",
  "scopeCommandsRun",
  "scopePeopleWrite",
  "scopeProfileWrite",
  "scopeMailWrite",
  "scopeAdminWrite",
] as const;

describe("grant and scope messages", () => {
  for (const locale of locales) {
    it(`${locale} words the grant's card`, () => {
      const approvals = messages(locale).approvals as {
        grant: Record<string, string>;
        status: Record<string, string>;
        reasons: Record<string, string>;
        revoke: string;
        revoked: string;
        revokeFailed: string;
      };
      expect(
        format(approvals.grant.strongReads, locale, { minutes: 30 })
      ).toMatch(/30/);
      for (const channel of ["mcp", "assistant"]) {
        const text = format(approvals.grant.scope, locale, {
          minutes: 30,
          channel,
          client: "ACME Agent",
        });
        expect(text).toMatch(/30/);
        if (channel === "mcp") expect(text).toContain("ACME Agent");
        else expect(text).not.toContain("ACME Agent");
      }
      expect(
        format(approvals.grant.activeFor, locale, { time: "29:59" })
      ).toContain("29:59");
      expect(format(approvals.grant.approved, locale, { minutes: 30 })).toMatch(
        /30/
      );
      format(approvals.status.revoked, locale);
      format(approvals.reasons.strongRead, locale);
      format(approvals.revoke, locale);
      format(approvals.revoked, locale);
      format(approvals.revokeFailed, locale);
    });

    it(`${locale} words the revoke refusal, its activity row and the new scopes`, () => {
      const m = messages(locale);
      format(m.actionErrors?.approvalNotRevocable, locale, {
        approvalId: "a1",
      });
      const row = format(m.activity?.approvalRevoked, locale, {
        actor: "Ada",
        action: "grant.strongReads",
        channel: "mcp",
        client: "ACME Agent",
      });
      expect(row).toContain("Ada");
      expect(row).toContain("ACME Agent");
      for (const channel of ["mcp", "assistant"]) {
        const ended = format(m.activity?.approvalGrantEnded, locale, {
          actor: "Ada",
          channel,
          client: "ACME Agent",
        });
        expect(ended).toContain("Ada");
        if (channel === "mcp") expect(ended).toContain("ACME Agent");
        else expect(ended).not.toContain("ACME Agent");
      }
      for (const key of NEW_SCOPE_KEYS) {
        format(m.oauthConsent?.[key], locale);
      }
    });
  }

  it("id is translated, not a copy of en", () => {
    const en = messages("en");
    const id = messages("id");
    expect(id.actionErrors?.approvalNotRevocable).not.toBe(
      en.actionErrors?.approvalNotRevocable
    );
    expect(id.activity?.approvalRevoked).not.toBe(en.activity?.approvalRevoked);
    expect(id.activity?.approvalGrantEnded).not.toBe(
      en.activity?.approvalGrantEnded
    );
    expect(
      (id.approvals as { grant: Record<string, string> }).grant.scope
    ).not.toBe((en.approvals as { grant: Record<string, string> }).grant.scope);
    for (const key of NEW_SCOPE_KEYS) {
      expect(id.oauthConsent?.[key], key).not.toBe(en.oauthConsent?.[key]);
    }
  });
});

describe("the revoked activity row", () => {
  it("belongs to the instance area and is rendered by the feed", async () => {
    const { activityArea } = await import("@/lib/activity-areas");
    expect(activityArea("approval.revoked")).toBe("instance");
    const feed = readFileSync(
      "web/routes/$locale/_app/-components/admin/activity-feed.tsx",
      "utf8"
    );
    expect(feed).toContain('case "approval.revoked"');
    expect(feed).toContain('t("approvalRevoked"');
    expect(activityArea("approval.grantEnded")).toBe("instance");
    expect(feed).toContain('case "approval.grantEnded"');
    expect(feed).toContain('t("approvalGrantEnded"');
  });
});
