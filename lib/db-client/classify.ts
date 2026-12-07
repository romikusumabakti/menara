import { lexSql } from "@/lib/db-client/split";
import type { DatabaseType } from "@/lib/services";

// Statement classification for the DB client's typed confirm (spec: DB
// client, "Statement classification is UX safety, not security"). The
// barrier is the login a session uses; this only decides which statements
// the user must confirm by typing the database name. When in doubt it
// classifies upward: anything not recognised is destructive.
//
// Choices for statements the spec does not list:
// - Transaction control (BEGIN/START TRANSACTION/COMMIT/ROLLBACK/ABORT/END,
//   SAVEPOINT/RELEASE/SAVE TRAN, PREPARE TRANSACTION): write. They change
//   no rows themselves, but COMMIT/ROLLBACK decide the fate of earlier writes
//   in the session, so they are not reads. COMMIT/ROLLBACK PREPARED settle
//   another session's prepared transaction: destructive.
// - SET/RESET/DECLARE/PREPARE/DEALLOCATE/LOCK/UNLOCK/ANALYZE/COMMENT: write
//   (session state, locks, statistics, metadata). Session settings change
//   what later statements hit (search_path, ROLE, IDENTITY_INSERT), so they
//   are not reads either. Server-wide or credential settings are destructive:
//   MySQL SET GLOBAL/PERSIST/PERSIST_ONLY/PASSWORD/@@global./@@persist., and
//   MySQL RESET (RESET MASTER/REPLICA drop server state).
// - USE (MySQL, SQL Server): destructive. It points the session at another
//   database than the one the user opened and types in the confirm.
// - SHOW, DESCRIBE/DESC (MySQL), EXPLAIN without ANALYZE: read. EXPLAIN/
//   DESCRIBE with ANALYZE run the statement: destructive.
// - Locking reads (FOR UPDATE/SHARE/NO KEY UPDATE/KEY SHARE, MySQL LOCK IN
//   SHARE MODE, SQL Server UPDLOCK/XLOCK/HOLDLOCK/TABLOCK/TABLOCKX hints):
//   write.
// - CREATE OR REPLACE / CREATE OR ALTER: destructive (they overwrite an
//   existing definition); other CREATE: write.
// - Postgres data-modifying CTEs and SQL Server composable DML: any
//   parenthesised INSERT/UPDATE/DELETE/MERGE is classified on its own and the
//   statement takes the higher class (`WITH d AS (DELETE FROM t RETURNING *)
//   SELECT …` is destructive).
// - SQL Server runs several statements without a separator; inside one
//   statement text, every keyword that can only start a statement (outside
//   parentheses, not after THEN/ON/FOR/AFTER/OF/INSTEAD/`,`/`.`) starts a
//   new segment and the statement takes the highest class. Module bodies
//   (CREATE PROCEDURE/FUNCTION/TRIGGER/VIEW) are not segmented: creating
//   them runs nothing.
//
// Known limits: a function that writes, called from a SELECT
// (`SELECT pg_terminate_backend(…)`, `SELECT setval(…)`, a user function),
// is read; `WHERE 1 = 1` counts as a WHERE; non-default lexing settings
// (Postgres standard_conforming_strings off, MySQL NO_BACKSLASH_ESCAPES or
// ANSI_QUOTES, SQL Server QUOTED_IDENTIFIER off) can mislex a statement.

export type StatementKind = "read" | "write" | "destructive";
export type DbClientAccessLevel = "full" | "read";

const RANK: Record<StatementKind, number> = {
  read: 0,
  write: 1,
  destructive: 2,
};
const higher = (a: StatementKind, b: StatementKind): StatementKind =>
  RANK[a] >= RANK[b] ? a : b;

type Tok = {
  kind: "word" | "quoted" | "string" | "punct" | "other";
  up: string;
};

