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

/**
 * What the server reads from the catalog about the edited table; `types`
 * (the catalog's type per column) types the key parameters where needed.
 */
export type EditTableMeta = {
  columns: string[];
  primaryKey: string[];
  types?: Record<string, string>;
};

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

// A plain numeric scalar: the name, an optional (p[,s]) and MySQL's
// attributes; never an array (integer[]) and never money (its text form
// carries a currency symbol).
const NUMERIC_TYPE =
  /^(tinyint|smallint|mediumint|int|integer|bigint|int2|int4|int8|decimal|numeric|dec|fixed|float|float4|float8|double|double precision|real)(\s*\(\s*\d+\s*(,\s*\d+\s*)?\))?(\s+(unsigned|signed|zerofill))*$/i;
const INTEGER_TYPE =
  /^(tinyint|smallint|mediumint|int|integer|bigint|int2|int4|int8)\b/i;
const MYSQL_INTEGER = /^(tinyint|smallint|mediumint|int|integer|bigint)\b/i;
const MYSQL_DECIMAL =
  /^(decimal|numeric|dec|fixed)\s*\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/i;
const MSSQL_CHAR = /^(var)?char\s*\((\d+|max)\)$/i;
const NUMBER_TEXT = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const SIGNED_INTEGER_TEXT = /^[+-]?\d+$/;
const UNSIGNED_INTEGER_TEXT = /^\+?\d+$/;

/** A catalog type that holds numbers (its values are compared as numbers). */
export function isNumericType(type: string | undefined): boolean {
  return type !== undefined && NUMERIC_TYPE.test(type.trim());
}

/**
 * Whether text is a value of the column's numeric type: a whole number for
 * integer types (no sign when unsigned: MySQL's CAST would wrap it), any
 * decimal or exponent number for the others. Text for a non-numeric type
 * always fits (the engine judges it).
 */
export function numberTextFits(
  type: string | undefined,
  text: string
): boolean {
  if (!isNumericType(type)) return true;
  const t = (type ?? "").trim();
  if (INTEGER_TYPE.test(t)) {
    return (
      /\bunsigned\b/i.test(t) ? UNSIGNED_INTEGER_TEXT : SIGNED_INTEGER_TEXT
    ).test(text);
  }
  return NUMBER_TEXT.test(text);
}

/**
 * The n-th placeholder, typed where the engine would otherwise compare the
 * column with a text parameter by other rules:
 * - MySQL compares an integer or decimal column with text as doubles
 *   (lossy past 2^53, and non-numeric text becomes 0): cast to the column's
 *   integer or decimal type;
 * - SQL Server binds text as nvarchar, which turns a char/varchar column's
 *   comparison into Unicode rules (a SQL collation sorts otherwise, and the
 *   index can't seek): cast to the column's own type for key parts (they
 *   come from the column). A filter value (`filterValue`) is cast to
 *   varchar(max), so a longer value is never cut; one with non-ASCII text
 *   stays nvarchar, as varchar would turn characters outside the column's
 *   code page into "?".
 * `type` is the base type (an alias type's underlying one). Postgres infers
 * the parameter's type from the column.
 */
export function typedPlaceholder(
  engine: DatabaseType,
  type: string | undefined,
  n: number,
  opts: { filterValue?: string } = {}
): string {
  const p = placeholder(engine, n);
  const t = type?.trim() ?? "";
  if (engine === "mysql") {
    if (MYSQL_INTEGER.test(t)) {
      return `CAST(${p} AS ${/unsigned/i.test(t) ? "UNSIGNED" : "SIGNED"})`;
    }
    const decimal = MYSQL_DECIMAL.exec(t);
    if (decimal) {
      return `CAST(${p} AS DECIMAL(${decimal[2]},${decimal[3] ?? "0"}))`;
    }
  }
  if (engine === "mssql") {
    const char = MSSQL_CHAR.exec(t);
    if (char) {
      if (opts.filterValue !== undefined) {
        // biome-ignore lint/suspicious/noControlCharactersInRegex: ASCII range
        return /[^\x00-\x7f]/.test(opts.filterValue)
          ? p
          : `CAST(${p} AS varchar(max))`;
      }
      return `CAST(${p} AS ${char[1] ? "varchar" : "char"}(${char[2]}))`;
    }
  }
  return p;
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
  const keyParam = (column: string, value: unknown) => {
    params.push(value);
    return typedPlaceholder(engine, meta.types?.[column], params.length);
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
      .map((c) => `${q(c)} = ${keyParam(c, key[c])}`)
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
