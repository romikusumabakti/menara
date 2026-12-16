import { CircleExclamationPoint, Scissors } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { Badge } from "@/components/ui/badge";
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
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useMediaQuery } from "@/hooks/use-media-query";
import { CELL_LIMIT, RESULT_ROWS } from "@/lib/db-client/limits";
import { isBytesCell, type WireCell } from "@/lib/db-client/wire";
import type { DatabaseType } from "@/lib/services";
import {
  type DbRun,
  type DbRunResult,
  fetchMoreDbRows,
} from "@/web/api/db-client";
import { CellValue, ColumnHeaderLabel } from "./cell-value";
import { DbClientAlert } from "./db-client-alert";
import { unitCount } from "./sql-script";
import {
  type DbClientFailure,
  failureOf,
  useDbClientErrorText,
} from "./use-db-client-error-text";

// The results of a run (spec Goal 5): one tab per statement (a batch on SQL
// Server), with the column types, the row count, the duration and the rows
// affected; the first 1,000 rows come with the run and "Load more" reads
// the session's kept rows (up to 50,000). Cells are shown as the engine
// sent them: dates and times are the engine's text (never reformatted),
// binary is hex, and a cell cut at 64 KiB says so — the full value never
// left the server, so "show" shows the kept 64 KiB, labeled as such.

const CELL_LIMIT_KIB = CELL_LIMIT / 1024;

type Target = { environmentId: string; database: string };
type OkResult = Exclude<DbRunResult, { error: unknown }>;
type ErrorResult = Extract<DbRunResult, { error: unknown }>;
type Row = { index: number; cells: WireCell[] };

export function cellText(cell: WireCell): string {
  if (cell === null) return "NULL";
  if (isBytesCell(cell)) return `0x${cell.bytes}`;
  return String(cell);
}

export function SqlResults({
  target,
  script,
  run,
  login,
  engine,
}: {
  target: Target;
  script: string;
  run: DbRun;
  login: "full" | "data" | "read";
  engine: DatabaseType;
}) {
  const t = useTranslations("databases.sql");
  const results = run.results;
  // The failed statement's tab opens first: that is what the user looks for.
  const failed = results.findIndex((r) => "error" in r);
  const [tab, setTab] = React.useState(String(Math.max(failed, 0)));
  // A run stops at the failed statement: did any come after it?
  const skipped = React.useMemo(
    () => failed >= 0 && failed < unitCount(engine, script) - 1,
    [failed, engine, script]
  );

  if (results.length === 0) {
    return <p className="text-sm text-muted-foreground">{t("noStatements")}</p>;
  }

  // One successful result needs no tab strip: show it directly. A failed
  // statement keeps its tab (the error marker and the "skipped" note).
  const only = results.length === 1 ? results[0] : undefined;
  if (only && !("error" in only)) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <ResultTable target={target} result={only} />
      </div>
    );
  }

  return (
    <Tabs
      value={tab}
      onValueChange={(next) => setTab(String(next))}
      className="flex min-h-0 flex-1 flex-col gap-2"
    >
      <TabsList className="max-w-full shrink-0 justify-start overflow-x-auto">
        {results.map((result, i) => (
          <TabsTrigger
            key={result.index}
            value={String(i)}
            className="flex-none"
            title={script.slice(result.start, result.end).slice(0, 500)}
          >
            {"error" in result ? (
              <CircleExclamationPoint className="size-4 text-destructive" />
            ) : null}
            {t("resultTab", { number: i + 1 })}
          </TabsTrigger>
        ))}
      </TabsList>
      {results.map((result, i) => (
        <TabsContent
          key={result.index}
          value={String(i)}
          className="flex min-h-0 flex-1 flex-col gap-2"
        >
          {"error" in result ? (
            <StatementError result={result} login={login} skipped={skipped} />
          ) : (
            <ResultTable target={target} result={result} />
          )}
        </TabsContent>
      ))}
    </Tabs>
  );
}

function StatementError({
  result,
  login,
  skipped,
}: {
  result: ErrorResult;
  login: "full" | "data" | "read";
  skipped: boolean;
}) {
  const t = useTranslations("databases.sql");
  const errorText = useDbClientErrorText();
  const failure = result.error as DbClientFailure;
  const denied = failure.code === "dbClientPermissionDenied";
  return (
    <DbClientAlert>
      <p>{errorText(failure)}</p>
      {denied && login === "data" ? <p>{t("dataOnly")}</p> : null}
      {denied && login === "read" ? <p>{t("readOnlyRefused")}</p> : null}
      {skipped ? (
        <p className="text-muted-foreground">{t("runStopped")}</p>
      ) : null}
    </DbClientAlert>
  );
}

