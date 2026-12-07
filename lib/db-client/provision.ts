import type { Client } from "ssh2";
import {
  type AssistantDbService,
  DATABASE_TRUSTWORTHY,
  generateAssistantDbPassword,
  LOGIN_EXISTS,
  LOGIN_MISSING,
  mssqlDropLoginSql,
  mssqlGrantDatabaseSql,
  mysqlAccount,
  mysqlAssistantDbProbeSql,
  mysqlGrantDatabase,
  NON_SYSTEM_SCHEMA,
  pgAdminWithStdin,
  pgDropRolePipeline,
  pgIdleSettingsBlock,
  pgShell,
  provisionedLoginName,
  runProvisionCommand,
  SCRAM_VERIFIER,
  SEARCH_PATH,
  TABLE_KINDS,
  UUID,
} from "@/lib/assistant-db/provision";
import { scramSha256Verifier } from "@/lib/assistant-db/scram";
import { dbClientUnavailableReason } from "@/lib/db-client/availability";
import {
  dbClientAuthFailed,
  isCodedDbClientError,
} from "@/lib/db-client/errors";
import type { DbCredentials, DbHandle } from "@/lib/db-client/handle";
import type { DbServiceRow, DbTarget } from "@/lib/db-client/target";
import {
  mysqlStdinCommand,
  pgQuoteId,
  pgQuoteLiteral,
  sqlcmdStdinCommand,
  sqlQuoteString,
} from "@/lib/jobs/commands";
import {
  pgIsNotMarked,
  provisionedRoleMarker,
} from "@/lib/provisioning/database";
import { type DatabaseType, dbAdminUser } from "@/lib/services";
import { sshTarget } from "@/lib/ssh-connect";
import { CodedHTTPException } from "@/server/errors";

// The DB client's full-access login per environment (spec Goal 2), created
// through Menara's admin paths like the Assistant's read-only login
// (lib/assistant-db/provision) and named alike, `menara_rw_<db name>`. It is
// never a superuser, never a member of any role (owners are often
// superusers in dedicated containers), and gets its rights per database when
// the DB client first opens that database:
//
// - Postgres: a LOGIN role with a generated password (set as a SCRAM
//   verifier, so the server never sees the plaintext), marked like every
//   role Menara makes for the environment; per database CONNECT, CREATE and
//   TEMP, USAGE + CREATE on its non-system schemas, ALL on its tables,
//   sequences and functions, and default privileges both ways: what the
//   owners create stays usable by the login, what the login creates stays
//   usable by the database owner and readable by the read-only login. It
//   cannot ALTER or DROP objects it does not own (that needs ownership or
//   owner-role membership, which it never gets). Idle bounds as the
//   read-only login (PG_DB_CLIENT_IDLE).
// - SQL Server: a login (CHECK_POLICY on) with a user in each database,
//   member of db_owner; refused in a TRUSTWORTHY database owned by a
//   sysadmin (a db_owner there can act as that owner on the server).
// - MySQL/MariaDB: `'menara_rw_<db>'@'%'` (the tunnel reaches the engine
//   from the container network, not its loopback) with ALL on each `<db>.*`;
//   no global privilege (no PROCESS: the DB client cancels with KILL QUERY on
//   its own thread from a second connection of the same user), no GRANT
//   OPTION.
//
// MySQL residual: both logins have a `'%'` account (the read-only one next
// to its loopback account), since the tunnel reaches the engine from the
// container network, not its loopback: whatever reaches the engine's port
// (the container network, or a port the stack publishes) can try their
// generated 32-character passwords.
//
// Shared bindings provision nothing: their full sessions use the binding's
// own role, the owner of its database. Passwords only travel on stdin
// (sqlcmd/mysql: first stdin line) or as a verifier; errors never carry one.
//
// Lifecycle, as the read-only login's: the environment teardown drops it
// (lib/teardown/db-client), a SQL Server restore swap drops its user from
// the previous copy (lib/jobs/restore-swap#dropDbClientUser), a restore,
// undo, rename or drop of a database forgets its grant record
// (lib/jobs/processor), the environment and project deletes and a database
// rebind are refused while it is recorded, and `menara remark`'s db-markers
// step reads its cluster. It needs no remark rename: it never had a name
// under the previous product.

