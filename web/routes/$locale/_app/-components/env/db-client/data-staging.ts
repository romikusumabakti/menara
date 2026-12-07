import type { DbColumn } from "@/lib/db-client/catalog";
import {
  type BuiltEdit,
  buildEditStatement,
  type GridEdit,
  GridEditError,
} from "@/lib/db-client/edits";
import { isBytesCell, type WireCell } from "@/lib/db-client/wire";
import type { DatabaseType } from "@/lib/services";

// The Data tab's staged grid edits (spec Goal 7), pure: what the user
// changed, deleted or added, turned into the cores' GridEdit list and the
// SQL "Review changes" shows — built by lib/db-client/edits, the same
// builder the server runs, never a second one. Rows are addressed by their
// whole primary key; a row whose key holds NULL, binary or a cut value has
// no usable key and is not editable.

/** A staged cell value: text the engine converts, or NULL. */
export type StagedValue = string | null;

export type Staged = {
  // By row id: the row's key and its changed cells.
  updates: Map<
    string,
    { key: Record<string, WireCell>; values: Record<string, StagedValue> }
  >;
  // By row id: the key of each row to delete.
  deletes: Map<string, Record<string, WireCell>>;
  // New rows, in the order they were added; unset columns get the default.
  inserts: { id: string; values: Record<string, StagedValue> }[];
};

export const emptyStaged = (): Staged => ({
  updates: new Map(),
  deletes: new Map(),
  inserts: [],
});

export function stagedCount(staged: Staged): number {
  return staged.updates.size + staged.deletes.size + staged.inserts.length;
}

/**
 * The row's primary key as the edit's `key`, or null when a part can't
 * address it (NULL, binary, or cut at the cell limit).
 */
export function rowKey(
  columns: DbColumn[],
  primaryKey: string[],
  cells: WireCell[],
  cut: ReadonlySet<number>
): Record<string, WireCell> | null {
  if (primaryKey.length === 0) return null;
  const key: Record<string, WireCell> = {};
  for (const name of primaryKey) {
    const index = columns.findIndex((c) => c.name === name);
    const cell = cells[index];
    if (index < 0 || cell === null || cell === undefined) return null;
    if (isBytesCell(cell) || cut.has(index)) return null;
    key[name] = cell;
  }
  return key;
}

/**
 * The staged changes as the cores take them: deletes first (a new row may
 * reuse a deleted key), then updates, then inserts.
 */
export function stagedEdits(
  staged: Staged,
  table: { schema: string; name: string }
): GridEdit[] {
  return [
    ...[...staged.deletes.values()].map(
      (key): GridEdit => ({ table, op: "delete", key })
    ),
    ...[...staged.updates.values()].map(
      (u): GridEdit => ({ table, op: "update", key: u.key, values: u.values })
    ),
    ...staged.inserts.map(
      (i): GridEdit => ({ table, op: "insert", values: i.values })
    ),
  ];
}

export type ReviewedEdit =
  | { edit: GridEdit; built: BuiltEdit }
  | { edit: GridEdit; problem: GridEditError };

/** Each edit's statement as the server will build it, or why it can't be. */
export function reviewEdits(
  engine: DatabaseType,
  edits: GridEdit[],
  meta: { columns: DbColumn[]; primaryKey: string[] }
): ReviewedEdit[] {
  // With the column types, as the server builds it (typed key parameters).
  const tableMeta = {
    columns: meta.columns.map((c) => c.name),
    primaryKey: meta.primaryKey,
    types: Object.fromEntries(
      meta.columns.map((c) => [c.name, c.baseType ?? c.type])
    ),
  };
  return edits.map((edit) => {
    try {
      return { edit, built: buildEditStatement(engine, edit, tableMeta) };
    } catch (error) {
      if (!(error instanceof GridEditError)) throw error;
      return { edit, problem: error };
    }
  });
}

/** A parameter as Review lists it: SQL-literal looking, NULL for null. */
export function paramText(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return `'${String(value).replaceAll("'", "''")}'`;
}

/** A cell as copied: its text, hex for binary, empty for NULL. */
export function copyText(cell: WireCell | undefined): string {
  if (cell === null || cell === undefined) return "";
  if (isBytesCell(cell)) return `0x${cell.bytes}`;
  return String(cell);
}
