// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../messages/en.json";
import { stubTableLayout } from "./support/table-layout";

// The project issue list runs on the server query like the global one: its
// search, status and sort come from the URL, "select all" takes the loaded
// rows, j/k walk the loaded rows and load more at the end, and the board
// sends the same search to its per-status columns.

let search = new URLSearchParams();
const replace = vi.fn();
const push = vi.fn();
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({ href, children, ...rest }: Record<string, unknown>) => (
    <a href={String(href)} {...rest}>
      {children as never}
    </a>
  ),
  useRouter: () => ({ push, replace, back: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/ACME/issues",
  useSearchParams: () => search,
}));

const confirm = vi.fn(async () => true);
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({ confirm }),
}));
vi.mock("@/hooks/use-project-name", () => ({
  useProjectName: () => "ACME",
}));

// The board needs drag-and-drop layout; a list of titles stands in for it.
vi.mock("@/components/issues-board", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  IssueBoard: ({
    columns,
  }: {
    columns: Record<string, { issues: { title: string }[] }>;
  }) => (
    <ul data-testid="board">
      {Object.values(columns)
        .flatMap((c) => c.issues)
        .map((i) => (
          <li key={i.title}>{i.title}</li>
        ))}
    </ul>
  ),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

const calls: { query: Record<string, unknown>; pageParam: string | null }[] =
  [];
const bulkDeleteIssues = vi.fn(async () => ({ success: true }));
vi.mock("@/web/api/issues", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/web/api/issues")>();
  return {
    ...actual,
    bulkDeleteIssues,
    listAllIssuesInfiniteQuery: (query: Record<string, unknown>) => {
      const options = actual.listAllIssuesInfiniteQuery(query);
      return {
        ...options,
        queryFn: async ({ pageParam }: { pageParam: string | null }) => {
          calls.push({ query, pageParam });
          return pages[pageParam ?? "first"];
        },
      };
    },
    boardColumnQuery: (
      ...args: Parameters<typeof actual.boardColumnQuery>
    ) => ({
      ...actual.boardColumnQuery(...args),
      queryFn: async () => {
        boardCalls.push(args[0], args[1]);
        return {
          rows: boardIssues.filter(
            (i) => (i as { status: string }).status === args[1]
          ),
          total: null,
          nextCursor: null,
        };
      },
    }),
    countIssuesByStatusQuery: (
      ...args: Parameters<typeof actual.countIssuesByStatusQuery>
    ) => ({
      ...actual.countIssuesByStatusQuery(...args),
      queryFn: async () => ({
        open: 2,
        in_progress: 0,
        resolved: 0,
        closed: 0,
      }),
    }),
  };
});

const { IssuesClient } = await import(
  "@/web/routes/$locale/_app/-components/issues-client"
);
const { projectIssueQuery } = await import("@/web/api/issues");

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function issue(n: number, extra: Record<string, unknown> = {}) {
  return {
    id: `i${n}`,
    number: n,
    title: `Issue ${n}`,
    description: null,
    status: "open",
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
    ...extra,
  };
}

let pages: Record<string, unknown> = {};
let boardIssues: unknown[] = [];
const boardCalls: unknown[] = [];
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let restoreLayout = () => {};

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function render(params: Record<string, string> = {}) {
  search = new URLSearchParams(params);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={enMessages} timeZone="UTC">
          <IssuesClient
            title="Issues"
            subtitle="All issues"
            projectId="p1"
            projectKey="ACME"
            currentEnvironmentId=""
            canCreate={false}
            users={[]}
            search={params}
          />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await settle();
}

const tableRows = () => [...container.querySelectorAll("tbody tr[data-index]")];
const searchBox = () =>
  container.querySelector<HTMLInputElement>(
    `input[aria-label="${enMessages.issues.searchPlaceholder}"]`
  );
const press = (key: string) =>
  act(async () => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true })
    );
  });

beforeEach(() => {
  restoreLayout = stubTableLayout({ regionHeight: () => 2000 });
  calls.length = 0;
  replace.mockClear();
  push.mockClear();
  bulkDeleteIssues.mockClear();
  pages = {
    first: { rows: [issue(1), issue(2)], total: 3, nextCursor: "c1" },
    c1: { rows: [issue(3)], total: null, nextCursor: null },
  };
  boardIssues = [];
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  restoreLayout();
});

