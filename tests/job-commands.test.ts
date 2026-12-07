import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildExtractCommand,
  buildMssqlMoveClauses,
  buildPlaceCommand,
  buildRemovePlacedCommand,
  type CommandTargetEnvironment,
  dbBackupExtensionPattern,
  dbOsUser,
  dockerMountsCommand,
  isOnMount,
  mssqlBackupQuery,
  mssqlCreateDatabaseQuery,
  mssqlDropDatabaseQuery,
  mssqlFileListQuery,
  mssqlRenameDatabaseQuery,
  mssqlRestoreQuery,
  mssqlTargetDirsQuery,
  mysqlBackupPipeline,
  mysqlCreateDatabaseQuery,
  mysqlDropDatabaseQuery,
  mysqlQuoteId,
  mysqlRecreateDatabaseQuery,
  mysqlRenameDatabasePipeline,
  mysqlRestorePipeline,
  parseMssqlFileList,
  parseMssqlTargetDirs,
  pgBackupPipeline,
  pgCreateDatabaseQuery,
  pgDropDatabaseQuery,
  pgPsqlPipeline,
  pgQuoteId,
  pgQuoteLiteral,
  pgRecreateDatabasePipeline,
  pgRenameDatabaseQuery,
  pgRestorePipeline,
  pgSharedBackupPipeline,
  pgSharedRestorePipeline,
  sqlBracketId,
  sqlQuoteString,
} from "@/lib/jobs/commands";

// These builders produce the exact text that runs on a customer's database
// server over SSH. The tests assert on the produced command rather than on
// behaviour, because the command IS the behaviour — and the failure mode being
// guarded against is a quoting rule that stops holding.

// Values that a database name, filename or path could carry if any layer above
// stopped validating: shell metacharacters, quote characters that would close
// a SQL literal or identifier early, and newlines.
const HOSTILE = [
  "a'; DROP DATABASE prod; --",
  'a"; DROP DATABASE prod; --',
  "a]; DROP DATABASE [prod",
  "a`whoami`",
  "a$(whoami)",
  "a; rm -rf /",
  "a | tee /etc/passwd",
  "a\nDROP DATABASE prod;",
  "a && reboot",
  "a'",
  'a"',
  "a]",
];

describe("escaping", () => {
  describe("sqlQuoteString (T-SQL literal body)", () => {
    it("doubles a single quote", () => {
      expect(sqlQuoteString("O'Brien")).toBe("O''Brien");
    });

    it("doubles every quote, not only the first", () => {
      expect(sqlQuoteString("'a'b'")).toBe("''a''b''");
    });

    it("leaves a quote-free value untouched", () => {
      expect(sqlQuoteString("/var/opt/mssql/backup/db.bak")).toBe(
        "/var/opt/mssql/backup/db.bak"
      );
    });

    it("leaves an already-escaped value balanced when re-wrapped", () => {
      // The result is embedded in N'...', so an even number of quotes in the
      // body is what keeps the literal from closing early.
      for (const value of HOSTILE) {
        const quotes = sqlQuoteString(value).match(/'/g)?.length ?? 0;
        expect(quotes % 2).toBe(0);
      }
    });
  });

  describe("sqlBracketId (T-SQL [identifier] body)", () => {
    it("doubles a closing bracket", () => {
      expect(sqlBracketId("we]ird")).toBe("we]]ird");
    });

    it("does not touch an opening bracket", () => {
      // Only `]` terminates a bracketed identifier; `[` inside one is literal.
      expect(sqlBracketId("we[ird")).toBe("we[ird");
    });

    it("never leaves a lone bracket that would close the identifier", () => {
      for (const value of HOSTILE) {
        const escaped = sqlBracketId(value);
        // Every `]` must be part of a `]]` pair.
        expect(escaped.replace(/]]/g, "")).not.toContain("]");
      }
    });
  });

  describe("pgQuoteId (Postgres identifier, quotes included)", () => {
    it("wraps in double quotes", () => {
      expect(pgQuoteId("mydb")).toBe('"mydb"');
    });

    it("doubles an embedded double quote", () => {
      expect(pgQuoteId('we"ird')).toBe('"we""ird"');
    });

    it("never lets a value close the identifier early", () => {
      for (const value of HOSTILE) {
        const quoted = pgQuoteId(value);
        expect(quoted.startsWith('"')).toBe(true);
        expect(quoted.endsWith('"')).toBe(true);
        // Strip the wrapper, then the escaped pairs: nothing may remain.
        const body = quoted.slice(1, -1);
        expect(body.replace(/""/g, "")).not.toContain('"');
      }
    });

    it("does not treat a single quote as special", () => {
      // A `'` is ordinary inside a Postgres identifier — escaping it would
      // rename the database to something the operator didn't ask for.
      expect(pgQuoteId("o'brien")).toBe(`"o'brien"`);
    });
  });

  describe("pgQuoteLiteral (Postgres string literal, quotes included)", () => {
    it("wraps in single quotes", () => {
      expect(pgQuoteLiteral("mydb")).toBe("'mydb'");
    });

    it("doubles an embedded single quote", () => {
      expect(pgQuoteLiteral("o'brien")).toBe("'o''brien'");
    });

    it("never lets a value close the literal early", () => {
      for (const value of HOSTILE) {
        const body = pgQuoteLiteral(value).slice(1, -1);
        expect(body.replace(/''/g, "")).not.toContain("'");
      }
    });
  });
});

describe("dbOsUser", () => {
  it("maps each engine to the OS user it runs as", () => {
    expect(dbOsUser("postgres")).toBe("postgres");
    expect(dbOsUser("mssql")).toBe("mssql");
    expect(dbOsUser("mysql")).toBe("mysql");
  });
});

describe("dbBackupExtensionPattern", () => {
  it("matches .bak only for SQL Server", () => {
    expect(dbBackupExtensionPattern("mssql")).toBe("\\.bak");
  });

  it("matches the optional gzip suffix for the SQL-script engines", () => {
    // pg_dump and mysqldump both write a plain script Menara may gzip, so
    // the two share a pattern — and share the restore-side suffix sniffing.
    const pattern = dbBackupExtensionPattern("postgres");
    expect(dbBackupExtensionPattern("mysql")).toBe(pattern);
    const re = new RegExp(`${pattern}$`);
    expect(re.test("heron2.sql")).toBe(true);
    expect(re.test("heron2.sql.gz")).toBe(true);
    expect(re.test("heron2.bak")).toBe(false);
  });
});

