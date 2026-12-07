import { createHash, randomInt } from "node:crypto";
import { assistantDbUnavailableReason } from "@/lib/assistant-db/availability";
import { scramSha256Verifier } from "@/lib/assistant-db/scram";
import {
  dbStdinShellCommand,
  mysqlQuoteId,
  mysqlStdinCommand,
  pgQuoteId,
  pgQuoteLiteral,
  sqlcmdStdinCommand,
  sqlQuoteString,
} from "@/lib/jobs/commands";
import { privilegedWithStdin } from "@/lib/privileged";
import {
  pgIsNotMarked,
  provisionedRoleMarker,
} from "@/lib/provisioning/database";
import {
  buildDbShellCommand,
  type DatabaseType,
  dbAdminUser,
  type ServiceType,
} from "@/lib/services";
import { shq } from "@/lib/sh";
import { executeRemoteCommand, redactSecrets } from "@/lib/ssh";
import {
  HostKeyMismatchError,
  type SshTarget,
  sshTarget,
} from "@/lib/ssh-connect";

// The Assistant's dedicated read-only login per environment (Stage 9 spec
// F.2). Enabling creates, through Menara's admin path, a login that reads
// only that environment's database; disabling drops it. Server-only (SSH).
//
// - Postgres: role `menara_ro_<db>` with LOGIN, CONNECT on this
//   database, USAGE + SELECT on its non-system schemas and tables, default
//   privileges so new tables stay readable, `default_transaction_read_only`
//   and a 10 s statement timeout. No predefined pg_* role, no
//   pg_read_all_data: PUBLIC keeps CONNECT on a shared host's other
//   databases (lib/provisioning/database), but without grants their tables
//   stay unreadable. Marked like every role Menara makes for the
//   environment, so the teardown of a shared database drops it too.
//   In a container (or on a shared host) it has no password: Menara
//   connects over the container's trusted local socket. Run by systemd,
//   where the socket only admits `postgres` (peer), it gets a generated
//   password, set as a pre-computed SCRAM-SHA-256 verifier so Postgres and
//   its log never see the plaintext, and logs in over 127.0.0.1.
// - SQL Server: a login plus a user in this database, member of
//   db_datareader only.
// - MySQL/MariaDB: a user on 127.0.0.1 with SELECT on this database only.
//   Neither engine stores a per-user statement timeout, so the query path
//   sets MAX_EXECUTION_TIME (MySQL) / max_statement_time (MariaDB) itself.
//
// External databases are provisioned the same way: the engine and service
// type pick the path, never `dbKind`.
//
// The MSSQL/MySQL/systemd-Postgres password is generated here, stored
// encrypted by the caller, and only ever travels on stdin
// (lib/jobs/commands#sqlcmdStdinCommand).

export const ASSISTANT_DB_LOGIN_PREFIX = "menara_ro_";
/**
 * Every login name prefix Menara provisions: the read-only login here and
 * the DB client's full and data logins (lib/db-client/provision). A SQL
 * Server user carrying one of them is Menara's own, so a restored copy's
 * stale one may be remapped or dropped.
 */
export const MENARA_LOGIN_PREFIXES = [
  "menara_ro_",
  "menara_rw_",
  "menara_dw_",
] as const;
/** T-SQL: `column` starts with one of MENARA_LOGIN_PREFIXES (`_` escaped). */
function mssqlMenaraName(column: string): string {
  return `(${MENARA_LOGIN_PREFIXES.map(
    (prefix) => `${column} LIKE N'${prefix.replaceAll("_", "[_]")}%'`
  ).join(" OR ")})`;
}
export const ASSISTANT_DB_STATEMENT_TIMEOUT = "10s";
// Shared by the Assistant's queries and the DB client's read sessions (each
// holds one connection while open).
export const ASSISTANT_DB_CONNECTION_LIMIT = 10;
// Postgres identifiers are 63 bytes; SQL Server allows 128, kept at 63 too;
// MySQL user names are 32 characters.
const NAME_LIMITS: Record<DatabaseType, number> = {
  postgres: 63,
  mssql: 63,
  mysql: 32,
};

/**
 * `menara_ro_<db name>`, lowercased to `[a-z0-9_]`. A name that had to be
 * changed or cut gets `_<8 hex of sha256(db name)>`, so two databases never
 * share a login.
 */
export function assistantDbLoginName(
  engine: DatabaseType,
  dbName: string
): string {
  return provisionedLoginName(ASSISTANT_DB_LOGIN_PREFIX, engine, dbName);
}

/**
 * `<prefix><db name>` under the rules of assistantDbLoginName: the
 * Assistant's read-only login and the DB client's full login
 * (lib/db-client/provision) are named alike.
 */
export function provisionedLoginName(
  prefix: string,
  engine: DatabaseType,
  dbName: string
): string {
  const limit = NAME_LIMITS[engine];
  const clean = dbName.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  const plain = `${prefix}${clean}`;
  if (clean === dbName && plain.length <= limit) return plain;
  const hash = createHash("sha256").update(dbName).digest("hex").slice(0, 8);
  const room = limit - prefix.length - hash.length - 1;
  return `${prefix}${clean.slice(0, room)}_${hash}`;
}

const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/**
 * 32 random alphanumerics (about 190 bits) with at least one upper, lower
 * and digit, which SQL Server's password policy asks for. Nothing to escape.
 */
export function generateAssistantDbPassword(): string {
  for (;;) {
    let pw = "";
    for (let i = 0; i < 32; i++) pw += ALPHABET[randomInt(ALPHABET.length)];
    if (/[A-Z]/.test(pw) && /[a-z]/.test(pw) && /[0-9]/.test(pw)) return pw;
  }
}

// Raised inside the provisioning scripts, recognised in their error output.
export const LOGIN_EXISTS = "menara-assistant-login-exists";
const LOGIN_MAPPED = "menara-assistant-login-mapped";
export const LOGIN_MISSING = "menara-assistant-login-missing";
// SQL Server: a database whose owner is a sysadmin and that is TRUSTWORTHY
// ON lets a db_owner member act as that owner on the server.
export const DATABASE_TRUSTWORTHY = "menara-db-client-trustworthy";

/** A rename found neither the old nor the new login on the server. */
export class AssistantDbLoginMissing extends Error {
  constructor(readonly login: string) {
    super(`Login ${login} not found on the database server`);
    this.name = "AssistantDbLoginMissing";
  }
}

/**
 * Enabling refused before anything changed: a login of that name exists on
 * the server and the environment doesn't record it as its own ("exists"), or
 * the SQL Server login also has a user in another database ("mapped").
 * Never taken over, never dropped.
 */
export class AssistantDbLoginRefused extends Error {
  constructor(
    readonly reason: "exists" | "mapped",
    readonly login: string
  ) {
    super(
      reason === "exists"
        ? `A login named ${login} already exists on the database server`
        : `The login ${login} has a user in another database`
    );
    this.name = "AssistantDbLoginRefused";
  }
}

export const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const NON_SYSTEM_SCHEMA =
  "nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'";
export const TABLE_KINDS = "('r', 'v', 'm', 'p', 'f')";
export const SEARCH_PATH = "SET search_path = pg_catalog, pg_temp;";
// What lib/assistant-db/scram produces: nothing a literal must escape.
export const SCRAM_VERIFIER =
  /^SCRAM-SHA-256\$[0-9]+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/;

// --- Postgres ------------------------------------------------------------------

/**
 * The script that creates (or refreshes) the read-only role, run with
 * `psql -X -q -1 -v ON_ERROR_STOP=on` as postgres connected to `database`,
 * so it is one transaction: any refusal rolls everything back. The search
 * path is pinned first, so a database setting made by its owner can't
 * shadow a catalog function. Refuses an existing role unless `adopt` (the
 * environment records it as its own) and it carries this environment's
 * marker: a hand-made or foreign role is never taken over. After
 * granting verifies the role is unprivileged, a member of no role, and can't
 * create in the database or any of its schemas nor write any of its tables
 * (a privilege granted to PUBLIC would give it that).
 *
 * Default privileges are set for the database owner, the owners of its
 * schemas and tables, and `appRoles` (the shared binding's role): whoever
 * creates the next table, it stays readable. They live in this database only.
 *
 * `passwordVerifier` (lib/assistant-db/scram) becomes the role's password,
 * on create and on every refresh; without it the role has none. Only a
 * verifier is accepted, never a plaintext password.
 */
