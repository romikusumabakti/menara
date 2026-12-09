// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import enMessages from "../messages/en.json";

// Column pinning goes through TanStack Table's own pinning feature: a pinned
// cell is sticky at the logical offset TanStack computes, and its opaque
// background follows the row's plain, hover, selected and active colors, so
// the row's tint reaches the pinned cell and scrolled content never shows
// through it.

vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/rows",
  useSearchParams: () => new URLSearchParams(),
}));

import { DataTable, type DataTableColumnDef } from "@/components/ui/data-table";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Row = { id: string; name: string };
const rows: Row[] = [
  { id: "a", name: "Alpha" },
  { id: "b", name: "Beta" },
];
const columns: DataTableColumnDef<Row>[] = [
  { id: "name", accessorKey: "name", header: "Name" },
  {
    id: "actions",
    header: "Actions",
    cell: () => <button type="button">…</button>,
  },
];

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(props: { onRowClick?: (row: Row) => void } = {}) {
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={enMessages} timeZone="UTC">
        <DataTable<Row>
          columns={columns}
          data={rows}
          getRowId={(r) => r.id}
          countLabel={(n) => `${n} rows`}
          label="Rows"
          columnPinning={{ end: ["actions"] }}
          {...props}
        />
      </IntlProvider>
    );
  });
}

const tokens = (el: Element | null | undefined) =>
  (el?.getAttribute("class") ?? "").split(/\s+/);

it("pins a column to the end with a state-aware opaque background", async () => {
  await render();
  const row = container.querySelector("tbody tr");
  expect(tokens(row)).toContain("group/row");

  const cells = row?.querySelectorAll("td") ?? [];
  const [name, actions] = [...cells];
  expect(name?.hasAttribute("data-pinned")).toBe(false);
  expect(actions?.getAttribute("data-pinned")).toBe("end");
  expect(tokens(actions)).toEqual(
    expect.arrayContaining([
      "sticky",
      "z-1",
      // Plain: the table surface. Hover, selected and active: the row's tint
      // composed over that surface (same percentages as the row's classes).
      "bg-(--table-surface)",
      "group-hover/row:bg-[color-mix(in_srgb,var(--color-muted)_30%,var(--table-surface))]",
      "group-data-[state=selected]/row:bg-muted",
      "group-data-[active=true]/row:bg-[color-mix(in_srgb,var(--color-accent)_60%,var(--table-surface))]",
    ])
  );
  // The logical end offset comes from `column.getAfter("end")`: the last
  // end-pinned column sits flush with the end edge.
  expect(actions?.getAttribute("style")).toMatch(/inset-inline-end:\s*0(px)?/);

  const ths = [...container.querySelectorAll("thead th")];
  const pinnedHead = ths.find((th) => th.getAttribute("data-pinned") === "end");
  expect(pinnedHead?.textContent).toBe("Actions");
  // Same surface as the other header cells, opaque so scrolled headers stay hidden.
  expect(tokens(pinnedHead)).toEqual(
    expect.arrayContaining(["sticky", "z-1", "bg-(--table-surface)"])
  );
  expect(tokens(pinnedHead)).not.toContain("bg-background");
  expect(pinnedHead?.getAttribute("style")).toMatch(
    /inset-inline-end:\s*0(px)?/
  );
});

it("a clickable row's stronger hover reaches the pinned cell", async () => {
  await render({ onRowClick: () => {} });
  const actions = container.querySelector('tbody td[data-pinned="end"]');
  expect(tokens(actions)).toContain(
    "group-hover/row:bg-[color-mix(in_srgb,var(--color-muted)_50%,var(--table-surface))]"
  );
});
