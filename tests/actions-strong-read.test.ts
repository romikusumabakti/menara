import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import type { ActionContext } from "@/lib/actions/types";
import type { WriteVia } from "@/lib/activity";
import { writeViaOf } from "@/lib/activity-via";
import { STRONG_SIGN_IN_CODE } from "@/lib/sign-in-method";

// Strong reads (batch 12b): a read whose UI needs a strong sign-in runs for
// an agent only under its binding's active strong-read grant (person,
// channel, MCP client or Assistant conversation), for 30 minutes after the
// decision, until revoked; without one the call answers approvalRequired
// with the grant's URL. A grant never stands for a write. And the strong
// seam the scope-taking cores use (requireStrongOrgPermissionIn /
// requireStrongTargetIn): the session's sign-in for a UI call, the consumed
// strong approval for an agent's write, the verified grant for its read.
// The store is an in-memory fake on a fake clock (tests/approvals-scratch
// proves its SQL on the database clock).

const MINUTE = 60_000;

type Grant = {
  id: string;
  userId: string;
  channel: string;
  bindingKey: string;
  status: "pending" | "approved" | "denied" | "expired" | "revoked";
  decidedAt: number | null;
};

const fake = vi.hoisted(() => ({
  grants: [] as Grant[],
  approvals: [] as { id: string; status: string; reasons: string[] }[],
  next: 1,
  consumed: null as null | { strong: boolean },
}));

type Binding = { userId: string; channel: string; bindingKey: string };
const sameBinding = (g: Grant, b: Binding) =>
  g.userId === b.userId &&
  g.channel === b.channel &&
  g.bindingKey === b.bindingKey;
const isActive = (g: Grant) =>
  g.status === "approved" &&
  g.decidedAt !== null &&
  Date.now() < g.decidedAt + 30 * MINUTE;
const proofOf = (id: string) => ({
  id,
  actionId: "grant.strongReads",
  inputHash: "grant",
});

vi.mock("@/lib/auth-session", () => ({ requireSession: vi.fn() }));

vi.mock("@/lib/approvals/store", () => ({
  activeStrongReadGrant: vi.fn(async (b: Binding) => {
    const g = fake.grants.find((x) => sameBinding(x, b) && isActive(x));
    return g ? { id: g.id, proof: proofOf(g.id) } : null;
  }),
  recentlyDeniedStrongReadGrant: vi.fn(async (b: Binding) => {
    const latest = fake.grants.filter((x) => sameBinding(x, b)).at(-1);
    return latest?.status === "denied" ? latest.id : null;
  }),
  requestStrongReadGrant: vi.fn(
    async (caller: {
      scope: { userId: string };
      via: { channel: string; clientId?: string; conversationId?: string };
    }) => {
      const binding = {
        userId: caller.scope.userId,
        channel: caller.via.channel,
        bindingKey:
          caller.via.channel === "mcp"
            ? (caller.via.clientId as string)
            : (caller.via.conversationId as string),
      };
      // A lapsed grant no longer blocks the binding (the expiry sweep).
      for (const g of fake.grants) {
        if (g.status === "approved" && !isActive(g)) g.status = "expired";
      }
      const open = fake.grants.find(
        (g) => sameBinding(g, binding) && g.status === "pending"
      );
      const id = open?.id ?? `grant-${fake.next++}`;
      if (!open)
        fake.grants.push({
          id,
          ...binding,
          status: "pending",
          decidedAt: null,
        });
      return {
        id,
        url: `https://ops.example.com/approvals/${id}`,
        expiresAt: new Date(Date.now() + 10 * MINUTE),
        reused: Boolean(open),
      };
    }
  ),
  requestApproval: vi.fn(async (input: { reasons: string[] }) => {
    const id = `approval-${fake.next++}`;
    fake.approvals.push({ id, status: "pending", reasons: input.reasons });
    return {
      id,
      url: `https://ops.example.com/approvals/${id}`,
      expiresAt: new Date(Date.now() + 10 * MINUTE),
      reused: false,
    };
  }),
  consumeApproval: vi.fn(async () => ({ status: "none" as const })),
  peekApproval: vi.fn(async () => "none" as const),
}));