export function pgEnableAssistantDbSql(input: {
  database: string;
  role: string;
  environmentId: string;
  appRoles: string[];
  adopt: boolean;
  passwordVerifier?: string;
}): string {
  if (!UUID.test(input.environmentId)) {
    throw new Error("environmentId must be a uuid");
  }
  const verifier = input.passwordVerifier;
  if (verifier !== undefined && !SCRAM_VERIFIER.test(verifier)) {
    throw new Error("passwordVerifier must be a SCRAM-SHA-256 verifier");
  }
  const verifierLit = verifier === undefined ? null : pgQuoteLiteral(verifier);
  const db = pgQuoteId(input.database);
  const role = pgQuoteId(input.role);
  const dbLit = pgQuoteLiteral(input.database);
  const roleLit = pgQuoteLiteral(input.role);
  const markerLit = pgQuoteLiteral(provisionedRoleMarker(input.environmentId));
  // DO bodies are ordinary string literals (pgQuoteLiteral), as in
  // lib/provisioning/database: a quoted name inside can never end one early.
  const guard = [
    "DECLARE role_oid oid;",
    "BEGIN",
    `  IF current_database() <> ${dbLit} THEN`,
    `    RAISE EXCEPTION 'connected to % instead of %', current_database(), ${dbLit};`,
    "  END IF;",
    `  SELECT oid INTO role_oid FROM pg_roles WHERE rolname = ${roleLit};`,
    "  IF role_oid IS NULL THEN",
    verifierLit === null
      ? `    EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS', ${roleLit});`
      : `    EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L', ${roleLit}, ${verifierLit});`,
    `    EXECUTE format('COMMENT ON ROLE %I IS %L', ${roleLit}, ${markerLit});`,
    // Not recorded as the environment's own: never taken over, even when
    // it carries the marker (a leftover nobody tracks any more).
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
  const { grants, verify } = pgReadGrantBlocks(input);
  return [
    SEARCH_PATH,
    `DO ${pgQuoteLiteral(guard)};`,
    `ALTER ROLE ${role} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT ${ASSISTANT_DB_CONNECTION_LIMIT} PASSWORD ${verifierLit ?? "NULL"};`,
    `ALTER ROLE ${role} SET default_transaction_read_only = on;`,
    `ALTER ROLE ${role} SET statement_timeout = ${pgQuoteLiteral(ASSISTANT_DB_STATEMENT_TIMEOUT)};`,
    `GRANT CONNECT ON DATABASE ${db} TO ${role};`,
    `DO ${pgQuoteLiteral(grants)};`,
    `DO ${pgQuoteLiteral(verify)};`,
    "",
  ].join("\n");
}

/**
 * The two DO bodies that give the read-only role its rights in the
 * connected database and then prove it can't write there (see
 * pgEnableAssistantDbSql): USAGE + SELECT on every non-system schema and
 * table, default privileges for the owners and `appRoles`, then the
 * refusals.
 */
function pgReadGrantBlocks(input: { role: string; appRoles: string[] }): {
  grants: string;
  verify: string;
} {
  const roleLit = pgQuoteLiteral(input.role);
  const appRoles = input.appRoles.length
    ? `UNION SELECT oid FROM pg_roles WHERE ${input.appRoles
        .map((r) => `rolname = ${pgQuoteLiteral(r)}`)
        .join(" OR ")}`
    : "";
  const grants = [
    "DECLARE s record; o record;",
    "BEGIN",
    `  FOR s IN SELECT nspname FROM pg_namespace WHERE ${NON_SYSTEM_SCHEMA} LOOP`,
    `    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', s.nspname, ${roleLit});`,
    `    EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA %I TO %I', s.nspname, ${roleLit});`,
    "  END LOOP;",
    "  FOR o IN SELECT rolname FROM pg_roles WHERE oid IN (",
    "      SELECT datdba FROM pg_database WHERE datname = current_database()",
    `      UNION SELECT nspowner FROM pg_namespace WHERE ${NON_SYSTEM_SCHEMA}`,
    "      UNION SELECT c.relowner FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace",
    `        WHERE n.${NON_SYSTEM_SCHEMA} AND c.relkind IN ${TABLE_KINDS}`,
    `      ${appRoles}`,
    `    ) AND rolname <> ${roleLit}`,
    "  LOOP",
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT SELECT ON TABLES TO %I', o.rolname, ${roleLit});`,
    `    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT USAGE ON SCHEMAS TO %I', o.rolname, ${roleLit});`,
    "  END LOOP;",
    "END",
  ].join("\n");
  const verify = [
    "DECLARE role_oid oid; bad text;",
    "BEGIN",
    `  SELECT oid INTO role_oid FROM pg_roles WHERE rolname = ${roleLit};`,
    "  IF EXISTS (SELECT 1 FROM pg_roles WHERE oid = role_oid AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)) THEN",
    `    RAISE EXCEPTION 'role % is privileged', ${roleLit};`,
    "  END IF;",
    "  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = role_oid) THEN",
    `    RAISE EXCEPTION 'role % is a member of another role', ${roleLit};`,
    "  END IF;",
    "  IF has_database_privilege(role_oid, current_database(), 'CREATE') THEN",
    `    RAISE EXCEPTION 'role % could create schemas in %', ${roleLit}, current_database();`,
    "  END IF;",
    `  SELECT string_agg(nspname, ', ') INTO bad FROM pg_namespace WHERE ${NON_SYSTEM_SCHEMA} AND has_schema_privilege(role_oid, oid, 'CREATE');`,
    "  IF bad IS NOT NULL THEN",
    `    RAISE EXCEPTION 'role % could create objects in schema %; revoke CREATE from PUBLIC there first', ${roleLit}, left(bad, 300);`,
    "  END IF;",
    "  SELECT string_agg(format('%I.%I', n.nspname, c.relname), ', ') INTO bad FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace",
    `    WHERE n.${NON_SYSTEM_SCHEMA} AND c.relkind IN ${TABLE_KINDS}`,
    "    AND has_table_privilege(role_oid, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER');",
    "  IF bad IS NOT NULL THEN",
    `    RAISE EXCEPTION 'role % could write table %; revoke the privilege from PUBLIC first', ${roleLit}, left(bad, 300);`,
    "  END IF;",
    "END",
  ].join("\n");
  return { grants, verify };
}

/**
 * The role-level settings every login the DB client holds sessions with
 * gets, so a connection an exec bridge or a crashed app left open cannot
 * hold a backend forever: an open transaction ends after 10 minutes idle
 * (the DB client rolls back after 5), a session after 30 (it closes after
 * 15). `idle_session_timeout` exists from Postgres 14; older servers keep
 * only the transaction bound. A login can lift its own settings; the DB
 * client never does.
 */
export const PG_DB_CLIENT_IDLE = {
  idleInTransaction: "10min",
  idleSession: "30min",
} as const;

/** The DO body that sets PG_DB_CLIENT_IDLE on the role `roleLit` names. */
export function pgIdleSettingsBlock(roleLit: string): string {
  return [
    "BEGIN",
    `  EXECUTE format('ALTER ROLE %I SET idle_in_transaction_session_timeout = %L', ${roleLit}, ${pgQuoteLiteral(PG_DB_CLIENT_IDLE.idleInTransaction)});`,
    "  IF current_setting('server_version_num')::int >= 140000 THEN",
    `    EXECUTE format('ALTER ROLE %I SET idle_session_timeout = %L', ${roleLit}, ${pgQuoteLiteral(PG_DB_CLIENT_IDLE.idleSession)});`,
    "  END IF;",
    "END",
  ].join("\n");
}

/**
 * Gives the existing read-only role its rights in one more database of the
 * environment (the DB client opens it read-only): CONNECT, then the same
 * grants, default privileges and refusals as pgEnableAssistantDbSql, run as
 * postgres connected to `database` in one transaction. The role must exist
 * and carry this environment's marker (else LOGIN_MISSING / refused); it is
 * never created here. `passwordVerifier` sets its password (a container
 * role has none until the DB client needs one: it logs in over TCP).
 * `appRoles`: the binding's role and the DB client's full login, whose new
 * tables stay readable.
 */
export function pgGrantAssistantDbSql(input: {
  database: string;
  role: string;
  environmentId: string;
  appRoles: string[];
  passwordVerifier?: string;
}): string {
  if (!UUID.test(input.environmentId)) {
    throw new Error("environmentId must be a uuid");
  }
  const verifier = input.passwordVerifier;
  if (verifier !== undefined && !SCRAM_VERIFIER.test(verifier)) {
    throw new Error("passwordVerifier must be a SCRAM-SHA-256 verifier");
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
  const { grants, verify } = pgReadGrantBlocks(input);
  return [
    SEARCH_PATH,
    `DO ${pgQuoteLiteral(guard)};`,
    ...(verifier === undefined
      ? []
      : [`ALTER ROLE ${role} PASSWORD ${pgQuoteLiteral(verifier)};`]),
    `DO ${pgQuoteLiteral(pgIdleSettingsBlock(roleLit))};`,
    `GRANT CONNECT ON DATABASE ${db} TO ${role};`,
    `DO ${pgQuoteLiteral(grants)};`,
    `DO ${pgQuoteLiteral(verify)};`,
    "",
  ].join("\n");
}

// conninfo `dbname='…'` (\ and ' escaped) as base64 without line breaks: a
// database name reaches neither the shell nor psql's option parser as is.
const PG_CONNINFO_BASE64 = [
  "translate(encode(convert_to(",
  `    'dbname=''' || replace(replace(d.datname, '\\', '\\\\'), '''', '\\''') || '''',`,
  "    'UTF8'), 'base64'), E'\\n', '')",
].join("\n");

/**
 * Drops a role Menara made for the environment from the whole cluster, as
 * postgres: one shell pipeline on the database host. Postgres keeps a role's
 * privileges, default privileges and owned objects per database, and DROP
 * ROLE refuses while any database holds one, so:
 *   1. in `postgres`: refuse a role without this environment's marker, stop
 *      its logins (NOLOGIN, end its sessions) and list the databases that
 *      hold anything of it (pg_shdepend);
 *   2. in each of them: with `reassignOwned`, its objects go to the
 *      database's owner (tables the DB client's full login made stay); then
 *      DROP OWNED revokes its privileges and default privileges (and drops
 *      what it still owns: nothing, after reassigning);
 *   3. in `postgres`: the same there, then DROP ROLE.
 * A role that is already gone is fine. A previous copy a restore kept
 * (D__previous) is covered like any database.
 */
export function pgDropRolePipeline(input: {
  role: string;
  environmentId: string;
  reassignOwned: boolean;
}): string {
  if (!UUID.test(input.environmentId)) {
    throw new Error("environmentId must be a uuid");
  }
  const roleLit = pgQuoteLiteral(input.role);
  const refuse = [
    `  IF ${pgIsNotMarked("shobj_description(role_oid, 'pg_authid')", input.environmentId)} THEN`,
    `    RAISE EXCEPTION 'role % was not created by Menara for this environment', ${roleLit};`,
    "  END IF;",
  ];
  const stop = [
    "DECLARE role_oid oid;",
    "BEGIN",
    `  SELECT oid INTO role_oid FROM pg_roles WHERE rolname = ${roleLit};`,
    "  IF role_oid IS NULL THEN RETURN; END IF;",
    ...refuse,
    `  EXECUTE format('ALTER ROLE %I NOLOGIN', ${roleLit});`,
    "  PERFORM pg_terminate_backend(pid) FROM pg_stat_activity WHERE usesysid = role_oid;",
    "END",
  ].join("\n");
  const list = [
    `SELECT ${PG_CONNINFO_BASE64}`,
    "  FROM pg_database d",
    "  WHERE d.datallowconn AND d.datname <> 'postgres' AND d.oid IN (",
    "    SELECT s.dbid FROM pg_shdepend s JOIN pg_roles r ON r.oid = s.refobjid",
    `    WHERE s.refclassid = 'pg_authid'::regclass AND r.rolname = ${roleLit})`,
    "  ORDER BY d.datname;",
  ].join("\n");
  const cleanup = (dropRole: boolean) => pgDropOwnedSql({ ...input, dropRole });
  const prepare = [SEARCH_PATH, `DO ${pgQuoteLiteral(stop)};`, list, ""].join(
    "\n"
  );
  const psql = "psql -X -q -v ON_ERROR_STOP=on -U postgres";
  return [
    `list=$(printf '%s\\n' ${shq(prepare)} | ${psql} -At -d postgres) || exit 1`,
    `for b in $list; do c=$(printf '%s' "$b" | base64 -d) || exit 1; printf '%s\\n' ${shq(cleanup(false))} | ${psql} -1 -d "$c" || exit 1; done`,
    `printf '%s\\n' ${shq(cleanup(true))} | ${psql} -1 -d postgres`,
  ].join("; ");
}

/**
 * In the connected database: refuses a role without this environment's
 * marker; with `reassignOwned`, gives what it owns to the database's owner;
 * revokes its privileges and default privileges there and on shared
 * objects (DROP OWNED; it drops what the role still owns); with `dropRole`,
 * drops the role (which Postgres refuses while another database still
 * holds anything of it: see pgDropRolePipeline). A role already gone is
 * fine.
 */
export function pgDropOwnedSql(input: {
  role: string;
  environmentId: string;
  reassignOwned: boolean;
  dropRole: boolean;
}): string {
  if (!UUID.test(input.environmentId)) {
    throw new Error("environmentId must be a uuid");
  }
  const roleLit = pgQuoteLiteral(input.role);
  const drop = [
    "DECLARE role_oid oid; owner name;",
    "BEGIN",
    `  SELECT oid INTO role_oid FROM pg_roles WHERE rolname = ${roleLit};`,
    "  IF role_oid IS NULL THEN RETURN; END IF;",
    `  IF ${pgIsNotMarked("shobj_description(role_oid, 'pg_authid')", input.environmentId)} THEN`,
    `    RAISE EXCEPTION 'role % was not created by Menara for this environment', ${roleLit};`,
    "  END IF;",
    ...(input.reassignOwned
      ? [
          "  SELECT r.rolname INTO owner FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba",
          "    WHERE d.datname = current_database();",
          `  EXECUTE format('REASSIGN OWNED BY %I TO %I', ${roleLit}, owner);`,
        ]
      : []),
    `  EXECUTE format('DROP OWNED BY %I', ${roleLit});`,
    ...(input.dropRole
      ? [`  EXECUTE format('DROP ROLE %I', ${roleLit});`]
      : []),
    "END",
  ].join("\n");
  return [SEARCH_PATH, `DO ${pgQuoteLiteral(drop)};`, ""].join("\n");
}

/**
 * Drops the read-only role in the connected database (pgDropOwnedSql: its
 * privileges first, then the role); the last step of
 * pgDisableAssistantDbPipeline.
 */
export function pgDisableAssistantDbSql(input: {
  role: string;
  environmentId: string;
}): string {
  return pgDropOwnedSql({ ...input, reassignOwned: false, dropRole: true });
}

/**
 * Renames the read-only role `from` to `to` (`menara remark`: a role named
 * under the previous product name), as postgres in one transaction. Only a
 * role carrying this environment's marker is renamed; a rerun after the
 * rename (only `to` exists, marked) does nothing; `to` existing next to
 * `from` is refused. The role keeps its grants, settings and comment; a
 * SCRAM verifier survives, an MD5 password is cleared by Postgres (the
 * caller sets the password again through enableAssistantDbLogin).
 */
export function pgRenameAssistantDbSql(input: {
  from: string;
  to: string;
  environmentId: string;
}): string {
  if (!UUID.test(input.environmentId)) {
    throw new Error("environmentId must be a uuid");
  }
  const fromLit = pgQuoteLiteral(input.from);
  const toLit = pgQuoteLiteral(input.to);
  const marked = (oid: string) =>
    pgIsNotMarked(
      `shobj_description(${oid}, 'pg_authid')`,
      input.environmentId
    );
  const rename = [
    "DECLARE old_oid oid; new_oid oid;",
    "BEGIN",
    `  SELECT oid INTO old_oid FROM pg_roles WHERE rolname = ${fromLit};`,
    `  SELECT oid INTO new_oid FROM pg_roles WHERE rolname = ${toLit};`,
    "  IF old_oid IS NULL AND new_oid IS NOT NULL THEN",
    `    IF ${marked("new_oid")} THEN`,
    `      RAISE EXCEPTION '${LOGIN_EXISTS}: role % already exists', ${toLit};`,
    "    END IF;",
    "    RETURN;",
    "  END IF;",
    "  IF old_oid IS NULL THEN",
    `    RAISE EXCEPTION '${LOGIN_MISSING}: role % not found', ${fromLit};`,
    "  END IF;",
    "  IF new_oid IS NOT NULL THEN",
    `    RAISE EXCEPTION '${LOGIN_EXISTS}: role % already exists', ${toLit};`,
    "  END IF;",
    `  IF ${marked("old_oid")} THEN`,
    `    RAISE EXCEPTION 'role % was not created by Menara for this environment', ${fromLit};`,
    "  END IF;",
    `  EXECUTE format('ALTER ROLE %I RENAME TO %I', ${fromLit}, ${toLit});`,
    "END",
  ].join("\n");
  return [SEARCH_PATH, `DO ${pgQuoteLiteral(rename)};`, ""].join("\n");
}

const PSQL_ADMIN = "psql -X -q -1 -v ON_ERROR_STOP=on -U postgres";

/**
 * The inner shell command that runs pgEnableAssistantDbSql as postgres in the
 * environment's database, the SQL in the command (container/shared Postgres:
 * it carries no secret, so no verifier is accepted here).
 */
export function pgEnableAssistantDbPipeline(
  input: Omit<Parameters<typeof pgEnableAssistantDbSql>[0], "passwordVerifier">
): string {
  const sql = pgEnableAssistantDbSql(input);
  return `printf '%s\\n' ${shq(sql)} | ${pgAssistantDbAdminPsql(input.database)}`;
}

/**
 * psql as postgres in `database`, one transaction, reading its script from
 * stdin: how systemd Postgres gets pgEnableAssistantDbSql with a verifier.
 */
export function pgAssistantDbAdminPsql(database: string): string {
  return `${PSQL_ADMIN} -d ${shq(database)}`;
}

/**
 * Logs in as the role the way the query path will: over the local socket
 * (container), or with `tcp` over 127.0.0.1 with its password, which the
 * shell reads from the first stdin line into PGPASSWORD (never argv). Feed
 * it `${password}\n` and run it as the SSH user (no runAsUser).
 */
export function pgAssistantDbCheckCommand(
  role: string,
  database: string,
  opts: { tcp?: boolean } = {}
) {
  if (opts.tcp) {
    return `IFS= read -r PGPASSWORD; export PGPASSWORD; psql -X -q -v ON_ERROR_STOP=on -h 127.0.0.1 -U ${shq(role)} -d ${shq(database)} -Atc 'select 1'`;
  }
  return `psql -X -q -v ON_ERROR_STOP=on -U ${shq(role)} -d ${shq(database)} -Atc 'select 1'`;
}

/**
 * The inner shell command that drops the read-only role from every database
 * of the cluster that holds a grant of it (the environment's own, those the
 * DB client opened read-only, a restore's previous copies), then the role
 * (pgDropRolePipeline; it owns nothing to keep).
 */
export function pgDisableAssistantDbPipeline(input: {
  role: string;
  environmentId: string;
}): string {
  return pgDropRolePipeline({ ...input, reassignOwned: false });
}

// --- SQL Server ----------------------------------------------------------------

// Values reach T-SQL only as N'…' literals in DECLAREs; identifiers and the
// password are bracketed/quoted by QUOTENAME at run time.
function mssqlDeclares(values: {
  database: string;
  login: string;
  password?: string;
}): string[] {
  return [
    "SET NOCOUNT ON;",
    "SET XACT_ABORT ON;",
    `DECLARE @db sysname = N'${sqlQuoteString(values.database)}';`,
    `DECLARE @login sysname = N'${sqlQuoteString(values.login)}';`,
    ...(values.password === undefined
      ? []
      : [`DECLARE @pw nvarchar(128) = N'${sqlQuoteString(values.password)}';`]),
    "DECLARE @sql nvarchar(max);",
  ];
}

/**
 * Creates (or re-passwords) the login and its user in `database`, member of
 * db_datareader only. Refuses an existing login that holds a server role or
 * any server permission besides CONNECT SQL, and a database user that
 * belongs to another login or holds anything besides db_datareader.
 */
export function mssqlEnableAssistantDbSql(input: {
  database: string;
  login: string;
  password: string;
  adopt: boolean;
  /**
   * The previous copies a restore keeps on this server (D__previous): the
   * restore removes the login's user from them, and they are never queried,
   * so a user left in one does not refuse the login.
   */
  previousCopies?: string[];
  /**
   * The environment's other databases the DB client gave this login read
   * rights on (db_client_grants): its users there are the environment's
   * own, not a reach into another database.
   */
  grantedDatabases?: string[];
}): string {
  const skipped = [
    ...(input.previousCopies ?? []),
    ...(input.grantedDatabases ?? []),
  ];
  const skipCopies =
    skipped.length > 0
      ? ` AND name NOT IN (${skipped
          .map((name) => `N'${sqlQuoteString(name)}'`)
          .join(", ")})`
      : "";
  // Runs inside the database (sp_executesql after USE), @login a parameter.
  const inDatabase = [
    "DECLARE @q nvarchar(max);",
    "IF @adopt = 0 AND DATABASE_PRINCIPAL_ID(@login) IS NOT NULL",
    `  THROW 50000, N'${LOGIN_EXISTS}: a database user with that name exists', 1;`,
    "IF DATABASE_PRINCIPAL_ID(@login) IS NULL",
    "BEGIN",
    "  SET @q = N'CREATE USER ' + QUOTENAME(@login) + N' FOR LOGIN ' + QUOTENAME(@login);",
    "  EXEC (@q);",
    "END",
    "ELSE IF EXISTS (SELECT 1 FROM sys.database_principals WHERE name = @login AND (sid IS NULL OR sid <> SUSER_SID(@login)))",
    "  THROW 50000, N'a database user with that name belongs to another login', 1;",
    "IF EXISTS (SELECT 1 FROM sys.database_role_members rm JOIN sys.database_principals r ON r.principal_id = rm.role_principal_id",
    "  WHERE rm.member_principal_id = DATABASE_PRINCIPAL_ID(@login) AND r.name <> N'db_datareader')",
    "  THROW 50000, N'the database user holds roles besides db_datareader', 1;",
    "IF EXISTS (SELECT 1 FROM sys.database_permissions WHERE grantee_principal_id = DATABASE_PRINCIPAL_ID(@login)",
    "  AND permission_name <> N'CONNECT' AND state IN ('G', 'W'))",
    "  THROW 50000, N'the database user holds permissions besides CONNECT', 1;",
    "SET @q = N'ALTER ROLE db_datareader ADD MEMBER ' + QUOTENAME(@login);",
    "EXEC (@q);",
  ].join("\n");
  return [
    ...mssqlDeclares(input),
    `DECLARE @adopt bit = ${input.adopt ? 1 : 0};`,
    "IF DB_ID(@db) IS NULL THROW 50000, N'database not found', 1;",
    // A login the environment doesn't record as its own is never taken over.
    "IF @adopt = 0 AND SUSER_ID(@login) IS NOT NULL",
    `  THROW 50000, N'${LOGIN_EXISTS}: a login with that name exists', 1;`,
    // A database user of that name: refused now, before any change (a
    // foreign one always, any one unless adopting).
    "DECLARE @users int, @foreign int;",
    "SET @sql = N'SELECT @users = COUNT(*), @foreign = COUNT(CASE WHEN sid IS NULL OR sid <> SUSER_SID(@login) THEN 1 END) FROM '",
    "  + QUOTENAME(@db) + N'.sys.database_principals WHERE name = @login';",
    "EXEC sp_executesql @sql, N'@login sysname, @users int OUTPUT, @foreign int OUTPUT', @login = @login, @users = @users OUTPUT, @foreign = @foreign OUTPUT;",
    "IF @foreign > 0 OR (@adopt = 0 AND @users > 0)",
    `  THROW 50000, N'${LOGIN_EXISTS}: a database user with that name exists', 1;`,
    // An existing login must not reach any other database (three-part
    // names would let a SELECT read it): no user for its SID elsewhere.
    "IF SUSER_ID(@login) IS NOT NULL",
    "BEGIN",
    "  DECLARE @sid varbinary(85) = SUSER_SID(@login);",
    "  DECLARE @other sysname, @n int, @found nvarchar(max) = N'', @q nvarchar(max);",
    "  DECLARE dbs CURSOR LOCAL FAST_FORWARD FOR",
    // Online databases only: one offline or restoring can't be read here
    // (accepted; it can't be queried either until it comes back).
    `    SELECT name FROM sys.databases WHERE name <> @db AND state = 0${skipCopies};`,
    "  OPEN dbs;",
    "  FETCH NEXT FROM dbs INTO @other;",
    "  WHILE @@FETCH_STATUS = 0",
    "  BEGIN",
    "    SET @q = N'SELECT @n = COUNT(*) FROM ' + QUOTENAME(@other) + N'.sys.database_principals WHERE sid = @sid';",
    "    EXEC sp_executesql @q, N'@sid varbinary(85), @n int OUTPUT', @sid = @sid, @n = @n OUTPUT;",
    "    IF @n > 0 SET @found = @found + QUOTENAME(@other) + N' ';",
    "    FETCH NEXT FROM dbs INTO @other;",
    "  END",
    "  CLOSE dbs;",
    "  DEALLOCATE dbs;",
    "  IF @found <> N''",
    "  BEGIN",
    `    DECLARE @mapped nvarchar(2048) = N'${LOGIN_MAPPED}: ' + @found;`,
    "    THROW 50000, @mapped, 1;",
    "  END",
    "END",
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
    `SET @sql = N'USE ' + QUOTENAME(@db) + N';' + NCHAR(10) + N'${sqlQuoteString(inDatabase)}';`,
    "EXEC sp_executesql @sql, N'@login sysname, @adopt bit', @login = @login, @adopt = @adopt;",
    "",
  ].join("\n");
}

/**
 * Drops the database user mapped to the login (by its SID) from `database`,
 * when both exist: after a restore's swap, from the previous copy, where the
 * live database's user went along. The login and its user in the live
 * database stay.
 */
export function mssqlDropAssistantDbUserSql(input: {
  database: string;
  login: string;
}): string {
  const inDatabase = [
    "DECLARE @user sysname, @q nvarchar(max);",
    "SELECT @user = name FROM sys.database_principals WHERE sid = SUSER_SID(@login);",
    "IF @user IS NOT NULL",
    "BEGIN",
    "  SET @q = N'DROP USER ' + QUOTENAME(@user);",
    "  EXEC (@q);",
    "END",
  ].join("\n");
  return [
    ...mssqlDeclares(input),
    "IF DB_ID(@db) IS NOT NULL AND SUSER_SID(@login) IS NOT NULL",
    "BEGIN",
    `  SET @sql = N'USE ' + QUOTENAME(@db) + N';' + NCHAR(10) + N'${sqlQuoteString(inDatabase)}';`,
    "  EXEC sp_executesql @sql, N'@login sysname', @login = @login;",
    "END",
    "",
  ].join("\n");
}

/**
 * Drops, from `database`, the users carrying one of Menara's login prefixes
 * whose SID matches no login on this server: after a restore, the source
 * server's (or an earlier off/on's) users came along. Schemas they own go to
 * dbo first, so the user can go and the objects stay. Users of an existing
 * login, Menara's or not, are left alone. Idempotent.
 */
export function mssqlDropOrphanedMenaraUsersSql(input: {
  database: string;
}): string {
  const inDatabase = [
    "DECLARE @user sysname, @q nvarchar(max);",
    "DECLARE orphans CURSOR LOCAL FAST_FORWARD FOR",
    "  SELECT dp.name FROM sys.database_principals dp",
    "  WHERE dp.type = 'S' AND dp.authentication_type = 1",
    `    AND ${mssqlMenaraName("dp.name")}`,
    "    AND NOT EXISTS (SELECT 1 FROM sys.server_principals sp WHERE sp.sid = dp.sid);",
    "OPEN orphans;",
    "FETCH NEXT FROM orphans INTO @user;",
    "WHILE @@FETCH_STATUS = 0",
    "BEGIN",
    "  SET @q = N'';",
    "  SELECT @q = @q + N'ALTER AUTHORIZATION ON SCHEMA::' + QUOTENAME(s.name) + N' TO dbo;'",
    "    FROM sys.schemas s WHERE s.principal_id = DATABASE_PRINCIPAL_ID(@user);",
    "  IF @q <> N'' EXEC (@q);",
    "  SET @q = N'DROP USER ' + QUOTENAME(@user);",
    "  EXEC (@q);",
    "  FETCH NEXT FROM orphans INTO @user;",
    "END",
    "CLOSE orphans;",
    "DEALLOCATE orphans;",
  ].join("\n");
  return [
    "SET NOCOUNT ON;",
    "SET XACT_ABORT ON;",
    `DECLARE @db sysname = N'${sqlQuoteString(input.database)}';`,
    "DECLARE @sql nvarchar(max);",
    "IF DB_ID(@db) IS NULL THROW 50000, N'database not found', 1;",
    `SET @sql = N'USE ' + QUOTENAME(@db) + N';' + NCHAR(10) + N'${sqlQuoteString(inDatabase)}';`,
    "EXEC sp_executesql @sql;",
    "",
  ].join("\n");
}

/**
 * Drops a login Menara made from the whole server: its user in every online
 * user database (found by the login's SID, whatever the user's name; schemas
 * it owns go to dbo first, so the user can go and their objects stay), then
 * its sessions, then the login. A login that is already gone is fine.
 * Users in an offline database are left behind as orphans (no login).
 */
export function mssqlDropLoginSql(input: { login: string }): string {
  const inDatabase = [
    "DECLARE @user sysname, @q nvarchar(max) = N'';",
    "SELECT @user = name FROM sys.database_principals WHERE sid = @sid AND name <> N'dbo';",
    "IF @user IS NOT NULL",
    "BEGIN",
    "  SELECT @q = @q + N'ALTER AUTHORIZATION ON SCHEMA::' + QUOTENAME(s.name) + N' TO dbo;'",
    "    FROM sys.schemas s WHERE s.principal_id = DATABASE_PRINCIPAL_ID(@user);",
    "  IF @q <> N'' EXEC (@q);",
    "  SET @q = N'DROP USER ' + QUOTENAME(@user);",
    "  EXEC (@q);",
    "END",
  ].join("\n");
  return [
    "SET NOCOUNT ON;",
    "SET XACT_ABORT ON;",
    `DECLARE @login sysname = N'${sqlQuoteString(input.login)}';`,
    "DECLARE @sql nvarchar(max), @sid varbinary(85) = SUSER_SID(@login), @db sysname;",
    "IF @sid IS NOT NULL",
    "BEGIN",
    "  DECLARE dbs CURSOR LOCAL FAST_FORWARD FOR",
    "    SELECT name FROM sys.databases WHERE database_id > 4 AND state = 0;",
    "  OPEN dbs;",
    "  FETCH NEXT FROM dbs INTO @db;",
    "  WHILE @@FETCH_STATUS = 0",
    "  BEGIN",
    `    SET @sql = N'USE ' + QUOTENAME(@db) + N';' + NCHAR(10) + N'${sqlQuoteString(inDatabase)}';`,
    "    EXEC sp_executesql @sql, N'@sid varbinary(85)', @sid = @sid;",
    "    FETCH NEXT FROM dbs INTO @db;",
    "  END",
    "  CLOSE dbs;",
    "  DEALLOCATE dbs;",
    "  SET @sql = N'';",
    "  SELECT @sql = @sql + N'KILL ' + CAST(session_id AS nvarchar(10)) + N';' FROM sys.dm_exec_sessions WHERE login_name = @login;",
    "  EXEC (@sql);",
    "  SET @sql = N'DROP LOGIN ' + QUOTENAME(@login);",
    "  EXEC (@sql);",
    "END",
    "",
  ].join("\n");
}

/** Drops the read-only login with its users in every database (mssqlDropLoginSql). */
export function mssqlDisableAssistantDbSql(input: { login: string }): string {
  return mssqlDropLoginSql(input);
}

/**
 * Gives an existing login (Menara's own) a user in `database`, member of
 * `role`: db_datareader for the read-only login, db_datawriter (with
 * db_datareader) for the DB client's data login — both refused when their
 * user there holds any other role or a permission besides CONNECT —,
 * db_owner for the DB client's
 * full login (refused, before any change, in a TRUSTWORTHY database whose
 * owner is a sysadmin: a db_owner there can act as that owner on the whole
 * server). The user is found by the login's SID, so one a remark renamed is
 * reused; a new one is named after the login, default schema dbo. A user of
 * that name whose SID matches no login (restored from another server, or
 * left by an earlier off/on) or another of Menara's own logins is remapped
 * to this login (`ALTER USER … WITH LOGIN`) before the role checks, all in
 * one transaction, so a refused check leaves no remap; one that belongs to
 * any other existing login is refused. Idempotent.
 */
export function mssqlGrantDatabaseSql(input: {
  database: string;
  login: string;
  role: "db_datareader" | "db_datawriter" | "db_owner";
}): string {
  // The read-only and data logins hold exactly these roles, nothing else.
  const fixedRoles =
    input.role === "db_datareader"
      ? ["db_datareader"]
      : input.role === "db_datawriter"
        ? ["db_datareader", "db_datawriter"]
        : null;
  const inDatabase = [
    "DECLARE @q nvarchar(max), @user sysname, @m nvarchar(2048);",
    "SELECT @user = name FROM sys.database_principals WHERE sid = SUSER_SID(@login);",
    "IF @user = N'dbo' THROW 50000, N'the login owns this database', 1;",
    "IF @user IS NULL",
    "BEGIN",
    // A user of the login's name but another SID: a restored copy's (its
    // login lives on the source server, or an earlier off/on made a new
    // SID). An orphan, or one mapped to another of Menara's own logins, is
    // remapped to this login; one of another existing login, a user without
    // a login or a contained user stays refused.
    "  DECLARE @named varbinary(85), @owner sysname;",
    "  SELECT @named = sid FROM sys.database_principals WHERE name = @login AND type = 'S' AND authentication_type = 1;",
    "  IF @named IS NOT NULL SELECT @owner = name FROM sys.server_principals WHERE sid = @named;",
    "  IF DATABASE_PRINCIPAL_ID(@login) IS NOT NULL",
    `    AND (@named IS NULL OR (@owner IS NOT NULL AND NOT ${mssqlMenaraName("@owner")}))`,
    `    THROW 50000, N'${LOGIN_EXISTS}: a database user with that name belongs to another login', 1;`,
    "  IF @named IS NOT NULL",
    "    SET @q = N'ALTER USER ' + QUOTENAME(@login) + N' WITH LOGIN = ' + QUOTENAME(@login);",
    "  ELSE",
    "    SET @q = N'CREATE USER ' + QUOTENAME(@login) + N' FOR LOGIN ' + QUOTENAME(@login) + N' WITH DEFAULT_SCHEMA = dbo';",
    "  EXEC (@q);",
    "  SET @user = @login;",
    "END",
    ...(fixedRoles
      ? [
          "IF EXISTS (SELECT 1 FROM sys.database_role_members rm JOIN sys.database_principals r ON r.principal_id = rm.role_principal_id",
          `  WHERE rm.member_principal_id = DATABASE_PRINCIPAL_ID(@user) AND r.name NOT IN (${fixedRoles.map((r) => `N'${r}'`).join(", ")}))`,
          `  THROW 50000, N'the database user holds roles besides ${fixedRoles.join(" and ")}', 1;`,
          "IF EXISTS (SELECT 1 FROM sys.database_permissions WHERE grantee_principal_id = DATABASE_PRINCIPAL_ID(@user)",
          "  AND permission_name <> N'CONNECT' AND state IN ('G', 'W'))",
          "  THROW 50000, N'the database user holds permissions besides CONNECT', 1;",
        ]
      : []),
    ...(fixedRoles ?? [input.role]).flatMap((role) => [
      `SET @q = N'ALTER ROLE ${role} ADD MEMBER ' + QUOTENAME(@user);`,
      "EXEC (@q);",
    ]),
  ].join("\n");
  return [
    "SET NOCOUNT ON;",
    "SET XACT_ABORT ON;",
    `DECLARE @db sysname = N'${sqlQuoteString(input.database)}';`,
    `DECLARE @login sysname = N'${sqlQuoteString(input.login)}';`,
    "DECLARE @sql nvarchar(max);",
    "IF DB_ID(@db) IS NULL THROW 50000, N'database not found', 1;",
    `IF SUSER_SID(@login) IS NULL THROW 50000, N'${LOGIN_MISSING}: login not found', 1;`,
    ...(fixedRoles
      ? []
      : [
          "IF EXISTS (SELECT 1 FROM sys.databases WHERE name = @db AND is_trustworthy_on = 1",
          "  AND (owner_sid = 0x01 OR IS_SRVROLEMEMBER(N'sysadmin', SUSER_SNAME(owner_sid)) = 1))",
          `  THROW 50000, N'${DATABASE_TRUSTWORTHY}: the database is TRUSTWORTHY and owned by a sysadmin', 1;`,
        ]),
    `SET @sql = N'USE ' + QUOTENAME(@db) + N';' + NCHAR(10) + N'${sqlQuoteString(inDatabase)}';`,
    // One transaction: a refusal after a remap or a new user (a role or
    // permission check) undoes them (XACT_ABORT rolls back on THROW).
    "BEGIN TRANSACTION;",
    "EXEC sp_executesql @sql, N'@login sysname', @login = @login;",
    "COMMIT TRANSACTION;",
    "",
  ].join("\n");
}

/**
 * Renames the login `from` to `to` and its user in `database` (`menara
 * remark`). Each rename runs only while the old name exists and the new one
 * does not, so a rerun finishes what an earlier one began; both names
 * existing, or neither, is refused. The password and the user's role
 * membership stay.
 */
export function mssqlRenameAssistantDbSql(input: {
  database: string;
  from: string;
  to: string;
}): string {
  const inDatabase = [
    "DECLARE @q nvarchar(max);",
    "IF DATABASE_PRINCIPAL_ID(@old) IS NOT NULL AND DATABASE_PRINCIPAL_ID(@new) IS NOT NULL",
    `  THROW 50000, N'${LOGIN_EXISTS}: database users with both names exist', 1;`,
    "IF DATABASE_PRINCIPAL_ID(@old) IS NOT NULL",
    "BEGIN",
    "  SET @q = N'ALTER USER ' + QUOTENAME(@old) + N' WITH NAME = ' + QUOTENAME(@new);",
    "  EXEC (@q);",
    "END",
  ].join("\n");
  return [
    "SET NOCOUNT ON;",
    "SET XACT_ABORT ON;",
    `DECLARE @db sysname = N'${sqlQuoteString(input.database)}';`,
    `DECLARE @old sysname = N'${sqlQuoteString(input.from)}';`,
    `DECLARE @new sysname = N'${sqlQuoteString(input.to)}';`,
    "DECLARE @sql nvarchar(max);",
    "IF DB_ID(@db) IS NULL THROW 50000, N'database not found', 1;",
    "IF SUSER_ID(@old) IS NOT NULL AND SUSER_ID(@new) IS NOT NULL",
    `  THROW 50000, N'${LOGIN_EXISTS}: a login with the new name exists', 1;`,
    "IF SUSER_ID(@old) IS NULL AND SUSER_ID(@new) IS NULL",
    `  THROW 50000, N'${LOGIN_MISSING}: login not found', 1;`,
    "IF SUSER_ID(@old) IS NOT NULL",
    "BEGIN",
    "  SET @sql = N'ALTER LOGIN ' + QUOTENAME(@old) + N' WITH NAME = ' + QUOTENAME(@new);",
    "  EXEC (@sql);",
    "END",
    `SET @sql = N'USE ' + QUOTENAME(@db) + N';' + NCHAR(10) + N'${sqlQuoteString(inDatabase)}';`,
    "EXEC sp_executesql @sql, N'@old sysname, @new sysname', @old = @old, @new = @new;",
    "",
  ].join("\n");
}

// --- MySQL / MariaDB -----------------------------------------------------------

// Generated names and passwords only: nothing a string literal must escape,
// whatever the server's NO_BACKSLASH_ESCAPES setting.
const MYSQL_SAFE = /^[A-Za-z0-9_]+$/;

/**
 * `'user'@'host'`: 127.0.0.1 is the Assistant's (it connects over the
 * container's loopback); `%` is for the DB client, whose tunnel reaches the
 * engine from the server's side of the container network.
 */
export function mysqlAccount(
  user: string,
  host: "127.0.0.1" | "%" = "127.0.0.1"
): string {
  if (!MYSQL_SAFE.test(user)) throw new Error("unexpected MySQL user name");
  return `'${user}'@'${host}'`;
}

/**
 * A database name as a GRANT target: `_` and `%` are wildcards there (even
 * backquoted), so they are escaped, else `kestrel_qa` would also match
 * `kestrelXqa`.
 */
export function mysqlGrantDatabase(database: string): string {
  return mysqlQuoteId(database.replace(/[\\_%]/g, (c) => `\\${c}`));
}

/**
 * Creates (or re-passwords) the user on 127.0.0.1 only (the query path
 * connects over the container's loopback), strips any privilege it holds,
 * then grants SELECT on `database` alone.
 */
export function mysqlEnableAssistantDbSql(input: {
  database: string;
  user: string;
  password: string;
  // The environment's own recorded user: refreshed. Otherwise a plain
  // CREATE USER, which fails if the user appeared since the probe.
  adopt: boolean;
}): string {
  const account = mysqlAccount(input.user);
  if (!MYSQL_SAFE.test(input.password)) {
    throw new Error("unexpected MySQL password characters");
  }
  const pw = `'${input.password}'`;
  return [
    ...(input.adopt
      ? [
          `CREATE USER IF NOT EXISTS ${account} IDENTIFIED BY ${pw} WITH MAX_USER_CONNECTIONS ${ASSISTANT_DB_CONNECTION_LIMIT};`,
          `ALTER USER ${account} IDENTIFIED BY ${pw} WITH MAX_USER_CONNECTIONS ${ASSISTANT_DB_CONNECTION_LIMIT};`,
        ]
      : [
          `CREATE USER ${account} IDENTIFIED BY ${pw} WITH MAX_USER_CONNECTIONS ${ASSISTANT_DB_CONNECTION_LIMIT};`,
        ]),
    `REVOKE ALL PRIVILEGES, GRANT OPTION FROM ${account};`,
    `GRANT SELECT ON ${mysqlGrantDatabase(input.database)}.* TO ${account};`,
  ].join("\n");
}

/** Counts the accounts of that user name on any host (`-N -B` output). */
export function mysqlAssistantDbProbeSql(user: string): string {
  mysqlAccount(user);
  return `SELECT COUNT(*) FROM mysql.user WHERE User = '${user}';`;
}

/** The accounts on 127.0.0.1 among `users` (`-N -B` output: one name a line). */
export function mysqlAssistantDbUsersSql(users: string[]): string {
  for (const u of users) mysqlAccount(u);
  return `SELECT User FROM mysql.user WHERE Host = '127.0.0.1' AND User IN (${users
    .map((u) => `'${u}'`)
    .join(", ")});`;
}

/**
 * Renames the account (its privileges move with it). The DB client's `%`
 * account of the old name goes: the next read-only open in the DB client
 * makes it again under the new name.
 */
export function mysqlRenameAssistantDbSql(input: {
  from: string;
  to: string;
}): string {
  return [
    `RENAME USER ${mysqlAccount(input.from)} TO ${mysqlAccount(input.to)};`,
    `DROP USER IF EXISTS ${mysqlAccount(input.from, "%")};`,
  ].join("\n");
}

/** Drops both accounts of the read-only user (the DB client's `%` one too). */
export function mysqlDisableAssistantDbSql(input: { user: string }): string {
  return `DROP USER IF EXISTS ${mysqlAccount(input.user)}, ${mysqlAccount(input.user, "%")};`;
}

/**
 * Gives the read-only user SELECT on one more database of the environment
 * (the DB client opens it read-only). The DB client connects through the
 * container network, not the loopback, so the user gets a `%` account too,
 * with the same password and the same rights. Run as the admin; the
 * password is generated (nothing to escape) and travels on stdin.
 */
export function mysqlGrantReadDatabaseSql(input: {
  database: string;
  user: string;
  password: string;
}): string {
  const local = mysqlAccount(input.user);
  const any = mysqlAccount(input.user, "%");
  if (!MYSQL_SAFE.test(input.password)) {
    throw new Error("unexpected MySQL password characters");
  }
  const pw = `'${input.password}'`;
  const target = `${mysqlGrantDatabase(input.database)}.*`;
  return [
    `CREATE USER IF NOT EXISTS ${any} IDENTIFIED BY ${pw} WITH MAX_USER_CONNECTIONS ${ASSISTANT_DB_CONNECTION_LIMIT};`,
    `ALTER USER ${any} IDENTIFIED BY ${pw} WITH MAX_USER_CONNECTIONS ${ASSISTANT_DB_CONNECTION_LIMIT};`,
    // Global level only (database rights stay); two statements: MariaDB
    // refuses ALL with GRANT OPTION outside the all-levels form.
    `REVOKE ALL PRIVILEGES ON *.* FROM ${any};`,
    `REVOKE GRANT OPTION ON *.* FROM ${any};`,
    `GRANT SELECT ON ${target} TO ${local};`,
    `GRANT SELECT ON ${target} TO ${any};`,
  ].join("\n");
}

// --- Runners -------------------------------------------------------------------

/** The decrypted db service fields provisioning reads. */
export type AssistantDbService = {
  serviceType: ServiceType;
  serviceName: string;
  dbType: DatabaseType | null;
  dbName: string | null;
  dbUser: string | null;
  // Decrypted admin password (mssql, mysql).
  dbPassword: string | null;
  dbKind: "shared" | "container" | "external" | null;
  // The shared binding's app role.
  dbRole: string | null;
  server: {
    id: string;
    host: string;
    username: string;
    password: string | null;
    auth: "password" | "key";
  };
};

const PROVISION_TIMEOUT_MS = 60_000;

type Ready = AssistantDbService & { dbType: DatabaseType; dbName: string };

function ready(service: AssistantDbService): Ready {
  const reason = assistantDbUnavailableReason({
    dbKind: service.dbKind,
    serviceType: service.serviceType,
    dbType: service.dbType,
    dbName: service.dbName,
    hasAdminPassword: Boolean(service.dbPassword),
  });
  if (reason)
    throw new Error(`Assistant database login unavailable: ${reason}`);
  return service as Ready;
}

async function run(
  creds: SshTarget,
  command: string,
  secrets: string[],
  stdin?: string
): Promise<string> {
  try {
    return await executeRemoteCommand(creds, command, {
      timeoutMs: PROVISION_TIMEOUT_MS,
      secrets,
      ...(stdin === undefined ? {} : { stdin }),
    });
  } catch (error) {
    // Carries no secret; teardown reports it as such.
    if (error instanceof HostKeyMismatchError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(redactSecrets(message, secrets));
  }
}

/** The refusal a script raised, else the error itself. */
function refusalOf(error: unknown, login: string): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes(LOGIN_MAPPED)) {
    return new AssistantDbLoginRefused("mapped", login);
  }
  // MySQL's plain CREATE USER on a user that appeared since the probe.
  if (
    message.includes(LOGIN_EXISTS) ||
    /ERROR 1396|Operation CREATE USER failed/.test(message)
  ) {
    return new AssistantDbLoginRefused("exists", login);
  }
  return error;
}

function secretsOf(service: AssistantDbService, password: string | null) {
  return [service.dbPassword, password, service.server.password].filter(
    (s): s is string => Boolean(s)
  );
}

/**
 * Creates or refreshes the environment's read-only login, then proves it can
 * log in the way the query path will (as the login, on the database host's
 * local socket or loopback). A login that can't log in is dropped again and
 * the error names the cause.
 *
 * `ownLogin` is the login the environment row records. Only that one is
 * refreshed (and keeps `password`, the stored one); any other existing
 * login, role or user of that name is refused with AssistantDbLoginRefused
 * before anything changes, as is a SQL Server login with a user in another
 * database. A first enable that fails halfway drops what it created.
 * Returns the login and, for mssql/mysql and systemd Postgres, its password
 * (container/shared Postgres: null). Refuses incomplete config or a missing
 * admin password before any SSH. Errors never carry a password.
 */
export async function enableAssistantDbLogin(
  input: AssistantDbService,
  opts: {
    environmentId: string;
    ownLogin: string | null;
    password: string | null;
    /** SQL Server: the restore's previous copies on the server (see mssqlEnableAssistantDbSql). */
    previousCopies?: string[];
    /** SQL Server: the databases the DB client granted the login (see mssqlEnableAssistantDbSql). */
    grantedDatabases?: string[];
  }
): Promise<{ login: string; password: string | null }> {
  const service = ready(input);
  const login = assistantDbLoginName(service.dbType, service.dbName);
  const adopt = opts.ownLogin === login;
  const creds = sshTarget(service.server);
  const dropAgain = () =>
    disableAssistantDbLogin(input, {
      environmentId: opts.environmentId,
      login,
    }).catch(() => {});
  // The environment's own login keeps its stored password; a new one, or
  // one recorded before it had a password, gets a fresh one.
  const storedOrNew = () =>
    (adopt ? opts.password : null) ?? generateAssistantDbPassword();
  if (service.dbType === "postgres" && service.serviceType === "systemd") {
    return enableSystemdPg(service, {
      environmentId: opts.environmentId,
      login,
      adopt,
      password: storedOrNew(),
      dropAgain,
    });
  }
  if (service.dbType === "postgres") {
    const pipeline = pgEnableAssistantDbPipeline({
      database: service.dbName,
      role: login,
      environmentId: opts.environmentId,
      appRoles: service.dbRole ? [service.dbRole] : [],
      adopt,
    });
    const secrets = secretsOf(service, null);
    // One transaction: a refusal or failure leaves nothing behind.
    try {
      await run(creds, pgShell(service, pipeline), secrets);
    } catch (error) {
      throw refusalOf(error, login);
    }
    try {
      await run(
        creds,
        pgShell(service, pgAssistantDbCheckCommand(login, service.dbName)),
        secrets
      );
    } catch (error) {
      // The environment's own login stays recorded; only a new one goes.
      if (!adopt) await dropAgain();
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Role ${login} cannot connect to ${service.dbName} over the database host's local socket; its pg_hba must trust local connections: ${message}`
      );
    }
    return { login, password: null };
  }

  const password = storedOrNew();
  const secrets = secretsOf(service, password);
  const admin = dbAdminUser(service.dbType, service.dbUser);
  const adminPassword = service.dbPassword as string;
  if (service.dbType === "mysql" && !adopt) {
    const count = await run(
      creds,
      mysqlStdinCommand(admin, service.serviceType, service.serviceName, [
        "-N",
        "-B",
      ]),
      secrets,
      `${adminPassword}\n${mysqlAssistantDbProbeSql(login)}\n`
    );
    if (count.trim() !== "0") {
      throw new AssistantDbLoginRefused("exists", login);
    }
  }
  try {
    if (service.dbType === "mssql") {
      const sql = mssqlEnableAssistantDbSql({
        database: service.dbName,
        login,
        password,
        adopt,
        previousCopies: opts.previousCopies,
        grantedDatabases: opts.grantedDatabases,
      });
      await run(
        creds,
        sqlcmdStdinCommand(admin, service.serviceType, service.serviceName),
        secrets,
        `${adminPassword}\n${sql}`
      );
    } else {
      const sql = mysqlEnableAssistantDbSql({
        database: service.dbName,
        user: login,
        password,
        adopt,
      });
      await run(
        creds,
        mysqlStdinCommand(admin, service.serviceType, service.serviceName),
        secrets,
        `${adminPassword}\n${sql}\n`
      );
    }
  } catch (error) {
    const refused = refusalOf(error, login);
    // A first enable may have created the login before failing; a refusal
    // changed nothing and must never drop someone else's login.
    if (!(refused instanceof AssistantDbLoginRefused) && !adopt) {
      await dropAgain();
    }
    throw refused;
  }
  try {
    const check =
      service.dbType === "mssql"
        ? sqlcmdStdinCommand(login, service.serviceType, service.serviceName, [
            "-d",
            service.dbName,
            "-Q",
            "SELECT 1",
          ])
        : mysqlStdinCommand(login, service.serviceType, service.serviceName, [
            "-e",
            "SELECT 1",
            service.dbName,
          ]);
    await run(creds, check, secrets, `${password}\n`);
  } catch (error) {
    if (!adopt) await dropAgain();
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Login ${login} cannot log in to ${service.dbName}: ${message}`
    );
  }
  return { login, password };
}

/**
 * Postgres run by systemd: the admin script runs as `postgres` on the socket
 * (peer), its SQL, which carries the role's SCRAM verifier, on stdin; then
 * the role logs in over 127.0.0.1 with its password on stdin, as the query
 * path will.
 */
async function enableSystemdPg(
  service: Ready,
  opts: {
    environmentId: string;
    login: string;
    adopt: boolean;
    password: string;
    dropAgain: () => Promise<void>;
  }
): Promise<{ login: string; password: string }> {
  const { login, adopt, password } = opts;
  const creds = sshTarget(service.server);
  const verifier = await scramSha256Verifier(password);
  const secrets = [...secretsOf(service, password), verifier];
  const sql = pgEnableAssistantDbSql({
    database: service.dbName,
    role: login,
    environmentId: opts.environmentId,
    appRoles: service.dbRole ? [service.dbRole] : [],
    adopt,
    passwordVerifier: verifier,
  });
  const admin = privilegedWithStdin(
    pgAssistantDbAdminPsql(service.dbName),
    service.server,
    { runAsUser: "postgres", stdin: sql }
  );
  // One transaction: a refusal or failure leaves nothing behind.
  try {
    await run(creds, admin.command, secrets, admin.stdin);
  } catch (error) {
    throw refusalOf(error, login);
  }
  try {
    await run(
      creds,
      pgShell(
        service,
        pgAssistantDbCheckCommand(login, service.dbName, { tcp: true }),
        { asSshUser: true }
      ),
      secrets,
      `${password}\n`
    );
  } catch (error) {
    // Deliberate: an adopted role given a fresh password here keeps it,
    // unstored; the next enable sets a new one.
    if (!adopt) await opts.dropAgain();
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Role ${login} cannot log in to ${service.dbName} over 127.0.0.1 with its password; its pg_hba must allow scram-sha-256 from 127.0.0.1: ${message}`
    );
  }
  return { login, password };
}

