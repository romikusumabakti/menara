import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The Assistant's read-only database login (Stage 9 spec F.2): the generated
// SQL per engine (quoting, escaping, least privilege), the commands that run
// it (secrets on stdin, never in argv) and the redaction of failures. The
// Postgres SQL itself runs against a real cluster in
// tests/assistant-db-provision-scratch.test.ts.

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

const {
  ASSISTANT_DB_CONNECTION_LIMIT,
  AssistantDbLoginRefused,
  assistantDbLoginName,
  disableAssistantDbLogin,
  enableAssistantDbLogin,
  generateAssistantDbPassword,
  mssqlDisableAssistantDbSql,
  mssqlDropAssistantDbUserSql,
  mssqlEnableAssistantDbSql,
  mysqlAssistantDbProbeSql,
  mysqlDisableAssistantDbSql,
  mysqlEnableAssistantDbSql,
  pgDisableAssistantDbSql,
  pgEnableAssistantDbSql,
} = await import("@/lib/assistant-db/provision");
const { STDIN_PAYLOAD_MARKER } = await import("@/lib/privileged");
const { assistantDbUnavailableReason } = await import(
  "@/lib/assistant-db/availability"
);

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789a2";
const ADMIN_PW = "fictional-admin-Pw-31";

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

describe("assistantDbLoginName", () => {
  it("prefixes a plain database name", () => {
    expect(assistantDbLoginName("postgres", "kestrel_qa")).toBe(
      "menara_ro_kestrel_qa"
    );
  });

  it("hashes a name it had to change, so two names never collide", () => {
    const a = assistantDbLoginName("postgres", "Kestrel-QA");
    const b = assistantDbLoginName("postgres", "kestrel_qa");
    expect(a).toMatch(/^menara_ro_kestrel_qa_[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
    expect(assistantDbLoginName("postgres", "a'b\"c]`d")).toMatch(
      /^menara_ro_a_b_c__d_[0-9a-f]{8}$/
    );
  });

  it("fits each engine's name limit", () => {
    const long = "k".repeat(70);
    const pg = assistantDbLoginName("postgres", long);
    const my = assistantDbLoginName("mysql", long);
    const ms = assistantDbLoginName("mssql", long);
    expect(pg.length).toBe(63);
    expect(ms.length).toBe(63);
    expect(my.length).toBe(32);
    for (const name of [pg, my, ms]) expect(name).toMatch(/^[a-z0-9_]+$/);
    // MySQL's 32 characters: a 22-character name still fits as is.
    expect(assistantDbLoginName("mysql", "a".repeat(22))).toBe(
      `menara_ro_${"a".repeat(22)}`
    );
    expect(assistantDbLoginName("mysql", "a".repeat(23))).toMatch(
      /^menara_ro_a{13}_[0-9a-f]{8}$/
    );
  });
});

describe("generateAssistantDbPassword", () => {
  it("is 32 alphanumerics with upper, lower and digit, never repeated", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const pw = generateAssistantDbPassword();
      expect(pw).toMatch(/^[A-Za-z0-9]{32}$/);
      expect(pw).toMatch(/[A-Z]/);
      expect(pw).toMatch(/[a-z]/);
      expect(pw).toMatch(/[0-9]/);
      seen.add(pw);
    }
    expect(seen.size).toBe(50);
  });
});

describe("assistantDbUnavailableReason", () => {
  const base = {
    dbKind: "container",
    serviceType: "docker",
    dbType: "postgres",
    dbName: "kestrel_qa",
    hasAdminPassword: false,
  };
  it("refuses incomplete config and missing admin passwords", () => {
    expect(assistantDbUnavailableReason(base)).toBeNull();
    expect(assistantDbUnavailableReason({ ...base, dbKind: null })).toBeNull();
    expect(assistantDbUnavailableReason({ ...base, dbKind: "shared" })).toBe(
      null
    );
    expect(assistantDbUnavailableReason({ ...base, dbName: null })).toBe(
      "incomplete"
    );
    expect(assistantDbUnavailableReason({ ...base, dbType: "mssql" })).toBe(
      "adminPasswordMissing"
    );
    expect(
      assistantDbUnavailableReason({
        ...base,
        dbType: "mysql",
        hasAdminPassword: true,
      })
    ).toBeNull();
  });

  it("allows external databases Menara has an admin path to", () => {
    expect(
      assistantDbUnavailableReason({
        ...base,
        dbKind: "external",
        dbType: "mssql",
        hasAdminPassword: true,
      })
    ).toBeNull();
    expect(
      assistantDbUnavailableReason({
        ...base,
        dbKind: "external",
        serviceType: "systemd",
      })
    ).toBeNull();
    expect(
      assistantDbUnavailableReason({
        ...base,
        dbKind: "external",
        dbType: "mysql",
      })
    ).toBe("adminPasswordMissing");
  });

  it("allows Postgres run by systemd", () => {
    expect(
      assistantDbUnavailableReason({ ...base, serviceType: "systemd" })
    ).toBeNull();
    expect(
      assistantDbUnavailableReason({ ...base, serviceType: "kubernetes" })
    ).toBeNull();
    expect(
      assistantDbUnavailableReason({
        ...base,
        serviceType: "systemd",
        dbType: "mysql",
        hasAdminPassword: true,
      })
    ).toBeNull();
  });
});

