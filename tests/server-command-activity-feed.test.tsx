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

describe("activity page server commands", () => {
  it("names the actor, the server, the masked command and the agent", async () => {
    const text = await renderEvents([
      row(
        "1",
        "server.command",
        {
          server: "acme-node",
          command: "df -h /srv",
          exitCode: 0,
          viaChannel: "mcp",
          viaClient: "ACME Agent",
          approvalId: "approval-7",
        },
        "Admin One"
      ),
      row(
        "2",
        "server.command",
        { server: "acme-node", command: "sleep 900", outcome: "timedOut" },
        "Admin One"
      ),
      row(
        "3",
        "server.command",
        {
          server: "acme-node",
          command: "PGPASSWORD=•••• psql -c 'select 1'",
          outcome: "unknown",
        },
        "Admin One"
      ),
      // A row recorded before outcome existed.
      row(
        "4",
        "server.command",
        { server: "acme-node", command: "sleep 901", timedOut: "true" },
        "Admin One"
      ),
    ]);
    expect(text).toContain("Admin One ran a command on acme-node: df -h /srv");
    expect(text).toContain("ACME Agent");
    expect(text).toContain(
      "Admin One ran a command on acme-node (stopped at its time limit): sleep 900"
    );
    expect(text).toContain(
      "Admin One ran a command on acme-node (the connection was lost: its outcome is unknown): PGPASSWORD=•••• psql -c 'select 1'"
    );
    expect(text).toContain(
      "Admin One ran a command on acme-node (stopped at its time limit): sleep 901"
    );
    expect(text).not.toContain("did something");
  });
});