export const DB_CLIENT_LOGIN_PREFIX = "menara_rw_";
// Sessions are one per user per database, plus MySQL's cancel connection.
export const DB_CLIENT_CONNECTION_LIMIT = 20;

export function dbClientLoginName(engine: DatabaseType, dbName: string) {
  return provisionedLoginName(DB_CLIENT_LOGIN_PREFIX, engine, dbName);
}

/**
 * Enabling refused before anything changed: a login of that name exists on
 * the server and the environment doesn't record it as its own. Never taken
 * over, never dropped.
 */
export class DbClientLoginRefused extends Error {
  constructor(readonly login: string) {
    super(`A login named ${login} already exists on the database server`);
    this.name = "DbClientLoginRefused";
  }
}

/** A grant found the login gone from the server. */
export class DbClientLoginMissing extends Error {
  constructor(readonly login: string) {
    super(`Login ${login} not found on the database server`);
    this.name = "DbClientLoginMissing";
  }
}

/** SQL Server: a TRUSTWORTHY database owned by a sysadmin; never granted. */
export function dbClientTrustworthy(database: string): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "dbClientTrustworthy",
    `The database ${database} is TRUSTWORTHY and owned by a sysadmin, so a db_owner there could act as that owner on the whole server; turn TRUSTWORTHY off or change its owner first`,
    { database }
  );
}

/** The password check passed with a wrong password: the engine trusts every login. */
export function dbClientTrustAuth(database: string): CodedHTTPException {
  return new CodedHTTPException(
    409,
    "dbClientTrustAuth",
    `The database server let a login into ${database} with a wrong password: it trusts every connection from where Menara connects, so a login's rights are no barrier there; require password authentication (pg_hba) first`,
    { database }
  );
}

// --- Postgres ------------------------------------------------------------------

/**
 * Creates (or, `adopt`, refreshes) the full login, as postgres in one
 * transaction (any database: a role is cluster-wide). Refuses an existing
 * role unless adopting one with this environment's marker. Sets the
 * password from `passwordVerifier` (never plaintext), the connection limit
 * and the idle bounds, then proves the role holds no privilege attribute
 * and is a member of no role.
 */
export function pgEnableDbClientLoginSql(input: {
  role: string;
  environmentId: string;
  adopt: boolean;
  passwordVerifier: string;
}): string {
  if (!UUID.test(input.environmentId)) {
    throw new Error("environmentId must be a uuid");
  }
  if (!SCRAM_VERIFIER.test(input.passwordVerifier)) {
    throw new Error("passwordVerifier must be a SCRAM-SHA-256 verifier");
  }
  const role = pgQuoteId(input.role);
  const roleLit = pgQuoteLiteral(input.role);
  const verifierLit = pgQuoteLiteral(input.passwordVerifier);
  const markerLit = pgQuoteLiteral(provisionedRoleMarker(input.environmentId));
  const guard = [
    "DECLARE role_oid oid;",
    "BEGIN",
    `  SELECT oid INTO role_oid FROM pg_roles WHERE rolname = ${roleLit};`,
    "  IF role_oid IS NULL THEN",
    `    EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L', ${roleLit}, ${verifierLit});`,
    `    EXECUTE format('COMMENT ON ROLE %I IS %L', ${roleLit}, ${markerLit});`,
    ...(input.adopt
      ? [
          `  ELSIF ${pgIsNotMarked("shobj_description(role_oid, 'pg_authid')", input.environmentId)} THEN`,
          `    RAISE EXCEPTION 'role % was not created by Menara for this environment', ${roleLit};`,
        ]
      : [
          "  ELSE",
          `    RAISE EXCEPTION '${LOGIN_EXISTS}: role % already exists', ${roleLit};`,
        ]),
    "  END IF;",
    "END",
  ].join("\n");
  return [
    SEARCH_PATH,
    `DO ${pgQuoteLiteral(guard)};`,
    `ALTER ROLE ${role} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT ${DB_CLIENT_CONNECTION_LIMIT} PASSWORD ${verifierLit};`,
    `DO ${pgQuoteLiteral(pgIdleSettingsBlock(roleLit))};`,
    `DO ${pgQuoteLiteral(pgVerifyUnprivileged(roleLit))};`,
    "",
  ].join("\n");
}

