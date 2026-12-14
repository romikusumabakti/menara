// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { createTranslator } from "use-intl/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { locales } from "@/i18n/locales";
import messages from "../messages/en.json";

const api = vi.hoisted(() => ({
  decide: vi.fn(),
  decideMany: vi.fn(),
  revoke: vi.fn(),
  signInMethod: "password" as string | null,
  // The approval page's data: the approval and its agent's other pending calls.
  page: { approval: undefined as unknown, related: [] as unknown[] },
}));
vi.mock("@/web/api/approvals", () => ({
  decideApproval: api.decide,
  decideApprovals: api.decideMany,
  revokeApproval: api.revoke,
  getApprovalQuery: (id: string) => ({
    queryKey: ["approvals", "getApproval", id],
    queryFn: async () => api.page.approval,
  }),
  listRelatedApprovalsQuery: (id: string) => ({
    queryKey: ["approvals", "listRelated", id],
    queryFn: async () => api.page.related,
  }),
}));
// Stand in for the route object so the page component reads its params
// without a router.
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createFileRoute: () => (options: object) => ({
    options,
    useParams: () => ({
      approvalId: (api.page.approval as { id: string }).id,
    }),
  }),
}));
vi.mock("@/web/api/session", () => ({
  useMe: () => ({
    user: { id: "u1" },
    session: { id: "s1", signInMethod: api.signInMethod },
  }),
  resetSession: vi.fn(async () => {}),
}));
vi.mock("@/web/sign-out", () => ({ signOut: vi.fn(async () => {}) }));
const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}));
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
const { ApprovalList, groupApprovals, orderApprovals } = await import(
  "@/web/routes/$locale/_app/-components/approvals/approval-list"
);
const { ApprovalBatch } = await import(
  "@/web/routes/$locale/_app/-components/approvals/approval-batch"
);
const { Route } = await import(
  "@/web/routes/$locale/_app/approvals.$approvalId"
);
const ApprovalPage = (Route as unknown as { options: { component: React.FC } })
  .options.component;
type Approval = Parameters<typeof ApprovalCard>[0]["approval"];

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: QueryClient;

async function render(ui: React.ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          {ui}
        </IntlProvider>
      </QueryClientProvider>
    );
  });
}

beforeEach(() => {
  api.signInMethod = "password";
  api.decide.mockReset();
  api.decideMany.mockReset();
  api.revoke.mockReset();
  toast.success.mockReset();
  toast.error.mockReset();
  toast.warning.mockReset();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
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

  it("groups an agent's pending calls into one batch and keeps grants as cards", async () => {
    const now = Date.now();
    const at = (minutesAgo: number) =>
      new Date(now - minutesAgo * MINUTE).toISOString();
    const id = (n: number) => `0193a000-0000-7000-8000-00000000010${n}`;
    const clientA = { bindingKey: "client-a", clientName: "ACME Agent" };
    const clientB = { bindingKey: "client-b", clientName: "Other Agent" };
    const approvals = [
      approval({ id: id(1), ...clientA, createdAt: at(4) }),
      approval({ id: id(2), ...clientB, createdAt: at(3) }),
      approval({ id: id(3), ...clientA, createdAt: at(2) }),
      grant({ id: id(4), ...clientA, createdAt: at(1) }),
      approval({ id: id(5), ...clientA, createdAt: at(5) }),
    ];

    const groups = groupApprovals(approvals);
    expect(groups.map((g) => g.approvals.map((a) => a.id))).toEqual([
      [id(4)],
      [id(3), id(1), id(5)],
      [id(2)],
    ]);
    expect(groups[1]?.key).toBe("mcp:client-a");

    await render(<ApprovalList approvals={approvals} />);
    expect(container.textContent).toContain(
      "3 calls from ACME Agent are waiting"
    );
    expect(button("Approve 3")).toBeDefined();
    // The batch's items carry checkboxes; the grant and the other client's
    // single call stay plain cards, linked to their pages.
    expect(container.querySelectorAll('[role="checkbox"]')).toHaveLength(3);
    expect(
      container.querySelector(`a[href='/approvals/${id(4)}']`)
    ).not.toBeNull();
    expect(
      container.querySelector(`a[href='/approvals/${id(2)}']`)
    ).not.toBeNull();
  });
});

describe("ApprovalList after a batch's calls lapse", () => {
  it("shows the group's calls as linked cards once fewer than two are live", async () => {
    const id = (n: number) => `0193a000-0000-7000-8000-00000000020${n}`;
    const lapsed = { expiresAt: new Date(Date.now() - 1000).toISOString() };
    const approvals = [
      approval({ id: id(1), bindingKey: "client-a" }),
      approval({ id: id(2), bindingKey: "client-a", ...lapsed }),
      approval({ id: id(3), bindingKey: "client-a", ...lapsed }),
    ];
    await render(<ApprovalList approvals={approvals} />);
    expect(container.textContent).not.toContain("are waiting");
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
    for (const n of [1, 2, 3]) {
      expect(
        container.querySelector(`a[href='/approvals/${id(n)}']`)
      ).not.toBeNull();
    }
    expect(container.querySelectorAll('[data-status="expired"]')).toHaveLength(
      2
    );
    expect(button("Approve")).toBeDefined();
  });
});