describe("Postgres statements", () => {
  describe("pgRecreateDatabasePipeline", () => {
    // Runs the real pipeline under bash with stub psql, pg_dump and pg_restore
    // on PATH that log their argv (and psql its stdin). `psql -c` answers the
    // existence query; `pg_restore -C -l` prints a TOC listing.
    const STUB_PSQL = `#!/bin/bash
for a in "$@"; do [ "$a" = -c ] && { printf '%s' "$STUB_EXISTS"; exit 0; }; done
{ echo "psql $*"; cat; } >> "$STUB_LOG"
`;
    const STUB_PG_DUMP = `#!/bin/bash
echo "pg_dump $*" >> "$STUB_LOG"
[ -n "$STUB_DUMP_FAIL" ] && exit 1
exit 0
`;
    const STUB_PG_RESTORE = `#!/bin/bash
if [ "$1 $2" = "-C -l" ]; then
  printf '%s\\n' ';' '; Selected TOC Entries:' \\
    '3436; 1262 16581 DATABASE - heron2 app_owner' \\
    '3437; 0 0 COMMENT - DATABASE "heron2" app_owner' \\
    '3440; 3079 16590 EXTENSION - citext ' \\
    '3441; 0 0 COMMENT - EXTENSION citext ' \\
    '3438; 0 0 ACL - DATABASE "heron2" app_owner' \\
    '3439; 0 0 DATABASE PROPERTIES - heron2 app_owner'
  exit 0
fi
echo "pg_restore $*" >> "$STUB_LOG"
for a in "$@"; do prev=$cur; cur=$a; [ "$prev" = -L ] && cat "$a" >> "$STUB_LOG"; done
exit 0
`;

    function recreate(env: Record<string, string>) {
      const dir = mkdtempSync(join(tmpdir(), "pg-recreate-"));
      for (const [name, body] of Object.entries({
        psql: STUB_PSQL,
        pg_dump: STUB_PG_DUMP,
        pg_restore: STUB_PG_RESTORE,
      })) {
        writeFileSync(join(dir, name), body, { mode: 0o755 });
      }
      const log = join(dir, "log");
      writeFileSync(log, "");
      const out = spawnSync(
        "bash",
        ["-c", pgRecreateDatabasePipeline("heron2")],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            STUB_LOG: log,
            ...env,
          },
        }
      );
      const result = {
        status: out.status,
        log: readFileSync(log, "utf8").replace(/\/[^ ]*\/db\./g, "<dir>/db."),
      };
      rmSync(dir, { recursive: true });
      return result;
    }

    it("drops with FORCE, then restores only the database-level archive entries", () => {
      const r = recreate({ STUB_EXISTS: "1" });
      expect(r.status).toBe(0);
      expect(r.log).toBe(
        [
          "pg_dump -U postgres -Fc --create --schema-only --exclude-schema=* -f <dir>/db.dump heron2",
          "psql -X -q -v ON_ERROR_STOP=on -U postgres -d postgres",
          'DROP DATABASE IF EXISTS "heron2" WITH (FORCE);',
          "pg_restore -U postgres -d postgres --create --exit-on-error -L <dir>/db.list <dir>/db.dump",
          "3436; 1262 16581 DATABASE - heron2 app_owner",
          '3437; 0 0 COMMENT - DATABASE "heron2" app_owner',
          '3438; 0 0 ACL - DATABASE "heron2" app_owner',
          "3439; 0 0 DATABASE PROPERTIES - heron2 app_owner",
          "",
        ].join("\n")
      );
    });

    it("creates a plain database when none exists, without an archive", () => {
      const r = recreate({ STUB_EXISTS: "" });
      expect(r.status).toBe(0);
      expect(r.log).toBe(
        [
          "psql -v ON_ERROR_STOP=on -U postgres -d postgres",
          'CREATE DATABASE "heron2";',
          "",
        ].join("\n")
      );
    });

    it("never drops the database when the capture fails", () => {
      const r = recreate({ STUB_EXISTS: "1", STUB_DUMP_FAIL: "1" });
      expect(r.status).not.toBe(0);
      expect(r.log).not.toContain("DROP DATABASE");
      expect(r.log).not.toContain("pg_restore");
    });
  });

  it("drops with IF EXISTS and FORCE", () => {
    expect(pgDropDatabaseQuery("heron2")).toBe(
      `DROP DATABASE IF EXISTS "heron2" WITH (FORCE);`
    );
  });

  it("creates with a quoted identifier", () => {
    expect(pgCreateDatabaseQuery("heron2")).toBe(`CREATE DATABASE "heron2";`);
  });

  it("terminates other backends before renaming, sparing its own", () => {
    const query = pgRenameDatabaseQuery("heron2", "heron3");
    expect(query).toContain("pg_terminate_backend(pid)");
    expect(query).toContain("datname = 'heron2'");
    // Without this the statement kills the very session issuing it.
    expect(query).toContain("pid <> pg_backend_pid()");
    expect(query).toContain(`ALTER DATABASE "heron2" RENAME TO "heron3";`);
  });

  it("quotes both sides of a rename as identifiers", () => {
    const query = pgRenameDatabaseQuery('a"b', 'c"d');
    expect(query).toContain(`ALTER DATABASE "a""b" RENAME TO "c""d";`);
  });

  // The WHERE clause compares a VALUE and the ALTER names an IDENTIFIER. They
  // need different escaping, and using one rule for both is the classic bug.
  it("uses literal quoting in WHERE and identifier quoting in ALTER", () => {
    const query = pgRenameDatabaseQuery("o'brien", "smith");
    expect(query).toContain("datname = 'o''brien'");
    expect(query).toContain(`ALTER DATABASE "o'brien" RENAME TO "smith"`);
  });

  describe("pgPsqlPipeline", () => {
    it("stops at the first failing statement", () => {
      expect(pgPsqlPipeline("SELECT 1;")).toContain("-v ON_ERROR_STOP=on");
    });

    it("connects to the postgres maintenance database, not the target", () => {
      // A DROP/CREATE cannot run from inside the database it operates on.
      expect(pgPsqlPipeline("SELECT 1;")).toContain("-d postgres");
    });

    it("passes the query as a single quoted shell argument", () => {
      const cmd = pgPsqlPipeline(pgDropDatabaseQuery("a'; rm -rf /; #"));
      // shq wraps in single quotes and escapes any embedded ones, so the
      // metacharacters never reach the shell as syntax.
      expect(cmd.startsWith("printf '%s\\n' '")).toBe(true);
      expect(cmd).not.toContain("; rm -rf /; #' |");
    });
  });

  describe("pgBackupPipeline", () => {
    it("dumps to a partial file and renames it onto the target", () => {
      expect(pgBackupPipeline("heron2", "/backups/heron2.sql", false)).toBe(
        `tmp='/backups/heron2.sql.partial'; trap 'rm -f -- "$tmp"' EXIT; ` +
          `pg_dump -U postgres --clean --if-exists 'heron2' > "$tmp" && ` +
          `mv -f -- "$tmp" '/backups/heron2.sql'`
      );
    });

    it("pipes through gzip with pipefail when compressing", () => {
      const cmd = pgBackupPipeline("heron2", "/backups/heron2.sql.gz", true);
      // Without pipefail, a failed pg_dump is masked by gzip's exit 0 and the
      // run is recorded as a success with a truncated backup.
      expect(cmd.startsWith("set -o pipefail; ")).toBe(true);
      expect(cmd).toContain(`| gzip > "$tmp"`);
      expect(cmd).toContain(`mv -f -- "$tmp" '/backups/heron2.sql.gz'`);
    });

    // Runs the real pipeline against a stub pg_dump on PATH.
    function runBackup(stub: string): {
      status: number | null;
      files: string[];
    } {
      const dir = mkdtempSync(join(tmpdir(), "pg-backup-"));
      const bin = join(dir, "pg_dump");
      writeFileSync(bin, `#!/usr/bin/env bash\n${stub}\n`);
      chmodSync(bin, 0o755);
      const target = join(dir, "out", "heron2.sql.gz");
      spawnSync("mkdir", [join(dir, "out")]);
      const out = spawnSync(
        "bash",
        ["-c", pgBackupPipeline("heron2", target, true)],
        {
          encoding: "utf8",
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        }
      );
      const files = readdirSync(join(dir, "out"));
      const result = { status: out.status, files };
      if (files.includes("heron2.sql.gz")) {
        const gz = spawnSync("gunzip", ["-c", target], { encoding: "utf8" });
        expect(gz.stdout).toBe("SELECT 1;\n");
      }
      rmSync(dir, { recursive: true });
      return result;
    }

    it("leaves no file behind when pg_dump fails", () => {
      const { status, files } = runBackup(
        `echo 'database "heron2" does not exist' >&2; exit 1`
      );
      expect(status).toBe(1);
      expect(files).toEqual([]);
    });

    it("leaves only the finished dump when pg_dump succeeds", () => {
      const { status, files } = runBackup(`echo 'SELECT 1;'`);
      expect(status).toBe(0);
      expect(files).toEqual(["heron2.sql.gz"]);
    });

    it("emits --clean --if-exists so a re-restore doesn't collide", () => {
      expect(pgBackupPipeline("heron2", "/b/c.sql", false)).toContain(
        "--clean --if-exists"
      );
    });

    it("quotes a hostile database name into a single argument", () => {
      const cmd = pgBackupPipeline("a'; rm -rf /", "/b/c.sql", false);
      expect(cmd).toContain(`'a'\\''; rm -rf /'`);
    });
  });

  describe("pgRestorePipeline", () => {
    it("reads a plain .sql dump with cat", () => {
      expect(pgRestorePipeline("heron2", "/b/heron2.sql", false)).toContain(
        "; cat '/b/heron2.sql' | awk "
      );
    });

    it("gunzips a .gz dump through a pipefail pipeline", () => {
      const cmd = pgRestorePipeline("heron2", "/b/heron2.sql.gz", true);
      expect(cmd.startsWith("set -o pipefail; ")).toBe(true);
      expect(cmd).toContain("; gunzip -c '/b/heron2.sql.gz' | awk ");
    });

    it("stops on the first error and discards psql's command tags", () => {
      expect(
        pgRestorePipeline("heron2", "/b/c.sql", false).endsWith(
          "| psql -X -q -v ON_ERROR_STOP=on -U postgres -d 'heron2' > /dev/null"
        )
      ).toBe(true);
    });

    it("aborts when the role list can't be read", () => {
      // An empty role list would make the filter drop every OWNER TO.
      expect(pgRestorePipeline("heron2", "/b/c.sql", false)).toContain(
        `roles=$(psql -X -At -U postgres -d postgres -c 'SELECT rolname FROM pg_roles') || exit 1;`
      );
    });

    it("quotes a hostile source path into a single argument", () => {
      const cmd = pgRestorePipeline("heron2", "/b/a'; rm -rf /.sql", false);
      expect(cmd).toContain(`cat '/b/a'\\''; rm -rf /.sql'`);
    });
  });

  // A shared binding's role owns its database and its password reaches the
  // environment, so replaying or dumping as postgres would run the role's
  // functions as superuser. Nothing in these may connect as postgres.
  describe("shared database pipelines", () => {
    const backups = [
      pgSharedBackupPipeline("cnry_sb", "cnry_sb", "/b/cnry_sb_1.sql", false),
      pgSharedBackupPipeline("cnry_sb", "cnry_sb", "/b/cnry_sb_1.sql.gz", true),
    ];
    const restores = [
      pgSharedRestorePipeline("cnry_sb", "cnry_sb", "/b/cnry_sb_1.sql", false),
      pgSharedRestorePipeline(
        "cnry_sb",
        "cnry_sb",
        "/b/cnry_sb_1.sql.gz",
        true
      ),
    ];

    it("never connect as postgres", () => {
      for (const cmd of [...backups, ...restores]) {
        expect(cmd).not.toMatch(/-U\s*'?postgres/);
        expect(cmd).not.toMatch(/\bpostgres\b/);
      }
    });

    it("dump as the role with --clean --if-exists", () => {
      expect(backups[0]).toContain(
        "pg_dump -U 'cnry_sb' --clean --if-exists 'cnry_sb'"
      );
      expect(backups[1]?.startsWith("set -o pipefail; ")).toBe(true);
    });

    it("restore without dropping or recreating the database", () => {
      for (const cmd of restores) {
        expect(cmd).not.toMatch(/(DROP|CREATE) DATABASE/);
        // The role filter knows only the role itself.
        expect(cmd).toContain("awk -v roles='cnry_sb' ");
      }
    });

    it("reset and replay in one psql -1 session, no separate DROP OWNED call", () => {
      for (const cmd of restores) {
        expect(cmd.match(/\bpsql\b/g)).toHaveLength(1);
        expect(cmd).not.toContain("-c 'DROP OWNED");
        expect(cmd.match(/DROP OWNED BY CURRENT_USER/g)).toHaveLength(1);
        expect(cmd).toContain("{ echo 'DROP OWNED BY CURRENT_USER;'; ");
        expect(cmd).toMatch(
          /; \} \| awk -v roles='cnry_sb' '[\s\S]*' \| psql -X -q -1 -v ON_ERROR_STOP=on -U 'cnry_sb' -d 'cnry_sb' > \/dev\/null$/
        );
        expect(cmd.startsWith("set -o pipefail; ")).toBe(true);
      }
      expect(restores[0]).toContain(
        "{ echo 'DROP OWNED BY CURRENT_USER;'; cat '/b/cnry_sb_1.sql'; }"
      );
      expect(restores[1]).toContain(
        "{ echo 'DROP OWNED BY CURRENT_USER;'; gunzip -c '/b/cnry_sb_1.sql.gz'; }"
      );
    });

    it("check the whole file before touching the database", () => {
      const [plain = "", gz = ""] = restores;
      const session = (cmd: string) => cmd.indexOf("{ echo 'DROP OWNED");
      expect(plain.indexOf("test -r '/b/cnry_sb_1.sql'")).toBeGreaterThan(-1);
      expect(plain.indexOf("test -r")).toBeLessThan(session(plain));
      expect(plain).not.toContain("gunzip -t");
      expect(
        gz.indexOf("gunzip -t '/b/cnry_sb_1.sql.gz' || {")
      ).toBeGreaterThan(-1);
      expect(gz.indexOf("gunzip -t")).toBeLessThan(session(gz));
    });

    it("the role filter keeps the leading DROP OWNED line", () => {
      // The real pipeline up to psql, run against a fixture file.
      const dir = mkdtempSync(join(tmpdir(), "pg-shared-restore-"));
      const source = join(dir, "cnry_sb_1.sql");
      writeFileSync(
        source,
        "ALTER TABLE t OWNER TO postgres;\nALTER TABLE t OWNER TO cnry_sb;\n"
      );
      const cmd = pgSharedRestorePipeline(
        "cnry_sb",
        "cnry_sb",
        source,
        false
      ).replace(/ \| psql .*$/, "");
      const out = spawnSync("bash", ["-c", cmd], { encoding: "utf8" });
      rmSync(dir, { recursive: true });
      expect(out.stdout).toBe(
        "DROP OWNED BY CURRENT_USER;\nALTER TABLE t OWNER TO cnry_sb;\n"
      );
    });

    it("stops before the database on a truncated .gz", () => {
      const dir = mkdtempSync(join(tmpdir(), "pg-shared-restore-"));
      const source = join(dir, "cnry_sb_1.sql.gz");
      const gz = spawnSync("gzip", ["-c"], {
        input: "SELECT 1;\n".repeat(5000),
      }).stdout as Buffer;
      writeFileSync(source, gz.subarray(0, Math.floor(gz.length / 2)));
      // psql swapped for a marker: reaching it would mean the DB was touched.
      const cmd = pgSharedRestorePipeline(
        "cnry_sb",
        "cnry_sb",
        source,
        true
      ).replace(/ \| psql .*$/, " | { cat > /dev/null; echo REACHED; }");
      const out = spawnSync("bash", ["-c", cmd], { encoding: "utf8" });
      rmSync(dir, { recursive: true });
      expect(out.status).not.toBe(0);
      expect(out.stdout).not.toContain("REACHED");
      expect(out.stderr).toContain("is not a complete gzip file");
    });

    it("quote a hostile role or path", () => {
      const cmd = pgSharedRestorePipeline(
        "d",
        "r'; rm -rf /",
        "/b/x'.sql",
        false
      );
      expect(cmd).toContain(`-U 'r'\\''; rm -rf /'`);
      expect(cmd).toContain(`cat '/b/x'\\''.sql'`);
    });
  });

  describe("pgRestorePipeline dump guard", () => {
    // The real pipeline's reader + guard + role filter, psql swapped for a
    // sink that reports what reached it.
    function load(dump: string, gzip = false) {
      const dir = mkdtempSync(join(tmpdir(), "pg-dump-guard-"));
      const source = join(dir, gzip ? "dump.sql.gz" : "dump.sql");
      writeFileSync(
        source,
        gzip
          ? (spawnSync("gzip", ["-c"], { input: dump }).stdout as Buffer)
          : dump
      );
      const cmd = pgRestorePipeline("heron2", source, gzip)
        .replace(/roles=\$\(psql [^)]*\)/, "roles=$(printf '%s\\n' postgres)")
        .replace(/ \| psql .*$/, " | { cat; echo REACHED; }");
      const out = spawnSync("bash", ["-c", cmd], { encoding: "utf8" });
      rmSync(dir, { recursive: true });
      return out;
    }

    for (const line of [
      "\\connect other",
      "\\c other",
      "  \\C other",
      "CREATE DATABASE other;",
      "create   database other;",
      "\tDROP DATABASE IF EXISTS other;",
    ]) {
      it(`refuses ${JSON.stringify(line)}`, () => {
        for (const gzip of [false, true]) {
          const out = load(`SELECT 1;\n${line}\nSELECT 2;\n`, gzip);
          expect(out.status).toBe(3);
          expect(out.stderr).toMatch(
            /restoreDumpUnsupported: (\\connect|CREATE DATABASE|DROP DATABASE)/
          );
          // psql only ever saw what came before the line.
          expect(out.stdout).not.toContain("SELECT 2;");
          expect(out.stdout).not.toContain(line.trim());
        }
      });
    }

    it("passes Menara's own dumps, \\copy, COPY data and look-alikes", () => {
      const dump = [
        "SET statement_timeout = 0;",
        "\\restrict abc",
        "DROP TABLE IF EXISTS public.t;",
        "CREATE TABLE public.t (v text);",
        "COPY public.t (v) FROM stdin;",
        "\\connect inside copy data",
        "CREATE DATABASE inside copy data",
        "\\.",
        "\\copy public.t to stdout",
        "SELECT 'DROP DATABASE x';",
        "CREATE DATABASES_LOOKALIKE;",
        "\\unrestrict abc",
        "",
      ].join("\n");
      const out = load(dump);
      expect(out.status).toBe(0);
      expect(out.stdout).toBe(`${dump}REACHED\n`);
    });
  });

  describe("pgRestorePipeline role filter", () => {
    // Run the real pipeline's reader + awk stage against a dump fixture, with
    // psql swapped for the role list and for a sink, so the test exercises the
    // awk program exactly as it ships.
    function filterDump(dump: string, roles: string[]): string {
      const dir = mkdtempSync(join(tmpdir(), "pg-role-filter-"));
      const source = join(dir, "dump.sql");
      writeFileSync(source, dump);
      const cmd = pgRestorePipeline("heron2", source, false)
        .replace(
          /roles=\$\(psql [^)]*\)/,
          `roles=$(printf '%s\\n' ${roles.map((r) => `'${r}'`).join(" ")})`
        )
        .replace(/ \| psql .*$/, "");
      const out = spawnSync("bash", ["-c", cmd], { encoding: "utf8" });
      rmSync(dir, { recursive: true });
      if (out.status !== 0) throw new Error(out.stderr);
      return out.stdout;
    }

    const DUMP = [
      "CREATE TABLE public.users (id integer, note text);",
      "ALTER TABLE public.users OWNER TO acme;",
      "ALTER TABLE public.orders OWNER TO app;",
      'ALTER FUNCTION public."f"(integer) OWNER TO "acme";',
      "ALTER SCHEMA public OWNER TO pg_database_owner;",
      "COPY public.users (id, note) FROM stdin;",
      "1\tGRANT ALL ON TABLE x TO acme;",
      "\\.",
      "GRANT ALL ON TABLE public.users TO acme;",
      "GRANT SELECT ON TABLE public.users TO app WITH GRANT OPTION;",
      "GRANT SELECT ON TABLE public.users TO app, acme;",
      "GRANT USAGE ON SCHEMA public TO app GRANTED BY acme;",
      "REVOKE ALL ON SCHEMA public FROM PUBLIC;",
      "ALTER DEFAULT PRIVILEGES FOR ROLE acme IN SCHEMA public GRANT ALL ON TABLES TO app;",
      "ALTER DEFAULT PRIVILEGES FOR ROLE app IN SCHEMA public GRANT ALL ON TABLES TO app;",
      "",
    ].join("\n");

    const ROLES = ["postgres", "app", "pg_database_owner"];

    it("drops ownership and privileges naming a missing role", () => {
      const out = filterDump(DUMP, ROLES);
      expect(out).not.toContain("OWNER TO acme;");
      expect(out).not.toContain('OWNER TO "acme";');
      expect(out).not.toContain("GRANT ALL ON TABLE public.users TO acme;");
      expect(out).not.toContain("TO app, acme;");
      expect(out).not.toContain("GRANTED BY acme");
      expect(out).not.toContain("FOR ROLE acme");
    });

    it("keeps statements whose roles all exist", () => {
      const out = filterDump(DUMP, ROLES);
      expect(out).toContain("ALTER TABLE public.orders OWNER TO app;");
      expect(out).toContain("ALTER SCHEMA public OWNER TO pg_database_owner;");
      expect(out).toContain("TO app WITH GRANT OPTION;");
      expect(out).toContain("REVOKE ALL ON SCHEMA public FROM PUBLIC;");
      expect(out).toContain("FOR ROLE app IN SCHEMA public");
      expect(out).toContain("CREATE TABLE public.users");
    });

    it("passes COPY data through even when a row looks like a GRANT", () => {
      expect(filterDump(DUMP, ROLES)).toContain(
        "COPY public.users (id, note) FROM stdin;\n1\tGRANT ALL ON TABLE x TO acme;\n\\.\n"
      );
    });

    it("changes nothing when every role exists", () => {
      expect(filterDump(DUMP, [...ROLES, "acme"])).toBe(DUMP);
    });
  });
});

