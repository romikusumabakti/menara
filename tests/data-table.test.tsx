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
      isError: false,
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
      isError: false,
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
      isError: false,
      fetchNextPage: vi.fn(),
    },
  });
  // Rows arrive in the server's order and are not filtered again here.
  expect(dataRows().map((r) => r.textContent)).toEqual(data.map((r) => r.name));
});

it("a controlled sort is the caller's: a header click asks, the URL stays as it is", async () => {
  regionHeight = 2000;
  const onSortingChange = vi.fn();
  const { DataTableColumnHeader } = await import("@/components/ui/data-table");
  const sortable: DataTableColumnDef<Row>[] = [
    {
      accessorKey: "name",
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Name" />
      ),
    },
  ];
  const data = rowsOf(3).reverse();
  await render({
    urlKey: undefined,
    columns: sortable,
    fillHeight: true,
    data,
    sorting: [],
    onSortingChange,
    infinite: {
      total: 3,
      hasNextPage: false,
      isFetchingNextPage: false,
      isError: false,
      fetchNextPage: vi.fn(),
    },
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>("thead button")?.click();
  });
  expect(onSortingChange).toHaveBeenCalledWith([{ id: "name", desc: false }]);
  expect(replace).not.toHaveBeenCalled();
  // The caller's state shows in the header and the rows stay as sent.
  await render({
    urlKey: undefined,
    columns: sortable,
    fillHeight: true,
    data,
    sorting: [{ id: "name", desc: true }],
    onSortingChange,
    infinite: {
      total: 3,
      hasNextPage: false,
      isFetchingNextPage: false,
      isError: false,
      fetchNextPage: vi.fn(),
    },
  });
  expect(container.querySelector("th")?.getAttribute("aria-sort")).toBe(
    "descending"
  );
  expect(dataRows().map((r) => r.textContent)).toEqual(data.map((r) => r.name));
});