describe("project issues table", () => {
  it("reads search, status and sort from the URL into the server query", async () => {
    const params = {
      q: "boom",
      status: "closed",
      iss_s: "title",
      iss_d: "asc",
    };
    expect(projectIssueQuery("p1", params)).toEqual({
      q: "boom",
      status: "closed",
      view: "table",
      projectId: "p1",
      sort: "title",
      desc: false,
    });
    // Old pager params are ignored; the default sort is newest update first.
    expect(projectIssueQuery("p1", { iss_p: "3", iss_ps: "100" })).toEqual({
      view: "table",
      projectId: "p1",
      sort: "updatedAt",
      desc: true,
    });
    await render(params);
    expect(calls[0]).toEqual({
      query: projectIssueQuery("p1", params),
      pageParam: null,
    });
    expect(searchBox()?.value).toBe("boom");
    expect(tableRows()).toHaveLength(2);
    expect(container.textContent).toContain("3 issues");
  });

  it("writes the search to the URL after a pause, keeping other params", async () => {
    await render({ status: "closed" });
    const input = searchBox();
    if (!input) throw new Error("no search box");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set;
      setter?.call(input, "crash");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(replace).toHaveBeenCalledWith("/ACME/issues?status=closed&q=crash", {
      scroll: false,
    });
  });

  it("select all selects the loaded rows only and the bulk bar counts them", async () => {
    await render();
    const all = container.querySelector<HTMLElement>(
      `[aria-label="${enMessages.dataTable.selectAll}"]`
    );
    await act(async () => all?.click());
    expect(container.textContent).toContain("2 rows selected");
    const del = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === enMessages.common.delete
    );
    await act(async () => del?.click());
    await settle();
    expect(bulkDeleteIssues).toHaveBeenCalledWith(
      ["i1", "i2"],
      expect.anything()
    );
  });

  it("j past the last loaded row requests the next page; Enter opens", async () => {
    await render();
    expect(calls).toHaveLength(1);
    await press("j");
    await press("j");
    await press("j");
    await settle();
    expect(calls.at(-1)).toMatchObject({ pageParam: "c1" });
    expect(tableRows()).toHaveLength(3);
    await press("j");
    await press("Enter");
    expect(push).toHaveBeenCalledWith("/ACME/issues/3");
  });
});

describe("project issues columns", () => {
  // Secondary columns join by media query (`showFrom`), not by CSS: stub a
  // wide screen so Environment and Created are in the table.
  const originalMatchMedia = window.matchMedia;
  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  it("shows the environment (or none) and the created date, not the project", async () => {
    window.matchMedia = ((query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    pages = {
      first: {
        rows: [
          issue(1, { environment: { id: "e1", name: "Staging" } }),
          issue(2),
        ],
        total: 2,
        nextCursor: null,
      },
    };
    await render();
    const headers = [...container.querySelectorAll("thead th")].map(
      (th) => th.textContent
    );
    expect(headers).toContain(enMessages.issues.columnEnvironment);
    expect(headers).toContain(enMessages.issues.columnCreated);
    expect(headers).not.toContain(enMessages.issues.columnProject);
    expect(headers).not.toContain(enMessages.issues.columnUpdated);
    const [first, second] = tableRows();
    expect(first?.textContent).toContain("Staging");
    expect(second?.textContent).toContain(enMessages.issues.allEnvironments);
  });
});

describe("project issues board", () => {
  it("sends the table's q to every column and ignores the status filter", async () => {
    boardIssues = [
      issue(1, { title: "Needle in title" }),
      issue(2, { title: "Other", description: "has a NEEDLE inside" }),
    ];
    boardCalls.length = 0;
    await render({ q: "needle", view: "board", status: "closed" });
    expect(calls).toHaveLength(0);
    expect(searchBox()?.value).toBe("needle");
    // Open and In progress load; Resolved and Closed start collapsed.
    expect(boardCalls).toEqual([
      { q: "needle", projectId: "p1", sort: "updatedAt", desc: true },
      "open",
      { q: "needle", projectId: "p1", sort: "updatedAt", desc: true },
      "in_progress",
    ]);
    const board = container.querySelector('[data-testid="board"]');
    expect(board?.textContent).toContain("Needle in title");
    expect(board?.textContent).toContain("Other");
    // The board's columns are the statuses: no status menu on the board.
    expect(
      container.querySelector(
        `[aria-label="${enMessages.issues.filterStatus}"]`
      )
    ).toBeNull();
    act(() => root.unmount());
    container.remove();

    await render({ q: "needle" });
    expect(calls[0]?.query.q).toBe("needle");
    expect(searchBox()?.value).toBe("needle");
  });
});
