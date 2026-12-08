// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

const api = vi.hoisted(() => ({
  decide: vi.fn(),
  revoke: vi.fn(),
  signInMethod: "password" as string | null,
}));
vi.mock("@/web/api/approvals", () => ({
  decideApproval: api.decide,
  revokeApproval: api.revoke,
}));
vi.mock("@/web/api/session", () => ({
  useMe: () => ({
    user: { id: "u1" },
    session: { id: "s1", signInMethod: api.signInMethod },
  }),
  resetSession: vi.fn(async () => {}),
}));
vi.mock("@/web/sign-out", () => ({ signOut: vi.fn(async () => {}) }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/i18n/navigation", () => ({
  Link: ({ href, children, ...rest }: React.ComponentProps<"a">) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

const { ApprovalCard } = await import(
  "@/web/routes/$locale/_app/-components/approvals/approval-card"
);
const { ApprovalList, orderApprovals } = await import(
  "@/web/routes/$locale/_app/-components/approvals/approval-list"
);
type Approval = Parameters<typeof ApprovalCard>[0]["approval"];

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function render(ui: React.ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        {ui}
      </IntlProvider>
    );
  });
}

beforeEach(() => {
  api.signInMethod = "password";
  api.decide.mockReset();
  api.revoke.mockReset();
  toast.success.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const MINUTE = 60_000;

function approval(overrides: Partial<Approval> = {}): Approval {
  const now = Date.now();
  return {
    id: "0193a000-0000-7000-8000-000000000001",
    status: "pending",
    actionId: "database.drop",
    summary: {
      titleKey: "actions.database.drop",
      params: { database: "acme_app", backups: 3 },
      target: "acme_app",
    },
    reasons: ["irreversible", "demo"],
    strong: false,
    channel: "mcp",
    clientName: "ACME Agent",
    conversationId: null,
    environment: { id: "e1", name: "ACME demo", kind: "demo" },
    createdAt: new Date(now - MINUTE).toISOString(),
    expiresAt: new Date(now + 5 * MINUTE).toISOString(),
    decidedAt: null,
    consumedAt: null,
    kind: "call",
    revokedAt: null,
    ...overrides,
  } as Approval;
}

/** A strong-read grant (batch 12b), pending unless overridden. */
function grant(overrides: Partial<Approval> = {}): Approval {
  return approval({
    actionId: "grant.strongReads",
    kind: "strongReads",
    summary: {
      titleKey: "approvals.grant.strongReads",
      params: { minutes: 30 },
    },
    reasons: ["strongRead"],
    strong: true,
    environment: null,
    ...overrides,
  });
}

function button(name: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name
  );
}

describe("ApprovalCard", () => {
  it("shows the requester, the action, its params, the environment and the reasons", async () => {
    await render(<ApprovalCard approval={approval()} />);
    const text = container.textContent ?? "";
    expect(text).toContain("ACME Agent");
    // No catalog title for this action yet: the action id stands in.
    expect(text).toContain("database.drop");
    expect(text).toContain("acme_app");
    expect(text).toContain("backups");
    expect(text).toContain("ACME demo");
    expect(text).toContain("Demo");
    expect(text).toContain(messages.approvals.reasons.irreversible);
    expect(text).toContain(messages.approvals.reasons.demo);
    expect(text).toMatch(/Expires in [45]:\d\d/);
  });

  it("keeps a multi-line SQL script's lines and words write-only values", async () => {
    const sql = "BEGIN;\n  UPDATE t SET x = 1 WHERE id = 1;\nCOMMIT;";
    await render(
      <ApprovalCard
        approval={approval({
          actionId: "dbClient.execute",
          summary: {
            titleKey: "actions.dbClient.execute",
            params: {
              sql,
              dbPassword: "[changed]",
              backendMockTimeApiKey: "[removed]",
            },
          },
        })}
      />
    );
    const values = [...container.querySelectorAll("dd")];
    const script = values.find((dd) => dd.textContent === sql);
    expect(script?.className).toContain("whitespace-pre-wrap");
    const text = container.textContent ?? "";
    expect(text).toContain(`dbPassword${messages.approvals.valueChanged}`);
    expect(text).toContain(
      `backendMockTimeApiKey${messages.approvals.valueRemoved}`
    );
    expect(text).not.toContain("[changed]");
  });

  it("names the Assistant as the requester of an Assistant call", async () => {
    await render(
      <ApprovalCard
        approval={approval({
          channel: "assistant",
          clientName: null,
          conversationId: "c1",
        })}
      />
    );
    expect(container.textContent).toContain("Assistant");
    expect(container.textContent).not.toContain("ACME Agent");
  });

  it("approves and denies through the API", async () => {
    const decided = approval({ status: "approved" });
    api.decide.mockResolvedValue({ success: true, approval: decided });
    const onDecided = vi.fn();
    await render(<ApprovalCard approval={approval()} onDecided={onDecided} />);
    await act(async () => button("Approve")?.click());
    expect(api.decide).toHaveBeenLastCalledWith(approval().id, "approve");
    expect(onDecided).toHaveBeenCalledWith(decided);
    await act(async () => button("Deny")?.click());
    expect(api.decide).toHaveBeenLastCalledWith(approval().id, "deny");
  });

  it("shows the strong sign-in guidance instead of Approve on a weak session", async () => {
    await render(<ApprovalCard approval={approval({ strong: true })} />);
    expect(button("Approve")).toBeUndefined();
    expect(container.textContent).toContain(messages.strongSignIn.refusal);
    expect(button("Deny")).toBeDefined();
  });

  it("offers Approve for a strong approval on a strong session", async () => {
    api.signInMethod = "passkey";
    await render(<ApprovalCard approval={approval({ strong: true })} />);
    expect(button("Approve")).toBeDefined();
    expect(container.textContent).not.toContain(messages.strongSignIn.refusal);
  });

  it("turns a strong_sign_in_required refusal into the guidance", async () => {
    api.decide.mockResolvedValue({
      success: false,
      message: "refused",
      code: "strong_sign_in_required",
      params: undefined,
    });
    await render(<ApprovalCard approval={approval()} />);
    await act(async () => button("Approve")?.click());
    expect(button("Approve")).toBeUndefined();
    expect(container.textContent).toContain(messages.strongSignIn.refusal);
  });

  it("sends the person to the approval's page to read a sealed command before approving", async () => {
    await render(
      <ApprovalCard
        approval={approval({
          actionId: "commands.run",
          summary: {
            titleKey: "actions.commands.run",
            params: { serverId: "s1", timeoutSeconds: 60 },
            target: "acme-node (10.0.0.5)",
            hidden: ["command"],
          },
          reasons: ["strong", "command"],
          strong: true,
        })}
        href="/approvals/0193a000-0000-7000-8000-000000000001"
      />
    );
    expect(button("Approve")).toBeUndefined();
    expect(button("Deny")).toBeDefined();
    const review = [...container.querySelectorAll("a")].find(
      (a) => a.textContent?.trim() === "Review"
    );
    expect(review?.getAttribute("href")).toBe(
      "/approvals/0193a000-0000-7000-8000-000000000001"
    );
    expect(container.textContent).toContain(
      "Open the approval to read its command in full before you approve."
    );
  });

  it("shows the owner the command verbatim, lines kept, with Approve", async () => {
    const command =
      "PGPASSWORD=hunter2 psql -c 'select 1'\nsystemctl restart app";
    await render(
      <ApprovalCard
        approval={approval({
          actionId: "commands.run",
          summary: {
            titleKey: "actions.commands.run",
            params: { serverId: "s1", timeoutSeconds: 60, command },
          },
          strong: false,
        })}
      />
    );
    expect(container.textContent).toContain(command);
    expect(button("Approve")).toBeDefined();
  });

  it("disables the decision once the approval has lapsed", async () => {
    await render(
      <ApprovalCard
        approval={approval({
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        })}
      />
    );
    expect(button("Approve")?.disabled).toBe(true);
    expect(button("Deny")?.disabled).toBe(true);
    expect(container.textContent).toContain(messages.approvals.status.expired);
  });

  it("is read-only once decided", async () => {
    await render(
      <ApprovalCard
        approval={approval({
          status: "denied",
          decidedAt: new Date().toISOString(),
        })}
      />
    );
    expect(button("Approve")).toBeUndefined();
    expect(button("Deny")).toBeUndefined();
    expect(container.textContent).toContain(messages.approvals.status.denied);
  });

  it("renders a compact card for the chat", async () => {
    await render(<ApprovalCard approval={approval()} compact />);
    expect(
      container.querySelector("[data-slot=card]")?.getAttribute("data-size")
    ).toBe("sm");
    expect(button("Approve")).toBeDefined();
  });
});

describe("ApprovalCard for a strong-read grant", () => {
  const scopeText = (client = "ACME Agent") =>
    messages.approvals.grant.scope
      .replace("{minutes}", "30")
      .replace(
        "{channel, select, assistant {the Assistant in this chat} other {{client}}}",
        client
      );

  it("states what it allows: reads that need a strong sign-in, for 30 minutes", async () => {
    api.signInMethod = "passkey";
    await render(<ApprovalCard approval={grant()} />);
    const text = container.textContent ?? "";
    expect(text).toContain(
      "Allow reads that need a strong sign-in for 30 minutes"
    );
    expect(text).toContain(scopeText());
    expect(text).toContain(messages.approvals.reasons.strongRead);
    // Its minutes are worded by the scope text, not listed as a param.
    expect(
      [...container.querySelectorAll("dt")].map((dt) => dt.textContent)
    ).not.toContain("minutes");
    expect(button("Approve")).toBeDefined();
    expect(button("Revoke")).toBeUndefined();
  });

  it("says once approved how long the reads may run", async () => {
    api.signInMethod = "passkey";
    const decided = grant({
      status: "approved",
      expiresAt: new Date(Date.now() + 30 * MINUTE).toISOString(),
    });
    api.decide.mockResolvedValue({ success: true, approval: decided });
    await render(<ApprovalCard approval={grant()} />);
    await act(async () => button("Approve")?.click());
    expect(toast.success).toHaveBeenCalledWith(
      messages.approvals.grant.approved.replace("{minutes}", "30")
    );
  });

  it("shows an active grant's time left and revokes it", async () => {
    const active = grant({
      status: "approved",
      decidedAt: new Date(Date.now() - 2 * MINUTE).toISOString(),
      expiresAt: new Date(Date.now() + 28 * MINUTE).toISOString(),
    });
    const revoked = grant({
      status: "revoked",
      revokedAt: new Date().toISOString(),
    });
    api.revoke.mockResolvedValue({ success: true, approval: revoked });
    const onDecided = vi.fn();
    // Revoking needs no strong sign-in: the weak session gets the button.
    await render(<ApprovalCard approval={active} onDecided={onDecided} />);
    expect(container.textContent).toMatch(/Active, 2[78]:\d\d left/);
    expect(container.textContent).toContain(scopeText());
    expect(button("Approve")).toBeUndefined();
    await act(async () => button("Revoke")?.click());
    expect(api.revoke).toHaveBeenCalledWith(active.id);
    expect(onDecided).toHaveBeenCalledWith(revoked);
    expect(toast.success).toHaveBeenCalledWith(messages.approvals.revoked);
  });

  it("offers no Revoke once the grant ended", async () => {
    for (const ended of [
      grant({
        status: "approved",
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      }),
      grant({ status: "revoked", revokedAt: new Date().toISOString() }),
      grant({ status: "denied" }),
    ]) {
      await render(<ApprovalCard approval={ended} />);
      expect(button("Revoke"), ended.status).toBeUndefined();
      const label =
        ended.status === "approved"
          ? messages.approvals.status.expired
          : messages.approvals.status[ended.status as "revoked" | "denied"];
      expect(container.textContent).toContain(label);
      act(() => root.unmount());
      container.remove();
    }
    await render(<span />);
  });

  it("names the Assistant's chat as the reader of an Assistant grant", async () => {
    await render(
      <ApprovalCard
        approval={grant({
          channel: "assistant",
          clientName: null,
          conversationId: "c1",
        })}
      />
    );
    expect(container.textContent).toContain(
      scopeText("the Assistant in this chat")
    );
  });
});

describe("ApprovalList", () => {
  it("puts pending approvals first, newest first", () => {
    const now = Date.now();
    const at = (minutesAgo: number) =>
      new Date(now - minutesAgo * MINUTE).toISOString();
    const ordered = orderApprovals([
      approval({ id: "a", status: "approved", createdAt: at(1) }),
      approval({ id: "b", status: "pending", createdAt: at(5) }),
      approval({ id: "c", status: "pending", createdAt: at(2) }),
    ]);
    expect(ordered.map((a) => a.id)).toEqual(["c", "b", "a"]);
  });

  it("links each approval to its page", async () => {
    await render(<ApprovalList approvals={[approval()]} />);
    expect(
      container.querySelector(`a[href='/approvals/${approval().id}']`)
    ).not.toBeNull();
  });

  it("says so when nothing waits", async () => {
    await render(<ApprovalList approvals={[]} />);
    expect(container.textContent).toContain(messages.approvals.empty);
  });
});
