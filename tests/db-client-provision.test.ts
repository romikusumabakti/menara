import { beforeEach, describe, expect, it, vi } from "vitest";

// The DB client's full-access login and the per-database grants of both
// logins (spec Goal 2): the generated SQL per engine (quoting of hostile
// names, least privilege, no superuser/owner membership/PROCESS), the
// commands that run it (secrets on stdin, never in argv, redacted from
// failures) and the preflight branches. The Postgres SQL runs against a
// real cluster in tests/db-client-provision-scratch.test.ts.

type ExecCall = { command: string; stdin?: string };
const ssh = vi.hoisted(() => ({
  calls: [] as ExecCall[],
  results: [] as { code: number; stdout: string; stderr: string }[],
}));

vi.mock("@/lib/ssh-session", () => ({
  openSsh: async () => ({
    async execCommand(command: string, options?: { stdin?: string }) {
      ssh.calls.push({ command, stdin: options?.stdin });
      return ssh.results.shift() ?? { code: 0, stdout: "", stderr: "" };
    },
    dispose() {},
  }),
}));

const provision = await import("@/lib/db-client/provision");
const assistant = await import("@/lib/assistant-db/provision");
const { CodedHTTPException } = await import("@/server/errors");
const { dbClientAuthFailed, dbClientUnreachable } = await import(
  "@/lib/db-client/errors"
);
const { dbClientUnavailableReason } = await import(
  "@/lib/db-client/availability"
);

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789a2";
const ADMIN_PW = "fictional-admin-Pw-31";
const LOGIN_PW = "Abc123def456ghi789jkl012mno345pq";
const HOSTILE_PG = `x"; DROP DATABASE y; --'`;
const HOSTILE_MSSQL = `a]b'c; DROP LOGIN sa--`;
const VERIFIER = await (async () => {
  const { scramSha256Verifier } = await import("@/lib/assistant-db/scram");
  return scramSha256Verifier(LOGIN_PW);
})();

const server = {
  id: "0197f3a0-1b2c-7def-8000-0123456789c4",
  host: "db.example.invalid",
  username: "ops",
  password: "fictional-ssh-pw",
  auth: "password" as const,
};

const service = (over: Record<string, unknown> = {}) => ({
  serviceType: "docker" as const,
  serviceName: "kestrel-db",
  dbType: "postgres" as const,
  dbName: "kestrel_qa",
  dbUser: null,
  dbPassword: null,
  dbKind: "container" as const,
  dbRole: null,
  server,
  ...over,
});

beforeEach(() => {
  ssh.calls = [];
  ssh.results = [];
});

describe("dbClientLoginName", () => {
  it("is menara_rw_<db>, hashed when the name had to change", () => {
    expect(provision.dbClientLoginName("postgres", "kestrel_qa")).toBe(
      "menara_rw_kestrel_qa"
    );
    const odd = provision.dbClientLoginName("mysql", "Kestrel-QA");
    expect(odd).toMatch(/^menara_rw_kestrel_qa_[0-9a-f]{8}$/);
    expect(
      provision.dbClientLoginName("mysql", "x".repeat(60)).length
    ).toBeLessThanOrEqual(32);
  });
});

describe("dbClientUnavailableReason", () => {
  const base = {
    dbKind: "container",
    serviceType: "docker",
    dbType: "postgres",
    dbName: "kestrel_qa",
    dbRole: null,
    dbPasswordVariable: null,
    hasAdminPassword: false,
  };
  it("needs engine and name, an admin password for mssql/mysql, no kubernetes", () => {
    expect(dbClientUnavailableReason(base)).toBeNull();
    expect(dbClientUnavailableReason({ ...base, dbName: null })).toBe(
      "incomplete"
    );
    expect(dbClientUnavailableReason({ ...base, dbType: "mssql" })).toBe(
      "adminPasswordMissing"
    );
    expect(
      dbClientUnavailableReason({ ...base, serviceType: "kubernetes" })
    ).toBe("kubernetes");
  });
  it("a shared binding needs its role and password variable, no admin password", () => {
    const shared = { ...base, dbKind: "shared" };
    expect(dbClientUnavailableReason(shared)).toBe("incomplete");
    expect(
      dbClientUnavailableReason({
        ...shared,
        dbType: "mysql",
        dbRole: "kestrel_app",
        dbPasswordVariable: "DB_PASSWORD",
      })
    ).toBeNull();
  });
});

