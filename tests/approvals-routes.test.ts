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
  clientName: string | null;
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
  listOpenApprovals: vi.fn(async (userId: string) =>
    [...rows.values()]
      .filter((r) => r.owner === userId && r.view.status === "pending")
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
  rows.set(APPROVAL, {
    view: {
      id: APPROVAL,
      status: "pending",
      actionId: "database.drop",
      strong: false,
      channel: "mcp",
      clientName: "ACME Agent",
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
    expect(store.listOpenApprovals).toHaveBeenCalledWith(OWNER);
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
