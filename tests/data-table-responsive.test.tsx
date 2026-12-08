// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import enMessages from "../messages/en.json";
import { stubTableLayout } from "./support/table-layout";

// Secondary columns are decided in the column visibility, not with CSS: a
// column hidden by `hidden 2xl:table-cell` still counted in the spacer and
// sentinel colspans, which gave a table-fixed table phantom columns.

vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/issues",
  useSearchParams: () => new URLSearchParams(),
}));

import { DataTable, type DataTableColumnDef } from "@/components/ui/data-table";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Row = { id: string; key: string; title: string; project: string };
const rows: Row[] = Array.from({ length: 5 }, (_, i) => ({
  id: `r${i}`,
  key: `K-${i}`,
  title: `Title ${i}`,
  project: `Project ${i}`,
}));
const columns: DataTableColumnDef<Row>[] = [
  { id: "key", accessorKey: "key", header: "Key", meta: { label: "Key" } },
  {
    id: "title",
    accessorKey: "title",
    header: "Title",
    meta: { label: "Title" },
  },
  {
    id: "project",
    accessorKey: "project",
    header: "Project",
    meta: { label: "Project", showFrom: "2xl" },
  },
  {
    id: "extra",
    accessorKey: "id",
    header: "Extra",
    meta: { label: "Extra" },
  },
];

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let restoreLayout = () => {};
let regionHeight = 2000;
const OriginalMatchMedia = window.matchMedia;

function stubMatchMedia(matches: boolean) {
  window.matchMedia = ((query: string) => ({
    matches,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
    onchange: null,
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  regionHeight = 2000;
  restoreLayout = stubTableLayout({ regionHeight: () => regionHeight });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  restoreLayout();
  window.matchMedia = OriginalMatchMedia;
});

async function render(
  initialColumnVisibility?: Record<string, boolean>,
  data: Row[] = rows
) {
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={enMessages} timeZone="UTC">
        <DataTable<Row>
          columns={columns}
          data={data}
          getRowId={(r) => r.id}
          countLabel={(n) => `${n} rows`}
          label="Rows"
          fillHeight
          initialColumnVisibility={initialColumnVisibility}
        />
      </IntlProvider>
    );
  });
}

const headers = () =>
  [...container.querySelectorAll("th")].map((th) => th.textContent?.trim());

it("hides a showFrom column below its breakpoint and counts colspan from visible cells", async () => {
  stubMatchMedia(false);
  // A long list in a short region renders a bottom spacer row.
  regionHeight = 200;
  await render(
    undefined,
    Array.from({ length: 100 }, (_, i) => ({
      id: `r${i}`,
      key: `K-${i}`,
      title: `Title ${i}`,
      project: `Project ${i}`,
    }))
  );
  expect(container.querySelectorAll("th")).toHaveLength(3);
  const spans = [...container.querySelectorAll("td[colspan]")];
  expect(spans.length).toBeGreaterThan(0);
  for (const td of spans) expect(td.getAttribute("colspan")).toBe("3");
  expect(container.innerHTML).not.toMatch(/:table-cell/);
});

it("the empty-state row spans only the visible columns", async () => {
  stubMatchMedia(false);
  await render(undefined, []);
  const spans = [...container.querySelectorAll("td[colspan]")];
  expect(spans.length).toBeGreaterThan(0);
  for (const td of spans) expect(td.getAttribute("colspan")).toBe("3");
});

it("shows a showFrom column at its breakpoint", async () => {
  stubMatchMedia(true);
  await render();
  expect(headers()).toContain("Project");
  expect(container.querySelectorAll("th")).toHaveLength(4);
});

it("an explicit user choice beats the breakpoint", async () => {
  stubMatchMedia(false);
  await render({ project: true });
  expect(headers()).toContain("Project");
});

it("a column the user hid stays hidden on a wide screen", async () => {
  stubMatchMedia(true);
  await render({ title: false, project: false });
  expect(headers()).not.toContain("Title");
  expect(headers()).not.toContain("Project");
});
