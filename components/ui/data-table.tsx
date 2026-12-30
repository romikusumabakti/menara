import {
  type ColumnDef,
  columnFilteringFeature,
  type ColumnFiltersState,
  columnPinningFeature,
  type ColumnPinningState,
  columnSizingFeature,
  columnVisibilityFeature,
  createFilteredRowModel,
  createSortedRowModel,
  filterFns,
  flexRender,
  type Row,
  type RowData,
  rowSelectionFeature,
  type RowSelectionState,
  rowSortingFeature,
  sortFns,
  type SortingState,
  tableFeatures,
  useTable,
  type ColumnVisibilityState as VisibilityState,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp, ChevronsUpDown, Columns3 } from "lucide-react";
import type { Column } from "@tanstack/react-table";
import { useTranslations } from "use-intl";
import {
  usePathname,
  useRouter,
  useSearchParams,
} from "@/i18n/navigation";
import * as React from "react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useContainerMin, useFromMd } from "@/hooks/use-container-width";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { FacetedFilter, type FacetOption } from "@/components/ui/faceted-filter";
import { RowContextMenu } from "@/components/ui/row-context-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { useLoadMore } from "@/hooks/use-load-more";
import { parseFacetParam, serializeFacetParam } from "@/lib/facet-filter";
import { isPageShortcutTarget } from "@/lib/page-shortcut";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  tableToolbarClass,
} from "@/components/ui/table";

// v9 requires every feature the table touches to be registered up front (row
// models included) — nothing is bundled implicitly any more. This is the one
// registration for every table in the app, so consumers never assemble their
// own. The built-in `filterFns`/`sortFns` registries are passed whole to keep
// the v8 "auto" filter/sort resolution behavior that the column defs rely on.
// No pagination feature: every list shows all of its (loaded) rows and
// virtualises them instead of paging. Column pinning needs column sizing for
// the pinned offsets (`column.getStart`/`getAfter`).
export const dataTableFeatures = tableFeatures({
  columnFilteringFeature,
  columnPinningFeature,
  columnSizingFeature,
  columnVisibilityFeature,
  rowSelectionFeature,
  rowSortingFeature,
  filteredRowModel: createFilteredRowModel(),
  sortedRowModel: createSortedRowModel(),
  filterFns,
  sortFns,
});

export type DataTableFeatures = typeof dataTableFeatures;

/**
 * Column definition for `DataTable`. v9 threads the feature set through every
 * public type, so callers use this alias instead of importing `ColumnDef`
 * straight from `@tanstack/react-table` and re-stating the features generic.
 */
export type DataTableColumnDef<
  TData extends RowData,
  TValue = unknown,
> = ColumnDef<DataTableFeatures, TData, TValue>;

/** Column instance as handed to a `header`/`cell` renderer. See `DataTableColumnDef`. */
export type DataTableColumn<TData extends RowData, TValue = unknown> = Column<
  DataTableFeatures,
  TData,
  TValue
>;

/**
 * A pinned cell is sticky and opaque, so content scrolled sideways under it
 * never shows through. Its background is what the row shows in each state —
 * `TableRow`'s `hover:bg-muted/30` and `data-[state=selected]:bg-muted`, and
 * this table's `data-[active=true]:bg-accent/60` (`hover:bg-muted/50` on
 * clickable rows) — composed over the table surface. `in srgb` because that
 * is how the browser composites the row's translucent tint, so both match
 * exactly. Keep the percentages in step with those row classes.
 */
const PINNED_CELL_BASE =
  "sticky z-1 bg-(--table-surface) transition-colors group-data-[state=selected]/row:bg-muted group-data-[active=true]/row:bg-[color-mix(in_srgb,var(--color-accent)_60%,var(--table-surface))] group-data-popup-open/row:bg-muted";
const PINNED_CELL = `${PINNED_CELL_BASE} group-hover/row:bg-[color-mix(in_srgb,var(--color-muted)_30%,var(--table-surface))]`;
const PINNED_CLICKABLE_CELL = `${PINNED_CELL_BASE} group-hover/row:bg-[color-mix(in_srgb,var(--color-muted)_50%,var(--table-surface))]`;
/** A pinned header cell: the surface the other header cells show. */
const PINNED_HEAD = "sticky z-1 bg-(--table-surface)";

/**
 * Where TanStack's column pinning puts a pinned column: its logical inset
 * within its pinned region, so pinned columns stack and RTL mirrors them.
 */
function pinnedProps<TData extends RowData>(column: DataTableColumn<TData>) {
  const pinned = column.getIsPinned();
  if (!pinned) return {};
  return {
    "data-pinned": pinned,
    style:
      pinned === "start"
        ? { insetInlineStart: column.getStart("start") }
        : { insetInlineEnd: column.getAfter("end") },
  };
}

/** The columns menu appears only above this many hideable columns. */
const COLUMNS_MENU_MIN = 4;
/** Row height estimates (`h-12` / dense `h-9` cells); rows are measured once rendered. */
const ROW_ESTIMATE = 48;
const DENSE_ROW_ESTIMATE = 36;
/** Card layout: a typical card, plus the `gap-3` between cards. */
const CARD_ESTIMATE = 140;
const CARD_GAP = 12;
/** Rows rendered beyond each edge of the viewport, so fast scrolling never shows blank space. */
const OVERSCAN = 10;
/**
 * Above this many rows a table that grows with its content virtualizes them
 * against the app's page scroller (`#main-content`); at or below it every row
 * is rendered, exactly as a short table always was.
 */
export const PAGE_VIRTUALIZE_THRESHOLD = 100;
/** The app shell's page scroller (`<main>` in `web/routes/$locale/_app/route.tsx`). */
const PAGE_SCROLLER_ID = "main-content";
/** Placeholder rows after the last row while the next page loads. */
const LOADING_ROWS = 3;
/** Server-mode search waits this long after the last keystroke (as the issues filter bar does). */
const SEARCH_DEBOUNCE_MS = 300;

/**
 * A multi-value filter on one column. The column's `filterFn` must accept a
 * `string[]` (see `facetFilterFn`); `options` are the selectable values, whose
 * counts the table fills in from the full data set.
 */
export type DataTableFacet = {
  columnId: string;
  title: string;
  options: Omit<FacetOption, "count">[];
};

/**
 * Server mode: `data` holds the pages loaded so far (already filtered and
 * sorted by the server), and the table asks for the next one as the user nears
 * the end. Wire it to `useInfiniteQuery`.
 */
export type DataTableInfinite = {
  /**
   * Rows matching the current query on the server, shown as the toolbar count.
   * The server sends it with the first page only, so pass page 1's `total`;
   * `null` (unknown) hides the count.
   */
  total: number | null;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  /**
   * The last next-page fetch failed (`isFetchNextPageError`). The table stops
   * loading on scroll and offers a retry row instead.
   */
  isError: boolean;
  fetchNextPage: () => void;
  /** Retry after a failed page; defaults to `fetchNextPage`. */
  onRetry?: () => void;
};