describe("pgEnableAssistantDbSql", () => {
  const sql = pgEnableAssistantDbSql({
    database: "kestrel_qa",
    role: "menara_ro_kestrel_qa",
    environmentId: ENV_ID,
    appRoles: ["kestrel_app"],
    adopt: false,
  });

  it("pins the search path before anything else", () => {
    expect(sql.split("\n")[0]).toBe("SET search_path = pg_catalog, pg_temp;");
  });

  it("grants CONNECT on this database only, no predefined roles, no password", () => {
    expect(sql).toContain(
      'GRANT CONNECT ON DATABASE "kestrel_qa" TO "menara_ro_kestrel_qa";'
    );
    expect(sql).not.toMatch(/pg_read_all_data|pg_read_server_files|pg_monitor/);
    expect(sql).not.toMatch(/GRANT\s+"?pg_/i);
    expect(sql).toContain("PASSWORD NULL");
    expect(sql).toMatch(
      /NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS/
    );
  });

  it("sets read-only and a 10 s statement timeout on the role", () => {
    expect(sql).toContain(
      'ALTER ROLE "menara_ro_kestrel_qa" SET default_transaction_read_only = on;'
    );
    expect(sql).toContain(
      `ALTER ROLE "menara_ro_kestrel_qa" SET statement_timeout = '10s';`
    );
  });

  it("grants SELECT and default privileges for the owners and the app role", () => {
    expect(sql).toContain("GRANT SELECT ON ALL TABLES IN SCHEMA %I TO %I");
    expect(sql).toContain("GRANT USAGE ON SCHEMA %I TO %I");
    expect(sql).toContain(
      "ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT SELECT ON TABLES TO %I"
    );
    // The app role is named inside the DO body (a doubled-quote literal).
    expect(sql).toContain("rolname = ''kestrel_app''");
  });

  it("marks the role for this environment and refuses one it did not make", () => {
    expect(sql).toContain(`menara:${ENV_ID}`);
    // A first enable refuses any existing role of that name.
    expect(sql).toContain("menara-assistant-login-exists");
  });

  it("verifies the role can't write before committing", () => {
    expect(sql).toContain("has_schema_privilege");
    expect(sql).toContain("has_table_privilege");
    expect(sql).toContain(
      "INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER"
    );
  });

  it("escapes quotes in names so they can't end a literal or identifier", () => {
    const hostile = pgEnableAssistantDbSql({
      database: `x"; DROP DATABASE y; --'`,
      role: `r"'`,
      environmentId: ENV_ID,
      appRoles: [`a'b`],
      adopt: false,
    });
    expect(hostile).toContain(
      `GRANT CONNECT ON DATABASE "x""; DROP DATABASE y; --'" TO "r""'";`
    );
    // Inside the DO literal every quote of a value is doubled twice over.
    expect(hostile).toContain("rolname = ''a''''b''");
  });

  it("refuses an environment id that isn't a uuid", () => {
    expect(() =>
      pgEnableAssistantDbSql({
        database: "d",
        role: "r",
        environmentId: "x' OR '1",
        appRoles: [],
        adopt: false,
      })
    ).toThrow(/uuid/);
  });
});

describe("pgEnableAssistantDbSql with a password verifier", () => {
  const VERIFIER = "SCRAM-SHA-256$4096:abc$def:ghi";
  const base = {
    database: "kestrel_qa",
    role: "menara_ro_kestrel_qa",
    environmentId: ENV_ID,
    appRoles: [],
  };

  it("sets the role's password from a SCRAM verifier, never plaintext", () => {
    for (const adopt of [false, true]) {
      const sql = pgEnableAssistantDbSql({
        ...base,
        adopt,
        passwordVerifier: VERIFIER,
      });
      expect(sql).toContain(`PASSWORD '${VERIFIER}'`);
      expect(sql).not.toContain("PASSWORD NULL");
    }
    // A created role gets it in its CREATE ROLE too (inside the DO body).
    expect(
      pgEnableAssistantDbSql({
        ...base,
        adopt: false,
        passwordVerifier: VERIFIER,
      })
    ).toContain("NOBYPASSRLS PASSWORD %L");
  });

  it("without a verifier the SQL is exactly today's", () => {
    for (const adopt of [false, true]) {
      expect(
        pgEnableAssistantDbSql({ ...base, adopt, passwordVerifier: undefined })
      ).toBe(pgEnableAssistantDbSql({ ...base, adopt }));
    }
  });

  it("refuses anything that isn't a SCRAM-SHA-256 verifier", () => {
    for (const bad of [
      "plain-Password1",
      "SCRAM-SHA-256$4096:a'b$c:d",
      "md5abc",
    ]) {
      expect(() =>
        pgEnableAssistantDbSql({ ...base, adopt: false, passwordVerifier: bad })
      ).toThrow(/verifier/);
    }
  });
});

describe("pgDisableAssistantDbSql", () => {
  it("drops only the marked role, its privileges first", () => {
    const sql = pgDisableAssistantDbSql({
      role: "menara_ro_kestrel_qa",
      environmentId: ENV_ID,
    });
    expect(sql.split("\n")[0]).toBe("SET search_path = pg_catalog, pg_temp;");
    expect(sql).toContain("DROP OWNED BY %I");
    expect(sql).toContain("DROP ROLE %I");
    expect(sql.indexOf("DROP OWNED")).toBeLessThan(sql.indexOf("DROP ROLE"));
    expect(sql).toContain(`menara:${ENV_ID}`);
  });
});

describe("legacy role markers", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const list = `(''menara:${ENV_ID}'', ''oldtool:${ENV_ID}'')`;

  it("adopts and drops a role commented with the legacy marker", () => {
    vi.stubEnv("MENARA_LEGACY_NAME", "oldtool");
    const enable = pgEnableAssistantDbSql({
      database: "kestrel_qa",
      role: "menara_ro_kestrel_qa",
      environmentId: ENV_ID,
      appRoles: [],
      adopt: true,
    });
    expect(enable).toContain(
      `ELSIF COALESCE(shobj_description(role_oid, ''pg_authid''), '''') NOT IN ${list} THEN`
    );
    // Writes keep the menara marker.
    expect(enable).toContain(
      `format(''COMMENT ON ROLE %I IS %L'', ''menara_ro_kestrel_qa'', ''menara:${ENV_ID}'')`
    );
    const drop = pgDisableAssistantDbSql({
      role: "menara_ro_kestrel_qa",
      environmentId: ENV_ID,
    });
    expect(drop).toContain(
      `IF COALESCE(shobj_description(role_oid, ''pg_authid''), '''') NOT IN ${list} THEN`
    );
  });

  it("only the menara marker without legacy config", () => {
    const drop = pgDisableAssistantDbSql({
      role: "menara_ro_kestrel_qa",
      environmentId: ENV_ID,
    });
    expect(drop).not.toContain("oldtool");
    expect(drop).toContain(
      `IF shobj_description(role_oid, ''pg_authid'') IS DISTINCT FROM ''menara:${ENV_ID}'' THEN`
    );
  });
});

