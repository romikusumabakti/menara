import type { DbColumn } from "@/lib/db-client/catalog";
import {
  numberTextFits,
  placeholder,
  quoteIdent,
  typedPlaceholder,
} from "@/lib/db-client/edits";
import { CELL_LIMIT, PAGE_ROWS } from "@/lib/db-client/limits";
import { toWireCell, type WireCell } from "@/lib/db-client/wire";
import type { DatabaseType } from "@/lib/services";

// One page of a table or view for the Data tab (spec Goal 6) as a single
// parameterized SELECT. Pure and client-safe (the tab shares the types);
// server/services/db-client#readTableFor runs it.
//
// - Names: the sort and filter columns must be the object's own (read from
//   the catalog by the server); every name is quoted per engine.
// - Values: only ever parameters (filter values as text: the engine
//   converts them to the column's type, or refuses the statement).
// - Filters: a fixed list of operators. `contains` / `startsWith` match the
//   column's text with LIKE (ILIKE on Postgres, like the case-insensitive
//   default collations of the others) and `!` as the escape character,
//   which no engine reads specially in a string literal.
// - Paging: by the whole primary key (keyset: a row's position never
//   shifts and deep pages stay cheap) when nothing is sorted or the sort is
//   exactly the key's columns; else by offset, the key breaking ties. A
//   table without a primary key (or a view) is always paged by offset.
//   The key comparison is spelled out per column (SQL Server has no
//   row-value comparison), so every direction mix works.
// - Typed parameters: key parts and compared values are cast to the
//   column's type where the engine would compare by other rules (MySQL
//   numbers as doubles, SQL Server varchar as nvarchar; see
//   typedPlaceholder), and text for a numeric column must be a number
//   (MySQL would read "abc" as 0).
// - SQL Server reads decimal/numeric columns as text (tedious returns a
//   lossy JS number); the table gets an alias so ORDER BY still sorts the
//   column, not the text.
// - One row more than the page is read to know whether there is a next one.
// - Large columns (unbounded text, JSON, XML, binary) are cut by the engine
//   to CELL_LIMIT + 1 characters (text) or bytes (binary) before they leave
//   it (largeColumnExpr): a page never carries a whole multi-megabyte cell.
//   The one unit past the limit makes the server's cut (limitCell) mark the
//   cell as cut, so the grid shows it as cut and won't edit it. Key columns
//   are never cut (paging and edits need them exact).

export const TABLE_FILTER_OPS = [
  "eq",
  "ne",
  "lt",
  "le",
  "gt",
  "ge",
  "contains",
  "startsWith",
  "isNull",
  "isNotNull",
] as const;
export type TableFilterOp = (typeof TABLE_FILTER_OPS)[number];

export const MAX_TABLE_FILTERS = 20;
export const MAX_FILTER_VALUE = 4096;

export type TableFilter = { column: string; op: TableFilterOp; value?: string };
export type TableSort = { column: string; dir: "asc" | "desc" };
/** Where the next page starts: after a key (keyset) or at a row offset. */
export type TableCursor = { key: WireCell[] } | { offset: number };

export type TableReadRequest = {
  schema: string;
  table: string;
  after?: TableCursor;
  limit?: number;
  sort?: TableSort[];
  filters?: TableFilter[];
};

/** The object's columns (in their order) and primary key, from the catalog. */
export type TableReadMeta = { columns: DbColumn[]; primaryKey: string[] };

export type TablePaging = "keyset" | "offset";

export type TableReadPlan = {
  sql: string;
  params: unknown[];
  paging: TablePaging;
  // Rows the page holds (the statement reads one more).
  limit: number;
  // Offset paging: the first row's position.
  offset: number;
  // The ORDER BY; keyset cursors carry the key in this order.
  order: TableSort[];
};

export type TableReadReason =
  | "unknownColumn"
  | "sort"
  | "filterOp"
  | "filterValue"
  | "count"
  | "cursor"
  | "limit";

export class TableReadError extends Error {
  constructor(
    readonly reason: TableReadReason,
    readonly column?: string
  ) {
    super(`table read refused: ${reason}`);
    this.name = "TableReadError";
  }
}