vi.mock("@/lib/approvals/consumed", () => ({
  consumedApproval: vi.fn(async () => fake.consumed),
  verifiedStrongReadGrant: vi.fn(
    async (proof: { id: string }, binding: Binding) =>
      fake.grants.some(
        (g) => g.id === proof.id && sameBinding(g, binding) && isActive(g)
      )
  ),
}));

const { runAgentAction, previewAgentAction, requestAgentApproval } =
  await import("@/lib/actions/run-agent");
const { registerActions } = await import("@/lib/actions/registry");
const { requireStrongOrgPermissionIn, requireStrongTargetIn } = await import(
  "@/server/services/database-actor"
);
const store = await import("@/lib/approvals/store");

const FILES = { server: ["files"] } as const;

/** What the strong read's core saw: its via, then the seam's verdict. */
const seen: { via?: WriteVia; ctx?: ActionContext } = {};

const readServerFile = defineAction({
  id: "server.readFile",
  area: "files",
  titleKey: "actions.server.readFile",
  description: "Reads a file on a server.",
  input: z.object({ path: z.string() }),
  permission: { org: FILES },
  strong: true,
  environment: "none",
  risk: "read",
  summary: (input) => ({
    titleKey: "actions.server.readFile",
    params: { path: input.path },
  }),
  run: async (scope, input, ctx) => {
    seen.ctx = ctx;
    seen.via = writeViaOf(ctx);
    await requireStrongOrgPermissionIn(scope, FILES, seen.via, "read");
    return { path: input.path, text: "hello" };
  },
});

const listServers = defineAction({
  id: "server.listAll",
  area: "servers",
  titleKey: "actions.server.listAll",
  description: "Lists servers.",
  input: z.object({}),
  permission: { org: { server: ["read"] } },
  strong: false,
  environment: "none",
  risk: "read",
  summary: () => ({ titleKey: "actions.server.listAll", params: {} }),
  run: async () => ({ servers: [] }),
});

const saveServerFile = defineAction({
  id: "server.saveFile",
  area: "files",
  titleKey: "actions.server.saveFile",
  description: "Saves a file on a server.",
  input: z.object({ path: z.string() }),
  permission: { org: FILES },
  strong: true,
  environment: "none",
  risk: "write",
  summary: (input) => ({
    titleKey: "actions.server.saveFile",
    params: { path: input.path },
  }),
  run: async () => ({ saved: true }),
});

registerActions([readServerFile, listServers, saveServerFile]);

const scope = (orgRole: AccessScope["orgRole"] = "engineer"): AccessScope => ({
  userId: "user-1",
  orgRole,
  projectRoles: {},
  seesAllProjects: false,
});
const mcp = (clientId = "client-1", userId = "user-1") => ({
  scope: { ...scope(), userId },
  via: { channel: "mcp" as const, client: "ACME Agent", clientId },
  bindingKey: clientId,
});
const assistant = (conversationId = "conversation-1") => ({
  scope: scope(),
  via: { channel: "assistant" as const, conversationId },
  bindingKey: conversationId,
});

