// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import enMessages from "../messages/en.json";

// A long table that grows with its content virtualizes its rows against the
// app's page scroller (`<main id="main-content">`), so only about a screen of
// rows is in the DOM however long the list is. Short tables, and tables with
// no page scroller around them, render every row as before.

vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/backups",
  useSearchParams: () => new URLSearchParams(),
}));

import {
  DataTable,
  type DataTableColumnDef,
  DataTableColumnHeader,
  PAGE_VIRTUALIZE_THRESHOLD,
} from "@/components/ui/data-table";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Row = { id: string; name: string };
const rowsOf = (n: number): Row[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `r${i}`,
    name: `backup-${String(i).padStart(4, "0")}.sql.gz`,
  }));
const columns: DataTableColumnDef<Row>[] = [
  {
    accessorKey: "name",
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Name" />
    ),
    meta: { label: "Name" },
  },
];

// happy-dom has no layout. The page scroller gets a height, a scroll position
// and a scrollable height; rows and cards get a height; the table body and the
// card list sit `contentAbove` px below the top of the scroller's content.
const MAIN_HEIGHT = 800;
const ROW_HEIGHT = 48;
const CARD_HEIGHT = 140;
const OVERSCAN = 10;
let contentAbove = 0;
let resizeCallbacks: ResizeObserverCallback[] = [];
const OriginalResizeObserver = globalThis.ResizeObserver;
const OriginalMatchMedia = window.matchMedia;
const restores: (() => void)[] = [];

function stubPrototype<K extends keyof HTMLElement>(
  prop: K,
  value: (el: HTMLElement) => unknown
) {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop);
  // getBoundingClientRect lives on Element.prototype, so it has no own
  // descriptor here; it is the one method stubbed.
  const isMethod = prop === "getBoundingClientRect";
  Object.defineProperty(HTMLElement.prototype, prop, {
    configurable: true,
    ...(isMethod
      ? {
          value(this: HTMLElement) {
            return value(this);
          },
        }
      : {
          get(this: HTMLElement) {
            return value(this);
          },
        }),
  });
  restores.push(() => {
    if (original) Object.defineProperty(HTMLElement.prototype, prop, original);
    else delete (HTMLElement.prototype as Partial<HTMLElement>)[prop];
  });
}

function stubMatchMedia(desktop: boolean) {
  window.matchMedia = ((query: string) => ({
    // Only width queries are asked; "desktop" is wider than every breakpoint.
    matches: desktop ? !query.includes("max-width") : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
    onchange: null,
  })) as unknown as typeof window.matchMedia;
}

let main: HTMLElement;
let scrollTop = 0;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const rect = (top: number, height: number) =>
  ({
    top,
    bottom: top + height,
    left: 0,
    right: 1000,
    width: 1000,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;

beforeEach(() => {
  contentAbove = 0;
  scrollTop = 0;
  resizeCallbacks = [];
  stubMatchMedia(true);
  globalThis.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) {
      resizeCallbacks.push(callback);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  stubPrototype("clientHeight", (el) =>
    el.id === "main-content" ? MAIN_HEIGHT : 0
  );
  stubPrototype("offsetHeight", (el) => {
    if (el.dataset.index == null) return 0;
    return el.tagName === "TR" ? ROW_HEIGHT : CARD_HEIGHT;
  });
  stubPrototype("getBoundingClientRect", (el) => {
    if (el.id === "main-content") return rect(0, MAIN_HEIGHT);
    if (el.tagName === "TBODY" || el.dataset.cardList != null) {
      return rect(contentAbove - scrollTop, 0);
    }
    return rect(0, 0);
  });

  main = document.createElement("main");
  main.id = "main-content";
  Object.defineProperty(main, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value;
    },
  });
  Object.defineProperty(main, "scrollHeight", {
    configurable: true,
    get: () => 1_000_000,
  });
  main.scrollTo = ((options: ScrollToOptions) => {
    scrollTop = options.top ?? scrollTop;
    main.dispatchEvent(new Event("scroll"));
  }) as typeof main.scrollTo;
  container = document.createElement("div");
  main.append(container);
  document.body.append(main);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  main.remove();
  for (const restore of restores.splice(0)) restore();
  globalThis.ResizeObserver = OriginalResizeObserver;
  window.matchMedia = OriginalMatchMedia;
});