const COMPARE: Partial<Record<TableFilterOp, string>> = {
  eq: "=",
  ne: "<>",
  lt: "<",
  le: "<=",
  gt: ">",
  ge: ">=",
};

const ESCAPE = "!";

/** A LIKE pattern for `contains` / `startsWith`, wildcards escaped with `!`. */
export function likePattern(
  engine: DatabaseType,
  value: string,
  op: "contains" | "startsWith"
): string {
  // SQL Server reads [ as a character class too.
  const special = engine === "mssql" ? /[!%_[]/g : /[!%_]/g;
  const escaped = value.replace(special, (c) => `${ESCAPE}${c}`);
  return op === "contains" ? `%${escaped}%` : `${escaped}%`;
}

function asText(engine: DatabaseType, quoted: string): string {
  if (engine === "postgres") return `CAST(${quoted} AS text)`;
  if (engine === "mssql") return `CAST(${quoted} AS nvarchar(max))`;
  return `CAST(${quoted} AS CHAR)`;
}

/** The key order when keyset paging applies to this sort, else null. */
export function keysetOrder(
  meta: TableReadMeta,
  sort: TableSort[]
): TableSort[] | null {
  const key = meta.primaryKey;
  if (key.length === 0) return null;
  if (sort.length === 0) return key.map((column) => ({ column, dir: "asc" }));
  if (sort.length !== key.length) return null;
  const columns = new Set(sort.map((s) => s.column));
  return columns.size === key.length && key.every((c) => columns.has(c))
    ? sort
    : null;
}

const MSSQL_DECIMAL = /^(decimal|numeric)\b/i;

// Types whose values can pass CELL_LIMIT, per engine (as the catalog names
// them: format_type, the SQL Server full type, MySQL COLUMN_TYPE). Bounded
// types under the limit (varchar(n) on SQL Server, MySQL TEXT/BLOB at 64 KiB
// less one byte) need no cut.
//
// PG: unbounded text-like types, and character varying(n) only past the
// limit. character(n)/bpchar is never cut: CAST to text drops its trailing
// blanks, and the value would not read back exactly.
const PG_LARGE_TEXT =
  /^(text|character varying|json|jsonb|xml|citext)(\((\d+)\))?$/i;
const PG_LARGE_BYTES = /^bytea$/i;
const MSSQL_LARGE = /^(n?varchar\(max\)|varbinary\(max\))$/i;
// The legacy LOB types: SUBSTRING on them returns a non-max type, at most
// 8,000 bytes, so they are cast to their max type first (as xml is).
const MSSQL_CAST_FIRST: Record<string, string> = {
  text: "varchar(max)",
  ntext: "nvarchar(max)",
  image: "varbinary(max)",
  xml: "nvarchar(max)",
};
const MYSQL_LARGE = /^(mediumtext|longtext|json|mediumblob|longblob)\b/i;

/**
 * The SELECT expression that cuts a large column to CELL_LIMIT + 1 units
 * inside the engine (characters for text, bytes for binary), or null when
 * the column's type is bounded below the limit.
 */
export function largeColumnExpr(
  engine: DatabaseType,
  type: string,
  ref: string
): string | null {
  const t = type.trim();
  const n = CELL_LIMIT + 1;
  if (engine === "postgres") {
    if (PG_LARGE_BYTES.test(t)) return `substring(${ref} from 1 for ${n})`;
    const text = PG_LARGE_TEXT.exec(t);
    if (text && (text[3] === undefined || Number(text[3]) > CELL_LIMIT)) {
      return `substr(CAST(${ref} AS text), 1, ${n})`;
    }
    return null;
  }
  if (engine === "mssql") {
    if (MSSQL_LARGE.test(t)) return `SUBSTRING(${ref}, 1, ${n})`;
    const max = MSSQL_CAST_FIRST[t.toLowerCase()];
    return max ? `SUBSTRING(CAST(${ref} AS ${max}), 1, ${n})` : null;
  }
  return MYSQL_LARGE.test(t) ? `SUBSTRING(${ref}, 1, ${n})` : null;
}

function hexBytes(hex: unknown): Uint8Array | null {
  if (typeof hex !== "string" || !/^(?:[0-9a-f]{2})*$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** A key part as a parameter: wire text/numbers as they are, bytes as bytes. */
function keyParam(cell: unknown, type: string | undefined): unknown {
  if (typeof cell === "string" && !numberTextFits(type, cell)) {
    throw new TableReadError("cursor");
  }
  if (typeof cell === "string" || typeof cell === "number") return cell;
  if (typeof cell === "boolean") return cell;
  if (cell !== null && typeof cell === "object" && "bytes" in cell) {
    const bytes = hexBytes((cell as { bytes: unknown }).bytes);
    if (bytes) return bytes;
  }
  throw new TableReadError("cursor");
}

function validSort(meta: TableReadMeta, sort: unknown): TableSort[] {
  if (sort === undefined) return [];
  if (!Array.isArray(sort) || sort.length > meta.columns.length) {
    throw new TableReadError("sort");
  }
  const known = new Set(meta.columns.map((c) => c.name));
  const seen = new Set<string>();
  for (const s of sort as TableSort[]) {
    if (typeof s?.column !== "string" || !["asc", "desc"].includes(s.dir)) {
      throw new TableReadError("sort");
    }
    if (!known.has(s.column))
      throw new TableReadError("unknownColumn", s.column);
    if (seen.has(s.column)) throw new TableReadError("sort", s.column);
    seen.add(s.column);
  }
  return sort as TableSort[];
}

function validFilters(meta: TableReadMeta, filters: unknown): TableFilter[] {
  if (filters === undefined) return [];
  if (!Array.isArray(filters)) throw new TableReadError("count");
  if (filters.length > MAX_TABLE_FILTERS) throw new TableReadError("count");
  const known = new Set(meta.columns.map((c) => c.name));
  for (const f of filters as TableFilter[]) {
    if (typeof f?.column !== "string" || !known.has(f.column)) {
      throw new TableReadError("unknownColumn", f?.column);
    }
    if (!TABLE_FILTER_OPS.includes(f.op)) {
      throw new TableReadError("filterOp", f.column);
    }
    if (f.op === "isNull" || f.op === "isNotNull") continue;
    if (typeof f.value !== "string" || f.value.length > MAX_FILTER_VALUE) {
      throw new TableReadError("filterValue", f.column);
    }
    const column = meta.columns.find((c) => c.name === f.column);
    if (
      f.op !== "contains" &&
      f.op !== "startsWith" &&
      !numberTextFits(column?.baseType ?? column?.type, f.value)
    ) {
      throw new TableReadError("filterValue", f.column);
    }
  }
  return filters as TableFilter[];
}

export function planTableRead(
  engine: DatabaseType,
  meta: TableReadMeta,
  request: TableReadRequest
): TableReadPlan {
  const limit = request.limit ?? PAGE_ROWS;
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_ROWS) {
    throw new TableReadError("limit");
  }
  const sort = validSort(meta, request.sort);
  const filters = validFilters(meta, request.filters);
  const keyset = keysetOrder(meta, sort);
  const paging: TablePaging = keyset ? "keyset" : "offset";

  // Parameters are typed by the base type (an alias type's underlying one).
  const types = new Map(
    meta.columns.map((c) => [c.name, c.baseType ?? c.type])
  );
  // SQL Server decimal columns go out as text, and large columns cut,
  // under their own names: the column references are then qualified so
  // WHERE and ORDER BY use the column, not the output expression.
  const keyColumns = new Set(meta.primaryKey);
  const textDecimal = (c: DbColumn) =>
    engine === "mssql" && MSSQL_DECIMAL.test((c.baseType ?? c.type).trim());
  const cutExpr = (c: DbColumn, ref: string) =>
    keyColumns.has(c.name)
      ? null
      : largeColumnExpr(engine, c.baseType ?? c.type, ref);
  const alias = quoteIdent(engine, "t");
  const qn = (name: string) => quoteIdent(engine, name);
  const aliased = meta.columns.some(
    (c) => textDecimal(c) || cutExpr(c, "") !== null
  );
  const q = (name: string) => (aliased ? `${alias}.${qn(name)}` : qn(name));
  const params: unknown[] = [];
  const param = (value: unknown) => {
    params.push(value);
    return placeholder(engine, params.length);
  };
  const typed = (column: string, value: unknown, filterValue?: string) => {
    params.push(value);
    return typedPlaceholder(engine, types.get(column), params.length, {
      filterValue,
    });
  };

  const where = filters.map((f) => {
    const column = q(f.column);
    if (f.op === "isNull") return `${column} IS NULL`;
    if (f.op === "isNotNull") return `${column} IS NOT NULL`;
    if (f.op === "contains" || f.op === "startsWith") {
      const like = engine === "postgres" ? "ILIKE" : "LIKE";
      return `${asText(engine, column)} ${like} ${param(likePattern(engine, f.value as string, f.op))} ESCAPE '${ESCAPE}'`;
    }
    return `${column} ${COMPARE[f.op]} ${typed(f.column, f.value, f.value)}`;
  });

  let offset = 0;
  const after = request.after;
  if (after !== undefined) {
    if (keyset) {
      const key = (after as { key?: unknown }).key;
      if (!Array.isArray(key) || key.length !== keyset.length) {
        throw new TableReadError("cursor");
      }
      const values = key.map((cell, i) =>
        keyParam(cell, types.get(keyset[i]?.column ?? ""))
      );
      // (a > $1) OR (a = $2 AND b > $3) …, per column direction.
      const branches = keyset.map((s, i) => {
        const parts = keyset
          .slice(0, i)
          .map(
            (prev, j) => `${q(prev.column)} = ${typed(prev.column, values[j])}`
          );
        parts.push(
          `${q(s.column)} ${s.dir === "asc" ? ">" : "<"} ${typed(s.column, values[i])}`
        );
        return `(${parts.join(" AND ")})`;
      });
      where.push(
        branches.length === 1
          ? (branches[0] as string)
          : `(${branches.join(" OR ")})`
      );
    } else {
      const at = (after as { offset?: unknown }).offset;
      if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) {
        throw new TableReadError("cursor");
      }
      offset = at;
    }
  }

  // Offset paging: the user's sort, then the key's other columns so equal
  // values keep one order from page to page.
  const order: TableSort[] = keyset ?? [
    ...sort,
    ...meta.primaryKey
      .filter((c) => !sort.some((s) => s.column === c))
      .map((column) => ({ column, dir: "asc" as const })),
  ];

  const columns = meta.columns
    .map((c) => {
      if (textDecimal(c)) {
        return `CONVERT(varchar(64), ${q(c.name)}) AS ${qn(c.name)}`;
      }
      const cut = cutExpr(c, q(c.name));
      return cut ? `${cut} AS ${qn(c.name)}` : q(c.name);
    })
    .join(", ");
  let sql = `SELECT ${columns} FROM ${qn(request.schema)}.${qn(request.table)}`;
  if (aliased) sql += ` AS ${alias}`;
  if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
  const orderBy = order
    .map((s) => `${q(s.column)} ${s.dir === "asc" ? "ASC" : "DESC"}`)
    .join(", ");
  const fetch = limit + 1;
  if (engine === "mssql") {
    // OFFSET … FETCH needs an ORDER BY.
    sql += ` ORDER BY ${orderBy || "(SELECT NULL)"} OFFSET ${offset} ROWS FETCH NEXT ${fetch} ROWS ONLY`;
  } else {
    if (orderBy) sql += ` ORDER BY ${orderBy}`;
    sql += ` LIMIT ${fetch}`;
    if (paging === "offset") sql += ` OFFSET ${offset}`;
  }
  return { sql, params, paging, limit, offset, order };
}

/**
 * Where the page after this one starts: the last kept row's key (in the
 * plan's order, as wire cells, which come back as parameters) or the
 * offset past the rows kept.
 */
export function nextCursor(
  plan: TableReadPlan,
  meta: TableReadMeta,
  lastRow: unknown[],
  kept: number
): TableCursor {
  if (plan.paging === "offset") return { offset: plan.offset + kept };
  const index = new Map(meta.columns.map((c, i) => [c.name, i]));
  return {
    key: plan.order.map((s) => toWireCell(lastRow[index.get(s.column) ?? -1])),
  };
}