/** Raises unless the role holds no privilege attribute and no role membership. */
function pgVerifyUnprivileged(roleLit: string): string {
  return [
    "DECLARE role_oid oid;",
    "BEGIN",
    `  SELECT oid INTO role_oid FROM pg_roles WHERE rolname = ${roleLit};`,
    "  IF EXISTS (SELECT 1 FROM pg_roles WHERE oid = role_oid AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)) THEN",
    `    RAISE EXCEPTION 'role % is privileged', ${roleLit};`,
    "  END IF;",
    "  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = role_oid) THEN",
    `    RAISE EXCEPTION 'role % is a member of another role', ${roleLit};`,
    "  END IF;",
    "END",
  ].join("\n");
}

/**
 * The full login's rights in `database`, as postgres connected to it in one
 * transaction (the guard checks it is that database, and that the role
 * exists with this environment's marker). `readRole`: the read-only login,
 * which gets SELECT by default on what the full login creates. `appRoles`:
 * further roles whose new objects stay usable by the login.
 */
export function pgGrantDbClientSql(input: {
  database: string;
  role: string;
  environmentId: string;
  readRole: string | null;
  appRoles: string[];
}): string {
  if (!UUID.test(input.environmentId)) {
    throw new Error("environmentId must be a uuid");
  }
  const db = pgQuoteId(input.database);
  const role = pgQuoteId(input.role);
  const dbLit = pgQuoteLiteral(input.database);
  const roleLit = pgQuoteLiteral(input.role);
  const guard = [
    "DECLARE role_oid oid;",
    "BEGIN",
    `  IF current_database() <> ${dbLit} THEN`,
    `    RAISE EXCEPTION 'connected to % instead of %', current_database(), ${dbLit};`,
    "  END IF;",
    `  SELECT oid INTO role_oid FROM pg_roles WHERE rolname = ${roleLit};`,
    "  IF role_oid IS NULL THEN",
    `    RAISE EXCEPTION '${LOGIN_MISSING}: role % not found', ${roleLit};`,
    "  END IF;",
    `  IF ${pgIsNotMarked("shobj_description(role_oid, 'pg_authid')", input.environmentId)} THEN`,
    `    RAISE EXCEPTION 'role % was not created by Menara for this environment', ${roleLit};`,
    "  END IF;",
    "END",
  ].join("\n");
  const appRoles = input.appRoles.length
    ? `UNION SELECT oid FROM pg_roles WHERE ${input.appRoles
        .map((r) => `rolname = ${pgQuoteLiteral(r)}`)
        .join(" OR ")}`
    : "";
  const readRoleLit =
    input.readRole === null ? null : pgQuoteLiteral(input.readRole);
  const grants = [
    "DECLARE s record; o record; owner_name name; owner_super boolean;",
    "BEGIN",
    `  FOR s IN SELECT nspname FROM pg_namespace WHERE ${NON_SYSTEM_SCHEMA} LOOP`,
    `    EXECUTE format('GRANT USAGE, CREATE ON SCHEMA %I TO %I', s.nspname, ${roleLit});`,
    `    EXECUTE format('GRANT ALL ON ALL TABLES IN SCHEMA %I TO %I', s.nspname, ${roleLit});`,
    `    EXECUTE format('GRANT ALL ON ALL SEQUENCES IN SCHEMA %I TO %I', s.nspname, ${roleLit});`,
    `    EXECUTE format('GRANT ALL ON ALL FUNCTIONS IN SCHEMA %I TO %I', s.nspname, ${roleLit});`,
    "  END LOOP;",
    // What the owners (and the app roles) create next stays usable.
    "  FOR o IN SELECT rolname FROM pg_roles WHERE oid IN (",
    "      SELECT datdba FROM pg_database WHERE datname = current_database()",
    `      UNION SELECT nspowner FROM pg_namespace WHERE ${NON_SYSTEM_SCHEMA}`,
    "      UNION SELECT c.relowner FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace",
    `        WHERE n.${NON_SYSTEM_SCHEMA} AND c.relkind IN ${TABLE_KINDS}`,
    `      ${appRoles}`,
    `    ) AND rolname <> ${roleLit}`,
    "  LOOP",
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT ALL ON TABLES TO %I', o.rolname, ${roleLit});`,
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT ALL ON SEQUENCES TO %I', o.rolname, ${roleLit});`,
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT ALL ON FUNCTIONS TO %I', o.rolname, ${roleLit});`,
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT USAGE, CREATE ON SCHEMAS TO %I', o.rolname, ${roleLit});`,
    "  END LOOP;",
    // What the login creates stays usable by the database's owner (a
    // superuser owner needs nothing) and readable by the read-only login.
    "  SELECT r.rolname, r.rolsuper INTO owner_name, owner_super FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba",
    "    WHERE d.datname = current_database();",
    "  IF NOT owner_super THEN",
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT ALL ON TABLES TO %I', ${roleLit}, owner_name);`,
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT ALL ON SEQUENCES TO %I', ${roleLit}, owner_name);`,
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT USAGE ON SCHEMAS TO %I', ${roleLit}, owner_name);`,
    "  END IF;",
    ...(readRoleLit === null
      ? []
      : [
          `  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${readRoleLit}) THEN`,
          `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT SELECT ON TABLES TO %I', ${roleLit}, ${readRoleLit});`,
          `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT USAGE ON SCHEMAS TO %I', ${roleLit}, ${readRoleLit});`,
          "  END IF;",
        ]),
    "END",
  ].join("\n");
  return [
    SEARCH_PATH,
    `DO ${pgQuoteLiteral(guard)};`,
    `GRANT CONNECT, CREATE, TEMPORARY ON DATABASE ${db} TO ${role};`,
    `DO ${pgQuoteLiteral(grants)};`,
    `DO ${pgQuoteLiteral(pgVerifyUnprivileged(roleLit))};`,
    "",
  ].join("\n");
}