describe("mssqlEnableAssistantDbSql", () => {
  it("creates a login and a db_datareader user, refusing a privileged one", () => {
    const sql = mssqlEnableAssistantDbSql({
      database: "kestrel_qa",
      login: "menara_ro_kestrel_qa",
      password: "Abc123def456ghi789jkl012mno345pq",
      adopt: false,
    });
    expect(sql).toContain("DECLARE @db sysname = N'kestrel_qa';");
    expect(sql).toContain("DECLARE @login sysname = N'menara_ro_kestrel_qa';");
    expect(sql).toContain("QUOTENAME(@pw, '''')");
    expect(sql).toContain("CREATE LOGIN");
    expect(sql).toContain("ALTER ROLE db_datareader ADD MEMBER");
    expect(sql).toContain("sys.server_role_members");
    expect(sql).not.toMatch(/db_datawriter|db_owner|sysadmin\b(?! )/);
  });

  it("escapes quotes in every value it embeds", () => {
    const sql = mssqlEnableAssistantDbSql({
      database: "a'b]c",
      login: "l'x",
      password: "p'w",
      adopt: false,
    });
    expect(sql).toContain("DECLARE @db sysname = N'a''b]c';");
    expect(sql).toContain("DECLARE @login sysname = N'l''x';");
    expect(sql).toContain("DECLARE @pw nvarchar(128) = N'p''w';");
    // Identifiers are bracketed by QUOTENAME at run time, never by hand.
    expect(sql).not.toContain("[a'b]c]");
  });
});

describe("SQL Server previous copies of a restore", () => {
  it("leaves the recorded previous copies out of the mapped-elsewhere check", () => {
    const sql = mssqlEnableAssistantDbSql({
      database: "kestrel_qa",
      login: "menara_ro_kestrel_qa",
      password: "Abc1",
      adopt: true,
      previousCopies: ["kestrel_qa__previous", "o'x__previous"],
    });
    expect(sql).toContain(
      "SELECT name FROM sys.databases WHERE name <> @db AND state = 0 AND name NOT IN (N'kestrel_qa__previous', N'o''x__previous');"
    );
    // Without copies the check is unchanged.
    expect(
      mssqlEnableAssistantDbSql({
        database: "kestrel_qa",
        login: "menara_ro_kestrel_qa",
        password: "Abc1",
        adopt: true,
      })
    ).toContain(
      "SELECT name FROM sys.databases WHERE name <> @db AND state = 0;"
    );
  });

  it("drops the user mapped to the login from a database, by the login's SID", () => {
    const sql = mssqlDropAssistantDbUserSql({
      database: "kestrel_qa__previous",
      login: "menara_ro_kestrel_qa",
    });
    expect(sql).toContain("DECLARE @db sysname = N'kestrel_qa__previous';");
    expect(sql).toContain("DECLARE @login sysname = N'menara_ro_kestrel_qa';");
    expect(sql).toContain(
      "IF DB_ID(@db) IS NOT NULL AND SUSER_SID(@login) IS NOT NULL"
    );
    expect(sql).toContain("WHERE sid = SUSER_SID(@login)");
    expect(sql).toContain("DROP USER");
    // Only a user: the login itself (and its user in D) stays.
    expect(sql).not.toContain("DROP LOGIN");
  });

  it("passes the copies to the enable script", async () => {
    await enableAssistantDbLogin(
      service({ dbType: "mssql", dbPassword: "Adm1n-pw", dbUser: "sa" }),
      {
        environmentId: ENV_ID,
        ownLogin: "menara_ro_kestrel_qa",
        password: "Abc123def456ghi789jkl012mno345pq",
        previousCopies: ["kestrel_qa__previous"],
      }
    ).catch(() => {});
    expect(ssh.calls[0]?.stdin).toContain(
      "AND name NOT IN (N'kestrel_qa__previous')"
    );
  });
});

describe("mssqlDisableAssistantDbSql", () => {
  it("drops the user, ends the login's sessions, then drops the login", () => {
    const sql = mssqlDisableAssistantDbSql({
      login: "menara_ro_kestrel_qa",
    });
    expect(sql).toContain("DROP USER");
    expect(sql).toContain("KILL");
    expect(sql).toContain("DROP LOGIN");
    expect(sql.indexOf("DROP USER")).toBeLessThan(sql.indexOf("DROP LOGIN"));
  });
});

