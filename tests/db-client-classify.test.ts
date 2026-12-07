import { describe, expect, it } from "vitest";
import {
  classify,
  requiresConfirm,
  type StatementKind,
} from "@/lib/db-client/classify";
import { splitScript } from "@/lib/db-client/split";
import type { DatabaseType } from "@/lib/services";

const texts = (engine: DatabaseType, script: string) =>
  splitScript(engine, script).map((s) => s.text);

describe("splitScript", () => {
  it("splits on semicolons and reports offsets into the script", () => {
    const script = "SELECT 1;\n  SELECT 2 ;\n\n";
    const out = splitScript("postgres", script);
    expect(out).toEqual([
      { text: "SELECT 1", start: 0, end: 8, batch: 0 },
      { text: "SELECT 2", start: 12, end: 20, batch: 0 },
    ]);
    for (const s of out) expect(script.slice(s.start, s.end)).toBe(s.text);
  });

  it("drops empty and comment-only statements", () => {
    expect(texts("postgres", ";; -- nothing\n; /* x */ ;")).toEqual([]);
  });

  it("keeps a leading comment with its statement", () => {
    expect(texts("postgres", "-- why\nSELECT 1; SELECT 2")).toEqual([
      "-- why\nSELECT 1",
      "SELECT 2",
    ]);
  });

  it("does not split on ; inside strings, identifiers or comments", () => {
    expect(
      texts(
        "postgres",
        `SELECT 'a;b', "c;d" -- e;f\nFROM t /* g; /* h; */ i; */; SELECT 2`
      )
    ).toEqual([
      `SELECT 'a;b', "c;d" -- e;f\nFROM t /* g; /* h; */ i; */`,
      "SELECT 2",
    ]);
  });

  it("handles Postgres dollar quotes, tagged or not", () => {
    const fn =
      "CREATE FUNCTION f() RETURNS int AS $body$ BEGIN DELETE FROM t; RETURN 1; END $body$ LANGUAGE plpgsql";
    expect(texts("postgres", `${fn}; DO $$ BEGIN PERFORM 1; END $$;`)).toEqual([
      fn,
      "DO $$ BEGIN PERFORM 1; END $$",
    ]);
  });

  it("treats $1 as a parameter, not a dollar quote", () => {
    expect(texts("postgres", "SELECT $1; SELECT $2")).toEqual([
      "SELECT $1",
      "SELECT $2",
    ]);
  });

  it("honours backslash escapes in Postgres E'' strings only", () => {
    expect(texts("postgres", "SELECT E'it\\'s;'; SELECT 2")).toEqual([
      "SELECT E'it\\'s;'",
      "SELECT 2",
    ]);
    // A standard string ends at the second quote: the backslash is literal.
    expect(texts("postgres", "SELECT 'a\\'; SELECT 2")).toEqual([
      "SELECT 'a\\'",
      "SELECT 2",
    ]);
  });

  it("keeps a Postgres BEGIN ATOMIC body in one statement", () => {
    const fn =
      "CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT CASE WHEN true THEN 1 END; SELECT 2; END";
    expect(texts("postgres", `${fn}; SELECT 3`)).toEqual([fn, "SELECT 3"]);
  });

  it("honours MySQL backslash escapes, # comments and backticks", () => {
    expect(
      texts(
        "mysql",
        "SELECT 'a\\';b', \"c\\\";d\", `e;f` # g;h\nFROM t; SELECT 2"
      )
    ).toEqual([
      "SELECT 'a\\';b', \"c\\\";d\", `e;f` # g;h\nFROM t",
      "SELECT 2",
    ]);
  });

  it("treats MySQL -- as a comment only before whitespace", () => {
    expect(texts("mysql", "SELECT 1--1; SELECT 2")).toEqual([
      "SELECT 1--1",
      "SELECT 2",
    ]);
    expect(texts("mysql", "SELECT 1 -- x;\n; SELECT 2")).toEqual([
      "SELECT 1 -- x;",
      "SELECT 2",
    ]);
  });

  it("does not nest MySQL block comments", () => {
    expect(texts("mysql", "SELECT 1 /* a /* b */; SELECT 2")).toEqual([
      "SELECT 1 /* a /* b */",
      "SELECT 2",
    ]);
  });

  it("follows MySQL DELIMITER changes; routine bodies stay one statement", () => {
    const script = [
      "DELIMITER $$",
      "CREATE PROCEDURE p() BEGIN SELECT 1; DELETE FROM t WHERE id = 1; END$$",
      "DELIMITER ;",
      "CALL p();",
      "",
    ].join("\n");
    expect(texts("mysql", script)).toEqual([
      "CREATE PROCEDURE p() BEGIN SELECT 1; DELETE FROM t WHERE id = 1; END",
      "CALL p()",
    ]);
  });

  it("splits SQL Server batches on GO lines only", () => {
    const script =
      "SELECT 1; SELECT 2\nGO\nSELECT 'GO'\n  go  -- next\nSELECT 3\nGOTO done";
    expect(splitScript("mssql", script).map((s) => [s.text, s.batch])).toEqual([
      ["SELECT 1", 0],
      ["SELECT 2", 0],
      ["SELECT 'GO'", 1],
      ["SELECT 3\nGOTO done", 2],
    ]);
  });

  it("repeats a batch for GO <count>", () => {
    expect(
      splitScript("mssql", "INSERT INTO t VALUES (1)\nGO 3\nSELECT 1").map(
        (s) => [s.text, s.batch]
      )
    ).toEqual([
      ["INSERT INTO t VALUES (1)", 0],
      ["INSERT INTO t VALUES (1)", 1],
      ["INSERT INTO t VALUES (1)", 2],
      ["SELECT 1", 3],
    ]);
  });

  it("leaves a GO count of 0 or above the cap to the engine, classified destructive", () => {
    const out = texts("mssql", "SELECT 1\nGO 5000\nSELECT 2");
    expect(out).toEqual(["SELECT 1\nGO 5000\nSELECT 2"]);
    expect(classify("mssql", out[0] as string)).toBe("destructive");
    expect(texts("mssql", "SELECT 1\nGO 0")).toEqual(["SELECT 1\nGO 0"]);
  });

  it("keeps a MySQL trigger body under DELIMITER //", () => {
    expect(
      texts(
        "mysql",
        "DELIMITER //\nCREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; END//\nDELIMITER ;\nSELECT 1"
      )
    ).toEqual([
      "CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; END",
      "SELECT 1",
    ]);
  });

  it("keeps hostile quoted and unicode names intact", () => {
    expect(
      texts(
        "postgres",
        'DELETE FROM "we""ird;db".t WHERE id = 1; SELECT * FROM données'
      )
    ).toEqual([
      'DELETE FROM "we""ird;db".t WHERE id = 1',
      "SELECT * FROM données",
    ]);
    expect(
      texts("mssql", "UPDATE [a]]b;c] SET x = 1 WHERE id = 1; SELECT 1")
    ).toEqual(["UPDATE [a]]b;c] SET x = 1 WHERE id = 1", "SELECT 1"]);
    expect(texts("mysql", "DELETE FROM `ü;db`.t; SELECT 1")).toEqual([
      "DELETE FROM `ü;db`.t",
      "SELECT 1",
    ]);
  });

  it("does not treat GO as a separator on other engines", () => {
    expect(texts("postgres", "SELECT 1\nGO\nSELECT 2")).toEqual([
      "SELECT 1\nGO\nSELECT 2",
    ]);
  });

  it("handles SQL Server [identifiers], N'' strings and nested comments", () => {
    expect(
      texts("mssql", "SELECT [a;]]b], N'c;d' /* e /* f; */ g; */; SELECT 2")
    ).toEqual(["SELECT [a;]]b], N'c;d' /* e /* f; */ g; */", "SELECT 2"]);
  });

  it("keeps a SQL Server module body to the end of its batch", () => {
    const proc =
      "CREATE OR ALTER PROCEDURE p AS\nBEGIN\n  SELECT 1;\n  DELETE FROM t;\nEND;\nSELECT 2;";
    expect(texts("mssql", `${proc}\nGO\nEXEC p`)).toEqual([proc, "EXEC p"]);
  });

  it("keeps a SQL Server BEGIN … END block together, not BEGIN TRAN", () => {
    expect(
      texts(
        "mssql",
        "BEGIN TRAN; IF 1 = 1 BEGIN DELETE FROM t; SELECT 1; END; COMMIT;"
      )
    ).toEqual([
      "BEGIN TRAN",
      "IF 1 = 1 BEGIN DELETE FROM t; SELECT 1; END",
      "COMMIT",
    ]);
  });
});

