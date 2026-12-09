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

describe("activity page server and environment events", () => {
  it("renders a sentence for every action, none unknown", async () => {
    const text = await renderEvents([
      row("1", "server.created", { server: "ACME Host", host: "10.0.0.5" }),
      row("2", "server.updated", {
        server: "ACME Host",
        changed: "host,password",
        hostFrom: "10.0.0.5",
        hostTo: "10.0.0.6",
        passwordChanged: "true",
        hostKeyCleared: "true",
      }),
      row("3", "server.deleted", { server: "ACME Old" }),
      row("4", "server.bulkDeleted", {
        servers: "ACME One, ACME Two",
        count: 2,
      }),
      row("5", "environment.created", {
        environment: "ACME Staging",
        project: "ACME Alpha",
      }),
      row("6", "environment.updated", {
        environment: "ACME Staging",
        changed: "project,dbPassword",
        projectFrom: "ACME Alpha",
        projectTo: "ACME Beta",
        dbPasswordChanged: "true",
        servicesAdded: "frontend",
      }),
      row("7", "environment.teardownStarted", {
        environment: "ACME Staging",
        production: "true",
      }),
      row("8", "environment.teardownRetried", { environment: "ACME Dev" }),
      row("9", "environment.teardownCanceled", { environment: "ACME Dev" }),
      // Written by earlier releases.
      row("10", "environment.teardownCancelled", { environment: "ACME Old" }),
    ]);
    expect(text).toContain("added the server ACME Host (10.0.0.5)");
    expect(text).toContain(
      "changed the server ACME Host (host: 10.0.0.5 → 10.0.0.6, password, host key pin cleared)"
    );
    expect(text).toContain("deleted the server ACME Old");
    expect(text).toContain("deleted 2 servers: ACME One, ACME Two");
    expect(text).toContain("created ACME Staging in ACME Alpha");
    expect(text).toContain(
      "changed ACME Staging (project: ACME Alpha → ACME Beta, database password, + Frontend)"
    );
    expect(text).toContain("started deleting ACME Staging (production)");
    expect(text).toContain("resumed deleting ACME Dev");
    expect(text).not.toContain("resumed deleting ACME Dev (");
    expect(text).toContain("canceled deleting ACME Dev");
    expect(text).toContain("canceled deleting ACME Old");
    expect(text).not.toContain("sftpRoot");
    expect(text).not.toMatch(/unknown/i);
  });
});
