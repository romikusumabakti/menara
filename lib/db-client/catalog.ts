import type { EditTableMeta } from "@/lib/db-client/edits";
import type { DatabaseType } from "@/lib/services";

// The objects of an environment database as the DB client lists them (spec
// Goals 5-6: the object tree, autocomplete, the grid's primary key), read
// from each engine's catalog over the session's own login, so a login sees
// what it may see. SQL only; the service runs it.
//
// - Postgres: tables, partitioned and foreign tables, views and
//   materialized views outside pg_* and information_schema; the row
//   estimate is reltuples (null before the first ANALYZE).
// - SQL Server: user tables and views (not shipped); rows from sys.partitions.
// - MySQL/MariaDB: the session database's tables and views; TABLE_ROWS.
// The primary key comes from the PRIMARY KEY constraint only (MySQL's
// COLUMN_KEY also marks a promoted unique key, so it is not used).

export type DbColumn = {
  name: string;
  // As the catalog names it (an alias type by its own name).
  type: string;
  nullable: boolean;
  // An alias type's underlying type (SQL Server), which parameters are
  // cast to; absent when it is `type` itself.
  baseType?: string;
};

export type DbObject = {
  name: string;
  type: "table" | "view";
  rowEstimate: number | null;
  columns: DbColumn[];
  primaryKey: string[];
};

export type DbCatalog = {
  schemas: { name: string; objects: DbObject[] }[];
  // More columns than one read returns (very large schemas).
  truncated: boolean;
};

const PG_OBJECT_FILTER =
  "c.relkind in ('r', 'p', 'v', 'm', 'f') and n.nspname <> 'information_schema' and n.nspname !~ '^pg_'";

const OBJECTS_SQL: Record<DatabaseType, string> = {
  postgres: `select n.nspname, c.relname, case when c.relkind in ('v', 'm') then 'view' else 'table' end, case when c.reltuples < 0 then null else c.reltuples::int8 end
from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
where ${PG_OBJECT_FILTER}
order by 1, 2`,
  mssql: `SELECT s.name, o.name, CASE o.type WHEN 'V' THEN 'view' ELSE 'table' END, (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = o.object_id AND p.index_id IN (0, 1))
FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id
WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0
ORDER BY s.name, o.name`,
  mysql: `SELECT TABLE_SCHEMA, TABLE_NAME, CASE TABLE_TYPE WHEN 'VIEW' THEN 'view' ELSE 'table' END, TABLE_ROWS
FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()
ORDER BY TABLE_NAME`,
};

// Columns of every object (or, with the table filter, of one table):
// schema, table, column, type, nullable, part of the primary key.
const PG_COLUMNS = `select n.nspname, c.relname, a.attname, format_type(a.atttypid, a.atttypmod), not a.attnotnull, coalesce(a.attnum = any(i.indkey), false)
from pg_catalog.pg_attribute a
join pg_catalog.pg_class c on c.oid = a.attrelid
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
left join pg_catalog.pg_index i on i.indrelid = c.oid and i.indisprimary
where a.attnum > 0 and not a.attisdropped and `;
// The type with its length, precision or scale (varchar(20), decimal(38,10),
// datetime2(7)), as the table read casts parameters to it; an alias type
// (CREATE TYPE … FROM) shows its own name and adds its base type as a 7th
// column.
const mssqlFullType = (tn: string) => `CASE
  WHEN ${tn} IN ('varchar', 'char', 'varbinary', 'binary') THEN ${tn} + '(' + CASE WHEN c.max_length = -1 THEN 'max' ELSE CAST(c.max_length AS varchar(10)) END + ')'
  WHEN ${tn} IN ('nvarchar', 'nchar') THEN ${tn} + '(' + CASE WHEN c.max_length = -1 THEN 'max' ELSE CAST(c.max_length / 2 AS varchar(10)) END + ')'
  WHEN ${tn} IN ('decimal', 'numeric') THEN ${tn} + '(' + CAST(c.precision AS varchar(10)) + ',' + CAST(c.scale AS varchar(10)) + ')'
  WHEN ${tn} IN ('datetime2', 'time', 'datetimeoffset') THEN ${tn} + '(' + CAST(c.scale AS varchar(10)) + ')'
  ELSE ${tn} END`;
const MSSQL_COLUMNS = `SELECT s.name, o.name, c.name, CASE WHEN x.alias = 1 THEN x.tn ELSE ${mssqlFullType("x.tn")} END, c.is_nullable, CASE WHEN EXISTS (SELECT 1 FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id WHERE i.object_id = o.object_id AND i.is_primary_key = 1 AND ic.column_id = c.column_id) THEN 1 ELSE 0 END, CASE WHEN x.alias = 1 THEN ${mssqlFullType("x.bn")} END
FROM sys.columns c JOIN sys.objects o ON o.object_id = c.object_id JOIN sys.schemas s ON s.schema_id = o.schema_id
JOIN sys.types ut ON ut.user_type_id = c.user_type_id
CROSS APPLY (SELECT ut.name AS tn, TYPE_NAME(c.system_type_id) AS bn, CASE WHEN ut.is_user_defined = 1 AND ut.is_assembly_type = 0 AND ut.is_table_type = 0 THEN 1 ELSE 0 END AS alias) x
WHERE o.is_ms_shipped = 0 AND `;
const MYSQL_COLUMNS = `SELECT c.TABLE_SCHEMA, c.TABLE_NAME, c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE = 'YES', EXISTS (SELECT 1 FROM information_schema.KEY_COLUMN_USAGE k WHERE k.TABLE_SCHEMA = c.TABLE_SCHEMA AND k.TABLE_NAME = c.TABLE_NAME AND k.COLUMN_NAME = c.COLUMN_NAME AND k.CONSTRAINT_NAME = 'PRIMARY')
FROM information_schema.COLUMNS c JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
WHERE c.TABLE_SCHEMA = DATABASE() AND `;

