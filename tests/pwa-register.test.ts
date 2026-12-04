import { describe, expect, it, vi } from "vitest";
import { registerServiceWorker } from "@/web/pwa";

type Listener = (event: { data: unknown }) => void;

function env(readyState: DocumentReadyState, supported = true) {
  const windowListeners = new Map<string, () => void>();
  const swListeners = new Map<string, Listener>();
  const serviceWorker = {
    register: vi.fn(async () => ({})),
    addEventListener: vi.fn((type: string, fn: Listener) =>
      swListeners.set(type, fn)
    ),
  };
  return {
    windowListeners,
    swListeners,
    serviceWorker,
    target: {
      navigator: supported ? { serviceWorker } : {},
      document: { readyState },
      addEventListener: vi.fn((type: string, fn: () => void) =>
        windowListeners.set(type, fn)
      ),
    },
  };
}

describe("registerServiceWorker", () => {
  it("registers /sw.js for the whole origin once the page has loaded", () => {
    const e = env("loading");
    registerServiceWorker(vi.fn(), e.target as never);
    expect(e.serviceWorker.register).not.toHaveBeenCalled();
    e.windowListeners.get("load")?.();
    expect(e.serviceWorker.register).toHaveBeenCalledWith("/sw.js", {
      scope: "/",
    });
  });

  it("registers at once when the page is already loaded", () => {
    const e = env("complete");
    registerServiceWorker(vi.fn(), e.target as never);
    expect(e.serviceWorker.register).toHaveBeenCalledTimes(1);
  });

  it("does nothing where service workers are unsupported", () => {
    const e = env("complete", false);
    expect(() =>
      registerServiceWorker(vi.fn(), e.target as never)
    ).not.toThrow();
    expect(e.target.addEventListener).not.toHaveBeenCalled();
  });

  it("routes in-app when the worker asks after a notification click", () => {
    const e = env("complete");
    const navigate = vi.fn();
    registerServiceWorker(navigate, e.target as never);
    const onMessage = e.swListeners.get("message");
    onMessage?.({ data: { type: "menara:navigate", href: "/en/runs/42" } });
    onMessage?.({ data: { type: "other", href: "/x" } });
    onMessage?.({ data: { type: "menara:navigate", href: "//evil.example" } });
    onMessage?.({ data: { type: "menara:navigate", href: 42 } });
    onMessage?.({ data: { type: "menara:navigate", href: "/\\evil.example" } });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("/en/runs/42");
  });
});
