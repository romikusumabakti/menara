import { execFileSync } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";

// One sign-out for every place that offers it: this browser's push
// subscription is dropped first (best effort, bounded), then the session.

const order = vi.hoisted(() => ({
  steps: [] as string[],
  forget: "ok" as "ok" | "fail" | "hang",
}));
vi.mock("@/web/push-device", () => ({
  forgetDevicePush: () => {
    order.steps.push("forget");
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

beforeEach(() => {
  order.steps = [];
  order.forget = "ok";
});

describe("signOut", () => {
  it("forgets this browser's push subscription, then signs out", async () => {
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
