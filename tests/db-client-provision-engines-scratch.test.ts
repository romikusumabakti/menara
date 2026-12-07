import { spawn, spawnSync } from "node:child_process";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The DB client's logins on real MariaDB and SQL Server engines (spec Goal
// 2), in throwaway containers this suite starts from images already on the
// machine (never pulled), memory-capped and removed by name: the full login
// writes in the database it was granted and nowhere else, holds no global
// or server privilege, the grants quote hostile names, the read-only login
// granted another database reads there but cannot INSERT, SQL Server
// refuses a TRUSTWORTHY database owned by sa, the data login (ruling 9)
// reads and writes rows where granted but is refused DDL, triggers and
// routines (EXEC/CALL) and reaches nothing else, and dropping removes every
// trace. The admin SQL runs the way the admin path runs it (the engine's
// own client in the container, script on stdin).
//
//   DB_CLIENT_SCRATCH_DB=1 bun --bun vitest run tests/db-client-provision-engines-scratch.test.ts
const enabled = process.env.DB_CLIENT_SCRATCH_DB === "1";
const MARIADB_IMAGE = "docker.io/library/mariadb:11";
const MSSQL_IMAGE = "mcr.microsoft.com/mssql/server:2022-latest";
const MARIADB = "menara-dbc-t3-mariadb";
const MSSQL = "menara-dbc-t3-mssql";
// Fictional, local throwaway credentials.
const ROOT_PW = "ThrowawayRoot0123456789abcdefAB";
const SA_PW = "Throwaway-Sa-0123456789abcdefAB";
const RW_PW = "RwEngine0123456789abcdefABCDEFgh";
const RO_PW = "RoEngine0123456789abcdefABCDEFgh";
const DW_PW = "DwEngine0123456789abcdefABCDEFgh";

const hasImage = (image: string) =>
  spawnSync("podman", ["image", "exists", image]).status === 0;

type Result = { code: number; stdout: string; stderr: string };

