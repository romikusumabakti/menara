// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

// The Assistant chat's Approve all / Deny all bar above an answer's approval
// cards: shown while two or more of them are pending, deciding all of them
// in one request.

const api = vi.hoisted(() => ({
  decideMany: vi.fn(),
  signInMethod: "password" as string | null,
  approvals: new Map<string, unknown>(),
}));
vi.mock("@/web/api/approvals", () => ({
  decideApprovals: api.decideMany,
  getApprovalQuery: (id: string) => ({
    queryKey: ["approvals", "getApproval", id],
    queryFn: async () => api.approvals.get(id),
  }),
}));
vi.mock("@/web/api/assistant", () => ({
  getConversationQuery: (id: string) => ({
    queryKey: ["assistant", "getConversation", [id]],
    queryFn: async () => null,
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
const router = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("@/i18n/navigation", () => ({
  Link: ({ href, children, ...rest }: React.ComponentProps<"a">) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
  useRouter: () => ({ push: router.push, replace: vi.fn(), back: vi.fn() }),
}));

const { ApprovalBatchBar } = await import(
  "@/web/components/assistant/approval-part"
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const CONVERSATION = "0193a000-0000-7000-8000-0000000000c1";
const FIRST = "0193a000-0000-7000-8000-0000000000a1";
const SECOND = "0193a000-0000-7000-8000-0000000000a2";
const MINUTE = 60_000;

function approval(id: string, overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    id,
    status: "pending",
    actionId: "database.drop",
    summary: {
      titleKey: "actions.database.drop",
      params: { database: "acme_app" },
      target: "acme_app",
    },
    reasons: ["irreversible"],
    strong: false,
    channel: "assistant",
    bindingKey: CONVERSATION,
    clientName: null,
    conversationId: CONVERSATION,
    environment: { id: "e1", name: "ACME demo", kind: "demo" },
    createdAt: new Date(now - MINUTE).toISOString(),
    expiresAt: new Date(now + 5 * MINUTE).toISOString(),
    decidedAt: null,
    consumedAt: null,
    kind: "call",
    revokedAt: null,
    ...overrides,
  };
}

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
  // Let the approval queries resolve.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function button(name: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name
  );
}

beforeEach(() => {
  api.signInMethod = "password";
  api.decideMany.mockReset();
  api.approvals.clear();
  toast.success.mockReset();
  toast.error.mockReset();
  toast.warning.mockReset();
  router.push.mockReset();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("ApprovalBatchBar", () => {
  it("offers Approve all when an answer waits on several approvals", async () => {
    api.approvals.set(FIRST, approval(FIRST));
    api.approvals.set(SECOND, approval(SECOND));
    api.decideMany.mockResolvedValue({
      success: true,
      result: {
        decided: [approval(FIRST), approval(SECOND)],
        refused: [],
      },
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await render(
      <ApprovalBatchBar
        conversationId={CONVERSATION}
        approvalIds={[FIRST, SECOND]}
      />
    );
    expect(button("Deny all 2")).toBeDefined();
    await act(async () => button("Approve all 2")?.click());
    expect(api.decideMany).toHaveBeenCalledTimes(1);
    expect(api.decideMany).toHaveBeenCalledWith([FIRST, SECOND], "approve");
    expect(toast.success).toHaveBeenCalledWith("2 calls approved");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["approvals"] });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["assistant", "getConversation", [CONVERSATION]],
    });
  });

  it("denies all of them in one request", async () => {
    api.approvals.set(FIRST, approval(FIRST));
    api.approvals.set(SECOND, approval(SECOND));
    api.decideMany.mockResolvedValue({
      success: true,
      result: { decided: [approval(FIRST)], refused: [approval(SECOND)] },
    });
    await render(
      <ApprovalBatchBar
        conversationId={CONVERSATION}
        approvalIds={[FIRST, SECOND]}
      />
    );
    await act(async () => button("Deny all 2")?.click());
    expect(api.decideMany).toHaveBeenCalledWith([FIRST, SECOND], "deny");
    expect(toast.success).toHaveBeenCalledWith("1 call denied");
    expect(toast.warning).toHaveBeenCalledWith(
      "1 couldn't be decided (expired or already decided)"
    );
  });

  it("shows no success toast when every approval lapsed meanwhile", async () => {
    api.approvals.set(FIRST, approval(FIRST));
    api.approvals.set(SECOND, approval(SECOND));
    api.decideMany.mockResolvedValue({
      success: true,
      result: { decided: [], refused: [approval(FIRST), approval(SECOND)] },
    });
    await render(
      <ApprovalBatchBar
        conversationId={CONVERSATION}
        approvalIds={[FIRST, SECOND]}
      />
    );
    await act(async () => button("Approve all 2")?.click());
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith(
      "2 couldn't be decided (expired or already decided)"
    );
  });

  it("reads the approvals and the chat again after a failed request", async () => {
    api.approvals.set(FIRST, approval(FIRST));
    api.approvals.set(SECOND, approval(SECOND));
    api.decideMany.mockResolvedValue({
      success: false,
      message: "boom",
      code: undefined,
      params: undefined,
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await render(
      <ApprovalBatchBar
        conversationId={CONVERSATION}
        approvalIds={[FIRST, SECOND]}
      />
    );
    await act(async () => button("Approve all 2")?.click());
    expect(toast.error).toHaveBeenCalledWith("boom");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["approvals"] });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["assistant", "getConversation", [CONVERSATION]],
    });
  });

  it("shows no bar with one pending approval", async () => {
    api.approvals.set(FIRST, approval(FIRST));
    api.approvals.set(SECOND, approval(SECOND, { status: "approved" }));
    await render(
      <ApprovalBatchBar
        conversationId={CONVERSATION}
        approvalIds={[FIRST, SECOND]}
      />
    );
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).toBe("");
  });

  it("guides to a strong sign-in back to the conversation while one needs it", async () => {
    api.approvals.set(FIRST, approval(FIRST));
    api.approvals.set(SECOND, approval(SECOND, { strong: true }));
    await render(
      <ApprovalBatchBar
        conversationId={CONVERSATION}
        approvalIds={[FIRST, SECOND]}
      />
    );
    expect(button("Approve all 2")).toBeUndefined();
    expect(button("Deny all 2")).toBeDefined();
    expect(container.textContent).toContain(messages.strongSignIn.refusal);
    await act(async () => button(messages.strongSignIn.signInAgain)?.click());
    expect(router.push).toHaveBeenCalledWith(
      `/sign-in?redirect=${encodeURIComponent(`/assistant?c=${CONVERSATION}`)}`
    );
  });
});
