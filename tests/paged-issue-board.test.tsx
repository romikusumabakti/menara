// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "@/messages/en.json";
import { stubBoardLayout } from "./support/table-layout";

// The board loads each status column on its own: a cursor-paged list per
// status (50 a page, more as the column scrolls), headers from the server's
// counts, Resolved and Closed collapsed until expanded (remembered in
// localStorage), every column back on page one when the filters change.

vi.mock("@/i18n/navigation", () => ({
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

type Call = { key: unknown; status: string; pageParam: string | null };
const calls: Call[] = [];
let answerMove: (v: { success: boolean }) => void = () => {};
const setIssueStatus = vi.fn(
  () =>
    new Promise<{ success: boolean }>((resolve) => {
      answerMove = resolve;
    })
);

function row(status: string, n: number, q = "") {
  return {
    id: `${q}${status}-${n}`,
    number: n,
    title: `${q}${status} ${n}`,
    description: null,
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
  };
}

const TOTALS = { open: 120, in_progress: 5, resolved: 3, closed: 0 } as const;

// Pages of 50 over each status's TOTALS; the cursor is the next offset.
function columnPage(
  status: keyof typeof TOTALS,
  q: string,
  cursor: string | null
) {
  const from = cursor ? Number(cursor) : 0;
  const to = Math.min(from + 50, TOTALS[status]);
  const rows = [];
  for (let n = from + 1; n <= to; n++) rows.push(row(status, n, q));
  return {
    rows,
    total: cursor ? null : TOTALS[status],
    nextCursor: to < TOTALS[status] ? String(to) : null,
  };
}

vi.mock("@/web/api/issues", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/web/api/issues")>();
  return {
    ...actual,
    setIssueStatus,
    boardColumnQuery: (
      query: Parameters<typeof actual.boardColumnQuery>[0],
      status: Parameters<typeof actual.boardColumnQuery>[1]
    ) => {
      const options = actual.boardColumnQuery(query, status);
      return {
        ...options,
        queryFn: async ({ pageParam }: { pageParam: string | null }) => {
          calls.push({ key: options.queryKey, status, pageParam });
          return columnPage(status, query.q ?? "", pageParam);
        },
      };
    },
    countIssuesByStatusQuery: (
      query: Parameters<typeof actual.countIssuesByStatusQuery>[0]
    ) => ({
      ...actual.countIssuesByStatusQuery(query),
      queryFn: async () => ({ ...TOTALS }),
    }),
  };
});

const { PagedIssueBoard, BOARD_COLLAPSED_KEY } = await import(
  "@/components/paged-issue-board"
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type ObserverStub = {
  callback: IntersectionObserverCallback;
  targets: Element[];
};
let observers: ObserverStub[] = [];
const OriginalObserver = globalThis.IntersectionObserver;

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
let restoreLayout: () => void;
// Tall enough to show every loaded card unless a test shrinks it.
let columnHeight = 100_000;

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

async function show(query: { q?: string; projectId?: string }) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={en} timeZone="UTC">
          <PagedIssueBoard query={query} empty={<p>empty</p>} />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await settle();
}

async function click(el: Element | null | undefined) {
  if (!el) throw new Error("element not found");
  await act(async () => (el as HTMLElement).click());
  await settle();
}

const cards = (status: string) =>
  container.querySelectorAll(
    `[data-board-column="${status}"] [data-board-card]`
  );
const header = (status: string) =>
  container.querySelector(`[data-board-header="${status}"]`);

beforeEach(() => {
  columnHeight = 100_000;
  restoreLayout = stubBoardLayout({ columnHeight: () => columnHeight });
  calls.length = 0;
  setIssueStatus.mockClear();
  localStorage.clear();
  observers = [];
  globalThis.IntersectionObserver = class {
    private entry: ObserverStub;
    constructor(callback: IntersectionObserverCallback) {
      this.entry = { callback, targets: [] };
      observers.push(this.entry);
    }
    observe(target: Element) {
      this.entry.targets.push(target);
    }
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  } as unknown as typeof IntersectionObserver;
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  globalThis.IntersectionObserver = OriginalObserver;
  restoreLayout();
});

describe("paged issue board", () => {
  it("loads the first page of each open column and counts from the server", async () => {
    await show({ projectId: "p1" });
    expect(calls.map((c) => [c.status, c.pageParam])).toEqual([
      ["open", null],
      ["in_progress", null],
    ]);
    expect(calls[0]?.key).toEqual([
      "issues",
      "listAllIssuesInfinite",
      { projectId: "p1", status: "open", view: "board", limit: 50 },
    ]);
    expect(cards("open")).toHaveLength(50);
    expect(header("open")?.textContent).toContain("120");
    expect(header("in_progress")?.textContent).toContain("5");
    // Resolved and Closed start collapsed: name and count, nothing loaded.
    const resolved = container.querySelector(
      '[data-board-collapsed="resolved"]'
    );
    expect(resolved?.textContent).toContain("Resolved");
    expect(resolved?.textContent).toContain("3");
    expect(
      container.querySelector('[data-board-collapsed="closed"]')
    ).not.toBeNull();
  });

  it("mounts only the cards in view of a full first page", async () => {
    columnHeight = 600;
    await show({ projectId: "p1" });
    expect(cards("open").length).toBeGreaterThan(0);
    expect(cards("open").length).toBeLessThan(20);
    expect(cards("in_progress")).toHaveLength(5);
  });

  it("scrolling to the end of a column loads its next page", async () => {
    await show({ projectId: "p1" });
    const open = container.querySelector('[data-board-column="open"]');
    const sentinel = observers.find((o) =>
      o.targets.some((t) => open?.contains(t))
    );
    expect(sentinel).toBeDefined();
    await act(async () => {
      sentinel?.callback(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver
      );
    });
    await settle();
    expect(calls.at(-1)).toMatchObject({ status: "open", pageParam: "50" });
    expect(cards("open")).toHaveLength(100);
    expect(header("open")?.textContent).toContain("120");
  });

  it("expanding Resolved loads it, and the choice is remembered", async () => {
    await show({ projectId: "p1" });
    await click(
      container.querySelector('[data-board-collapsed="resolved"] button')
    );
    expect(calls.map((c) => c.status)).toContain("resolved");
    expect(cards("resolved")).toHaveLength(3);
    expect(JSON.parse(localStorage.getItem(BOARD_COLLAPSED_KEY) ?? "")).toEqual(
      ["closed"]
    );

    act(() => root.unmount());
    root = createRoot(container);
    await show({ projectId: "p1" });
    expect(
      container.querySelector('[data-board-collapsed="resolved"]')
    ).toBeNull();
    expect(
      container.querySelector('[data-board-collapsed="closed"]')
    ).not.toBeNull();
  });

  it("a filter change starts every column on page one", async () => {
    await show({ projectId: "p1" });
    const open = container.querySelector('[data-board-column="open"]');
    const sentinel = observers.find((o) =>
      o.targets.some((t) => open?.contains(t))
    );
    await act(async () => {
      sentinel?.callback(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver
      );
    });
    await settle();
    expect(cards("open")).toHaveLength(100);

    calls.length = 0;
    await show({ projectId: "p1", q: "b" });
    expect(calls.map((c) => [c.status, c.pageParam])).toEqual([
      ["open", null],
      ["in_progress", null],
    ]);
    expect(cards("open")).toHaveLength(50);
    expect(cards("open")[0]?.textContent).toContain("bopen 1");
  });

  it("Move to moves the card and both counts at once", async () => {
    await show({ projectId: "p1" });
    const card = cards("open")[0];
    await click(
      [...(card?.querySelectorAll("button") ?? [])].find((b) =>
        /issue actions/i.test(b.getAttribute("aria-label") ?? "")
      )
    );
    const item = (label: string) =>
      [...document.querySelectorAll('[role="menuitem"]')].find(
        (el) => el.textContent?.trim() === label
      );
    await click(item(en.issues.board.moveTo));
    await click(item(en.issues.status.in_progress));

    expect(setIssueStatus).toHaveBeenCalledWith(
      "open-1",
      "in_progress",
      expect.anything()
    );
    expect(header("open")?.textContent).toContain("119");
    expect(header("in_progress")?.textContent).toContain("6");
    const moved = [...cards("in_progress")].filter((c) =>
      c.textContent?.includes("open 1")
    );
    expect(moved).toHaveLength(1);
    expect(cards("open")).toHaveLength(49);
    await act(async () => answerMove({ success: true }));
    await settle();
  });
});
