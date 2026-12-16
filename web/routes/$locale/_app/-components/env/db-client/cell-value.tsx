import type * as React from "react";
import { useTranslations } from "use-intl";
import { isBytesCell, type WireCell } from "@/lib/db-client/wire";

/**
 * How a result cell looks, in the Data tab and in the SQL results alike:
 * NULL and the new-row default in italic muted text, binary as the first 32
 * hex digits and the size. The full value stays with the caller (title,
 * copy, "show").
 */
export function CellValue({
  cell,
  isNewDefault = false,
}: {
  cell: WireCell;
  isNewDefault?: boolean;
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
  return (
    <span className="truncate font-mono tabular-nums">{String(cell)}</span>
  );
}

/**
 * A column header with its type: the type is the tooltip and is read out
 * after the name, not shown. `children` is the name (usually
 * `DataTableColumnHeader`), after an optional leading icon.
 */
export function ColumnHeaderLabel({
  name,
  type,
  children,
}: {
  name: string;
  type: string;
  children: React.ReactNode;
}) {
  return (
    <span
      data-slot="data-column-header"
      title={`${name}: ${type}`}
      className="flex min-w-0 items-center gap-1 font-mono"
    >
      {children}
      <span className="sr-only">{type}</span>
    </span>
  );
}
