import type { DatabaseType } from "@/lib/services";

// Grid edits (spec Goal 7) as parameterized statements: a row is addressed
// by its table's whole primary key, values only ever travel as parameters,
// and every name is quoted per engine (and must be one of the table's
// columns). Pure and client-safe: the Data tab's "Review changes" shows the
// same SQL the server runs (server/services/db-client#applyEditsFor).

export type GridEdit = {
  table: { schema: string; name: string };
  op: "update" | "insert" | "delete";
  key?: Record<string, unknown>;
  values?: Record<string, unknown>;
};

/** What the server reads from the catalog about the edited table. */
export type EditTableMeta = { columns: string[]; primaryKey: string[] };

export type BuiltEdit = { sql: string; params: unknown[] };

export type GridEditReason =
  | "noPrimaryKey"
  | "keyMismatch"
  | "unknownColumn"
  | "noValues";

export class GridEditError extends Error {
  constructor(
    readonly reason: GridEditReason,
    readonly column?: string
  ) {
    super(`grid edit refused: ${reason}`);
    this.name = "GridEditError";
  }
}

export function quoteIdent(engine: DatabaseType, name: string): string {
  if (engine === "mssql") return `[${name.replaceAll("]", "]]")}]`;
  if (engine === "mysql") return `\`${name.replaceAll("`", "``")}\``;
  return `"${name.replaceAll('"', '""')}"`;
}

/** The engine's n-th (1-based) parameter placeholder. */
export function placeholder(engine: DatabaseType, n: number): string {
  if (engine === "postgres") return `$${n}`;
  if (engine === "mssql") return `@p${n}`;
  return "?";
}

export function buildEditStatement(
  engine: DatabaseType,
  edit: GridEdit,
  meta: EditTableMeta
): BuiltEdit {
  if (meta.primaryKey.length === 0) throw new GridEditError("noPrimaryKey");
  const known = new Set(meta.columns);
  const q = (name: string) => quoteIdent(engine, name);
  const table = `${q(edit.table.schema)}.${q(edit.table.name)}`;
  const params: unknown[] = [];
  const param = (value: unknown) => {
    params.push(value);
    return placeholder(engine, params.length);
  };
  const values = (): [string, unknown][] => {
    const entries = Object.entries(edit.values ?? {});
    if (entries.length === 0) throw new GridEditError("noValues");
    for (const [column] of entries) {
      if (!known.has(column)) throw new GridEditError("unknownColumn", column);
    }
    return entries;
  };
  // The whole primary key, nothing else, no NULL part.
  const where = (): string => {
    const key = edit.key ?? {};
    const names = Object.keys(key);
    if (
      names.length !== meta.primaryKey.length ||
      !meta.primaryKey.every((c) => Object.hasOwn(key, c) && key[c] !== null)
    ) {
      throw new GridEditError("keyMismatch");
    }
    return meta.primaryKey
      .map((c) => `${q(c)} = ${param(key[c])}`)
      .join(" AND ");
  };

  if (edit.op === "update") {
    const set = values()
      .map(([c, v]) => `${q(c)} = ${param(v)}`)
      .join(", ");
    return { sql: `UPDATE ${table} SET ${set} WHERE ${where()}`, params };
  }
  if (edit.op === "insert") {
    const entries = values();
    const columns = entries.map(([c]) => q(c)).join(", ");
    const placeholders = entries.map(([, v]) => param(v)).join(", ");
    return {
      sql: `INSERT INTO ${table} (${columns}) VALUES (${placeholders})`,
      params,
    };
  }
  return { sql: `DELETE FROM ${table} WHERE ${where()}`, params };
}
