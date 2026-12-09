// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import enMessages from "../messages/en.json";
import { stubTableLayout } from "./support/table-layout";

// The environment history scrolls through cursor pages with its search and
// facets applied on the server; the facet options come from page 1's `facets`,
// and a run event for this environment refetches the list.

const search = new URLSearchParams();
const push = vi.fn();
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push, replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/acme/dev/history",
  useSearchParams: () => search,
}));

let active: { id: string; environmentId: string }[] = [];
vi.mock("@/components/active-runs-provider", () => ({
  useActiveRuns: () => active,
}));

const calls: { filters: unknown; pageParam: string | null }[] = [];
vi.mock("@/web/api/runs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/web/api/runs")>();
  return {
    ...actual,
    listEnvironmentRunsInfiniteQuery: (
      environmentId: string,
      filters: object
    ) => {
      const options = actual.listEnvironmentRunsInfiniteQuery(
        environmentId,
        filters
      );
      return {
        ...options,
        queryFn: async ({ pageParam }: { pageParam: string | null }) => {
          calls.push({ filters, pageParam });
          return pages[pageParam ?? "first"];
        },
      };
    },
  };
});

const { HistoryClient, historyFacets } = await import(
  "@/web/routes/$locale/_app/-components/env/history-client"
);
const { listEnvironmentRunsInfiniteQuery, runsFiltersFromSearch } =
  await import("@/web/api/runs");

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function run(n: number) {
  return {
    id: `r${n}`,
    environmentId: "env1",
    description: `Run ${n}`,
    status: "success",
    kind: "deploy",
    triggeredBy: null,
    runAt: `2026-12-0${n}T00:00:00.000Z`,
    completedAt: `2026-12-0${n}T00:01:00.000Z`,
    user: null,
    autoUser: null,
  };
}

let pages: Record<string, unknown> = {};
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: QueryClient;
let restoreLayout = () => {};

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function tree(searchProp: Record<string, string>, environmentId = "env1") {
  return (
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={enMessages} timeZone="UTC">
        <HistoryClient
          environmentId={environmentId}
          envPath="/ACME/dev"
          search={searchProp}
        />
      </IntlProvider>
    </QueryClientProvider>
  );
}

async function render(searchProp: Record<string, string> = {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  await act(async () => {
    root.render(tree(searchProp));
  });
  await settle();
}

const descriptions = () =>
  [...container.querySelectorAll("tbody tr[data-index]")].map(
    (tr) => tr.textContent
  );

beforeEach(() => {
  push.mockClear();
  restoreLayout = stubTableLayout({ regionHeight: () => 2000 });
  calls.length = 0;
  active = [];
  pages = {
    first: {
      rows: [run(3), run(2)],
      total: 3,
      nextCursor: "c1",
      facets: {
        users: [{ id: "u-only-later", name: "Zed Later" }],
        hasUnknownUser: true,
        kinds: ["deploy", "provision"],
      },
    },
    c1: { rows: [run(1)], total: null, nextCursor: null, facets: null },
  };
});

afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  restoreLayout();
  root = undefined as never;
});

it("reads the hist_* URL params as server filters", () => {
  expect(
    runsFiltersFromSearch({
      hist_q: " deploy ",
      hist_f_status: "failed,bogus",
      hist_f_kind: "deploy,other",
      hist_f_user: "__unknown",
      hist_p: "3",
    })
  ).toEqual({
    q: "deploy",
    statuses: ["failed"],
    kinds: ["deploy", "other"],
    users: ["__unknown"],
  });
  expect(runsFiltersFromSearch({ hist_p: "3", hist_ps: "100" })).toEqual({});
});

it("keys the query by the URL's filters", () => {
  const base = listEnvironmentRunsInfiniteQuery(
    "env1",
    runsFiltersFromSearch({})
  );
  const failed = listEnvironmentRunsInfiniteQuery(
    "env1",
    runsFiltersFromSearch({ hist_f_status: "failed" })
  );
  expect(failed.queryKey).not.toEqual(base.queryKey);
  expect(failed.queryKey.slice(0, 3)).toEqual([
    "runs",
    "listEnvironmentRunsPage",
    "env1",
  ]);
});

it("builds facet options from the server facets", () => {
  const t = (key: string) => key;
  const facets = historyFacets(
    {
      users: [{ id: "u-only-later", name: "Zed Later" }],
      hasUnknownUser: true,
      kinds: ["deploy", "provision", "other"],
    },
    t
  );
  const options = (id: string) =>
    facets.find((f) => f.columnId === id)?.options ?? [];
  expect(options("user")).toEqual([
    { value: "u-only-later", label: "Zed Later" },
    { value: "__unknown", label: "userUnknown" },
  ]);
  expect(options("kind").map((o) => o.value)).toEqual([
    "deploy",
    "provision",
    "other",
  ]);
  expect(options("kind")[1]?.label).toBe("kindProvision");
  expect(options("status").map((o) => o.value)).toEqual([
    "success",
    "failed",
    "started",
  ]);
});

it("renders the rows of every loaded page, counted by the server total", async () => {
  await render();
  expect(descriptions()).toHaveLength(2);
  expect(container.textContent).toContain("3 runs");
  await act(async () => {
    queryClient.setQueryData(
      listEnvironmentRunsInfiniteQuery("env1", {}).queryKey,
      {
        pages: [pages.first, pages.c1] as never,
        pageParams: [null, "c1"],
      }
    );
  });
  await settle();
  expect(descriptions()).toHaveLength(3);
});

it("queries the server with the URL's filters", async () => {
  await render({ hist_q: "deploy", hist_f_status: "failed" });
  expect(calls[0]).toEqual({
    filters: { q: "deploy", statuses: ["failed"] },
    pageParam: null,
  });
});

it("refetches on a run event for this environment only", async () => {
  await render();
  const invalidate = vi.spyOn(queryClient, "invalidateQueries");
  expect(calls).toHaveLength(1);

  // A run starting in another environment: nothing.
  active = [{ id: "x1", environmentId: "other" }];
  await act(async () => root.render(tree({})));
  await settle();
  expect(invalidate).not.toHaveBeenCalled();
  expect(calls).toHaveLength(1);

  // A run starting here.
  active = [
    { id: "x1", environmentId: "other" },
    { id: "r9", environmentId: "env1" },
  ];
  await act(async () => root.render(tree({})));
  await settle();
  expect(invalidate).toHaveBeenCalledWith({
    queryKey: ["runs", "listEnvironmentRunsPage", "env1"],
  });
  expect(calls).toHaveLength(2);

  // It finishing (leaves the running set): refetch again.
  active = [{ id: "x1", environmentId: "other" }];
  await act(async () => root.render(tree({})));
  await settle();
  expect(invalidate).toHaveBeenCalledTimes(2);
});

it("a row opens its run's page, by click or by Enter", async () => {
  await render();
  const row = container.querySelector<HTMLTableRowElement>(
    "tbody tr[data-index]"
  );
  expect(row?.tabIndex).toBe(0);
  await act(async () => {
    row
      ?.querySelector("td:nth-child(2)")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(push).toHaveBeenLastCalledWith("/ACME/dev/history/r3");
  await act(async () => {
    row?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true })
    );
  });
  expect(push).toHaveBeenCalledTimes(2);
});