function podman(args: string[], stdin?: string): Promise<Result> {
  return new Promise((resolve, reject) => {
    const proc = spawn("podman", args, {
      stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (d) => {
      stdout += d;
    });
    proc.stderr?.on("data", (d) => {
      stderr += d;
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      // The engine's own error, for a failing assertion's context.
      if (code !== 0 && process.env.DB_CLIENT_SCRATCH_VERBOSE === "1") {
        console.error(stderr.trim() || stdout.trim());
      }
      resolve({
        code: code ?? 1,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      });
    });
    if (stdin !== undefined) proc.stdin?.end(stdin);
  });
}

const remove = (name: string) =>
  spawnSync("podman", ["rm", "-f", "-t", "0", name], { stdio: "ignore" });

async function waitFor(check: () => Promise<boolean>, seconds: number) {
  for (let i = 0; i < seconds; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("engine did not come up");
}

describe.skipIf(!(enabled && hasImage(MARIADB_IMAGE)))(
  "DB client logins on MariaDB",
  () => {
    let port = 0;
    let provision: typeof import("@/lib/db-client/provision");
    let assistant: typeof import("@/lib/assistant-db/provision");
    const RW = "menara_rw_cnry_rw_a";
    const RO = "menara_ro_cnry_rw_a";
    const DW = "menara_dw_cnry_rw_a";
    const HOSTILE = "cnry_rw`q'x%";
    // As root over the container's own client (the admin path's way).
    const admin = (sql: string, extra: string[] = []) =>
      podman(
        [
          "exec",
          "-i",
          "-e",
          `MYSQL_PWD=${ROOT_PW}`,
          MARIADB,
          "mariadb",
          "-h",
          "127.0.0.1",
          "-u",
          "root",
          ...extra,
        ],
        sql
      );
    const as = (user: string, password: string, database: string) =>
      mysql.createConnection({
        host: "127.0.0.1",
        port,
        user,
        password,
        database,
        connectTimeout: 10_000,
      });

    beforeAll(async () => {
      provision = await import("@/lib/db-client/provision");
      assistant = await import("@/lib/assistant-db/provision");
      remove(MARIADB);
      const started = spawnSync("podman", [
        "run",
        "-d",
        "--name",
        MARIADB,
        "--memory",
        "768m",
        "-e",
        `MARIADB_ROOT_PASSWORD=${ROOT_PW}`,
        "-p",
        "127.0.0.1::3306",
        MARIADB_IMAGE,
      ]);
      expect(started.status).toBe(0);
      const mapped = spawnSync("podman", ["port", MARIADB, "3306"], {
        encoding: "utf8",
      }).stdout.trim();
      port = Number(mapped.split(":").pop());
      await waitFor(async () => (await admin("SELECT 1;")).code === 0, 90);
      const setup = await admin(
        [
          "CREATE DATABASE cnry_rw_a;",
          "CREATE DATABASE cnry_rw_b;",
          // `_` is a wildcard in a GRANT's database: this one must not match.
          "CREATE DATABASE cnryXrwXa;",
          "CREATE DATABASE `cnry_rw``q'x%`;",
          "CREATE TABLE cnry_rw_b.members (id int primary key, name text);",
          "INSERT INTO cnry_rw_b.members VALUES (1, 'Ada');",
        ].join("\n")
      );
      expect(setup).toMatchObject({ code: 0 });
    }, 180_000);

    afterAll(() => {
      remove(MARIADB);
    });

    it("the full login: created, granted, writes there and nowhere else, no global privilege", async () => {
      expect(
        await admin(
          provision.mysqlEnableDbClientLoginSql({
            user: RW,
            password: RW_PW,
            adopt: false,
          })
        )
      ).toMatchObject({ code: 0 });
      for (const database of ["cnry_rw_a", HOSTILE]) {
        expect(
          await admin(provision.mysqlGrantDbClientSql({ database, user: RW }))
        ).toMatchObject({ code: 0 });
      }
      const conn = await as(RW, RW_PW, "cnry_rw_a");
      try {
        await conn.query("CREATE TABLE notes (id int primary key, body text)");
        await conn.query("INSERT INTO notes VALUES (1, 'hello')");
        await conn.query("CREATE TABLE `cnry_rw``q'x%`.notes2 (id int)");
        await conn.query("INSERT INTO `cnry_rw``q'x%`.notes2 VALUES (1)");
        await expect(
          conn.query("SELECT * FROM cnry_rw_b.members")
        ).rejects.toThrow(/denied/);
        await expect(
          conn.query("CREATE TABLE cnryXrwXa.t (id int)")
        ).rejects.toThrow(/denied/);
        const [grants] = await conn.query("SHOW GRANTS");
        const lines = (grants as Record<string, string>[]).map(
          (g) => Object.values(g)[0] ?? ""
        );
        // Only USAGE at the global level; ALL on its two databases.
        expect(lines.filter((l) => l.includes(" ON *.* "))).toHaveLength(1);
        expect(lines.find((l) => l.includes(" ON *.* "))).toMatch(
          /^GRANT USAGE ON \*\.\* TO /
        );
        expect(lines.join("\n")).not.toMatch(/PROCESS|SUPER|WITH GRANT OPTION/);
        expect(lines.filter((l) => l.startsWith("GRANT ALL"))).toEqual([
          "GRANT ALL PRIVILEGES ON `cnry\\_rw\\_a`.* TO `menara_rw_cnry_rw_a`@`%`",
          "GRANT ALL PRIVILEGES ON `cnry\\_rw``q'x\\%`.* TO `menara_rw_cnry_rw_a`@`%`",
        ]);
      } finally {
        await conn.end();
      }
      await expect(as(RW, RW_PW, "cnry_rw_b")).rejects.toThrow(/denied/);
      await expect(as(RW, `${RW_PW}x`, "cnry_rw_a")).rejects.toThrow(/denied/);
      // A re-enable (adopt) keeps the database rights.
      expect(
        await admin(
          provision.mysqlEnableDbClientLoginSql({
            user: RW,
            password: RW_PW,
            adopt: true,
          })
        )
      ).toMatchObject({ code: 0 });
      const again = await as(RW, RW_PW, "cnry_rw_a");
      await again.query("INSERT INTO notes VALUES (2, 'again')");
      await again.end();
    });

    it("the data login: rows and temporary tables where granted; no DDL, trigger or routine; nothing elsewhere", async () => {
      expect(
        await admin(
          [
            "CREATE PROCEDURE cnry_rw_a.cnry_p() SQL SECURITY DEFINER SELECT 1;",
            provision.mysqlEnableDbClientLoginSql({
              user: DW,
              password: DW_PW,
              adopt: false,
            }),
            provision.mysqlGrantDbClientDataSql({
              database: "cnry_rw_a",
              user: DW,
            }),
            provision.mysqlGrantDbClientDataSql({
              database: HOSTILE,
              user: DW,
            }),
          ].join("\n")
        )
      ).toMatchObject({ code: 0 });
      const conn = await as(DW, DW_PW, "cnry_rw_a");
      try {
        await conn.query("INSERT INTO notes VALUES (3, 'dw')");
        await conn.query("UPDATE notes SET body = 'dw2' WHERE id = 3");
        const [rows] = await conn.query("SELECT body FROM notes WHERE id = 3");
        expect(rows).toEqual([{ body: "dw2" }]);
        await conn.query("DELETE FROM notes WHERE id = 3");
        await conn.query("INSERT INTO `cnry_rw``q'x%`.notes2 VALUES (2)");
        await conn.query("CREATE TEMPORARY TABLE scratch (id int)");
        await conn.query("INSERT INTO scratch VALUES (1)");
        for (const statement of [
          "CREATE TABLE intruder (id int)",
          "ALTER TABLE notes ADD COLUMN x int",
          "DROP TABLE notes",
          "TRUNCATE TABLE notes",
          "CREATE INDEX i ON notes (id)",
          "CREATE VIEW cnry_v AS SELECT 1",
          "CREATE TRIGGER cnry_t BEFORE INSERT ON notes FOR EACH ROW SET NEW.body = 'x'",
          "CREATE PROCEDURE cnry_q() SELECT 1",
          "CALL cnry_p()",
          "SELECT * FROM cnry_rw_b.members",
          "CREATE TABLE cnryXrwXa.t (id int)",
        ]) {
          await expect(conn.query(statement), statement).rejects.toThrow(
            /denied/
          );
        }
        const [grants] = await conn.query("SHOW GRANTS");
        const lines = (grants as Record<string, string>[]).map(
          (g) => Object.values(g)[0] ?? ""
        );
        expect(lines.find((l) => l.includes(" ON *.* "))).toMatch(
          /^GRANT USAGE ON \*\.\* TO /
        );
        expect(lines.join("\n")).not.toMatch(
          /PROCESS|SUPER|EXECUTE|ALL PRIVILEGES|WITH GRANT OPTION/
        );
      } finally {
        await conn.end();
      }
      await expect(as(DW, DW_PW, "cnry_rw_b")).rejects.toThrow(/denied/);
      expect(
        (await admin("SELECT COUNT(*) FROM cnry_rw_a.notes;", ["-N", "-B"]))
          .stdout
      ).toBe("2");
    });

    it("the read-only login granted another database reads there, cannot INSERT", async () => {
      expect(
        await admin(
          assistant.mysqlEnableAssistantDbSql({
            database: "cnry_rw_a",
            user: RO,
            password: RO_PW,
            adopt: false,
          })
        )
      ).toMatchObject({ code: 0 });
      expect(
        await admin(
          assistant.mysqlGrantReadDatabaseSql({
            database: "cnry_rw_b",
            user: RO,
            password: RO_PW,
          })
        )
      ).toMatchObject({ code: 0 });
      // From the host: the `%` account.
      const conn = await as(RO, RO_PW, "cnry_rw_b");
      try {
        const [rows] = await conn.query("SELECT name FROM members");
        expect(rows).toEqual([{ name: "Ada" }]);
        await expect(
          conn.query("INSERT INTO members VALUES (2, 'x')")
        ).rejects.toThrow(/denied/);
      } finally {
        await conn.end();
      }
    });

    it("rights on a dropped database's name are revoked; a second revoke only finds no grant (1141)", async () => {
      expect(
        await admin(
          [
            "CREATE DATABASE cnry_rw_gone;",
            provision.mysqlGrantDbClientSql({
              database: "cnry_rw_gone",
              user: RW,
            }),
            assistant.mysqlGrantReadDatabaseSql({
              database: "cnry_rw_gone",
              user: RO,
              password: RO_PW,
            }),
            provision.mysqlGrantDbClientDataSql({
              database: "cnry_rw_gone",
              user: DW,
            }),
            "DROP DATABASE cnry_rw_gone;",
          ].join("\n")
        )
      ).toMatchObject({ code: 0 });
      const grantsOn = async () =>
        (
          await admin(
            "SELECT COUNT(*) FROM mysql.db WHERE Db = 'cnry\\\\_rw\\\\_gone';",
            ["-N", "-B"]
          )
        ).stdout;
      // MySQL kept them by name after the drop: full + data + 2 read
      // accounts.
      expect(await grantsOn()).toBe("4");
      const revoke = provision.mysqlRevokeDatabaseSql({
        database: "cnry_rw_gone",
        fullLogin: RW,
        dataLogin: DW,
        readLogin: RO,
      });
      expect(await admin(revoke, ["--force"])).toMatchObject({ code: 0 });
      expect(await grantsOn()).toBe("0");
      // Again: every statement finds no grant, error 1141 only (what
      // revokeMysqlDatabaseGrants accepts), whatever the client's exit code.
      const again = await admin(revoke, ["--force"]);
      const codes = [...again.stderr.matchAll(/ERROR (\d+)/g)].map((m) => m[1]);
      expect(codes).toEqual(["1141", "1141", "1141", "1141"]);
    });

    it("dropping removes the logins with their rights", async () => {
      for (const user of [RW, DW]) {
        expect(
          await admin(provision.mysqlDropDbClientLoginSql({ user }))
        ).toMatchObject({ code: 0 });
      }
      expect(
        await admin(assistant.mysqlDisableAssistantDbSql({ user: RO }))
      ).toMatchObject({ code: 0 });
      const left = await admin(
        `SELECT COUNT(*) FROM mysql.user WHERE User IN ('${RW}', '${DW}', '${RO}');`,
        ["-N", "-B"]
      );
      expect(left.stdout).toBe("0");
      // The tables the full login made stay.
      expect(
        (await admin("SELECT COUNT(*) FROM cnry_rw_a.notes;", ["-N", "-B"]))
          .stdout
      ).toBe("2");
    });
  }
);

describe.skipIf(!(enabled && hasImage(MSSQL_IMAGE)))(
  "DB client logins on SQL Server",
  () => {
    let provision: typeof import("@/lib/db-client/provision");
    let assistant: typeof import("@/lib/assistant-db/provision");
    const RW = "menara_rw_cnry_rw_a";
    const RO = "menara_ro_cnry_rw_a";
    const DW = "menara_dw_cnry_rw_a";
    const HOSTILE = "cnry]rw'x";
    const sqlcmd = (
      user: string,
      password: string,
      sql: string,
      db = "master"
    ) =>
      podman(
        [
          "exec",
          "-i",
          "-e",
          `SQLCMDPASSWORD=${password}`,
          MSSQL,
          "/opt/mssql-tools18/bin/sqlcmd",
          "-S",
          "localhost",
          "-U",
          user,
          "-C",
          "-b",
          "-r0",
          // No scripting variables (as sqlcmdStdinCommand).
          "-x",
          "-h",
          "-1",
          "-W",
          "-d",
          db,
        ],
        sql
      );
    const admin = (sql: string) => sqlcmd("sa", SA_PW, sql);

    beforeAll(async () => {
      provision = await import("@/lib/db-client/provision");
      assistant = await import("@/lib/assistant-db/provision");
      remove(MSSQL);
      const started = spawnSync("podman", [
        "run",
        "-d",
        "--name",
        MSSQL,
        "--memory",
        "2g",
        "-e",
        "ACCEPT_EULA=Y",
        "-e",
        `MSSQL_SA_PASSWORD=${SA_PW}`,
        MSSQL_IMAGE,
      ]);
      expect(started.status).toBe(0);
      await waitFor(async () => (await admin("SELECT 1")).code === 0, 150);
      const setup = await admin(
        [
          "CREATE DATABASE cnry_rw_a;",
          "CREATE DATABASE cnry_rw_b;",
          "CREATE DATABASE [cnry]]rw'x];",
          "GO",
          "USE cnry_rw_b; CREATE TABLE members (id int primary key, name nvarchar(50)); INSERT INTO members VALUES (1, N'Ada');",
          "GO",
          "USE [cnry]]rw'x]; CREATE TABLE members (id int primary key, name nvarchar(50)); INSERT INTO members VALUES (1, N'Quoted');",
          "GO",
        ].join("\n")
      );
      expect(setup).toMatchObject({ code: 0 });
    }, 240_000);

    afterAll(() => {
      remove(MSSQL);
    });

    it("the full login: db_owner where granted, nothing elsewhere, no server role", async () => {
      expect(
        await admin(
          provision.mssqlEnableDbClientLoginSql({
            login: RW,
            password: RW_PW,
            defaultDatabase: "cnry_rw_a",
            adopt: false,
          })
        )
      ).toMatchObject({ code: 0 });
      for (const database of ["cnry_rw_a", HOSTILE]) {
        const granted = await admin(
          assistant.mssqlGrantDatabaseSql({
            database,
            login: RW,
            role: "db_owner",
          })
        );
        expect(granted, database).toMatchObject({ code: 0 });
      }
      const write = await sqlcmd(
        RW,
        RW_PW,
        "SET NOCOUNT ON; CREATE TABLE notes (id int primary key, body nvarchar(50)); INSERT INTO notes VALUES (1, N'hello'); SELECT IS_SRVROLEMEMBER('sysadmin');",
        "cnry_rw_a"
      );
      expect(write).toMatchObject({ code: 0 });
      expect(write.stdout.split("\n").pop()).toBe("0");
      expect(
        await sqlcmd(
          RW,
          RW_PW,
          "INSERT INTO members VALUES (2, N'Grace')",
          HOSTILE
        )
      ).toMatchObject({ code: 0 });
      // No user in cnry_rw_b: it can't open it, nor read it by a
      // three-part name.
      expect((await sqlcmd(RW, RW_PW, "SELECT 1", "cnry_rw_b")).code).not.toBe(
        0
      );
      expect(
        (
          await sqlcmd(
            RW,
            RW_PW,
            "SELECT * FROM cnry_rw_b.dbo.members",
            "cnry_rw_a"
          )
        ).code
      ).not.toBe(0);
      expect(
        (await sqlcmd(RW, `${RW_PW}x`, "SELECT 1", "cnry_rw_a")).code
      ).not.toBe(0);
    });

    it("the data login: reader + writer where granted; no DDL, trigger or EXEC; nothing elsewhere", async () => {
      expect(
        await admin(
          "USE cnry_rw_a;\nGO\nCREATE PROCEDURE dbo.cnry_p AS SELECT 1;\nGO"
        )
      ).toMatchObject({ code: 0 });
      expect(
        await admin(
          provision.mssqlEnableDbClientLoginSql({
            login: DW,
            password: DW_PW,
            defaultDatabase: "cnry_rw_a",
            adopt: false,
          })
        )
      ).toMatchObject({ code: 0 });
      for (const database of ["cnry_rw_a", HOSTILE]) {
        const granted = await admin(
          assistant.mssqlGrantDatabaseSql({
            database,
            login: DW,
            role: "db_datawriter",
          })
        );
        expect(granted, database).toMatchObject({ code: 0 });
      }
      // Idempotent.
      expect(
        await admin(
          assistant.mssqlGrantDatabaseSql({
            database: "cnry_rw_a",
            login: DW,
            role: "db_datawriter",
          })
        )
      ).toMatchObject({ code: 0 });
      const rows = await sqlcmd(
        DW,
        DW_PW,
        [
          "SET NOCOUNT ON;",
          "INSERT INTO notes VALUES (3, N'dw');",
          "UPDATE notes SET body = N'dw2' WHERE id = 3;",
          "DELETE FROM notes WHERE id = 3;",
          "CREATE TABLE #scratch (id int); INSERT INTO #scratch VALUES (1);",
          "SELECT COUNT(*) FROM notes;",
          "SELECT IS_SRVROLEMEMBER('sysadmin');",
          "SELECT STRING_AGG(r.name, ',') WITHIN GROUP (ORDER BY r.name) FROM sys.database_role_members rm JOIN sys.database_principals r ON r.principal_id = rm.role_principal_id WHERE rm.member_principal_id = USER_ID();",
        ].join("\n"),
        "cnry_rw_a"
      );
      expect(rows).toMatchObject({ code: 0 });
      expect(rows.stdout.split("\n")).toEqual([
        "1",
        "0",
        "db_datareader,db_datawriter",
      ]);
      expect(
        await sqlcmd(
          DW,
          DW_PW,
          "INSERT INTO members VALUES (3, N'Data')",
          HOSTILE
        )
      ).toMatchObject({ code: 0 });
      for (const statement of [
        "CREATE TABLE intruder (id int)",
        "ALTER TABLE notes ADD x int",
        "DROP TABLE notes",
        "TRUNCATE TABLE notes",
        "CREATE INDEX i ON notes (body)",
        "CREATE VIEW cnry_v AS SELECT 1 AS one",
        "CREATE TRIGGER cnry_t ON notes AFTER INSERT AS SELECT 1",
        "CREATE PROCEDURE cnry_q AS SELECT 1",
        "EXEC dbo.cnry_p",
        "SELECT * FROM cnry_rw_b.dbo.members",
        "ALTER ROLE db_owner ADD MEMBER [menara_dw_cnry_rw_a]",
      ]) {
        const refused = await sqlcmd(DW, DW_PW, statement, "cnry_rw_a");
        expect(refused.code, statement).not.toBe(0);
      }
      expect((await sqlcmd(DW, DW_PW, "SELECT 1", "cnry_rw_b")).code).not.toBe(
        0
      );
      const left = await admin(
        [
          "SET NOCOUNT ON;",
          "SELECT COUNT(*) FROM cnry_rw_a.sys.objects WHERE name IN (N'intruder', N'cnry_v', N'cnry_t', N'cnry_q');",
          "SELECT COUNT(*) FROM cnry_rw_a.dbo.notes;",
        ].join("\n")
      );
      expect(left.stdout.split("\n")).toEqual(["0", "1"]);
    });

    it("refuses db_owner in a TRUSTWORTHY database owned by sa", async () => {
      expect(
        await admin("ALTER DATABASE cnry_rw_b SET TRUSTWORTHY ON")
      ).toMatchObject({ code: 0 });
      const refused = await admin(
        assistant.mssqlGrantDatabaseSql({
          database: "cnry_rw_b",
          login: RW,
          role: "db_owner",
        })
      );
      expect(refused.code).not.toBe(0);
      expect(`${refused.stdout}${refused.stderr}`).toContain(
        "menara-db-client-trustworthy"
      );
      expect((await sqlcmd(RW, RW_PW, "SELECT 1", "cnry_rw_b")).code).not.toBe(
        0
      );
    });

    it("the read-only login granted another database reads there, cannot INSERT; the Assistant still adopts it", async () => {
      expect(
        await admin(
          assistant.mssqlEnableAssistantDbSql({
            database: "cnry_rw_a",
            login: RO,
            password: RO_PW,
            adopt: false,
          })
        )
      ).toMatchObject({ code: 0 });
      expect(
        await admin(
          assistant.mssqlGrantDatabaseSql({
            database: "cnry_rw_b",
            login: RO,
            role: "db_datareader",
          })
        )
      ).toMatchObject({ code: 0 });
      const read = await sqlcmd(
        RO,
        RO_PW,
        "SELECT name FROM members",
        "cnry_rw_b"
      );
      expect(read).toMatchObject({ code: 0 });
      expect(read.stdout).toContain("Ada");
      expect(
        (
          await sqlcmd(
            RO,
            RO_PW,
            "INSERT INTO members VALUES (3, N'x')",
            "cnry_rw_b"
          )
        ).code
      ).not.toBe(0);
      // A re-enable refuses a user elsewhere unless the DB client granted it.
      const mapped = await admin(
        assistant.mssqlEnableAssistantDbSql({
          database: "cnry_rw_a",
          login: RO,
          password: RO_PW,
          adopt: true,
        })
      );
      expect(`${mapped.stdout}${mapped.stderr}`).toContain(
        "menara-assistant-login-mapped"
      );
      expect(
        await admin(
          assistant.mssqlEnableAssistantDbSql({
            database: "cnry_rw_a",
            login: RO,
            password: RO_PW,
            adopt: true,
            grantedDatabases: ["cnry_rw_b"],
          })
        )
      ).toMatchObject({ code: 0 });
    });

    it("provisioning's sqlcmd never expands $(…) in a database name", async () => {
      const { sqlcmdStdinCommand } = await import("@/lib/jobs/commands");
      // The command the admin path runs (`docker` is the local podman shim).
      const command = sqlcmdStdinCommand("sa", "docker", MSSQL);
      const withoutX = command.replaceAll(" '\\''-x'\\''", "");
      expect(withoutX).not.toBe(command);
      const run = (cmd: string, sql: string) =>
        new Promise<Result>((resolve) => {
          const proc = spawn("bash", ["-c", cmd], {
            stdio: ["pipe", "pipe", "pipe"],
          });
          let out = "";
          proc.stdout.on("data", (d) => {
            out += d;
          });
          proc.stderr.on("data", (d) => {
            out += d;
          });
          proc.on("close", (code) =>
            resolve({ code: code ?? 1, stdout: out, stderr: "" })
          );
          proc.stdin.end(`${SA_PW}\n${sql}`);
        });
      const users = async (name: string) =>
        (
          await admin(
            `SET NOCOUNT ON; SELECT COUNT(*) FROM [${name}].sys.database_principals WHERE name = N'${RO}';`
          )
        ).stdout;
      // sqlcmd 18 substitutes environment variables (not its own
      // SQLCMDPASSWORD): without -x, `$(HOME)` becomes a path and the
      // database is not found.
      for (const name of ["cnry$(HOME)x", "cnry$(SQLCMDPASSWORD)x"]) {
        expect(await admin(`CREATE DATABASE [${name}];`)).toMatchObject({
          code: 0,
        });
        const grant = assistant.mssqlGrantDatabaseSql({
          database: name,
          login: RO,
          role: "db_datareader",
        });
        if (name.includes("HOME")) {
          const unsafe = await run(withoutX, grant);
          expect(unsafe.code).not.toBe(0);
          expect(unsafe.stdout).toContain("database not found");
          expect(await users(name)).toBe("0");
        }
        const safe = await run(command, grant);
        expect(safe.stdout).not.toContain(SA_PW);
        expect(safe).toMatchObject({ code: 0 });
        expect(await users(name)).toBe("1");
      }
    });

    it("the job/listing sqlcmd (buildSqlcmdCommand) never expands $(…) either", async () => {
      const { buildSqlcmdCommand } = await import("@/lib/services");
      const name = "cnry$(HOME)y";
      expect(await admin(`CREATE DATABASE [${name}];`)).toMatchObject({
        code: 0,
      });
      // `docker` is the local podman shim; -P stays on argv (as today).
      const listed = spawnSync(
        "bash",
        [
          "-c",
          buildSqlcmdCommand(
            `SET NOCOUNT ON; SELECT name FROM sys.databases WHERE name = N'${name}';`,
            "sa",
            SA_PW,
            "docker",
            MSSQL,
            ["-h", "-1", "-W"]
          ),
        ],
        { encoding: "utf8" }
      );
      expect(listed.status).toBe(0);
      expect(listed.stdout.trim()).toBe(name);
    });

    it("dropping removes the logins and their users in every database; tables stay", async () => {
      for (const login of [RW, DW, RO]) {
        expect(
          await admin(assistant.mssqlDropLoginSql({ login }))
        ).toMatchObject({ code: 0 });
      }
      const left = await admin(
        [
          "SET NOCOUNT ON;",
          `SELECT COUNT(*) FROM sys.server_principals WHERE name IN (N'${RW}', N'${DW}', N'${RO}');`,
          `SELECT COUNT(*) FROM cnry_rw_a.sys.database_principals WHERE name IN (N'${RW}', N'${DW}', N'${RO}');`,
          `SELECT COUNT(*) FROM cnry_rw_b.sys.database_principals WHERE name IN (N'${RW}', N'${DW}', N'${RO}');`,
          `SELECT COUNT(*) FROM [cnry]]rw'x].sys.database_principals WHERE name IN (N'${RW}', N'${DW}', N'${RO}');`,
          "SELECT COUNT(*) FROM cnry_rw_a.dbo.notes;",
        ].join("\n")
      );
      expect(left.stdout.split("\n")).toEqual(["0", "0", "0", "0", "1"]);
      // Again: a no-op.
      expect(
        await admin(assistant.mssqlDropLoginSql({ login: RW }))
      ).toMatchObject({ code: 0 });
    });

    it("a restored database's orphaned Menara users are remapped by the grant (all three logins) or dropped after a restore", async () => {
      const ORW = "menara_rw_orph";
      const ODW = "menara_dw_orph";
      const ORO = "menara_ro_orph";
      const CLASH = "menara_rw_clash";
      const enableAll = async () => {
        for (const login of [ORW, ODW]) {
          expect(
            await admin(
              provision.mssqlEnableDbClientLoginSql({
                login,
                password: login === ORW ? RW_PW : DW_PW,
                defaultDatabase: "orph_home",
                adopt: false,
              })
            ),
            login
          ).toMatchObject({ code: 0 });
        }
        expect(
          await admin(
            assistant.mssqlEnableAssistantDbSql({
              database: "orph_home",
              login: ORO,
              password: RO_PW,
              adopt: false,
            })
          )
        ).toMatchObject({ code: 0 });
      };
      const grantAll = (database: string) =>
        Promise.all(
          (
            [
              [ORW, "db_owner"],
              [ODW, "db_datawriter"],
              [ORO, "db_datareader"],
            ] as const
          ).map(([login, role]) =>
            admin(assistant.mssqlGrantDatabaseSql({ database, login, role }))
          )
        );
      const restore = (target: string) =>
        admin(
          `RESTORE DATABASE [${target}] FROM DISK = N'/var/opt/mssql/data/orph_src.bak' WITH MOVE N'orph_src' TO N'/var/opt/mssql/data/${target}.mdf', MOVE N'orph_src_log' TO N'/var/opt/mssql/data/${target}_log.ldf';`
        );
      const orphans = async (database: string) =>
        (
          await admin(
            `SET NOCOUNT ON; SELECT COUNT(*) FROM [${database}].sys.database_principals dp WHERE dp.name LIKE N'menara[_]%' AND NOT EXISTS (SELECT 1 FROM sys.server_principals sp WHERE sp.sid = dp.sid);`
          )
        ).stdout;

      // "Server A": the source database with all three users, plus a user
      // named like a Menara login that belongs to someone else's login.
      expect(
        await admin(
          [
            "CREATE DATABASE orph_home;",
            "CREATE DATABASE orph_src;",
            "GO",
            "USE orph_src; CREATE TABLE members (id int primary key, name nvarchar(50)); INSERT INTO members VALUES (1, N'Ada');",
            "GO",
            `CREATE LOGIN acme_app WITH PASSWORD = N'${SA_PW}';`,
            "GO",
            `USE orph_src; CREATE USER [${CLASH}] FOR LOGIN acme_app;`,
            "GO",
          ].join("\n")
        )
      ).toMatchObject({ code: 0 });
      await enableAll();
      for (const r of await grantAll("orph_src")) {
        expect(r).toMatchObject({ code: 0 });
      }
      expect(
        await admin(
          "BACKUP DATABASE orph_src TO DISK = N'/var/opt/mssql/data/orph_src.bak' WITH INIT;"
        )
      ).toMatchObject({ code: 0 });
      // Access turned off (logins and their users dropped everywhere), the
      // backup taken before: on again, its users' SIDs match no login, as a
      // backup from another server's would.
      for (const login of [ORW, ODW, ORO]) {
        expect(
          await admin(assistant.mssqlDropLoginSql({ login }))
        ).toMatchObject({ code: 0 });
      }
      expect(await admin("DROP DATABASE orph_src;")).toMatchObject({ code: 0 });
      expect(await restore("orph_dst")).toMatchObject({ code: 0 });
      expect(await orphans("orph_dst")).toBe("3");

      // New logins (new SIDs): before the fix this was LOGIN_EXISTS.
      await enableAll();
      for (const r of await grantAll("orph_dst")) {
        expect(r).toMatchObject({ code: 0 });
      }
      expect(await orphans("orph_dst")).toBe("0");
      // Again: idempotent.
      for (const r of await grantAll("orph_dst")) {
        expect(r).toMatchObject({ code: 0 });
      }
      const roles = await sqlcmd(
        "sa",
        SA_PW,
        [
          "SET NOCOUNT ON;",
          "SELECT u.name + N':' + r.name FROM sys.database_role_members rm",
          "  JOIN sys.database_principals u ON u.principal_id = rm.member_principal_id",
          "  JOIN sys.database_principals r ON r.principal_id = rm.role_principal_id",
          "  WHERE u.name LIKE N'menara[_]%' ORDER BY 1;",
        ].join("\n"),
        "orph_dst"
      );
      expect(roles.stdout.split("\n")).toEqual([
        `${ODW}:db_datareader`,
        `${ODW}:db_datawriter`,
        `${ORO}:db_datareader`,
        `${ORW}:db_owner`,
      ]);
      // The roles hold for real: owner writes DDL, data writes rows only,
      // read-only reads only.
      expect(
        await sqlcmd(ORW, RW_PW, "CREATE TABLE notes (id int)", "orph_dst")
      ).toMatchObject({ code: 0 });
      expect(
        await sqlcmd(
          ODW,
          DW_PW,
          "INSERT INTO members VALUES (2, N'Grace')",
          "orph_dst"
        )
      ).toMatchObject({ code: 0 });
      expect(
        (await sqlcmd(ODW, DW_PW, "CREATE TABLE more (id int)", "orph_dst"))
          .code
      ).not.toBe(0);
      const read = await sqlcmd(
        ORO,
        RO_PW,
        "SET NOCOUNT ON; SELECT COUNT(*) FROM members",
        "orph_dst"
      );
      expect(read).toMatchObject({ code: 0, stdout: "2" });
      expect(
        (
          await sqlcmd(
            ORO,
            RO_PW,
            "INSERT INTO members VALUES (3, N'x')",
            "orph_dst"
          )
        ).code
      ).not.toBe(0);

      // A user of the login's name that belongs to another existing login
      // stays refused.
      expect(
        await admin(
          provision.mssqlEnableDbClientLoginSql({
            login: CLASH,
            password: RW_PW,
            defaultDatabase: "orph_home",
            adopt: false,
          })
        )
      ).toMatchObject({ code: 0 });
      const clash = await admin(
        assistant.mssqlGrantDatabaseSql({
          database: "orph_dst",
          login: CLASH,
          role: "db_owner",
        })
      );
      expect(clash.code).not.toBe(0);
      expect(`${clash.stdout}${clash.stderr}`).toContain(
        "menara-assistant-login-exists"
      );

      // The restore's cleanup: orphans of Menara's prefixes go (a schema
      // one owned stays, now dbo's), anyone else's user stays.
      expect(await restore("orph_dst2")).toMatchObject({ code: 0 });
      expect(
        await sqlcmd(
          "sa",
          SA_PW,
          `CREATE SCHEMA reports AUTHORIZATION [${ORW}];`,
          "orph_dst2"
        )
      ).toMatchObject({ code: 0 });
      // All three restored users carry the old SIDs: orphans here.
      expect(await orphans("orph_dst2")).toBe("3");
      // A restored orphan holding a role the read-only login may not hold
      // is refused, and the refusal leaves it unmapped (one transaction).
      expect(
        await sqlcmd(
          "sa",
          SA_PW,
          `ALTER ROLE db_datawriter ADD MEMBER [${ORO}];`,
          "orph_dst2"
        )
      ).toMatchObject({ code: 0 });
      const refused = await admin(
        assistant.mssqlGrantDatabaseSql({
          database: "orph_dst2",
          login: ORO,
          role: "db_datareader",
        })
      );
      expect(refused.code).not.toBe(0);
      expect(`${refused.stdout}${refused.stderr}`).toContain(
        "holds roles besides db_datareader"
      );
      expect(await orphans("orph_dst2")).toBe("3");
      expect(
        await admin(
          assistant.mssqlDropOrphanedMenaraUsersSql({ database: "orph_dst2" })
        )
      ).toMatchObject({ code: 0 });
      const left = await sqlcmd(
        "sa",
        SA_PW,
        [
          "SET NOCOUNT ON;",
          "SELECT COUNT(*) FROM sys.database_principals WHERE name LIKE N'menara[_]%';",
          `SELECT COUNT(*) FROM sys.database_principals WHERE name = N'${CLASH}';`,
          "SELECT USER_NAME(principal_id) FROM sys.schemas WHERE name = N'reports';",
        ].join("\n"),
        "orph_dst2"
      );
      expect(left.stdout.split("\n")).toEqual(["1", "1", "dbo"]);
      // Again: a no-op.
      expect(
        await admin(
          assistant.mssqlDropOrphanedMenaraUsersSql({ database: "orph_dst2" })
        )
      ).toMatchObject({ code: 0 });
    }, 120_000);
  }
);