/**
 * Drops the full login from every database that holds anything of it, its
 * objects reassigned to each database's owner first (pgDropRolePipeline).
 */
export function pgDropDbClientLoginPipeline(input: {
  role: string;
  environmentId: string;
}): string {
  return pgDropRolePipeline({ ...input, reassignOwned: true });
}

// --- SQL Server ----------------------------------------------------------------

/**
 * Creates (or, `adopt`, re-passwords) the full login, no user anywhere yet
 * (mssqlGrantDatabaseSql adds them). Refuses a login that exists and isn't
 * the environment's own, and any existing one that holds a server role or
 * a server permission besides CONNECT SQL. The password is QUOTENAMEd at run
 * time, the script reaches sqlcmd on stdin.
 */
export function mssqlEnableDbClientLoginSql(input: {
  login: string;
  password: string;
  defaultDatabase: string;
  adopt: boolean;
}): string {
  return [
    "SET NOCOUNT ON;",
    "SET XACT_ABORT ON;",
    `DECLARE @login sysname = N'${sqlQuoteString(input.login)}';`,
    `DECLARE @pw nvarchar(128) = N'${sqlQuoteString(input.password)}';`,
    `DECLARE @db sysname = N'${sqlQuoteString(input.defaultDatabase)}';`,
    "DECLARE @sql nvarchar(max);",
    "IF DB_ID(@db) IS NULL THROW 50000, N'database not found', 1;",
    ...(input.adopt
      ? []
      : [
          "IF SUSER_ID(@login) IS NOT NULL",
          `  THROW 50000, N'${LOGIN_EXISTS}: a login with that name exists', 1;`,
        ]),
    "IF EXISTS (SELECT 1 FROM sys.server_role_members WHERE member_principal_id = SUSER_ID(@login))",
    "  OR EXISTS (SELECT 1 FROM sys.server_permissions WHERE grantee_principal_id = SUSER_ID(@login) AND permission_name <> N'CONNECT SQL')",
    "  THROW 50000, N'the existing login holds server roles or permissions', 1;",
    "IF SUSER_ID(@login) IS NULL",
    "BEGIN",
    "  SET @sql = N'CREATE LOGIN ' + QUOTENAME(@login) + N' WITH PASSWORD = ' + QUOTENAME(@pw, '''')",
    "    + N', DEFAULT_DATABASE = ' + QUOTENAME(@db) + N', CHECK_EXPIRATION = OFF, CHECK_POLICY = ON';",
    "  EXEC (@sql);",
    "END",
    "ELSE",
    "BEGIN",
    "  SET @sql = N'ALTER LOGIN ' + QUOTENAME(@login) + N' WITH PASSWORD = ' + QUOTENAME(@pw, '''')",
    "    + N', DEFAULT_DATABASE = ' + QUOTENAME(@db);",
    "  EXEC (@sql);",
    "  SET @sql = N'ALTER LOGIN ' + QUOTENAME(@login) + N' ENABLE';",
    "  EXEC (@sql);",
    "END",
    "",
  ].join("\n");
}

