// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import enMessages from "../messages/en.json";
import { stubTableLayout, TEST_ROW_HEIGHT } from "./support/table-layout";

// The shared table: no pager, a count in the toolbar, rows virtualised inside
// the list region, and an infinite mode that asks for the next page as the
// user nears the end.

let search = new URLSearchParams();
// Throws past a handful of calls, so a navigation loop fails the test instead
// of spinning until the machine runs out of memory.
const replace = vi.fn(() => {
  if (replace.mock.calls.length > 5) throw new Error("navigation loop");
});
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // A fresh router object on every render, on purpose: the table must not
  // navigate just because the router's identity changed.
  useRouter: () => ({ push: vi.fn(), replace, back: vi.fn() }),
  usePathname: () => "/servers",
  useSearchParams: () => search,
}));

import { DataTable, type DataTableColumnDef } from "@/components/ui/data-table";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Row = { id: string; name: string };
const rowsOf = (n: number, from = 0): Row[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `r${from + i}`,
    name: `host-${String(from + i).padStart(4, "0")}.example.com`,
  }));
const columns: DataTableColumnDef<Row>[] = [
  { accessorKey: "name", header: "Name", meta: { label: "Name" } },
];
const countLabel = (count: number) =>
  count === 1 ? "1 server" : `${count} servers`;

// happy-dom has no layout: give the list region and every row a height so the
// virtualizer has something to measure.
let regionHeight = 0;
const ROW_HEIGHT = TEST_ROW_HEIGHT;
let restoreLayout = () => {};

type ObserverStub = {
  callback: IntersectionObserverCallback;
  targets: Element[];
  disconnected: boolean;
};
let observers: ObserverStub[] = [];
const OriginalObserver = globalThis.IntersectionObserver;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  search = new URLSearchParams();
  replace.mockClear();
  regionHeight = 0;
  restoreLayout = stubTableLayout({ regionHeight: () => regionHeight });
  observers = [];
  globalThis.IntersectionObserver = class {
    private entry: ObserverStub;
    constructor(callback: IntersectionObserverCallback) {
      this.entry = { callback, targets: [], disconnected: false };
      observers.push(this.entry);
    }
    observe(target: Element) {
      this.entry.targets.push(target);
    }
    unobserve() {}
    disconnect() {
      this.entry.disconnected = true;
    }
    takeRecords() {
      return [];
    }
  } as unknown as typeof IntersectionObserver;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  restoreLayout();
  globalThis.IntersectionObserver = OriginalObserver;
});

async function render(
  props: Partial<React.ComponentProps<typeof DataTable<Row>>>
) {
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={enMessages} timeZone="UTC">
        <DataTable<Row>
          columns={columns}
          data={[]}
          getRowId={(r) => r.id}
          countLabel={countLabel}
          label="Servers"
          urlKey="srv"
          {...props}
        />
      </IntlProvider>
    );
  });
}

const dataRows = () => [
  ...container.querySelectorAll("tbody tr[aria-rowindex]"),
];
const region = () =>
  container.querySelector<HTMLElement>('[data-slot="table-container"]');

it("full mode shows every row, the count, and no pager", async () => {
  regionHeight = 60 * ROW_HEIGHT + 200;
  await render({ fillHeight: true, data: rowsOf(60) });
  expect(dataRows()).toHaveLength(60);
  expect(container.textContent).toContain("60 servers");
  expect(container.textContent).not.toMatch(
    /Rows per page|Page \d+ of|Showing \d/
  );
});

it("the count follows the search, not the loaded rows", async () => {
  search = new URLSearchParams("srv_q=host-000");
  regionHeight = 2000;
  await render({ fillHeight: true, filterColumn: "name", data: rowsOf(60) });
  // host-0000 … host-0009
  expect(container.textContent).toContain("10 servers");
});

it("renders only the rows near the viewport of the list region", async () => {
  regionHeight = 10 * ROW_HEIGHT;
  await render({ fillHeight: true, data: rowsOf(500) });
  const rendered = dataRows();
  expect(rendered.length).toBeGreaterThan(0);
  expect(rendered.length).toBeLessThan(60);
  // Screen readers still learn the list's real size and each row's place.
  const table = container.querySelector("table");
  expect(table?.getAttribute("aria-rowcount")).toBe("501");
  expect(rendered[0]?.getAttribute("aria-rowindex")).toBe("2");
});

