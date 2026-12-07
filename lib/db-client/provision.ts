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

// The DB client's two provisioned logins per environment (spec Goals 2-3,
// ruling 9), created through Menara's admin paths like the Assistant's
// read-only login (lib/assistant-db/provision) and named alike: the full
// login `menara_rw_<db name>` (engineers, admin/infra) and the data login
// `menara_dw_<db name>` (qa/ba/pm: DML only). One toggle makes and drops
// both. Neither is ever a superuser or a member of any role (owners are
// often superusers in dedicated containers); each gets its rights per
// database when the DB client first opens that database at its level:
//
// - Postgres: LOGIN roles with generated passwords (set as SCRAM verifiers,
//   so the server never sees the plaintext), marked like every role Menara
//   makes for the environment, idle bounds as the read-only login
//   (PG_DB_CLIENT_IDLE), connection limit 20.
//   - full, per database: CONNECT, CREATE and TEMP, USAGE + CREATE on its
//     non-system schemas, every table right but TRIGGER (a trigger runs as
//     whoever writes the table, often the superuser app role), ALL on
//     sequences and functions, and default privileges both ways: what the
//     owners create stays usable by the login, what the login creates
//     stays usable by the database owner and readable by the read-only
//     login. It cannot ALTER or DROP objects it does not own (that needs
//     ownership or owner-role membership, which it never gets).
//   - data, per database: CONNECT and TEMP, USAGE on its non-system schemas
//     (no CREATE), SELECT/INSERT/UPDATE/DELETE on tables, USAGE/SELECT/
//     UPDATE on sequences, default privileges for what the owners, the app
//     role and the full login create next.
// - SQL Server: logins (CHECK_POLICY on) with a user in each database: the
//   full login's in db_owner, refused in a TRUSTWORTHY database owned by a
//   sysadmin (a db_owner there can act as that owner on the server); the
//   data login's in db_datareader + db_datawriter only (no EXECUTE, no
//   db_ddladmin).
// - MySQL/MariaDB: `'menara_rw_<db>'@'%'` / `'menara_dw_<db>'@'%'` (the
//   tunnel reaches the engine from the container network, not its
//   loopback): full ALL on each `<db>.*`, data SELECT/INSERT/UPDATE/DELETE/
//   CREATE TEMPORARY TABLES (no EXECUTE: routines run as their DEFINER); no
//   global privilege (no PROCESS: the DB client cancels with KILL QUERY on
//   its own thread from a second connection of the same user), no GRANT
//   OPTION.
//
// Residuals, accepted for the full login only (engineers, already trusted
// server operators):
// - SQL Server: db_owner can still create DML triggers, and a trigger runs
//   as whoever writes the table — often the app's `sa` login.
// - Postgres: with CREATE on a schema the full login can create functions,
//   operators or tables that shadow names other roles resolve through their
//   search_path (the CVE-2018-1058 pattern), and triggers on tables it
//   creates itself.
// The data login has neither: no CREATE anywhere but its own temporary
// schema. What it keeps from PUBLIC: EXECUTE on existing Postgres functions
// (a SECURITY DEFINER one runs as its owner) and, before Postgres 15, CREATE
// on the public schema unless the database revoked it.
//
// MySQL residual: every login has a `'%'` account (the read-only one next
// to its loopback account), since the tunnel reaches the engine from the
// container network, not its loopback: whatever reaches the engine's port
// (the container network, or a port the stack publishes) can try their
// generated 32-character passwords.
//
// Shared bindings provision nothing: their full sessions use the binding's
// own role, the owner of its database; they have no data login. Passwords
// only travel on stdin (sqlcmd/mysql: first stdin line) or as a verifier;
// errors never carry one.
//
// Lifecycle, as the read-only login's, for both logins: the environment
// teardown drops them (lib/teardown/db-client), a SQL Server restore swap
// drops their users from the previous copy
// (lib/jobs/restore-swap#dropDbClientUser), a restore, undo, rename or drop
// of a database forgets its grant records (lib/jobs/processor), the
// environment and project deletes and a database rebind are refused while
// one is recorded, and `menara remark`'s db-markers step reads its cluster.
// They need no remark rename: they never had a name under the previous
// product.

export const DB_CLIENT_LOGIN_PREFIX = "menara_rw_";
export const DB_CLIENT_DATA_LOGIN_PREFIX = "menara_dw_";
// Sessions are one per user per database, plus MySQL's cancel connection.
export const DB_CLIENT_CONNECTION_LIMIT = 20;

/** Which of the two logins the toggle provisions: full (DDL) or data (DML). */
export type DbClientLoginKind = "full" | "data";

// Every table right but TRIGGER: a trigger runs as whoever writes the
// table, often the app's superuser role in a dedicated container, so a
// login that may create one could act as that role.
const PG_FULL_TABLE_RIGHTS =
  "SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES";
