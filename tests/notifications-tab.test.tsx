// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOTIFICATION_KINDS } from "@/lib/db/schema";
import messages from "../messages/en.json";

// Account → Notifications: the per-kind push switches and "This device",
// against a fake PushManager / Notification / service worker registration.
// The API wrappers are mocked; nothing reaches a push service.

const api = vi.hoisted(() => ({
  prefs: {} as Record<string, boolean>,
  setPush: [] as [string, boolean][],
  saved: [] as unknown[],
  removed: [] as string[],
  tested: [] as string[],
}));
vi.mock("@/web/api/notifications", () => ({
  getNotificationPreferencesQuery: () => ({
    queryKey: ["notifications", "getNotificationPreferences", []],
    queryFn: async () => ({ push: api.prefs }),
  }),
  setNotificationPush: async (kind: string, push: boolean) => {
    api.setPush.push([kind, push]);
    return { success: true };
  },
  getVapidPublicKey: async () => ({
    publicKey: Buffer.alloc(65, 7).toString("base64url"),
  }),
  saveDeviceSubscription: async (json: unknown) => {
    api.saved.push(json);
    return { success: true };
  },
  removeDeviceSubscription: async (endpoint: string) => {
    api.removed.push(endpoint);
    return { removed: true };
  },
  sendTestNotification: async (endpoint: string) => {
    api.tested.push(endpoint);
    return { success: true };
  },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { NotificationsTab } = await import(
  "@/web/routes/$locale/_app/-components/account/notifications-tab"
);
const { pushOfferDismissed } = await import("@/web/push-device");

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const DEFAULTS = {
  issue_assigned: true,
  issue_mention: true,
  issue_commented: true,
  run_failed: true,
  jira_push_failed: true,
  server_disk_low: true,
  run_succeeded: false,
  issue_status_changed: false,
  server_disk_recovered: false,
  approval_requested: true,
  chat_shared: true,
  environment_down: true,
  environment_recovered: true,
  chat_direct: true,
  chat_mention: true,
  chat_reply: false,
};

type Browser = {
  push: boolean;
  permission: NotificationPermission;
  subscription: null | {
    endpoint: string;
    options: { applicationServerKey: ArrayBuffer | null };
    toJSON(): unknown;
    unsubscribe(): Promise<boolean>;
  };
};
const browser: Browser = {
  push: true,
  permission: "default",
  subscription: null,
};

function installBrowser() {
  const g = globalThis as Record<string, unknown>;
  const pushManager = {
    getSubscription: async () => browser.subscription,
    subscribe: async (opts: { applicationServerKey: Uint8Array }) => {
      const key = opts.applicationServerKey;
      const sub = {
        endpoint: "https://fcm.googleapis.com/fcm/send/this-device",
        options: {
          applicationServerKey: key.buffer.slice(
            key.byteOffset,
            key.byteOffset + key.byteLength
          ) as ArrayBuffer,
        },
        toJSON: () => ({
          endpoint: "https://fcm.googleapis.com/fcm/send/this-device",
          keys: { p256dh: "p", auth: "a" },
        }),
        unsubscribe: async () => {
          browser.subscription = null;
          return true;
        },
      };
      browser.subscription = sub;
      return sub;
    },
  };
  const registration = { pushManager };
  if (browser.push) {
    g.PushManager = function PushManager() {};
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistration: async () => registration,
        register: async () => registration,
        ready: Promise.resolve(registration),
      },
    });
    g.Notification = {
      get permission() {
        return browser.permission;
      },
      requestPermission: async () => {
        browser.permission = "granted";
        return "granted";
      },
    };
  } else {
    delete g.PushManager;
    delete g.Notification;
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: undefined,
    });
  }
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function render(impersonated = false) {
  installBrowser();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages}>
          <NotificationsTab userId="u1" impersonated={impersonated} />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  // Let the preference query and the device check settle.
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

const text = () => container.textContent ?? "";
const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label
  );

