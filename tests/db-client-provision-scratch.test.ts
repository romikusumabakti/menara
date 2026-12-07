import { execFileSync, spawn, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type ScratchSshd, startScratchSshd } from "./support/scratch-sshd";

// The DB client's logins on a real Postgres cluster (spec Goal 2): the full
// login created by pgEnableDbClientLoginSql and given one database by
// pgGrantDbClientSql can CREATE TABLE and write there, is no superuser and
// member of no role, cannot reach a database it holds no grant on (CONNECT
// revoked from PUBLIC, as Menara's shared databases have it) and reads or
// creates nothing in one that still grants PUBLIC CONNECT; the read-only
// (Assistant) login given another database by pgGrantAssistantDbSql reads
// there but cannot INSERT; a hostile database name is quoted; dropping
// either login cleans every database that holds a grant of it, the full
// login's tables staying with the database owner. The SQL runs as postgres
// in the local menara-postgres container (`podman exec -i … psql`, as the
// admin path's `docker exec -i` would); the logins connect over TCP with
// their passwords (scram), and the preflight runs end to end through an
// in-process sshd forwarding to the container's published port.
//
//   DB_CLIENT_SCRATCH_DB=1 bun --bun vitest run tests/db-client-provision-scratch.test.ts
//
// The data login (ruling 9: DML only) given the same database by
// pgGrantDbClientDataSql reads and writes rows (the app's tables, the full
// login's, tables made later, sequences, temporary tables) and is refused
// every DDL, TRIGGER, TRUNCATE and function creation; the full login is
// refused CREATE TRIGGER on the app's table (no TRIGGER right).
//
// Everything is named cnry_rw_* / menara_[rd]?_cnry_rw_* and dropped by name.
const enabled = process.env.DB_CLIENT_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const ENV_ID = "0197f3a0-1b2c-7def-8000-00000000d1c1";
const DB_A = "cnry_rw_a";
const DB_B = "cnry_rw_b";
const DB_C = "cnry_rw_c";
const DB_HOSTILE = `cnry_rw "q'uo\\te`;
const APP = "cnry_rw_app";
const RW = "menara_rw_cnry_rw_a";
const RO = "menara_ro_cnry_rw_a";
const DW = "menara_dw_cnry_rw_a";
const DW_PW = "DwScratch0123456789abcdefABCDEF3";
const RW_PW = "RwScratch0123456789abcdefABCDEF1";
const RO_PW = "RoScratch0123456789abcdefABCDEF2";
const SSH_PASSWORD = "provision-scratch-pw";

const sshd = vi.hoisted(() => ({ port: 0 }));
vi.mock("@/lib/ssh-connect", () => ({
  connectConfig: async () => ({
    host: "127.0.0.1",
    port: sshd.port,
    username: "ops",
    password: "provision-scratch-pw",
    hostVerifier: () => true,
  }),
  connectError: (_config: unknown, error: unknown) => error,
  connectSucceeded: () => {},
  sshTarget: (s: unknown) => s,
  HostKeyMismatchError: class extends Error {},
}));
vi.mock("@/lib/environments", () => ({
  loadServerCredentials: async (serverId: string) => ({
    serverId,
    host: "127.0.0.1",
    username: "ops",
    password: "provision-scratch-pw",
    auth: "password",
  }),
}));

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
    proc.on("close", (code) =>
      resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() })
    );
    if (stdin !== undefined) proc.stdin?.end(stdin);
  });
}

// What pgAdminWithStdin runs in a container: psql as postgres, one
// transaction, the script on stdin.
const adminScript = (database: string, sql: string) =>
  podman(
    [
      "exec",
      "-i",
      CONTAINER,
      "psql",
      "-X",
      "-q",
      "-1",
      "-v",
      "ON_ERROR_STOP=on",
      "-U",
      "postgres",
      "-d",
      database,
    ],
    sql
  );
const shell = (script: string) =>
  podman(["exec", CONTAINER, "bash", "-c", script]);
const superuser = (sql: string, database = "postgres") =>
  podman([
    "exec",
    CONTAINER,
    "psql",
    "-X",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    "postgres",
    "-d",
    database,
    "-Atc",
    sql,
  ]);