/**
 * Drops the login/role. Idempotent: a login that is already gone is fine.
 * Postgres refuses a role without this environment's marker. Refuses
 * incomplete config or a missing admin password before any SSH.
 */
export async function disableAssistantDbLogin(
  input: AssistantDbService,
  opts: { environmentId: string; login: string }
): Promise<void> {
  const service = ready(input);
  const creds = sshTarget(service.server);
  if (service.dbType === "postgres") {
    const pipeline = pgDisableAssistantDbPipeline({
      role: opts.login,
      environmentId: opts.environmentId,
    });
    await run(creds, pgShell(service, pipeline), secretsOf(service, null));
    return;
  }
  const admin = dbAdminUser(service.dbType, service.dbUser);
  const secrets = secretsOf(service, null);
  if (service.dbType === "mssql") {
    await run(
      creds,
      sqlcmdStdinCommand(admin, service.serviceType, service.serviceName),
      secrets,
      `${service.dbPassword}\n${mssqlDisableAssistantDbSql({ login: opts.login })}`
    );
    return;
  }
  await run(
    creds,
    mysqlStdinCommand(admin, service.serviceType, service.serviceName),
    secrets,
    `${service.dbPassword}\n${mysqlDisableAssistantDbSql({ user: opts.login })}\n`
  );
}

