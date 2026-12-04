// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/web/api/client";
import enMessages from "../messages/en.json";
import { stubTableLayout } from "./support/table-layout";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  hide: vi.fn(),
  unhide: vi.fn(),
  defaults: vi.fn(),
  adopt: vi.fn(),
  push: vi.fn(),
  sshKey: vi.fn(),
  line: vi.fn(),
  reinstall: vi.fn(),
  connections: vi.fn(),
  suggestions: vi.fn(),
  link: vi.fn(),
}));
const dialog = vi.hoisted(() => ({ confirm: vi.fn() }));
const search = vi.hoisted(() => ({ value: "" }));
const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}));

vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/use-unsaved-changes", () => ({ useUnsavedChanges: () => {} }));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push: api.push, replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/servers",
  useSearchParams: () => new URLSearchParams(search.value),
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({ confirm: dialog.confirm, confirmTyping: vi.fn() }),
}));
vi.mock("@/web/api/proxmox", () => ({
  listDiscoveredQuery: (
    filters: { connectionId?: string; includeHidden?: boolean } = {}
  ) => ({
    queryKey: ["proxmox", "listDiscovered", [filters]],
    queryFn: () => api.list(filters),
  }),
  listConnectionsQuery: () => ({
    queryKey: ["proxmox", "listConnections"],
    queryFn: api.connections,
  }),
  linkSuggestionsQuery: (serverId?: string) => ({
    queryKey: ["proxmox", "linkSuggestions", serverId ?? null],
    queryFn: () => api.suggestions(serverId),
  }),
  linkServer: api.link,
  hideGuest: api.hide,
  unhideGuest: api.unhide,
  adoptDefaultsQuery: (id: string) => ({
    queryKey: ["proxmox", "adoptDefaults", id],
    queryFn: () => api.defaults(id),
  }),
  adoptGuest: api.adopt,
}));
vi.mock("@/web/api/servers", () => ({
  createServer: vi.fn(),
  updateServer: vi.fn(),
  testServerConnection: vi.fn(),
  reinstallServerKey: api.reinstall,
}));
vi.mock("@/web/api/instance", () => ({
  getInstanceSshKeyQuery: () => ({
    queryKey: ["instance", "getInstanceSshKey"],
    queryFn: api.sshKey,
  }),
  getAuthorizedKeysLineQuery: (from: string) => ({
    queryKey: ["instance", "getAuthorizedKeysLine", from],
    queryFn: () => api.line(from),
    retry: false,
  }),
}));

import { DiscoveredTab } from "../web/routes/$locale/_app/-components/servers/discovered-tab";
import {
  ServersTabs,
  searchWithConnection,
  searchWithTab,
  serversSearch,
} from "../web/routes/$locale/_app/-components/servers/servers-tabs";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const t = enMessages.serversProxmox;

const guest = (over: Record<string, unknown> = {}) => ({
  id: "g1",
  connectionId: "c1",
  connectionName: "node-a",
  node: "pve1",
  vmid: 112,
  type: "qemu",
  name: "app-112",
  status: "running",
  tags: [],
  addresses: [{ address: "10.0.0.112", source: "name" }],
  cpu: 0.25,
  maxcpu: 2,
  mem: 1073741824,
  maxmem: 2147483648,
  maxdisk: 0,
  uptime: 100,
  lastSeenAt: "2026-12-04T10:00:00.000Z",
  hiddenAt: null,
  ...over,
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let restoreLayout = () => {};

async function render(node: React.ReactNode) {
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
          {node}
        </IntlProvider>
      </QueryClientProvider>
    );
  });
}

beforeEach(() => {
  restoreLayout = stubTableLayout({ regionHeight: () => 2000 });
  api.connections.mockResolvedValue([{ id: "c1", name: "node-a" }]);
  api.suggestions.mockResolvedValue([]);
  api.list.mockResolvedValue([
    guest(),
    guest({
      id: "g2",
      name: "db-113",
      vmid: 113,
      addresses: [{ address: "10.0.0.113", source: "config" }],
    }),
  ]);
  api.defaults.mockResolvedValue({
    name: "app-112",
    host: "10.0.0.112",
    hostSource: "name",
    username: "deploy",
  });
  api.sshKey.mockResolvedValue({
    publicKey: "ssh-ed25519 AAAA",
    fingerprint: "SHA256:fp",
    lastJob: null,
  });
  api.line.mockImplementation(async (from: string) => ({
    line: `from="${from}"`,
    command: `install ${from}`,
  }));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.clearAllMocks();
  restoreLayout();
});