// The login over TCP with its password, as a DB client session connects.
async function asLogin<T>(
  user: string,
  password: string,
  database: string,
  fn: (sql: postgres.Sql) => Promise<T>
): Promise<T> {
  const sql = postgres({
    host: "127.0.0.1",
    port: 5432,
    user,
    pass: password,
    database,
    max: 1,
    connect_timeout: 10,
    onnotice: () => {},
  });
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const quoteId = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function cleanup() {
  for (const db of [DB_A, DB_B, DB_C, DB_HOSTILE]) {
    await superuser(`DROP DATABASE IF EXISTS ${quoteId(db)} WITH (FORCE)`);
  }
  for (const role of [RW, RO, DW, APP]) {
    await superuser(`DROP ROLE IF EXISTS ${role}`);
  }
}

describe.skipIf(!enabled)("DB client logins on Postgres", () => {
  let provision: typeof import("@/lib/db-client/provision");
  let assistant: typeof import("@/lib/assistant-db/provision");
  let verifier: (pw: string) => Promise<string>;

  beforeAll(async () => {
    provision = await import("@/lib/db-client/provision");
    assistant = await import("@/lib/assistant-db/provision");
    verifier = (await import("@/lib/assistant-db/scram")).scramSha256Verifier;
    await cleanup();
    expect((await superuser(`CREATE ROLE ${APP} LOGIN`)).code).toBe(0);
    for (const db of [DB_A, DB_B, DB_C]) {
      expect((await superuser(`CREATE DATABASE ${db} OWNER ${APP}`)).code).toBe(
        0
      );
    }
    expect(
      (await superuser(`CREATE DATABASE ${quoteId(DB_HOSTILE)} OWNER ${APP}`))
        .code
    ).toBe(0);
    // Like Menara's shared databases: no CONNECT for PUBLIC.
    expect(
      (
        await superuser(
          `REVOKE CONNECT, TEMPORARY ON DATABASE ${DB_C} FROM PUBLIC`
        )
      ).code
    ).toBe(0);
    for (const db of [DB_A, DB_B, DB_C]) {
      expect(
        (
          await superuser(
            `SET ROLE ${APP}; CREATE TABLE members (id int primary key, name text); INSERT INTO members VALUES (1, 'Ada')`,
            db
          )
        ).code
      ).toBe(0);
    }
  }, 120_000);

  afterAll(async () => {
    await cleanup();
  }, 120_000);

  it("enable creates the full login; it is no superuser and member of no role", async () => {
    const sql = provision.pgEnableDbClientLoginSql({
      role: RW,
      environmentId: ENV_ID,
      adopt: false,
      passwordVerifier: await verifier(RW_PW),
    });
    expect(await adminScript(DB_A, sql)).toMatchObject({ code: 0 });
    expect(
      (
        await superuser(
          `SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolconnlimit FROM pg_roles WHERE rolname = '${RW}'`
        )
      ).stdout
    ).toBe("f|f|f|f|20");
    expect(
      (
        await superuser(
          `SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = '${RW}'`
        )
      ).stdout
    ).toBe("0");
    const settings = (
      await superuser(
        `SELECT array_to_string(setconfig, ',') FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole WHERE r.rolname = '${RW}'`
      )
    ).stdout;
    expect(settings).toContain("idle_in_transaction_session_timeout=10min");
    expect(settings).toContain("idle_session_timeout=30min");
    // A second, non-adopting enable is refused (the role exists).
    const again = await adminScript(DB_A, sql);
    expect(again.code).not.toBe(0);
    expect(again.stderr).toContain("menara-assistant-login-exists");
  });

  it("the Assistant's read-only login exists in its own database", async () => {
    expect(
      await shell(
        assistant.pgEnableAssistantDbPipeline({
          database: DB_A,
          role: RO,
          environmentId: ENV_ID,
          appRoles: [APP, RW],
          adopt: false,
        })
      )
    ).toMatchObject({ code: 0 });
  });

  it("after its grant, the full login creates tables and writes in that database", async () => {
    expect(
      await adminScript(
        DB_A,
        provision.pgGrantDbClientSql({
          database: DB_A,
          role: RW,
          environmentId: ENV_ID,
          readRole: RO,
          appRoles: [],
        })
      )
    ).toMatchObject({ code: 0 });
    await asLogin(RW, RW_PW, DB_A, async (sql) => {
      const [me] =
        await sql`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`;
      expect(me?.rolsuper).toBe(false);
      await sql`CREATE TABLE notes (id serial primary key, body text)`;
      await sql`INSERT INTO notes (body) VALUES ('hello')`;
      await sql`INSERT INTO members VALUES (2, 'Grace')`;
      await sql`UPDATE members SET name = 'Ada L.' WHERE id = 1`;
      const [count] = await sql`SELECT count(*)::int AS n FROM members`;
      expect(count?.n).toBe(2);
    });
    // The owner can use what the full login made (default privileges).
    expect(
      (await superuser(`SET ROLE ${APP}; SELECT body FROM notes`, DB_A)).stdout
    ).toMatch(/^SET\nhello$/);
    // Grants are idempotent.
    expect(
      await adminScript(
        DB_A,
        provision.pgGrantDbClientSql({
          database: DB_A,
          role: RW,
          environmentId: ENV_ID,
          readRole: RO,
          appRoles: [],
        })
      )
    ).toMatchObject({ code: 0 });
  });

  it("the full login cannot plant a trigger on the app's table (no TRIGGER right)", async () => {
    expect(
      (
        await superuser(
          `SET ROLE ${APP}; CREATE FUNCTION public.cnry_trg() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RETURN NEW; END$$`,
          DB_A
        )
      ).code
    ).toBe(0);
    expect(
      (
        await superuser(
          `SELECT has_table_privilege('${RW}', 'members', 'TRIGGER'), has_table_privilege('${RW}', 'members', 'TRUNCATE')`,
          DB_A
        )
      ).stdout
    ).toBe("f|t");
    await asLogin(RW, RW_PW, DB_A, async (sql) => {
      await expect(
        sql`CREATE TRIGGER cnry_t BEFORE INSERT ON members FOR EACH ROW EXECUTE FUNCTION cnry_trg()`
      ).rejects.toThrow(/permission denied|must be owner/);
    });
    expect(
      (
        await superuser(
          "SELECT count(*) FROM pg_trigger WHERE tgname = 'cnry_t'",
          DB_A
        )
      ).stdout
    ).toBe("0");
  });

  it("the data login: created alike, granted DML, no superuser, member of no role", async () => {
    expect(
      await adminScript(
        DB_A,
        provision.pgEnableDbClientLoginSql({
          role: DW,
          environmentId: ENV_ID,
          adopt: false,
          passwordVerifier: await verifier(DW_PW),
        })
      )
    ).toMatchObject({ code: 0 });
    const grant = provision.pgGrantDbClientDataSql({
      database: DB_A,
      role: DW,
      environmentId: ENV_ID,
      fullRole: RW,
      appRoles: [APP],
    });
    expect(await adminScript(DB_A, grant)).toMatchObject({ code: 0 });
    // Idempotent.
    expect(await adminScript(DB_A, grant)).toMatchObject({ code: 0 });
    expect(
      (
        await superuser(
          `SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolconnlimit FROM pg_roles WHERE rolname = '${DW}'`
        )
      ).stdout
    ).toBe("f|f|f|f|20");
    expect(
      (
        await superuser(
          `SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = '${DW}'`
        )
      ).stdout
    ).toBe("0");
    expect(
      (
        await superuser(
          `SELECT has_database_privilege('${DW}', '${DB_A}', 'CREATE'), has_schema_privilege('${DW}', 'public', 'CREATE'), has_table_privilege('${DW}', 'members', 'TRIGGER'), has_table_privilege('${DW}', 'members', 'TRUNCATE'), has_table_privilege('${DW}', 'members', 'REFERENCES')`,
          DB_A
        )
      ).stdout
    ).toBe("f|f|f|f|f");
  });

  it("the data login reads and writes rows: the app's tables, the full login's, later ones, sequences, temp tables", async () => {
    // Made after the grant, by the app and by the full login.
    expect(
      (
        await superuser(
          `SET ROLE ${APP}; CREATE TABLE app_later (id serial primary key, v text)`,
          DB_A
        )
      ).code
    ).toBe(0);
    await asLogin(
      RW,
      RW_PW,
      DB_A,
      (sql) => sql`CREATE TABLE rw_later (id serial primary key, v text)`
    );
    await asLogin(DW, DW_PW, DB_A, async (sql) => {
      const [me] =
        await sql`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`;
      expect(me?.rolsuper).toBe(false);
      await sql`INSERT INTO members VALUES (7, 'Tmp')`;
      await sql`UPDATE members SET name = 'Tmp2' WHERE id = 7`;
      const [row] = await sql`SELECT name FROM members WHERE id = 7`;
      expect(row?.name).toBe("Tmp2");
      await sql`DELETE FROM members WHERE id = 7`;
      // notes (the full login's, serial): nextval needs the sequence right.
      const [note] =
        await sql`INSERT INTO notes (body) VALUES ('dw') RETURNING id`;
      await sql`DELETE FROM notes WHERE id = ${note?.id as number}`;
      await sql`INSERT INTO app_later (v) VALUES ('a')`;
      await sql`INSERT INTO rw_later (v) VALUES ('b')`;
      await sql`UPDATE rw_later SET v = 'c'`;
      await sql`CREATE TEMP TABLE scratch (id int)`;
      await sql`INSERT INTO scratch VALUES (1)`;
    });
    expect((await superuser("SELECT count(*) FROM members", DB_A)).stdout).toBe(
      "2"
    );
  });

  it("the data login is refused DDL, TRIGGER, TRUNCATE and function creation", async () => {
    await asLogin(DW, DW_PW, DB_A, async (sql) => {
      for (const statement of [
        "CREATE TABLE intruder (id int)",
        "ALTER TABLE members ADD COLUMN x int",
        "DROP TABLE members",
        "CREATE INDEX ON members (name)",
        "TRUNCATE members",
        "CREATE TRIGGER cnry_dw BEFORE INSERT ON members FOR EACH ROW EXECUTE FUNCTION cnry_trg()",
        "CREATE FUNCTION public.cnry_f() RETURNS int LANGUAGE sql AS 'SELECT 1'",
        "CREATE SCHEMA cnry_s",
        "CREATE VIEW cnry_v AS SELECT 1",
      ]) {
        await expect(sql.unsafe(statement), statement).rejects.toThrow(
          /permission denied|must be owner/
        );
      }
      // No grant option: Postgres only warns, and grants nothing.
      await sql.unsafe("GRANT SELECT ON members TO PUBLIC");
    });
    expect(
      (
        await superuser(
          "SELECT count(*) FROM information_schema.role_table_grants WHERE table_name = 'members' AND grantee = 'PUBLIC'",
          DB_A
        )
      ).stdout
    ).toBe("0");
    expect(
      (
        await superuser(
          "SELECT (SELECT count(*) FROM pg_trigger WHERE tgname = 'cnry_dw') + (SELECT count(*) FROM pg_proc WHERE proname = 'cnry_f') + (SELECT count(*) FROM pg_class WHERE relname IN ('intruder', 'cnry_v'))",
          DB_A
        )
      ).stdout
    ).toBe("0");
  });

  it("the data login reaches no database without a grant", async () => {
    await expect(
      asLogin(DW, DW_PW, DB_C, (sql) => sql`SELECT 1`)
    ).rejects.toThrow(/permission denied for database/);
    await asLogin(DW, DW_PW, DB_B, async (sql) => {
      await expect(sql`SELECT * FROM members`).rejects.toThrow(
        /permission denied/
      );
      await expect(sql`INSERT INTO members VALUES (9, 'x')`).rejects.toThrow(
        /permission denied/
      );
    });
  });

  it("the full login cannot connect to a database without a grant (CONNECT revoked from PUBLIC)", async () => {
    await expect(
      asLogin(RW, RW_PW, DB_C, (sql) => sql`SELECT 1`)
    ).rejects.toThrow(/permission denied for database/);
  });

  it("where PUBLIC keeps CONNECT, it reads and creates nothing without a grant", async () => {
    await asLogin(RW, RW_PW, DB_B, async (sql) => {
      await expect(sql`SELECT * FROM members`).rejects.toThrow(
        /permission denied/
      );
      await expect(sql`CREATE TABLE intruder (id int)`).rejects.toThrow(
        /permission denied/
      );
      await expect(sql`INSERT INTO members VALUES (9, 'x')`).rejects.toThrow(
        /permission denied/
      );
    });
  });

  it("a wrong password is refused", async () => {
    await expect(
      asLogin(RW, `${RW_PW}x`, DB_A, (sql) => sql`SELECT 1`)
    ).rejects.toThrow(/password authentication failed/);
  });

  it("quotes a hostile database name end to end", async () => {
    expect(
      await adminScript(
        DB_HOSTILE,
        provision.pgGrantDbClientSql({
          database: DB_HOSTILE,
          role: RW,
          environmentId: ENV_ID,
          readRole: null,
          appRoles: [],
        })
      )
    ).toMatchObject({ code: 0 });
    await asLogin(RW, RW_PW, DB_HOSTILE, async (sql) => {
      await sql`CREATE TABLE quoted (id int primary key)`;
      await sql`INSERT INTO quoted VALUES (3)`;
      const [row] = await sql`SELECT current_database() AS db`;
      expect(row?.db).toBe(DB_HOSTILE);
    });
    // Run against another database, the guard refuses.
    const wrong = await adminScript(
      DB_A,
      provision.pgGrantDbClientSql({
        database: DB_HOSTILE,
        role: RW,
        environmentId: ENV_ID,
        readRole: null,
        appRoles: [],
      })
    );
    expect(wrong.code).not.toBe(0);
  });

  it("the read-only login, granted another database, reads there but cannot INSERT", async () => {
    for (const db of [DB_A, DB_B]) {
      expect(
        await adminScript(
          db,
          assistant.pgGrantAssistantDbSql({
            database: db,
            role: RO,
            environmentId: ENV_ID,
            appRoles: [APP, RW],
            passwordVerifier: await verifier(RO_PW),
          })
        )
      ).toMatchObject({ code: 0 });
    }
    await asLogin(RO, RO_PW, DB_B, async (sql) => {
      const [row] = await sql`SELECT name FROM members WHERE id = 1`;
      expect(row?.name).toBe("Ada");
      await expect(sql`INSERT INTO members VALUES (5, 'x')`).rejects.toThrow(
        /permission denied|read-only transaction/
      );
      // Even with read-only switched off in the session: no INSERT right.
      await sql`SET default_transaction_read_only = off`;
      await expect(
        sql.begin((tx) => tx`INSERT INTO members VALUES (5, 'x')`)
      ).rejects.toThrow(/permission denied/);
    });
    // What the full login creates later stays readable by the read-only one.
    await asLogin(RW, RW_PW, DB_A, (sql) => sql`CREATE TABLE later (id int)`);
    await asLogin(RO, RO_PW, DB_A, async (sql) => {
      expect(await sql`SELECT * FROM later`).toHaveLength(0);
      await expect(sql`SELECT * FROM members`).resolves.toHaveLength(2);
    });
    // The read-only login reaches no database without a grant.
    await expect(
      asLogin(RO, RO_PW, DB_C, (sql) => sql`SELECT 1`)
    ).rejects.toThrow(/permission denied for database/);
  });

  it("preflight through the SSH tunnel: right password in, wrong one refused", async () => {
    const sshdHandle: ScratchSshd = await startScratchSshd({
      password: SSH_PASSWORD,
      allowed: () => false,
    });
    sshd.port = sshdHandle.port;
    const pool = await import("@/lib/db-client/ssh-pool");
    const target = await import("@/lib/db-client/target");
    const handle = await import("@/lib/db-client/handle");
    const lease = await pool.acquireSsh("srv-scratch");
    try {
      const run = (password: string) =>
        provision.preflightLogin(
          {
            service: {
              serviceType: "systemd",
              serviceName: "postgresql",
              dbType: "postgres",
              databaseHost: null,
              runtime: null,
            },
            database: DB_A,
            creds: { user: RW, password },
            ssh: lease.client,
          },
          {
            resolveTarget: target.resolveTarget,
            openDbHandle: handle.openDbHandle,
          }
        );
      expect(await run(RW_PW)).toEqual({ ok: true, trustAuth: false });
      expect(await run(`${RW_PW}x`)).toMatchObject({
        ok: false,
        code: "dbClientAuthFailed",
      });
    } finally {
      lease.release();
      pool.resetSshPoolForTests();
      await sshdHandle.close();
    }
  }, 60_000);

  it("dropping the read-only login cleans every database holding a grant of it", async () => {
    expect(
      await shell(
        assistant.pgDisableAssistantDbPipeline({
          role: RO,
          environmentId: ENV_ID,
        })
      )
    ).toMatchObject({ code: 0 });
    expect(
      (await superuser(`SELECT count(*) FROM pg_roles WHERE rolname = '${RO}'`))
        .stdout
    ).toBe("0");
  });

  it("dropping the data login cleans its rights everywhere", async () => {
    expect(
      await shell(
        provision.pgDropDbClientLoginPipeline({
          role: DW,
          environmentId: ENV_ID,
        })
      )
    ).toMatchObject({ code: 0 });
    expect(
      (await superuser(`SELECT count(*) FROM pg_roles WHERE rolname = '${DW}'`))
        .stdout
    ).toBe("0");
  });

  it("dropping the full login keeps its tables with the database owner", async () => {
    const drop = provision.pgDropDbClientLoginPipeline({
      role: RW,
      environmentId: ENV_ID,
    });
    // Refused for another environment's marker; nothing changes.
    const foreign = provision.pgDropDbClientLoginPipeline({
      role: RW,
      environmentId: "0197f3a0-1b2c-7def-8000-00000000d1c9",
    });
    expect((await shell(foreign)).code).not.toBe(0);
    expect(
      (await superuser(`SELECT count(*) FROM pg_roles WHERE rolname = '${RW}'`))
        .stdout
    ).toBe("1");
    expect(await shell(drop)).toMatchObject({ code: 0 });
    expect(
      (await superuser(`SELECT count(*) FROM pg_roles WHERE rolname = '${RW}'`))
        .stdout
    ).toBe("0");
    expect(
      (
        await superuser(
          "SELECT tableowner FROM pg_tables WHERE tablename = 'notes'",
          DB_A
        )
      ).stdout
    ).toBe(APP);
    expect((await superuser("SELECT count(*) FROM members", DB_A)).stdout).toBe(
      "2"
    );
    // Again: a no-op.
    expect(await shell(drop)).toMatchObject({ code: 0 });
  });
});

// The grant records (lib/db-client/grants) on a migrated Menara database: a
// throwaway database in the same container, dropped afterwards.
const MENARA_DB = "cnry_rw_menara";

describe.skipIf(!enabled)("DB client grant records", () => {
  let grants: typeof import("@/lib/db-client/grants");
  let sql: postgres.Sql;
  const SERVER = "00000000-0000-7000-8000-00000000d2b1";
  const SVC_A = "00000000-0000-7000-8000-00000000d2f1";
  const SVC_B = "00000000-0000-7000-8000-00000000d2f2";

  beforeAll(async () => {
    const password = encodeURIComponent(
      execFileSync("podman", [
        "exec",
        CONTAINER,
        "printenv",
        "POSTGRES_PASSWORD",
      ])
        .toString()
        .trim()
    );
    const base = `postgres://postgres:${password}@127.0.0.1:5432`;
    await superuser(`DROP DATABASE IF EXISTS ${MENARA_DB} WITH (FORCE)`);
    expect((await superuser(`CREATE DATABASE ${MENARA_DB}`)).code).toBe(0);
    const url = `${base}/${MENARA_DB}`;
    const migrated = spawnSync("bun", ["scripts/cli.ts", "migrate"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        DATABASE_URL: url,
      },
    });
    if (migrated.status !== 0) throw new Error("migrate failed");
    process.env.DATABASE_URL = url;
    sql = postgres(url, { max: 1, onnotice: () => {} });
    await sql`insert into projects (id, name, key) values ('00000000-0000-7000-8000-00000000d2a1', 'Kestrel', 'KES')`;
    await sql`insert into servers (id, name, host, username, auth) values (${SERVER}, 'Kestrel box', 'db.example.invalid', 'deploy', 'key')`;
    await sql`insert into environments (id, project_id, name, slug) values
      ('00000000-0000-7000-8000-00000000d2e1', '00000000-0000-7000-8000-00000000d2a1', 'Kestrel QA', 'qa'),
      ('00000000-0000-7000-8000-00000000d2e2', '00000000-0000-7000-8000-00000000d2a1', 'Kestrel UAT', 'uat')`;
    await sql`insert into environment_services
      (id, environment_id, role, server_id, service_type, service_name, db_type, db_name) values
      (${SVC_A}, '00000000-0000-7000-8000-00000000d2e1', 'db', ${SERVER}, 'docker', 'kestrel-db', 'postgres', 'kestrel_qa'),
      (${SVC_B}, '00000000-0000-7000-8000-00000000d2e2', 'db', ${SERVER}, 'docker', 'kestrel-db', 'postgres', 'kestrel_uat')`;
    grants = await import("@/lib/db-client/grants");
  }, 120_000);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    const { db } = await import("@/lib/db");
    await (db as unknown as { $client?: { end?: () => Promise<void> } }).$client
      ?.end?.()
      .catch(() => {});
    await superuser(`DROP DATABASE IF EXISTS ${MENARA_DB} WITH (FORCE)`);
  }, 60_000);

  it("records once, forgets per login, per location and with the service", async () => {
    await grants.recordDatabaseGrant(SVC_A, "kestrel_qa", "full");
    await grants.recordDatabaseGrant(SVC_A, "kestrel_qa", "full");
    await grants.recordDatabaseGrant(SVC_A, `odd "name'`, "full");
    await grants.recordDatabaseGrant(SVC_A, "kestrel_qa", "read");
    await grants.recordDatabaseGrant(SVC_A, "kestrel_qa", "data");
    await grants.recordDatabaseGrant(SVC_B, "kestrel_qa", "read");
    expect(await grants.grantedDatabases(SVC_A, "data")).toEqual([
      "kestrel_qa",
    ]);
    expect(await grants.grantedDatabases(SVC_A, "full")).toEqual([
      "kestrel_qa",
      `odd "name'`,
    ]);
    expect(await grants.isDatabaseGranted(SVC_A, "kestrel_qa", "read")).toBe(
      true
    );
    // A restore of kestrel_qa in the container both services point at.
    await grants.forgetDatabaseGrantsAt(
      { serverId: SERVER, serviceName: "kestrel-db" },
      ["kestrel_qa"]
    );
    expect(await grants.grantedDatabases(SVC_A, "full")).toEqual([
      `odd "name'`,
    ]);
    expect(await grants.grantedDatabases(SVC_B, "read")).toEqual([]);
    await grants.recordDatabaseGrant(SVC_A, "kestrel_qa", "read");
    await grants.forgetGrants(SVC_A, "full");
    expect(await grants.grantedDatabases(SVC_A, "full")).toEqual([]);
    expect(await grants.grantedDatabases(SVC_A, "read")).toEqual([
      "kestrel_qa",
    ]);
    // A bad kind is refused by the table itself.
    await expect(
      sql`insert into db_client_grants (service_id, database, login_kind) values (${SVC_A}, 'x', 'owner')`
    ).rejects.toThrow(/db_client_grants_login_kind_check/);
    // Another environment's database at the same location (same server
    // and container), never this service's own.
    const { coLocatedDatabaseNames } = await import(
      "@/lib/db-client/co-located"
    );
    expect(
      await coLocatedDatabaseNames({
        id: SVC_A,
        serverId: SERVER,
        serviceName: "kestrel-db",
      })
    ).toEqual(["kestrel_uat"]);
    expect(
      await coLocatedDatabaseNames({
        id: SVC_A,
        serverId: SERVER,
        serviceName: "other-db",
      })
    ).toEqual([]);
    // The rows go with their service.
    await sql`delete from environment_services where id = ${SVC_A}`;
    const [left] =
      await sql`select count(*)::int as n from db_client_grants where service_id = ${SVC_A}`;
    expect(left?.n).toBe(0);
  });
});