beforeEach(() => {
  localStorage.clear();
  api.prefs = {};
  api.setPush = [];
  api.saved = [];
  api.removed = [];
  api.tested = [];
  browser.push = true;
  browser.permission = "default";
  browser.subscription = null;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

describe("NotificationsTab preferences", () => {
  it("lists every kind with its push switch at the default", async () => {
    api.prefs = DEFAULTS;
    await render();
    const switches = [...container.querySelectorAll('[role="switch"]')];
    expect(switches).toHaveLength(NOTIFICATION_KINDS.length);
    const state = (label: string) => {
      const row = [...container.querySelectorAll("[data-kind]")].find(
        (r) => r.getAttribute("data-kind") === label
      );
      return row
        ?.querySelector('[role="switch"]')
        ?.getAttribute("aria-checked");
    };
    expect(state("issue_assigned")).toBe("true");
    expect(state("run_succeeded")).toBe("false");
    expect(state("server_disk_recovered")).toBe("false");
    expect(state("approval_requested")).toBe("true");
    expect(state("environment_down")).toBe("true");
    expect(state("environment_recovered")).toBe("true");
    expect(state("chat_shared")).toBe("true");
    expect(text()).toContain("Environments");
    expect(text()).toContain("Shared chats");
  });

  it("has the three kinds of team chat in a group of their own", async () => {
    api.prefs = DEFAULTS;
    await render();
    const group = [...container.querySelectorAll("fieldset")].find(
      (set) => set.querySelector("legend")?.textContent === "Chat"
    );
    const labels = [...(group?.querySelectorAll("[data-kind]") ?? [])].map(
      (row) => [
        row.querySelector("label")?.textContent,
        row.querySelector('[role="switch"]')?.getAttribute("aria-checked"),
      ]
    );
    expect(labels).toEqual([
      ["Direct messages", "true"],
      ["Someone mentions me in Chat", "true"],
      ["Replies in threads I follow", "false"],
    ]);
  });

  it("saves one kind when its switch flips", async () => {
    api.prefs = DEFAULTS;
    await render();
    const row = container.querySelector('[data-kind="run_succeeded"]');
    const toggle = row?.querySelector<HTMLElement>('[role="switch"]');
    await act(async () => toggle?.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(api.setPush).toEqual([["run_succeeded", true]]);
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
  });
});

describe("NotificationsTab this device", () => {
  it("comes before the per-kind switches, which need it", async () => {
    api.prefs = DEFAULTS;
    await render();
    const { title, device } = messages.account.notifications;
    expect(text().indexOf(device.title)).toBeGreaterThanOrEqual(0);
    expect(text().indexOf(device.title)).toBeLessThan(text().indexOf(title));
  });

  it("says when the browser cannot receive push", async () => {
    api.prefs = DEFAULTS;
    browser.push = false;
    await render();
    expect(text()).toContain(messages.account.notifications.device.unsupported);
    expect(
      button(messages.account.notifications.device.enable)
    ).toBeUndefined();
  });

  it("offers no Enable in an impersonation session, and says why", async () => {
    api.prefs = DEFAULTS;
    await render(true);
    expect(text()).toContain(
      messages.account.notifications.device.impersonated
    );
    expect(
      button(messages.account.notifications.device.enable)
    ).toBeUndefined();
  });

  it("explains how to re-enable a denied permission", async () => {
    api.prefs = DEFAULTS;
    browser.permission = "denied";
    await render();
    expect(text()).toContain(messages.account.notifications.device.denied);
    expect(
      button(messages.account.notifications.device.enable)
    ).toBeUndefined();
  });

  it("enables push, then offers disable and a test notification", async () => {
    api.prefs = DEFAULTS;
    await render();
    const enable = button(messages.account.notifications.device.enable);
    expect(enable).toBeDefined();
    await act(async () => enable?.click());
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
    expect(api.saved).toHaveLength(1);
    expect(button(messages.account.notifications.device.disable)).toBeDefined();
    const test = button(messages.account.notifications.device.sendTest);
    await act(async () => test?.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(api.tested).toEqual([
      "https://fcm.googleapis.com/fcm/send/this-device",
    ]);

    await act(async () =>
      button(messages.account.notifications.device.disable)?.click()
    );
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
    expect(api.removed).toEqual([
      "https://fcm.googleapis.com/fcm/send/this-device",
    ]);
    expect(button(messages.account.notifications.device.enable)).toBeDefined();
    // A deliberate Disable also answers the bell's offer.
    expect(pushOfferDismissed()).toBe(true);
  });
});
