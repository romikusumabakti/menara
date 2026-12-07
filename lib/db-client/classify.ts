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
// - SQL Server runs several statements without a separator. Inside one
//   statement text, outside parentheses, a new segment starts at every T-SQL
//   statement keyword (MSSQL_STATEMENT, the full list of statement starters)
//   not preceded by THEN/ON/FOR/AFTER/OF/INSTEAD/`,`/`.`, and at a label
//   (`name:`). Exceptions: SET inside an UPDATE/ALTER/MERGE segment; FETCH
//   after ROWS/ROW (OFFSET … FETCH); WITH unless followed by a name and AS
//   or `(` (a CTE, not a hint); the unreserved starters (DISABLE, ENABLE,
//   RECEIVE, SEND, MOVE, GET, THROW) after punctuation other than `)` or
//   after a keyword that expects a name. The statement takes the highest
//   segment class. Only keywords start T-SQL statements; a bare name does
//   only as a batch's first statement, which is unknown, so destructive.
//   Module bodies (CREATE PROCEDURE/FUNCTION/TRIGGER/VIEW) are not
//   segmented: creating them runs nothing.
// - Remote execution (SQL Server OPENQUERY/OPENROWSET/OPENDATASOURCE,
//   Postgres dblink/dblink_exec/dblink_send_query) anywhere: destructive.
//
// Known limits:
// - A function that writes, called from a SELECT (`SELECT
//   pg_terminate_backend(…)`, `SELECT setval(…)`, a user function), is read.
// - SQL Server: an alias or label spelled like an unreserved starter
//   (`SELECT a send FROM t`, `my_label:`) is destructive (upward false
//   positive); a CTE following another statement without `;` (which T-SQL
//   rejects anyway) is destructive.
// - `WHERE 1 = 1` counts as a WHERE.
// - Non-default lexing settings (Postgres standard_conforming_strings off,
//   MySQL NO_BACKSLASH_ESCAPES or ANSI_QUOTES, SQL Server QUOTED_IDENTIFIER
//   off) can mislex a statement.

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
const MSSQL_UNRESERVED_STATEMENT = [
  "DISABLE",
  "ENABLE",
  "RECEIVE",
  "SEND",
  "MOVE",
  "GET",
  "THROW",
];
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
  "SAVE",
  "SET",
  "WITH",
  "OPEN",
  "CLOSE",
  "FETCH",
  "DEALLOCATE",
  "WAITFOR",
  "RAISERROR",
  "PRINT",
  "RETURN",
  "GOTO",
  "BREAK",
  "CONTINUE",
  "CHECKPOINT",
  "RECONFIGURE",
  "SETUSER",
  "REVERT",
  "WRITETEXT",
  "UPDATETEXT",
  "READTEXT",
  // Not reserved in T-SQL: cut only where a new statement can start.
  ...MSSQL_UNRESERVED_STATEMENT,
  // A `GO` line splitScript did not take (count 0 or above MAX_GO_COUNT).
  "GO",
]);
/** Words before which an unreserved word is a name, not a new statement. */
const MSSQL_NAME_AFTER = new Set([
  "SELECT",
  "FROM",
  "JOIN",
  "APPLY",
  "AS",
  "BY",
  "WHERE",
  "AND",
  "OR",
  "NOT",
  "DISTINCT",
  "TOP",
  "INTO",
  "UPDATE",
  "TABLE",
  "IS",
  "IN",
  "LIKE",
  "WHEN",
  "THEN",
  "ELSE",
  "CASE",
  "SET",
  "DECLARE",
  "EXEC",
  "EXECUTE",
]);
/** Statement leaders whose own syntax has a SET clause. */
const MSSQL_SET_CLAUSE = new Set(["UPDATE", "ALTER", "MERGE"]);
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
const MYSQL_GLOBAL_SET = new Set(["GLOBAL", "PERSIST", "PERSIST_ONLY"]);
/** Calls that run SQL elsewhere (linked servers, remote databases). */
const REMOTE_CALLS: Record<DatabaseType, Set<string>> = {
  postgres: new Set(["DBLINK", "DBLINK_EXEC", "DBLINK_SEND_QUERY"]),
  mysql: new Set(),
  mssql: new Set(["OPENQUERY", "OPENROWSET", "OPENDATASOURCE"]),
};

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
      return engine === "mysql" ? mysqlSet(toks) : "write";
    case "PRINT":
      return engine === "mssql" ? "read" : "destructive";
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

