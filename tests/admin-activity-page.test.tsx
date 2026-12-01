// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import enMessages from "../messages/en.json";

type Page = { items: ReturnType<typeof row>[]; nextCursor: string | null };
const api = vi.hoisted(() => ({
  pages: new Map<string, Page>(),
  calls: [] as Record<string, unknown>[],
}));

vi.mock("@/web/api/activity", async () => {
  const { infiniteQueryOptions } = await import("@tanstack/react-query");
  return {
    listActivityInfiniteQuery: (filters: Record<string, unknown>) =>
      infiniteQueryOptions({
        queryKey: ["activity", "listActivityPage", filters],
        initialPageParam: undefined as string | undefined,
        queryFn: async ({ pageParam }) => {
          api.calls.push({ ...filters, cursor: pageParam });
          return (
            api.pages.get(pageParam ?? "first") ?? {
              items: [],
              nextCursor: null,
            }
          );
        },
        getNextPageParam: (last: Page) => last.nextCursor ?? undefined,
      }),
  };
});
vi.mock("@/web/api/users", async () => {
  const { queryOptions } = await import("@tanstack/react-query");
  return {
    listPeopleQuery: () =>
      queryOptions({
        queryKey: ["users", "listPeople"],
        queryFn: async () => [{ id: "u1", name: "Alice Example", image: null }],
      }),
  };
});

const { ActivityFeed } = await import(
  "@/web/routes/$locale/_app/-components/admin/activity-feed"
);

const messages = applyBranding(enMessages, {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
});

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function row(id: string) {
  return {
    id,
    action: "profile.updated",
    data: {},
    actorId: null,
    actorName: null,
    actorImage: null,
    createdAt: new Date().toISOString(),
  };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onFiltersChange = vi.fn();

async function render(filters: Record<string, string> = {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ActivityFeed filters={filters} onFiltersChange={onFiltersChange} />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  api.pages.clear();
  api.calls.length = 0;
  onFiltersChange.mockClear();
});

const loadMore = () =>
  [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === enMessages.activity.loadMore
  );

describe("activity feed", () => {
  it("loads the next page on Load more", async () => {
    api.pages.set("first", { items: [row("a"), row("b")], nextCursor: "c1" });
    api.pages.set("c1", { items: [row("c")], nextCursor: null });
    await render();
    expect(container.querySelectorAll("li")).toHaveLength(2);
    await act(async () => loadMore()?.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.querySelectorAll("li")).toHaveLength(3);
    expect(api.calls.at(-1)?.cursor).toBe("c1");
  });

  it("hides Load more when there is no next page", async () => {
    api.pages.set("first", { items: [row("a")], nextCursor: null });
    await render();
    expect(loadMore()).toBeUndefined();
  });

  it("shows empty state for a filter with no rows", async () => {
    await render({ area: "deploys" });
    expect(container.textContent).toContain(enMessages.activity.emptyFiltered);
  });

  it("passes the filters to the query", async () => {
    api.pages.set("first", { items: [row("a")], nextCursor: null });
    await render({ area: "deploys", actor: "u1", from: "2026-03-01" });
    expect(api.calls[0]).toMatchObject({
      area: "deploys",
      actor: "u1",
      from: "2026-03-01",
    });
  });

  it("clears every filter at once", async () => {
    await render({ area: "deploys", actor: "u1" });
    const clear = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === enMessages.activity.filters.clear
    );
    await act(async () => clear?.click());
    expect(onFiltersChange).toHaveBeenCalledWith({});
  });
});
