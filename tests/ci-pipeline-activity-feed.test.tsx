// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { describe, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import enMessages from "../messages/en.json";
import idMessages from "../messages/id.json";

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

const branding = {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
};
const messagesByLocale = {
  en: applyBranding(enMessages, branding),
  id: applyBranding(idMessages, branding),
};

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

async function renderEvents(
  events: ReturnType<typeof row>[],
  locale: "en" | "id"
) {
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
        <IntlProvider locale={locale} messages={messagesByLocale[locale]}>
          <ActivityFeed filters={{}} onFiltersChange={() => {}} />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  const text = container.textContent ?? "";
  await act(async () => root.unmount());
  return text;
}

const events = [
  row("1", "app.build.cancel", {
    component: "acme-web",
    branch: "main",
    number: 41,
  }),
  row("2", "app.build.restart", {
    component: "acme-web",
    branch: "main",
    number: 41,
    newNumber: 42,
  }),
];

describe("activity page CI pipeline events", () => {
  it("renders the cancel and restart sentences in English", async () => {
    const text = await renderEvents(events, "en");
    expect(text).toContain("Rina canceled build #41 of acme-web (main)");
    expect(text).toContain(
      "Rina restarted build #41 of acme-web (main) as #42"
    );
  });

  it("renders them in Indonesian", async () => {
    const text = await renderEvents(events, "id");
    expect(text).toContain("Rina membatalkan build #41 acme-web (main)");
    expect(text).toContain(
      "Rina menjalankan ulang build #41 acme-web (main) sebagai #42"
    );
  });
});
