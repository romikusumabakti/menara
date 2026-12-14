import { beforeEach, describe, expect, it, vi } from "vitest";

// The approval routes (server/routes/approvals.ts) and the decisions behind
// them (lib/approvals/decide.ts), with the store mocked: only the owner sees
// or decides an approval (anyone else gets a 404), a decided one is decided
// once (approvalAlreadyDecided), a lapsed one is marked expired
// (approvalExpired), a strong one needs a strong sign-in at decision time
// (coded refusal, the row stays pending), an admin impersonating the owner
// cannot decide, and each decision is audited. The store's SQL is proven in
// tests/approvals-scratch.test.ts.

const OWNER = "0197f3a0-1b2c-7def-8000-0000000000b1";
const OTHER = "0197f3a0-1b2c-7def-8000-0000000000b2";
const APPROVAL = "0197f3a0-1b2c-7def-8000-0000000000d1";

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
  status: string;
  actionId: string;
  strong: boolean;
  channel: "mcp" | "assistant";
  bindingKey: string;
  clientName: string | null;
  conversationId: string | null;
  kind: "call" | "strongReads";
};

const rows = vi.hoisted(
  () => new Map<string, { view: View; owner: string; lapsed: boolean }>()
);

const store = vi.hoisted(() => ({
  expireStaleApprovals: vi.fn(async () => 0),
  findOwnedApproval: vi.fn(async (userId: string, id: string) => {
    const row = rows.get(id);
    return row && row.owner === userId
      ? { view: row.view, lapsed: row.lapsed }
      : null;
  }),
  listOpenApprovals: vi.fn(
    async (
      userId: string,
      options: {
        binding?: { channel: string; bindingKey: string };
        kind?: string;
        opened?: boolean;
      } = {}
    ) =>
      [...rows.values()]
        .filter(
          (r) =>
            r.owner === userId &&
            r.view.status === "pending" &&
            !r.lapsed &&
            (!options.kind || r.view.kind === options.kind) &&
            (!options.binding ||
              (r.view.channel === options.binding.channel &&
                r.view.bindingKey === options.binding.bindingKey))
        )
        .map((r) => r.view)
  ),
  setApprovalDecision: vi.fn(
    async (id: string, _userId: string, status: "approved" | "denied") => {
      const row = rows.get(id);
      if (row?.view.status !== "pending" || row.lapsed) return null;
      row.view = { ...row.view, status };
      return row.view;
    }
  ),
  continueAssistantTurns: vi.fn(async () => {}),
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
const decide = (decision: unknown, id = APPROVAL) =>
  send("POST", `/${id}/decide`, { decision });

function seed(
  overrides: Partial<View> = {},
  extra: { owner?: string; lapsed?: boolean } = {}
) {
  const id = overrides.id ?? APPROVAL;
  rows.set(id, {
    view: {
      id,
      status: "pending",
      actionId: "database.drop",
      strong: false,
      channel: "mcp",
      bindingKey: "client-acme",
      clientName: "ACME Agent",
      conversationId: null,
      kind: "call",
      ...overrides,
    },
    owner: extra.owner ?? OWNER,
    lapsed: extra.lapsed ?? false,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  rows.clear();
  state.signedIn = true;
  state.userId = OWNER;
  state.signInMethod = "passkey";
  state.impersonatedBy = null;
  seed();
});

describe("authentication", () => {
  it("answers 401 without a session on every route", async () => {
    state.signedIn = false;
    expect((await send("GET", "")).status).toBe(401);
    expect((await send("GET", `/${APPROVAL}`)).status).toBe(401);
    expect((await decide("approve")).status).toBe(401);
    expect(store.setApprovalDecision).not.toHaveBeenCalled();
  });
});

describe("GET /api/approvals", () => {
  it("lists the caller's pending approvals after expiring lapsed ones", async () => {
    const res = await send("GET", "");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      expect.objectContaining({ id: APPROVAL, status: "pending" }),
    ]);
    expect(store.expireStaleApprovals).toHaveBeenCalled();
    expect(store.listOpenApprovals).toHaveBeenCalledWith(OWNER, {
      opened: true,
    });
  });

  it("GET /api/approvals gives the owner opened summaries", async () => {
    expect((await send("GET", "")).status).toBe(200);
    expect(store.listOpenApprovals).toHaveBeenLastCalledWith(OWNER, {
      opened: true,
    });

    state.impersonatedBy = OTHER;
    expect((await send("GET", "")).status).toBe(200);
    expect(store.listOpenApprovals).toHaveBeenLastCalledWith(OWNER, {
      opened: false,
    });
  });
});

describe("GET /api/approvals/:id", () => {
  it("shows the owner their approval", async () => {
    const res = await send("GET", `/${APPROVAL}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: APPROVAL,
      actionId: "database.drop",
    });
    expect(store.expireStaleApprovals).toHaveBeenCalled();
  });

  it("answers 404 to anyone else", async () => {
    state.userId = OTHER;
    expect((await send("GET", `/${APPROVAL}`)).status).toBe(404);
  });

  it("answers 400 to a malformed id", async () => {
    expect((await send("GET", "/not-a-uuid")).status).toBe(400);
  });
});

describe("POST /api/approvals/:id/decide", () => {
  it("approves, and audits the decision", async () => {
    const res = await decide("approve");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "approved" });
    expect(store.setApprovalDecision).toHaveBeenCalledWith(
      APPROVAL,
      OWNER,
      "approved"
    );
    expect(activity.recordActivity).toHaveBeenCalledWith({
      actorId: OWNER,
      action: "approval.approved",
      entityType: "approval",
      entityId: APPROVAL,
      data: { action: "database.drop", channel: "mcp", client: "ACME Agent" },
    });
  });

  it("denies, and audits the decision", async () => {
    const res = await decide("deny");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "denied" });
    expect(activity.recordActivity).toHaveBeenCalledWith(
      expect.objectContaining({ action: "approval.denied" })
    );
  });

  it("answers 404 to anyone but the owner, and changes nothing", async () => {
    state.userId = OTHER;
    expect((await decide("approve")).status).toBe(404);
    expect(store.setApprovalDecision).not.toHaveBeenCalled();
    expect(rows.get(APPROVAL)?.view.status).toBe("pending");
  });

  it("refuses an already decided approval", async () => {
    seed({ status: "denied" });
    const res = await decide("approve");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "approvalAlreadyDecided",
      params: { approvalId: APPROVAL },
    });
    expect(store.setApprovalDecision).not.toHaveBeenCalled();
  });

  it("refuses a consumed approval as already decided", async () => {
    seed({ status: "consumed" });
    expect(await (await decide("deny")).json()).toMatchObject({
      code: "approvalAlreadyDecided",
    });
  });

  it("marks a lapsed approval expired and refuses it", async () => {
    seed({}, { lapsed: true });
    const res = await decide("approve");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "approvalExpired" });
    expect(store.expireStaleApprovals).toHaveBeenCalled();
    expect(store.setApprovalDecision).not.toHaveBeenCalled();
  });

  it("refuses an expired approval as expired", async () => {
    seed({ status: "expired" });
    expect(await (await decide("approve")).json()).toMatchObject({
      code: "approvalExpired",
    });
  });

  it("needs a strong sign-in for a strong approval; the row stays pending", async () => {
    seed({ strong: true });
    state.signInMethod = "password";
    const res = await decide("approve");
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "strong_sign_in_required" });
    expect(store.setApprovalDecision).not.toHaveBeenCalled();
    expect(rows.get(APPROVAL)?.view.status).toBe("pending");
  });

  it("lets a strong session decide a strong approval", async () => {
    seed({ strong: true });
    state.signInMethod = "password+totp";
    expect((await decide("approve")).status).toBe(200);
  });

  it("lets a weak session decide an ordinary approval", async () => {
    state.signInMethod = "password";
    expect((await decide("deny")).status).toBe(200);
  });

  it("refuses an admin impersonating the owner", async () => {
    state.impersonatedBy = OTHER;
    const res = await decide("approve");
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "approvalImpersonation" });
    expect(store.setApprovalDecision).not.toHaveBeenCalled();
  });

  it("re-reads a row decided concurrently and refuses it", async () => {
    store.setApprovalDecision.mockImplementationOnce(async () => {
      seed({ status: "approved" });
      return null;
    });
    expect(await (await decide("deny")).json()).toMatchObject({
      code: "approvalAlreadyDecided",
    });
    expect(activity.recordActivity).not.toHaveBeenCalled();
  });

  it("validates the decision", async () => {
    expect((await decide("maybe")).status).toBe(400);
    expect((await send("POST", `/${APPROVAL}/decide`, {})).status).toBe(400);
    expect(store.setApprovalDecision).not.toHaveBeenCalled();
  });
});

const SECOND = "0197f3a0-1b2c-7def-8000-0000000000d2";
const THIRD = "0197f3a0-1b2c-7def-8000-0000000000d3";
const CONVERSATION = "0197f3a0-1b2c-7def-8000-0000000000c1";

const decideMany = (ids: unknown, decision: unknown = "approve") =>
  send("POST", "/decide", { ids, decision });

describe("POST /api/approvals/decide", () => {
  it("approves every id, audits each, continues Assistant turns once", async () => {
    seed({ id: SECOND });
    seed({ id: THIRD });
    const res = await decideMany([APPROVAL, SECOND, THIRD]);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.decided).toHaveLength(3);
    expect(body.refused).toEqual([]);
    expect(store.setApprovalDecision).toHaveBeenCalledTimes(3);
    expect(activity.recordActivity).toHaveBeenCalledTimes(3);
    for (const id of [APPROVAL, SECOND, THIRD]) {
      expect(activity.recordActivity).toHaveBeenCalledWith(
        expect.objectContaining({ action: "approval.approved", entityId: id })
      );
    }
    expect(store.continueAssistantTurns).not.toHaveBeenCalled();

    vi.clearAllMocks();
    rows.clear();
    const chat = {
      channel: "assistant" as const,
      bindingKey: CONVERSATION,
      clientName: null,
      conversationId: CONVERSATION,
    };
    seed({ ...chat });
    seed({ ...chat, id: SECOND });
    const chatRes = await decideMany([APPROVAL, SECOND], "deny");
    expect(chatRes.status).toBe(200);
    expect(store.continueAssistantTurns).toHaveBeenCalledTimes(1);
    expect(store.continueAssistantTurns).toHaveBeenCalledWith([
      { id: APPROVAL, conversationId: CONVERSATION, status: "denied" },
      { id: SECOND, conversationId: CONVERSATION, status: "denied" },
    ]);
  });

  it("continues decided Assistant turns when a later item fails", async () => {
    const chat = {
      channel: "assistant" as const,
      bindingKey: CONVERSATION,
      clientName: null,
      conversationId: CONVERSATION,
    };
    seed({ ...chat });
    seed({ ...chat, id: SECOND });
    store.setApprovalDecision.mockImplementationOnce(async () => {
      const row = rows.get(APPROVAL);
      if (!row) return null;
      row.view = { ...row.view, status: "approved" };
      return row.view;
    });
    store.setApprovalDecision.mockRejectedValueOnce(new Error("db down"));
    const res = await decideMany([APPROVAL, SECOND]);
    expect(res.status).toBe(500);
    expect(store.continueAssistantTurns).toHaveBeenCalledWith([
      { id: APPROVAL, conversationId: CONVERSATION, status: "approved" },
    ]);
  });

  it("reports items that lapsed meanwhile and decides the rest", async () => {
    seed({ id: SECOND }, { lapsed: true });
    seed({ id: THIRD });
    const res = await decideMany([APPROVAL, SECOND, THIRD]);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.decided.map((v: View) => v.id)).toEqual([APPROVAL, THIRD]);
    expect(body.refused).toEqual([
      expect.objectContaining({ id: SECOND, code: "approvalExpired" }),
    ]);
    expect(activity.recordActivity).toHaveBeenCalledTimes(2);
  });

  it("refuses the whole batch on a weak session when any item is strong", async () => {
    seed({ id: SECOND, strong: true });
    state.signInMethod = "magicLink";
    const res = await decideMany([APPROVAL, SECOND]);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "strong_sign_in_required" });
    expect(store.setApprovalDecision).not.toHaveBeenCalled();
  });

  it("refuses mixed bindings and grants with approvalBatchMixed", async () => {
    seed({ id: SECOND, bindingKey: "client-other", clientName: "Other" });
    const mixed = await decideMany([APPROVAL, SECOND]);
    expect(mixed.status).toBe(400);
    expect(await mixed.json()).toMatchObject({ code: "approvalBatchMixed" });

    seed({ id: SECOND, kind: "strongReads" });
    const grant = await decideMany([APPROVAL, SECOND]);
    expect(grant.status).toBe(400);
    expect(await grant.json()).toMatchObject({ code: "approvalBatchMixed" });
    expect(store.setApprovalDecision).not.toHaveBeenCalled();
  });

  it("answers 404 when any id is not the caller's", async () => {
    seed({ id: SECOND }, { owner: OTHER });
    expect((await decideMany([APPROVAL, SECOND])).status).toBe(404);
    expect(store.findOwnedApproval).toHaveBeenCalledWith(OWNER, SECOND);
    expect(store.setApprovalDecision).not.toHaveBeenCalled();
  });

  it("refuses an impersonating admin", async () => {
    seed({ id: SECOND });
    state.impersonatedBy = OTHER;
    const res = await decideMany([APPROVAL, SECOND]);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "approvalImpersonation" });
    expect(store.setApprovalDecision).not.toHaveBeenCalled();
  });

  it("rejects an empty list, duplicate ids or more than 50 ids", async () => {
    expect((await decideMany([])).status).toBe(400);
    expect((await decideMany([APPROVAL, APPROVAL])).status).toBe(400);
    const many = Array.from(
      { length: 51 },
      (_, i) => `0197f3a0-1b2c-7def-8000-${String(i).padStart(12, "0")}`
    );
    expect((await decideMany(many)).status).toBe(400);
    expect((await decideMany(["not-a-uuid"])).status).toBe(400);
    expect((await decideMany([APPROVAL], "maybe")).status).toBe(400);
    expect(store.setApprovalDecision).not.toHaveBeenCalled();
  });
});

describe("GET /api/approvals/:id/related", () => {
  it("lists the binding's other pending calls, opened for the owner", async () => {
    seed({ id: SECOND });
    seed({ id: THIRD, bindingKey: "client-other" });
    const res = await send("GET", `/${APPROVAL}/related`);
    expect(res.status).toBe(200);
    expect((await res.json()).map((v: View) => v.id)).toEqual([SECOND]);
    expect(store.listOpenApprovals).toHaveBeenCalledWith(OWNER, {
      binding: { channel: "mcp", bindingKey: "client-acme" },
      kind: "call",
      opened: true,
    });

    state.impersonatedBy = OTHER;
    expect((await send("GET", `/${APPROVAL}/related`)).status).toBe(200);
    expect(store.listOpenApprovals).toHaveBeenLastCalledWith(
      OWNER,
      expect.objectContaining({ opened: false })
    );
  });

  it("lists nothing for an approval that is not a pending call", async () => {
    seed({ id: SECOND });
    seed({ kind: "strongReads" });
    expect(await (await send("GET", `/${APPROVAL}/related`)).json()).toEqual(
      []
    );
    seed({ status: "approved" });
    expect(await (await send("GET", `/${APPROVAL}/related`)).json()).toEqual(
      []
    );
    expect(store.listOpenApprovals).not.toHaveBeenCalled();
  });

  it("answers 404 to anyone but the owner", async () => {
    state.userId = OTHER;
    expect((await send("GET", `/${APPROVAL}/related`)).status).toBe(404);
    expect(store.findOwnedApproval).toHaveBeenCalledWith(OTHER, APPROVAL, {
      listed: false,
    });
    expect(store.listOpenApprovals).not.toHaveBeenCalled();
  });
});
