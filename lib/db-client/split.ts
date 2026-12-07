import type { DatabaseType } from "@/lib/services";

// A dialect-aware SQL lexer and the script splitter built on it (spec: DB
// client, "Statement classification"). The lexer only tells strings, quoted
// identifiers, comments and words apart; the splitter cuts a script into the
// statements and batches the drivers run, handling the client directives the
// drivers reject (`GO` on SQL Server, `DELIMITER` on MySQL) itself. Pure.
//
// Lexing follows each engine's default settings: Postgres with
// standard_conforming_strings on (backslashes only escape inside E'…'),
// MySQL without NO_BACKSLASH_ESCAPES or ANSI_QUOTES ("…" is a string),
// SQL Server with QUOTED_IDENTIFIER on. Postgres and SQL Server nest block
// comments, MySQL does not; MySQL `/*!…*/` and MariaDB `/*M!…*/` comments
// hold code the server runs, so their content is lexed as code.

export type SqlTokenKind =
  | "word"
  | "string"
  | "quoted"
  | "comment"
  | "space"
  | "punct"
  | "other";

export type SqlToken = {
  kind: SqlTokenKind;
  text: string;
  start: number;
  end: number;
  /** A string, quoted identifier or comment that runs to the end. */
  unterminated?: boolean;
};

export type ScriptStatement = {
  text: string;
  start: number;
  end: number;
  /** SQL Server batch (between `GO` lines); always 0 on other engines. */
  batch: number;
};

type LexState = { execComment: boolean };