describe("pgEnableDbClientLoginSql", () => {
  const sql = provision.pgEnableDbClientLoginSql({
    role: "menara_rw_kestrel_qa",
    environmentId: ENV_ID,
    adopt: false,
    passwordVerifier: VERIFIER,
  });

  it("creates an unprivileged LOGIN role with a verifier, never plaintext", () => {
    expect(sql.split("\n")[0]).toBe("SET search_path = pg_catalog, pg_temp;");
    expect(sql).toContain(
      "NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS"
    );
    expect(sql).not.toMatch(/\bSUPERUSER\b(?<!NOSUPERUSER)/);
    expect(sql).not.toMatch(/\b(?<!NO)(CREATEROLE|CREATEDB|BYPASSRLS)\b/);
    expect(sql).toContain("CONNECTION LIMIT 20");
    expect(sql).toContain("SCRAM-SHA-256$");
    expect(sql).not.toContain(LOGIN_PW);
  });

  it("refuses a role it did not make, marks the new one, never grants a role membership", () => {
    expect(sql).toContain("menara-assistant-login-exists");
    expect(sql).toContain(`menara:${ENV_ID}`);
    expect(sql).toContain("pg_auth_members WHERE member = role_oid");
    expect(sql).not.toMatch(/GRANT\s+"?[a-z_]+"?\s+TO/i);
  });

  it("bounds idle transactions and sessions (Postgres 14+ for the latter)", () => {
    expect(sql).toContain("idle_in_transaction_session_timeout");
    expect(sql).toContain("''10min''");
    expect(sql).toContain("idle_session_timeout");
    expect(sql).toContain("''30min''");
    expect(sql).toContain("server_version_num");
  });

  it("adopts only a role with the environment's marker", () => {
    const adopt = provision.pgEnableDbClientLoginSql({
      role: "menara_rw_kestrel_qa",
      environmentId: ENV_ID,
      adopt: true,
      passwordVerifier: VERIFIER,
    });
    expect(adopt).toContain("ELSIF");
    expect(adopt).not.toContain("menara-assistant-login-exists");
  });

  it("refuses a plaintext password and a non-uuid environment", () => {
    expect(() =>
      provision.pgEnableDbClientLoginSql({
        role: "r",
        environmentId: ENV_ID,
        adopt: false,
        passwordVerifier: LOGIN_PW,
      })
    ).toThrow(/verifier/);
    expect(() =>
      provision.pgEnableDbClientLoginSql({
        role: "r",
        environmentId: "nope",
        adopt: false,
        passwordVerifier: VERIFIER,
      })
    ).toThrow(/uuid/);
  });
});