describe("SQL Server statements", () => {
  it("backs up with the requested compression clause", () => {
    expect(mssqlBackupQuery("heron2", "/b/heron2.bak", true)).toBe(
      `BACKUP DATABASE [heron2] TO DISK = N'/b/heron2.bak' WITH FORMAT, INIT, COMPRESSION, STATS = 5`
    );
    expect(mssqlBackupQuery("heron2", "/b/heron2.bak", false)).toContain(
      "NO_COMPRESSION"
    );
  });

  it("escapes the target path as a literal and the name as an identifier", () => {
    const query = mssqlBackupQuery("we]ird", "/b/o'brien.bak", true);
    expect(query).toContain("BACKUP DATABASE [we]]ird]");
    expect(query).toContain(`TO DISK = N'/b/o''brien.bak'`);
  });

  it("creates with a bracketed identifier", () => {
    expect(mssqlCreateDatabaseQuery("heron2")).toBe(
      "CREATE DATABASE [heron2];"
    );
    expect(mssqlCreateDatabaseQuery("we]ird")).toBe(
      "CREATE DATABASE [we]]ird];"
    );
  });

  describe("mssqlDropDatabaseQuery", () => {
    it("guards on existence so dropping a missing database is a no-op", () => {
      expect(mssqlDropDatabaseQuery("heron2")).toContain(
        "IF DB_ID(N'heron2') IS NOT NULL"
      );
    });

    it("kills connections before dropping", () => {
      const query = mssqlDropDatabaseQuery("heron2");
      const alterAt = query.indexOf("SET SINGLE_USER WITH ROLLBACK IMMEDIATE");
      const dropAt = query.indexOf("DROP DATABASE");
      expect(alterAt).toBeGreaterThan(-1);
      // Order matters: a DROP with live sessions fails.
      expect(alterAt).toBeLessThan(dropAt);
    });

    it("uses literal quoting in DB_ID and bracket quoting in the DDL", () => {
      const query = mssqlDropDatabaseQuery("o'br]ien");
      expect(query).toContain(`IF DB_ID(N'o''br]ien') IS NOT NULL`);
      expect(query).toContain("DROP DATABASE [o'br]]ien];");
    });
  });

  describe("mssqlRenameDatabaseQuery", () => {
    it("kills connections, renames, then restores MULTI_USER", () => {
      expect(mssqlRenameDatabaseQuery("heron2", "heron3")).toBe(
        "ALTER DATABASE [heron2] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n" +
          "ALTER DATABASE [heron2] MODIFY NAME = [heron3];\n" +
          "ALTER DATABASE [heron3] SET MULTI_USER;"
      );
    });

    it("returns the NEW name to MULTI_USER, not the old one", () => {
      // After MODIFY NAME the old identifier no longer resolves, so a
      // MULTI_USER on the source would leave the database stuck single-user.
      const lines = mssqlRenameDatabaseQuery("heron2", "heron3").split("\n");
      expect(lines[2]).toContain("[heron3]");
      expect(lines[2]).not.toContain("[heron2]");
    });

    it("escapes both identifiers", () => {
      const query = mssqlRenameDatabaseQuery("a]b", "c]d");
      expect(query).toContain("[a]]b]");
      expect(query).toContain("[c]]d]");
    });
  });

  describe("mssqlFileListQuery", () => {
    it("reads the file list from the given disk path", () => {
      expect(mssqlFileListQuery("/b/heron2.bak")).toBe(
        `RESTORE FILELISTONLY FROM DISK = N'/b/heron2.bak';`
      );
    });

    it("escapes a quote in the path", () => {
      expect(mssqlFileListQuery("/b/o'brien.bak")).toBe(
        `RESTORE FILELISTONLY FROM DISK = N'/b/o''brien.bak';`
      );
    });
  });

  describe("mssqlRestoreQuery", () => {
    const query = mssqlRestoreQuery("heron3", "/b/heron2.bak", [
      "  MOVE N'heron2' TO N'/var/opt/mssql/data/heron3.mdf'",
    ]);

    it("always passes REPLACE first, then the MOVE clauses", () => {
      expect(query).toContain("WITH\n  REPLACE,\n    MOVE N'heron2'");
    });

    it("runs RESTORE as a plain statement, outside TRY/CATCH", () => {
      // Inside TRY/CATCH only ERROR_MESSAGE() — the LAST error, the generic
      // Msg 3013 — reached the run. As a plain batch run with sqlcmd -b, every
      // message (3634, 3156, 3119, 3013) reaches the output instead.
      expect(query).not.toContain("BEGIN TRY");
      expect(query).not.toContain("BEGIN CATCH");
      expect(query).not.toContain("THROW");
      expect(query).toContain("RESTORE DATABASE [heron3]");
    });

    it("kicks other sessions out first and hands back MULTI_USER in the same batch", () => {
      // RESTORE errors are statement-level, so the MULTI_USER statement still
      // runs after a failed RESTORE, in the session that holds the single-user
      // slot — a separate session could lose that slot to an app pool (5064).
      expect(query).toBe(
        "IF DB_ID(N'heron3') IS NOT NULL\n" +
          "  ALTER DATABASE [heron3] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n" +
          "RESTORE DATABASE [heron3] FROM DISK = N'/b/heron2.bak' WITH\n" +
          "  REPLACE,\n" +
          "    MOVE N'heron2' TO N'/var/opt/mssql/data/heron3.mdf';\n" +
          "IF DB_ID(N'heron3') IS NOT NULL\n" +
          "  ALTER DATABASE [heron3] SET MULTI_USER;"
      );
      expect(query.indexOf("SET MULTI_USER")).toBeGreaterThan(
        query.indexOf("RESTORE DATABASE")
      );
    });

    it("escapes the database name in both quoting styles", () => {
      const hostile = mssqlRestoreQuery("o'br]ien", "/b/c.bak", []);
      expect(hostile).toContain(`DB_ID(N'o''br]ien')`);
      expect(hostile).toContain("[o'br]]ien]");
    });
  });

  describe("mssqlTargetDirsQuery", () => {
    const query = mssqlTargetDirsQuery("heron3");

    it("asks an existing target for its own data and log file first", () => {
      // An existing database keeps its files where they are; only a new one
      // falls back to the instance defaults.
      const exists = query.indexOf("IF DB_ID(N'heron3') IS NOT NULL");
      const files = query.indexOf("sys.master_files");
      const defaults = query.indexOf(
        "SERVERPROPERTY('InstanceDefaultDataPath')"
      );
      expect(exists).toBeGreaterThanOrEqual(0);
      expect(files).toBeGreaterThan(exists);
      expect(defaults).toBeGreaterThan(files);
      expect(query).toContain("type = 0");
      expect(query).toContain("type = 1");
      expect(query).toContain("SERVERPROPERTY('InstanceDefaultLogPath')");
    });

    it("suppresses the row-count line", () => {
      expect(query.startsWith("SET NOCOUNT ON;")).toBe(true);
    });

    it("escapes the database name", () => {
      expect(mssqlTargetDirsQuery("o'brien")).toContain("DB_ID(N'o''brien')");
    });
  });
});