/** MySQL SET: server-wide or credential settings in any item are destructive. */
function mysqlSet(toks: Tok[]): StatementKind {
  const w1 = word(toks[1]);
  if (w1 === "PASSWORD" || (w1 === "DEFAULT" && word(toks[2]) === "ROLE"))
    return "destructive";
  const d = looseDepths(toks);
  for (let i = 1; i < toks.length; i++) {
    if (d[i] !== 0 || (i > 1 && !isPunct(toks[i - 1], ","))) continue;
    const t = toks[i] as Tok;
    if (
      MYSQL_GLOBAL_SET.has(word(t)) ||
      t.up.startsWith("@@GLOBAL") ||
      t.up.startsWith("@@PERSIST")
    )
      return "destructive";
  }
  return "write";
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

/**
 * Whether `toks` is one routine definition whose body holds `;`: Postgres
 * `CREATE … BEGIN ATOMIC`, MySQL `CREATE|ALTER … PROCEDURE|FUNCTION|TRIGGER|
 * EVENT … BEGIN` (not `begin(`, a routine named begin), a SQL Server module.
 */
function isRoutineBody(engine: DatabaseType, toks: Tok[]): boolean {
  if (engine === "mssql") return isMssqlModule(toks);
  const lead = word(toks[0]);
  const d = looseDepths(toks);
  if (engine === "postgres")
    return (
      lead === "CREATE" &&
      toks.some(
        (t, i) =>
          d[i] === 0 && word(t) === "BEGIN" && word(toks[i + 1]) === "ATOMIC"
      )
    );
  if (lead !== "CREATE" && lead !== "ALTER") return false;
  let kindSeen = false;
  for (let i = 1; i < toks.length; i++) {
    if (d[i] !== 0) continue;
    const w = word(toks[i]);
    if (["PROCEDURE", "FUNCTION", "TRIGGER", "EVENT"].includes(w))
      kindSeen = true;
    else if (w === "BEGIN" && !isPunct(toks[i + 1], "(")) return kindSeen;
  }
  return false;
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
  let leader = word(toks[from]);
  for (let i = from + 1; i < toks.length; i++) {
    if (d[i] !== 0) continue;
    const prev = toks[i - 1] as Tok;
    const w = word(toks[i]);
    let cut =
      MSSQL_STATEMENT.has(w) &&
      !MSSQL_NOT_AFTER.has(prev.up) &&
      // `SET` belongs to UPDATE … SET, ALTER … SET, MERGE … UPDATE SET.
      !(w === "SET" && MSSQL_SET_CLAUSE.has(leader)) &&
      // `OFFSET … ROWS FETCH NEXT …`.
      !(w === "FETCH" && (prev.up === "ROWS" || prev.up === "ROW")) &&
      // A CTE (`WITH name AS (` / `WITH name (cols) AS`), not a hint.
      !(
        w === "WITH" &&
        !(
          (toks[i + 1]?.kind === "word" || toks[i + 1]?.kind === "quoted") &&
          (word(toks[i + 2]) === "AS" || isPunct(toks[i + 2], "("))
        )
      ) &&
      !(
        MSSQL_UNRESERVED_STATEMENT.includes(w) &&
        ((prev.kind === "punct" && prev.up !== ")") ||
          MSSQL_NAME_AFTER.has(word(prev)))
      );
    // A label (`name:`) starts a statement too.
    if (
      !cut &&
      toks[i]?.kind === "word" &&
      isPunct(toks[i + 1], ":") &&
      !isPunct(toks[i + 2], ":")
    )
      cut = true;
    if (cut) {
      cuts.push(i);
      leader = w;
    }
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
  const routine = isRoutineBody(engine, toks);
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
    const up = t.text.toUpperCase();
    // Remote execution runs SQL this classifier cannot see.
    if (t.kind === "word" && REMOTE_CALLS[engine].has(up)) return "destructive";
    toks.push({ kind: t.kind, up });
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
 * statements, and `read` access confirms nothing: a read session runs on the
 * read-only login, so the engine itself refuses any write (an engine error,
 * reported coded).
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