it("a new query scrolls the list region back to the top", async () => {
  regionHeight = 10 * ROW_HEIGHT;
  const infinite = {
    total: 466,
    hasNextPage: true,
    isFetchingNextPage: false,
    isError: false,
    fetchNextPage: vi.fn(),
  };
  await render({ fillHeight: true, data: rowsOf(100), infinite });
  const el = region();
  if (!el) throw new Error("no list region");
  el.scrollTop = 2400;
  // Same query, new data (a page landed): the scroll position stays.
  await render({ fillHeight: true, data: rowsOf(150), infinite });
  expect(el.scrollTop).toBe(2400);
  // A new sort in the table's own params: a new query, so back to the top.
  search = new URLSearchParams("srv_s=name&srv_d=desc");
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

it("a failed next page shows a retry row instead of loading again", async () => {
  regionHeight = 2000;
  const fetchNextPage = vi.fn();
  const onRetry = vi.fn();
  await render({
    fillHeight: true,
    data: rowsOf(30),
    infinite: {
      total: 466,
      hasNextPage: true,
      isFetchingNextPage: false,
      isError: true,
      onRetry,
      fetchNextPage,
    },
  });
  // No sentinel is watched, so scrolling cannot repeat the failing request.
  expect(observers.filter((o) => !o.disconnected)).toHaveLength(0);
  expect(container.textContent).toContain(enMessages.dataTable.loadMoreFailed);
  const retry = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === enMessages.dataTable.retry
  );
  if (!retry) throw new Error("no retry button");
  await act(async () => retry.click());
  expect(onRetry).toHaveBeenCalledTimes(1);
  expect(fetchNextPage).not.toHaveBeenCalled();
});

it("only a change of the table's own query or resetKey scrolls to the top", async () => {
  regionHeight = 10 * ROW_HEIGHT;
  const infinite = {
    total: 466,
    hasNextPage: true,
    isFetchingNextPage: false,
    isError: false,
    fetchNextPage: vi.fn(),
  };
  await render({
    fillHeight: true,
    data: rowsOf(100),
    infinite,
    resetKey: "a",
  });
  const el = region();
  if (!el) throw new Error("no list region");
  el.scrollTop = 2400;
  // A param the table does not own (a peek dialog, a tab) leaves it alone.
  search = new URLSearchParams("peek=r3&tab=overview");
  await render({
    fillHeight: true,
    data: rowsOf(100),
    infinite,
    resetKey: "a",
  });
  expect(el.scrollTop).toBe(2400);
  // The caller's query changed (filters it owns): back to the top.
  await render({
    fillHeight: true,
    data: rowsOf(100),
    infinite,
    resetKey: "b",
  });
  expect(el.scrollTop).toBe(0);
});

it("an unknown server total hides the count and reports an unknown row count", async () => {
  regionHeight = 2000;
  await render({
    fillHeight: true,
    data: rowsOf(5),
    infinite: {
      total: null,
      hasNextPage: true,
      isFetchingNextPage: false,
      isError: false,
      fetchNextPage: vi.fn(),
    },
  });
  expect(container.querySelector('[data-slot="table-count"]')).toBeNull();
  expect(container.querySelector("table")?.getAttribute("aria-rowcount")).toBe(
    "-1"
  );
});

it("the empty state counts its message row", async () => {
  await render({ data: [] });
  expect(container.querySelector("table")?.getAttribute("aria-rowcount")).toBe(
    "2"
  );
  expect(
    container.querySelector("tbody tr")?.getAttribute("aria-rowindex")
  ).toBe("2");
});

it("virtual spacer rows are hidden cells spanning every column", async () => {
  regionHeight = 10 * ROW_HEIGHT;
  await render({ fillHeight: true, data: rowsOf(500) });
  const spacer = container.querySelector<HTMLElement>("tbody tr[aria-hidden]");
  const cell = spacer?.querySelector("td");
  expect(cell?.getAttribute("colspan")).toBe("1");
  expect(cell?.style.height).toMatch(/px$/);
});

it("writing table state to the URL drops old pager params", async () => {
  window.history.replaceState(null, "", "/servers?srv_p=3&srv_ps=50&tab=x");
  try {
    await render({ filterColumn: "name", data: rowsOf(3) });
    const input = container.querySelector("input");
    if (!input) throw new Error("no search box");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set?.call(input, "host");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(replace).toHaveBeenCalledWith("/servers?tab=x&srv_q=host", {
      scroll: false,
    });
  } finally {
    window.history.replaceState(null, "", "/");
  }
});

function bulkProps(onBulk: (ids: string[]) => void) {
  return {
    data: rowsOf(3),
    bulkActions: (ids: string[]) => (
      <button type="button" data-testid="bulk" onClick={() => onBulk(ids)}>
        bulk
      </button>
    ),
  };
}
const selectRow = (index: number) =>
  act(async () =>
    container
      .querySelectorAll<HTMLElement>(
        'tbody tr[aria-rowindex] [role="checkbox"]'
      )
      [index]?.click()
  );
const bulkButton = () =>
  container.querySelector<HTMLButtonElement>('[data-testid="bulk"]');

it("clears the selection when the reset key changes", async () => {
  const onBulk = vi.fn();
  await render({ ...bulkProps(onBulk), resetKey: "a" });
  await selectRow(0);
  expect(bulkButton()).not.toBeNull();
  await render({ ...bulkProps(onBulk), resetKey: "b" });
  expect(bulkButton()).toBeNull();
});

it("hands bulk actions only the selected rows that are still loaded", async () => {
  const onBulk = vi.fn();
  await render({ ...bulkProps(onBulk), resetKey: "a" });
  await selectRow(0);
  await selectRow(1);
  // r0 disappears from the rows (a refetch or delete); the key is unchanged.
  await render({ ...bulkProps(onBulk), data: rowsOf(2, 1), resetKey: "a" });
  await act(async () => bulkButton()?.click());
  expect(onBulk).toHaveBeenCalledWith(["r1"]);
});

// Linear-style keys over the loaded rows: j/k move the active row, x toggles
// its selection, Enter opens it; j on the last loaded row asks for more.
const press = (key: string, init: KeyboardEventInit = {}, target?: Element) =>
  act(async () => {
    (target ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, ...init })
    );
  });
const activeRow = () =>
  container.querySelector<HTMLElement>('tbody tr[data-active="true"]');

it("j/k move the active row, x selects it, Enter opens it", async () => {
  const onOpen = vi.fn();
  const onBulk = vi.fn();
  await render({ ...bulkProps(onBulk), keyboardNavigation: { onOpen } });
  expect(activeRow()).toBeNull();
  await press("j");
  expect(activeRow()?.textContent).toContain("host-0000");
  await press("j");
  await press("j");
  // Stays on the last row: there is nothing more to load.
  await press("j");
  expect(activeRow()?.textContent).toContain("host-0002");
  await press("k");
  expect(activeRow()?.textContent).toContain("host-0001");
  await press("x");
  expect(container.textContent).toContain("1 row selected");
  await act(async () => bulkButton()?.click());
  expect(onBulk).toHaveBeenCalledWith(["r1"]);
  await press("Enter");
  expect(onOpen).toHaveBeenCalledWith({
    id: "r1",
    name: "host-0001.example.com",
  });
});

