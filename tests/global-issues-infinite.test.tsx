// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import enMessages from "../messages/en.json";
import { stubTableLayout } from "./support/table-layout";

// The global issue list scrolls through cursor pages: rows of every loaded
// page render in order, edits patch the cached pages in place, deletes drop
// the row, and the URL's filters (not its old page params) pick the query.

const search = new URLSearchParams();
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({ href, children, ...rest }: Record<string, unknown>) => (
    <a href={String(href)} {...rest}>
      {children as never}
    </a>
  ),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/issues",
  useSearchParams: () => search,
}));

const confirm = vi.fn(async () => true);
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({ confirm }),
}));

// A plain button stands in for the Base UI select, which needs a real layout.
vi.mock("@/components/issues-board", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  StatusSelect: ({
    value,
    onChange,
  }: {
    value: string;
    onChange: (s: string) => void;
  }) => (
    <button
      type="button"
      data-testid="status"
      onClick={() => onChange("closed")}
    >
      {value}
    </button>
  ),
}));

const toastError = vi.fn();
vi.mock("sonner", () => ({
  toast: { error: toastError, success: vi.fn() },
}));

const calls: unknown[] = [];
const setIssueStatus = vi.fn(async () => ({ success: true }));
const bulkDeleteIssues = vi.fn(async () => ({ success: true }));
vi.mock("@/web/api/issues", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/web/api/issues")>();
  return {
    ...actual,
    setIssueStatus,
    bulkDeleteIssues,
    listAllIssuesInfiniteQuery: (query: object) => {
      const options = actual.listAllIssuesInfiniteQuery(query);
      return {
        ...options,
        queryFn: async ({ pageParam }: { pageParam: string | null }) => {
          calls.push({ query, pageParam });
          return pages[pageParam ?? "first"];
        },
      };
    },
  };
});

import type { IssuePage } from "@/web/api/issues";

const { GlobalIssuesTable } = await import("@/components/global-issues-client");
const { issueQueryFromSearch, listAllIssuesInfiniteQuery } = await import(
  "@/web/api/issues"
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function issue(n: number, status = "open") {
  return {
    id: `i${n}`,
    number: n,
    title: `Issue ${n}`,
    status,
    type: "task",
    priority: "medium",
    jiraKey: null,
    jiraStatusName: null,
    project: { id: "p1", key: "ACME", name: "ACME" },
    environment: null,
    assigneeId: null,
    assignee: null,
    labels: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
  };
}

let pages: Record<string, unknown> = {};
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: QueryClient;
let restoreLayout = () => {};
const messages = enMessages;

const QUERY = { status: "open", view: "table" as const };

async function render(query: object = QUERY) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <GlobalIssuesTable
            query={query}
            users={[]}
            allLabels={[]}
            projects={[]}
            savedViews={[]}
            filters={{ status: "open" }}
          />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

const titles = () =>
  [...container.querySelectorAll("tbody tr[data-index]")].map(
    (tr) => tr.textContent
  );
const statusOf = (n: number) =>
  [...container.querySelectorAll("tbody tr[data-index]")]
    .find((tr) => tr.textContent?.includes(`Issue ${n}`))
    ?.querySelector('[data-testid="status"]')?.textContent;

beforeEach(() => {
  restoreLayout = stubTableLayout({ regionHeight: () => 2000 });
  calls.length = 0;
  setIssueStatus.mockReset();
  setIssueStatus.mockResolvedValue({ success: true });
  toastError.mockClear();
  bulkDeleteIssues.mockClear();
  pages = {
    first: {
      rows: [issue(1), issue(2)],
      total: 3,
      nextCursor: "c1",
    },
    c1: { rows: [issue(3)], total: null, nextCursor: null },
  };
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  restoreLayout();
});

// What scrolling to the end does: the second cursor page joins the cache.
async function loadSecondPage() {
  await act(async () => {
    queryClient.setQueryData(listAllIssuesInfiniteQuery(QUERY).queryKey, {
      pages: [pages.first, pages.c1] as IssuePage[],
      pageParams: [null, "c1"],
    });
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

it("renders the rows of every loaded page in order", async () => {
  await render();
  expect(titles()).toHaveLength(2);
  await loadSecondPage();
  const rows = titles();
  expect(rows).toHaveLength(3);
  expect(rows[0]).toContain("Issue 1");
  expect(rows[2]).toContain("Issue 3");
});

it("patches an inline status change in place, even past the filter", async () => {
  await render();
  await loadSecondPage();
  const button = container.querySelector<HTMLButtonElement>(
    '[data-testid="status"]'
  );
  await act(async () => button?.click());
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(setIssueStatus).toHaveBeenCalledWith(
    "i1",
    "closed",
    expect.anything()
  );
  // The filter is "open", yet the row stays, now closed; no list refetch ran.
  expect(statusOf(1)).toBe("closed");
  expect(titles()).toHaveLength(3);
  expect(calls).toHaveLength(1);
});

it("removes a bulk-deleted row and lowers the count", async () => {
  await render();
  await loadSecondPage();
  const row = container.querySelector('tbody tr[data-index="0"]');
  await act(async () =>
    row?.querySelector<HTMLElement>('[role="checkbox"]')?.click()
  );
  const del = [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === enMessages.common.delete
  );
  await act(async () => del?.click());
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(bulkDeleteIssues).toHaveBeenCalledWith(["i1"], expect.anything());
  expect(titles()).toHaveLength(2);
  expect(titles().join(" ")).not.toContain("Issue 1 ");
  expect(container.textContent).toContain("2 issues");
});

it("keys the query by the URL's filters and ignores old page params", () => {
  const base = issueQueryFromSearch({}, "me");
  const open = issueQueryFromSearch({ status: "open" }, "me");
  expect(listAllIssuesInfiniteQuery(base).queryKey).not.toEqual(
    listAllIssuesInfiniteQuery(open).queryKey
  );
  const legacy = issueQueryFromSearch({ iss_p: "3", iss_ps: "100" }, "me");
  expect(legacy).toEqual(base);
  expect(legacy.offset).toBeUndefined();
  expect(legacy.cursor).toBeUndefined();
});

it("loads the first page of a legacy iss_p URL's query without error", async () => {
  const query = issueQueryFromSearch(
    { status: "open", iss_p: "3", iss_ps: "100" },
    "me"
  );
  await render(query);
  expect(calls[0]).toEqual({ query, pageParam: null });
  expect(titles()).toHaveLength(2);
  expect(container.textContent).not.toContain("Something went wrong");
});

async function clickFirstStatus() {
  const button = container.querySelector<HTMLButtonElement>(
    '[data-testid="status"]'
  );
  await act(async () => button?.click());
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

it("rolls the patch back and reloads when the update reports failure", async () => {
  setIssueStatus.mockResolvedValue({ success: false });
  await render();
  await clickFirstStatus();
  expect(toastError).toHaveBeenCalled();
  expect(calls.length).toBeGreaterThan(1);
  expect(statusOf(1)).toBe("open");
});

it("rolls the patch back and reloads when the update request throws", async () => {
  setIssueStatus.mockRejectedValue(new TypeError("Failed to fetch"));
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await render();
  await clickFirstStatus();
  error.mockRestore();
  expect(toastError).toHaveBeenCalled();
  expect(calls.length).toBeGreaterThan(1);
  expect(statusOf(1)).toBe("open");
});