const PG_DATA_TABLE_RIGHTS = "SELECT, INSERT, UPDATE, DELETE";
const PG_DATA_SEQUENCE_RIGHTS = "USAGE, SELECT, UPDATE";

export function dbClientLoginName(
  engine: DatabaseType,
  dbName: string,
  kind: DbClientLoginKind = "full"
) {
  return provisionedLoginName(
    kind === "data" ? DB_CLIENT_DATA_LOGIN_PREFIX : DB_CLIENT_LOGIN_PREFIX,
    engine,
    dbName
  );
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
  const roleLit = pgQuoteLiteral(input.role);
  const guard = pgGrantGuard(input);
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
    `    EXECUTE format('GRANT ${PG_FULL_TABLE_RIGHTS} ON ALL TABLES IN SCHEMA %I TO %I', s.nspname, ${roleLit});`,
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
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT ${PG_FULL_TABLE_RIGHTS} ON TABLES TO %I', o.rolname, ${roleLit});`,
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT ALL ON SEQUENCES TO %I', o.rolname, ${roleLit});`,
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT ALL ON FUNCTIONS TO %I', o.rolname, ${roleLit});`,
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT USAGE, CREATE ON SCHEMAS TO %I', o.rolname, ${roleLit});`,
    "  END LOOP;",
    // What the login creates stays usable by the database's owner (a
    // superuser owner needs nothing) and readable by the read-only login.
    "  SELECT r.rolname, r.rolsuper INTO owner_name, owner_super FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba",
    "    WHERE d.datname = current_database();",
    "  IF NOT owner_super THEN",
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT ${PG_FULL_TABLE_RIGHTS} ON TABLES TO %I', ${roleLit}, owner_name);`,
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
 * The data login's rights in `database` (DML only), as postgres connected to
 * it in one transaction, with the same guard as pgGrantDbClientSql: CONNECT
 * and TEMP on the database, USAGE (never CREATE) on its non-system schemas,
 * SELECT/INSERT/UPDATE/DELETE on its tables, USAGE/SELECT/UPDATE on its
 * sequences, and default privileges so what the owners, the app roles and
 * the full login (`fullRole`) create next is writable too. No TRIGGER,
 * TRUNCATE, REFERENCES, function right or ownership: it cannot change the
 * schema or plant code that runs as another role.
 */
export function pgGrantDbClientDataSql(input: {
  database: string;
  role: string;
  environmentId: string;
  fullRole: string | null;
  appRoles: string[];
}): string {
  if (!UUID.test(input.environmentId)) {
    throw new Error("environmentId must be a uuid");
  }
  const db = pgQuoteId(input.database);
  const role = pgQuoteId(input.role);
  const roleLit = pgQuoteLiteral(input.role);
  const creators = [
    ...input.appRoles,
    ...(input.fullRole ? [input.fullRole] : []),
  ];
  const creatorRoles = creators.length
    ? `UNION SELECT oid FROM pg_roles WHERE ${creators
        .map((r) => `rolname = ${pgQuoteLiteral(r)}`)
        .join(" OR ")}`
    : "";
  const grants = [
    "DECLARE s record; o record;",
    "BEGIN",
    `  FOR s IN SELECT nspname FROM pg_namespace WHERE ${NON_SYSTEM_SCHEMA} LOOP`,
    `    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', s.nspname, ${roleLit});`,
    `    EXECUTE format('GRANT ${PG_DATA_TABLE_RIGHTS} ON ALL TABLES IN SCHEMA %I TO %I', s.nspname, ${roleLit});`,
    `    EXECUTE format('GRANT ${PG_DATA_SEQUENCE_RIGHTS} ON ALL SEQUENCES IN SCHEMA %I TO %I', s.nspname, ${roleLit});`,
    "  END LOOP;",
    "  FOR o IN SELECT rolname FROM pg_roles WHERE oid IN (",
    "      SELECT datdba FROM pg_database WHERE datname = current_database()",
    `      UNION SELECT nspowner FROM pg_namespace WHERE ${NON_SYSTEM_SCHEMA}`,
    "      UNION SELECT c.relowner FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace",
    `        WHERE n.${NON_SYSTEM_SCHEMA} AND c.relkind IN ${TABLE_KINDS}`,
    `      ${creatorRoles}`,
    `    ) AND rolname <> ${roleLit}`,
    "  LOOP",
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT ${PG_DATA_TABLE_RIGHTS} ON TABLES TO %I', o.rolname, ${roleLit});`,
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT ${PG_DATA_SEQUENCE_RIGHTS} ON SEQUENCES TO %I', o.rolname, ${roleLit});`,
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT USAGE ON SCHEMAS TO %I', o.rolname, ${roleLit});`,
    "  END LOOP;",
    "END",
  ].join("\n");
  return [
    SEARCH_PATH,
    `DO ${pgQuoteLiteral(pgGrantGuard(input))};`,
    `GRANT CONNECT, TEMPORARY ON DATABASE ${db} TO ${role};`,
    `DO ${pgQuoteLiteral(grants)};`,
    `DO ${pgQuoteLiteral(pgVerifyUnprivileged(roleLit))};`,
    "",
  ].join("\n");
}

/**
 * Raises unless connected to `database` and the role exists with this
 * environment's marker.
 */
function pgGrantGuard(input: {
  database: string;
  role: string;
  environmentId: string;
}): string {
  const dbLit = pgQuoteLiteral(input.database);
  const roleLit = pgQuoteLiteral(input.role);
  return [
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

/**
 * The data login on `database`: DML and temporary tables only (`_`/`%`
 * escaped). No EXECUTE: MySQL routines run as their DEFINER by default.
 */
export function mysqlGrantDbClientDataSql(input: {
  database: string;
  user: string;
}): string {
  return `GRANT SELECT, INSERT, UPDATE, DELETE, CREATE TEMPORARY TABLES ON ${mysqlGrantDatabase(input.database)}.* TO ${mysqlAccount(input.user, "%")};`;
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
 * later under that name would be open to the logins. Revokes the full and
 * data logins' rights and the read-only login's SELECT (both its accounts) on
 * `database`. Empty when there is no login.
 */
export function mysqlRevokeDatabaseSql(input: {
  database: string;
  fullLogin: string | null;
  dataLogin: string | null;
  readLogin: string | null;
}): string {
  const target = `${mysqlGrantDatabase(input.database)}.*`;
  return [
    ...[input.fullLogin, input.dataLogin]
      .filter((l): l is string => Boolean(l))
      .map(
        (login) =>
          `REVOKE ALL PRIVILEGES ON ${target} FROM ${mysqlAccount(login, "%")};`
      ),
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
  opts: {
    database: string;
    fullLogin: string | null;
    dataLogin: string | null;
    readLogin: string | null;
  }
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
 * Creates or refreshes the environment's full or data login (no database
 * rights yet: grantDbClientDatabase adds them). `ownLogin` is the login the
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
    // Which login: the full one (default) or the data one; both are made
    // alike, their rights differ per database (grantDbClientDatabase).
    kind?: DbClientLoginKind;
  }
): Promise<{ login: string; password: string }> {
  const service = ready(input);
  const login = dbClientLoginName(service.dbType, service.dbName, opts.kind);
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
 * Gives the login its rights in `database` (idempotent). Full: Postgres as
 * postgres in that database, SQL Server a db_owner user (dbClientTrustworthy
 * for a TRUSTWORTHY database owned by a sysadmin), MySQL ALL on it. Data:
 * Postgres DML (pgGrantDbClientDataSql), SQL Server db_datareader +
 * db_datawriter, MySQL DML + temporary tables. DbClientLoginMissing when
 * the login is gone from the server.
 */
export async function grantDbClientDatabase(
  input: DbClientService,
  opts: {
    environmentId: string;
    login: string;
    database: string;
    // The read-only login, when the environment has one (Postgres, full).
    readLogin: string | null;
    kind?: DbClientLoginKind;
    // The full login (Postgres, data): its new tables stay writable.
    fullLogin?: string | null;
  }
): Promise<void> {
  const service = ready(input);
  const kind = opts.kind ?? "full";
  const creds = sshTarget(service.server);
  const secrets = secretsOf(service, null);
  const failed = (error: unknown) => {
    throw refusalOf(error, opts.login, opts.database);
  };
  if (service.dbType === "postgres") {
    const appRoles = service.dbRole ? [service.dbRole] : [];
    const sql =
      kind === "data"
        ? pgGrantDbClientDataSql({
            database: opts.database,
            role: opts.login,
            environmentId: opts.environmentId,
            fullRole: opts.fullLogin ?? null,
            appRoles,
          })
        : pgGrantDbClientSql({
            database: opts.database,
            role: opts.login,
            environmentId: opts.environmentId,
            readRole: opts.readLogin,
            appRoles,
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
      `${adminPassword}\n${mssqlGrantDatabaseSql({ database: opts.database, login: opts.login, role: kind === "data" ? "db_datawriter" : "db_owner" })}`
    ).catch(failed);
    return;
  }
  await runProvisionCommand(
    creds,
    mysqlStdinCommand(admin, service.serviceType, service.serviceName),
    secrets,
    `${adminPassword}\n${(kind === "data" ? mysqlGrantDbClientDataSql : mysqlGrantDbClientSql)({ database: opts.database, user: opts.login })}\n`
  ).catch(failed);
}

/**
 * Drops the full or data login with its rights in every database (its Postgres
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