// --- MySQL / MariaDB -----------------------------------------------------------

/**
 * Creates (or, `adopt`, re-passwords) `'<user>'@'%'` and strips any global
 * privilege it holds (PROCESS, SUPER, GRANT OPTION, …); database rights
 * (mysqlGrantDbClientSql) stay. A plain CREATE USER when not adopting fails
 * if the user appeared since the probe.
 */
export function mysqlEnableDbClientLoginSql(input: {
  user: string;
  password: string;
  adopt: boolean;
}): string {
  const account = mysqlAccount(input.user, "%");
  if (!/^[A-Za-z0-9_]+$/.test(input.password)) {
    throw new Error("unexpected MySQL password characters");
  }
  const pw = `'${input.password}'`;
  const limit = `WITH MAX_USER_CONNECTIONS ${DB_CLIENT_CONNECTION_LIMIT}`;
  return [
    ...(input.adopt
      ? [
          `CREATE USER IF NOT EXISTS ${account} IDENTIFIED BY ${pw} ${limit};`,
          `ALTER USER ${account} IDENTIFIED BY ${pw} ${limit};`,
        ]
      : [`CREATE USER ${account} IDENTIFIED BY ${pw} ${limit};`]),
    // Global level only (database rights stay); two statements: MariaDB
    // refuses ALL with GRANT OPTION outside the all-levels form.
    `REVOKE ALL PRIVILEGES ON *.* FROM ${account};`,
    `REVOKE GRANT OPTION ON *.* FROM ${account};`,
  ].join("\n");
}

/** ALL on `database` (`_`/`%` escaped: no wildcard match), no GRANT OPTION. */
export function mysqlGrantDbClientSql(input: {
  database: string;
  user: string;
}): string {
  return `GRANT ALL PRIVILEGES ON ${mysqlGrantDatabase(input.database)}.* TO ${mysqlAccount(input.user, "%")};`;
}

export function mysqlDropDbClientLoginSql(input: { user: string }): string {
  return `DROP USER IF EXISTS ${mysqlAccount(input.user, "%")};`;
}

/**
 * The user's open connections (`-N -B`: one id a line). DROP USER leaves
 * them running, so disabling kills them after the drop.
 */
export function mysqlDbClientSessionsSql(input: { user: string }): string {
  mysqlAccount(input.user, "%");
  return `SELECT ID FROM information_schema.PROCESSLIST WHERE USER = '${input.user}';`;
}

/**
 * MySQL keeps database rights by name, so they outlive a DROP DATABASE (and
 * the original of a rename, which copies and drops): a database created
 * later under that name would be open to the logins. Revokes the full
 * login's ALL and the read-only login's SELECT (both its accounts) on
 * `database`. Empty when there is no login.
 */
export function mysqlRevokeDatabaseSql(input: {
  database: string;
  fullLogin: string | null;
  readLogin: string | null;
}): string {
  const target = `${mysqlGrantDatabase(input.database)}.*`;
  return [
    ...(input.fullLogin
      ? [
          `REVOKE ALL PRIVILEGES ON ${target} FROM ${mysqlAccount(input.fullLogin, "%")};`,
        ]
      : []),
    ...(input.readLogin
      ? [
          `REVOKE SELECT ON ${target} FROM ${mysqlAccount(input.readLogin)};`,
          `REVOKE SELECT ON ${target} FROM ${mysqlAccount(input.readLogin, "%")};`,
        ]
      : []),
  ].join("\n");
}

// "There is no such grant defined": that login never had rights there.
const MYSQL_NO_SUCH_GRANT = 1141;

/**
 * Runs mysqlRevokeDatabaseSql as the admin, every statement even when one
 * fails (`--force`). A grant that was never there is fine; any other error
 * throws (redacted). No server call when there is no login.
 */
