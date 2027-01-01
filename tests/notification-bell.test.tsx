// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Notification } from "@/web/api/notifications";
import messages from "../messages/en.json";

const markNotificationRead = vi.fn(async (_id: string) => ({ success: true }));
const bell = vi.hoisted(() => ({ rows: [] as Notification[] }));
vi.mock("@/web/api/notifications", async (original) => ({
  ...(await original<typeof import("@/web/api/notifications")>()),
  bellQuery: () => ({
    queryKey: ["notifications", "bell"],
    queryFn: async () => ({
      rows: bell.rows,
      unread: bell.rows.filter((row) => !row.readAt).length,
    }),
  }),
  markNotificationRead: (id: string) => markNotificationRead(id),
  markAllNotificationsRead: vi.fn(async () => ({ success: true })),
}));
const push = vi.hoisted(() => ({
  state: "unsupported" as string,
  enabled: "on" as string,
}));
vi.mock("@/web/push-device", async (original) => ({
  ...(await original<typeof import("@/web/push-device")>()),
  readDevicePushState: async () => push.state,
  enableDevicePush: async () => push.enabled,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/i18n/navigation", () => ({
  Link: ({ href, children, ...rest }: React.ComponentProps<"a">) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { NotificationBell, groupNotifications } = await import(
  "@/components/notification-bell"
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  localStorage.clear();
  push.state = "unsupported";
  push.enabled = "on";
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  markNotificationRead.mockClear();
});

let seq = 0;
function n(
  data: Record<string, string>,
  opts: { href?: string; read?: boolean; type?: string } = {}
): Notification {
  seq += 1;
  return {
    id: `n${seq}`,
    userId: "u1",
    type: opts.type ?? "run_failed",
    data,
    href: opts.href ?? "/ACME/staging/history",
    readAt: opts.read ? new Date().toISOString() : null,
    createdAt: new Date().toISOString(),
  } as unknown as Notification;
}

const RUN = {
  environment: "ACME · Staging",
  description: "Deploy web v1 (manual)",
};

async function open(items: Notification[], impersonated = false) {
  bell.rows = items;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <QueryClientProvider client={new QueryClient()}>
          <Suspense>
            <NotificationBell userId="u1" impersonated={impersonated} />
          </Suspense>
        </QueryClientProvider>
      </IntlProvider>
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>("button")?.click();
  });
  const popup = document.querySelector<HTMLElement>(
    "[data-slot=popover-content]"
  );
  if (!popup) throw new Error("popover did not open");
  return popup;
}

describe("NotificationBell", () => {
  it("renders new run_failed rows as title + muted detail", async () => {
    const popup = await open([n({ ...RUN, kind: "deploy" })]);
    const item = popup.querySelector("li a");
    expect(item?.querySelector("[data-slot=title]")?.textContent).toBe(
      "Deploy failed · ACME · Staging"
    );
    expect(item?.querySelector("[data-slot=detail]")?.textContent).toContain(
      "Deploy web v1 (manual)"
    );
  });

  it("renders legacy run_failed rows as one line", async () => {
    const popup = await open([n(RUN)]);
    expect(popup.querySelector("[data-slot=title]")?.textContent).toBe(
      "Deploy web v1 (manual) failed in ACME · Staging"
    );
  });

  it("renders an environment that went down with its failing checks", async () => {
    const popup = await open([
      n(
        {
          environment: "ACME Dev",
          failing: [
            { kind: "url", ok: false, code: "dnsFailed" },
            { kind: "service", role: "db", state: "not-found" },
          ],
        } as never,
        { type: "environment_down", href: "/ACME/dev" }
      ),
      n({ environment: "ACME Dev" }, { type: "environment_recovered" }),
    ]);
    const items = popup.querySelectorAll("li");
    expect(items[0]?.querySelector("[data-slot=title]")?.textContent).toBe(
      "ACME Dev is down"
    );
    expect(
      items[0]?.querySelector("[data-slot=detail]")?.textContent
    ).toContain("URL: name not found · Database: not found");
    expect(items[1]?.querySelector("[data-slot=title]")?.textContent).toBe(
      "ACME Dev recovered"
    );
  });

  it("renders each item as a link", async () => {
    const popup = await open([n({ ...RUN, kind: "deploy" })]);
    const link = popup.querySelector("li a");
    expect(link?.getAttribute("href")).toBe("/ACME/staging/history");
  });

  it("is wide enough for two-line items", async () => {
    const popup = await open([n({ ...RUN, kind: "deploy" })]);
    expect(popup.className).toContain("w-96");
  });

  it("groups consecutive unread items with the same href", async () => {
    const items = [
      n({ ...RUN, kind: "deploy" }),
      n({ ...RUN, kind: "deploy" }),
      n({ ...RUN, kind: "deploy" }),
      n({ ...RUN, kind: "deploy" }, { read: true }),
    ];
    const popup = await open(items);
    const rows = popup.querySelectorAll("li");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("×3");
    await act(async () => {
      rows[0]?.querySelector("a")?.click();
    });
    expect(markNotificationRead.mock.calls.map((c) => c[0]).sort()).toEqual(
      items
        .slice(0, 3)
        .map((i) => i.id)
        .sort()
    );
  });
});