describe("pgGrantDbClientSql", () => {
  const sql = provision.pgGrantDbClientSql({
    database: "kestrel_qa",
    role: "menara_rw_kestrel_qa",
    environmentId: ENV_ID,
    readRole: "menara_ro_kestrel_qa",
    appRoles: ["kestrel_app"],
  });

  it("grants CONNECT, CREATE and TEMP on the database and full rights on its objects", () => {
    expect(sql).toContain(
      'GRANT CONNECT, CREATE, TEMPORARY ON DATABASE "kestrel_qa" TO "menara_rw_kestrel_qa";'
    );
    for (const grant of [
      "GRANT USAGE, CREATE ON SCHEMA %I TO %I",
      "GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES ON ALL TABLES IN SCHEMA %I TO %I",
      "GRANT ALL ON ALL SEQUENCES IN SCHEMA %I TO %I",
      "GRANT ALL ON ALL FUNCTIONS IN SCHEMA %I TO %I",
    ]) {
      expect(sql).toContain(grant);
    }
  });

  it("never grants TRIGGER (a trigger fires as the writing role, often a superuser)", () => {
    expect(sql).not.toMatch(/TRIGGER/);
    expect(sql).not.toMatch(/GRANT ALL ON (ALL )?TABLES/);
  });

  it("keeps new objects usable both ways and readable by the read-only login", () => {
    expect(sql).toContain(
      "ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES ON TABLES TO %I"
    );
    expect(sql).toContain(
      "ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT USAGE, CREATE ON SCHEMAS TO %I"
    );
    expect(sql).toContain("rolname = ''kestrel_app''");
    expect(sql).toContain(
      "''ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT SELECT ON TABLES TO %I'', ''menara_rw_kestrel_qa'', ''menara_ro_kestrel_qa''"
    );
  });

  it("checks it is in that database, the role is the environment's, and still unprivileged", () => {
    expect(sql).toContain("IF current_database() <> ''kestrel_qa'' THEN");
    expect(sql).toContain("menara-assistant-login-missing");
    expect(sql).toContain(`menara:${ENV_ID}`);
    expect(sql).toContain("rolsuper OR rolcreaterole OR rolcreatedb");
    // No role membership, no ownership change.
    expect(sql).not.toMatch(/GRANT\s+"?[a-z_]+"?\s+TO\s+"?menara/i);
    expect(sql).not.toContain("OWNER TO");
  });

  it("quotes a hostile database name as identifier and as literal", () => {
    const hostile = provision.pgGrantDbClientSql({
      database: HOSTILE_PG,
      role: `r"'`,
      environmentId: ENV_ID,
      readRole: null,
      appRoles: [],
    });
    expect(hostile).toContain(
      `GRANT CONNECT, CREATE, TEMPORARY ON DATABASE "x""; DROP DATABASE y; --'" TO "r""'";`
    );
    // Inside the DO body (a literal): the name's quote doubled twice.
    expect(hostile).toContain(
      `IF current_database() <> ''x"; DROP DATABASE y; --'''''' THEN`
    );
    expect(hostile).not.toContain("GRANT SELECT ON TABLES TO %I'', ''r");
  });
});

describe("data login (DML only, Ruling 9)", () => {
  it("is menara_dw_<db>, hashed like the full login", () => {
    expect(provision.dbClientLoginName("postgres", "kestrel_qa", "data")).toBe(
      "menara_dw_kestrel_qa"
    );
    expect(provision.dbClientLoginName("postgres", "kestrel_qa")).toBe(
      "menara_rw_kestrel_qa"
    );
    const hashed = provision.dbClientLoginName("mysql", "Kestrel-QA", "data");
    expect(hashed).toMatch(/^menara_dw_kestrel_qa_[0-9a-f]{8}$/);
    expect(hashed.slice(-8)).toBe(
      provision.dbClientLoginName("mysql", "Kestrel-QA").slice(-8)
    );
  });

  describe("Postgres", () => {
    const sql = provision.pgGrantDbClientDataSql({
      database: "kestrel_qa",
      role: "menara_dw_kestrel_qa",
      environmentId: ENV_ID,
      fullRole: "menara_rw_kestrel_qa",
      appRoles: ["kestrel_app"],
    });

    it("CONNECT + TEMP on the database, USAGE on schemas, DML on tables, sequences usable", () => {
      expect(sql).toContain(
        'GRANT CONNECT, TEMPORARY ON DATABASE "kestrel_qa" TO "menara_dw_kestrel_qa";'
      );
      for (const grant of [
        "GRANT USAGE ON SCHEMA %I TO %I",
        "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I",
        "GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA %I TO %I",
        "ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I",
        "ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO %I",
      ]) {
        expect(sql).toContain(grant);
      }
      // The full login's new tables stay writable for the data login.
      expect(sql).toContain("rolname = ''menara_rw_kestrel_qa''");
      expect(sql).toContain("rolname = ''kestrel_app''");
    });

    it("no CREATE, TRIGGER, TRUNCATE, REFERENCES, EXECUTE, ALL, role membership", () => {
      expect(sql).not.toMatch(
        /\b(CREATE|TRIGGER|TRUNCATE|REFERENCES|FUNCTIONS|ROUTINES)\b/
      );
      expect(sql).not.toMatch(/GRANT EXECUTE|GRANT ALL\b|ALL PRIVILEGES/);
      expect(sql).not.toMatch(/GRANT\s+"?[a-z_]+"?\s+TO\s+"?menara/i);
      expect(sql).toContain("rolsuper OR rolcreaterole OR rolcreatedb");
      expect(sql).toContain("IF current_database() <> ''kestrel_qa'' THEN");
      expect(sql).toContain(`menara:${ENV_ID}`);
    });

    it("quotes a hostile database name", () => {
      const hostile = provision.pgGrantDbClientDataSql({
        database: HOSTILE_PG,
        role: `r"'`,
        environmentId: ENV_ID,
        fullRole: null,
        appRoles: [],
      });
      expect(hostile).toContain(
        `GRANT CONNECT, TEMPORARY ON DATABASE "x""; DROP DATABASE y; --'" TO "r""'";`
      );
    });
  });

  it("SQL Server: db_datareader + db_datawriter, refusing any other role or permission", () => {
    const sql = assistant.mssqlGrantDatabaseSql({
      database: HOSTILE_MSSQL,
      login: "menara_dw_kestrel_qa",
      role: "db_datawriter",
    });
    expect(sql).toContain("ALTER ROLE db_datareader ADD MEMBER");
    expect(sql).toContain("ALTER ROLE db_datawriter ADD MEMBER");
    expect(sql).toContain(
      "r.name NOT IN (N''db_datareader'', N''db_datawriter'')"
    );
    expect(sql).toContain("holds permissions besides CONNECT");
    expect(sql).not.toMatch(/db_owner|db_ddladmin|GRANT EXECUTE/);
    expect(sql).toContain(`DECLARE @db sysname = N'a]b''c; DROP LOGIN sa--';`);
  });

  it("MySQL: DML and temporary tables on one database, nothing else", () => {
    const sql = provision.mysqlGrantDbClientDataSql({
      database: "kestrel_qa%`x",
      user: "menara_dw_kestrel_qa",
    });
    expect(sql).toBe(
      "GRANT SELECT, INSERT, UPDATE, DELETE, CREATE TEMPORARY TABLES ON `kestrel\\_qa\\%``x`.* TO 'menara_dw_kestrel_qa'@'%';"
    );
    expect(sql).not.toMatch(/EXECUTE|ALL|GRANT OPTION/);
  });

  it("runners: enable makes menara_dw_<db>; the grant runs the DML-only script", async () => {
    const enabled = await provision.enableDbClientLogin(service(), {
      environmentId: ENV_ID,
      ownLogin: null,
      password: null,
      kind: "data",
    });
    expect(enabled.login).toBe("menara_dw_kestrel_qa");
    expect(ssh.calls[0]?.stdin).toContain("CREATE ROLE %I LOGIN NOSUPERUSER");
    ssh.calls = [];
    await provision.grantDbClientDatabase(service(), {
      environmentId: ENV_ID,
      login: "menara_dw_kestrel_qa",
      database: "kestrel_reports",
      readLogin: null,
      kind: "data",
      fullLogin: "menara_rw_kestrel_qa",
    });
    expect(ssh.calls[0]?.stdin).toContain(
      'GRANT CONNECT, TEMPORARY ON DATABASE "kestrel_reports"'
    );
    ssh.calls = [];
    await provision.grantDbClientDatabase(
      service({ dbType: "mssql", dbPassword: ADMIN_PW }),
      {
        environmentId: ENV_ID,
        login: "menara_dw_kestrel_qa",
        database: "kestrel_reports",
        readLogin: null,
        kind: "data",
      }
    );
    expect(ssh.calls[0]?.stdin).toContain(
      "ALTER ROLE db_datawriter ADD MEMBER"
    );
    expect(ssh.calls[0]?.stdin).not.toContain("db_owner");
    ssh.calls = [];
    await provision.grantDbClientDatabase(
      service({ dbType: "mysql", dbPassword: ADMIN_PW }),
      {
        environmentId: ENV_ID,
        login: "menara_dw_kestrel_qa",
        database: "kestrel_reports",
        readLogin: null,
        kind: "data",
      }
    );
    expect(ssh.calls[0]?.stdin).toContain(
      "GRANT SELECT, INSERT, UPDATE, DELETE, CREATE TEMPORARY TABLES ON"
    );
  });

  it("MySQL drop/rename revokes the data login's rights on the old name too", () => {
    expect(
      provision.mysqlRevokeDatabaseSql({
        database: "kestrel_old",
        fullLogin: null,
        dataLogin: "menara_dw_kestrel_qa",
        readLogin: null,
      })
    ).toBe(
      "REVOKE ALL PRIVILEGES ON `kestrel\\_old`.* FROM 'menara_dw_kestrel_qa'@'%';"
    );
  });
});

describe("pgDropDbClientLoginPipeline", () => {
  const pipeline = provision.pgDropDbClientLoginPipeline({
    role: "menara_rw_kestrel_qa",
    environmentId: ENV_ID,
  });

  it("stops the login, then cleans every database that holds anything of it", () => {
    expect(pipeline).toContain("NOLOGIN");
    expect(pipeline).toContain("pg_terminate_backend");
    expect(pipeline).toContain("pg_shdepend");
    expect(pipeline).toContain("base64 -d");
    expect(pipeline.indexOf("REASSIGN OWNED")).toBeGreaterThan(0);
    expect(pipeline.indexOf("REASSIGN OWNED")).toBeLessThan(
      pipeline.indexOf("DROP OWNED")
    );
    expect(pipeline.lastIndexOf("DROP ROLE")).toBeGreaterThan(
      pipeline.lastIndexOf("DROP OWNED")
    );
  });

  it("the read-only login's drop never reassigns", () => {
    const ro = assistant.pgDisableAssistantDbPipeline({
      role: "menara_ro_kestrel_qa",
      environmentId: ENV_ID,
    });
    expect(ro).not.toContain("REASSIGN");
    expect(ro).toContain("pg_shdepend");
  });
});

describe("pgGrantAssistantDbSql (read-only login, another database)", () => {
  it("never creates the role, refreshes its password from a verifier, grants SELECT only", () => {
    const sql = assistant.pgGrantAssistantDbSql({
      database: HOSTILE_PG,
      role: "menara_ro_kestrel_qa",
      environmentId: ENV_ID,
      appRoles: ["menara_rw_kestrel_qa"],
      passwordVerifier: VERIFIER,
    });
    expect(sql).not.toContain("CREATE ROLE");
    expect(sql).toContain("menara-assistant-login-missing");
    expect(sql).toContain(
      `GRANT CONNECT ON DATABASE "x""; DROP DATABASE y; --'" TO "menara_ro_kestrel_qa";`
    );
    expect(sql).toContain("GRANT SELECT ON ALL TABLES IN SCHEMA %I TO %I");
    expect(sql).not.toMatch(/GRANT (ALL|INSERT|UPDATE|DELETE)/);
    expect(sql).toContain("has_table_privilege");
    expect(sql).toContain(`PASSWORD '${VERIFIER}'`);
    expect(sql).not.toContain(LOGIN_PW);
  });
});

describe("SQL Server", () => {
  it("full login: CHECK_POLICY on, no server role, refuses a foreign login", () => {
    const sql = provision.mssqlEnableDbClientLoginSql({
      login: "menara_rw_kestrel_qa",
      password: LOGIN_PW,
      defaultDatabase: HOSTILE_MSSQL,
      adopt: false,
    });
    expect(sql).toContain("CHECK_POLICY = ON");
    expect(sql).toContain("menara-assistant-login-exists");
    expect(sql).toContain("sys.server_role_members");
    expect(sql).not.toMatch(/ADD MEMBER|sysadmin|securityadmin|GRANT /i);
    expect(sql).toContain(`N'a]b''c; DROP LOGIN sa--'`);
  });

  it("db_owner per database, refused in a TRUSTWORTHY database owned by a sysadmin", () => {
    const sql = assistant.mssqlGrantDatabaseSql({
      database: HOSTILE_MSSQL,
      login: "menara_rw_kestrel_qa",
      role: "db_owner",
    });
    expect(sql).toContain(`DECLARE @db sysname = N'a]b''c; DROP LOGIN sa--';`);
    expect(sql).toContain("QUOTENAME(@db)");
    expect(sql).toContain("is_trustworthy_on = 1");
    expect(sql).toContain("menara-db-client-trustworthy");
    expect(sql.indexOf("is_trustworthy_on")).toBeLessThan(
      sql.indexOf("N'USE '")
    );
    expect(sql).toContain("ALTER ROLE db_owner ADD MEMBER");
    expect(sql).toContain("WITH DEFAULT_SCHEMA = dbo");
    // The user is found by the login's SID.
    expect(sql).toContain("WHERE sid = SUSER_SID(@login)");
  });

  it("remaps a restored orphan (or another Menara login's) user of the login's name before the role checks", () => {
    const sql = assistant.mssqlGrantDatabaseSql({
      database: "kestrel_reports",
      login: "menara_ro_kestrel_qa",
      role: "db_datareader",
    });
    expect(sql).toContain(
      "ALTER USER '' + QUOTENAME(@login) + N'' WITH LOGIN = ''"
    );
    expect(sql).toContain("type = ''S'' AND authentication_type = 1");
    expect(sql).toContain("FROM sys.server_principals WHERE sid = @named");
    // Another existing login's user stays refused, unless it is Menara's.
    expect(sql).toContain("menara-assistant-login-exists");
    expect(sql).toContain("@owner LIKE N''menara[_]rw[_]%''");
    expect(sql.indexOf("WITH LOGIN")).toBeLessThan(
      sql.indexOf("holds roles besides")
    );
    // A refused role check rolls the remap back.
    expect(sql).toContain("SET XACT_ABORT ON;");
    expect(sql.indexOf("BEGIN TRANSACTION;")).toBeLessThan(
      sql.indexOf("EXEC sp_executesql @sql")
    );
    expect(sql.indexOf("COMMIT TRANSACTION;")).toBeGreaterThan(
      sql.indexOf("EXEC sp_executesql @sql")
    );
    expect(assistant.MENARA_LOGIN_PREFIXES).toEqual(
      expect.arrayContaining([
        assistant.ASSISTANT_DB_LOGIN_PREFIX,
        provision.DB_CLIENT_LOGIN_PREFIX,
        provision.DB_CLIENT_DATA_LOGIN_PREFIX,
      ])
    );
  });

  it("drops only orphaned users with Menara's prefixes from a restored database", () => {
    const sql = assistant.mssqlDropOrphanedMenaraUsersSql({
      database: HOSTILE_MSSQL,
    });
    expect(sql).toContain(`DECLARE @db sysname = N'a]b''c; DROP LOGIN sa--';`);
    expect(sql).toContain(
      "NOT EXISTS (SELECT 1 FROM sys.server_principals sp WHERE sp.sid = dp.sid)"
    );
    expect(sql).toContain("dp.name LIKE N''menara[_]dw[_]%''");
    expect(sql.indexOf("ALTER AUTHORIZATION")).toBeLessThan(
      sql.indexOf("DROP USER")
    );
  });

  it("db_datareader for the read-only login, refusing any other role there", () => {
    const sql = assistant.mssqlGrantDatabaseSql({
      database: "kestrel_reports",
      login: "menara_ro_kestrel_qa",
      role: "db_datareader",
    });
    expect(sql).toContain("ALTER ROLE db_datareader ADD MEMBER");
    expect(sql).toContain("holds roles besides db_datareader");
    expect(sql).not.toContain("is_trustworthy_on");
  });

  it("drops the login's user from every user database by SID, then the login", () => {
    const sql = assistant.mssqlDropLoginSql({ login: "menara_rw_kestrel_qa" });
    expect(sql).toContain("database_id > 4 AND state = 0");
    expect(sql).toContain("WHERE sid = @sid AND name <> N''dbo''");
    expect(sql).toContain("ALTER AUTHORIZATION ON SCHEMA::");
    expect(sql.indexOf("DROP USER")).toBeLessThan(sql.indexOf("DROP LOGIN"));
    expect(sql.indexOf("KILL")).toBeLessThan(sql.indexOf("DROP LOGIN"));
  });

  it("the Assistant's mapped-elsewhere check skips the databases the DB client granted", () => {
    const sql = assistant.mssqlEnableAssistantDbSql({
      database: "kestrel_qa",
      login: "menara_ro_kestrel_qa",
      password: LOGIN_PW,
      adopt: true,
      previousCopies: ["kestrel_qa__previous"],
      grantedDatabases: ["kestrel_reports"],
    });
    expect(sql).toContain(
      "AND name NOT IN (N'kestrel_qa__previous', N'kestrel_reports')"
    );
  });
});

describe("MySQL / MariaDB", () => {
  it("full login: '%' account, global privileges stripped, nothing global granted", () => {
    const sql = provision.mysqlEnableDbClientLoginSql({
      user: "menara_rw_kestrel_qa",
      password: LOGIN_PW,
      adopt: true,
    });
    expect(sql).toContain(
      "CREATE USER IF NOT EXISTS 'menara_rw_kestrel_qa'@'%'"
    );
    expect(sql).toContain("MAX_USER_CONNECTIONS 20");
    expect(sql).toContain(
      "REVOKE ALL PRIVILEGES ON *.* FROM 'menara_rw_kestrel_qa'@'%';"
    );
    expect(sql).toContain(
      "REVOKE GRANT OPTION ON *.* FROM 'menara_rw_kestrel_qa'@'%';"
    );
    expect(sql).not.toMatch(/GRANT (?!OPTION)/);
    expect(sql).not.toMatch(/PROCESS|SUPER/);
    const fresh = provision.mysqlEnableDbClientLoginSql({
      user: "menara_rw_kestrel_qa",
      password: LOGIN_PW,
      adopt: false,
    });
    expect(fresh).not.toContain("IF NOT EXISTS");
  });

  it("ALL on one database, wildcards and backticks escaped, no GRANT OPTION", () => {
    const sql = provision.mysqlGrantDbClientSql({
      database: "kestrel_qa%`x",
      user: "menara_rw_kestrel_qa",
    });
    expect(sql).toBe(
      "GRANT ALL PRIVILEGES ON `kestrel\\_qa\\%``x`.* TO 'menara_rw_kestrel_qa'@'%';"
    );
    expect(sql).not.toContain("WITH GRANT OPTION");
  });

  it("refuses a user name or password that would need escaping", () => {
    expect(() =>
      provision.mysqlGrantDbClientSql({ database: "d", user: "x'@'%" })
    ).toThrow();
    expect(() =>
      provision.mysqlEnableDbClientLoginSql({
        user: "x",
        password: "a'b",
        adopt: false,
      })
    ).toThrow();
  });

  it("read-only login: SELECT for its loopback and its '%' account", () => {
    const sql = assistant.mysqlGrantReadDatabaseSql({
      database: "kestrel_reports",
      user: "menara_ro_kestrel_qa",
      password: LOGIN_PW,
    });
    expect(sql).toContain(
      "GRANT SELECT ON `kestrel\\_reports`.* TO 'menara_ro_kestrel_qa'@'127.0.0.1';"
    );
    expect(sql).toContain(
      "GRANT SELECT ON `kestrel\\_reports`.* TO 'menara_ro_kestrel_qa'@'%';"
    );
    expect(sql).not.toMatch(/GRANT (ALL|INSERT|UPDATE|DELETE)/);
    expect(
      assistant.mysqlDisableAssistantDbSql({ user: "menara_ro_kestrel_qa" })
    ).toBe(
      "DROP USER IF EXISTS 'menara_ro_kestrel_qa'@'127.0.0.1', 'menara_ro_kestrel_qa'@'%';"
    );
  });
});

describe("runners", () => {
  it("postgres enable: verifier and SQL on stdin, nothing secret in argv", async () => {
    const result = await provision.enableDbClientLogin(service(), {
      environmentId: ENV_ID,
      ownLogin: null,
      password: null,
    });
    expect(result.login).toBe("menara_rw_kestrel_qa");
    expect(result.password).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(ssh.calls).toHaveLength(1);
    const call = ssh.calls[0] as ExecCall;
    expect(call.command).toContain("docker exec -i 'kestrel-db'");
    expect(call.command).not.toContain(result.password);
    expect(call.command).not.toContain("SCRAM-SHA-256");
    expect(call.stdin).toContain("SCRAM-SHA-256$");
    expect(call.stdin).not.toContain(result.password);
  });

  it("the environment's own login keeps its stored password", async () => {
    const result = await provision.enableDbClientLogin(
      service({ dbType: "mysql", dbPassword: ADMIN_PW }),
      {
        environmentId: ENV_ID,
        ownLogin: "menara_rw_kestrel_qa",
        password: LOGIN_PW,
      }
    );
    expect(result.password).toBe(LOGIN_PW);
    // Adopting: no probe for a foreign user.
    expect(ssh.calls).toHaveLength(1);
    expect(ssh.calls[0]?.stdin).toContain(`IDENTIFIED BY '${LOGIN_PW}'`);
    expect(ssh.calls[0]?.command).not.toContain(LOGIN_PW);
    expect(ssh.calls[0]?.command).not.toContain(ADMIN_PW);
  });

  it("mysql: a foreign user of that name is refused before any change", async () => {
    ssh.results = [{ code: 0, stdout: "1\n", stderr: "" }];
    await expect(
      provision.enableDbClientLogin(
        service({ dbType: "mysql", dbPassword: ADMIN_PW }),
        { environmentId: ENV_ID, ownLogin: null, password: null }
      )
    ).rejects.toBeInstanceOf(provision.DbClientLoginRefused);
    expect(ssh.calls).toHaveLength(1);
  });

  it("mssql: a first enable failing halfway drops what it created; errors are redacted", async () => {
    ssh.results = [
      { code: 1, stdout: "", stderr: `boom ${ADMIN_PW} ${LOGIN_PW}` },
    ];
    const failed = await provision
      .enableDbClientLogin(service({ dbType: "mssql", dbPassword: ADMIN_PW }), {
        environmentId: ENV_ID,
        ownLogin: null,
        password: null,
      })
      .catch((e: Error) => e);
    expect(failed).toBeInstanceOf(Error);
    expect(String((failed as Error).message)).not.toContain(ADMIN_PW);
    expect(ssh.calls).toHaveLength(2);
    expect(ssh.calls[1]?.stdin).toContain("DROP LOGIN");
  });

  it("a shared binding has no login to make", async () => {
    await expect(
      provision.enableDbClientLogin(
        service({
          dbKind: "shared",
          dbRole: "kestrel_app",
          dbPasswordVariable: "DB_PASSWORD",
        }),
        { environmentId: ENV_ID, ownLogin: null, password: null }
      )
    ).rejects.toThrow(/shared/);
    expect(ssh.calls).toHaveLength(0);
  });

  it("mssql grant: a TRUSTWORTHY refusal becomes dbClientTrustworthy", async () => {
    ssh.results = [
      {
        code: 1,
        stdout: "",
        stderr: "Msg 50000: menara-db-client-trustworthy: the database is…",
      },
    ];
    const failed = await provision
      .grantDbClientDatabase(
        service({ dbType: "mssql", dbPassword: ADMIN_PW }),
        {
          environmentId: ENV_ID,
          login: "menara_rw_kestrel_qa",
          database: "kestrel_reports",
          readLogin: null,
        }
      )
      .catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(CodedHTTPException);
    expect((failed as InstanceType<typeof CodedHTTPException>).code).toBe(
      "dbClientTrustworthy"
    );
  });

  it("a grant on a login gone from the server says so", async () => {
    ssh.results = [
      {
        code: 3,
        stdout: "",
        stderr: "ERROR: menara-assistant-login-missing: role not found",
      },
    ];
    await expect(
      provision.grantDbClientDatabase(service(), {
        environmentId: ENV_ID,
        login: "menara_rw_kestrel_qa",
        database: "kestrel_reports",
        readLogin: "menara_ro_kestrel_qa",
      })
    ).rejects.toBeInstanceOf(provision.DbClientLoginMissing);
  });

  it("read-only grant on container postgres sets a password over stdin", async () => {
    const result = await assistant.grantAssistantDbDatabase(service(), {
      environmentId: ENV_ID,
      login: "menara_ro_kestrel_qa",
      password: null,
      database: "kestrel_reports",
      appRoles: [],
    });
    expect(result.password).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(ssh.calls[0]?.command).not.toContain(result.password as string);
    expect(ssh.calls[0]?.command).toContain("kestrel_reports");
    expect(ssh.calls[0]?.stdin).toContain("SCRAM-SHA-256$");
  });

  it("disable: postgres drops everywhere; mysql drops the account, then kills its connections", async () => {
    await provision.disableDbClientLogin(service(), {
      environmentId: ENV_ID,
      login: "menara_rw_kestrel_qa",
    });
    expect(ssh.calls[0]?.command).toContain("REASSIGN OWNED");
    expect(ssh.calls[0]?.command).toContain("DROP ROLE");
    ssh.calls = [];
    ssh.results = [
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: "41\n42\n", stderr: "" },
    ];
    await provision.disableDbClientLogin(
      service({ dbType: "mysql", dbPassword: ADMIN_PW }),
      { environmentId: ENV_ID, login: "menara_rw_kestrel_qa" }
    );
    expect(ssh.calls).toHaveLength(3);
    expect(ssh.calls[0]?.stdin).toBe(
      `${ADMIN_PW}\nDROP USER IF EXISTS 'menara_rw_kestrel_qa'@'%';\n`
    );
    expect(ssh.calls[2]?.stdin).toBe(
      `${ADMIN_PW}\nKILL CONNECTION 41;\nKILL CONNECTION 42;\n`
    );
  });
});

describe("preflightLogin", () => {
  type Deps = Parameters<typeof provision.preflightLogin>[1];
  const tunnel = {
    engine: "postgres" as const,
    database: "kestrel_qa",
    via: { kind: "tunnel" as const, host: "10.0.0.5", port: 5432 },
  };
  const bridge = {
    ...tunnel,
    via: {
      kind: "bridge" as const,
      container: "kestrel-db",
      runtime: "podman" as const,
      port: 5432,
    },
  };
  const row = {
    serviceType: "docker" as const,
    serviceName: "kestrel-db",
    dbType: "postgres" as const,
    databaseHost: null,
    runtime: null,
  };
  const creds = { user: "menara_rw_kestrel_qa", password: LOGIN_PW };
  const handle = (rows: unknown[][] = []) => ({
    run: vi.fn(async () => ({
      columns: [],
      rows,
      rowsAffected: null,
      truncated: false,
      moreResultSets: false,
      durationMs: 1,
    })),
    close: vi.fn(async () => {}),
  });
  const deps = (
    target: typeof tunnel | typeof bridge,
    open: (password: string) => unknown
  ): Deps => ({
    resolveTarget: vi.fn(async () => target),
    openDbHandle: vi.fn(async (_t, c) => {
      const result = open(c.password);
      if (result instanceof Error) throw result;
      return result as never;
    }),
  });
  const run = (d: Deps, dbType: "postgres" | "mssql" = "postgres") =>
    provision.preflightLogin(
      {
        service: { ...row, dbType },
        database: "kestrel_qa",
        creds,
        ssh: {} as never,
      },
      d
    );

  it("ok when the right password connects and a wrong one is refused", async () => {
    const d = deps(tunnel, (pw) =>
      pw === LOGIN_PW ? handle() : dbClientAuthFailed(creds.user)
    );
    expect(await run(d)).toEqual({ ok: true, trustAuth: false });
    const wrong = vi.mocked(d.openDbHandle).mock.calls[1]?.[1];
    expect(wrong?.user).toBe(creds.user);
    expect(wrong?.password).not.toBe(LOGIN_PW);
  });

  it("refuses with dbClientTrustAuth when a wrong password gets in over the tunnel", async () => {
    const d = deps(tunnel, () => handle());
    expect(await run(d)).toEqual({
      ok: false,
      code: "dbClientTrustAuth",
      params: { database: "kestrel_qa" },
    });
  });

  it("reports, not refuses, trust on the exec bridge", async () => {
    const d = deps(bridge, () => handle());
    expect(await run(d)).toEqual({ ok: true, trustAuth: true });
  });

  it("passes the coded connect failure of the right password on", async () => {
    const d = deps(tunnel, () => dbClientUnreachable("10.0.0.5", 5432));
    expect(await run(d)).toEqual({
      ok: false,
      code: "dbClientUnreachable",
      params: { host: "10.0.0.5", port: 5432 },
    });
  });

  it("refuses a TRUSTWORTHY SQL Server database owned by a sysadmin", async () => {
    const d = deps(tunnel, (pw) =>
      pw === LOGIN_PW ? handle([[1]]) : dbClientAuthFailed(creds.user)
    );
    expect(await run(d, "mssql")).toEqual({
      ok: false,
      code: "dbClientTrustworthy",
      params: { database: "kestrel_qa" },
    });
  });

  it("never puts the password in a result", async () => {
    const d = deps(tunnel, () => handle());
    expect(JSON.stringify(await run(d))).not.toContain(LOGIN_PW);
  });
});

describe("sqlcmd for provisioning: no variable substitution", () => {
  it("passes -x once, so a $(…) in a name or a script is never expanded", async () => {
    const { sqlcmdStdinCommand } = await import("@/lib/jobs/commands");
    const plain = sqlcmdStdinCommand("sa", "docker", "kestrel-db");
    expect(plain.match(/'\\''-x'\\''/g)).toHaveLength(2);
    // Two binaries probed, one -x each, also when the caller passes it.
    const withX = sqlcmdStdinCommand("sa", "docker", "kestrel-db", ["-x"]);
    expect(withX.match(/'\\''-x'\\''/g)).toHaveLength(2);
  });

  it("the grant and drop runners use it", async () => {
    await provision.grantDbClientDatabase(
      service({ dbType: "mssql", dbPassword: ADMIN_PW }),
      {
        environmentId: ENV_ID,
        login: "menara_rw_kestrel_qa",
        database: "cnry$(SQLCMDPASSWORD)x",
        readLogin: null,
      }
    );
    expect(ssh.calls[0]?.command).toContain("'\\''-x'\\''");
    expect(ssh.calls[0]?.stdin).toContain("N'cnry$(SQLCMDPASSWORD)x'");
  });
});

describe("MySQL rights on a database name that is gone", () => {
  it("revokes the full login's and the read-only login's rights on that name", () => {
    expect(
      provision.mysqlRevokeDatabaseSql({
        database: "kestrel_old",
        fullLogin: "menara_rw_kestrel_qa",
        dataLogin: null,
        readLogin: "menara_ro_kestrel_qa",
      })
    ).toBe(
      [
        "REVOKE ALL PRIVILEGES ON `kestrel\\_old`.* FROM 'menara_rw_kestrel_qa'@'%';",
        "REVOKE SELECT ON `kestrel\\_old`.* FROM 'menara_ro_kestrel_qa'@'127.0.0.1';",
        "REVOKE SELECT ON `kestrel\\_old`.* FROM 'menara_ro_kestrel_qa'@'%';",
      ].join("\n")
    );
    expect(
      provision.mysqlRevokeDatabaseSql({
        database: "d",
        fullLogin: null,
        dataLogin: null,
        readLogin: null,
      })
    ).toBe("");
  });

  it("runs with --force; a grant that was never there is no failure, anything else is", async () => {
    const mysqlService = service({ dbType: "mysql", dbPassword: ADMIN_PW });
    ssh.results = [
      {
        code: 1,
        stdout: "",
        stderr:
          "ERROR 1141 (42000) at line 2: There is no such grant defined for user 'menara_ro_kestrel_qa' on host '%'",
      },
    ];
    await provision.revokeMysqlDatabaseGrants(mysqlService, {
      database: "kestrel_old",
      fullLogin: "menara_rw_kestrel_qa",
      dataLogin: null,
      readLogin: "menara_ro_kestrel_qa",
    });
    expect(ssh.calls[0]?.command).toContain("--force");
    expect(ssh.calls[0]?.stdin).toContain("REVOKE ALL PRIVILEGES ON");
    ssh.results = [
      { code: 1, stdout: "", stderr: `ERROR 2002: cannot connect ${ADMIN_PW}` },
    ];
    const failed = await provision
      .revokeMysqlDatabaseGrants(mysqlService, {
        database: "kestrel_old",
        fullLogin: "menara_rw_kestrel_qa",
        dataLogin: null,
        readLogin: null,
      })
      .catch((e: Error) => e);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).not.toContain(ADMIN_PW);
    // Nothing to revoke: no server call.
    ssh.calls = [];
    await provision.revokeMysqlDatabaseGrants(mysqlService, {
      database: "kestrel_old",
      fullLogin: null,
      dataLogin: null,
      readLogin: null,
    });
    expect(ssh.calls).toHaveLength(0);
  });
});
