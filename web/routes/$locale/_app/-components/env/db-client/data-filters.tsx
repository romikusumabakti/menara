import { ListFilter, Plus, X } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { DbColumn } from "@/lib/db-client/catalog";
import {
  MAX_FILTER_VALUE,
  MAX_TABLE_FILTERS,
  TABLE_FILTER_OPS,
  type TableFilter,
  type TableFilterOp,
} from "@/lib/db-client/table-read";

// The Data tab's per-column filters (spec Goal 6): rows of column,
// operator (the server's fixed list) and value, applied together. The
// server checks the names and sends the values as parameters.

const NO_VALUE: ReadonlySet<TableFilterOp> = new Set(["isNull", "isNotNull"]);

type Draft = TableFilter & { id: number };

export function DataFilters({
  columns,
  filters,
  onApply,
}: {
  columns: DbColumn[];
  filters: TableFilter[];
  onApply: (filters: TableFilter[]) => void;
}) {
  const t = useTranslations("databases.data");
  const [open, setOpen] = React.useState(false);
  const nextId = React.useRef(0);
  const withId = (f: TableFilter): Draft => {
    nextId.current += 1;
    return { ...f, id: nextId.current };
  };
  const [drafts, setDrafts] = React.useState<Draft[]>([]);
  const valid = drafts.every(
    (d) => NO_VALUE.has(d.op) || (d.value ?? "").length > 0
  );

  const update = (id: number, patch: Partial<TableFilter>) =>
    setDrafts((prev) =>
      prev.map((d) => (d.id === id ? { ...d, ...patch } : d))
    );

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setDrafts(filters.map(withId));
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={<Button type="button" variant="outline" size="sm" />}
      >
        <ListFilter data-icon="inline-start" />
        {filters.length > 0
          ? t("filtersCount", { count: filters.length })
          : t("filters")}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[36rem] max-w-[90vw]">
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!valid) return;
            onApply(
              drafts.map(({ column, op, value }) =>
                NO_VALUE.has(op) ? { column, op } : { column, op, value }
              )
            );
            setOpen(false);
          }}
        >
          {drafts.map((draft) => (
            <div key={draft.id} className="flex items-center gap-2">
              <Select
                value={draft.column}
                onValueChange={(column) =>
                  column && update(draft.id, { column })
                }
              >
                <SelectTrigger aria-label={t("filterColumn")} className="w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {columns.map((c) => (
                    <SelectItem key={c.name} value={c.name}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                value={draft.op}
                onValueChange={(op) =>
                  op && update(draft.id, { op: op as TableFilterOp })
                }
              >
                <SelectTrigger
                  aria-label={t("filterOperator")}
                  className="w-36"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TABLE_FILTER_OPS.map((op) => (
                    <SelectItem key={op} value={op}>
                      {t(`op.${op}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {NO_VALUE.has(draft.op) ? (
                <div className="flex-1" />
              ) : (
                <Input
                  aria-label={t("filterValue")}
                  className="flex-1"
                  maxLength={MAX_FILTER_VALUE}
                  value={draft.value ?? ""}
                  onChange={(event) =>
                    update(draft.id, { value: event.target.value })
                  }
                />
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("removeFilter")}
                onClick={() =>
                  setDrafts((prev) => prev.filter((d) => d.id !== draft.id))
                }
              >
                <X />
              </Button>
            </div>
          ))}
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={
                columns.length === 0 || drafts.length >= MAX_TABLE_FILTERS
              }
              onClick={() =>
                setDrafts((prev) => [
                  ...prev,
                  withId({
                    column: columns[0]?.name ?? "",
                    op: "eq",
                    value: "",
                  }),
                ])
              }
            >
              <Plus data-icon="inline-start" />
              {t("addFilter")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ms-auto"
              onClick={() => {
                onApply([]);
                setOpen(false);
              }}
            >
              {t("clearFilters")}
            </Button>
            <Button type="submit" size="sm" disabled={!valid}>
              {t("applyFilters")}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