const DML_GROUP = new Set(["INSERT", "UPDATE", "DELETE", "MERGE"]);
const DESTRUCTIVE_LEAD = new Set([
  "DROP",
  "TRUNCATE",
  "ALTER",
  "RENAME",
  "GRANT",
  "REVOKE",
  "DENY",
  "EXEC",
  "EXECUTE",
  "CALL",
  "DO",
  "COPY",
  "USE",
]);
const WRITE_LEAD = new Set([
  "INSERT",
  "REPLACE",
  "MERGE",
  "SAVEPOINT",
  "RELEASE",
  "SAVE",
  "ABORT",
  "PREPARE",
  "DEALLOCATE",
  "DECLARE",
  "LOCK",
  "UNLOCK",
  "ANALYZE",
  "ANALYSE",
  "COMMENT",
]);
const EXPLAINED = new Set([
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "VALUES",
  "WITH",
  "TABLE",
  "CREATE",
  "EXECUTE",
  "DECLARE",
  "REPLACE",
  "FOR",
]);
const MSSQL_STATEMENT = new Set([
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "DROP",
  "TRUNCATE",
  "ALTER",
  "CREATE",
  "EXEC",
  "EXECUTE",
  "GRANT",
  "REVOKE",
  "DENY",
  "USE",
  "BULK",
  "BACKUP",
  "RESTORE",
  "DBCC",
  "KILL",
  "SHUTDOWN",
  "IF",
  "WHILE",
  "DECLARE",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  // A `GO` line splitScript did not take (count 0 or above MAX_GO_COUNT).
  "GO",
]);
const MSSQL_NOT_AFTER = new Set([
  "THEN",
  "ON",
  "FOR",
  "AFTER",
  "OF",
  "INSTEAD",
  ",",
  ".",
]);
const MSSQL_MODULES = new Set([
  "PROC",
  "PROCEDURE",
  "FUNCTION",
  "TRIGGER",
  "VIEW",
]);
const MSSQL_LOCK_HINTS = new Set([
  "UPDLOCK",
  "XLOCK",
  "HOLDLOCK",
  "TABLOCK",
  "TABLOCKX",
]);
const MYSQL_GLOBAL_SET = new Set([
  "GLOBAL",
  "PERSIST",
  "PERSIST_ONLY",
  "PASSWORD",
]);

const word = (t: Tok | undefined): string => (t?.kind === "word" ? t.up : "");
const isPunct = (t: Tok | undefined, p: string) =>
  t?.kind === "punct" && t.up === p;

/** Parenthesis depth before each token; null when unbalanced. */
function depths(toks: Tok[]): number[] | null {
  const out: number[] = [];
  let d = 0;
  for (const t of toks) {
    if (isPunct(t, ")")) d--;
    if (d < 0) return null;
    out.push(d);
    if (isPunct(t, "(")) d++;
  }
  return d === 0 ? out : null;
}

/** Depths of a slice that may start inside parentheses (never negative). */
function looseDepths(toks: Tok[]): number[] {
  const out: number[] = [];
  let d = 0;
  for (const t of toks) {
    if (isPunct(t, ")")) d = Math.max(0, d - 1);
    out.push(d);
    if (isPunct(t, "(")) d++;
  }
  return out;
}

/** Index of the `)` closing the `(` at `open`, or -1. */
function closing(toks: Tok[], open: number): number {
  let d = 0;
  for (let i = open; i < toks.length; i++) {
    if (isPunct(toks[i], "(")) d++;
    else if (isPunct(toks[i], ")")) {
      d--;
      if (d === 0) return i;
    }
  }
  return -1;
}

const hasWordAtTop = (toks: Tok[], w: string) => {
  const d = looseDepths(toks);
  return toks.some((t, i) => d[i] === 0 && word(t) === w);
};
const hasWord = (toks: Tok[], w: string) => toks.some((t) => word(t) === w);

/** Index of the main statement after `WITH` CTEs, or -1 when unparseable. */
function withMain(toks: Tok[]): number {
  let i = 1;
  if (word(toks[i]) === "RECURSIVE") i++;
  for (;;) {
    const name = toks[i];
    if (!name || (name.kind !== "word" && name.kind !== "quoted")) return -1;
    i++;
    if (isPunct(toks[i], "(")) {
      const c = closing(toks, i);
      if (c < 0) return -1;
      i = c + 1;
    }
    if (word(toks[i]) !== "AS") return -1;
    i++;
    if (word(toks[i]) === "NOT") i++;
    if (word(toks[i]) === "MATERIALIZED") i++;
    if (!isPunct(toks[i], "(")) return -1;
    const c = closing(toks, i);
    if (c < 0) return -1;
    i = c + 1;
    // Postgres SEARCH … SET col / CYCLE … SET col [TO v DEFAULT d] USING col.
    while (word(toks[i]) === "SEARCH" || word(toks[i]) === "CYCLE") {
      while (i < toks.length && word(toks[i]) !== "SET") i++;
      i += 2;
      if (word(toks[i]) === "TO") i += 4;
      if (word(toks[i]) === "USING") i += 2;
    }
    if (isPunct(toks[i], ",")) {
      i++;
      continue;
    }
    return i < toks.length ? i : -1;
  }
}