export async function revokeMysqlDatabaseGrants(
  service: DbClientService,
  opts: { database: string; fullLogin: string | null; readLogin: string | null }
): Promise<void> {
  const sql = mysqlRevokeDatabaseSql(opts);
  if (!sql || service.dbType !== "mysql" || !service.dbPassword) return;
  const admin = dbAdminUser("mysql", service.dbUser);
  try {
    await runProvisionCommand(
      sshTarget(service.server),
      mysqlStdinCommand(admin, service.serviceType, service.serviceName, [
        "--force",
      ]),
      secretsOf(service, null),
      `${service.dbPassword}\n${sql}\n`
    );
  } catch (error) {
    const codes = [...messageOf(error).matchAll(/ERROR (\d+)/g)].map((m) =>
      Number(m[1])
    );
    if (codes.length > 0 && codes.every((c) => c === MYSQL_NO_SUCH_GRANT)) {
      return;
    }
    throw error;
  }
}

// --- Runners -------------------------------------------------------------------

/** The decrypted db service fields provisioning reads (as the Assistant's). */
export type DbClientService = AssistantDbService & {
  dbPasswordVariable?: string | null;
};

type Ready = DbClientService & { dbType: DatabaseType; dbName: string };

function ready(service: DbClientService): Ready {
  const reason = dbClientUnavailableReason({
    dbKind: service.dbKind,
    serviceType: service.serviceType,
    dbType: service.dbType,
    dbName: service.dbName,
    dbRole: service.dbRole,
    dbPasswordVariable: service.dbPasswordVariable ?? null,
    hasAdminPassword: Boolean(service.dbPassword),
  });
  if (reason) throw new Error(`DB client login unavailable: ${reason}`);
  if (service.dbKind === "shared") {
    throw new Error("A shared database binding has no DB client login");
  }
  return service as Ready;
}