const cases: Array<[DatabaseType, string, StatementKind]> = [
  // reads
  ["postgres", "SELECT * FROM t", "read"],
  ["postgres", "select 1", "read"],
  ["postgres", "(SELECT 1) UNION (SELECT 2)", "read"],
  ["postgres", "WITH a AS (SELECT 1) SELECT * FROM a", "read"],
  [
    "postgres",
    "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT * FROM r",
    "read",
  ],
  ["postgres", "VALUES (1), (2)", "read"],
  ["postgres", "TABLE t", "read"],
  ["postgres", "SHOW search_path", "read"],
  ["postgres", "EXPLAIN SELECT * FROM t", "read"],
  ["postgres", "EXPLAIN DELETE FROM t", "read"],
  ["postgres", "EXPLAIN (FORMAT JSON) SELECT * FROM analyze_log", "read"],
  ["postgres", "-- note\nSELECT 1 /* trailing */", "read"],
  ["postgres", "SELECT 'DELETE FROM t' AS x", "read"],
  ["mysql", "SHOW TABLES", "read"],
  ["mysql", "DESCRIBE t", "read"],
  ["mysql", "DESC t", "read"],
  ["mysql", "SELECT * FROM t USE INDEX (ix) WHERE a = 1", "read"],
  ["mssql", "SELECT TOP 10 * FROM [dbo].[t] WITH (NOLOCK)", "read"],
  ["mssql", "WITH a AS (SELECT 1 AS x) SELECT x FROM a", "read"],
  ["mssql", "SELECT 1 FOR XML PATH('')", "read"],

  // SELECT … INTO and locking reads
  ["postgres", "SELECT * INTO t2 FROM t", "destructive"],
  ["mysql", "SELECT * FROM t INTO OUTFILE '/tmp/x'", "destructive"],
  ["mysql", "SELECT a INTO @v FROM t LIMIT 1", "destructive"],
  ["mssql", "SELECT * INTO #tmp FROM t", "destructive"],
  ["postgres", "SELECT * FROM t WHERE id = 1 FOR UPDATE", "write"],
  ["postgres", "SELECT * FROM t FOR NO KEY UPDATE SKIP LOCKED", "write"],
  ["postgres", "SELECT * FROM t FOR SHARE", "write"],
  ["mysql", "SELECT * FROM t LOCK IN SHARE MODE", "write"],
  ["mssql", "SELECT * FROM t WITH (UPDLOCK, ROWLOCK) WHERE id = 1", "write"],
  [
    "postgres",
    "WITH a AS (SELECT * FROM t FOR UPDATE) SELECT * FROM a",
    "write",
  ],

  // writes
  ["postgres", "INSERT INTO t (a) VALUES (1)", "write"],
  [
    "postgres",
    "INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = 2",
    "write",
  ],
  [
    "mysql",
    "INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2",
    "write",
  ],
  ["mysql", "REPLACE INTO t (a) VALUES (1)", "write"],
  ["postgres", "UPDATE t SET x = 1 WHERE id = 1", "write"],
  ["postgres", "DELETE FROM t WHERE id = 1", "write"],
  [
    "postgres",
    "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE WHEN NOT MATCHED THEN INSERT VALUES (s.id)",
    "write",
  ],
  [
    "mssql",
    "MERGE t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = s.a WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id);",
    "write",
  ],
  ["postgres", "CREATE TABLE t (id int PRIMARY KEY)", "write"],
  ["postgres", "CREATE INDEX ix ON t (a)", "write"],
  ["mssql", "CREATE PROCEDURE p AS DELETE FROM t", "write"],
  ["mysql", "CREATE PROCEDURE p() BEGIN SELECT 1; DELETE FROM t; END", "write"],
  [
    "postgres",
    "WITH a AS (SELECT 1) UPDATE t SET x = 1 WHERE id IN (SELECT * FROM a)",
    "write",
  ],
  [
    "postgres",
    "WITH d AS (DELETE FROM t WHERE id = 1 RETURNING *) SELECT * FROM d",
    "write",
  ],
  ["mssql", "INSERT INTO t (a) SELECT a FROM u WHERE b = 1", "write"],
  ["mssql", "UPDATE t SET a = 1 OUTPUT inserted.a WHERE id = 1", "write"],

  // session and transaction control (documented choices)
  ["postgres", "BEGIN", "write"],
  ["postgres", "COMMIT", "write"],
  ["postgres", "ROLLBACK", "write"],
  ["postgres", "SAVEPOINT s1", "write"],
  ["postgres", "SET search_path TO app", "write"],
  ["mysql", "START TRANSACTION", "write"],
  ["mysql", "SET @x = 1", "write"],
  ["mysql", "SET NAMES utf8mb4", "write"],
  ["mysql", "/*!40101 SET NAMES utf8 */", "write"],
  ["mssql", "BEGIN TRANSACTION", "write"],
  ["mssql", "SET NOCOUNT ON", "write"],
  ["mssql", "DECLARE @x int = 1", "write"],
  ["postgres", "ROLLBACK PREPARED 'tx1'", "destructive"],
  ["mysql", "SET GLOBAL max_connections = 10", "destructive"],
  ["mysql", "SET @@global.max_connections = 10", "destructive"],
  ["mysql", "USE other_db", "destructive"],
  ["mssql", "USE other_db", "destructive"],
  ["mysql", "RESET MASTER", "destructive"],

  // destructive
  ["postgres", "UPDATE t SET x = 1", "destructive"],
  ["postgres", "DELETE FROM t", "destructive"],
  ["postgres", "DELETE FROM t RETURNING *", "destructive"],
  [
    "postgres",
    "UPDATE t SET x = (SELECT y FROM u WHERE u.id = 1)",
    "destructive",
  ],
  ["postgres", "DELETE FROM t -- WHERE id = 1", "destructive"],
  ["postgres", "DELETE FROM t /* WHERE id = 1 */", "destructive"],
  ["postgres", "UPDATE t SET note = 'WHERE id = 1'", "destructive"],
  ["mssql", "UPDATE [t] SET [where] = 1", "destructive"],
  ["mysql", "UPDATE t SET `where` = 1", "destructive"],
  ["mssql", "DELETE TOP (10) FROM t", "destructive"],
  ["postgres", "WITH a AS (SELECT 1) DELETE FROM t", "destructive"],
  [
    "postgres",
    "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d",
    "destructive",
  ],
  [
    "postgres",
    "WITH u AS (UPDATE t SET x = 1 RETURNING *) INSERT INTO log SELECT * FROM u",
    "destructive",
  ],
  ["postgres", "DROP TABLE t", "destructive"],
  ["postgres", "TRUNCATE t", "destructive"],
  ["postgres", "ALTER TABLE t ADD COLUMN c int", "destructive"],
  ["mysql", "RENAME TABLE a TO b", "destructive"],
  ["postgres", "GRANT SELECT ON t TO r", "destructive"],
  ["postgres", "REVOKE SELECT ON t FROM r", "destructive"],
  ["mssql", "DENY SELECT ON t TO r", "destructive"],
  ["postgres", "CREATE OR REPLACE VIEW v AS SELECT 1", "destructive"],
  ["mssql", "EXEC sp_who", "destructive"],
  ["mssql", "EXECUTE ('SELECT 1')", "destructive"],
  ["mssql", "sp_who", "destructive"],
  ["mysql", "CALL p()", "destructive"],
  ["postgres", "CALL p()", "destructive"],
  ["postgres", "DO $$ BEGIN END $$", "destructive"],
  ["postgres", "COPY t FROM '/tmp/x'", "destructive"],
  ["postgres", "EXPLAIN ANALYZE SELECT 1", "destructive"],
  ["postgres", "EXPLAIN (ANALYZE, BUFFERS) SELECT 1", "destructive"],
  ["postgres", "EXPLAIN ANALYSE SELECT 1", "destructive"],
  ["mysql", "EXPLAIN ANALYZE SELECT 1", "destructive"],
  ["postgres", "VACUUM FULL t", "destructive"],
  ["postgres", "frobnicate the table", "destructive"],
  ["postgres", "", "destructive"],
  ["postgres", "-- only a comment", "destructive"],
  ["postgres", "SELECT 'unterminated", "destructive"],
  ["postgres", "SELECT (1", "destructive"],
  ["mssql", "IF 1 = 1 BEGIN DELETE FROM t WHERE id = 1 END", "destructive"],
  ["mssql", "BEGIN TRY SELECT 1 END TRY BEGIN CATCH END CATCH", "destructive"],
  ["mssql", "INSERT INTO t EXEC p", "destructive"],
  ["mssql", "BULK INSERT t FROM 'x.csv'", "destructive"],
  ["mysql", "/*!50000 DROP TABLE t */", "destructive"],

  // several statements in one text (SQL Server needs no separator)
  ["mssql", "SELECT 1\nDROP TABLE t", "destructive"],
  ["mssql", "SELECT 1\nDELETE FROM t", "destructive"],
  ["mssql", "DELETE FROM t\nSELECT * FROM u WHERE id = 1", "destructive"],
  ["mssql", "DECLARE @x int = 1\nSELECT @x", "write"],
  ["postgres", "SELECT 1; DROP TABLE t", "destructive"],

  // hostile names
  ["postgres", 'DELETE FROM "we""ird;db".t WHERE id = 1', "write"],
  ["postgres", 'DELETE FROM "where"', "destructive"],
  ["mssql", "UPDATE [a]]b;c] SET x = 1 WHERE id = 1", "write"],
  ["mysql", "DELETE FROM `ü;db`.t", "destructive"],
  ["postgres", "SELECT * FROM données", "read"],
  ["mssql", "SELECT * FROM [données ]]x]", "read"],
  ["postgres", "SELECT 1 /* unterminated", "destructive"],
  ["postgres", "UPDATE t SET a = 1 WHERE CURRENT OF c", "write"],
];

