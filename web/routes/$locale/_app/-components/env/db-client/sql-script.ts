import type { DbCatalog } from "@/lib/db-client/catalog";
import {
  lexSql,
  type ScriptStatement,
  splitScript,
} from "@/lib/db-client/split";
import type { DatabaseType } from "@/lib/services";

// The SQL tab's view of a script, through the same splitter the server runs
// (lib/db-client/split), so "run statement at cursor" sends what the server
// would cut, and the typed-confirm dialog can show the statements a
// dbClientConfirmRequired refusal lists by index. Pure.

/**
 * The statement under `offset`; in the gap after a statement (its `;`,
 * blank lines) the one before it, else the next one. Null when the script
 * holds no statement.
 */
export function statementAt(
  engine: DatabaseType,
  script: string,
  offset: number
): ScriptStatement | null {
  const statements = splitScript(engine, script);
  let before: ScriptStatement | null = null;
  for (const statement of statements) {
    if (offset >= statement.start && offset <= statement.end) return statement;
    if (statement.end <= offset) before = statement;
  }
  return before ?? statements[0] ?? null;
}

/** The statements at a refusal's indexes, with their text. */
export function statementTexts(
  engine: DatabaseType,
  script: string,
  indexes: number[]
): { index: number; text: string }[] {
  const statements = splitScript(engine, script);
  return indexes.map((index) => ({
    index,
    text: statements[index]?.text ?? "",
  }));
}

/**
 * How many driver calls (results) a script makes: one per statement, on
 * SQL Server one per batch (as the server's run plan groups them).
 */
export function unitCount(engine: DatabaseType, script: string): number {
  const statements = splitScript(engine, script);
  if (engine !== "mssql") return statements.length;
  let count = 0;
  let batch = -1;
  for (const statement of statements) {
    if (statement.batch !== batch) {
      count += 1;
      batch = statement.batch;
    }
  }
  return count;
}

const SCHEMA_WORDS = new Set([
  "create",
  "alter",
  "drop",
  "rename",
  "truncate",
  "comment",
]);

/**
 * Whether a statement can change what completion offers: its first word
 * (past comments, by the server's lexer) starts DDL.
 */
export function changesSchema(engine: DatabaseType, text: string): boolean {
  const first = lexSql(engine, text).find(
    (token) => token.kind !== "space" && token.kind !== "comment"
  );
  return first?.kind === "word" && SCHEMA_WORDS.has(first.text.toLowerCase());
}

/** The refusal's `statements` param ("0,3") as indexes. */
export function confirmIndexes(param: string | number | undefined): number[] {
  return String(param ?? "")
    .split(",")
    .map((part) => Number.parseInt(part, 10))
    .filter((index) => Number.isInteger(index) && index >= 0);
}

export type SqlNamespace = Record<string, Record<string, string[]>>;

/**
 * Schema → table → columns, the shape @codemirror/lang-sql completes from
 * (`schema.table.column`, and unqualified tables of the default schema).
 */
export function catalogNamespace(catalog: DbCatalog): SqlNamespace {
  const namespace: SqlNamespace = {};
  for (const schema of catalog.schemas) {
    const tables: Record<string, string[]> = {};
    for (const object of schema.objects) {
      tables[object.name] = object.columns.map((column) => column.name);
    }
    namespace[schema.name] = tables;
  }
  return namespace;
}

/** The schema unqualified names resolve to, per engine (MySQL: the database). */
export function defaultSchemaOf(
  engine: DatabaseType,
  database: string
): string {
  if (engine === "postgres") return "public";
  if (engine === "mssql") return "dbo";
  return database;
}