function secretsOf(service: DbClientService, password: string | null) {
  return [service.dbPassword, password, service.server.password].filter(
    (s): s is string => Boolean(s)
  );
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The refusal a script raised, else the error itself. */
function refusalOf(error: unknown, login: string, database?: string): unknown {
  const message = messageOf(error);
  if (message.includes(DATABASE_TRUSTWORTHY) && database !== undefined) {
    return dbClientTrustworthy(database);
  }
  if (message.includes(LOGIN_MISSING)) return new DbClientLoginMissing(login);
  if (
    message.includes(LOGIN_EXISTS) ||
    /ERROR 1396|Operation CREATE USER failed/.test(message)
  ) {
    return new DbClientLoginRefused(login);
  }
  return error;
}

/**
 * Creates or refreshes the environment's full login (no database rights
 * yet: grantDbClientDatabase adds them). `ownLogin` is the login the
 * environment records: only that one is refreshed (keeping `password`, the
 * stored one); any other login of that name is refused with
 * DbClientLoginRefused before anything changes. A first enable that fails
 * halfway drops what it created. Returns the login and its password (the
 * caller stores it encrypted).
 */
export async function enableDbClientLogin(
  input: DbClientService,
  opts: {
    environmentId: string;
    ownLogin: string | null;
    password: string | null;
  }
): Promise<{ login: string; password: string }> {
  const service = ready(input);
  const login = dbClientLoginName(service.dbType, service.dbName);
  const adopt = opts.ownLogin === login;
  const password =
    (adopt ? opts.password : null) ?? generateAssistantDbPassword();
  const creds = sshTarget(service.server);
  const secrets = secretsOf(service, password);
  const dropAgain = async () => {
    if (adopt) return;
    await disableDbClientLogin(input, {
      environmentId: opts.environmentId,
      login,
    }).catch(() => {});
  };
  if (service.dbType === "postgres") {
    const verifier = await scramSha256Verifier(password);
    const sql = pgEnableDbClientLoginSql({
      role: login,
      environmentId: opts.environmentId,
      adopt,
      passwordVerifier: verifier,
    });
    const admin = pgAdminWithStdin(service, service.dbName, sql);
    // One transaction: a refusal or failure leaves nothing behind.
    await runProvisionCommand(
      creds,
      admin.command,
      [...secrets, verifier],
      admin.stdin
    ).catch((error: unknown) => {
      throw refusalOf(error, login);
    });
    return { login, password };
  }
  const admin = dbAdminUser(service.dbType, service.dbUser);
  const adminPassword = service.dbPassword as string;
  if (service.dbType === "mysql" && !adopt) {
    const count = await runProvisionCommand(
      creds,
      mysqlStdinCommand(admin, service.serviceType, service.serviceName, [
        "-N",
        "-B",
      ]),
      secrets,
      `${adminPassword}\n${mysqlAssistantDbProbeSql(login)}\n`
    );
    if (count.trim() !== "0") throw new DbClientLoginRefused(login);
  }
  try {
    if (service.dbType === "mssql") {
      await runProvisionCommand(
        creds,
        sqlcmdStdinCommand(admin, service.serviceType, service.serviceName),
        secrets,
        `${adminPassword}\n${mssqlEnableDbClientLoginSql({ login, password, defaultDatabase: service.dbName, adopt })}`
      );
    } else {
      await runProvisionCommand(
        creds,
        mysqlStdinCommand(admin, service.serviceType, service.serviceName),
        secrets,
        `${adminPassword}\n${mysqlEnableDbClientLoginSql({ user: login, password, adopt })}\n`
      );
    }
  } catch (error) {
    const refused = refusalOf(error, login);
    // A refusal changed nothing and must never drop someone else's login.
    if (!(refused instanceof DbClientLoginRefused)) await dropAgain();
    throw refused;
  }
  return { login, password };
}

/**
 * Gives the full login its rights in `database` (idempotent): Postgres as
 * postgres in that database, SQL Server a db_owner user (dbClientTrustworthy
 * for a TRUSTWORTHY database owned by a sysadmin), MySQL ALL on it.
 * DbClientLoginMissing when the login is gone from the server.
 */
export async function grantDbClientDatabase(
  input: DbClientService,
  opts: {
    environmentId: string;
    login: string;
    database: string;
    // The read-only login, when the environment has one (Postgres).
    readLogin: string | null;
  }
): Promise<void> {
  const service = ready(input);
  const creds = sshTarget(service.server);
  const secrets = secretsOf(service, null);
  const failed = (error: unknown) => {
    throw refusalOf(error, opts.login, opts.database);
  };
  if (service.dbType === "postgres") {
    const sql = pgGrantDbClientSql({
      database: opts.database,
      role: opts.login,
      environmentId: opts.environmentId,
      readRole: opts.readLogin,
      appRoles: service.dbRole ? [service.dbRole] : [],
    });
    const admin = pgAdminWithStdin(service, opts.database, sql);
    await runProvisionCommand(creds, admin.command, secrets, admin.stdin).catch(
      failed
    );
    return;
  }
  const admin = dbAdminUser(service.dbType, service.dbUser);
  const adminPassword = service.dbPassword as string;
  if (service.dbType === "mssql") {
    await runProvisionCommand(
      creds,
      sqlcmdStdinCommand(admin, service.serviceType, service.serviceName),
      secrets,
      `${adminPassword}\n${mssqlGrantDatabaseSql({ database: opts.database, login: opts.login, role: "db_owner" })}`
    ).catch(failed);
    return;
  }
  await runProvisionCommand(
    creds,
    mysqlStdinCommand(admin, service.serviceType, service.serviceName),
    secrets,
    `${adminPassword}\n${mysqlGrantDbClientSql({ database: opts.database, user: opts.login })}\n`
  ).catch(failed);
}

/**
 * Drops the full login with its rights in every database (its Postgres
 * objects go to each database's owner; its SQL Server users' schemas to
 * dbo). Idempotent: a login already gone is fine. Postgres refuses a role
 * without this environment's marker.
 */
export async function disableDbClientLogin(
  input: DbClientService,
  opts: { environmentId: string; login: string }
): Promise<void> {
  const service = ready(input);
  const creds = sshTarget(service.server);
  const secrets = secretsOf(service, null);
  if (service.dbType === "postgres") {
    await runProvisionCommand(
      creds,
      pgShell(
        service,
        pgDropDbClientLoginPipeline({
          role: opts.login,
          environmentId: opts.environmentId,
        })
      ),
      secrets
    );
    return;
  }
  const admin = dbAdminUser(service.dbType, service.dbUser);
  if (service.dbType === "mssql") {
    await runProvisionCommand(
      creds,
      sqlcmdStdinCommand(admin, service.serviceType, service.serviceName),
      secrets,
      `${service.dbPassword as string}\n${mssqlDropLoginSql({ login: opts.login })}`
    );
    return;
  }
  const mysql = (sql: string, args: string[] = []) =>
    runProvisionCommand(
      creds,
      mysqlStdinCommand(admin, service.serviceType, service.serviceName, args),
      secrets,
      `${service.dbPassword as string}\n${sql}\n`
    );
  await mysql(mysqlDropDbClientLoginSql({ user: opts.login }));
  const ids = (
    await mysql(mysqlDbClientSessionsSql({ user: opts.login }), ["-N", "-B"])
  )
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[0-9]+$/.test(l));
  // --force: a connection that ended meanwhile doesn't stop the others;
  // best effort (the user is gone, its connections die with their client).
  if (ids.length > 0) {
    await mysql(ids.map((id) => `KILL CONNECTION ${id};`).join("\n"), [
      "--force",
    ]).catch(() => {});
  }
}