describe("mysqlEnableAssistantDbSql", () => {
  it("grants SELECT on this database only, local TCP only", () => {
    const sql = mysqlEnableAssistantDbSql({
      database: "kestrel_qa",
      user: "menara_ro_kestrel_qa",
      password: "Abc123def456ghi789jkl012mno345pq",
      adopt: true,
    });
    expect(sql).toContain(
      "CREATE USER IF NOT EXISTS 'menara_ro_kestrel_qa'@'127.0.0.1'"
    );
    expect(sql).toContain(
      "REVOKE ALL PRIVILEGES, GRANT OPTION FROM 'menara_ro_kestrel_qa'@'127.0.0.1';"
    );
    // `_` is a wildcard in a GRANT's database name: escaped, so the grant
    // can't match kestrelXqa.
    expect(sql).toContain(
      "GRANT SELECT ON `kestrel\\_qa`.* TO 'menara_ro_kestrel_qa'@'127.0.0.1';"
    );
    expect(sql).toContain("MAX_USER_CONNECTIONS");
    expect(sql).not.toMatch(/GRANT (ALL|INSERT|UPDATE|DELETE)/);
  });

  it("allows 10 connections: the Assistant and the DB client's read sessions share the login", () => {
    expect(ASSISTANT_DB_CONNECTION_LIMIT).toBe(10);
    const mysqlSql = mysqlEnableAssistantDbSql({
      database: "kestrel_qa",
      user: "menara_ro_kestrel_qa",
      password: "x".repeat(32),
      adopt: true,
    });
    expect(mysqlSql).toContain("MAX_USER_CONNECTIONS 10;");
    expect(mysqlSql).not.toContain("MAX_USER_CONNECTIONS 5;");
    const pgSql = pgEnableAssistantDbSql({
      database: "kestrel_qa",
      role: "menara_ro_kestrel_qa",
      environmentId: ENV_ID,
      appRoles: ["kestrel_app"],
      adopt: false,
    });
    expect(pgSql).toContain("CONNECTION LIMIT 10 ");
    expect(pgSql).not.toContain("CONNECTION LIMIT 5 ");
  });

  it("a login the environment doesn't record gets a plain CREATE USER, which fails if one appeared since the probe", () => {
    const sql = mysqlEnableAssistantDbSql({
      database: "kestrel_qa",
      user: "menara_ro_kestrel_qa",
      password: "Abc123def456ghi789jkl012mno345pq",
      adopt: false,
    });
    expect(sql).toContain(
      "CREATE USER 'menara_ro_kestrel_qa'@'127.0.0.1' IDENTIFIED BY"
    );
    expect(sql).not.toContain("IF NOT EXISTS");
    expect(sql).not.toContain("ALTER USER");
  });

  it("escapes % and backticks in the database name", () => {
    const sql = mysqlEnableAssistantDbSql({
      database: "a%b`c",
      user: "menara_ro_x",
      password: "Abc1",
      adopt: false,
    });
    expect(sql).toContain("GRANT SELECT ON `a\\%b``c`.*");
  });

  it("refuses a user or password outside [A-Za-z0-9_]", () => {
    expect(() =>
      mysqlEnableAssistantDbSql({
        database: "d",
        user: "x'@'%",
        password: "Abc1",
        adopt: false,
      })
    ).toThrow();
    expect(() =>
      mysqlEnableAssistantDbSql({
        database: "d",
        user: "x",
        password: "a'b",
        adopt: false,
      })
    ).toThrow();
  });

  it("drops the user on disable", () => {
    // With the DB client's `%` account of the same user.
    expect(mysqlDisableAssistantDbSql({ user: "menara_ro_x" })).toBe(
      "DROP USER IF EXISTS 'menara_ro_x'@'127.0.0.1', 'menara_ro_x'@'%';"
    );
  });
});