describe("parseMssqlTargetDirs", () => {
  it("takes the directories of an existing target's files", () => {
    expect(
      parseMssqlTargetDirs(
        "file~/var/opt/mssql/data/heron3.mdf~/var/opt/mssql/log/heron3_log.ldf"
      )
    ).toEqual({ data: "/var/opt/mssql/data", log: "/var/opt/mssql/log" });
  });

  it("treats the last / or \\ as the separator in a mixed path", () => {
    // What existing databases on the incident server reported.
    expect(
      parseMssqlTargetDirs(
        "file~/var/opt/mssql/data\\acme_billing.mdf~/var/opt/mssql/data\\acme_billing_log.ldf"
      )
    ).toEqual({ data: "/var/opt/mssql/data", log: "/var/opt/mssql/data" });
  });

  it("takes the directory of a Windows target's files", () => {
    expect(
      parseMssqlTargetDirs("file~D:\\SQL\\Data\\x.mdf~E:\\SQL\\Log\\x_log.ldf")
    ).toEqual({ data: "D:\\SQL\\Data", log: "E:\\SQL\\Log" });
  });

  it("strips trailing separators from the instance defaults", () => {
    expect(
      parseMssqlTargetDirs("default~/var/opt/mssql/data/~/var/opt/mssql/data/")
    ).toEqual({ data: "/var/opt/mssql/data", log: "/var/opt/mssql/data" });
    expect(parseMssqlTargetDirs("default~C:\\Data\\~C:\\Log\\")).toEqual({
      data: "C:\\Data",
      log: "C:\\Log",
    });
  });

  it("trims sqlcmd padding and skips other lines", () => {
    expect(parseMssqlTargetDirs("\n  default ~ /d/ ~ /l/  \n\n")).toEqual({
      data: "/d",
      log: "/l",
    });
  });

  it("returns null when a directory is missing, NULL or empty", () => {
    expect(parseMssqlTargetDirs("")).toBeNull();
    expect(parseMssqlTargetDirs("default~NULL~/l/")).toBeNull();
    expect(parseMssqlTargetDirs("default~/d/~")).toBeNull();
    expect(parseMssqlTargetDirs("file~heron3.mdf~/l/x.ldf")).toBeNull();
    expect(parseMssqlTargetDirs("(1 rows affected)")).toBeNull();
  });
});