async function render(
  props: Partial<React.ComponentProps<typeof DataTable<Row>>>,
  target: { root: ReturnType<typeof createRoot> } = { root }
) {
  await act(async () => {
    target.root.render(
      <IntlProvider locale="en" messages={enMessages} timeZone="UTC">
        <DataTable<Row>
          columns={columns}
          data={[]}
          getRowId={(r) => r.id}
          countLabel={(n) => `${n} backups`}
          label="Backups"
          {...props}
        />
      </IntlProvider>
    );
  });
}

async function scrollMainTo(top: number) {
  await act(async () => {
    scrollTop = top;
    main.dispatchEvent(new Event("scroll"));
  });
}

async function fireResize() {
  await act(async () => {
    for (const callback of resizeCallbacks) {
      callback([], {} as ResizeObserver);
    }
  });
}

const dataRows = (scope: ParentNode = container) => [
  ...scope.querySelectorAll<HTMLElement>("tbody tr[aria-rowindex]"),
];
const firstIndex = () => Number(dataRows()[0]?.dataset.index);

it("renders a window of rows above the threshold", async () => {
  await render({ data: rowsOf(500) });
  const rendered = dataRows();
  expect(rendered.length).toBeGreaterThan(0);
  expect(rendered.length).toBeLessThan(60);
  // The first screen is there, and the list keeps its real size.
  expect(rendered[0]?.textContent).toContain("backup-0000");
  expect(container.querySelector("table")?.getAttribute("aria-rowcount")).toBe(
    "501"
  );
  const spacer = container.querySelector<HTMLElement>(
    "tbody tr[aria-hidden] td"
  );
  expect(spacer?.style.height).toBe(
    `${(500 - rendered.length) * ROW_HEIGHT}px`
  );
});

it("renders every row at or below the threshold", async () => {
  await render({ data: rowsOf(PAGE_VIRTUALIZE_THRESHOLD) });
  expect(dataRows()).toHaveLength(PAGE_VIRTUALIZE_THRESHOLD);
  // Exactly the DOM of a table with no page scroller around it.
  const withScroller = container.innerHTML;
  const outside = document.createElement("div");
  document.body.append(outside);
  const outsideRoot = createRoot(outside);
  await render(
    { data: rowsOf(PAGE_VIRTUALIZE_THRESHOLD) },
    { root: outsideRoot }
  );
  expect(outside.innerHTML).toBe(withScroller);
  act(() => outsideRoot.unmount());
  outside.remove();
});

it("renders every row when there is no page scroller", async () => {
  main.id = "";
  await render({ data: rowsOf(500) });
  expect(dataRows()).toHaveLength(500);
});

it("renders every row outside the page scroller while it exists", async () => {
  // A table portaled into a dialog or sheet sits outside `<main>`.
  const outside = document.createElement("div");
  document.body.append(outside);
  const outsideRoot = createRoot(outside);
  await render({ data: rowsOf(500) }, { root: outsideRoot });
  expect(dataRows(outside)).toHaveLength(500);
  expect(outside.querySelector("tbody tr[aria-hidden]")).toBeNull();
  act(() => outsideRoot.unmount());
  outside.remove();
});

it("renders every row inside a scroll box within the page scroller", async () => {
  const box = document.createElement("div");
  box.style.overflowY = "auto";
  box.style.maxHeight = "400px";
  main.append(box);
  const boxRoot = createRoot(box);
  await render({ data: rowsOf(500) }, { root: boxRoot });
  expect(dataRows(box)).toHaveLength(500);
  expect(box.querySelector("tbody tr[aria-hidden]")).toBeNull();
  act(() => boxRoot.unmount());
  box.remove();
});

