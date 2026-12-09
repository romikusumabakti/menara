import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import type { SortingState } from "@tanstack/react-table";
import {
  Copy,
  KeyRound,
  Plus,
  RefreshCw,
  RotateCw,
  Scissors,
  Trash,
  Undo2,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import {
  DataTable,
  type DataTableColumnDef,
  DataTableColumnHeader,
} from "@/components/ui/data-table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { RowActions } from "@/components/ui/row-actions";
import { Skeleton } from "@/components/ui/skeleton";
import type { DbColumn, DbObject } from "@/lib/db-client/catalog";
import { CELL_LIMIT, RESULT_ROWS } from "@/lib/db-client/limits";
import type {
  TableCursor,
  TableFilter,
  TableSort,
} from "@/lib/db-client/table-read";
import { isBytesCell, type WireCell } from "@/lib/db-client/wire";
import type { DatabaseType } from "@/lib/services";
import { cn } from "@/lib/utils";
import { ApiError } from "@/web/api/client";
import { applyDbEdits, readDbTable } from "@/web/api/db-client";
import { DataFilters } from "./data-filters";
import {
  copyText,
  emptyStaged,
  paramText,
  type ReviewedEdit,
  reviewEdits,
  rowKey,
  type Staged,
  type StagedValue,
  stagedCount,
  stagedEdits,
} from "./data-staging";
import { DbClientAlert } from "./db-client-alert";
import { SqlConfirmDialog } from "./sql-confirm-dialog";
import { failureOf, useDbClientErrorText } from "./use-db-client-error-text";

// One table or view in the Data tab (spec Goals 6-7): the rows a page at a
// time from readTableFor (keyset by the primary key, else by offset with a
// note), sorted and filtered on the server, and — for a table with a
// primary key on a session that may change data — grid editing: changes
// are staged here, "Review changes" shows the statements the server will
// run (built by lib/db-client/edits, as the server builds them), Apply runs
// them in a transaction that stays open, and the Data tab's banner ends it.
// Cells are shown as sent: dates and times as the engine's text, binary as
// hex (read-only), a cell cut at 64 KiB marked and read-only (editing it
// would save the cut value).

const CELL_LIMIT_KIB = CELL_LIMIT / 1024;

type Target = { environmentId: string; database: string };

export const dbTableKey = (target: Target) =>
  ["db-client", "table", target.environmentId, target.database] as const;

type GridRow = {
  id: string;
  isNew: boolean;
  cells: WireCell[];
  cut: ReadonlySet<number>;
  // Null: the row can't be addressed by its key (not editable).
  key: Record<string, WireCell> | null;
};

type Editing = { rowId: string; column: number } | null;

// The staged changes and the open editor live in a small store, not in
// React state of the grid: each cell reads only its own slice
// (useSyncExternalStore with a primitive selector), so a staged edit
// re-renders the cells it touches, not every visible cell.
type GridSnapshot = { staged: Staged; editing: Editing };

type GridStore = {
  get: () => GridSnapshot;
  update: (next: (prev: GridSnapshot) => GridSnapshot) => void;
  subscribe: (listener: () => void) => () => void;
};

function createGridStore(): GridStore {
  let snapshot: GridSnapshot = { staged: emptyStaged(), editing: null };
  const listeners = new Set<() => void>();
  return {
    get: () => snapshot,
    update: (next) => {
      snapshot = next(snapshot);
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function useGridSelector<T>(
  store: GridStore,
  select: (s: GridSnapshot) => T
): T {
  return React.useSyncExternalStore(
    store.subscribe,
    () => select(store.get()),
    () => select(store.get())
  );
}

const NOT_STAGED = Symbol("not staged");

type GridState = {
  columns: DbColumn[];
  primaryKey: string[];
  editable: boolean;
  store: GridStore;
  startEdit: (row: GridRow, column: number) => void;
  stopEdit: () => void;
  setValue: (row: GridRow, column: number, value: StagedValue) => void;
  toggleDelete: (row: GridRow) => void;
  removeInsert: (id: string) => void;
};

const GridContext = React.createContext<GridState | null>(null);

function useGrid(): GridState {
  const grid = React.useContext(GridContext);
  if (!grid) throw new Error("useGrid outside the Data grid");
  return grid;
}

async function copy(text: string, done: () => void) {
  try {
    await navigator.clipboard.writeText(text);
    done();
  } catch {
    // No clipboard permission: nothing to report beyond the missing toast.
  }
}

export function DataGrid({
  target,
  engine,
  schema,
  object,
  canChange,
  transactionOpen,
  onStagedChange,
}: {
  target: Target;
  engine: DatabaseType;
  schema: string;
  object: DbObject;
  // The session may change data (full or data access).
  canChange: boolean;
  // A transaction is open on the session (an earlier Apply not committed).
  transactionOpen: boolean;
  onStagedChange: (count: number) => void;
}) {
  const t = useTranslations("databases.data");
  const errorText = useDbClientErrorText();
  const queryClient = useQueryClient();
  const [sorting, setSorting] = React.useState<SortingState>([]);
  const [filters, setFilters] = React.useState<TableFilter[]>([]);
  const sort = React.useMemo<TableSort[]>(
    () => sorting.map((s) => ({ column: s.id, dir: s.desc ? "desc" : "asc" })),
    [sorting]
  );

  const pages = useInfiniteQuery({
    queryKey: [...dbTableKey(target), schema, object.name, sort, filters],
    queryFn: ({ pageParam }) =>
      readDbTable(target, {
        schema,
        table: object.name,
        sort,
        filters,
        ...(pageParam ? { after: pageParam } : {}),
      }),
    initialPageParam: null as TableCursor | null,
    getNextPageParam: (last) => (last.next ?? null) as TableCursor | null,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });

  const first = pages.data?.pages[0];
  const columns = first?.columns ?? null;
  const primaryKey = first?.primaryKey ?? [];
  const editable =
    canChange && object.type === "table" && primaryKey.length > 0;

  const [store] = React.useState(createGridStore);
  const staged = useGridSelector(store, (s) => s.staged);
  const setStaged = React.useCallback(
    (next: Staged | ((prev: Staged) => Staged)) =>
      store.update((prev) => ({
        ...prev,
        staged: typeof next === "function" ? next(prev.staged) : next,
      })),
    [store]
  );
  const setEditing = React.useCallback(
    (editing: Editing) => store.update((prev) => ({ ...prev, editing })),
    [store]
  );
  const count = stagedCount(staged);
  const reportStaged = React.useEffectEvent((n: number) => onStagedChange(n));
  React.useEffect(() => {
    reportStaged(count);
  }, [count]);

  const rows = React.useMemo<GridRow[]>(() => {
    if (!columns) return [];
    const seen = new Set<string>();
    const out: GridRow[] = staged.inserts.map((insert) => ({
      id: insert.id,
      isNew: true,
      cells: columns.map(() => null),
      cut: new Set<number>(),
      key: null,
    }));
    for (const [p, page] of (pages.data?.pages ?? []).entries()) {
      const cutByRow = new Map<number, Set<number>>();
      for (const [r, c] of page.truncatedCells) {
        cutByRow.set(r, (cutByRow.get(r) ?? new Set()).add(c));
      }
      for (const [r, cells] of page.rows.entries()) {
        const cut = cutByRow.get(r) ?? new Set<number>();
        const key = rowKey(columns, primaryKey, cells, cut);
        const id = key
          ? JSON.stringify(primaryKey.map((c) => key[c]))
          : `${p}:${r}`;
        // Offset paging can repeat a row that moved between pages.
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({ id, isNew: false, cells, cut, key });
      }
    }
    return out;
  }, [columns, primaryKey, pages.data, staged.inserts]);
  const loaded = rows.length - staged.inserts.length;
  // The client keeps at most RESULT_ROWS rows, as a SQL result does.
  const capped = loaded >= RESULT_ROWS && pages.hasNextPage;

  const grid = React.useMemo<GridState>(
    () => ({
      columns: columns ?? [],
      primaryKey,
      editable,
      store,
      startEdit: (row, column) => setEditing({ rowId: row.id, column }),
      stopEdit: () => setEditing(null),
      setValue: (row, column, value) => {
        const name = (columns ?? [])[column]?.name;
        if (!name) return;
        setStaged((prev) => {
          if (row.isNew) {
            return {
              ...prev,
              inserts: prev.inserts.map((i) =>
                i.id === row.id
                  ? { ...i, values: { ...i.values, [name]: value } }
                  : i
              ),
            };
          }
          if (!row.key) return prev;
          const updates = new Map(prev.updates);
          const current = updates.get(row.id);
          const values = { ...current?.values, [name]: value };
          // Back to the value the row has: no change for that cell.
          const original = row.cells[column];
          if (
            (value === null && original === null) ||
            (value !== null &&
              original !== null &&
              copyText(original) === value)
          ) {
            delete values[name];
          }
          if (Object.keys(values).length === 0) updates.delete(row.id);
          else updates.set(row.id, { key: row.key, values });
          return { ...prev, updates };
        });
      },
      toggleDelete: (row) => {
        const key = row.key;
        if (!key) return;
        setStaged((prev) => {
          const deletes = new Map(prev.deletes);
          if (deletes.has(row.id)) deletes.delete(row.id);
          else deletes.set(row.id, key);
          const updates = new Map(prev.updates);
          updates.delete(row.id);
          return { ...prev, deletes, updates };
        });
      },
      removeInsert: (id) =>
        setStaged((prev) => ({
          ...prev,
          inserts: prev.inserts.filter((i) => i.id !== id),
        })),
    }),
    [columns, primaryKey, editable, store, setStaged, setEditing]
  );

  const tableColumns = React.useMemo<DataTableColumnDef<GridRow>[]>(() => {
    if (!columns) return [];
    // The row actions come first: a wide table scrolls, they stay in reach.
    const defs: DataTableColumnDef<GridRow>[] = [
      {
        id: "__actions",
        enableSorting: false,
        enableHiding: false,
        header: () => <span className="sr-only">{t("rowActions")}</span>,
        cell: ({ row }) => <RowMenu row={row.original} />,
        meta: { headClassName: "w-20", cellClassName: "w-20" },
      },
    ];
    for (const [index, column] of columns.entries()) {
      defs.push({
        id: column.name,
        accessorFn: (row: GridRow) => row.cells[index],
        // The type is the header's tooltip (and read out after the name).
        header: ({ column: c }) => (
          <span
            data-slot="data-column-header"
            title={`${column.name}: ${column.type}`}
            className="flex min-w-0 items-center gap-1"
          >
            {primaryKey.includes(column.name) ? (
              <KeyRound
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden
              />
            ) : null}
            <DataTableColumnHeader column={c} title={column.name} />
            <span className="sr-only">{column.type}</span>
          </span>
        ),
        cell: ({ row }) => <DataCell row={row.original} column={index} />,
        meta: { cellClassName: "max-w-80" },
      });
    }
    return defs;
  }, [columns, primaryKey, t]);

  // --- Staging actions ------------------------------------------------------------

  const nextInsert = React.useRef(0);
  function addRow() {
    nextInsert.current += 1;
    setStaged((prev) => ({
      ...prev,
      inserts: [
        { id: `new:${nextInsert.current}`, values: {} },
        ...prev.inserts,
      ],
    }));
  }

  // --- Review and apply -----------------------------------------------------------

  const [reviewing, setReviewing] = React.useState<ReviewedEdit[] | null>(null);
  const [applying, setApplying] = React.useState(false);
  const [refusal, setRefusal] = React.useState<string | null>(null);
  const [confirm, setConfirm] = React.useState<
    { index: number; text: string }[] | null
  >(null);
  const pendingConfirm = React.useRef<ReviewedEdit[] | null>(null);
  const tableRef = { schema, name: object.name };

  function review() {
    if (!columns) return;
    setEditing(null);
    setReviewing(
      reviewEdits(engine, stagedEdits(staged, tableRef), {
        columns,
        primaryKey,
      })
    );
  }

  async function apply(reviewed: ReviewedEdit[], confirmDatabase?: string) {
    setApplying(true);
    setRefusal(null);
    // A failing statement rolls the whole transaction back, an earlier
    // Apply's uncommitted changes included.
    const earlier = transactionOpen;
    try {
      const result = await applyDbEdits(
        target,
        reviewed.map((r) => r.edit),
        confirmDatabase
      );
      const failed = result.results.find(
        (r): r is Extract<typeof r, { error: unknown }> => "error" in r
      );
      setReviewing(null);
      if (failed) {
        setRefusal(
          [
            t("applyFailed", { number: failed.index + 1 }),
            earlier ? t("applyFailedEarlier") : null,
            errorText(failed.error),
          ]
            .filter(Boolean)
            .join(" ")
        );
        if (earlier) {
          await queryClient.invalidateQueries({ queryKey: dbTableKey(target) });
        }
        return;
      }
      setStaged(emptyStaged());
      await queryClient.invalidateQueries({ queryKey: dbTableKey(target) });
    } catch (error) {
      const failure = failureOf(error);
      if (
        error instanceof ApiError &&
        failure.code === "dbClientConfirmRequired"
      ) {
        setReviewing(null);
        setConfirm(
          reviewed.flatMap((r, index) =>
            "built" in r ? [{ index, text: r.built.sql }] : []
          )
        );
        pendingConfirm.current = reviewed;
        return;
      }
      setReviewing(null);
      setRefusal(errorText(failure));
    } finally {
      setApplying(false);
    }
  }

  // --- Rendering ------------------------------------------------------------------

  if (pages.isPending) {
    return (
      <div className="flex flex-col gap-2">
        <Skeleton className="h-8 w-80" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  if (pages.isError && !pages.data) {
    return (
      <DbClientAlert>
        <p>{errorText(failureOf(pages.error))}</p>
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void pages.refetch()}
          >
            <RotateCw data-icon="inline-start" />
            {t("retry")}
          </Button>
        </div>
      </DbClientAlert>
    );
  }

  const paging = first?.paging ?? "offset";
  const notes = [
    paging === "offset"
      ? primaryKey.length === 0
        ? t("pagingOffsetNoKey")
        : t("pagingOffsetSorted")
      : null,
    !canChange
      ? t("readOnlyAccess")
      : object.type === "view"
        ? t("readOnlyView")
        : primaryKey.length === 0
          ? t("readOnlyNoKey")
          : null,
    capped ? t("capped", { max: RESULT_ROWS }) : null,
  ].filter((note): note is string => note !== null);

  return (
    <GridContext value={grid}>
      <div className="flex min-h-0 flex-1 flex-col gap-2">
        {notes.length > 0 ? (
          <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
            {notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        ) : null}
        {refusal ? (
          <DbClientAlert>
            <p>{refusal}</p>
          </DbClientAlert>
        ) : null}
        {pages.isFetchNextPageError || (pages.isError && pages.data) ? (
          <DbClientAlert>
            <p>{errorText(failureOf(pages.error))}</p>
          </DbClientAlert>
        ) : null}
        <div className="flex h-[32rem] min-h-0 shrink-0 flex-col">
          <DataTable
            columns={tableColumns}
            data={rows}
            dense
            fillHeight
            label={`${schema}.${object.name}`}
            emptyMessage={t("noRows")}
            getRowId={(row) => row.id}
            countLabel={(n) => t("loaded", { count: n })}
            sorting={sorting}
            onSortingChange={(next) => {
              setEditing(null);
              setSorting(next);
            }}
            isPending={pages.isRefetching}
            infinite={{
              total: null,
              hasNextPage: pages.hasNextPage && !capped,
              isFetchingNextPage: pages.isFetchingNextPage,
              isError: pages.isFetchNextPageError,
              fetchNextPage: () => {
                if (!capped) void pages.fetchNextPage();
              },
            }}
            toolbar={
              <>
                <DataFilters
                  columns={columns ?? []}
                  filters={filters}
                  onApply={(next) => {
                    setEditing(null);
                    setFilters(next);
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pages.isFetching}
                  onClick={() => void pages.refetch()}
                >
                  <RefreshCw data-icon="inline-start" />
                  {t("refresh")}
                </Button>
                <span className="text-sm text-muted-foreground tabular-nums">
                  {t("loaded", { count: loaded })}
                </span>
                {editable ? (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="ms-auto"
                      onClick={addRow}
                    >
                      <Plus data-icon="inline-start" />
                      {t("addRow")}
                    </Button>
                    {count > 0 ? (
                      <>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setEditing(null);
                            setStaged(emptyStaged());
                          }}
                        >
                          {t("discard")}
                        </Button>
                        <Button type="button" size="sm" onClick={review}>
                          {t("review", { count })}
                        </Button>
                      </>
                    ) : null}
                  </>
                ) : null}
              </>
            }
          />
        </div>
      </div>

      <ReviewDialog
        database={target.database}
        reviewed={reviewing}
        applying={applying}
        onCancel={() => setReviewing(null)}
        onApply={() => reviewing && void apply(reviewing)}
      />
      <SqlConfirmDialog
        database={target.database}
        statements={confirm}
        description={t("confirmApplyDescription", {
          count: confirm?.length ?? 0,
          database: target.database,
        })}
        confirmText={t("confirmApply")}
        onCancel={() => {
          setConfirm(null);
          pendingConfirm.current = null;
        }}
        onConfirm={(typed) => {
          const pending = pendingConfirm.current;
          setConfirm(null);
          pendingConfirm.current = null;
          if (pending) void apply(pending, typed);
        }}
      />
    </GridContext>
  );
}

/** The row's actions: delete (or keep, or drop a new row) and copy. */
const RowMenu = React.memo(function RowMenu({ row }: { row: GridRow }) {
  const t = useTranslations("databases.data");
  const grid = useGrid();
  const deleted = useGridSelector(grid.store, (s) =>
    s.staged.deletes.has(row.id)
  );
  const copied = () => toast.success(t("copied"));
  const copyRow = () => void copy(row.cells.map(copyText).join("\t"), copied);
  const copyJson = () =>
    void copy(
      JSON.stringify(
        Object.fromEntries(
          grid.columns.map((c, i) => [c.name, row.cells[i] ?? null])
        ),
        null,
        2
      ),
      copied
    );
  return (
    <RowActions
      label={t("rowActions")}
      primary={
        row.isNew
          ? {
              label: t("removeNewRow"),
              icon: Trash,
              onSelect: () => grid.removeInsert(row.id),
            }
          : grid.editable && row.key
            ? {
                label: deleted ? t("keepRow") : t("deleteRow"),
                icon: deleted ? Undo2 : Trash,
                onSelect: () => grid.toggleDelete(row),
              }
            : undefined
      }
      items={
        row.isNew
          ? []
          : [
              { label: t("copyRow"), icon: Copy, onSelect: copyRow },
              { label: t("copyRowJson"), icon: Copy, onSelect: copyJson },
            ]
      }
    />
  );
});

/** One cell: its value (or the staged one), and the inline editor. */
const DataCell = React.memo(function DataCell({
  row,
  column,
}: {
  row: GridRow;
  column: number;
}) {
  const t = useTranslations("databases.data");
  const grid = useGrid();
  const meta = grid.columns[column];
  const name = meta?.name ?? "";
  const original = row.cells[column] ?? null;
  const deleted = useGridSelector(grid.store, (s) =>
    s.staged.deletes.has(row.id)
  );
  const staged = useGridSelector(grid.store, (s) => {
    const values = row.isNew
      ? s.staged.inserts.find((i) => i.id === row.id)?.values
      : s.staged.updates.get(row.id)?.values;
    return values && Object.hasOwn(values, name)
      ? (values[name] ?? null)
      : NOT_STAGED;
  });
  const editingThis = useGridSelector(
    grid.store,
    (s) => s.editing?.rowId === row.id && s.editing.column === column
  );
  const isStaged = staged !== NOT_STAGED;
  const shown: WireCell = staged === NOT_STAGED ? original : staged;
  const cut = row.cut.has(column);
  const binary = isBytesCell(original);
  const keyColumn = grid.primaryKey.includes(name);
  // Existing rows keep their key (change it in SQL); binary and cut values
  // can't round-trip through a text field.
  const editable =
    grid.editable &&
    !deleted &&
    (row.isNew || (row.key !== null && !keyColumn && !binary && !cut));

  if (editingThis && meta) {
    return (
      <CellEditor
        label={t("editLabel", { column: name })}
        initial={shown === null ? "" : String(shown)}
        nullable={meta.nullable}
        onDone={(value) => {
          if (value !== undefined) grid.setValue(row, column, value);
          grid.stopEdit();
        }}
      />
    );
  }

  const title = cut
    ? t("cellCut", { kib: CELL_LIMIT_KIB })
    : binary
      ? t("binaryReadOnly")
      : editable
        ? t("editValue")
        : undefined;
  return (
    // A button: focusable for copy (Ctrl/Cmd+C) and edit (Enter, F2,
    // double-click); a single click only focuses it.
    <button
      type="button"
      data-slot="data-cell"
      data-staged={isStaged || undefined}
      data-deleted={deleted || undefined}
      title={title}
      className={cn(
        "-mx-1 flex w-full min-w-0 items-center gap-1 rounded-sm px-1 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring",
        "data-staged:bg-primary/10 data-deleted:text-muted-foreground data-deleted:line-through",
        editable && "cursor-text"
      )}
      onDoubleClick={() => editable && grid.startEdit(row, column)}
      onKeyDown={(event) => {
        if ((event.key === "Enter" || event.key === "F2") && editable) {
          event.preventDefault();
          grid.startEdit(row, column);
        } else if (
          event.key.toLowerCase() === "c" &&
          (event.ctrlKey || event.metaKey) &&
          window.getSelection()?.toString() === ""
        ) {
          event.preventDefault();
          // A cut cell copies what was loaded, and says so.
          void copy(copyText(shown), () =>
            cut && !isStaged
              ? toast.warning(t("copiedCut", { kib: CELL_LIMIT_KIB }))
              : toast.success(t("copied"))
          );
        }
      }}
    >
      <CellValue cell={shown} isNewDefault={row.isNew && !isStaged} />
      {cut ? (
        <Scissors
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-label={t("cellCut", { kib: CELL_LIMIT_KIB })}
        />
      ) : null}
    </button>
  );
});

function CellValue({
  cell,
  isNewDefault,
}: {
  cell: WireCell;
  isNewDefault: boolean;
}) {
  const t = useTranslations("databases.data");
  if (isNewDefault) {
    return <span className="italic text-muted-foreground">{t("default")}</span>;
  }
  if (cell === null) {
    return <span className="italic text-muted-foreground">{t("null")}</span>;
  }
  if (isBytesCell(cell)) {
    return (
      <span className="truncate font-mono text-xs">
        0x{cell.bytes.slice(0, 32)}
        {cell.bytes.length > 32 ? "…" : ""}{" "}
        <span className="text-muted-foreground">
          ({t("bytes", { size: cell.bytes.length / 2 })})
        </span>
      </span>
    );
  }
  return <span className="truncate">{String(cell)}</span>;
}

/**
 * The inline editor: Enter or leaving the field keeps the text, Escape
 * cancels, "NULL" sets the column to NULL (nullable columns).
 */
function CellEditor({
  label,
  initial,
  nullable,
  onDone,
}: {
  label: string;
  initial: string;
  nullable: boolean;
  // undefined: canceled.
  onDone: (value: StagedValue | undefined) => void;
}) {
  const t = useTranslations("databases.data");
  const [value, setValue] = React.useState(initial);
  const finished = React.useRef(false);
  const finish = (next: StagedValue | undefined) => {
    if (finished.current) return;
    finished.current = true;
    onDone(next);
  };
  return (
    <div className="flex min-w-0 items-center gap-1">
      <Input
        aria-label={label}
        autoFocus
        className="h-7 min-w-32"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onBlur={(event) => {
          // Moving to the NULL button isn't leaving the editor.
          if (
            event.relatedTarget instanceof HTMLElement &&
            event.relatedTarget.dataset.cellNull
          ) {
            return;
          }
          finish(value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            finish(value);
          } else if (event.key === "Escape") {
            event.preventDefault();
            finish(undefined);
          }
        }}
      />
      {nullable ? (
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-cell-null="true"
          onClick={() => finish(null)}
        >
          {t("setNull")}
        </Button>
      ) : null}
    </div>
  );
}

/** "Review changes": the statements and their parameters, then Apply. */
function ReviewDialog({
  database,
  reviewed,
  applying,
  onCancel,
  onApply,
}: {
  database: string;
  reviewed: ReviewedEdit[] | null;
  applying: boolean;
  onCancel: () => void;
  onApply: () => void;
}) {
  const t = useTranslations("databases.data");
  const tCommon = useTranslations("common");
  const tErrors = useTranslations("actionErrors");
  const problems = (reviewed ?? []).some((r) => "problem" in r);
  return (
    <Dialog
      open={reviewed !== null}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("reviewTitle")}</DialogTitle>
          <DialogDescription>
            {t("reviewDescription", { database })}
          </DialogDescription>
        </DialogHeader>
        <ol className="flex max-h-96 flex-col gap-3 overflow-y-auto text-sm">
          {(reviewed ?? []).map((r, index) => (
            <li key={index} className="flex flex-col gap-1">
              {"built" in r ? (
                <>
                  <pre
                    data-slot="review-sql"
                    className="overflow-auto rounded-md bg-muted px-2.5 py-1.5 font-mono text-xs whitespace-pre-wrap break-all"
                  >
                    {r.built.sql}
                  </pre>
                  {r.built.params.length > 0 ? (
                    <p className="font-mono text-xs text-muted-foreground break-all">
                      <span className="font-sans">{t("parameters")}: </span>
                      {r.built.params
                        .map((p, i) => `${i + 1} = ${paramText(p)}`)
                        .join(", ")}
                    </p>
                  ) : null}
                </>
              ) : (
                <DbClientAlert>
                  <p>
                    {tErrors("dbClientInvalidEdit", {
                      table: `${r.edit.table.schema}.${r.edit.table.name}`,
                      reason: r.problem.reason,
                      column: r.problem.column ?? "",
                    })}
                  </p>
                </DbClientAlert>
              )}
            </li>
          ))}
        </ol>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel}>
            {tCommon("cancel")}
          </Button>
          <Button
            type="button"
            disabled={problems || applying}
            onClick={onApply}
          >
            {t("apply")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