const text = () => document.body.textContent ?? "";
const buttons = () => [
  ...document.querySelectorAll<HTMLElement>("button, [role='tab']"),
];
const button = (label: string) =>
  buttons().find((b) => b.textContent?.trim() === label);
const click = (el: Element | null | undefined) => {
  if (!el) throw new Error("nothing to click");
  return act(async () => (el as HTMLElement).click());
};
const input = (name: string) =>
  document.querySelector<HTMLInputElement>(`input[name='${name}']`);
async function type(el: HTMLInputElement | null, value: string) {
  if (!el) throw new Error("no input");
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const flush = async () => {
  // react-query batches its notifications on a timer.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

const ALL = { manage: true, terminal: () => true, files: () => true };
const NONE = { manage: false, terminal: () => false, files: () => false };

describe("servers tabs", () => {
  it("offers the Discovered tab with a count only to server:manage", async () => {
    await render(
      <ServersTabs
        servers={[]}
        can={ALL}
        tab={undefined}
        onTabChange={() => {}}
        connectionId={undefined}
        onConnectionChange={() => {}}
      />
    );
    await flush();
    const tab = button(`${t.tabDiscovered}2`);
    expect(tab).toBeDefined();
  });

  it("hides the Discovered tab without server:manage and never asks for the list", async () => {
    await render(
      <ServersTabs
        servers={[]}
        can={NONE}
        tab="discovered"
        onTabChange={() => {}}
        connectionId={undefined}
        onConnectionChange={() => {}}
      />
    );
    await flush();
    expect(text()).not.toContain(t.tabDiscovered);
    expect(api.list).not.toHaveBeenCalled();
  });
});

describe("servers search", () => {
  it("passes table params through and keeps only a valid tab", () => {
    expect(
      serversSearch({ srv_q: "x", srv_s: "name", tab: "discovered" })
    ).toEqual({
      srv_q: "x",
      srv_s: "name",
      tab: "discovered",
    });
    expect(serversSearch({ srv_q: "x", tab: "bogus" })).toEqual({ srv_q: "x" });
  });

  it("keeps a connection filter and sets or clears it, keeping the rest", () => {
    expect(serversSearch({ tab: "discovered", conn: "c2" })).toEqual({
      tab: "discovered",
      conn: "c2",
    });
    expect(serversSearch({ conn: "" })).toEqual({});
    expect(serversSearch({ conn: 7 })).toEqual({});
    const prev = { tab: "discovered", disc_q: "web" };
    expect(searchWithConnection(prev, "c2")).toEqual({ ...prev, conn: "c2" });
    expect(searchWithConnection({ ...prev, conn: "c2" }, undefined)).toEqual(
      prev
    );
  });

  it("keeps table state over a tab round trip", () => {
    const there = searchWithTab({ srv_q: "x" }, "discovered");
    expect(there).toEqual({ srv_q: "x", tab: "discovered" });
    expect(searchWithTab(there, "servers")).toEqual({ srv_q: "x" });
  });

  it("applies srv_q from the URL to the list", async () => {
    search.value = "srv_q=web";
    const row = (id: string, name: string) => ({
      id,
      name,
      host: "10.0.0.1",
      username: "root",
      auth: "key",
      hostKeyFingerprint: null,
      hostKeyMismatch: false,
      keyMarker: null,
      infraOnly: false,
      disk: null,
      proxmox: null,
    });
    await render(
      <ServersTabs
        servers={[row("a", "web-1"), row("b", "db-1")] as never}
        can={ALL}
        tab={undefined}
        onTabChange={() => {}}
        connectionId={undefined}
        onConnectionChange={() => {}}
      />
    );
    await flush();
    expect(text()).toContain("web-1");
    expect(text()).not.toContain("db-1");
    search.value = "";
  });
});

describe("discovered list", () => {
  const two = [
    { id: "c1", name: "node-a" },
    { id: "c2", name: "node-b" },
  ];
  const connectionSelect = () =>
    document.querySelector<HTMLElement>(`[aria-label='${t.filterConnection}']`);

  it("filters by the connection in the URL and offers the select only for several connections", async () => {
    api.connections.mockResolvedValue(two);
    await render(
      <DiscoveredTab connectionId="c2" onConnectionChange={() => {}} />
    );
    await flush();
    expect(api.list).toHaveBeenLastCalledWith({ connectionId: "c2" });
    expect(connectionSelect()?.textContent).toContain("node-b");
  });

  it("hides the connection select with a single connection", async () => {
    await render(<DiscoveredTab onConnectionChange={() => {}} />);
    await flush();
    expect(api.list).toHaveBeenLastCalledWith({});
    expect(connectionSelect()).toBeNull();
  });

  it("reports a picked connection", async () => {
    api.connections.mockResolvedValue(two);
    const onChange = vi.fn();
    await render(<DiscoveredTab onConnectionChange={onChange} />);
    await flush();
    expect(connectionSelect()?.textContent).toContain(t.allConnections);
    await click(connectionSelect());
    await flush();
    const option = (label: string) =>
      [...document.querySelectorAll<HTMLElement>("[role='option']")].find(
        (o) => o.textContent?.trim() === label
      );
    await click(option("node-b"));
    expect(onChange).toHaveBeenLastCalledWith("c2");
  });

  it("lists link suggestions with their count and kind, and Link links", async () => {
    api.suggestions.mockResolvedValue([
      {
        serverId: "s1",
        serverName: "web-1",
        kind: "guessed",
        current: null,
        guests: [
          {
            id: "g9",
            name: "web-guest",
            connectionName: "node-a",
            node: "pve1",
            vmid: 120,
            type: "qemu",
            status: "running",
            addresses: [{ address: "10.0.0.120", source: "name" }],
          },
        ],
      },
    ]);
    api.link.mockResolvedValue({ serverId: "s1", guestId: "g9" });
    await render(<DiscoveredTab onConnectionChange={() => {}} />);
    await flush();
    expect(api.suggestions).toHaveBeenCalledWith(undefined);
    expect(text()).toContain("1 link suggestion");
    expect(text()).toContain(t.suggestionGuessed);
    expect(text()).toContain("web-1");
    expect(text()).toContain("web-guest");
    expect(
      document.querySelector("a[href='/servers/s1']")?.textContent
    ).toContain("web-1");
    await click(button(t.link));
    await flush();
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(api.link).toHaveBeenCalledWith("s1", "g9");
    expect(toast.success).toHaveBeenCalledWith(t.linked);
  });

  it("confirms before replacing the current link of a moved guest", async () => {
    api.suggestions.mockResolvedValue([
      {
        serverId: "s1",
        serverName: "web-1",
        kind: "moved",
        current: { connectionName: "node-a", node: "pve1", vmid: 101 },
        guests: [
          {
            id: "g9",
            name: "web-guest",
            connectionName: "node-b",
            node: "pve2",
            vmid: 120,
            type: "qemu",
            status: "running",
            addresses: [],
          },
        ],
      },
    ]);
    dialog.confirm.mockResolvedValue(false);
    await render(<DiscoveredTab onConnectionChange={() => {}} />);
    await flush();
    expect(text()).toContain(t.suggestionMoved);
    await click(button(t.link));
    await flush();
    expect(dialog.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        description: expect.stringContaining("node-a · pve1 · VMID 101"),
      })
    );
    expect(api.link).not.toHaveBeenCalled();
  });

  it("shows no suggestions section when there are none", async () => {
    await render(<DiscoveredTab onConnectionChange={() => {}} />);
    await flush();
    expect(text()).not.toContain("link suggestion");
  });

  it("shows a coded adopt-defaults error with Try again", async () => {
    api.defaults.mockRejectedValueOnce(
      new ApiError(404, "gone", "proxmoxGuestNotFound")
    );
    await render(<DiscoveredTab onConnectionChange={() => {}} />);
    await flush();
    await click(button(t.adopt));
    await flush();
    expect(text()).toContain(enMessages.proxmox.errors.proxmoxGuestNotFound);
    await click(button(enMessages.common.tryAgain));
    await flush();
    expect(api.defaults).toHaveBeenCalledTimes(2);
    expect(input("name")?.value).toBe("app-112");
  });

  it("labels a name-derived address Guessed and a config one From config", async () => {
    await render(<DiscoveredTab onConnectionChange={() => {}} />);
    await flush();
    const rows = [...document.querySelectorAll("tbody tr")].map(
      (r) => r.textContent ?? ""
    );
    expect(rows[0]).toContain("10.0.0.112");
    expect(rows[0]).toContain(t.sourceGuessed);
    expect(rows[1]).toContain("10.0.0.113");
    expect(rows[1]).toContain(t.sourceConfig);
    expect(rows[0]).toContain("node-a");
    expect(rows[0]).toContain("VMID 112");
  });

  it("hides a guest, and Show hidden brings hidden guests back with Show again", async () => {
    api.hide.mockResolvedValue({ id: "g1", hiddenAt: "2026-12-04T10:00:00Z" });
    api.unhide.mockResolvedValue({ id: "g2", hiddenAt: null });
    await render(<DiscoveredTab onConnectionChange={() => {}} />);
    await flush();
    await click(button(t.hide));
    expect(api.hide).toHaveBeenCalledWith("g1");

    api.list.mockResolvedValue([guest({ id: "g2", hiddenAt: "2026-12-01" })]);
    await click(document.querySelector("[role='switch']"));
    await flush();
    expect(api.list).toHaveBeenLastCalledWith({ includeHidden: true });
    expect(text()).toContain(t.hiddenBadge);
    await click(button(t.unhide));
    expect(api.unhide).toHaveBeenCalledWith("g2");
  });

  it("adopt opens the form prefilled and notes a guessed host", async () => {
    await render(<DiscoveredTab onConnectionChange={() => {}} />);
    await flush();
    await click(button(t.adopt));
    await flush();
    expect(input("name")?.value).toBe("app-112");
    expect(input("host")?.value).toBe("10.0.0.112");
    expect(input("username")?.value).toBe("deploy");
    expect(text()).toContain(enMessages.serverForm.hostGuessedNote);
    await type(input("host"), "10.0.0.50");
    expect(text()).not.toContain(enMessages.serverForm.hostGuessedNote);
  });

  it("does not note a config host", async () => {
    api.defaults.mockResolvedValue({
      name: "db-113",
      host: "10.0.0.113",
      hostSource: "config",
      username: null,
    });
    await render(<DiscoveredTab onConnectionChange={() => {}} />);
    await flush();
    const adoptButtons = buttons().filter(
      (b) => b.textContent?.trim() === t.adopt
    );
    await click(adoptButtons[1]);
    await flush();
    expect(input("host")?.value).toBe("10.0.0.113");
    expect(input("username")?.value).toBe("");
    expect(text()).not.toContain(enMessages.serverForm.hostGuessedNote);
  });

  it("key already installed needs sshFrom, then adopts and opens the new server", async () => {
    api.adopt.mockResolvedValue({
      success: true,
      data: { id: "s-new", name: "app-112" },
      message: "Server created",
    });
    await render(<DiscoveredTab onConnectionChange={() => {}} />);
    await flush();
    await click(button(t.adopt));
    await flush();
    const keyRadio = [...document.querySelectorAll("label")].find((l) =>
      l.textContent?.includes(enMessages.serverForm.methodKeyAdopt)
    );
    await click(keyRadio);
    await click(button(enMessages.serverForm.create));
    await flush();
    expect(api.adopt).not.toHaveBeenCalled();
    await type(input("sshFrom"), "10.0.0.0/24");
    await click(button(enMessages.serverForm.create));
    await flush();
    expect(api.adopt).toHaveBeenCalledWith(
      "g1",
      expect.objectContaining({
        name: "app-112",
        host: "10.0.0.112",
        username: "deploy",
        auth: "key",
        sshFrom: "10.0.0.0/24",
      })
    );
    expect(api.push).toHaveBeenCalledWith("/servers/s-new");
  });

  it("shows a refused adopt from its code", async () => {
    api.adopt.mockResolvedValue({
      success: false,
      message: "english fallback",
      code: "proxmoxGuestAlreadyLinked",
    });
    await render(<DiscoveredTab onConnectionChange={() => {}} />);
    await flush();
    await click(button(t.adopt));
    await flush();
    const keyRadio = [...document.querySelectorAll("label")].find((l) =>
      l.textContent?.includes(enMessages.serverForm.methodKeyAdopt)
    );
    await click(keyRadio);
    await type(input("sshFrom"), "10.0.0.0/24");
    await click(button(enMessages.serverForm.create));
    await flush();
    expect(toast.error).toHaveBeenCalledWith(
      enMessages.proxmox.errors.proxmoxGuestAlreadyLinked
    );
    expect(api.push).not.toHaveBeenCalled();
  });
});