describe("classify", () => {
  it.each(cases)("%s: %s → %s", (engine, sql, kind) => {
    expect(classify(engine, sql)).toBe(kind);
  });

  it("classifies every statement of a split script", () => {
    const kinds = splitScript(
      "postgres",
      "SELECT 1; UPDATE t SET a = 1 WHERE id = 2; DELETE FROM t; DO $$ BEGIN DELETE FROM t; END $$"
    ).map((s) => classify("postgres", s.text));
    expect(kinds).toEqual(["read", "write", "destructive", "destructive"]);
  });
});

describe("requiresConfirm", () => {
  const read = ["SELECT 1"];
  const write = ["SELECT 1", "UPDATE t SET a = 1 WHERE id = 1"];
  const destructive = [{ text: "SELECT 1" }, { text: "DELETE FROM t" }];

  it("full access: only destructive statements need the typed confirm", () => {
    expect(requiresConfirm("postgres", read, "full", false)).toBe(false);
    expect(requiresConfirm("postgres", write, "full", false)).toBe(false);
    expect(requiresConfirm("postgres", destructive, "full", false)).toBe(true);
  });

  it("admin/infra elevation in a read-only environment: every non-read statement", () => {
    for (const access of ["full", "read"] as const) {
      expect(requiresConfirm("postgres", read, access, true)).toBe(false);
      expect(requiresConfirm("postgres", write, access, true)).toBe(true);
      expect(requiresConfirm("postgres", destructive, access, true)).toBe(true);
    }
  });

  it("read access without elevation: nothing is confirmable", () => {
    expect(requiresConfirm("postgres", destructive, "read", false)).toBe(false);
  });

  it("an empty run needs no confirm", () => {
    expect(requiresConfirm("mssql", [], "full", true)).toBe(false);
  });
});
