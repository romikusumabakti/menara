import { execFileSync } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";

// One sign-out for every place that offers it: this browser's push
// subscription is dropped first (best effort, bounded), then the session.

const order = vi.hoisted(() => ({
  steps: [] as string[],
  forget: "ok" as "ok" | "fail" | "hang",
}));
vi.mock("@/web/push-device", () => ({
  forgetDevicePush: (userId: string) => {
    order.steps.push(userId === "u1" ? "forget" : "forget-wrong-user");
    if (order.forget === "fail") return Promise.reject(new Error("offline"));
    if (order.forget === "hang") return new Promise(() => {});
    return Promise.resolve();
  },
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    signOut: async () => {
      order.steps.push("signOut");
      return { data: { success: true } };
    },
  },
}));

const { signOut } = await import("@/web/sign-out");
const { ME_QUERY_KEY, queryClient } = await import("@/web/query-client");
const { composerDrafts, EMPTY_DRAFT } = await import(
  "@/web/components/assistant/composer-drafts"
);

beforeEach(() => {
  order.steps = [];
  order.forget = "ok";
  queryClient.setQueryData(ME_QUERY_KEY, {
    user: { id: "u1" },
    session: { id: "s1" },
  });
});

describe("signOut", () => {
  it("forgets this browser's push subscription, then signs out", async () => {
    await signOut();
    expect(order.steps).toEqual(["forget", "signOut"]);
  });

  it("forgets the chat texts not sent, and nothing else that is stored", async () => {
    const stored: Record<string, string> = {
      "menara:chat-draft:u1:c1:": "not sent",
      theme: "dark",
    };
    Object.defineProperty(stored, "removeItem", {
      value: (key: string) => delete stored[key],
    });
    vi.stubGlobal("localStorage", stored);
    try {
      await signOut();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(stored).toEqual({ theme: "dark" });
  });

  it("forgets the tab's open Assistant chat, in an impersonation session too", async () => {
    const removeItem = vi.fn();
    vi.stubGlobal("sessionStorage", { removeItem });
    try {
      await signOut();
      queryClient.setQueryData(ME_QUERY_KEY, {
        user: { id: "u1" },
        session: { id: "s1", impersonated: true },
      });
      await signOut();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(removeItem.mock.calls).toEqual([
      ["menara:assistant-panel"],
      ["menara:assistant-panel"],
    ]);
  });

  it("forgets unsent questions and one still being sent", async () => {
    composerDrafts.forUser("u1");
    composerDrafts.update("new", (d) => ({
      ...d,
      text: "Why?",
      sending: true,
    }));
    await signOut();
    expect(composerDrafts.get("new")).toBe(EMPTY_DRAFT);
  });

  it("leaves this browser's push alone in an impersonation session", async () => {
    // The browser's subscription is the admin's own, not the user's.
    queryClient.setQueryData(ME_QUERY_KEY, {
      user: { id: "u1" },
      session: { id: "s1", impersonated: true },
    });
    await signOut();
    expect(order.steps).toEqual(["signOut"]);
  });

  it("forgets push in a session that is not an impersonation", async () => {
    queryClient.setQueryData(ME_QUERY_KEY, {
      user: { id: "u1" },
      session: { id: "s1", impersonated: false },
    });
    await signOut();
    expect(order.steps).toEqual(["forget", "signOut"]);
  });

  it("still signs out when forgetting fails", async () => {
    order.forget = "fail";
    await signOut();
    expect(order.steps).toEqual(["forget", "signOut"]);
  });

  it("does not wait long for a push service that never answers", async () => {
    vi.useFakeTimers();
    order.forget = "hang";
    const done = signOut();
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    expect(order.steps).toEqual(["forget", "signOut"]);
    vi.useRealTimers();
  });

  it("is the only caller of authClient.signOut", () => {
    const hits = execFileSync(
      "git",
      [
        "grep",
        "--untracked",
        "-l",
        "authClient.signOut",
        "--",
        "web",
        "components",
        "lib",
      ],
      { encoding: "utf8" }
    )
      .trim()
      .split("\n");
    expect(hits).toEqual(["web/sign-out.ts"]);
  });
});
