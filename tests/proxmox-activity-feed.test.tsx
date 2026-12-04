// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { describe, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import enMessages from "../messages/en.json";

vi.mock("@/web/api/activity", async () => {
  const { infiniteQueryOptions } = await import("@tanstack/react-query");
  return {
    listActivityInfiniteQuery: () =>
      infiniteQueryOptions({
        queryKey: ["activity", "listActivityPage"],
        initialPageParam: undefined as string | undefined,
        queryFn: async () => ({ items: [], nextCursor: null }),
        getNextPageParam: () => undefined,
      }),
  };
});
vi.mock("@/web/api/users", async () => {
  const { queryOptions } = await import("@tanstack/react-query");
  return {
    listPeopleQuery: () =>
      queryOptions({
        queryKey: ["users", "listPeople"],
        queryFn: async () => [],
      }),
  };
});

import { ActivityFeed } from "../web/routes/$locale/_app/-components/admin/activity-feed";

const messages = applyBranding(enMessages, {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
});

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const row = (
  id: string,
  action: string,
  data: Record<string, unknown>,
  actorName: string | null = null
) => ({
  id,
  action,
  data,
  actorId: actorName ? "00000000-0000-7000-8000-00000000a001" : null,
  actorName,
  actorImage: null,
  createdAt: new Date().toISOString(),
});

async function renderEvents(events: ReturnType<typeof row>[]) {
  const queryClient = new QueryClient();
  queryClient.setQueryData(["activity", "listActivityPage"], {
    pages: [{ items: events, nextCursor: null }],
    pageParams: [undefined],
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages}>
          <ActivityFeed filters={{}} onFiltersChange={() => {}} />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  const text = container.textContent ?? "";
  await act(async () => root.unmount());
  return text;
}

describe("activity page Proxmox auto-link", () => {
  it("names the server, the guest and the matched address without an actor", async () => {
    const text = await renderEvents([
      row("1", "server.proxmoxAutoLinked", {
        server: "Example 1",
        connection: "Node A",
        node: "pve1",
        vmid: 101,
        address: "10.20.0.15",
      }),
    ]);
    expect(text).toContain(
      "Example 1 was linked automatically to Proxmox guest 101 on Node A · pve1 (config address 10.20.0.15)"
    );
    expect(text).not.toContain("did something");
  });
});

describe("activity page Proxmox guests and links", () => {
  const guest = {
    guest: "app-15",
    connection: "Node A",
    node: "pve1",
    vmid: 101,
  };

  it("names the actor, the server and the guest", async () => {
    const text = await renderEvents([
      row(
        "1",
        "proxmox.guest.adopted",
        { server: "Example 1", ...guest },
        "Admin One"
      ),
      row("2", "proxmox.guest.hidden", guest, "Admin One"),
      row("3", "proxmox.guest.unhidden", guest, "Admin One"),
      row(
        "4",
        "server.proxmoxLinked",
        { server: "Example 1", ...guest },
        "Admin One"
      ),
      row(
        "5",
        "server.proxmoxUnlinked",
        { server: "Example 1", ...guest },
        "Admin One"
      ),
      row(
        "6",
        "server.proxmoxLinked",
        {
          server: "Example 1",
          guest: "app-16",
          connection: "Node B",
          node: "pve2",
          vmid: 250,
          fromGuest: "app-15",
          fromConnection: "Node A",
          fromNode: "pve1",
          fromVmid: 101,
        },
        "Admin One"
      ),
    ]);
    for (const sentence of [
      "Admin One adopted Proxmox guest app-15 (101 on Node A · pve1) as server Example 1",
      "Admin One hid Proxmox guest app-15 (101 on Node A · pve1) from the discovered list",
      "Admin One brought Proxmox guest app-15 (101 on Node A · pve1) back to the discovered list",
      "Admin One linked Example 1 to Proxmox guest app-15 (101 on Node A · pve1)",
      "Admin One unlinked Example 1 from Proxmox guest app-15 (101 on Node A · pve1)",
      "Admin One re-linked Example 1 from Proxmox guest app-15 (101 on Node A · pve1) to app-16 (250 on Node B · pve2)",
    ])
      expect(text).toContain(sentence);
    expect(text).not.toContain("did something");
  });
});
