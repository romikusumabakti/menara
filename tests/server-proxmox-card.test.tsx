// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../messages/en.json";

const api = vi.hoisted(() => ({
  suggestions: vi.fn(),
  link: vi.fn(),
  unlink: vi.fn(),
  updateAddress: vi.fn(),
  confirm: vi.fn(),
}));
const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}));

vi.mock("sonner", () => ({ toast }));
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({ confirm: api.confirm, confirmTyping: vi.fn() }),
}));
vi.mock("@/web/api/proxmox", () => ({
  linkSuggestionsQuery: (serverId?: string) => ({
    queryKey: ["proxmox", "linkSuggestions", serverId ?? null],
    queryFn: () => api.suggestions(serverId),
  }),
  linkServer: api.link,
  unlinkServer: api.unlink,
  updateServerAddressFromGuest: api.updateAddress,
}));

import { ProxmoxCard } from "../web/routes/$locale/_app/-components/servers/proxmox-card";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const t = enMessages.serversProxmox;

const proxmox = (over: Record<string, unknown> = {}) => ({
  connectionName: "node-a",
  node: "pve1",
  vmid: 112,
  type: "qemu",
  status: "running",
  cpu: 0.253,
  maxcpu: 2,
  mem: 1073741824,
  maxmem: 2147483648,
  uptime: 100,
  lastSeenAt: "2026-12-04T10:00:00.000Z",
  webUrl: "https://10.0.0.5:8006/#v1:0:=qemu%2F112:4:::::::",
  drift: null,
  ...over,
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function render(props: {
  host?: string;
  proxmox: ReturnType<typeof proxmox> | null;
  canManage?: boolean;
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={enMessages} timeZone="UTC">
          <ProxmoxCard
            serverId="s1"
            serverName="web-1"
            host={props.host ?? "10.0.0.20"}
            proxmox={props.proxmox as never}
            canManage={props.canManage ?? true}
          />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
}

beforeEach(() => {
  api.suggestions.mockResolvedValue([]);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

const text = () => document.body.textContent ?? "";
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label
  );
const click = (el: Element | null | undefined) => {
  if (!el) throw new Error("nothing to click");
  return act(async () => (el as HTMLElement).click());
};
const flush = async () => {
  // react-query batches its notifications on a timer.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

describe("Proxmox card status", () => {
  it.each([
    ["running", t.statusRunning],
    ["stopped", t.statusStopped],
    ["unknown", t.statusUnknown],
    ["missing", t.statusMissing],
  ])("shows the %s badge", async (status, label) => {
    await render({ proxmox: proxmox({ status }) });
    await flush();
    expect(text()).toContain(label);
  });

  it("shows node, VMID, CPU percent from the fraction and RAM used/max", async () => {
    await render({ proxmox: proxmox() });
    await flush();
    expect(text()).toContain("pve1");
    expect(text()).toContain("VMID 112");
    expect(text()).toContain("25%");
    expect(text()).toContain("1 GB");
    expect(text()).toContain("2 GB");
    expect(text()).toContain("As of");
  });

  it("opens Proxmox in a new tab without referrer", async () => {
    await render({ proxmox: proxmox() });
    await flush();
    const link = document.querySelector<HTMLAnchorElement>(
      "a[href^='https://10.0.0.5:8006']"
    );
    expect(link?.target).toBe("_blank");
    expect(link?.rel).toBe("noreferrer noopener");
    expect(link?.textContent).toContain(t.openInProxmox);
  });

  it("renders nothing for an unlinked server without suggestions", async () => {
    await render({ proxmox: null });
    await flush();
    expect(container.textContent).toBe("");
  });
});

describe("Proxmox card drift", () => {
  const drift = { configAddresses: ["10.0.0.99"] };

  it("offers Update address for an IP host, after a confirm about the host key", async () => {
    api.confirm.mockResolvedValue(true);
    api.updateAddress.mockResolvedValue({ success: true, message: "ok" });
    await render({ proxmox: proxmox({ drift }) });
    await flush();
    expect(text()).toContain(t.driftTitle);
    expect(text()).toContain("10.0.0.99");
    await click(button(t.updateAddress));
    expect(api.confirm).toHaveBeenCalledOnce();
    expect(JSON.stringify(api.confirm.mock.calls[0])).toContain(
      "pinned host key is cleared"
    );
    expect(api.updateAddress).toHaveBeenCalledWith("s1");
  });

  it("lists several config addresses without an Update address button", async () => {
    await render({
      proxmox: proxmox({
        drift: { configAddresses: ["10.0.0.98", "10.0.0.99"] },
      }),
    });
    await flush();
    expect(text()).toContain(t.driftTitle);
    expect(text()).toContain("10.0.0.98, 10.0.0.99");
    expect(button(t.updateAddress)).toBeUndefined();
  });

  it("names the single new address in the confirm", async () => {
    api.confirm.mockResolvedValue(false);
    await render({ proxmox: proxmox({ drift }) });
    await flush();
    await click(button(t.updateAddress));
    expect(JSON.stringify(api.confirm.mock.calls[0])).toContain("10.0.0.99");
  });

  it("does not update when the confirm is declined", async () => {
    api.confirm.mockResolvedValue(false);
    await render({ proxmox: proxmox({ drift }) });
    await flush();
    await click(button(t.updateAddress));
    expect(api.updateAddress).not.toHaveBeenCalled();
  });

  it("only warns for a DNS host", async () => {
    await render({
      host: "db.example.internal",
      proxmox: proxmox({ drift }),
    });
    await flush();
    expect(text()).toContain(t.driftTitle);
    expect(button(t.updateAddress)).toBeUndefined();
  });

  it("shows a refused update from its code", async () => {
    api.confirm.mockResolvedValue(true);
    api.updateAddress.mockResolvedValue({
      success: false,
      message: "english",
      code: "proxmoxNoConfigAddress",
    });
    await render({ proxmox: proxmox({ drift }) });
    await flush();
    await click(button(t.updateAddress));
    expect(toast.error).toHaveBeenCalledWith(
      enMessages.proxmox.errors.proxmoxNoConfigAddress
    );
  });

  it("hides the actions from callers without server:manage", async () => {
    await render({ proxmox: proxmox({ drift }), canManage: false });
    await flush();
    expect(text()).toContain(t.driftTitle);
    expect(button(t.updateAddress)).toBeUndefined();
    expect(button(t.unlink)).toBeUndefined();
  });
});

describe("Proxmox card links", () => {
  const suggestion = (kind: string) => ({
    serverId: "s1",
    serverName: "web-1",
    kind,
    guests: [
      {
        id: "g9",
        name: "web-9",
        connectionName: "node-a",
        node: "pve2",
        vmid: 9,
        type: "qemu",
        status: "running",
        addresses: [{ address: "10.0.0.20", source: "name" }],
      },
    ],
  });

  it("lists suggestions with their kind and links one", async () => {
    api.suggestions.mockResolvedValue([suggestion("guessed")]);
    api.link.mockResolvedValue({ serverId: "s1", guestId: "g9" });
    await render({ proxmox: null });
    await flush();
    expect(api.suggestions).toHaveBeenCalledWith("s1");
    expect(text()).toContain(t.suggestionGuessed);
    expect(text()).toContain("web-9");
    await click(button(t.link));
    expect(api.confirm).not.toHaveBeenCalled();
    expect(api.link).toHaveBeenCalledWith("s1", "g9");
  });

  it("asks before re-linking a linked server", async () => {
    api.suggestions.mockResolvedValue([suggestion("moved")]);
    api.confirm.mockResolvedValue(false);
    await render({ proxmox: proxmox({ status: "missing" }) });
    await flush();
    expect(text()).toContain(t.suggestionMoved);
    await click(button(t.link));
    expect(api.confirm).toHaveBeenCalledOnce();
    expect(api.link).not.toHaveBeenCalled();
  });

  it("unlinks after a confirm", async () => {
    api.confirm.mockResolvedValue(true);
    api.unlink.mockResolvedValue({ serverId: "s1" });
    await render({ proxmox: proxmox() });
    await flush();
    await click(button(t.unlink));
    expect(api.confirm).toHaveBeenCalledOnce();
    expect(api.unlink).toHaveBeenCalledWith("s1");
  });

  it("does not unlink when declined", async () => {
    api.confirm.mockResolvedValue(false);
    await render({ proxmox: proxmox() });
    await flush();
    await click(button(t.unlink));
    expect(api.unlink).not.toHaveBeenCalled();
  });
});