describe("enableAssistantDbLogin / disableAssistantDbLogin", () => {
  let logged: unknown[][];
  beforeEach(() => {
    ssh.calls = [];
    ssh.results = [];
    logged = [];
    vi.spyOn(console, "error").mockImplementation((...args) => {
      logged.push(args);
    });
  });

  it("postgres: provisions as postgres in the environment's database, then connects as the role", async () => {
    const result = await enableAssistantDbLogin(service(), {
      environmentId: ENV_ID,
      ownLogin: null,
      password: null,
    });
    expect(result).toEqual({ login: "menara_ro_kestrel_qa", password: null });
    const [provision, check] = ssh.calls;
    expect(provision?.command).toMatch(/^docker exec 'kestrel-db' bash -c /);
    expect(provision?.command).toContain(
      "psql -X -q -1 -v ON_ERROR_STOP=on -U postgres -d"
    );
    expect(provision?.command).toContain("kestrel_qa");
    expect(check?.command).toContain("menara_ro_kestrel_qa");
    expect(check?.command).toContain("-U");
  });

  it("postgres: a role that can't connect is dropped again and the error says why", async () => {
    ssh.results = [
      { code: 0, stdout: "", stderr: "" },
      {
        code: 2,
        stdout: "",
        stderr:
          'FATAL:  Peer authentication failed for user "menara_ro_kestrel_qa"',
      },
      { code: 0, stdout: "", stderr: "" },
    ];
    await expect(
      enableAssistantDbLogin(service(), {
        environmentId: ENV_ID,
        ownLogin: null,
        password: null,
      })
    ).rejects.toThrow(/local connections/);
    expect(ssh.calls).toHaveLength(3);
    expect(ssh.calls[2]?.command).toContain("DROP ROLE");
  });

  it("mssql: script and both passwords on stdin, none in argv", async () => {
    const result = await enableAssistantDbLogin(
      service({ dbType: "mssql", dbPassword: ADMIN_PW, dbUser: "sa" }),
      { environmentId: ENV_ID, ownLogin: null, password: null }
    );
    expect(result.login).toBe("menara_ro_kestrel_qa");
    expect(result.password).toMatch(/^[A-Za-z0-9]{32}$/);
    const password = result.password as string;
    const [provision, check] = ssh.calls;
    expect(provision?.command).toMatch(/^docker exec -i 'kestrel-db' bash -c /);
    expect(provision?.stdin?.startsWith(`${ADMIN_PW}\n`)).toBe(true);
    expect(provision?.stdin).toContain(password);
    expect(check?.stdin).toBe(`${password}\n`);
    for (const call of ssh.calls) {
      expect(call.command).not.toContain(password);
      expect(call.command).not.toContain(ADMIN_PW);
    }
  });

  it("mysql: reuses the stored password on a rerun", async () => {
    const reused = "Stored1Password2For3The4Login5ab";
    const result = await enableAssistantDbLogin(
      service({ dbType: "mysql", dbPassword: ADMIN_PW }),
      {
        environmentId: ENV_ID,
        ownLogin: "menara_ro_kestrel_qa",
        password: reused,
      }
    );
    expect(result.password).toBe(reused);
    expect(ssh.calls[0]?.stdin?.startsWith(`${ADMIN_PW}\n`)).toBe(true);
    expect(ssh.calls[0]?.stdin).toContain(`IDENTIFIED BY '${reused}'`);
    expect(ssh.calls[0]?.command).toContain("root");
    expect(ssh.calls[0]?.command).not.toContain(reused);
  });

  it("redacts both passwords from a failure and the log", async () => {
    ssh.results = [
      {
        code: 1,
        stdout: "",
        stderr: `ERROR near 'IDENTIFIED BY' using ${ADMIN_PW}`,
      },
    ];
    const reused = "Stored1Password2For3The4Login5ab";
    const error = await enableAssistantDbLogin(
      service({ dbType: "mysql", dbPassword: ADMIN_PW }),
      {
        environmentId: ENV_ID,
        ownLogin: "menara_ro_kestrel_qa",
        password: reused,
      }
    ).then(
      () => null,
      (e: Error) => e
    );
    expect(error?.message).toContain("[redacted]");
    expect(error?.message).not.toContain(ADMIN_PW);
    const log = JSON.stringify(logged.map((a) => a.map(String)));
    expect(log).not.toContain(ADMIN_PW);
    expect(log).not.toContain(reused);
  });

  it("refuses a missing admin password before SSH", async () => {
    await expect(
      enableAssistantDbLogin(service({ dbType: "mssql" }), {
        environmentId: ENV_ID,
        ownLogin: null,
        password: null,
      })
    ).rejects.toThrow(/adminPasswordMissing/);
    await expect(
      enableAssistantDbLogin(service({ dbKind: "external", dbType: "mysql" }), {
        environmentId: ENV_ID,
        ownLogin: null,
        password: null,
      })
    ).rejects.toThrow(/adminPasswordMissing/);
    await expect(
      disableAssistantDbLogin(
        service({ dbKind: "external", dbType: "mssql" }),
        { environmentId: ENV_ID, login: "menara_ro_kestrel_qa" }
      )
    ).rejects.toThrow(/adminPasswordMissing/);
    expect(ssh.calls).toEqual([]);
  });

  it("external mssql: provisions like a container", async () => {
    const result = await enableAssistantDbLogin(
      service({
        dbType: "mssql",
        dbPassword: ADMIN_PW,
        dbUser: "sa",
        dbKind: "external",
      }),
      { environmentId: ENV_ID, ownLogin: null, password: null }
    );
    expect(result.login).toBe("menara_ro_kestrel_qa");
    expect(result.password).toMatch(/^[A-Za-z0-9]{32}$/);
    const password = result.password as string;
    const [provision, check] = ssh.calls;
    expect(provision?.command).toMatch(/^docker exec -i 'kestrel-db' bash -c /);
    expect(provision?.stdin?.startsWith(`${ADMIN_PW}\n`)).toBe(true);
    expect(provision?.stdin).toContain(password);
    expect(check?.stdin).toBe(`${password}\n`);
    for (const call of ssh.calls) {
      expect(call.command).not.toContain(password);
      expect(call.command).not.toContain(ADMIN_PW);
    }
  });

  it("container postgres commands are unchanged", async () => {
    // Captured from the code before external/systemd support: sha256 of the
    // SQL-bearing commands, the check command verbatim. The drop changed on
    // purpose with the DB client (it cleans every database holding a grant
    // of the role, not only the environment's): pgDropRolePipeline.
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    const shared = service({ dbKind: "shared", dbRole: "kestrel_app" });
    const result = await enableAssistantDbLogin(shared, {
      environmentId: ENV_ID,
      ownLogin: null,
      password: null,
    });
    expect(result).toEqual({ login: "menara_ro_kestrel_qa", password: null });
    await disableAssistantDbLogin(shared, {
      environmentId: ENV_ID,
      login: "menara_ro_kestrel_qa",
    });
    expect(ssh.calls).toHaveLength(3);
    const [provision, check, drop] = ssh.calls;
    // The one change since: the connection limit went from 5 to 10 (the DB
    // client's read sessions share the login).
    expect(provision?.command).toContain("CONNECTION LIMIT 10 ");
    expect(
      sha(
        (provision?.command ?? "").replace(
          "CONNECTION LIMIT 10 ",
          "CONNECTION LIMIT 5 "
        )
      )
    ).toBe("4ae19ee09b3913a4d9f0419d451c56099cf56a4c011ef351841d183ee9bb52a8");
    expect(check?.command).toBe(
      "docker exec 'kestrel-db' bash -c 'psql -X -q -v ON_ERROR_STOP=on -U '\\''menara_ro_kestrel_qa'\\'' -d '\\''kestrel_qa'\\'' -Atc '\\''select 1'\\'''"
    );
    expect(sha(drop?.command ?? "")).toBe(
      "8f63562eb6c97b35088142c2b46723522fd9c49e0fe3538a3f0d1ed229112cf1"
    );
    for (const call of ssh.calls) expect(call.stdin).toBeUndefined();
  });

  describe("postgres on systemd", () => {
    const STORED = "Stored1Password2For3The4Login5ab";
    const keyServer = { ...server, password: null, auth: "key" as const };
    const systemd = (over: Record<string, unknown> = {}) =>
      service({
        serviceType: "systemd",
        serviceName: "postgresql",
        dbKind: "external",
        server: keyServer,
        ...over,
      });

    it("postgres on systemd: verifier and SQL on stdin, check over 127.0.0.1 with the password on stdin", async () => {
      const result = await enableAssistantDbLogin(systemd(), {
        environmentId: ENV_ID,
        ownLogin: "menara_ro_kestrel_qa",
        password: STORED,
      });
      expect(result).toEqual({
        login: "menara_ro_kestrel_qa",
        password: STORED,
      });
      expect(ssh.calls).toHaveLength(2);
      const [admin, check] = ssh.calls;
      for (const call of ssh.calls) {
        expect(call.command).not.toContain(STORED);
        expect(call.command).not.toContain("SCRAM-SHA-256");
      }
      // psql runs only after the marker line, whatever came before it.
      expect(admin?.command).toMatch(
        /^sudo -n -u 'postgres' bash -c 'while IFS= read -r l; do if \[ "\$l" = /
      );
      expect(admin?.command).toContain(STDIN_PAYLOAD_MARKER);
      expect(admin?.command).toContain(
        "psql -X -q -1 -v ON_ERROR_STOP=on -U postgres -d "
      );
      expect(admin?.command).toContain("kestrel_qa");
      expect(admin?.command).toContain("stdin payload marker missing");
      expect(admin?.stdin?.startsWith(`${STDIN_PAYLOAD_MARKER}\n`)).toBe(true);
      expect(admin?.stdin).toMatch(
        /PASSWORD 'SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+'/
      );
      expect(admin?.stdin).not.toContain(STORED);
      expect(admin?.stdin).toContain('GRANT CONNECT ON DATABASE "kestrel_qa"');
      expect(check?.command).toContain("-h 127.0.0.1");
      expect(check?.command).toContain("IFS= read -r PGPASSWORD");
      expect(check?.command).not.toMatch(/runuser|sudo/);
      expect(check?.stdin).toBe(`${STORED}\n`);
    });

    it("postgres on systemd without a stored password generates one", async () => {
      const result = await enableAssistantDbLogin(systemd(), {
        environmentId: ENV_ID,
        ownLogin: null,
        password: null,
      });
      expect(result.password).toMatch(/^[A-Za-z0-9]{32}$/);
      const password = result.password as string;
      expect(ssh.calls[1]?.stdin).toBe(`${password}\n`);
      for (const call of ssh.calls) {
        expect(call.command).not.toContain(password);
      }
      // The environment's own role, recorded before it had a password: one
      // is generated and set.
      ssh.calls = [];
      const adopted = await enableAssistantDbLogin(systemd(), {
        environmentId: ENV_ID,
        ownLogin: "menara_ro_kestrel_qa",
        password: null,
      });
      expect(adopted.password).toMatch(/^[A-Za-z0-9]{32}$/);
      expect(adopted.password).not.toBe(password);
    });

    it("postgres on systemd, sudo-password host: sudo password and SQL both on stdin", async () => {
      const sudoPassword = server.password;
      await enableAssistantDbLogin(systemd({ server }), {
        environmentId: ENV_ID,
        ownLogin: null,
        password: null,
      });
      const [admin, check] = ssh.calls;
      expect(admin?.command).toContain("sudo -S -p ''");
      expect(admin?.command).toContain("-u 'postgres'");
      expect(admin?.command).not.toContain(sudoPassword);
      // sudo password, then the marker, then the SQL: a sudo that reads
      // nothing (NOPASSWD, cached timestamp) can't hand the password to psql.
      expect(
        admin?.stdin?.startsWith(
          `${sudoPassword}\n${STDIN_PAYLOAD_MARKER}\nSET search_path`
        )
      ).toBe(true);
      expect(admin?.command).toContain(STDIN_PAYLOAD_MARKER);
      expect(admin?.stdin).toContain("SCRAM-SHA-256$4096:");
      expect(check?.command).not.toContain(sudoPassword);
      expect(check?.command).not.toMatch(/sudo/);
    });

    it("a role that can't log in over 127.0.0.1 is dropped again and the error says why", async () => {
      ssh.results = [
        { code: 0, stdout: "", stderr: "" },
        {
          code: 2,
          stdout: "",
          stderr:
            'FATAL:  password authentication failed for user "menara_ro_kestrel_qa"',
        },
        { code: 0, stdout: "", stderr: "" },
      ];
      await expect(
        enableAssistantDbLogin(systemd(), {
          environmentId: ENV_ID,
          ownLogin: null,
          password: null,
        })
      ).rejects.toThrow(/127\.0\.0\.1/);
      expect(ssh.calls).toHaveLength(3);
      expect(ssh.calls[2]?.command).toContain("DROP ROLE");
    });
  });

  it("postgres disable drops the role from every database holding a grant of it", async () => {
    await disableAssistantDbLogin(service(), {
      environmentId: ENV_ID,
      login: "menara_ro_kestrel_qa",
    });
    expect(ssh.calls).toHaveLength(1);
    expect(ssh.calls[0]?.command).toContain("DROP ROLE");
    expect(ssh.calls[0]?.command).toContain("pg_shdepend");
    expect(ssh.calls[0]?.command).not.toContain("REASSIGN");
  });

  it("disables an external mssql and an external systemd postgres login", async () => {
    await disableAssistantDbLogin(
      service({ dbType: "mssql", dbPassword: ADMIN_PW, dbKind: "external" }),
      { environmentId: ENV_ID, login: "menara_ro_kestrel_qa" }
    );
    expect(ssh.calls).toHaveLength(1);
    expect(ssh.calls[0]?.stdin).toContain("DROP LOGIN");
    await disableAssistantDbLogin(
      service({
        serviceType: "systemd",
        serviceName: "postgresql",
        dbKind: "external",
      }),
      { environmentId: ENV_ID, login: "menara_ro_kestrel_qa" }
    );
    expect(ssh.calls).toHaveLength(2);
    expect(ssh.calls[1]?.command).toContain("DROP ROLE");
    expect(ssh.calls[1]?.command).toContain("-u 'postgres'");
  });

  it("mysql disable runs DROP USER on stdin", async () => {
    await disableAssistantDbLogin(
      service({ dbType: "mysql", dbPassword: ADMIN_PW }),
      { environmentId: ENV_ID, login: "menara_ro_kestrel_qa" }
    );
    expect(ssh.calls[0]?.stdin).toBe(
      `${ADMIN_PW}\nDROP USER IF EXISTS 'menara_ro_kestrel_qa'@'127.0.0.1', 'menara_ro_kestrel_qa'@'%';\n`
    );
  });
});

