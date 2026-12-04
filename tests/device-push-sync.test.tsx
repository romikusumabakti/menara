// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The shell re-sends this browser's push subscription once per load, except
// in an impersonation session: an admin's browser never subscribes as
// someone else.

const synced = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/web/push-device", () => ({
  syncDevicePush: async () => {
    synced.count += 1;
    return "none";
  },
}));
vi.mock("@/web/api/notifications", () => ({
  getVapidPublicKey: async () => ({ publicKey: "k" }),
}));

const { DevicePushSync } = await import("@/web/components/device-push-sync");

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function render(impersonated: boolean) {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(<DevicePushSync userId="u1" impersonated={impersonated} />);
  });
  await act(async () => {
    root.render(<DevicePushSync userId="u1" impersonated={impersonated} />);
  });
  act(() => root.unmount());
}

beforeEach(() => {
  synced.count = 0;
});

describe("DevicePushSync", () => {
  it("syncs once per mount", async () => {
    await render(false);
    expect(synced.count).toBe(1);
  });

  it("does nothing in an impersonation session", async () => {
    await render(true);
    expect(synced.count).toBe(0);
  });
});