describe("parseMssqlFileList", () => {
  const OUTPUT = [
    "heron2~/var/opt/mssql/data/heron2.mdf~D~PRIMARY",
    "heron2_log~/var/opt/mssql/data/heron2_log.ldf~L~NULL",
    "",
    "(2 rows affected)",
  ].join("\n");

  it("parses logical name, physical path and type", () => {
    expect(parseMssqlFileList(OUTPUT)).toEqual([
      {
        logical: "heron2",
        physical: "/var/opt/mssql/data/heron2.mdf",
        type: "D",
      },
      {
        logical: "heron2_log",
        physical: "/var/opt/mssql/data/heron2_log.ldf",
        type: "L",
      },
    ]);
  });

  it("drops sqlcmd's trailing row-count line", () => {
    expect(
      parseMssqlFileList(OUTPUT).some((f) =>
        f.logical.includes("rows affected")
      )
    ).toBe(false);
  });

  it("accepts FILESTREAM and full-text file types", () => {
    expect(parseMssqlFileList("s~/d/s.ndf~S\nf~/d/f.ft~F")).toHaveLength(2);
  });

  it("ignores a row with an unknown type", () => {
    expect(parseMssqlFileList("x~/d/x.dat~Z")).toEqual([]);
  });

  it("ignores a row with too few columns", () => {
    expect(parseMssqlFileList("only~two")).toEqual([]);
  });

  it("trims sqlcmd padding", () => {
    expect(parseMssqlFileList("  heron2  ~  /d/heron2.mdf  ~  d  ")).toEqual([
      { logical: "heron2", physical: "/d/heron2.mdf", type: "D" },
    ]);
  });

  it("returns nothing for empty output, so the caller can raise", () => {
    expect(parseMssqlFileList("")).toEqual([]);
  });
});