const approve = (id: string) => {
  const g = fake.grants.find((x) => x.id === id);
  if (!g) throw new Error(`no grant ${id}`);
  g.status = "approved";
  g.decidedAt = Date.now();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-08T09:00:00Z"));
  fake.grants.length = 0;
  fake.approvals.length = 0;
  fake.next = 1;
  fake.consumed = null;
  seen.via = undefined;
  seen.ctx = undefined;
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a strong read through the agent runner", () => {
  it("asks for the binding's grant and reuses the pending one", async () => {
    const first = await runAgentAction(mcp(), "server.readFile", {
      path: "/etc/app.conf",
    });
    expect(first).toMatchObject({
      status: "approvalRequired",
      approvalId: "grant-1",
      url: "https://ops.example.com/approvals/grant-1",
    });
    const again = await runAgentAction(mcp(), "server.readFile", {
      path: "/var/log/app.log",
    });
    expect(again).toMatchObject({
      status: "approvalRequired",
      approvalId: "grant-1",
    });
    expect(fake.grants).toHaveLength(1);
    // A grant, never a one-shot approval of the call.
    expect(store.requestApproval).not.toHaveBeenCalled();
    expect(seen.ctx).toBeUndefined();
  });

  it("runs every strong read for 30 minutes after the decision", async () => {
    await runAgentAction(mcp(), "server.readFile", { path: "/a" });
    vi.setSystemTime(new Date("2026-12-08T09:04:00Z"));
    approve("grant-1");

    vi.setSystemTime(new Date("2026-12-08T09:20:00Z"));
    expect(
      await runAgentAction(mcp(), "server.readFile", { path: "/a" })
    ).toEqual({ status: "ok", output: { path: "/a", text: "hello" } });
    expect(seen.ctx?.via.strongReadGrant).toEqual({
      id: "grant-1",
      proof: proofOf("grant-1"),
    });
    // The core's via carries the grant; the seam verified it.
    expect(seen.via).toMatchObject({
      channel: "mcp",
      clientId: "client-1",
      strongReadGrant: { id: "grant-1" },
    });

    // 29:59 after the decision: still active, another path too.
    vi.setSystemTime(new Date("2026-12-08T09:33:59Z"));
    expect(
      await runAgentAction(mcp(), "server.readFile", { path: "/b" })
    ).toMatchObject({ status: "ok" });

    // 30:01 after: the next read asks for a new grant.
    vi.setSystemTime(new Date("2026-12-08T09:34:01Z"));
    expect(
      await runAgentAction(mcp(), "server.readFile", { path: "/b" })
    ).toMatchObject({ status: "approvalRequired", approvalId: "grant-2" });
  });

  it("never lends a grant to another client, conversation or channel", async () => {
    await runAgentAction(mcp(), "server.readFile", { path: "/a" });
    approve("grant-1");
    expect(
      await runAgentAction(mcp(), "server.readFile", { path: "/a" })
    ).toMatchObject({ status: "ok" });

    for (const other of [mcp("client-2"), assistant("conversation-1")]) {
      expect(
        await runAgentAction(other, "server.readFile", { path: "/a" })
      ).toMatchObject({ status: "approvalRequired" });
    }
    // Two Assistant conversations of the same person do not share one.
    await runAgentAction(assistant("conversation-1"), "server.readFile", {
      path: "/a",
    });
    const conversationGrant = fake.grants.at(-1)?.id as string;
    approve(conversationGrant);
    expect(
      await runAgentAction(assistant("conversation-1"), "server.readFile", {
        path: "/a",
      })
    ).toMatchObject({ status: "ok" });
    expect(
      await runAgentAction(assistant("conversation-2"), "server.readFile", {
        path: "/a",
      })
    ).toMatchObject({ status: "approvalRequired" });
  });

  it("asks again after the grant is revoked", async () => {
    await runAgentAction(mcp(), "server.readFile", { path: "/a" });
    approve("grant-1");
    expect(
      await runAgentAction(mcp(), "server.readFile", { path: "/a" })
    ).toMatchObject({ status: "ok" });
    (fake.grants[0] as Grant).status = "revoked";
    expect(
      await runAgentAction(mcp(), "server.readFile", { path: "/a" })
    ).toMatchObject({ status: "approvalRequired", approvalId: "grant-2" });
  });

  it("answers a recent denial instead of asking again at once", async () => {
    await runAgentAction(mcp(), "server.readFile", { path: "/a" });
    (fake.grants[0] as Grant).status = "denied";
    expect(
      await runAgentAction(mcp(), "server.readFile", { path: "/a" })
    ).toMatchObject({ status: "refused", code: "approvalDenied" });
    // The Assistant's card request answers the denial too.
    const chat = assistant();
    await requestAgentApproval(chat, "server.readFile", { path: "/a" });
    (fake.grants.at(-1) as Grant).status = "denied";
    expect(
      await requestAgentApproval(chat, "server.readFile", { path: "/a" })
    ).toMatchObject({
      status: "refused",
      code: "approvalDenied",
      params: { approvalId: "grant-2" },
    });
    expect(fake.grants).toHaveLength(2);
  });

  it("refuses a continuation that names another grant than the active one", async () => {
    const caller = assistant();
    await requestAgentApproval(caller, "server.readFile", { path: "/a" });
    approve("grant-1");
    expect(
      await runAgentAction(
        caller,
        "server.readFile",
        { path: "/a" },
        { preApproved: "grant-other" }
      )
    ).toMatchObject({
      status: "refused",
      code: "approvalMismatch",
      params: { approvalId: "grant-other" },
    });
    expect(seen.ctx).toBeUndefined();
  });

  it("refuses a strong read the person's role could never make, before any grant", async () => {
    expect(
      await runAgentAction(
        { ...mcp(), scope: scope("qa") },
        "server.readFile",
        { path: "/a" }
      )
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(fake.grants).toHaveLength(0);
  });

  it("leaves reads that need no strong sign-in alone", async () => {
    expect(await runAgentAction(mcp(), "server.listAll", {})).toEqual({
      status: "ok",
      output: { servers: [] },
    });
    expect(store.activeStrongReadGrant).not.toHaveBeenCalled();
    expect(store.requestStrongReadGrant).not.toHaveBeenCalled();
  });

  it("never lets a grant stand for a strong write: it asks for its own approval", async () => {
    await runAgentAction(mcp(), "server.readFile", { path: "/a" });
    approve("grant-1");
    vi.mocked(store.activeStrongReadGrant).mockClear();
    expect(
      await runAgentAction(mcp(), "server.saveFile", { path: "/a" })
    ).toMatchObject({ status: "approvalRequired", approvalId: "approval-2" });
    // A file change also names rule (c), its own reason.
    expect(fake.approvals[0]?.reasons).toEqual(["strong", "files"]);
    expect(store.activeStrongReadGrant).not.toHaveBeenCalled();
  });

  it("previews and opens the grant for the Assistant's card", async () => {
    const caller = assistant();
    expect(
      await previewAgentAction(caller, "server.readFile", { path: "/a" })
    ).toBe("approval");
    const asked = await requestAgentApproval(caller, "server.readFile", {
      path: "/a",
    });
    expect(asked).toMatchObject({
      status: "approvalRequired",
      approvalId: "grant-1",
    });
    approve("grant-1");
    expect(
      await previewAgentAction(caller, "server.readFile", { path: "/a" })
    ).toBe("run");
    // The continuation runs under the grant it approved.
    expect(
      await runAgentAction(
        caller,
        "server.readFile",
        { path: "/a" },
        { preApproved: "grant-1" }
      )
    ).toMatchObject({ status: "ok" });
    // An active grant needs no further approval.
    expect(
      await requestAgentApproval(caller, "server.readFile", { path: "/a" })
    ).toMatchObject({ status: "refused", code: "approvalNotNeeded" });
  });

  it("does not ask again in a continuation whose grant ended", async () => {
    const caller = assistant();
    await requestAgentApproval(caller, "server.readFile", { path: "/a" });
    approve("grant-1");
    (fake.grants[0] as Grant).status = "revoked";
    expect(
      await runAgentAction(
        caller,
        "server.readFile",
        { path: "/a" },
        { preApproved: "grant-1" }
      )
    ).toMatchObject({ status: "refused", code: "approvalExpired" });
    expect(fake.grants).toHaveLength(1);
  });
});