function lockingRead(engine: DatabaseType, toks: Tok[]): boolean {
  return toks.some((t, i) => {
    const w = word(t);
    const next = word(toks[i + 1]);
    if (w === "FOR")
      return (
        next === "UPDATE" ||
        next === "SHARE" ||
        (next === "NO" && word(toks[i + 2]) === "KEY") ||
        (next === "KEY" && word(toks[i + 2]) === "SHARE")
      );
    if (w === "LOCK") return next === "IN" && word(toks[i + 2]) === "SHARE";
    return engine === "mssql" && MSSQL_LOCK_HINTS.has(w);
  });
}

/** A query that reads, unless it writes into something or locks rows. */
function query(engine: DatabaseType, toks: Tok[]): StatementKind {
  if (hasWord(toks, "INTO")) return "destructive";
  return lockingRead(engine, toks) ? "write" : "read";
}

/** The class from a statement's leading keyword(s). */
function leading(engine: DatabaseType, all: Tok[]): StatementKind {
  let s = 0;
  while (isPunct(all[s], "(")) s++;
  const toks = all.slice(s);
  const w0 = word(toks[0]);
  const w1 = word(toks[1]);
  switch (w0) {
    case "SELECT":
    case "VALUES":
    case "TABLE":
      return query(engine, toks);
    case "WITH": {
      const m = withMain(toks);
      if (m < 0) return "destructive";
      const main = leading(engine, toks.slice(m));
      return main === "read" ? query(engine, toks) : main;
    }
    case "SHOW":
      return "read";
    case "EXPLAIN":
    case "DESCRIBE":
    case "DESC": {
      for (const t of toks.slice(1)) {
        const w = word(t);
        if (w === "ANALYZE" || w === "ANALYSE") return "destructive";
        if (EXPLAINED.has(w)) break;
      }
      return "read";
    }
    case "UPDATE":
    case "DELETE":
      return hasWordAtTop(toks, "WHERE") ? "write" : "destructive";
    case "CREATE":
      return w1 === "OR" ? "destructive" : "write";
    case "SET":
      if (engine === "mysql") {
        const first = toks[1]?.up ?? "";
        if (
          MYSQL_GLOBAL_SET.has(w1) ||
          first.startsWith("@@GLOBAL") ||
          first.startsWith("@@PERSIST")
        )
          return "destructive";
      }
      return "write";
    case "RESET":
      return engine === "mysql" ? "destructive" : "write";
    case "BEGIN":
      if (engine !== "mssql") return "write";
      return w1 === "TRAN" || w1 === "TRANSACTION" || w1 === "DISTRIBUTED"
        ? "write"
        : "destructive";
    case "START":
      return w1 === "TRANSACTION" ? "write" : "destructive";
    case "COMMIT":
    case "ROLLBACK":
      return w1 === "PREPARED" ? "destructive" : "write";
    case "END":
      return engine === "postgres" ? "write" : "destructive";
  }
  if (WRITE_LEAD.has(w0)) return "write";
  if (DESTRUCTIVE_LEAD.has(w0)) return "destructive";
  return "destructive";
}

function isMssqlModule(toks: Tok[]): boolean {
  const [a, b, c, d] = toks.map(word);
  if (a === "CREATE")
    return (
      MSSQL_MODULES.has(b ?? "") ||
      (b === "OR" && c === "ALTER" && MSSQL_MODULES.has(d ?? ""))
    );
  return a === "ALTER" && MSSQL_MODULES.has(b ?? "");
}