/**
 * Renames the environment's read-only login `from` to `to` on its database
 * server (`menara remark`), through the same admin path as enabling. Done
 * when only `to` is there (a rerun); refused when both exist, or
 * AssistantDbLoginMissing when neither does, or
 * (Postgres) when the role lacks the environment's marker. Does not prove a
 * login: the caller runs enableAssistantDbLogin with `to` as the own login
 * for that, which also sets the stored password again. Refuses incomplete
 * config or a missing admin password before any SSH. Errors never carry a
 * password.
 */
export async function renameAssistantDbLogin(
  input: AssistantDbService,
  opts: { environmentId: string; from: string; to: string }
): Promise<void> {
  const service = ready(input);
  const creds = sshTarget(service.server);
  const secrets = secretsOf(service, null);
  const missing = (error: unknown) =>
    (error instanceof Error ? error.message : String(error)).includes(
      LOGIN_MISSING
    )
      ? new AssistantDbLoginMissing(opts.from)
      : error;
  if (service.dbType === "postgres") {
    const sql = pgRenameAssistantDbSql(opts);
    await run(
      creds,
      pgShell(
        service,
        `printf '%s\\n' ${shq(sql)} | ${pgAssistantDbAdminPsql(service.dbName)}`
      ),
      secrets
    ).catch((error: unknown) => {
      throw missing(error);
    });
    return;
  }
  const admin = dbAdminUser(service.dbType, service.dbUser);
  const adminPassword = service.dbPassword as string;
  if (service.dbType === "mssql") {
    await run(
      creds,
      sqlcmdStdinCommand(admin, service.serviceType, service.serviceName),
      secrets,
      `${adminPassword}\n${mssqlRenameAssistantDbSql({ database: service.dbName, from: opts.from, to: opts.to })}`
    ).catch((error: unknown) => {
      throw missing(error);
    });
    return;
  }
  const mysql = (sql: string, args: string[] = []) =>
    run(
      creds,
      mysqlStdinCommand(admin, service.serviceType, service.serviceName, args),
      secrets,
      `${adminPassword}\n${sql}\n`
    );
  const present = new Set(
    (await mysql(mysqlAssistantDbUsersSql([opts.from, opts.to]), ["-N", "-B"]))
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
  );
  if (present.has(opts.from) && present.has(opts.to)) {
    throw new AssistantDbLoginRefused("exists", opts.to);
  }
  if (present.has(opts.to)) return;
  if (!present.has(opts.from)) throw new AssistantDbLoginMissing(opts.from);
  await mysql(mysqlRenameAssistantDbSql(opts));
}