describe("approvals.batch.title", () => {
  for (const locale of locales) {
    it(`${locale} words one and several calls, from a client or the Assistant`, async () => {
      const catalog = (await import(`../messages/${locale}.json`)).default;
      const t = createTranslator({
        locale,
        messages: catalog,
        namespace: "approvals.batch",
      });
      for (const count of [1, 2, 5]) {
        for (const channel of ["mcp", "assistant"]) {
          const text = t("title", { count, channel, client: "ACME Agent" });
          expect(text).not.toContain("{");
          if (channel === "mcp") expect(text).toContain("ACME Agent");
          else expect(text).not.toContain("ACME Agent");
        }
      }
    });
  }

  it("en is singular at one", () => {
    const t = createTranslator({
      locale: "en",
      messages,
      namespace: "approvals.batch",
    });
    expect(t("title", { count: 1, channel: "mcp", client: "ACME Agent" })).toBe(
      "1 call from ACME Agent is waiting"
    );
    expect(t("title", { count: 2, channel: "assistant", client: "" })).toBe(
      "2 calls from Assistant are waiting"
    );
  });
});

describe("ApprovalBatch", () => {
  const ids = [
    "0193a000-0000-7000-8000-00000000000a",
    "0193a000-0000-7000-8000-00000000000b",
    "0193a000-0000-7000-8000-00000000000c",
  ];
  const three = (overrides: Partial<Approval>[] = []) =>
    ids.map((id, i) => approval({ id, ...overrides[i] }));

  function checkbox(id: string): HTMLElement | null {
    return container.querySelector(
      `[data-approval-id='${id}'] [role="checkbox"]`
    );
  }

  it("selects every pending item and approves them in one request", async () => {
    api.decideMany.mockResolvedValue({
      success: true,
      result: { decided: three(), refused: [] },
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await render(
      <ApprovalBatch
        approvals={three()}
        redirectPath={`/approvals/${ids[0]}`}
      />
    );
    expect(container.textContent).toContain(
      "3 calls from ACME Agent are waiting"
    );
    await act(async () => button("Approve 3")?.click());
    expect(api.decideMany).toHaveBeenCalledTimes(1);
    expect(api.decideMany).toHaveBeenCalledWith(ids, "approve");
    expect(toast.success).toHaveBeenCalledWith("3 calls approved");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["approvals"] });
  });

  it("approves only what stays selected", async () => {
    api.decideMany.mockResolvedValue({
      success: true,
      result: { decided: three().slice(0, 2), refused: [] },
    });
    await render(
      <ApprovalBatch
        approvals={three()}
        redirectPath={`/approvals/${ids[0]}`}
      />
    );
    await act(async () => checkbox(ids[1] as string)?.click());
    expect(button("Approve 3")).toBeUndefined();
    await act(async () => button("Approve 2")?.click());
    expect(api.decideMany).toHaveBeenCalledWith([ids[0], ids[2]], "approve");
    expect(toast.success).toHaveBeenCalledWith("2 calls approved");
  });

  it("clears and selects all, and denies the selection", async () => {
    api.decideMany.mockResolvedValue({
      success: true,
      result: { decided: three(), refused: [] },
    });
    await render(
      <ApprovalBatch
        approvals={three()}
        redirectPath={`/approvals/${ids[0]}`}
      />
    );
    await act(async () => button("Clear")?.click());
    expect(button("Approve 0")?.disabled).toBe(true);
    expect(button("Deny 0")?.disabled).toBe(true);
    await act(async () => button("Select all")?.click());
    await act(async () => button("Deny 3")?.click());
    expect(api.decideMany).toHaveBeenCalledWith(ids, "deny");
    expect(toast.success).toHaveBeenCalledWith("3 calls denied");
  });

  it("shows strong guidance only while a strong item is selected", async () => {
    await render(
      <ApprovalBatch
        approvals={three([{}, { strong: true }, {}])}
        redirectPath={`/approvals/${ids[0]}`}
      />
    );
    expect(container.textContent).toContain(messages.strongSignIn.refusal);
    expect(button("Approve 3")).toBeUndefined();
    expect(button("Deny 3")).toBeDefined();
    await act(async () => checkbox(ids[1] as string)?.click());
    expect(button("Approve 2")).toBeDefined();
    expect(container.textContent).not.toContain(messages.strongSignIn.refusal);
  });

  it("turns a strong_sign_in_required refusal into the guidance", async () => {
    api.decideMany.mockResolvedValue({
      success: false,
      message: "refused",
      code: "strong_sign_in_required",
      params: undefined,
    });
    await render(
      <ApprovalBatch
        approvals={three()}
        redirectPath={`/approvals/${ids[0]}`}
      />
    );
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await act(async () => button("Approve 3")?.click());
    expect(button("Approve 3")).toBeUndefined();
    expect(container.textContent).toContain(messages.strongSignIn.refusal);
    expect(toast.error).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("keeps sealed items visible but not selectable", async () => {
    await render(
      <ApprovalBatch
        approvals={three([
          {},
          {},
          {
            actionId: "commands.run",
            summary: {
              titleKey: "actions.commands.run",
              params: { serverId: "s1", timeoutSeconds: 60 },
              hidden: ["command"],
            },
          },
        ])}
        redirectPath={`/approvals/${ids[0]}`}
      />
    );
    const sealed = checkbox(ids[2] as string);
    expect(sealed?.getAttribute("aria-disabled")).toBe("true");
    expect(sealed?.getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).toContain(
      messages.approvals.batch.sealedNotSelectable
    );
    expect(button("Approve 2")).toBeDefined();
    await act(async () => button("Select all")?.click());
    expect(button("Approve 2")).toBeDefined();
  });

  it("leaves out items that are no longer pending or have lapsed", async () => {
    const fourth = "0193a000-0000-7000-8000-00000000000d";
    await render(
      <ApprovalBatch
        approvals={[
          ...three([
            {},
            { status: "approved" },
            { expiresAt: new Date(Date.now() - 1000).toISOString() },
          ]),
          approval({ id: fourth }),
        ]}
        redirectPath={`/approvals/${ids[0]}`}
      />
    );
    expect(
      container.querySelector(`[data-approval-id='${ids[1]}']`)
    ).toBeNull();
    expect(
      container.querySelector(`[data-approval-id='${ids[2]}']`)
    ).toBeNull();
    expect(button("Approve 2")).toBeDefined();
  });

  it("falls back to plain cards once fewer than two calls are live", async () => {
    await render(
      <ApprovalBatch
        approvals={three([
          {},
          { status: "approved" },
          { expiresAt: new Date(Date.now() - 1000).toISOString() },
        ])}
        redirectPath={`/approvals/${ids[0]}`}
      />
    );
    expect(container.textContent).not.toContain("are waiting");
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
    expect(container.querySelectorAll("[data-status]")).toHaveLength(3);
    expect(container.querySelector('[data-status="expired"]')).not.toBeNull();
    expect(container.querySelector('[data-status="approved"]')).not.toBeNull();
    // The one live call keeps its own Approve; the page's cards link nowhere.
    expect(button("Approve")).toBeDefined();
    expect(container.querySelector("a[href^='/approvals/']")).toBeNull();
  });

  it("reports refused items", async () => {
    api.decideMany.mockResolvedValue({
      success: true,
      result: {
        decided: three().slice(0, 2),
        refused: [{ id: ids[2], code: "approvalExpired" }],
      },
    });
    await render(
      <ApprovalBatch
        approvals={three()}
        redirectPath={`/approvals/${ids[0]}`}
      />
    );
    await act(async () => button("Approve 3")?.click());
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("2 calls approved");
    expect(toast.warning).toHaveBeenCalledWith(
      "1 couldn't be decided (expired or already decided)"
    );
  });

  it("shows no success toast when every item was refused", async () => {
    api.decideMany.mockResolvedValue({
      success: true,
      result: {
        decided: [],
        refused: ids.map((id) => ({ id, code: "approvalExpired" })),
      },
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await render(
      <ApprovalBatch
        approvals={three()}
        redirectPath={`/approvals/${ids[0]}`}
      />
    );
    await act(async () => button("Approve 3")?.click());
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith(
      "3 couldn't be decided (expired or already decided)"
    );
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["approvals"] });
  });

  it("words other refusals as an error toast", async () => {
    api.decideMany.mockResolvedValue({
      success: false,
      message: "mixed",
      code: "approvalBatchMixed",
      params: undefined,
    });
    await render(
      <ApprovalBatch
        approvals={three()}
        redirectPath={`/approvals/${ids[0]}`}
      />
    );
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await act(async () => button("Approve 3")?.click());
    expect(toast.error).toHaveBeenCalledWith(
      messages.actionErrors.approvalBatchMixed
    );
    // A failure midway may have decided some items: read them again.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["approvals"] });
  });

  it("the approval page shows the batch when the agent has other pending calls", async () => {
    const [first, ...rest] = three();
    api.page = { approval: first, related: rest };
    await render(<ApprovalPage />);
    await act(async () => {});
    expect(container.textContent).toContain(
      "3 calls from ACME Agent are waiting"
    );
    expect(button("Approve 3")).toBeDefined();
    expect(container.querySelectorAll('[role="checkbox"]')).toHaveLength(3);
  });

  it("the approval page falls back to the cards once its calls lapse", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "setTimeout"] });
    try {
      const soon = new Date(Date.now() + 2000).toISOString();
      const [first, ...rest] = three(ids.map(() => ({ expiresAt: soon })));
      api.page = { approval: first, related: rest };
      await render(<ApprovalPage />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(button("Approve 3")).toBeDefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(container.textContent).not.toContain("are waiting");
      expect(button("Approve 0")).toBeUndefined();
      expect(
        container.querySelectorAll('[data-status="expired"]')
      ).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the approval page shows the single card when it has none", async () => {
    api.page = { approval: approval(), related: [] };
    await render(<ApprovalPage />);
    await act(async () => {});
    expect(button("Approve")).toBeDefined();
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
  });
});
