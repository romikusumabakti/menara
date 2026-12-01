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

const row = (id: string, action: string, data: Record<string, unknown>) => ({
  id,
  action,
  data,
  actorId: null,
  actorName: "Rina",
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

describe("activity page integration events", () => {
  it("renders a sentence for every action, none unknown", async () => {
    const text = await renderEvents([
      row("1", "ciConnection.updated", {
        connection: "ACME CI",
        changed: "baseUrl,apiToken",
        baseUrlFrom: "https://a.example.com",
        baseUrlTo: "https://b.example.com",
        apiTokenChanged: "true",
      }),
      row("2", "jiraConnection.created", {
        connection: "ACME Jira",
        baseUrl: "https://acme.example.com",
        flavor: "cloud",
      }),
      row("3", "jiraConnection.updated", {
        connection: "ACME Jira",
        changed: "email,apiToken",
        apiTokenChanged: "true",
      }),
      row("4", "jiraConnection.deleted", {
        connection: "ACME Jira",
        count: 2,
        projects: "ACME Alpha, ACME Beta",
      }),
      row("5", "jiraConnection.deleted", {
        connection: "ACME Empty",
        count: 0,
        projects: "",
      }),
      row("6", "jiraLink.saved", {
        project: "ACME Alpha",
        connection: "ACME Jira",
        jiraProjectKey: "ACME",
        created: "true",
      }),
      row("7", "jiraLink.saved", {
        project: "ACME Beta",
        connection: "ACME Jira",
        jiraProjectKey: "BETA",
        created: "false",
      }),
      row("8", "jiraLink.unlinked", {
        project: "ACME Alpha",
        jiraProjectKey: "ACME",
      }),
      row("9", "jiraLink.syncRequested", {
        project: "ACME Alpha",
        full: "true",
      }),
      row("10", "cloudflareZone.created", { zone: "example.com" }),
      row("11", "cloudflareZone.updated", {
        zone: "example.com",
        changed: "zoneId,apiToken",
        zoneIdFrom: "aaa",
        zoneIdTo: "bbb",
        apiTokenChanged: "true",
      }),
      row("12", "cloudflareZone.deleted", { zone: "example.com" }),
      row("13", "tunnel.created", {
        tunnel: "ACME Tunnel",
        server: "ACME Host",
      }),
      row("14", "tunnel.updated", {
        tunnel: "ACME Tunnel",
        changed: "serverId,stackDir",
        stackDirFrom: "/a",
        stackDirTo: "/b",
      }),
      row("15", "tunnel.deleted", { tunnel: "ACME Tunnel" }),
      row("16", "tunnel.remoteRegistered", {
        tunnel: "ACME Edge",
        server: "ACME Host",
      }),
      row("17", "tunnel.remoteDeleted", {
        tunnel: "ACME Edge",
        server: "ACME Host",
      }),
    ]);
    expect(text).toContain(
      "changed the CI connection ACME CI (URL: https://a.example.com → https://b.example.com, API token)"
    );
    expect(text).toContain(
      "added the Jira connection ACME Jira (https://acme.example.com)"
    );
    expect(text).toContain(
      "changed the Jira connection ACME Jira (email, API token)"
    );
    expect(text).toContain(
      "deleted the Jira connection ACME Jira (unlinked 2 projects: ACME Alpha, ACME Beta)"
    );
    expect(text).toMatch(/deleted the Jira connection ACME Empty(?! \()/);
    expect(text).toContain(
      "linked ACME Alpha to the Jira project ACME on ACME Jira"
    );
    expect(text).toContain(
      "updated the Jira link of ACME Beta (BETA on ACME Jira)"
    );
    expect(text).toContain("unlinked ACME Alpha from the Jira project ACME");
    expect(text).toContain("requested a full Jira sync of ACME Alpha");
    expect(text).toContain("added the Cloudflare zone example.com");
    expect(text).toContain(
      "changed the Cloudflare zone example.com (Cloudflare zone ID: aaa → bbb, API token)"
    );
    expect(text).toContain("deleted the Cloudflare zone example.com");
    expect(text).toContain("registered the tunnel ACME Tunnel on ACME Host");
    expect(text).toContain(
      "changed the tunnel ACME Tunnel (server, stack directory: /a → /b)"
    );
    expect(text).toContain("removed the tunnel ACME Tunnel");
    expect(text).toContain(
      "registered the remote tunnel ACME Edge on ACME Host"
    );
    expect(text).toContain(
      "removed the remote tunnel ACME Edge from ACME Host"
    );
    expect(text).not.toMatch(/unknown/i);
  });
});