describe("buildMssqlMoveClauses", () => {
  const LINUX = { data: "/var/opt/mssql/data", log: "/var/opt/mssql/log" };
  const FILES = [
    {
      logical: "heron2",
      physical: "/var/opt/mssql/data/heron2.mdf",
      type: "D",
    },
    {
      logical: "heron2_log",
      physical: "/var/opt/mssql/data/heron2_log.ldf",
      type: "L",
    },
  ];

  it("renames files after the TARGET database, not the source", () => {
    // Without it, restoring heron2's .bak into heron3 fails with Msg 1834
    // because the stored paths point at heron2's live files.
    expect(buildMssqlMoveClauses(FILES, "heron3", LINUX)).toEqual([
      `  MOVE N'heron2' TO N'/var/opt/mssql/data/heron3.mdf'`,
      `  MOVE N'heron2_log' TO N'/var/opt/mssql/log/heron3_log.ldf'`,
    ]);
  });

  it("moves a Windows backup's files into a Linux target's directories", () => {
    // The 2026-12-07 incident: the backup's own directory became `//…`.
    const dir =
      "C:\\Program Files\\Microsoft SQL Server\\MSSQL15.MSSQLSERVER\\MSSQL\\DATA\\";
    const clauses = buildMssqlMoveClauses(
      [
        {
          logical: "acme_archive",
          physical: `${dir}acme_archive.mdf`,
          type: "D",
        },
        {
          logical: "acme_archive_log",
          physical: `${dir}acme_archive_log.ldf`,
          type: "L",
        },
      ],
      "acme_core",
      { data: "/var/opt/mssql/data", log: "/var/opt/mssql/data" }
    );
    expect(clauses).toEqual([
      `  MOVE N'acme_archive' TO N'/var/opt/mssql/data/acme_core.mdf'`,
      `  MOVE N'acme_archive_log' TO N'/var/opt/mssql/data/acme_core_log.ldf'`,
    ]);
  });

  it("ignores a Linux backup's directory that the target doesn't have", () => {
    const clauses = buildMssqlMoveClauses(
      [
        { logical: "d", physical: "/srv/other-host/data/d.mdf", type: "D" },
        { logical: "l", physical: "/srv/other-host/log/l.ldf", type: "L" },
      ],
      "heron3",
      LINUX
    );
    expect(clauses[0]).toContain("N'/var/opt/mssql/data/heron3.mdf'");
    expect(clauses[1]).toContain("N'/var/opt/mssql/log/heron3_log.ldf'");
    expect(clauses.join("\n")).not.toContain("/srv/other-host");
  });

  it("joins with \\ on a Windows target", () => {
    const clauses = buildMssqlMoveClauses(FILES, "heron3", {
      data: "D:\\SQL\\Data",
      log: "E:\\SQL\\Log",
    });
    expect(clauses).toEqual([
      `  MOVE N'heron2' TO N'D:\\SQL\\Data\\heron3.mdf'`,
      `  MOVE N'heron2_log' TO N'E:\\SQL\\Log\\heron3_log.ldf'`,
    ]);
  });

  it("gives the first data file .mdf and the rest .ndf", () => {
    const clauses = buildMssqlMoveClauses(
      [
        { logical: "a", physical: "/d/a.mdf", type: "D" },
        { logical: "b", physical: "/d/b.ndf", type: "D" },
        { logical: "c", physical: "/d/c.ndf", type: "D" },
      ],
      "heron3",
      LINUX
    );
    expect(clauses[0]).toContain("/var/opt/mssql/data/heron3.mdf");
    expect(clauses[1]).toContain("/var/opt/mssql/data/heron3_1.ndf");
    expect(clauses[2]).toContain("/var/opt/mssql/data/heron3_2.ndf");
  });

  it("numbers additional log files without colliding", () => {
    const clauses = buildMssqlMoveClauses(
      [
        { logical: "l1", physical: "/d/l1.ldf", type: "L" },
        { logical: "l2", physical: "/d/l2.ldf", type: "L" },
      ],
      "heron3",
      LINUX
    );
    expect(clauses[0]).toContain("/var/opt/mssql/log/heron3_log.ldf");
    expect(clauses[1]).toContain("/var/opt/mssql/log/heron3_log_1.ldf");
  });

  it("puts FILESTREAM and full-text files with the data files", () => {
    const clauses = buildMssqlMoveClauses(
      [
        { logical: "a", physical: "/d/a.mdf", type: "D" },
        { logical: "s", physical: "/d/s", type: "S" },
        { logical: "f", physical: "/d/f", type: "F" },
      ],
      "heron3",
      LINUX
    );
    expect(clauses[1]).toContain("/var/opt/mssql/data/heron3_1.ndf");
    expect(clauses[2]).toContain("/var/opt/mssql/data/heron3_2.ndf");
  });

  it("never maps two files onto the same physical path", () => {
    const same = { data: "/d", log: "/d" };
    const clauses = buildMssqlMoveClauses(
      [
        { logical: "a", physical: "/d/a.mdf", type: "D" },
        { logical: "b", physical: "/d/b.ndf", type: "D" },
        { logical: "l1", physical: "/d/l1.ldf", type: "L" },
        { logical: "l2", physical: "/d/l2.ldf", type: "L" },
        { logical: "s", physical: "/d/s.ndf", type: "S" },
      ],
      "heron3",
      same
    );
    const targets = clauses.map((c) => c.split(" TO ")[1]);
    expect(new Set(targets).size).toBe(clauses.length);
  });

  it("escapes quotes in the logical name and the new path", () => {
    const clauses = buildMssqlMoveClauses(
      [{ logical: "o'brien", physical: "/x/x.mdf", type: "D" }],
      "acme'3",
      { data: "/d", log: "/l" }
    );
    expect(clauses[0]).toBe(`  MOVE N'o''brien' TO N'/d/acme''3.mdf'`);
  });

  it("returns nothing for no files", () => {
    expect(buildMssqlMoveClauses([], "heron3", LINUX)).toEqual([]);
  });
});