// Postgres admin work runs as its OS user on systemd (peer auth); inside a
// container the exec already lands on the trusted local socket. `asSshUser`:
// no user switch (systemd's login check over 127.0.0.1 with a password).
export function pgShell(
  service: Pick<Ready, "serviceType" | "serviceName" | "server">,
  inner: string,
  opts: { asSshUser?: boolean } = {}
): string {
  return buildDbShellCommand(
    service.serviceType,
    service.serviceName,
    inner,
    opts.asSshUser ? {} : { runAsUser: "postgres", server: service.server }
  );
}

/**
 * psql as postgres in `database` (one transaction), its script on stdin:
 * through sudo on systemd (peer auth), `<runtime> exec -i` into a container.
 * For scripts that carry a secret (a SCRAM verifier), which must stay out
 * of argv.
 */
export function pgAdminWithStdin(
  service: Pick<Ready, "serviceType" | "serviceName" | "server">,
  database: string,
  sql: string
): { command: string; stdin: string } {
  const psql = pgAssistantDbAdminPsql(database);
  if (service.serviceType === "systemd") {
    return privilegedWithStdin(psql, service.server, {
      runAsUser: "postgres",
      stdin: sql,
    });
  }
  return {
    command: dbStdinShellCommand(
      service.serviceType,
      service.serviceName,
      psql
    ),
    stdin: sql,
  };
}