describe("never adopting a login the environment doesn't record", () => {
  beforeEach(() => {
    ssh.calls = [];
    ssh.results = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  const fail = (stderr: string) => ({ code: 1, stdout: "", stderr });

  it("postgres SQL refuses any existing role unless adopting, then checks the marker", () => {
    const base = {
      database: "kestrel_qa",
      role: "menara_ro_kestrel_qa",
      environmentId: ENV_ID,
      appRoles: [],
    };
    const fresh = pgEnableAssistantDbSql({ ...base, adopt: false });
    expect(fresh).toContain("menara-assistant-login-exists");
    expect(fresh).not.toContain("was not created by Menara");
    const own = pgEnableAssistantDbSql({ ...base, adopt: true });
    expect(own).not.toContain("menara-assistant-login-exists");
    expect(own).toContain("was not created by Menara for this environment");
  });

  it("SQL Server SQL refuses an existing login or user unless adopting, and one mapped into another database", () => {
    const sql = mssqlEnableAssistantDbSql({
      database: "kestrel_qa",
      login: "menara_ro_kestrel_qa",
      password: "Abc1",
      adopt: false,
    });
    expect(sql).toContain("DECLARE @adopt bit = 0;");
    expect(sql).toContain("IF @adopt = 0 AND SUSER_ID(@login) IS NOT NULL");
    expect(sql).toContain(
      "IF @adopt = 0 AND DATABASE_PRINCIPAL_ID(@login) IS NOT NULL"
    );
    expect(sql).toContain("FROM sys.databases WHERE name <> @db");
    expect(sql).toContain("menara-assistant-login-mapped");
    // The mapping check runs before the password could be reset.
    expect(sql.indexOf("menara-assistant-login-mapped")).toBeLessThan(
      sql.indexOf("ALTER LOGIN")
    );
    expect(
      mssqlEnableAssistantDbSql({
        database: "d",
        login: "l",
        password: "Abc1",
        adopt: true,
      })
    ).toContain("DECLARE @adopt bit = 1;");
  });

  it("postgres: an existing role is refused as such and nothing is dropped", async () => {
    ssh.results = [
      fail(
        "ERROR:  menara-assistant-login-exists: role menara_ro_kestrel_qa already exists"
      ),
    ];
    const error = await enableAssistantDbLogin(service(), {
      environmentId: ENV_ID,
      ownLogin: null,
      password: null,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AssistantDbLoginRefused);
    expect(error).toMatchObject({
      reason: "exists",
      login: "menara_ro_kestrel_qa",
    });
    expect(ssh.calls).toHaveLength(1);
  });

  it("mssql: a login mapped into another database is refused and kept", async () => {
    ssh.results = [
      fail("Msg 50000: menara-assistant-login-mapped: [other_db] "),
    ];
    const error = await enableAssistantDbLogin(
      service({ dbType: "mssql", dbPassword: ADMIN_PW }),
      {
        environmentId: ENV_ID,
        ownLogin: "menara_ro_kestrel_qa",
        password: "Stored1Password2For3The4Login5ab",
      }
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "mapped" });
    expect(ssh.calls).toHaveLength(1);
  });

  it("mssql: a foreign login is refused without dropping it", async () => {
    ssh.results = [fail("Msg 50000: menara-assistant-login-exists: a login")];
    const error = await enableAssistantDbLogin(
      service({ dbType: "mssql", dbPassword: ADMIN_PW }),
      { environmentId: ENV_ID, ownLogin: null, password: null }
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "exists" });
    expect(ssh.calls).toHaveLength(1);
  });

  it("mssql: a first enable failing halfway drops what it created; a re-enable keeps its login", async () => {
    ssh.results = [fail("Msg 15118: password validation failed")];
    await expect(
      enableAssistantDbLogin(
        service({ dbType: "mssql", dbPassword: ADMIN_PW }),
        { environmentId: ENV_ID, ownLogin: null, password: null }
      )
    ).rejects.toThrow(/15118/);
    expect(ssh.calls).toHaveLength(2);
    expect(ssh.calls[1]?.stdin).toContain("DROP LOGIN");
    ssh.calls = [];
    ssh.results = [fail("Msg 15118: password validation failed")];
    await expect(
      enableAssistantDbLogin(
        service({ dbType: "mssql", dbPassword: ADMIN_PW }),
        {
          environmentId: ENV_ID,
          ownLogin: "menara_ro_kestrel_qa",
          password: "Stored1Password2For3The4Login5ab",
        }
      )
    ).rejects.toThrow(/15118/);
    expect(ssh.calls).toHaveLength(1);
  });

  it("mysql: probes for the user name on any host first; an existing one is refused before any change", async () => {
    expect(mysqlAssistantDbProbeSql("menara_ro_kestrel_qa")).toBe(
      "SELECT COUNT(*) FROM mysql.user WHERE User = 'menara_ro_kestrel_qa';"
    );
    ssh.results = [{ code: 0, stdout: "1\n", stderr: "" }];
    const error = await enableAssistantDbLogin(
      service({ dbType: "mysql", dbPassword: ADMIN_PW }),
      { environmentId: ENV_ID, ownLogin: null, password: null }
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "exists" });
    expect(ssh.calls).toHaveLength(1);
    expect(ssh.calls[0]?.stdin).toBe(
      `${ADMIN_PW}\nSELECT COUNT(*) FROM mysql.user WHERE User = 'menara_ro_kestrel_qa';\n`
    );
    ssh.calls = [];
    ssh.results = [{ code: 0, stdout: "0\n", stderr: "" }];
    await enableAssistantDbLogin(
      service({ dbType: "mysql", dbPassword: ADMIN_PW }),
      { environmentId: ENV_ID, ownLogin: null, password: null }
    );
    expect(ssh.calls).toHaveLength(3);
    expect(ssh.calls[1]?.stdin).toContain(
      "CREATE USER 'menara_ro_kestrel_qa'@'127.0.0.1' IDENTIFIED BY"
    );
    expect(ssh.calls[1]?.stdin).not.toContain("IF NOT EXISTS");
    expect(ssh.calls[1]?.stdin).not.toContain("ALTER USER");
  });

  it("a recorded login of another name doesn't count as the environment's own", async () => {
    ssh.results = [{ code: 0, stdout: "1", stderr: "" }];
    const error = await enableAssistantDbLogin(
      service({ dbType: "mysql", dbPassword: ADMIN_PW }),
      {
        environmentId: ENV_ID,
        ownLogin: "menara_ro_old_name",
        password: "Stored1Password2For3The4Login5ab",
      }
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "exists" });
  });

  it("mssql: every refusal comes before CREATE LOGIN / ALTER LOGIN, the database user check included", () => {
    for (const adopt of [false, true]) {
      const sql = mssqlEnableAssistantDbSql({
        database: "kestrel_qa",
        login: "menara_ro_kestrel_qa",
        password: "Abc1",
        adopt,
      });
      const firstChange = Math.min(
        sql.indexOf("N'CREATE LOGIN '"),
        sql.indexOf("N'ALTER LOGIN '")
      );
      expect(firstChange).toBeGreaterThan(0);
      const userCheck = sql.indexOf(
        ".sys.database_principals WHERE name = @login"
      );
      expect(userCheck).toBeGreaterThan(0);
      expect(userCheck).toBeLessThan(firstChange);
      expect(sql).toContain("IF @foreign > 0 OR (@adopt = 0 AND @users > 0)");
      // Every sentinel THROW of the outer batch precedes the first change.
      const outer = sql.slice(0, sql.indexOf("SET @sql = N'USE '"));
      const throws = [...outer.matchAll(/THROW 50000/g)].map((m) => m.index);
      expect(throws.length).toBeGreaterThanOrEqual(4);
      for (const at of throws) expect(at).toBeLessThan(firstChange);
    }
  });

  it("mysql: a user that appears between probe and script fails CREATE USER and is refused, never dropped", async () => {
    ssh.results = [
      { code: 0, stdout: "0\n", stderr: "" },
      fail(
        "ERROR 1396 (HY000) at line 1: Operation CREATE USER failed for 'menara_ro_kestrel_qa'@'127.0.0.1'"
      ),
    ];
    const error = await enableAssistantDbLogin(
      service({ dbType: "mysql", dbPassword: ADMIN_PW }),
      { environmentId: ENV_ID, ownLogin: null, password: null }
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "exists" });
    expect(ssh.calls).toHaveLength(2);
    expect(
      mysqlEnableAssistantDbSql({
        database: "d",
        user: "menara_ro_d",
        password: "Abc1",
        adopt: false,
      })
    ).not.toMatch(/IF NOT EXISTS|ALTER USER/);
  });
});