describe("requireStrongOrgPermissionIn", () => {
  const mcpVia = (
    extra: Partial<Extract<WriteVia, { channel: "mcp" }>> = {}
  ): WriteVia => ({
    channel: "mcp",
    client: "ACME Agent",
    clientId: "client-1",
    ...extra,
  });
  const activeGrant = () => {
    fake.grants.push({
      id: "grant-9",
      userId: "user-1",
      channel: "mcp",
      bindingKey: "client-1",
      status: "approved",
      decidedAt: Date.now(),
    });
    return { id: "grant-9", proof: proofOf("grant-9") };
  };
  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => "allowed",
      (error: { status?: number; code?: string }) =>
        error.code === STRONG_SIGN_IN_CODE ? "weakSignIn" : error.status
    );
  const check = (
    s: AccessScope,
    via: WriteVia | undefined,
    mode: "read" | "write",
    perms: Parameters<typeof requireStrongOrgPermissionIn>[1] = FILES
  ) => refusal(requireStrongOrgPermissionIn(s, perms, via, mode));

  it("takes a UI call's session sign-in", async () => {
    for (const mode of ["read", "write"] as const) {
      expect(
        await check({ ...scope(), strongSignIn: true }, undefined, mode)
      ).toBe("allowed");
      expect(
        await check({ ...scope(), strongSignIn: false }, undefined, mode)
      ).toBe("weakSignIn");
      expect(await check(scope(), undefined, mode)).toBe("weakSignIn");
    }
  });

  it("refuses a role without the right first, with the plain 403", async () => {
    expect(
      await check({ ...scope("qa"), strongSignIn: true }, undefined, "read")
    ).toBe(403);
  });

  it("needs nothing more for a weak-allowed right", async () => {
    expect(await check(scope(), mcpVia(), "read", { server: ["read"] })).toBe(
      "allowed"
    );
  });

  it("takes a consumed strong approval for a write, never for a read", async () => {
    const via = mcpVia({
      approvalId: "approval-1",
      approvalProof: { actionId: "server.saveFile", inputHash: "h" },
    });
    fake.consumed = { strong: true };
    expect(await check(scope(), via, "write")).toBe("allowed");
    expect(await check(scope(), via, "read")).toBe("weakSignIn");
    fake.consumed = { strong: false };
    expect(await check(scope(), via, "write")).toBe("weakSignIn");
    fake.consumed = null;
    expect(await check(scope(), via, "write")).toBe("weakSignIn");
  });

  it("takes the binding's active grant for a read, never for a write", async () => {
    const via = mcpVia({ strongReadGrant: activeGrant() });
    expect(await check(scope(), via, "read")).toBe("allowed");
    expect(await check(scope(), via, "write")).toBe("weakSignIn");
  });

  it("refuses a grant of another person, client or channel, or past its 30 minutes", async () => {
    const grant = activeGrant();
    expect(
      await check(
        { ...scope(), userId: "user-2" },
        mcpVia({ strongReadGrant: grant }),
        "read"
      )
    ).toBe("weakSignIn");
    expect(
      await check(
        scope(),
        mcpVia({ clientId: "client-2", strongReadGrant: grant }),
        "read"
      )
    ).toBe("weakSignIn");
    expect(
      await check(
        scope(),
        {
          channel: "assistant",
          client: "Assistant",
          conversationId: "client-1",
          strongReadGrant: grant,
        },
        "read"
      )
    ).toBe("weakSignIn");
    vi.setSystemTime(Date.now() + 30 * MINUTE + 1000);
    expect(
      await check(scope(), mcpVia({ strongReadGrant: grant }), "read")
    ).toBe("weakSignIn");
  });

  it("never takes an agent scope's own claim of a strong sign-in", async () => {
    expect(
      await check({ ...scope(), strongSignIn: true }, mcpVia(), "read")
    ).toBe("weakSignIn");
  });
});

describe("requireStrongTargetIn", () => {
  it("decides a restricted target on the org role alone", async () => {
    const ui = { ...scope("engineer"), strongSignIn: true };
    await expect(
      requireStrongTargetIn(ui, FILES, false, undefined, "read")
    ).resolves.toBeUndefined();
    // The engineer grant does not reach an infra-only server.
    await expect(
      requireStrongTargetIn(ui, FILES, true, undefined, "read")
    ).rejects.toMatchObject({ status: 403, code: undefined });
    await expect(
      requireStrongTargetIn(
        { ...scope("infra"), strongSignIn: true },
        FILES,
        true,
        undefined,
        "read"
      )
    ).resolves.toBeUndefined();
    await expect(
      requireStrongTargetIn(scope("infra"), FILES, true, undefined, "read")
    ).rejects.toMatchObject({ code: STRONG_SIGN_IN_CODE });
  });
});