const SPACE = /\s/;
const WORD_START = /[\p{L}_]/u;
const WORD_CHAR: Record<DatabaseType, RegExp> = {
  postgres: /[\p{L}\p{N}_$]/u,
  mysql: /[\p{L}\p{N}_$@]/u,
  mssql: /[\p{L}\p{N}_$@#]/u,
};
const DOLLAR_TAG = /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u;
// MySQL `/*!NNNNN …` and MariaDB `/*M!NNNNNN …` comments: code the server runs.
const MYSQL_EXEC_COMMENT = /^\/\*M?!\d*/;
/** `GO`, `GO 5`, optionally followed by a line comment (sqlcmd). */
const GO_LINE = /^[ \t]*go(?:[ \t]+(\d+))?[ \t]*(?:--.*)?\r?$/i;
const DELIMITER_LINE = /^[ \t]*delimiter[ \t]+(\S+)/i;
/** Highest `GO <count>` honoured; a larger count is left to the engine. */
export const MAX_GO_COUNT = 1000;

function lineEnd(s: string, i: number): number {
  const n = s.indexOf("\n", i);
  return n < 0 ? s.length : n;
}

function blockCommentEnd(
  s: string,
  i: number,
  nested: boolean
): { end: number; unterminated: boolean } {
  let depth = 1;
  let j = i + 2;
  while (j < s.length) {
    if (s[j] === "*" && s[j + 1] === "/") {
      depth--;
      j += 2;
      if (depth === 0) return { end: j, unterminated: false };
      continue;
    }
    if (nested && s[j] === "/" && s[j + 1] === "*") {
      depth++;
      j += 2;
      continue;
    }
    j++;
  }
  return { end: s.length, unterminated: true };
}

/** A quoted run from `s[i]` (the opening quote); doubled `close` escapes. */
function quotedEnd(
  s: string,
  i: number,
  close: string,
  backslash: boolean
): { end: number; unterminated: boolean } {
  let j = i + 1;
  while (j < s.length) {
    const c = s[j];
    if (backslash && c === "\\") {
      j += 2;
      continue;
    }
    if (c === close) {
      if (s[j + 1] === close) {
        j += 2;
        continue;
      }
      return { end: j + 1, unterminated: false };
    }
    j++;
  }
  return { end: s.length, unterminated: true };
}

function token(
  kind: SqlTokenKind,
  s: string,
  start: number,
  end: number,
  unterminated = false
): SqlToken {
  const t: SqlToken = { kind, text: s.slice(start, end), start, end };
  if (unterminated) t.unterminated = true;
  return t;
}

/** The token starting at `s[i]`. Whitespace stops after a line break. */
function scanToken(
  engine: DatabaseType,
  s: string,
  i: number,
  state: LexState
): SqlToken {
  const c = s[i] as string;
  const n = s[i + 1];
  if (SPACE.test(c)) {
    let j = i;
    while (j < s.length && SPACE.test(s[j] as string)) {
      j++;
      if (s[j - 1] === "\n") break;
    }
    return token("space", s, i, j);
  }
  if (c === "-" && n === "-") {
    // MySQL needs whitespace (or a control character) after `--`.
    const after = s[i + 2];
    if (
      engine !== "mysql" ||
      after === undefined ||
      after.charCodeAt(0) <= 0x20 ||
      SPACE.test(after)
    )
      return token("comment", s, i, lineEnd(s, i));
  }
  if (c === "#" && engine === "mysql")
    return token("comment", s, i, lineEnd(s, i));
  if (c === "/" && n === "*") {
    if (engine === "mysql") {
      const exec = MYSQL_EXEC_COMMENT.exec(s.slice(i, i + 12))?.[0];
      if (exec && !state.execComment) {
        state.execComment = true;
        return token("comment", s, i, i + exec.length);
      }
    }
    const { end, unterminated } = blockCommentEnd(s, i, engine !== "mysql");
    return token("comment", s, i, end, unterminated);
  }
  if (c === "*" && n === "/" && state.execComment) {
    state.execComment = false;
    return token("comment", s, i, i + 2);
  }
  if (c === "'") {
    const { end, unterminated } = quotedEnd(s, i, "'", engine === "mysql");
    return token("string", s, i, end, unterminated);
  }
  if (c === '"') {
    const mysql = engine === "mysql";
    const { end, unterminated } = quotedEnd(s, i, '"', mysql);
    return token(mysql ? "string" : "quoted", s, i, end, unterminated);
  }
  if (c === "`" && engine === "mysql") {
    const { end, unterminated } = quotedEnd(s, i, "`", false);
    return token("quoted", s, i, end, unterminated);
  }
  if (c === "[" && engine === "mssql") {
    const { end, unterminated } = quotedEnd(s, i, "]", false);
    return token("quoted", s, i, end, unterminated);
  }
  if (engine === "postgres") {
    if (c === "$") {
      const tag = DOLLAR_TAG.exec(s.slice(i, i + 64))?.[0];
      if (tag) {
        const close = s.indexOf(tag, i + tag.length);
        return close < 0
          ? token("string", s, i, s.length, true)
          : token("string", s, i, close + tag.length);
      }
    }
    if ((c === "e" || c === "E") && n === "'") {
      const { end, unterminated } = quotedEnd(s, i + 1, "'", true);
      return token("string", s, i, end, unterminated);
    }
  }
  const wordChar = WORD_CHAR[engine];
  if (
    WORD_START.test(c) ||
    (c === "@" && engine !== "postgres") ||
    (c === "#" && engine === "mssql")
  ) {
    let j = i + 1;
    while (j < s.length && wordChar.test(s[j] as string)) j++;
    return token("word", s, i, j);
  }
  if (/\d/.test(c)) {
    let j = i + 1;
    while (j < s.length && /[\p{L}\p{N}_.]/u.test(s[j] as string)) j++;
    return token("other", s, i, j);
  }
  return token("punct", s, i, i + 1);
}

/** Every token of `sql`, whitespace and comments included. */
export function lexSql(engine: DatabaseType, sql: string): SqlToken[] {
  const out: SqlToken[] = [];
  const state: LexState = { execComment: false };
  let i = 0;
  while (i < sql.length) {
    const t = scanToken(engine, sql, i, state);
    out.push(t);
    i = t.end;
  }
  return out;
}

/** The next token's text after `i`, skipping whitespace and comments. */
function nextToken(engine: DatabaseType, s: string, i: number): string {
  const state: LexState = { execComment: false };
  let j = i;
  while (j < s.length) {
    const t = scanToken(engine, s, j, state);
    if (t.kind !== "space" && t.kind !== "comment") return t.text;
    j = t.end;
  }
  return "";
}

/** The next word after `i`, upper-cased, skipping whitespace and comments. */
function nextWord(engine: DatabaseType, s: string, i: number): string {
  const state: LexState = { execComment: false };
  let j = i;
  while (j < s.length) {
    const t = scanToken(engine, s, j, state);
    if (t.kind === "word") return t.text.toUpperCase();
    if (t.kind !== "space" && t.kind !== "comment") return "";
    j = t.end;
  }
  return "";
}

const MSSQL_MODULES = new Set([
  "PROC",
  "PROCEDURE",
  "FUNCTION",
  "TRIGGER",
  "VIEW",
]);
const MSSQL_NOT_BLOCK = new Set([
  "TRAN",
  "TRANSACTION",
  "DISTRIBUTED",
  "DIALOG",
  "CONVERSATION",
]);

/** `CREATE [OR ALTER] PROC|FUNCTION|TRIGGER|VIEW` or `ALTER` of one. */
function isMssqlModuleStart(words: string[]): boolean {
  const [a, b, c, d] = words;
  if (a === "CREATE")
    return (
      MSSQL_MODULES.has(b ?? "") ||
      (b === "OR" && c === "ALTER" && MSSQL_MODULES.has(d ?? ""))
    );
  return a === "ALTER" && MSSQL_MODULES.has(b ?? "");
}

/**
 * Splits a script into statements. A statement ends at the delimiter (`;`,
 * or the MySQL `DELIMITER` in effect) outside strings, identifiers and
 * comments; its text runs from its first non-blank character (leading
 * comments included) to its last, without the delimiter. Statements holding
 * only comments are dropped.
 *
 * - SQL Server: a line holding only `GO [count]` ends the batch (the count,
 *   up to MAX_GO_COUNT, repeats it, as sqlcmd does; the repeated entries
 *   share `start`/`end`, so callers must not key statements on offsets). A
 *   module definition
 *   (`CREATE [OR ALTER] PROCEDURE|FUNCTION|TRIGGER|VIEW`, `ALTER …`) runs to
 *   the end of its batch, and `;` inside `BEGIN … END` / `CASE … END` does
 *   not split. Statements of one batch share variables: run them as one batch.
 * - MySQL: a line starting with `DELIMITER <d>` changes the delimiter, so
 *   routine bodies stay one statement. The delimiter does not split inside
 *   an executable comment (`/*!…`, `/*M!…`).
 * - Postgres: a `CREATE FUNCTION|PROCEDURE … BEGIN ATOMIC … END` body stays
 *   one statement, as psql keeps it. Only `BEGIN ATOMIC` outside parentheses
 *   opens a body: `begin` is a valid function, parameter or column name.
 */
export function splitScript(
  engine: DatabaseType,
  script: string
): ScriptStatement[] {
  const out: ScriptStatement[] = [];
  const state: LexState = { execComment: false };
  let batch = 0;
  let batchFirst = 0;
  let delimiter = ";";
  let start = -1;
  let end = -1;
  let hasCode = false;
  let words: string[] = [];
  let depth = 0;
  let moduleBody = false;
  let parens = 0;
  let prev = "";

  const flush = () => {
    if (hasCode)
      out.push({ text: script.slice(start, end), start, end, batch });
    start = -1;
    end = -1;
    hasCode = false;
    words = [];
    depth = 0;
    moduleBody = false;
    parens = 0;
    prev = "";
  };
  const endBatch = (count: number) => {
    flush();
    const statements = out.slice(batchFirst);
    if (statements.length === 0) return;
    for (let r = 1; r < count; r++)
      for (const s of statements) out.push({ ...s, batch: batch + r });
    batch += count;
    batchFirst = out.length;
  };
  const track = (word: string, after: number) => {
    if (words.length < 6) words.push(word);
    if (engine === "mssql") {
      if (!moduleBody && isMssqlModuleStart(words)) moduleBody = true;
      if (word === "BEGIN") {
        if (!MSSQL_NOT_BLOCK.has(nextWord(engine, script, after))) depth++;
      } else if (word === "CASE") depth++;
      else if (word === "END" && depth > 0) {
        if (nextWord(engine, script, after) !== "CONVERSATION") depth--;
      }
    } else if (engine === "postgres") {
      const routine =
        words[0] === "CREATE" &&
        (words.includes("FUNCTION") || words.includes("PROCEDURE"));
      if (!routine) return;
      // SQL-standard bodies hold no nested compound blocks; inside one,
      // `begin` is a name unless BEGIN ATOMIC, and a qualified (`t.end`) or
      // called (`end(…)`) CASE/END is a name too. CASE … END stay balanced.
      if (word === "BEGIN") {
        if (
          (depth > 0 || parens === 0) &&
          nextWord(engine, script, after) === "ATOMIC"
        )
          depth++;
      } else if ((word === "CASE" || word === "END") && depth > 0) {
        if (prev === "." || nextToken(engine, script, after) === "(") return;
        depth += word === "CASE" ? 1 : -1;
      }
    }
  };

  let i = 0;
  while (i < script.length) {
    if ((i === 0 || script[i - 1] === "\n") && !state.execComment) {
      const line = script.slice(i, lineEnd(script, i));
      if (engine === "mssql") {
        const go = GO_LINE.exec(line);
        const count = go ? Number(go[1] ?? 1) : 0;
        if (count >= 1 && count <= MAX_GO_COUNT) {
          endBatch(count);
          i += line.length;
          continue;
        }
      } else if (engine === "mysql") {
        const d = DELIMITER_LINE.exec(line)?.[1];
        if (d) {
          flush();
          delimiter = d;
          i += line.length;
          continue;
        }
      }
    }
    if (engine === "mysql") {
      if (!state.execComment && script.startsWith(delimiter, i)) {
        flush();
        i += delimiter.length;
        continue;
      }
    } else if (script[i] === ";" && depth === 0 && !moduleBody) {
      flush();
      i++;
      continue;
    }
    const t = scanToken(engine, script, i, state);
    // MySQL checks a custom delimiter at every character (`END$$`), so code
    // advances one character at a time there.
    const stop =
      engine === "mysql" && (t.kind === "word" || t.kind === "other")
        ? i + 1
        : t.end;
    if (t.kind !== "space") {
      if (start < 0) start = t.start;
      end = stop;
      if (t.kind !== "comment") hasCode = true;
    }
    if (t.kind === "punct") {
      if (t.text === "(") parens++;
      else if (t.text === ")" && parens > 0) parens--;
    }
    if (t.kind === "word" && engine !== "mysql")
      track(t.text.toUpperCase(), t.end);
    if (t.kind !== "space" && t.kind !== "comment") prev = t.text;
    i = stop;
  }
  flush();
  return out;
}