type DataTableProps<TData extends RowData> = {
  columns: DataTableColumnDef<TData>[];
  data: TData[];
  filterColumn?: string;
  filterPlaceholder?: string;
  emptyMessage?: string;
  /**
   * The toolbar's row count, e.g. `(n) => t("count", { count: n })` with an
   * ICU plural ("{count, plural, one {# server} other {# servers}}"). Receives
   * the rows matching the current filters: the server's `total` in infinite
   * mode, the filtered row count otherwise.
   */
  countLabel: (count: number) => string;
  /**
   * Stable row id derived from the data. Required when `bulkActions` is set so
   * selection survives re-sort/filter/optimistic mutations.
   */
  getRowId?: (row: TData) => string;
  /**
   * Render bulk-action buttons when at least one row is selected. Receives the
   * list of selected row IDs (per `getRowId`) and a `clearSelection` callback
   * so the action can reset the selection after a successful operation.
   */
  bulkActions?: (
    selectedIds: string[],
    clearSelection: () => void
  ) => React.ReactNode;
  /**
   * When `bulkActions` is set, this predicate decides whether each row can be
   * selected. Defaults to every row selectable. Use to exclude rows where the
   * action would fail (e.g. the current user in a "delete users" table).
   */
  canSelectRow?: (row: TData) => boolean;
  /**
   * When set, the search/sort/facet state is mirrored to the URL with this
   * key as a prefix (e.g. `srv_q`, `srv_s`, `srv_d`, `srv_f_<column>`). That
   * makes search results shareable and lets reloads preserve table state. Each
   * table on the same page needs a unique key so they don't fight over the
   * same params.
   */
  urlKey?: string;
  /**
   * When set, rows render as stacked cards on narrow screens (<768px) instead
   * of a horizontally-scrolling table. Receives the row data; the selection
   * checkbox (when `bulkActions` is set) is rendered by the table itself, so
   * the card only needs the row's own content. Falls back to the table layout
   * on wider screens.
   */
  renderCard?: (row: TData) => React.ReactNode;
  /**
   * When set, clicking a row (table or card layout) invokes this callback —
   * a convenience shortcut to the row's primary action (e.g. open detail).
   * Clicks landing on an interactive descendant (button, link, input,
   * checkbox, menu) are ignored so kebab menus and selection checkboxes keep
   * working. The row still exposes its full action set via those controls, so
   * this is an enhancement, not the only path.
   */
  onRowClick?: (row: TData) => void;
  /**
   * Menu items for a right-click on a row, for tables without a `RowActions`
   * column (one of those already fills the row's context menu by itself).
   */
  rowMenu?: (row: TData) => React.ReactNode;
  /**
   * Rich empty state (icon + message + optional action) shown when there are
   * no rows — including when a filter excludes everything. Falls back to the
   * plain `emptyMessage` text when not provided.
   */
  emptyState?: React.ReactNode;
  /**
   * Fill the parent's height and make the list region the scroller: the
   * toolbar and the (sticky) table header stay pinned while only the rows
   * scroll, and the rows are virtualised. Requires the parent to give the
   * table a bounded height (a flex column with `min-h-0`, e.g. the app
   * `<main>`). Leave off for short tables that grow with their content and
   * let the page scroll; those render every row.
   */
  fillHeight?: boolean;
  /** Server mode (see `DataTableInfinite`). Leave unset for a full, client-side list. */
  infinite?: DataTableInfinite;
  /**
   * Linear-style keys anywhere on the page while the table is shown: j/k move
   * the active row through the rows shown, x toggles its selection (with
   * `bulkActions`), Enter hands it to `onOpen`. Keys typed into a field or
   * with a modifier (Ctrl/Cmd+J opens the assistant) are left alone. In
   * infinite mode j on the last loaded row asks for the next page.
   */
  keyboardNavigation?: { onOpen: (row: TData) => void };
  /**
   * The caller's own query (filters it keeps outside the table, e.g. a
   * toolbar's URL params). A change scrolls the list back to the top, as a
   * change of the table's own search, sort or facets does. Params neither of
   * them owns (a dialog, a tab) never move the list.
   */
  resetKey?: string;
  /**
   * True while a re-fetch triggered by the table's own state is in flight.
   * Fades the current rows instead of blanking them.
   */
  isPending?: boolean;
  /**
   * Sort to assume when the URL carries none — set it to whatever order the
   * data already arrives in, so the header shows the real state instead of
   * "unsorted".
   */
  initialSorting?: SortingState;
  /**
   * Accessible name for the table element. Without it a screen reader announces
   * an unlabeled table, which is ambiguous on any page holding more than one.
   */
  label?: string;
  /**
   * Caller-owned controls (filters, view switches) rendered in the table's own
   * toolbar row, ahead of the column-visibility menu. Passing them here instead
   * of stacking a separate bar above the table keeps the page chrome to a
   * single wrapping row.
   */
  toolbar?: React.ReactNode;
  /**
   * Caller-owned actions on the end side of the toolbar row, after the
   * column-visibility menu (e.g. a page's primary "Run ..." button).
   */
  toolbarEnd?: React.ReactNode;
  /**
   * Keep the row count on the start side of the toolbar instead of pushing it
   * to the end, so `toolbar`-less tables can read "count ... Columns, action".
   */
  countAtStart?: boolean;
  /**
   * Tighter rows for list-heavy tables: shorter cells and a shorter header, so
   * more rows fit on screen. Row height only — the type scale, cell padding and
   * toolbar spacing stay on the shared rhythm so a dense table still reads as
   * the same component as every other page's.
   */
  dense?: boolean;
  /**
   * Extra classes on the `<table>`, e.g. `table-fixed` so the widths in
   * `headClassName` hold instead of growing with nowrap cell content.
   */
  tableClassName?: string;
  /** Columns hidden until the user turns them on in the columns menu. */
  initialColumnVisibility?: VisibilityState;
  /**
   * Multi-select filters rendered in the toolbar after the search box, plus a
   * Reset button while any filter is on. With `urlKey` each one is mirrored as
   * `${urlKey}_f_<columnId>=a,b`.
   */
  facets?: DataTableFacet[];
  /**
   * Controlled sort (server mode without `urlKey`): the caller owns the
   * state, so it can send it with its own request. Leave unset to let the
   * table (and the URL with `urlKey`) hold it.
   */
  sorting?: SortingState;
  onSortingChange?: (sorting: SortingState) => void;
  /**
   * Controlled selection (with `bulkActions`): the caller owns the selected
   * row ids, so it can select rows itself (e.g. "Select older backups").
   * Checkboxes, Clear and the reset on a sort/filter change report through
   * `onRowSelectionChange`. Leave unset to let the table hold it.
   */
  rowSelection?: RowSelectionState;
  onRowSelectionChange?: (selection: RowSelectionState) => void;
  /**
   * Columns kept in view while the table scrolls sideways, by column id, at
   * the logical start or end (right/left in RTL), e.g. `{ end: ["actions"] }`
   * so row actions are never behind a horizontal scroll.
   */
  columnPinning?: Partial<ColumnPinningState>;
};

