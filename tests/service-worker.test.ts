import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

// public/sw.js is plain JS served as-is (no build step). These tests evaluate
// it against a fake service worker global: no browser, no push service.

const SOURCE = readFileSync("public/sw.js", "utf8");
const ORIGIN = "https://menara.example.com";

type Listener = (event: unknown) => void;

type FakeClient = {
  url: string;
  focused?: boolean;
  focus: ReturnType<typeof vi.fn>;
  navigate?: ReturnType<typeof vi.fn>;
  postMessage: ReturnType<typeof vi.fn>;
};

function client(url: string, over: Partial<FakeClient> = {}): FakeClient {
  const c: FakeClient = {
    url,
    focus: vi.fn(async () => c),
    navigate: vi.fn(async () => c),
    postMessage: vi.fn(),
    ...over,
  };
  return c;
}

function worker(windows: FakeClient[] = []) {
  const listeners = new Map<string, Listener>();
  const self = {
    location: new URL(`${ORIGIN}/sw.js`),
    registration: {
      scope: `${ORIGIN}/`,
      showNotification: vi.fn(async () => {}),
    },
    clients: {
      matchAll: vi.fn(async () => windows),
      openWindow: vi.fn(async () => null),
      claim: vi.fn(async () => {}),
    },
    skipWaiting: vi.fn(async () => {}),
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
  };
  runInNewContext(SOURCE, { self, URL, console });
  async function dispatch(type: string, fields: object) {
    const pending: Promise<unknown>[] = [];
    const listener = listeners.get(type);
    if (!listener) throw new Error(`sw.js has no ${type} listener`);
    listener({
      ...fields,
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    });
    await Promise.all(pending);
  }
  return { self, listeners, dispatch };
}

const pushData = (text: string) => ({
  text: () => text,
  json: () => JSON.parse(text),
});

function notification(href?: string) {
  return { data: href === undefined ? null : { href }, close: vi.fn() };
}

describe("public/sw.js", () => {
  it("handles push and notificationclick, and never fetch", () => {
    const { listeners } = worker();
    expect(listeners.has("push")).toBe(true);
    expect(listeners.has("notificationclick")).toBe(true);
    // No offline caching: requests always go to the network.
    expect(listeners.has("fetch")).toBe(false);
  });

  it("shows the push payload as a notification", async () => {
    const { self, dispatch } = worker();
    await dispatch("push", {
      data: pushData(
        JSON.stringify({
          title: "Deploy failed",
          body: "ACME web on staging",
          href: "/en/runs/42",
          tag: "run_failed:/en/runs/42",
        })
      ),
    });
    expect(self.registration.showNotification).toHaveBeenCalledWith(
      "Deploy failed",
      {
        body: "ACME web on staging",
        tag: "run_failed:/en/runs/42",
        renotify: true,
        data: { href: "/en/runs/42" },
        icon: "/brand/pwa/192.png",
        badge: "/brand/pwa/badge.png",
      }
    );
  });

  it("shows a plain-text payload as the title", async () => {
    const { self, dispatch } = worker();
    await dispatch("push", { data: pushData("Something happened") });
    expect(self.registration.showNotification).toHaveBeenCalledWith(
      "Something happened",
      expect.objectContaining({ body: "", data: { href: "/" } })
    );
  });

  it("still shows a notification for an empty push", async () => {
    const { self, dispatch } = worker();
    await dispatch("push", { data: null });
    expect(self.registration.showNotification).toHaveBeenCalledWith(
      "menara.example.com",
      expect.objectContaining({ data: { href: "/" } })
    );
  });

  // In-app routing first: no reload, so unsaved state on the page survives.
  it("focuses an open window and asks it to route to the item", async () => {
    const open = client(`${ORIGIN}/en/issues`);
    const { self, dispatch } = worker([open]);
    const n = notification("/en/runs/42?tab=log");
    await dispatch("notificationclick", { notification: n });
    expect(n.close).toHaveBeenCalled();
    expect(open.focus).toHaveBeenCalled();
    expect(open.postMessage).toHaveBeenCalledWith({
      type: "menara:navigate",
      href: "/en/runs/42?tab=log",
    });
    expect(open.navigate).not.toHaveBeenCalled();
    expect(self.clients.openWindow).not.toHaveBeenCalled();
  });

  it("prefers the focused window", async () => {
    const back = client(`${ORIGIN}/en/servers`);
    const front = client(`${ORIGIN}/en/issues`, { focused: true });
    const { dispatch } = worker([back, front]);
    await dispatch("notificationclick", { notification: notification("/x") });
    expect(front.postMessage).toHaveBeenCalled();
    expect(back.postMessage).not.toHaveBeenCalled();
  });

  it("navigates the window when it can't be posted to", async () => {
    const open = client(`${ORIGIN}/en/issues`, {
      postMessage: vi.fn(() => {
        throw new Error("DataCloneError");
      }),
    });
    const { self, dispatch } = worker([open]);
    await dispatch("notificationclick", {
      notification: notification("/en/runs/42"),
    });
    expect(open.navigate).toHaveBeenCalledWith(`${ORIGIN}/en/runs/42`);
    expect(self.clients.openWindow).not.toHaveBeenCalled();
  });

  it("opens a window when the open one can be neither posted to nor navigated", async () => {
    const open = client(`${ORIGIN}/en/issues`, {
      postMessage: vi.fn(() => {
        throw new Error("gone");
      }),
      navigate: vi.fn(async () => {
        throw new TypeError("not controlled");
      }),
    });
    const { self, dispatch } = worker([open]);
    await dispatch("notificationclick", {
      notification: notification("/en/runs/42"),
    });
    expect(self.clients.openWindow).toHaveBeenCalledWith(
      `${ORIGIN}/en/runs/42`
    );
  });

  // A click that does nothing is the bug: focus may reject (no user
  // activation left, window closing), routing must still happen.
  it("still routes when focusing the window fails", async () => {
    const open = client(`${ORIGIN}/en/issues`, {
      focus: vi.fn(async () => {
        throw new Error("InvalidAccessError");
      }),
    });
    const { dispatch } = worker([open]);
    await dispatch("notificationclick", {
      notification: notification("/en/runs/42"),
    });
    expect(open.postMessage).toHaveBeenCalledWith({
      type: "menara:navigate",
      href: "/en/runs/42",
    });
  });

  it("opens a window when none is open", async () => {
    const { self, dispatch } = worker([client("https://other.example.org/")]);
    await dispatch("notificationclick", {
      notification: notification("/en/runs/42"),
    });
    expect(self.clients.openWindow).toHaveBeenCalledWith(
      `${ORIGIN}/en/runs/42`
    );
  });

  it.each([
    "https://evil.example.net/phish",
    "javascript:alert(1)",
    "//evil.example",
    "/\\evil.example",
  ])("never leaves the origin for %s", async (href) => {
    const { self, dispatch } = worker();
    await dispatch("notificationclick", { notification: notification(href) });
    expect(self.clients.openWindow).toHaveBeenCalledWith(`${ORIGIN}/`);
  });

  it("routes an open window to / for a foreign href", async () => {
    const open = client(`${ORIGIN}/en/issues`);
    const { dispatch } = worker([open]);
    await dispatch("notificationclick", {
      notification: notification("javascript:alert(1)"),
    });
    expect(open.postMessage).toHaveBeenCalledWith({
      type: "menara:navigate",
      href: "/",
    });
  });
});
