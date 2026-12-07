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

// Fix round 1: fail-open paths found in review.
const failOpen: Array<[DatabaseType, string, StatementKind]> = [
  // SQL Server statements run together without `;` after a known one
  ["mssql", "SELECT 1\nDISABLE TRIGGER audit_tr ON t", "destructive"],
  ["mssql", "SELECT 1\nENABLE TRIGGER audit_tr ON t", "destructive"],
  ["mssql", "SELECT 1\nWRITETEXT t.c @ptr 'x'", "destructive"],
  ["mssql", "SELECT 1\nUPDATETEXT t.c @ptr 0 NULL 'x'", "destructive"],
  ["mssql", "SELECT 1\nRECONFIGURE", "destructive"],
  ["mssql", "SELECT 1\nSETUSER 'u'", "destructive"],
  ["mssql", "SELECT 1\nCHECKPOINT", "destructive"],
  ["mssql", "SELECT 1\nREVERT", "destructive"],
  ["mssql", "SELECT 1\nSEND ON CONVERSATION @h ('x')", "destructive"],
  ["mssql", "SELECT 1\nMOVE CONVERSATION @h TO @g", "destructive"],
  ["mssql", "SELECT 1\nGET CONVERSATION GROUP @g FROM q", "destructive"],
  ["mssql", "SELECT 1\nOPEN c", "destructive"],
  ["mssql", "SELECT 1\nFETCH NEXT FROM c", "destructive"],
  ["mssql", "SELECT 1\nWAITFOR DELAY '00:00:05'", "destructive"],
  ["mssql", "SELECT 1\nTHROW 50000, 'x', 1", "destructive"],
  ["mssql", "SELECT 1\nmy_label:\nDELETE FROM t WHERE id = 1", "destructive"],
  ["mssql", "SELECT 1\nSET IDENTITY_INSERT t ON", "write"],
  ["mssql", "SELECT 1\nSET @x = 1", "write"],
  [
    "mssql",
    "DELETE FROM t\nRECEIVE TOP (1) * FROM q WHERE conversation_group_id = @g",
    "destructive",
  ],
  ["mssql", "UPDATE t SET a = 1\nSELECT * FROM u WHERE id = 1", "destructive"],
  // continuations that must not cut
  ["mssql", "UPDATE t SET a = 1, b = 2 WHERE id = 1", "write"],
  [
    "mssql",
    "ALTER DATABASE CURRENT SET READ_COMMITTED_SNAPSHOT ON",
    "destructive",
  ],
  [
    "mssql",
    "MERGE t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = s.a;",
    "write",
  ],
  [
    "mssql",
    "SELECT a FROM t ORDER BY a OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY",
    "read",
  ],
  ["mssql", "SELECT CASE WHEN a = 1 THEN 'x' ELSE 'y' END AS k FROM t", "read"],
  ["mssql", "PRINT 'hello'", "read"],
  // PG `begin` is a valid name
  [
    "postgres",
    "CREATE FUNCTION begin() RETURNS int LANGUAGE sql RETURN 1; DROP TABLE t; SELECT 1",
    "destructive",
  ],
  [
    "postgres",
    "CREATE FUNCTION f(begin int) RETURNS int LANGUAGE sql RETURN begin; DROP TABLE t",
    "destructive",
  ],
  [
    "mysql",
    "CREATE FUNCTION begin() RETURNS int RETURN 1; DROP TABLE t",
    "destructive",
  ],
  [
    "postgres",
    "CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END",
    "write",
  ],
  [
    "mysql",
    "CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO BEGIN DELETE FROM t; END",
    "write",
  ],
  // MySQL SET items
  ["mysql", "SET sql_mode = '', GLOBAL max_connections = 10", "destructive"],
  [
    "mysql",
    "SET @@session.a = 1, @@global.max_connections = 10",
    "destructive",
  ],
  ["mysql", "SET SESSION a = 1, PERSIST b = 2", "destructive"],
  ["mysql", "SET DEFAULT ROLE r TO u", "destructive"],
  ["mysql", "SET PASSWORD FOR u = 'x'", "destructive"],
  ["mysql", "SET a = (SELECT 1), b = 2", "write"],
  // executable comments
  ["mysql", "SELECT 1 /*M! INTO OUTFILE '/tmp/x' */", "destructive"],
  ["mysql", "SELECT 1 /*!50000 INTO OUTFILE '/tmp/x' */", "destructive"],
  // remote execution
  ["mssql", "SELECT * FROM OPENQUERY(srv, 'DELETE FROM t')", "destructive"],
  [
    "mssql",
    "SELECT * FROM OPENROWSET('SQLNCLI', 'x', 'SELECT 1')",
    "destructive",
  ],
  [
    "mssql",
    "SELECT * FROM OPENDATASOURCE('SQLNCLI', 'x').db.dbo.t",
    "destructive",
  ],
  ["postgres", "SELECT dblink_exec('conn', 'DELETE FROM t')", "destructive"],
  ["postgres", "SELECT public.dblink_exec('DELETE FROM t')", "destructive"],
];