describe("NotificationBell push offer", () => {
  const offer = () => document.querySelector("[data-slot=push-offer]");
  const click = async (label: string) => {
    const target = [...(offer()?.querySelectorAll("button") ?? [])].find(
      (b) => b.textContent?.trim() === label
    );
    if (!target) throw new Error(`no ${label} button`);
    await act(async () => target.click());
  };
  const reopen = async () => {
    act(() => root.unmount());
    container.remove();
    await open([]);
  };

  it("is offered while push can be turned on here, and goes once it is on", async () => {
    push.state = "off";
    await open([]);
    expect(offer()).not.toBeNull();
    await click(messages.account.notifications.device.enable);
    expect(offer()).toBeNull();
  });

  it("stays when the browser's prompt is closed without an answer", async () => {
    push.state = "off";
    push.enabled = "off";
    await open([]);
    await click(messages.account.notifications.device.enable);
    expect(offer()).not.toBeNull();
  });

  it("does not come back after Not now", async () => {
    push.state = "off";
    await open([]);
    await click(messages.notifications.pushOfferDismiss);
    expect(offer()).toBeNull();
    // The focused button is gone; focus stays in the popover.
    expect(document.activeElement?.getAttribute("data-slot")).toBe(
      "popover-content"
    );
    await reopen();
    expect(offer()).toBeNull();
  });

  it.each(["on", "denied", "unsupported", "ios-install"])(
    "is not shown when push is %s",
    async (state) => {
      push.state = state;
      await open([]);
      expect(offer()).toBeNull();
    }
  );

  it("is not shown in an impersonation session", async () => {
    push.state = "off";
    await open([], true);
    expect(offer()).toBeNull();
  });
});

describe("groupNotifications", () => {
  it("never merges read items", () => {
    const items = [
      n(RUN, { read: true }),
      n(RUN, { read: true }),
      n(RUN, { href: "/other" }),
    ];
    expect(groupNotifications(items).map((g) => g.count)).toEqual([1, 1, 1]);
  });

  it("renders a sentence for every kind", async () => {
    const issue = { key: "ACME", number: "12", title: "Report empty" };
    const popup = await open([
      n(issue, { type: "issue_assigned", href: "/ACME/issues/1" }),
      n(issue, { type: "issue_mention", href: "/ACME/issues/2" }),
      n(issue, { type: "issue_commented", href: "/ACME/issues/3" }),
      n(
        { ...issue, status: "resolved" },
        { type: "issue_status_changed", href: "/ACME/issues/4" }
      ),
      n(
        { ...RUN, kind: "deploy" },
        { type: "run_succeeded", href: "/ACME/staging/history/1" }
      ),
      n(
        { server: "web-1", status: "critical" },
        { type: "server_disk_low", href: "/servers/s1" }
      ),
      n(
        { server: "web-1" },
        { type: "server_disk_recovered", href: "/servers/s1" }
      ),
      n(
        { channel: "mcp", client: "ACME Agent" },
        { type: "approval_requested", href: "/approvals/a1" }
      ),
    ]);
    const titles = [...popup.querySelectorAll("[data-slot=title]")].map(
      (el) => el.textContent
    );
    expect(titles).toEqual([
      "Assigned to you: ACME-12 · Report empty",
      "Mentioned you: ACME-12 · Report empty",
      "New comment on ACME-12 · Report empty",
      "ACME-12 moved to Resolved · Report empty",
      "Deploy succeeded · ACME · Staging",
      "Disk on web-1 is critically low",
      "Disk on web-1 is back to normal",
      "ACME Agent asks for your approval",
    ]);
  });

  it("marks an approval request with its own icon", async () => {
    const popup = await open([
      n(
        { channel: "assistant", client: "" },
        { type: "approval_requested", href: "/approvals/a1" }
      ),
    ]);
    expect(
      popup.querySelector("svg.lucide-shield-question-mark")
    ).not.toBeNull();
    expect(popup.querySelector("[data-slot=title]")?.textContent).toBe(
      "The Assistant asks for your approval"
    );
  });

  it("shows a shared chat with its title and link", async () => {
    const popup = await open([
      n(
        { actor: "Rina", title: "Fees of ACME" },
        { type: "chat_shared", href: "/assistant/shared/s1" }
      ),
      n(
        { actor: "Rina", title: "" },
        { type: "chat_shared", href: "/assistant/shared/s2" }
      ),
    ]);
    const [titled, untitled] = popup.querySelectorAll("li a");
    expect(titled?.getAttribute("href")).toBe("/assistant/shared/s1");
    expect(titled?.querySelector("[data-slot=title]")?.textContent).toBe(
      "Rina shared a chat with you"
    );
    expect(titled?.querySelector("[data-slot=detail]")?.textContent).toContain(
      "Fees of ACME"
    );
    expect(titled?.querySelector("svg.lucide-message-square-share")).not.toBe(
      null
    );
    expect(
      untitled?.querySelector("[data-slot=detail]")?.textContent
    ).toContain("New chat");
  });

  it("links to the notification settings", async () => {
    const popup = await open([n({ ...RUN, kind: "deploy" })]);
    const link = popup.querySelector("a[href='/account?tab=notifications']");
    expect(link?.textContent).toBe("Notification settings");
  });
});