describe("MySQL/MariaDB statements", () => {
  it("quotes identifiers with backticks, doubling a literal backtick", () => {
    expect(mysqlQuoteId("heron2")).toBe("`heron2`");
    expect(mysqlQuoteId("we`ird")).toBe("`we``ird`");
  });

  it("recreates the schema so a dump loads into an empty target", () => {
    expect(mysqlRecreateDatabaseQuery("heron2")).toBe(
      "DROP DATABASE IF EXISTS `heron2`; CREATE DATABASE `heron2`;"
    );
  });

  it("creates and drops with escaped identifiers", () => {
    expect(mysqlCreateDatabaseQuery("heron2")).toBe(
      "CREATE DATABASE `heron2`;"
    );
    expect(mysqlDropDatabaseQuery("we`ird")).toBe(
      "DROP DATABASE IF EXISTS `we``ird`;"
    );
  });
});

describe("mysqlBackupPipeline", () => {
  it("resolves the dump binary, preferring MariaDB's rename", () => {
    const cmd = mysqlBackupPipeline(
      "heron2",
      "/b/heron2.sql",
      false,
      "root",
      "pw"
    );
    expect(cmd).toContain("command -v mariadb-dump");
    expect(cmd).toContain("command -v mysqldump");
  });

  it("carries the flags that keep stored programs in the dump", () => {
    const cmd = mysqlBackupPipeline(
      "heron2",
      "/b/heron2.sql",
      false,
      "root",
      "pw"
    );
    // Each of these is off by default; omitting one silently drops objects.
    expect(cmd).toContain("--single-transaction");
    expect(cmd).toContain("--routines");
    expect(cmd).toContain("--triggers");
    expect(cmd).toContain("--events");
    // MySQL-only flags MariaDB's dumper rejects outright.
    expect(cmd).not.toContain("--set-gtid-purged");
    expect(cmd).not.toContain("--column-statistics");
  });

  it("sets pipefail only when piping through gzip", () => {
    const compressed = mysqlBackupPipeline(
      "heron2",
      "/b/heron2.sql.gz",
      true,
      "root",
      "pw"
    );
    expect(compressed).toContain("set -o pipefail");
    expect(compressed).toContain(`| gzip > "$tmp"`);
    expect(compressed).toContain(`mv -f -- "$tmp" '/b/heron2.sql.gz'`);

    const plain = mysqlBackupPipeline(
      "heron2",
      "/b/heron2.sql",
      false,
      "root",
      "pw"
    );
    expect(plain).not.toContain("set -o pipefail");
    expect(plain).toContain(`mv -f -- "$tmp" '/b/heron2.sql'`);
  });

  it("keeps the password out of argv", () => {
    const cmd = mysqlBackupPipeline(
      "heron2",
      "/b/x.sql",
      false,
      "root",
      "p@ss"
    );
    expect(cmd).toContain("export MYSQL_PWD='p@ss'");
    expect(cmd).not.toContain("-pp@ss");
  });
});

describe("mysqlRestorePipeline", () => {
  it("gunzips a .gz dump under pipefail", () => {
    const cmd = mysqlRestorePipeline(
      "heron3",
      "/b/heron2.sql.gz",
      true,
      "root",
      "pw"
    );
    expect(cmd).toContain("set -o pipefail");
    expect(cmd).toContain("gunzip -c '/b/heron2.sql.gz' |");
    expect(cmd).toContain("'heron3'");
  });

  it("redirects a plain dump straight in", () => {
    const cmd = mysqlRestorePipeline(
      "heron3",
      "/b/heron2.sql",
      false,
      "root",
      "pw"
    );
    expect(cmd).not.toContain("gunzip");
    expect(cmd).toContain("< '/b/heron2.sql'");
  });
});

describe("mysqlRenameDatabasePipeline", () => {
  const cmd = mysqlRenameDatabasePipeline("heron2", "heron3", "root", "pw");

  it("copies into the new schema and drops the old one", () => {
    // Neither engine has RENAME DATABASE, so the move is create → dump|load →
    // drop. All three must be present or the rename silently loses data.
    expect(cmd).toContain("CREATE DATABASE `heron3`;");
    expect(cmd).toContain("DROP DATABASE IF EXISTS `heron2`;");
    expect(cmd).toContain("$MYSQLDUMP");
    expect(cmd.indexOf("CREATE DATABASE")).toBeLessThan(
      cmd.indexOf("DROP DATABASE")
    );
  });

  it("guards the drop behind the copy so a failure can't destroy the source", () => {
    // With `;` between them a failed copy would still reach the DROP. pipefail
    // is what makes a failing mysqldump fail the dump|load pipeline at all.
    expect(cmd).toContain("set -o pipefail; ");
    expect(cmd).toContain("| \"$MYSQL\" -h 127.0.0.1 -u 'root' 'heron3' && ");
    expect(cmd).toContain("&& \"$MYSQL\" -h 127.0.0.1 -u 'root' -e 'DROP");
  });

  it("rolls the destination back when the copy fails", () => {
    // Otherwise a failed rename strands a half-populated `heron3` behind.
    const rollback = cmd.slice(cmd.lastIndexOf("||"));
    expect(rollback).toContain("DROP DATABASE IF EXISTS `heron3`;");
    expect(rollback).toContain("exit 1");
  });
});