it("a table without a bounded region renders every row", async () => {
  await render({ data: rowsOf(60) });
  expect(dataRows()).toHaveLength(60);
});

it("infinite mode counts the server total and asks for the next page near the end", async () => {
  regionHeight = 2000;
  const fetchNextPage = vi.fn();
  await render({
    fillHeight: true,
    data: rowsOf(30),
    infinite: {
      total: 466,
      hasNextPage: true,
      isFetchingNextPage: false,
      fetchNextPage,
    },
  });
  expect(container.textContent).toContain("466 servers");
  expect(container.querySelector("table")?.getAttribute("aria-rowcount")).toBe(
    "467"
  );
  const live = observers.filter((o) => !o.disconnected);
  expect(live.length).toBeGreaterThan(0);
  act(() => {
    for (const o of live) {
      o.callback(
        o.targets.map(
          (target) =>
            ({ isIntersecting: true, target }) as IntersectionObserverEntry
        ),
        {} as IntersectionObserver
      );
    }
  });
  expect(fetchNextPage).toHaveBeenCalled();
});

it("infinite mode shows loading rows and announces them while the next page loads", async () => {
  regionHeight = 2000;
  await render({
    fillHeight: true,
    data: rowsOf(30),
    infinite: {
      total: 466,
      hasNextPage: true,
      isFetchingNextPage: true,
      fetchNextPage: vi.fn(),
    },
  });
  const status = container.querySelector('[role="status"]');
  expect(status?.textContent).toBe(enMessages.dataTable.loadingMore);
  expect(container.querySelectorAll("tbody tr[data-loading-row]")).toHaveLength(
    3
  );
});

it("infinite mode leaves sorting and filtering to the server", async () => {
  search = new URLSearchParams("srv_q=nothing-matches&srv_s=name&srv_d=desc");
  regionHeight = 2000;
  const data = rowsOf(5);
  await render({
    fillHeight: true,
    filterColumn: "name",
    data,
    infinite: {
      total: 5,
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
    },
  });
  // Rows arrive in the server's order and are not filtered again here.
  expect(dataRows().map((r) => r.textContent)).toEqual(data.map((r) => r.name));
});

it("a new query scrolls the list region back to the top", async () => {
  regionHeight = 10 * ROW_HEIGHT;
  const infinite = {
    total: 466,
    hasNextPage: true,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
  };
  await render({ fillHeight: true, data: rowsOf(100), infinite });
  const el = region();
  if (!el) throw new Error("no list region");
  el.scrollTop = 2400;
  // Same query, new data (a page landed): the scroll position stays.
  await render({ fillHeight: true, data: rowsOf(150), infinite });
  expect(el.scrollTop).toBe(2400);
  // New filters in the URL: a new query, so the list starts at the top.
  search = new URLSearchParams("status=open");
  await render({ fillHeight: true, data: rowsOf(100), infinite });
  expect(el.scrollTop).toBe(0);
});

it("re-renders do not navigate while the table state is unchanged", async () => {
  // The URL carries a search the live location lacks (the mocked search
  // params), so any re-run of the state -> URL sync would navigate.
  search = new URLSearchParams("srv_q=host-000");
  regionHeight = 2000;
  await render({ fillHeight: true, filterColumn: "name", data: rowsOf(20) });
  await render({ fillHeight: true, filterColumn: "name", data: rowsOf(20) });
  expect(replace).not.toHaveBeenCalled();
  expect(dataRows()).toHaveLength(10);
});

it("select all selects the rows shown, not the ones a search hides", async () => {
  search = new URLSearchParams("srv_q=host-000");
  await render({
    filterColumn: "name",
    data: rowsOf(20),
    bulkActions: () => null,
  });
  const selectAll = container.querySelector<HTMLElement>(
    `thead [aria-label="${enMessages.dataTable.selectAll}"]`
  );
  if (!selectAll) throw new Error("no select-all checkbox");
  await act(async () => selectAll.click());
  expect(container.textContent).toContain("10 rows selected");
});