/**
 * Gives the environment's read-only login its rights in `database` too, so
 * the DB client can open that database read-only with it (Goal 2). The
 * login must be the one the environment records (`login`); it is never
 * created here (AssistantDbLoginMissing when it is gone). Postgres: also
 * sets its password from `password`, or a new one when there is none
 * (container roles have none: the Assistant uses the trusted socket, the
 * DB client logs in over TCP). SQL Server: a db_datareader user there.
 * MySQL: SELECT there, for its loopback and its `%` account. Returns the
 * password the login now has (the caller stores it encrypted). Errors
 * never carry a password.
 */
export async function grantAssistantDbDatabase(
  input: AssistantDbService,
  opts: {
    environmentId: string;
    login: string;
    password: string | null;
    database: string;
    /** Roles whose new tables stay readable: the binding role, the DB client's full login. */
    appRoles: string[];
  }
): Promise<{ password: string | null }> {
  const service = ready(input);
  const creds = sshTarget(service.server);
  const missing = (error: unknown) => {
    const refused = refusalOf(error, opts.login);
    const message = error instanceof Error ? error.message : String(error);
    return message.includes(LOGIN_MISSING)
      ? new AssistantDbLoginMissing(opts.login)
      : refused;
  };
  if (service.dbType === "postgres") {
    const password = opts.password ?? generateAssistantDbPassword();
    const verifier = await scramSha256Verifier(password);
    const sql = pgGrantAssistantDbSql({
      database: opts.database,
      role: opts.login,
      environmentId: opts.environmentId,
      appRoles: opts.appRoles,
      passwordVerifier: verifier,
    });
    const admin = pgAdminWithStdin(service, opts.database, sql);
    await run(
      creds,
      admin.command,
      [...secretsOf(service, password), verifier],
      admin.stdin
    ).catch((error: unknown) => {
      throw missing(error);
    });
    return { password };
  }
  const password = opts.password;
  if (!password) throw new AssistantDbLoginMissing(opts.login);
  const admin = dbAdminUser(service.dbType, service.dbUser);
  const secrets = secretsOf(service, password);
  const sql =
    service.dbType === "mssql"
      ? mssqlGrantDatabaseSql({
          database: opts.database,
          login: opts.login,
          role: "db_datareader",
        })
      : mysqlGrantReadDatabaseSql({
          database: opts.database,
          user: opts.login,
          password,
        });
  const command =
    service.dbType === "mssql"
      ? sqlcmdStdinCommand(admin, service.serviceType, service.serviceName)
      : mysqlStdinCommand(admin, service.serviceType, service.serviceName);
  await run(
    creds,
    command,
    secrets,
    `${service.dbPassword as string}\n${sql}\n`
  ).catch((error: unknown) => {
    throw missing(error);
  });
  return { password };
}

/**
 * The provisioning runner (timeout, secrets redacted from what it throws),
 * for lib/db-client/provision.
 */
export const runProvisionCommand = run;

/**
 * Connection options for the query path's psql (`PGOPTIONS`): they take
 * precedence over the role's own defaults, which Postgres lets an ordinary
 * role change for itself (ALTER ROLE <self> SET …).
 */
export const ASSISTANT_DB_PGOPTIONS = `-c default_transaction_read_only=on -c statement_timeout=${ASSISTANT_DB_STATEMENT_TIMEOUT}`;