describe("cross-server transfer commands", () => {
  type TestServer = CommandTargetEnvironment["services"][number]["server"];
  const passwordServer: TestServer = {
    host: "10.0.0.1",
    username: "ops",
    password: "s3cr3t",
    auth: "password",
  };
  const keyServer: TestServer = {
    host: "10.0.0.1",
    username: "ops",
    password: null,
    auth: "key",
  };
  const rootServer: TestServer = { ...keyServer, username: "root" };

  function env(
    serviceType: "docker" | "systemd" | "kubernetes",
    dbType: "postgres" | "mssql" | "mysql" = "postgres",
    server: TestServer = passwordServer
  ): CommandTargetEnvironment {
    return {
      id: "env-1",
      services: [
        {
          role: "db",
          serviceType,
          serviceName: "db-svc",
          dbType,
          dbName: "heron2",
          dbBackupPath: "/backups",
          server,
        },
      ],
    };
  }

  describe("buildExtractCommand", () => {
    it("redirects to the SSH-owned temp OUTSIDE the db-shell wrapper", () => {
      // The redirect has to run in the outer SSH-user shell, or the temp lands
      // inside the container / owned by the DB user and SFTP can't read it.
      const cmd = buildExtractCommand(
        env("docker"),
        "/backups/x.sql",
        "/tmp/x"
      );
      expect(cmd.endsWith(" > '/tmp/x'")).toBe(true);
      expect(cmd).toContain("docker exec");
    });

    it("cats the file as the engine's OS user on systemd", () => {
      // The inner `cat` is itself quoted for `bash -c`, so the path shows up
      // double-escaped ('\''…'\''). That nesting is the contract, not noise.
      expect(
        buildExtractCommand(env("systemd", "mssql"), "/backups/x.bak", "/tmp/x")
      ).toBe(
        "printf '%s\\n' 's3cr3t' | sudo -S -u 'mssql' bash -c 'cat '\\''/backups/x.bak'\\''' > '/tmp/x'"
      );
    });

    it("cats the file as the engine's OS user without a password", () => {
      expect(
        buildExtractCommand(
          env("systemd", "mssql", keyServer),
          "/backups/x.bak",
          "/tmp/x"
        )
      ).toBe(
        "sudo -n -u 'mssql' bash -c 'cat '\\''/backups/x.bak'\\''' > '/tmp/x'"
      );
      expect(
        buildExtractCommand(
          env("systemd", "mssql", rootServer),
          "/backups/x.bak",
          "/tmp/x"
        )
      ).toBe(
        "runuser -u 'mssql' -- bash -c 'cat '\\''/backups/x.bak'\\''' > '/tmp/x'"
      );
    });

    it("survives a hostile source path through both quoting layers", () => {
      // A path carrying `'; rm -rf /` has to be neutralised twice: once for
      // the inner `bash -c` string, once for the outer SSH command line. The
      // metacharacters end up inert at both levels.
      expect(
        buildExtractCommand(env("docker"), "/backups/a'; rm -rf /", "/tmp/x")
      ).toBe(
        "docker exec 'db-svc' bash -c 'cat '\\''/backups/a'\\''\\'\\'''\\''; rm -rf /'\\''' > '/tmp/x'"
      );
    });
  });

  describe("buildPlaceCommand", () => {
    it("uses docker cp then fixes the mode", () => {
      const cmd = buildPlaceCommand(env("docker"), "/tmp/x", "/backups/x.sql");
      expect(cmd).toContain("docker cp '/tmp/x' 'db-svc:/backups/x.sql'");
      expect(cmd).toContain("docker exec 'db-svc' chmod 644 '/backups/x.sql'");
    });

    it("streams through exec -i on kubernetes rather than kubectl cp", () => {
      // `kubectl cp` needs a pod name; the app only knows the deployment.
      const cmd = buildPlaceCommand(
        env("kubernetes"),
        "/tmp/x",
        "/backups/x.sql"
      );
      expect(cmd).toContain("kubectl exec -i deploy/'db-svc' -- bash -c");
      expect(cmd).toContain("< '/tmp/x'");
      expect(cmd).not.toContain("kubectl cp");
    });

    it("chowns to the engine's OS user on systemd", () => {
      const cmd = buildPlaceCommand(
        env("systemd", "mssql"),
        "/tmp/x",
        "/backups/x.bak"
      );
      // Without the chown the file lands root-owned and the mssql process
      // can't read the backup it is being asked to restore.
      expect(cmd).toContain("chown mssql:mssql ");
      expect(cmd).toContain("chmod 644 ");
      expect(cmd).toContain("cp '\\''/tmp/x'\\''");
    });

    it("feeds the sudo password on stdin, never as an argument", () => {
      // An argument would land in the remote host's process list.
      const cmd = buildPlaceCommand(env("systemd"), "/tmp/x", "/backups/x.sql");
      expect(cmd.startsWith("printf '%s\\n' 's3cr3t' | sudo -S ")).toBe(true);
    });

    it("places under sudo -n on a key server and directly as root", () => {
      const script =
        "cp '\\''/tmp/x'\\'' '\\''/b/x'\\''; chown postgres:postgres '\\''/b/x'\\''; chmod 644 '\\''/b/x'\\''";
      expect(
        buildPlaceCommand(
          env("systemd", "postgres", keyServer),
          "/tmp/x",
          "/b/x"
        )
      ).toBe(`sudo -n bash -c '${script}'`);
      expect(
        buildPlaceCommand(
          env("systemd", "postgres", rootServer),
          "/tmp/x",
          "/b/x"
        )
      ).toBe(`bash -c '${script}'`);
    });

    it("chains with && so a failed copy doesn't get reported as success", () => {
      expect(buildPlaceCommand(env("docker"), "/tmp/x", "/b/x")).toContain(
        " && "
      );
      expect(buildPlaceCommand(env("kubernetes"), "/tmp/x", "/b/x")).toContain(
        " && "
      );
    });
  });

  describe("buildRemovePlacedCommand", () => {
    it("removes the staged file inside the container on docker", () => {
      expect(buildRemovePlacedCommand(env("docker"), "/backups/x.sql")).toBe(
        "docker exec 'db-svc' rm -f '/backups/x.sql'"
      );
    });

    it("removes via exec on kubernetes", () => {
      expect(buildRemovePlacedCommand(env("kubernetes"), "/b/x")).toBe(
        "kubectl exec deploy/'db-svc' -- rm -f '/b/x'"
      );
    });

    it("removes under sudo on systemd", () => {
      expect(buildRemovePlacedCommand(env("systemd"), "/b/x")).toBe(
        "printf '%s\\n' 's3cr3t' | sudo -S rm -f '/b/x'"
      );
    });

    it("removes under sudo -n on a key server and directly as root", () => {
      expect(
        buildRemovePlacedCommand(env("systemd", "postgres", keyServer), "/b/x")
      ).toBe("sudo -n rm -f '/b/x'");
      expect(
        buildRemovePlacedCommand(env("systemd", "postgres", rootServer), "/b/x")
      ).toBe("rm -f '/b/x'");
    });

    it("uses rm -f so a missing file isn't a failure", () => {
      for (const type of ["docker", "kubernetes", "systemd"] as const) {
        expect(buildRemovePlacedCommand(env(type), "/b/x")).toContain("rm -f");
      }
    });

    it("quotes a hostile destination path", () => {
      const cmd = buildRemovePlacedCommand(env("systemd"), "/b/x'; reboot; #");
      expect(cmd).toContain(`'/b/x'\\''; reboot; #'`);
    });
  });
});

describe("dockerMountsCommand", () => {
  it("inspects the container's mount destinations", () => {
    expect(dockerMountsCommand("acme-postgres")).toBe(
      `docker inspect --format '{{range .Mounts}}{{println .Destination}}{{end}}' 'acme-postgres'`
    );
  });
});

describe("isOnMount", () => {
  const MOUNTS = ["/var/lib/postgresql", "/backups", ""];

  it("accepts the mount point itself and paths below it", () => {
    expect(isOnMount("/backups", MOUNTS)).toBe(true);
    expect(isOnMount("/backups/", MOUNTS)).toBe(true);
    expect(isOnMount("/backups/daily", MOUNTS)).toBe(true);
  });

  it("rejects paths outside every mount", () => {
    // The 10.115 case: the host path, which the container never sees.
    expect(isOnMount("/deployments/acme-membership/backups", MOUNTS)).toBe(
      false
    );
    // A sibling sharing a name prefix is not under the mount.
    expect(isOnMount("/backups2", MOUNTS)).toBe(false);
    expect(isOnMount("/var/opt/mssql/data", [])).toBe(false);
  });

  it("normalizes dot segments before comparing", () => {
    expect(isOnMount("/backups/../etc", MOUNTS)).toBe(false);
    expect(isOnMount("/var/opt/mssql/./data/", ["/var/opt/mssql/"])).toBe(true);
  });

  it("treats a root mount as covering everything", () => {
    expect(isOnMount("/anything", ["/"])).toBe(true);
  });
});