// --- Preflight -----------------------------------------------------------------

export type PreflightResult =
  | {
      ok: true;
      // The engine let a wrong password in on the exec bridge, where the
      // container's loopback is trusted: reported, not refused (Menara's own
      // SSH and exec rights gate that path).
      trustAuth: boolean;
    }
  | { ok: false; code: string; params: Record<string, string | number> };

export type PreflightDeps = {
  resolveTarget: (
    service: DbServiceRow,
    database: string,
    ssh: Client
  ) => Promise<DbTarget>;
  openDbHandle: (
    target: DbTarget,
    creds: DbCredentials,
    ssh: Client
  ) => Promise<DbHandle>;
};

// SQL Server: the database is TRUSTWORTHY and its owner a sysadmin.
const MSSQL_TRUSTWORTHY_SQL =
  "SELECT CASE WHEN is_trustworthy_on = 1 AND (owner_sid = 0x01 OR IS_SRVROLEMEMBER(N'sysadmin', SUSER_SNAME(owner_sid)) = 1) THEN 1 ELSE 0 END AS risky FROM sys.databases WHERE name = DB_NAME()";

/**
 * Proves a login the way the DB client will use it, over the SSH client
 * `ssh`: the right password must connect to `database` (else the coded
 * connect failure), a wrong one must be refused (else dbClientTrustAuth:
 * the engine trusts every connection from where Menara connects, so the
 * login's rights are no barrier; on the exec bridge this is reported as
 * `trustAuth`, not refused). SQL Server also refuses (dbClientTrustworthy)
 * a TRUSTWORTHY database owned by a sysadmin. Never carries a password.
 */
export async function preflightLogin(
  input: {
    service: DbServiceRow;
    database: string;
    creds: DbCredentials;
    ssh: Client;
  },
  deps: PreflightDeps
): Promise<PreflightResult> {
  const { service, database, creds, ssh } = input;
  const failure = (error: unknown): PreflightResult => {
    if (error instanceof CodedHTTPException) {
      return {
        ok: false,
        code: error.code,
        params: error.params ?? {},
      };
    }
    return {
      ok: false,
      code: "dbClientPreflightFailed",
      params: { database },
    };
  };
  let target: DbTarget;
  try {
    target = await deps.resolveTarget(service, database, ssh);
  } catch (error) {
    return failure(error);
  }
  let handle: DbHandle;
  try {
    handle = await deps.openDbHandle(target, creds, ssh);
  } catch (error) {
    return failure(error);
  }
  try {
    if (service.dbType === "mssql") {
      const result = await handle.run(MSSQL_TRUSTWORTHY_SQL);
      if (Number(result.rows[0]?.[0]) === 1) {
        return failure(dbClientTrustworthy(database));
      }
    }
  } catch (error) {
    return failure(error);
  } finally {
    await handle.close().catch(() => {});
  }
  const wrong: DbCredentials = {
    user: creds.user,
    password: `${generateAssistantDbPassword()}x`,
  };
  try {
    const intruder = await deps.openDbHandle(target, wrong, ssh);
    await intruder.close().catch(() => {});
  } catch (error) {
    if (
      isCodedDbClientError(error) &&
      error.code === dbClientAuthFailed(creds.user).code
    ) {
      return { ok: true, trustAuth: false };
    }
    return failure(error);
  }
  if (target.via.kind === "bridge") return { ok: true, trustAuth: true };
  return failure(dbClientTrustAuth(database));
}