function ResultTable({ target, result }: { target: Target; result: OkResult }) {
  const t = useTranslations("databases.sql");
  // The `md` breakpoint: from there the results fill the tab's height and
  // their rows scroll; below it the table keeps a fixed height.
  const bounded = useMediaQuery("(min-width: 48rem)");
  const errorText = useDbClientErrorText();
  const [rows, setRows] = React.useState<Row[]>(() =>
    (result.rows as WireCell[][]).map((cells, index) => ({ index, cells }))
  );
  const [cut, setCut] = React.useState<Set<string>>(
    () =>
      new Set(
        (result.truncatedCells as [number, number][]).map(
          ([r, c]) => `${r}:${c}`
        )
      )
  );
  const [cursorId, setCursorId] = React.useState(result.cursorId);
  const [loading, setLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [shown, setShown] = React.useState<{
    column: string;
    text: string;
  } | null>(null);

  async function loadMore() {
    if (!cursorId) return;
    setLoading(true);
    setLoadError(null);
    try {
      const page = await fetchMoreDbRows(target, cursorId);
      const offset = page.offset;
      setRows((current) => [
        ...current,
        ...(page.rows as WireCell[][]).map((cells, i) => ({
          index: offset + i,
          cells,
        })),
      ]);
      setCut((current) => {
        const next = new Set(current);
        for (const [r, c] of page.truncatedCells as [number, number][]) {
          next.add(`${offset + r}:${c}`);
        }
        return next;
      });
      setCursorId(page.cursorId);
    } catch (error) {
      setLoadError(errorText(failureOf(error)));
    } finally {
      setLoading(false);
    }
  }

  const columns = React.useMemo<DataTableColumnDef<Row>[]>(
    () =>
      result.columns.map((column, c) => ({
        id: `c${c}`,
        accessorFn: (row: Row) => row.cells[c],
        enableSorting: false,
        // Sorting stays off: the rows are a partial, server-kept result.
        header: ({ column: col }) => (
          <ColumnHeaderLabel name={column.name} type={column.type}>
            <DataTableColumnHeader column={col} title={column.name} />
          </ColumnHeaderLabel>
        ),
        cell: ({ row }: { row: { original: Row } }) => {
          const value = row.original.cells[c] ?? null;
          const text = cellText(value);
          const isCut = cut.has(`${row.original.index}:${c}`);
          return (
            <span className="flex items-center gap-1">
              <span
                className="flex min-w-0"
                title={
                  isBytesCell(value) || text.length > 80
                    ? text.slice(0, 2000)
                    : undefined
                }
              >
                <CellValue cell={value} />
              </span>
              {isCut ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-slot="db-cell-cut"
                  aria-label={t("cellCut", { kib: CELL_LIMIT_KIB })}
                  title={t("cellCut", { kib: CELL_LIMIT_KIB })}
                  onClick={() => setShown({ column: column.name, text })}
                >
                  <Scissors />
                </Button>
              ) : null}
            </span>
          );
        },
        meta: { cellClassName: "max-w-80" },
      })),
    [result.columns, cut, t]
  );

  const summary = [
    t("duration", { ms: result.durationMs }),
    ...(result.rowsAffected !== null
      ? [t("affected", { count: result.rowsAffected })]
      : []),
  ].join(" · ");

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {result.truncated ? (
        <p className="text-xs text-muted-foreground">
          {result.truncatedBy === "memory"
            ? t("truncatedMemory")
            : t("truncatedRows", { max: RESULT_ROWS })}
        </p>
      ) : null}
      {result.moreResultSets ? (
        <p className="text-xs text-muted-foreground">{t("moreResultSets")}</p>
      ) : null}
      {loadError ? (
        <p role="alert" className="text-xs text-destructive">
          {loadError}
        </p>
      ) : null}
      {result.columns.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <Badge variant="outline" className="me-2">
            {t(`kind.${result.kind}`)}
          </Badge>
          {summary}
        </p>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col max-md:h-96 max-md:flex-none">
          <DataTable
            columns={columns}
            data={rows}
            dense
            fillHeight={bounded}
            label={t("resultsLabel")}
            emptyMessage={t("noRows")}
            getRowId={(row) => String(row.index)}
            countLabel={(count) =>
              count < result.rowCount
                ? t("rowsOf", { shown: count, count: result.rowCount })
                : t("rows", { count })
            }
            toolbar={
              <>
                <span className="text-sm text-muted-foreground tabular-nums">
                  {summary}
                </span>
                {cursorId ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={loading}
                    onClick={() => void loadMore()}
                  >
                    {t("loadMore")}
                  </Button>
                ) : null}
              </>
            }
          />
        </div>
      )}
      <Dialog
        open={shown !== null}
        onOpenChange={(open) => {
          if (!open) setShown(null);
        }}
      >
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>{shown?.column}</DialogTitle>
            <DialogDescription>
              {t("cellCutNote", { kib: CELL_LIMIT_KIB })}
            </DialogDescription>
          </DialogHeader>
          <pre className="max-h-[60vh] overflow-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre-wrap break-all">
            {shown?.text}
          </pre>
        </DialogContent>
      </Dialog>
    </div>
  );
}