const COLUMNS_SQL: Record<DatabaseType, string> = {
  postgres: `${PG_COLUMNS}${PG_OBJECT_FILTER}
order by 1, 2, a.attnum`,
  mssql: `${MSSQL_COLUMNS}o.type IN ('U', 'V')
ORDER BY s.name, o.name, c.column_id`,
  mysql: `${MYSQL_COLUMNS}1 = 1
ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
};

// One base table (never a view), by schema and name as parameters.
const TABLE_SQL: Record<DatabaseType, string> = {
  postgres: `${PG_COLUMNS}c.relkind in ('r', 'p') and n.nspname = $1 and c.relname = $2
order by a.attnum`,
  mssql: `${MSSQL_COLUMNS}o.type = 'U' AND s.name = @p1 AND o.name = @p2
ORDER BY c.column_id`,
  mysql: `${MYSQL_COLUMNS}t.TABLE_TYPE = 'BASE TABLE' AND c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ?
ORDER BY c.ORDINAL_POSITION`,
};

// One table or view (the Data tab reads both), by schema and name as
// parameters.
const OBJECT_SQL: Record<DatabaseType, string> = {
  postgres: `${PG_COLUMNS}${PG_OBJECT_FILTER} and n.nspname = $1 and c.relname = $2
order by a.attnum`,
  mssql: `${MSSQL_COLUMNS}o.type IN ('U', 'V') AND s.name = @p1 AND o.name = @p2
ORDER BY c.column_id`,
  mysql: `${MYSQL_COLUMNS}c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ?
ORDER BY c.ORDINAL_POSITION`,
};

export function catalogSql(engine: DatabaseType): {
  objects: string;
  columns: string;
} {
  return { objects: OBJECTS_SQL[engine], columns: COLUMNS_SQL[engine] };
}

/** The columns of one base table; params `[schema, name]`. */
export function tableMetaSql(engine: DatabaseType): string {
  return TABLE_SQL[engine];
}

const baseOf = (type: unknown, base: unknown): { baseType?: string } =>
  base === null || base === undefined || String(base) === String(type)
    ? {}
    : { baseType: String(base) };

const truthy = (v: unknown) =>
  v === true || v === "t" || v === "1" || v === 1 || v === "true";

const estimate = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export function buildCatalog(
  objectRows: unknown[][],
  columnRows: unknown[][],
  truncated: boolean
): DbCatalog {
  const schemas = new Map<string, Map<string, DbObject>>();
  for (const [schema, name, type, rows] of objectRows) {
    const s = String(schema);
    const objects = schemas.get(s) ?? new Map<string, DbObject>();
    schemas.set(s, objects);
    objects.set(String(name), {
      name: String(name),
      type: type === "view" ? "view" : "table",
      rowEstimate: estimate(rows),
      columns: [],
      primaryKey: [],
    });
  }
  for (const [schema, table, column, type, nullable, pk, base] of columnRows) {
    const object = schemas.get(String(schema))?.get(String(table));
    if (!object) continue;
    object.columns.push({
      name: String(column),
      type: String(type),
      nullable: truthy(nullable),
      ...baseOf(type, base),
    });
    if (truthy(pk)) object.primaryKey.push(String(column));
  }
  return {
    schemas: [...schemas].map(([name, objects]) => ({
      name,
      objects: [...objects.values()],
    })),
    truncated,
  };
}

/** The columns of one table or view; params `[schema, name]`. */
export function objectMetaSql(engine: DatabaseType): string {
  return OBJECT_SQL[engine];
}

/** A table's or view's columns and primary key; null when there is no such object. */
export function objectMetaOf(
  columnRows: unknown[][]
): { columns: DbColumn[]; primaryKey: string[] } | null {
  if (columnRows.length === 0) return null;
  return {
    columns: columnRows.map((r) => ({
      name: String(r[2]),
      type: String(r[3]),
      nullable: truthy(r[4]),
      ...baseOf(r[3], r[6]),
    })),
    primaryKey: columnRows.filter((r) => truthy(r[5])).map((r) => String(r[2])),
  };
}

/** The edited table's columns and primary key; null when there is no such table. */
export function tableMetaOf(columnRows: unknown[][]): EditTableMeta | null {
  if (columnRows.length === 0) return null;
  return {
    columns: columnRows.map((r) => String(r[2])),
    primaryKey: columnRows.filter((r) => truthy(r[5])).map((r) => String(r[2])),
    types: Object.fromEntries(
      columnRows.map((r) => [String(r[2]), String(r[6] ?? r[3])])
    ),
  };
}