/** SQL Server: one class per statement run together without a separator. */
function mssqlSegments(toks: Tok[]): StatementKind {
  let from = 0;
  while (isPunct(toks[from], "(")) from++;
  // A WITH's own main statement is not a new segment.
  if (word(toks[from]) === "WITH") {
    const m = withMain(toks.slice(from));
    if (m < 0) return "destructive";
    from += m;
  }
  const d = looseDepths(toks);
  const cuts = [0];
  for (let i = from + 1; i < toks.length; i++) {
    const prev = toks[i - 1] as Tok;
    if (
      d[i] === 0 &&
      MSSQL_STATEMENT.has(word(toks[i])) &&
      !MSSQL_NOT_AFTER.has(prev.up)
    )
      cuts.push(i);
  }
  let kind: StatementKind = "read";
  for (let k = 0; k < cuts.length; k++)
    kind = higher(
      kind,
      leading("mssql", toks.slice(cuts[k], cuts[k + 1] ?? toks.length))
    );
  return kind;
}

function classifyTokens(engine: DatabaseType, toks: Tok[]): StatementKind {
  if (toks.length === 0) return "destructive";
  // Several statements in one text (a routine body keeps its `;`).
  const d = looseDepths(toks);
  const pieces: Tok[][] = [[]];
  toks.forEach((t, i) => {
    if (d[i] === 0 && isPunct(t, ";")) pieces.push([]);
    else pieces[pieces.length - 1]?.push(t);
  });
  const nonEmpty = pieces.filter((p) => p.length > 0);
  const lead = word(toks[0]);
  const routine =
    (lead === "CREATE" || lead === "ALTER") && hasWordAtTop(toks, "BEGIN");
  if (nonEmpty.length > 1 && !routine)
    return nonEmpty
      .map((p) => classifyTokens(engine, p))
      .reduce(higher, "read");
  const statement = routine ? toks : (nonEmpty[0] ?? []);
  if (statement.length === 0) return "destructive";

  let kind =
    engine === "mssql" && !isMssqlModule(statement)
      ? mssqlSegments(statement)
      : leading(engine, statement);
  // Data-modifying CTEs (Postgres) and composable DML (SQL Server).
  statement.forEach((t, i) => {
    if (isPunct(t, "(") && DML_GROUP.has(word(statement[i + 1]))) {
      const c = closing(statement, i);
      const inner = statement.slice(i + 1, c < 0 ? statement.length : c);
      kind = higher(kind, classifyTokens(engine, inner));
    }
  });
  return kind;
}

/**
 * The class of one statement (as splitScript returns it): `read`, `write`
 * or `destructive`. Empty, unterminated or unbalanced text is destructive.
 */
export function classify(
  engine: DatabaseType,
  statementText: string
): StatementKind {
  const toks: Tok[] = [];
  for (const t of lexSql(engine, statementText)) {
    if (t.unterminated) return "destructive";
    if (t.kind === "space" || t.kind === "comment") continue;
    toks.push({ kind: t.kind, up: t.text.toUpperCase() });
  }
  if (toks.length === 0 || !depths(toks)) return "destructive";
  return classifyTokens(engine, toks);
}

/**
 * Whether a statement of this class needs the typed confirm.
 * `isAdminInfra` means the session's write access comes from the org
 * admin/infra elevation on a release/prod/unset environment (pass true only
 * there; the env's own access may be given as `read` or `full`): then every
 * non-read statement needs it. Otherwise `full` access confirms destructive
 * statements, and `read` access confirms nothing (non-read statements are
 * refused before this, and the read-only login refuses them anyway).
 */
export function statementRequiresConfirm(
  kind: StatementKind,
  access: DbClientAccessLevel,
  isAdminInfra: boolean
): boolean {
  if (isAdminInfra) return kind !== "read";
  if (access === "read") return false;
  return kind === "destructive";
}

/** Whether a run of these statements needs the typed database-name confirm. */
export function requiresConfirm(
  engine: DatabaseType,
  statements: ReadonlyArray<string | { text: string }>,
  access: DbClientAccessLevel,
  isAdminInfra: boolean
): boolean {
  return statements.some((s) =>
    statementRequiresConfirm(
      classify(engine, typeof s === "string" ? s : s.text),
      access,
      isAdminInfra
    )
  );
}