it("keyboard navigation ignores chords and typing in a field", async () => {
  const onOpen = vi.fn();
  await render({ data: rowsOf(3), keyboardNavigation: { onOpen } });
  await press("j", { ctrlKey: true });
  await press("j", { metaKey: true });
  expect(activeRow()).toBeNull();
  const input = document.createElement("input");
  document.body.append(input);
  await press("j", {}, input);
  input.remove();
  expect(activeRow()).toBeNull();
});

it("j on the last loaded row asks for the next page", async () => {
  regionHeight = 2000;
  const fetchNextPage = vi.fn();
  const infinite = {
    total: 10,
    hasNextPage: true,
    isFetchingNextPage: false,
    isError: false,
    fetchNextPage,
  };
  await render({
    fillHeight: true,
    data: rowsOf(2),
    infinite,
    keyboardNavigation: { onOpen: vi.fn() },
  });
  await press("j");
  await press("j");
  fetchNextPage.mockClear();
  await press("j");
  expect(fetchNextPage).toHaveBeenCalledTimes(1);
  expect(activeRow()?.textContent).toContain("host-0001");
  // The page lands: the next j moves onto its first row.
  await render({
    fillHeight: true,
    data: [...rowsOf(2), ...rowsOf(2, 2)],
    infinite,
    keyboardNavigation: { onOpen: vi.fn() },
  });
  await press("j");
  expect(activeRow()?.textContent).toContain("host-0002");
});

it("keyboard navigation leaves the table alone while a dialog has focus", async () => {
  await render({ data: rowsOf(3), keyboardNavigation: { onOpen: vi.fn() } });
  for (const role of ["dialog", "alertdialog"]) {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", role);
    const button = document.createElement("button");
    dialog.append(button);
    document.body.append(dialog);
    await press("j", {}, button);
    dialog.remove();
  }
  expect(activeRow()).toBeNull();
});

it("the active row stays within the rows when they shrink", async () => {
  const props = { keyboardNavigation: { onOpen: vi.fn() } };
  await render({ ...props, data: rowsOf(3) });
  await press("j");
  await press("j");
  await press("j");
  expect(activeRow()?.textContent).toContain("host-0002");
  await render({ ...props, data: rowsOf(1) });
  expect(activeRow()?.textContent).toContain("host-0000");
  await press("k");
  expect(activeRow()?.textContent).toContain("host-0000");
});

async function typeInSearch(value: string) {
  const input = container.querySelector("input");
  if (!input) throw new Error("no search box");
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}

it("a server-mode search writes the URL once per pause, keeping the typed text", async () => {
  vi.useFakeTimers();
  try {
    window.history.replaceState(null, "", "/servers");
    await render({
      filterColumn: "name",
      data: rowsOf(3),
      infinite: {
        hasNextPage: false,
        isFetchingNextPage: false,
        isError: false,
        fetchNextPage: vi.fn(),
        total: 3,
      },
    });
    let input: HTMLInputElement | null = null;
    for (const text of ["h", "ho", "hos", "host", "host-"]) {
      input = await typeInSearch(text);
      await act(async () => {
        vi.advanceTimersByTime(50);
      });
    }
    expect(input?.value).toBe("host-");
    expect(replace).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith("/servers?srv_q=host-", {
      scroll: false,
    });
    expect(container.querySelector("input")?.value).toBe("host-");
  } finally {
    vi.useRealTimers();
    window.history.replaceState(null, "", "/");
  }
});

it("shows the bulk bar for a controlled selection", async () => {
  await render({
    data: rowsOf(3),
    rowSelection: { r2: true },
    bulkActions: (ids: string[]) => <span data-ids>{ids.join(",")}</span>,
  });
  expect(container.querySelector("[data-ids]")?.textContent).toBe("r2");
});

it("reports checkbox changes to onRowSelectionChange", async () => {
  const onRowSelectionChange = vi.fn();
  await render({
    data: rowsOf(3),
    rowSelection: { r2: true },
    onRowSelectionChange,
    bulkActions: () => null,
  });
  await selectRow(1);
  expect(onRowSelectionChange).toHaveBeenCalledWith({ r2: true, r1: true });
});

it("keeps its own selection without the rowSelection prop", async () => {
  await render({
    data: rowsOf(3),
    bulkActions: (ids: string[]) => <span data-ids>{ids.join(",")}</span>,
  });
  await selectRow(1);
  expect(container.querySelector("[data-ids]")?.textContent).toBe("r1");
});