export function DataTable<TData extends RowData>({
  columns,
  data,
  filterColumn,
  filterPlaceholder,
  emptyMessage,
  countLabel,
  getRowId,
  bulkActions,
  canSelectRow,
  urlKey,
  renderCard,
  onRowClick,
  rowMenu,
  emptyState,
  fillHeight,
  infinite,
  keyboardNavigation,
  resetKey,
  isPending,
  initialSorting,
  label,
  toolbar,
  toolbarEnd,
  countAtStart,
  dense,
  tableClassName,
  initialColumnVisibility,
  facets,
  sorting: controlledSorting,
  onSortingChange,
  rowSelection: controlledRowSelection,
  onRowSelectionChange,
  columnPinning,
}: DataTableProps<TData>) {
  const isServer = infinite != null;
  // A stable key, so a caller passing a fresh `facets` array each render does
  // not re-run the URL effects.
  const facetIdsKey = (facets ?? []).map((f) => f.columnId).join(",");
  const facetIds = React.useMemo(
    () => (facetIdsKey ? facetIdsKey.split(",") : []),
    [facetIdsKey]
  );
  const t = useTranslations("dataTable");
  // Card layout is chosen with CSS (md:@lg/page:), not a JS width hook, so the
  // correct layout renders on the first paint — no hydration flash or layout
  // shift while a resize listener catches up. Both layouts share the same row
  // model; only one is visible at any breakpoint.
  const hasCardLayout = !!renderCard;
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // Lazy initializers read once from the URL on mount when urlKey is set so
  // the table mirrors a shared/reloaded link. After mount the two effects below
  // keep state and URL in step in both directions.
  const [ownSorting, setOwnSorting] = React.useState<SortingState>(
    () => readSortingFromParams(searchParams, urlKey) ?? initialSorting ?? []
  );
  const sorting = controlledSorting ?? ownSorting;
  const setSorting: React.Dispatch<React.SetStateAction<SortingState>> =
    React.useCallback(
      (next) => {
        if (!controlledSorting) return setOwnSorting(next);
        onSortingChange?.(
          typeof next === "function" ? next(controlledSorting) : next
        );
      },
      [controlledSorting, onSortingChange]
    );
  const [columnFilters, setColumnFilters] = React.useState<ColumnFiltersState>(
    () => readFiltersFromParams(searchParams, urlKey, filterColumn, facetIds)
  );
  const [columnVisibility, setColumnVisibility] = React.useState<VisibilityState>(
    () => initialColumnVisibility ?? {}
  );
  const [ownRowSelection, setOwnRowSelection] =
    React.useState<RowSelectionState>({});
  const rowSelection = controlledRowSelection ?? ownRowSelection;
  const setRowSelection: React.Dispatch<
    React.SetStateAction<RowSelectionState>
  > = React.useCallback(
    (next) => {
      if (!controlledRowSelection) return setOwnRowSelection(next);
      onRowSelectionChange?.(
        typeof next === "function" ? next(controlledRowSelection) : next
      );
    },
    [controlledRowSelection, onRowSelectionChange]
  );
  // The page widths of `@5xl/page:` and `@7xl/page:`. The user's own choices
  // stay in `columnVisibility`; the breakpoint defaults are layered on at
  // render and never written back.
  const fromXl = useContainerMin(64);
  const from2xl = useContainerMin(80);
  const tableLayout = useFromMd();

  const columnsWithSelect = React.useMemo<
    DataTableColumnDef<TData>[]
  >(() => {
    if (!bulkActions) return columns;
    const selectColumn: DataTableColumnDef<TData> = {
      id: "__select",
      // "All" means the rows shown — every loaded row matching the filters, as
      // in Linear; an infinite list never selects rows it hasn't loaded.
      header: ({ table }) => {
        const all = table.getIsAllPageRowsSelected();
        const some = table.getIsSomePageRowsSelected();
        return (
          <Checkbox
            checked={all}
            indeterminate={!all && some}
            onCheckedChange={(value) =>
              table.toggleAllPageRowsSelected(value === true)
            }
            aria-label={t("selectAll")}
          />
        );
      },
      cell: ({ row }) => (
        <Checkbox
          checked={row.getIsSelected()}
          onCheckedChange={(value) => row.toggleSelected(value === true)}
          disabled={!row.getCanSelect()}
          aria-label={t("selectRow")}
        />
      ),
      enableSorting: false,
      enableHiding: false,
      meta: { headClassName: "w-10", cellClassName: "w-10" },
    };
    return [selectColumn, ...columns];
  }, [bulkActions, columns, t]);

  const effectiveColumnVisibility = React.useMemo<VisibilityState>(() => {
    const effective: VisibilityState = { ...columnVisibility };
    for (const column of columnsWithSelect) {
      const from = column.meta?.showFrom;
      const id = column.id ?? ("accessorKey" in column ? String(column.accessorKey) : "");
      if (!from || !id || id in columnVisibility) continue;
      effective[id] = from === "xl" ? fromXl : from2xl;
    }
    return effective;
  }, [columnVisibility, columnsWithSelect, fromXl, from2xl]);

  const table = useTable({
    features: dataTableFeatures,
    data,
    columns: columnsWithSelect,
    // In server mode the row models are the server's job: running them here
    // would sort and filter the loaded rows a second time, hiding rows the
    // server deliberately included. The row models are registered once on
    // `dataTableFeatures`, so the manual flags below are what switches them
    // off — v9 skips a row model whenever its `manual*` option is set. The
    // sort/filter state itself still drives the URL, which the parent reads.
    manualSorting: isServer,
    manualFiltering: isServer,
    onSortingChange: setSorting,
    onColumnFiltersChange: setColumnFilters,
    onColumnVisibilityChange: setColumnVisibility,
    onRowSelectionChange: setRowSelection,
    enableRowSelection: bulkActions
      ? canSelectRow
        ? (row) => canSelectRow(row.original)
        : true
      : false,
    getRowId,
    // Pinning is fixed per table, so it only seeds TanStack's own state. Both
    // regions are spelled out: v9 spreads a partial `initialState` slice over
    // its defaults' keys, which would leave the other region undefined.
    initialState: {
      columnPinning: {
        start: columnPinning?.start ?? [],
        end: columnPinning?.end ?? [],
      },
    },
    state: {
      sorting,
      columnFilters,
      columnVisibility: effectiveColumnVisibility,
      rowSelection,
    },
  });

  // Sync URL -> state. The URL wins whenever it changes underneath the table:
  // the browser's back button, a saved view, or a sibling control.
  const paramsKey = searchParams.toString();
  const urlState = React.useMemo(() => {
    const params = new URLSearchParams(paramsKey);
    return {
      sorting: readSortingFromParams(params, urlKey),
      filters: readFiltersFromParams(params, urlKey, filterColumn, facetIds),
    };
  }, [paramsKey, urlKey, filterColumn, facetIds]);
  React.useEffect(() => {
    if (!urlKey) return;
    const nextSorting = urlState.sorting ?? initialSorting ?? [];
    // Compared by value, replaced only on a real difference — so this never
    // ping-pongs with the state -> URL effect below.
    setSorting((prev) => (sameJson(prev, nextSorting) ? prev : nextSorting));
    setColumnFilters((prev) =>
      sameJson(prev, urlState.filters) ? prev : urlState.filters
    );
  }, [urlKey, urlState, initialSorting]);

  // Sync state -> URL. Skipped on the first run because lazy initializers
  // already populated state from the URL; running it on mount would clobber
  // the existing query string with default values.
  //
  // The navigation runs inside a transition so that in server mode the table
  // can fade the outgoing rows while the new query is fetched, instead of
  // freezing on a click with no feedback.
  const [syncPending, startSync] = React.useTransition();
  const firstSyncRun = React.useRef(true);
  // An effect event, so only a change of table state navigates: a router or
  // pathname whose identity changes between renders must never re-run the
  // sync, or every render would start another navigation.
  const navigate = React.useEffectEvent((next: string) => {
    // Returned, so the transition stays pending until the navigation commits.
    startSync(() =>
      router.replace(next ? `${pathname}?${next}` : pathname, { scroll: false })
    );
  });
  React.useEffect(() => {
    if (!urlKey) return;
    if (firstSyncRun.current) {
      firstSyncRun.current = false;
      return;
    }
    // Read window.location.search instead of the React `searchParams` because
    // multiple state changes in the same tick would otherwise each see a stale
    // snapshot and clobber each other. Reading the live URL keeps the merge
    // correct.
    const params = new URLSearchParams(window.location.search);
    const filterValue =
      filterColumn != null
        ? ((columnFilters.find((f) => f.id === filterColumn)?.value as
            | string
            | undefined) ?? "")
        : "";
    writeParam(params, `${urlKey}_q`, filterValue);
    for (const id of facetIds) {
      const values = columnFilters.find((f) => f.id === id)?.value;
      writeParam(
        params,
        `${urlKey}_f_${id}`,
        serializeFacetParam(Array.isArray(values) ? values : [])
      );
    }
    const sort = sorting[0];
    // Pager params from before lists scrolled; old links still carry them.
    params.delete(`${urlKey}_p`);
    params.delete(`${urlKey}_ps`);
    writeParam(params, `${urlKey}_s`, sort?.id ?? "");
    writeParam(params, `${urlKey}_d`, sort ? (sort.desc ? "desc" : "asc") : "");
    const next = params.toString();
    const current = window.location.search.replace(/^\?/, "");
    if (next === current) return;
    navigate(next);
  }, [urlKey, filterColumn, facetIds, columnFilters, sorting]);

  // Only rows still loaded count: after rows are replaced (a refetch, a
  // delete) an id that is gone must not reach a bulk action.
  const selectedIds = React.useMemo(() => {
    const present = new Set(
      data.map((row, index) => getRowId?.(row) ?? String(index))
    );
    return Object.keys(rowSelection).filter(
      (id) => rowSelection[id] && present.has(id)
    );
  }, [data, getRowId, rowSelection]);
  const clearSelection = React.useCallback(
    () => setRowSelection({}),
    [setRowSelection]
  );

  // Row-click shortcut. Ignore clicks that land on an interactive descendant
  // (kebab menu, selection checkbox, links) so those keep their own behavior;
  // only a click on the row's "empty" surface triggers navigation.
  const handleRowClick = React.useCallback(
    (original: TData) => (e: React.MouseEvent) => {
      if (!onRowClick) return;
      if (
        (e.target as HTMLElement).closest(
          'button, a, input, label, [role="checkbox"], [role="menu"], [role="menuitem"]'
        )
      ) {
        return;
      }
      onRowClick(original);
    },
    [onRowClick]
  );

  // Keyboard equivalent of the row-click shortcut. Only fires when the row
  // itself holds focus — Enter/Space typed on a nested button or link belongs
  // to that control, not to the row.
  const handleRowKeyDown = React.useCallback(
    (original: TData) => (e: React.KeyboardEvent) => {
      if (!onRowClick) return;
      if (e.key !== "Enter" && e.key !== " ") return;
      if (e.target !== e.currentTarget) return;
      e.preventDefault();
      onRowClick(original);
    },
    [onRowClick]
  );

  const filterValue = filterColumn
    ? ((table.getColumn(filterColumn)?.getFilterValue() as string) ?? "")
    : "";

  // The search box keeps its own text. In server mode every committed change
  // is a URL write and a request, so typing commits once per pause; the box
  // never shows anything but what was typed.
  const [searchText, setSearchText] = React.useState(filterValue);
  const committedSearch = React.useRef(filterValue);
  const commitSearch = (value: string) => {
    committedSearch.current = value;
    if (filterColumn) table.getColumn(filterColumn)?.setFilterValue(value);
  };
  React.useEffect(() => {
    // A change nobody here committed (back button, "clear filter") wins.
    if (filterValue === committedSearch.current) return;
    committedSearch.current = filterValue;
    setSearchText(filterValue);
  }, [filterValue]);
  const commitPendingSearch = React.useEffectEvent(() =>
    commitSearch(searchText)
  );
  React.useEffect(() => {
    if (!isServer || searchText === committedSearch.current) return;
    const id = setTimeout(commitPendingSearch, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [isServer, searchText]);

  const rows = table.getRowModel().rows;
  const hasRows = rows.length > 0;
  const isFiltered = !!filterColumn && filterValue.trim().length > 0;
  const anyFilterOn = columnFilters.length > 0;
  // Per-option counts only describe the data when the table holds all of it;
  // an infinite list has only the pages loaded so far, so it shows none.
  const facetCounts: Record<string, Map<string, number>> = {};
  for (const id of facetIds) facetCounts[id] = new Map();
  if (facetIds.length > 0 && !isServer) {
    for (const row of table.getCoreRowModel().rows) {
      for (const id of facetIds) {
        const key = String(row.getValue(id));
        facetCounts[id]?.set(key, (facetCounts[id].get(key) ?? 0) + 1);
      }
    }
  }

  // Rows are virtualized in two ways. A table that fills a bounded height
  // scrolls its own list region. A table that grows with its content scrolls
  // with the page, so a long one (over `PAGE_VIRTUALIZE_THRESHOLD` rows)
  // virtualizes against the page scroller, offset by whatever sits above it
  // there (`scrollMargin`). A short one, or one outside the app shell, renders
  // every row. So does a long one that does not scroll with the page: one
  // portaled into a dialog or sheet (outside `<main>`), or one inside its own
  // scroll box within the page. The first render assumes the page scroller
  // (mounting every row once is the freeze this avoids); a layout effect
  // checks where the table really sits and turns page mode off before paint.
  const rootRef = React.useRef<HTMLDivElement>(null);
  const pageScroller = usePageScroller();
  const pageCandidate =
    !fillHeight &&
    rows.length > PAGE_VIRTUALIZE_THRESHOLD &&
    pageScroller !== null;
  const [offPageScroller, setOffPageScroller] = React.useState(false);
  const expectedHeight =
    rows.length * (dense ? DENSE_ROW_ESTIMATE : ROW_ESTIMATE);
  React.useLayoutEffect(() => {
    if (!pageCandidate || !pageScroller || !rootRef.current) return;
    setOffPageScroller(
      !scrollsWith(rootRef.current, pageScroller, expectedHeight)
    );
  }, [pageCandidate, pageScroller, expectedHeight]);
  const pageMode = pageCandidate && !offPageScroller;
  const virtualize = !!fillHeight || pageMode;
  const [scrollElement, setScrollElement] =
    React.useState<HTMLDivElement | null>(null);
  const [cardScrollElement, setCardScrollElement] =
    React.useState<HTMLDivElement | null>(null);
  const [bodyElement, setBodyElement] =
    React.useState<HTMLTableSectionElement | null>(null);
  const [cardListElement, setCardListElement] =
    React.useState<HTMLDivElement | null>(null);
  // Against the page scroller the hidden layout (display: none) would still
  // see a full screen to fill, with every row it measures 0 px tall, until it
  // had mounted the whole list. So only the layout on screen virtualizes
  // there (and measures its offset); the hidden one renders nothing until the
  // breakpoint flips.
  const showsTable = !hasCardLayout || tableLayout;
  const rowScrollMargin = useOffsetIn(
    pageMode && showsTable ? pageScroller : null,
    bodyElement
  );
  const cardScrollMargin = useOffsetIn(
    pageMode && !showsTable ? pageScroller : null,
    cardListElement
  );
  const getItemKey = React.useCallback(
    (index: number) => rows[index]?.id ?? index,
    [rows]
  );
  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => (pageMode ? pageScroller : scrollElement),
    estimateSize: () => (dense ? DENSE_ROW_ESTIMATE : ROW_ESTIMATE),
    getItemKey,
    overscan: OVERSCAN,
    scrollMargin: pageMode ? rowScrollMargin : 0,
    enabled: pageMode ? showsTable : virtualize,
  });
  const cardVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => (pageMode ? pageScroller : cardScrollElement),
    estimateSize: () => CARD_ESTIMATE,
    getItemKey,
    gap: CARD_GAP,
    overscan: OVERSCAN,
    scrollMargin: pageMode ? cardScrollMargin : 0,
    enabled: virtualize && hasCardLayout && (!pageMode || !showsTable),
  });

  // The keyboard's active row (`keyboardNavigation`); -1 = none.
  const [activeIndex, setActiveIndex] = React.useState(-1);
  // Rows can shrink under it (a delete, a refetch): it then sits on the last.
  const shownActiveIndex = Math.min(activeIndex, rows.length - 1);
  const onNavigationKey = React.useEffectEvent((e: KeyboardEvent) => {
    // Chords (Ctrl/Cmd+J opens the assistant) belong to other handlers.
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // Typing, or a modal/menu on top: those keys are not the table's.
    if (!isPageShortcutTarget(e.target)) return;
    const el = e.target as HTMLElement | null;
    if (rows.length === 0) return;
    const current = shownActiveIndex;
    if (e.key === "j") {
      e.preventDefault();
      if (current < rows.length - 1) {
        setActiveIndex(current + 1);
      } else if (
        infinite?.hasNextPage &&
        !infinite.isFetchingNextPage &&
        !infinite.isError
      ) {
        // The end of what is loaded: the next j moves onto the new page.
        infinite.fetchNextPage();
      }
    } else if (e.key === "k") {
      e.preventDefault();
      setActiveIndex(Math.max((current < 0 ? rows.length : current) - 1, 0));
    } else if (e.key === "x") {
      const row = rows[current];
      if (row && bulkActions && row.getCanSelect()) {
        e.preventDefault();
        row.toggleSelected();
      }
    } else if (e.key === "Enter") {
      // Enter on a focused control (a cell's select, a link) is that control's.
      if (el?.closest("button, a, [role='combobox'], [role='menuitem']")) {
        return;
      }
      const row = rows[current];
      if (row) {
        e.preventDefault();
        keyboardNavigation?.onOpen(row.original);
      }
    }
  });
  const keyboardOn = keyboardNavigation != null;
  React.useEffect(() => {
    if (!keyboardOn) return;
    const listener = (e: KeyboardEvent) => onNavigationKey(e);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, [keyboardOn]);
  // Keep the active row on screen as j/k walk past the visible window.
  React.useEffect(() => {
    if (shownActiveIndex < 0) return;
    if (virtualize) {
      rowVirtualizer.scrollToIndex(shownActiveIndex);
      return;
    }
    scrollElement
      ?.querySelector(`tr[data-index="${shownActiveIndex}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [shownActiveIndex, virtualize, rowVirtualizer, scrollElement]);

  // A new query (the table's own search, sort and facets, or the caller's
  // `resetKey`) starts the list at the top. Pages landing for the same query,
  // and URL params neither owns, leave the scroll position alone.
  const queryKey = `${resetKey ?? ""}|${JSON.stringify(sorting)}|${JSON.stringify(columnFilters)}`;
  const shownQueryKey = React.useRef(queryKey);
  React.useEffect(() => {
    if (shownQueryKey.current === queryKey) return;
    shownQueryKey.current = queryKey;
    // Rows picked under the old query may no longer be on screen.
    setRowSelection({});
    setActiveIndex(-1);
    if (scrollElement) scrollElement.scrollTop = 0;
    if (cardScrollElement) cardScrollElement.scrollTop = 0;
  }, [queryKey, scrollElement, cardScrollElement, setRowSelection]);

  // One sentinel per layout: the hidden layout's (display: none) never
  // intersects, so only the visible one asks for pages.
  const loadFailed = infinite?.isError ?? false;
  const loadMore = {
    hasNextPage: infinite?.hasNextPage ?? false,
    isFetching: infinite?.isFetchingNextPage ?? false,
    isError: loadFailed,
    onLoadMore: () => infinite?.fetchNextPage(),
  };
  const retryLoad = () => (infinite?.onRetry ?? infinite?.fetchNextPage)?.();
  // A failed page replaces the sentinel: scrolling must not repeat a request
  // that just failed (a 4xx is never retried by the query client either).
  const watchForMore = (infinite?.hasNextPage ?? false) && !loadFailed;
  const tableSentinel = useLoadMore({
    ...loadMore,
    root: pageMode ? pageScroller : virtualize ? scrollElement : null,
  });
  const cardSentinel = useLoadMore({
    ...loadMore,
    root: pageMode ? pageScroller : virtualize ? cardScrollElement : null,
  });
  const loadingMore = infinite?.isFetchingNextPage ?? false;

  // Two distinct empty states. A filter that excludes every row is a dead end
  // the user can recover from — offer a clear-filter affordance and echo the
  // query. A genuinely empty data set is a different message (the caller's
  // rich emptyState, e.g. a "create your first X" call to action).
  const noDataContent = emptyState ?? (
    <div className="flex h-24 items-center justify-center text-center text-muted-foreground">
      {emptyMessage ?? t("noResults")}
    </div>
  );
  const emptyContent = isFiltered ? (
    <div className="flex flex-col items-center justify-center gap-3 px-4 py-12 text-center">
      <p className="text-sm text-muted-foreground">
        {t("noMatch", { query: filterValue })}
      </p>
      <Button
        variant="outline"
        size="sm"
        onClick={() => table.getColumn(filterColumn)?.setFilterValue("")}
      >
        {t("clearFilter")}
      </Button>
    </div>
  ) : (
    noDataContent
  );
  // A short column list has nothing worth hiding; the menu is noise until the
  // table is wide enough to need it. Select/actions columns are not hideable
  // and so do not count.
  const hasHideableColumns =
    table.getAllColumns().filter((c) => c.getCanHide()).length >
    COLUMNS_MENU_MIN;

  // Either source of latency dims the rows: the caller's own mutation, or the
  // table's URL-sync navigation.
  const busy = isPending || syncPending;
  // Rows matching the current query — not the rows loaded so far. In server
  // mode only the server knows it; `null` until it says.
  const matchingCount = isServer
    ? infinite.total
    : table.getFilteredRowModel().rows.length;
  const headerGroups = table.getHeaderGroups();
  // The list's real size for screen readers (header rows included); -1 means
  // unknown. With no rows the body holds one message row.
  const ariaRowCount =
    matchingCount == null
      ? -1
      : headerGroups.length + (hasRows ? matchingCount : 1);
  const visibleColumnCount = table.getVisibleLeafColumns().length;

  const renderTableRow = (row: Row<DataTableFeatures, TData>, index: number) => (
    <RowContextMenu
      key={row.id}
      menu={rowMenu?.(row.original)}
      render={
        <TableRow
          ref={virtualize ? rowVirtualizer.measureElement : undefined}
          data-index={index}
          aria-rowindex={headerGroups.length + index + 1}
          data-state={row.getIsSelected() && "selected"}
          data-active={index === shownActiveIndex || undefined}
          onClick={onRowClick ? handleRowClick(row.original) : undefined}
          onKeyDown={onRowClick ? handleRowKeyDown(row.original) : undefined}
          // No role override here: a <tr> must stay a `row` for the
          // table's semantics to survive. Focusability + Enter/Space is
          // enough to make the shortcut reachable without a pointer.
          tabIndex={onRowClick ? 0 : undefined}
          className={cn(
            "group/row data-[active=true]:bg-accent/60 data-popup-open:bg-muted",
            onRowClick &&
              "cursor-pointer hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          )}
        />
      }
    >
      {row.getVisibleCells().map((cell) => (
        <TableCell
          key={cell.id}
          {...pinnedProps(cell.column)}
          className={cn(
            cell.column.getIsPinned() &&
              (onRowClick ? PINNED_CLICKABLE_CELL : PINNED_CELL),
            cell.column.columnDef.meta?.cellClassName
          )}
        >
          {flexRender(cell.column.columnDef.cell, cell.getContext())}
        </TableCell>
      ))}
    </RowContextMenu>
  );

  const renderCardItem = (row: Row<DataTableFeatures, TData>) => (
    <RowContextMenu
      menu={rowMenu?.(row.original)}
      render={
        <div
          data-state={row.getIsSelected() ? "selected" : undefined}
          onClick={onRowClick ? handleRowClick(row.original) : undefined}
          onKeyDown={onRowClick ? handleRowKeyDown(row.original) : undefined}
          role={onRowClick ? "link" : undefined}
          tabIndex={onRowClick ? 0 : undefined}
          className={cn(
            "rounded-lg border bg-card p-4 data-[state=selected]:border-primary data-[state=selected]:ring-1 data-[state=selected]:ring-primary",
            onRowClick &&
              "cursor-pointer hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          )}
        />
      }
    >
      {bulkActions && row.getCanSelect() && (
        <div className="mb-3 flex items-center">
          <Checkbox
            checked={row.getIsSelected()}
            onCheckedChange={(value) => row.toggleSelected(value === true)}
            aria-label={t("selectRow")}
          />
        </div>
      )}
      {renderCard?.(row.original)}
    </RowContextMenu>
  );

  // Virtualised table rows sit between two spacer rows that stand in for the
  // rows above and below the rendered window, so the table keeps its real
  // scroll height (and the sticky header its place) with only ~a screen of
  // rows in the DOM. Item offsets count from the scroller's top, so the
  // scroll margin (the content above the list) comes off them.
  const virtualRows = virtualize ? rowVirtualizer.getVirtualItems() : null;
  const lastVirtualRow = virtualRows?.at(-1);
  const rowMargin = rowVirtualizer.options.scrollMargin;
  const padTop = virtualRows?.[0] ? virtualRows[0].start - rowMargin : 0;
  const padBottom = lastVirtualRow
    ? rowVirtualizer.getTotalSize() - (lastVirtualRow.end - rowMargin)
    : 0;
  const cardMargin = cardVirtualizer.options.scrollMargin;

  return (
    <div
      ref={rootRef}
      aria-busy={busy || undefined}
      className={cn("flex flex-col gap-3", fillHeight && "flex-1 min-h-0")}
    >
      {bulkActions && selectedIds.length > 0 && (
        <div className="shrink-0 flex items-center gap-2 justify-between rounded-md border bg-muted/40 px-3 py-2">
          <span className="text-sm font-medium">
            {t("selectedCount", { count: selectedIds.length })}
          </span>
          <div className="flex items-center gap-2">
            {bulkActions(selectedIds, clearSelection)}
            <Button variant="ghost" size="sm" onClick={clearSelection}>
              {t("clearSelection")}
            </Button>
          </div>
        </div>
      )}
      <div data-slot="table-toolbar" className={tableToolbarClass}>
        {toolbar}
        {filterColumn && (
          <Input
            placeholder={filterPlaceholder ?? t("searchPlaceholder")}
            value={searchText}
            onChange={(e) => {
              setSearchText(e.target.value);
              if (!isServer) commitSearch(e.target.value);
            }}
            // Grows into free space up to max-w-sm but gives way first, down
            // to its basis, before the toolbar wraps a row.
            className="max-w-sm min-w-40 flex-1 basis-48"
          />
        )}
        {facets?.map((facet) => {
          const selected = columnFilters.find(
            (f) => f.id === facet.columnId
          )?.value;
          return (
            <FacetedFilter
              key={facet.columnId}
              title={facet.title}
              selected={Array.isArray(selected) ? selected : []}
              options={facet.options.map((o) => ({
                ...o,
                count: isServer
                  ? undefined
                  : (facetCounts[facet.columnId]?.get(o.value) ?? 0),
              }))}
              onChange={(values) =>
                table
                  .getColumn(facet.columnId)
                  ?.setFilterValue(values.length > 0 ? values : undefined)
              }
            />
          );
        })}
        {facets?.length && anyFilterOn ? (
          <Button variant="ghost" onClick={() => setColumnFilters([])}>
            {t("reset")}
          </Button>
        ) : null}
        {matchingCount != null && (
        <span
          data-slot="table-count"
          className={cn(
            "whitespace-nowrap text-sm text-muted-foreground tabular-nums",
            !countAtStart && "ms-auto"
          )}
        >
          {countLabel(matchingCount)}
        </span>
        )}
        <div
          className={cn(
            "flex items-center gap-2",
            countAtStart && "ms-auto"
          )}
        >
        {hasHideableColumns && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="outline"
                  className={cn(hasCardLayout && "hidden md:@lg/page:flex")}
                />
              }
            >
              {/* Column visibility only applies to the table layout; on the
                  card layout (narrow screens) there are no columns to toggle,
                  so the control is hidden there via CSS. */}
              <Columns3 className="size-4" />
              {t("columns")}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {table
                .getAllColumns()
                .filter((column) => column.getCanHide())
                .map((column) => (
                  <DropdownMenuCheckboxItem
                    key={column.id}
                    checked={column.getIsVisible()}
                    onCheckedChange={(value) =>
                      column.toggleVisibility(!!value)
                    }
                  >
                    {column.columnDef.meta?.label ?? column.id}
                  </DropdownMenuCheckboxItem>
                ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
          {toolbarEnd}
        </div>
      </div>
      {hasCardLayout && (
        <div
          ref={setCardScrollElement}
          className={cn(
            "flex flex-col gap-3 md:@lg/page:hidden transition-opacity",
            fillHeight && "flex-1 min-h-0 overflow-y-auto",
            busy && "opacity-60"
          )}
        >
          {!hasRows ? (
            <div className="rounded-md border">{emptyContent}</div>
          ) : virtualize ? (
            <div
              ref={setCardListElement}
              data-card-list=""
              className="relative w-full shrink-0"
              style={{ height: cardVirtualizer.getTotalSize() }}
            >
              {cardVirtualizer.getVirtualItems().map((item) => {
                const row = rows[item.index];
                if (!row) return null;
                return (
                  <div
                    key={row.id}
                    ref={cardVirtualizer.measureElement}
                    data-index={item.index}
                    className="absolute inset-x-0 top-0"
                    style={{
                      transform: `translateY(${item.start - cardMargin}px)`,
                    }}
                  >
                    {renderCardItem(row)}
                  </div>
                );
              })}
            </div>
          ) : (
            rows.map((row) => (
              <React.Fragment key={row.id}>{renderCardItem(row)}</React.Fragment>
            ))
          )}
          {loadingMore && (
            <Skeleton aria-hidden className="h-28 w-full shrink-0 rounded-lg" />
          )}
          {loadFailed && (
            <div className="rounded-md border">
              <LoadMoreError onRetry={retryLoad} />
            </div>
          )}
          {watchForMore && (
            <div ref={cardSentinel} aria-hidden className="h-px shrink-0" />
          )}
        </div>
      )}
      <div
        className={cn(
          "rounded-md border transition-opacity",
          busy && "opacity-60",
          hasCardLayout && "hidden md:@lg/page:block",
          // A defined surface so the sticky header (bg-card) reads seamlessly
          // with the rows scrolling under it, whether the table sits on the
          // page background or inside a Card. Without one the table shows the
          // page background. Pinned cells paint this surface (see PINNED_CELL).
          fillHeight
            ? "bg-card [--table-surface:var(--color-card)]"
            : "[--table-surface:var(--color-background)]",
          fillHeight &&
            (hasCardLayout
              ? "md:@lg/page:flex md:@lg/page:flex-col md:@lg/page:max-h-full md:@lg/page:min-h-0 overflow-hidden"
              : "flex flex-col max-h-full min-h-0 overflow-hidden")
        )}
      >
        <Table
          aria-label={label}
          // The real size of the list (header row included), so a screen
          // reader can say "row 120 of 467" while only a window is rendered.
          aria-rowcount={ariaRowCount}
          className={cn(
            dense && "[&_td]:h-9 [&_td]:py-1 [&_th]:h-8",
            tableClassName
          )}
          containerRef={setScrollElement}
          containerClassName={cn(fillHeight && "flex-1 min-h-0")}
        >
          <TableHeader
            className={cn(
              // Single-<table> layout: pinning the header while the body
              // scrolls needs `sticky` (no pure-overflow equivalent inside one
              // table). bg + bottom border on the cells so rows scroll cleanly
              // underneath. The page header and toolbar stay visible via
              // flex/overflow, not sticky.
              fillHeight &&
                "sticky top-0 z-10 [&_th]:bg-card [&_th]:border-b"
            )}
          >
            {headerGroups.map((headerGroup, groupIndex) => (
              <TableRow key={headerGroup.id} aria-rowindex={groupIndex + 1}>
                {headerGroup.headers.map((header) => (
                  <TableHead
                    key={header.id}
                    {...pinnedProps(header.column)}
                    className={cn(
                      header.column.getIsPinned() && PINNED_HEAD,
                      header.column.columnDef.meta?.headClassName
                    )}
                    aria-sort={
                      header.column.getCanSort()
                        ? header.column.getIsSorted() === "asc"
                          ? "ascending"
                          : header.column.getIsSorted() === "desc"
                            ? "descending"
                            : "none"
                        : undefined
                    }
                  >
                    {header.isPlaceholder
                      ? null
                      : flexRender(
                          header.column.columnDef.header,
                          header.getContext()
                        )}
                  </TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody ref={setBodyElement}>
            {!hasRows ? (
              <TableRow aria-rowindex={headerGroups.length + 1}>
                <TableCell colSpan={visibleColumnCount} className="p-0">
                  {emptyContent}
                </TableCell>
              </TableRow>
            ) : virtualRows ? (
              <>
                {padTop > 0 && (
                  <SpacerRow height={padTop} colSpan={visibleColumnCount} />
                )}
                {virtualRows.map((item) => {
                  const row = rows[item.index];
                  return row ? renderTableRow(row, item.index) : null;
                })}
                {padBottom > 0 && (
                  <SpacerRow height={padBottom} colSpan={visibleColumnCount} />
                )}
              </>
            ) : (
              rows.map((row, index) => renderTableRow(row, index))
            )}
            {loadingMore &&
              Array.from({ length: LOADING_ROWS }, (_, i) => (
                <TableRow
                  // biome-ignore lint/suspicious/noArrayIndexKey: fixed placeholder rows
                  key={`loading-${i}`}
                  data-loading-row=""
                  aria-hidden
                >
                  {Array.from({ length: visibleColumnCount }, (_, c) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: fixed placeholder cells
                    <TableCell key={c}>
                      <Skeleton className="h-4 w-full max-w-40" />
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            {loadFailed && (
              <TableRow>
                <TableCell colSpan={visibleColumnCount} className="p-0">
                  <LoadMoreError onRetry={retryLoad} />
                </TableCell>
              </TableRow>
            )}
            {watchForMore && (
              <tr ref={tableSentinel} aria-hidden>
                <td colSpan={visibleColumnCount} className="h-px p-0" />
              </tr>
            )}
          </TableBody>
        </Table>
      </div>
      {isServer && (
        <div role="status" aria-live="polite" className="sr-only">
          {loadingMore
            ? t("loadingMore")
            : loadFailed
              ? t("loadMoreFailed")
              : ""}
        </div>
      )}
    </div>
  );
}

const noSubscription = () => () => {};
const findPageScroller = () => document.getElementById(PAGE_SCROLLER_ID);
const noPageScroller = () => null;

/**
 * The app shell's page scroller, or `null` outside the shell (public pages,
 * tests). Read during render, so a long table mounted inside the shell is
 * virtualized from its first render rather than mounting every row once;
 * React re-checks it after the commit, which covers a table rendered in the
 * same commit as the shell itself.
 */
function usePageScroller(): HTMLElement | null {
  return React.useSyncExternalStore(
    noSubscription,
    findPageScroller,
    noPageScroller
  );
}

/**
 * Whether `el` scrolls with `scroller`: it sits inside it and no scroll box
 * (`overflow-y: auto | scroll`) comes between them. On the first commit the
 * list has no rows yet, so `el` is briefly given the list's expected height
 * (`expectedHeight`, measured before paint): a box of bounded height then
 * overflows and counts, while one that grows with its content (an
 * `overflow-x-auto` wrapper, whose overflow-y also computes to `auto`) grows
 * with it and does not. With no layout (happy-dom: `clientHeight` 0) every
 * such box counts.
 */
function scrollsWith(
  el: HTMLElement,
  scroller: HTMLElement,
  expectedHeight: number
): boolean {
  if (!scroller.contains(el)) return false;
  const minHeight = el.style.minHeight;
  el.style.minHeight = `${expectedHeight}px`;
  try {
    for (
      let node = el.parentElement;
      node && node !== scroller;
      node = node.parentElement
    ) {
      const { overflowY } = getComputedStyle(node);
      if (overflowY !== "auto" && overflowY !== "scroll") continue;
      if (node.clientHeight > 0 && node.scrollHeight <= node.clientHeight) {
        continue;
      }
      return false;
    }
    return true;
  } finally {
    el.style.minHeight = minHeight;
  }
}

/**
 * How far `target` sits below the top of `scroller`'s content: a
 * virtualizer's `scrollMargin`. Re-measured whenever the scroller or anything
 * in it changes size (a banner above the table, a wrapped toolbar), a child
 * comes or goes, and on window resize. 0 while either is unset.
 */
function useOffsetIn(
  scroller: HTMLElement | null,
  target: HTMLElement | null
): number {
  const [offset, setOffset] = React.useState(0);
  React.useLayoutEffect(() => {
    if (!scroller || !target) return;
    const measure = () => {
      const next = Math.round(
        target.getBoundingClientRect().top -
          scroller.getBoundingClientRect().top -
          scroller.clientTop +
          scroller.scrollTop
      );
      setOffset((prev) => (prev === next ? prev : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    const observeContent = () => {
      observer.observe(scroller);
      for (const child of scroller.children) observer.observe(child);
    };
    observeContent();
    // A banner mounting above the table is a new child, not a resized one.
    const children = new MutationObserver(() => {
      observeContent();
      measure();
    });
    children.observe(scroller, { childList: true });
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      children.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [scroller, target]);
  return offset;
}

/** Stands in for the virtualised rows above or below the rendered window. */
function SpacerRow({ height, colSpan }: { height: number; colSpan: number }) {
  return (
    <tr aria-hidden>
      <td colSpan={colSpan} className="p-0 border-0" style={{ height }} />
    </tr>
  );
}

/** Shown after the last loaded row when the next page failed to load. */
function LoadMoreError({ onRetry }: { onRetry: () => void }) {
  const t = useTranslations("dataTable");
  return (
    <div className="flex items-center justify-center gap-3 px-4 py-3 text-sm text-muted-foreground">
      <span>{t("loadMoreFailed")}</span>
      <Button variant="outline" size="sm" onClick={onRetry}>
        {t("retry")}
      </Button>
    </div>
  );
}

declare module "@tanstack/react-table" {
  // biome-ignore lint/correctness/noUnusedVariables: Module augmentation requires every type parameter even when unused
  interface ColumnMeta<TFeatures, TData, TValue> {
    headClassName?: string;
    cellClassName?: string;
    /**
     * Localized label for the column-visibility menu. Falls back to the raw
     * `column.id` when unset — always set it on hideable columns so the menu
     * stays translated instead of leaking internal ids.
     */
    label?: string;
    /**
     * Show the column only from this page width (`xl` = 64rem, `2xl` = 80rem: a
     * window of that Tailwind breakpoint less the open sidebar) unless the user
     * turned it on or off in the columns menu. Decided in the column
     * visibility, not with CSS, so every colspan and the fixed layout see the
     * columns that are really there.
     */
    showFrom?: "xl" | "2xl";
  }
}

/**
 * Sortable column header button. Unlike a static sort icon, the trailing glyph
 * reflects the live sort state — ascending, descending, or unsorted — so the
 * direction is visible, not just announced via `aria-sort`. Use in a column's
 * `header` render: `header: ({ column }) => <DataTableColumnHeader column={column} title={t("colName")} />`.
 * `icon` replaces the printed title for a narrow icon-only column; the title
 * stays as its accessible name and tooltip.
 */
export function DataTableColumnHeader<TData extends RowData, TValue>({
  column,
  title,
  icon,
}: {
  column: DataTableColumn<TData, TValue>;
  title: string;
  icon?: React.ReactNode;
}) {
  if (!column.getCanSort()) {
    return icon ? (
      <span role="img" aria-label={title} title={title}>
        {icon}
      </span>
    ) : (
      <span>{title}</span>
    );
  }
  const sorted = column.getIsSorted();
  const Icon =
    sorted === "asc" ? ArrowUp : sorted === "desc" ? ArrowDown : ChevronsUpDown;
  return (
    <Button
      variant="ghost"
      size="sm"
      // max-w: in a table-fixed table a long (translated) title truncates
      // inside its column instead of spilling; +0.75rem undoes -ms-3.
      className="-ms-3 h-8 max-w-[calc(100%+0.75rem)] data-[sorted=true]:text-foreground"
      data-sorted={sorted !== false}
      aria-label={icon ? title : undefined}
      title={icon ? title : undefined}
      onClick={() => column.toggleSorting(column.getIsSorted() === "asc")}
    >
      {icon ?? <span className="truncate">{title}</span>}
      <Icon className={cn("size-3.5", sorted === false && "opacity-50")} />
    </Button>
  );
}

/** `null` = the URL says nothing about sorting, so a default may apply. */
function readSortingFromParams(
  params: URLSearchParams,
  urlKey: string | undefined
): SortingState | null {
  if (!urlKey) return null;
  const id = params.get(`${urlKey}_s`);
  if (!id) return null;
  const desc = params.get(`${urlKey}_d`) === "desc";
  return [{ id, desc }];
}

function readFiltersFromParams(
  params: URLSearchParams,
  urlKey: string | undefined,
  filterColumn: string | undefined,
  facetIds: string[]
): ColumnFiltersState {
  if (!urlKey) return [];
  const filters: ColumnFiltersState = [];
  const q = filterColumn ? params.get(`${urlKey}_q`) : null;
  if (filterColumn && q) filters.push({ id: filterColumn, value: q });
  for (const id of facetIds) {
    const values = parseFacetParam(params.get(`${urlKey}_f_${id}`));
    if (values.length > 0) filters.push({ id, value: values });
  }
  return filters;
}

/** Value equality for the small, JSON-safe table state objects. */
function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function writeParam(
  params: URLSearchParams,
  key: string,
  value: string
): void {
  if (value === "") {
    params.delete(key);
  } else {
    params.set(key, value);
  }
}