it("select all covers rows outside the DOM", async () => {
  await render({ data: rowsOf(500), bulkActions: () => null });
  expect(dataRows().length).toBeLessThan(60);
  const selectAll = container.querySelector<HTMLElement>(
    '[aria-label="Select all rows"]'
  );
  await act(async () => selectAll?.click());
  expect(container.textContent).toContain("500 rows selected");
});

it("keyboard focus scrolls into unrendered rows", async () => {
  await render({ data: rowsOf(500), keyboardNavigation: { onOpen: vi.fn() } });
  expect(container.querySelector('tbody tr[data-index="499"]')).toBeNull();
  // k with no active row moves onto the last row.
  await act(async () => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", bubbles: true })
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(scrollTop).toBeGreaterThan(0);
  const active = container.querySelector<HTMLElement>(
    'tbody tr[data-active="true"]'
  );
  expect(active?.dataset.index).toBe("499");
  expect(active?.textContent).toContain("backup-0499");
});

it("scroll margin follows content above the table", async () => {
  await render({ data: rowsOf(500) });
  await scrollMainTo(200 * ROW_HEIGHT);
  expect(firstIndex()).toBe(200 - OVERSCAN);
  // A banner above the table grows by ten rows' height: the rows on screen
  // are now ten rows earlier in the list.
  contentAbove = 10 * ROW_HEIGHT;
  await fireResize();
  expect(firstIndex()).toBe(190 - OVERSCAN);
  // The spacer above stands in for exactly the rows before the window.
  const top = container.querySelector<HTMLElement>("tbody tr[aria-hidden] td");
  expect(top?.style.height).toBe(`${(190 - OVERSCAN) * ROW_HEIGHT}px`);
});

it("sort while scrolled shows rows", async () => {
  await render({ data: rowsOf(500) });
  await scrollMainTo(200 * ROW_HEIGHT);
  const sort = [...container.querySelectorAll("th button")].find((b) =>
    b.textContent?.includes("Name")
  ) as HTMLElement | undefined;
  // Ascending, then descending.
  await act(async () => sort?.click());
  await act(async () => sort?.click());
  const rendered = dataRows();
  expect(rendered.length).toBeGreaterThan(0);
  expect(rendered.length).toBeLessThan(60);
  const first = rendered[0];
  const index = Number(first?.dataset.index);
  expect(first?.textContent).toContain(
    `backup-${String(499 - index).padStart(4, "0")}`
  );
});

it("cards virtualize on the mobile layout", async () => {
  stubMatchMedia(false);
  await render({
    data: rowsOf(500),
    renderCard: (row) => <span data-card>{row.name}</span>,
  });
  const cards = container.querySelectorAll("[data-card]");
  expect(cards.length).toBeGreaterThan(0);
  expect(cards.length).toBeLessThan(40);
  expect(cards[0]?.textContent).toBe("backup-0000.sql.gz");
  // The hidden table layout does not mount the list either.
  expect(dataRows().length).toBeLessThan(40);
  await scrollMainTo(100 * (CARD_HEIGHT + 12));
  const after = container.querySelectorAll("[data-card]");
  expect(after.length).toBeLessThan(40);
  expect([...after].some((c) => c.textContent === "backup-0100.sql.gz")).toBe(
    true
  );
});

it("a banner mounting above the table moves the window with it", async () => {
  await render({ data: rowsOf(500) });
  await scrollMainTo(200 * ROW_HEIGHT);
  expect(firstIndex()).toBe(200 - OVERSCAN);
  // A new child of the page scroller, not a resized one.
  await act(async () => {
    contentAbove = 10 * ROW_HEIGHT;
    main.prepend(document.createElement("div"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(firstIndex()).toBe(190 - OVERSCAN);
});