describe("classify (fix round 1)", () => {
  it.each(failOpen)("%s: %s → %s", (engine, sql, kind) => {
    expect(classify(engine, sql)).toBe(kind);
  });

  it("splits a Postgres script whose function or parameter is named begin", () => {
    expect(
      texts(
        "postgres",
        "CREATE FUNCTION begin() RETURNS int LANGUAGE sql RETURN 1; DROP TABLE t; SELECT 1"
      )
    ).toEqual([
      "CREATE FUNCTION begin() RETURNS int LANGUAGE sql RETURN 1",
      "DROP TABLE t",
      "SELECT 1",
    ]);
    expect(
      texts(
        "postgres",
        "CREATE FUNCTION f(begin int) RETURNS int LANGUAGE sql RETURN begin; DROP TABLE t"
      )
    ).toEqual([
      "CREATE FUNCTION f(begin int) RETURNS int LANGUAGE sql RETURN begin",
      "DROP TABLE t",
    ]);
  });

  it("does not cut a MySQL executable comment on the delimiter", () => {
    expect(texts("mysql", "/*!40101 SET a=1; SET b=2 */; SELECT 1")).toEqual([
      "/*!40101 SET a=1; SET b=2 */",
      "SELECT 1",
    ]);
    expect(texts("mysql", "/*M!100100 SET a=1; SET b=2 */; SELECT 1")).toEqual([
      "/*M!100100 SET a=1; SET b=2 */",
      "SELECT 1",
    ]);
  });
});

describe("fix round 2", () => {
  it.each([
    "SELECT * FROM dblink('c', 'DELETE FROM t RETURNING 1') AS r(x int)",
    "SELECT dblink('c', 'SELECT 1')",
    "SELECT dblink_send_query('c', 'DELETE FROM t')",
    "SELECT ext.dblink('c', 'DELETE FROM t')",
  ])("postgres remote call is destructive: %s", (sql) => {
    expect(classify("postgres", sql)).toBe("destructive");
  });

  it("a name begin inside a BEGIN ATOMIC body does not open a block", () => {
    const body =
      "CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT begin FROM t; END";
    const out = texts("postgres", `${body}; DROP TABLE x`);
    expect(out).toEqual([body, "DROP TABLE x"]);
    expect(classify("postgres", out[1] as string)).toBe("destructive");
  });

  it("a qualified or called end/case inside a BEGIN ATOMIC body is a name", () => {
    const body =
      "CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT t.end FROM t; END";
    expect(texts("postgres", `${body}; SELECT 1`)).toEqual([body, "SELECT 1"]);
    const called =
      "CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT s.case, end(1) FROM s; END";
    expect(texts("postgres", `${called}; SELECT 1`)).toEqual([
      called,
      "SELECT 1",
    ]);
  });

  it("keeps CASE … END expressions balanced inside a BEGIN ATOMIC body", () => {
    const body =
      "CREATE FUNCTION f(a int) RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT CASE WHEN a > 0 THEN 1 ELSE CASE WHEN a < 0 THEN -1 END END; SELECT 2; END";
    const out = texts("postgres", `${body}; DROP TABLE x`);
    expect(out).toEqual([body, "DROP TABLE x"]);
    expect(classify("postgres", out[0] as string)).toBe("write");
  });
});
