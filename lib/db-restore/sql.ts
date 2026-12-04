import {
  pgDropDatabaseQuery,
  pgQuoteId,
  pgQuoteLiteral,
  sqlBracketId,
  sqlQuoteString,
} from "@/lib/jobs/commands";

/**
 * SQL for restoring to the side and swapping (see lib/db-restore/names for
 * the names). Pure: the jobs run these on the database host.
 *
 * The PostgreSQL scripts are for `psql -v ON_ERROR_STOP=on -U postgres -d
 * postgres` (pgPsqlPipeline), not a driver: they read the source database
 * from pg_database and run the generated statements with `\gexec`, because
 * CREATE DATABASE cannot run inside a DO block or function. `\gexec` runs
 * each statement on its own, so these must not be run with `psql -1`.
 * Names reach `format()` as literals (`%I`/`%L` quote them), never inline.
 */

// --- PostgreSQL -------------------------------------------------------------

/**
 * Settings whose stored value is a list of identifiers already quoted by
 * Postgres (GUC_LIST_QUOTE, the ones settable per database), so it is
 * replayed as-is — quoting it as one literal would make it one element.
 * Same list as pg_dump's variable_is_guc_list_quote.
 */
const PG_LIST_SETTINGS = [
  "local_preload_libraries",
  "search_path",
  "session_preload_libraries",
  "temp_tablespaces",
];

/** A DO block that raises unless `database` exists. */
function pgRequireDatabase(database: string): string {
  const lit = pgQuoteLiteral(database);
  const body =
    `BEGIN IF NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = ${lit}) ` +
    `THEN RAISE EXCEPTION 'database % does not exist', ${lit}; END IF; END`;
  return `DO ${pgQuoteLiteral(body)};`;
}

/**
 * CREATE DATABASE `scratch` like `d`: same owner, encoding, LC_COLLATE and
 * LC_CTYPE, and its ICU or builtin locale (and ICU rules) when it has one,
 * from template0. The locale columns are read through to_jsonb so the
 * script also runs on servers that lack them (datlocprovider < 15,
 * daticulocale 15–16, datlocale 17+, daticurules 16+). Fails when `d` does
 * not exist or `scratch` already does.
 */
export function pgCreateScratchSql(d: string, scratch: string): string {
  const create =
    "SELECT format('CREATE DATABASE %I OWNER %I TEMPLATE template0 ENCODING %L LC_COLLATE %L LC_CTYPE %L',\n" +
    `    ${pgQuoteLiteral(scratch)}, pg_get_userbyid(d.datdba), pg_encoding_to_char(d.encoding), d.datcollate, d.datctype)\n` +
    "  || CASE j ->> 'datlocprovider'\n" +
    "       WHEN 'i' THEN format(' LOCALE_PROVIDER icu ICU_LOCALE %L', coalesce(j ->> 'datlocale', j ->> 'daticulocale'))\n" +
    "       WHEN 'b' THEN format(' LOCALE_PROVIDER builtin BUILTIN_LOCALE %L', j ->> 'datlocale')\n" +
    "       ELSE '' END\n" +
    // %L renders NULL as the bare word NULL, so test for it first.
    "  || CASE WHEN j ->> 'daticurules' IS NULL THEN '' ELSE format(' ICU_RULES %L', j ->> 'daticurules') END\n" +
    "FROM pg_database d CROSS JOIN LATERAL to_jsonb(d) AS j\n" +
    `WHERE d.datname = ${pgQuoteLiteral(d)} \\gexec`;
  return `${pgRequireDatabase(d)}\n${create}`;
}

/**
 * Give `scratch` what is keyed by `d`'s OID and so cannot come from the
 * dump: every pg_db_role_setting row (database-wide → ALTER DATABASE SET,
 * per role → ALTER ROLE IN DATABASE SET), the connection limit, the comment,
 * and the ACL. The ACL is made equal to `d`'s: when `d` has one, the
 * scratch's defaults (PUBLIC and the owner) are revoked and every datacl
 * entry is granted again in order, as its grantor when that is not the
 * owner. A `d` without an ACL keeps the defaults the scratch already has.
 */
export function pgCopyDatabaseSettingsSql(d: string, scratch: string): string {
  const s = pgQuoteLiteral(scratch);
  const from = `pg_database d WHERE d.datname = ${pgQuoteLiteral(d)}`;
  const lists = PG_LIST_SETTINGS.map(pgQuoteLiteral).join(", ");
  const settings =
    "SELECT CASE WHEN r.setrole = 0\n" +
    `    THEN format('ALTER DATABASE %I SET %I TO %s', ${s}, c.name, c.value)\n` +
    `    ELSE format('ALTER ROLE %I IN DATABASE %I SET %I TO %s', pg_get_userbyid(r.setrole), ${s}, c.name, c.value) END\n` +
    "FROM pg_database d\n" +
    "JOIN pg_db_role_setting r ON r.setdatabase = d.oid\n" +
    "CROSS JOIN LATERAL unnest(r.setconfig) WITH ORDINALITY AS u(cfg, n)\n" +
    "CROSS JOIN LATERAL (SELECT split_part(u.cfg, '=', 1) AS name, substr(u.cfg, strpos(u.cfg, '=') + 1) AS raw) p\n" +
    "CROSS JOIN LATERAL (SELECT p.name, CASE\n" +
    `    WHEN lower(p.name) NOT IN (${lists}) THEN quote_literal(p.raw)\n` +
    `    WHEN p.raw = '""' THEN ''''''\n` +
    "    ELSE p.raw END AS value) c\n" +
    `WHERE d.datname = ${pgQuoteLiteral(d)}\n` +
    "ORDER BY r.setrole, u.n \\gexec";
  const connLimit =
    `SELECT format('ALTER DATABASE %I WITH CONNECTION LIMIT %s', ${s}, d.datconnlimit)\n` +
    `FROM ${from} AND d.datconnlimit <> -1 \\gexec`;
  const comment =
    `SELECT format('COMMENT ON DATABASE %I IS %L', ${s}, c.description)\n` +
    "FROM pg_database d JOIN pg_shdescription c ON c.objoid = d.oid AND c.classoid = 'pg_database'::regclass\n" +
    `WHERE d.datname = ${pgQuoteLiteral(d)} \\gexec`;
  const revoke =
    `SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC, %I', ${s}, pg_get_userbyid(d.datdba))\n` +
    `FROM ${from} AND d.datacl IS NOT NULL \\gexec`;
  const grant =
    "SELECT CASE WHEN a.grantor = d.datdba THEN '' ELSE format('SET ROLE %I; ', pg_get_userbyid(a.grantor)) END\n" +
    `  || format('GRANT %s ON DATABASE %I TO %s%s', a.privilege_type, ${s},\n` +
    "       CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END,\n" +
    "       CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END)\n" +
    "  || CASE WHEN a.grantor = d.datdba THEN '' ELSE '; RESET ROLE' END\n" +
    "FROM pg_database d\n" +
    "CROSS JOIN LATERAL aclexplode(d.datacl) WITH ORDINALITY AS a(grantor, grantee, privilege_type, is_grantable, n)\n" +
    `WHERE d.datname = ${pgQuoteLiteral(d)}\n` +
    "ORDER BY a.n \\gexec";
  return [settings, connLimit, comment, revoke, grant].join("\n");
}

/** Ends the other sessions on `databases`; run outside the transaction. */
function pgTerminateSql(databases: string[]): string {
  return (
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity " +
    `WHERE datname IN (${databases.map(pgQuoteLiteral).join(", ")}) AND pid <> pg_backend_pid();`
  );
}

/** Renames in one transaction: all happen or none. */
function pgRenamesSql(renames: [string, string][]): string {
  const lines = renames.map(
    ([from, to]) =>
      `ALTER DATABASE ${pgQuoteId(from)} RENAME TO ${pgQuoteId(to)};`
  );
  return ["BEGIN;", ...lines, "COMMIT;"].join("\n");
}

/**
 * Swap the loaded scratch in: D → previous, scratch → D, in one
 * transaction. A session that connects between the terminate and the
 * renames makes them fail with 55006 and change nothing; the caller retries
 * and reads pg_database back.
 */
export function pgSwapSql(
  d: string,
  scratch: string,
  previous: string
): string {
  return `${pgTerminateSql([d, scratch])}\n${pgRenamesSql([
    [d, previous],
    [scratch, d],
  ])}`;
}

/**
 * Exchange D and its previous copy (undo, and undo of the undo) through
 * `tmp`, in one transaction.
 */
export function pgExchangeSql(
  d: string,
  previous: string,
  tmp: string
): string {
  return `${pgTerminateSql([d, previous])}\n${pgRenamesSql([
    [d, tmp],
    [previous, d],
    [tmp, previous],
  ])}`;
}

export function pgDropDatabaseIfExistsSql(name: string): string {
  return pgDropDatabaseQuery(name);
}

// --- SQL Server -------------------------------------------------------------

/**
 * One rename step. Unlike mssqlRenameDatabaseQuery, a failed MODIFY NAME
 * puts the database back to MULTI_USER and rethrows (THROW ends the batch),
 * so a failed step never leaves the live database in single-user mode.
 * MODIFY NAME cannot run in a transaction, hence steps.
 */
function mssqlRenameStep(from: string, to: string): string {
  const f = sqlBracketId(from);
  const t = sqlBracketId(to);
  return (
    `ALTER DATABASE [${f}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n` +
    "BEGIN TRY\n" +
    `  ALTER DATABASE [${f}] MODIFY NAME = [${t}];\n` +
    "END TRY\n" +
    "BEGIN CATCH\n" +
    `  ALTER DATABASE [${f}] SET MULTI_USER;\n` +
    "  THROW;\n" +
    "END CATCH;\n" +
    `ALTER DATABASE [${t}] SET MULTI_USER;`
  );
}

/**
 * The swap as two steps: `first` renames D → previous, `second` scratch →
 * D. When `second` fails, `compensate` renames previous back to D.
 */
export function mssqlSwapSteps(
  d: string,
  scratch: string,
  previous: string
): { first: string; second: string; compensate: string } {
  return {
    first: mssqlRenameStep(d, previous),
    second: mssqlRenameStep(scratch, d),
    compensate: mssqlRenameStep(previous, d),
  };
}

/**
 * Exchange D and previous in three steps (D → tmp, previous → D, tmp →
 * previous). `compensate[i]` is what to run when `steps[i]` fails, putting
 * back the names the earlier steps changed (empty for the first step).
 */
export function mssqlExchangeSteps(
  d: string,
  previous: string,
  tmp: string
): { steps: string[]; compensate: string[] } {
  return {
    steps: [
      mssqlRenameStep(d, tmp),
      mssqlRenameStep(previous, d),
      mssqlRenameStep(tmp, previous),
    ],
    compensate: [
      "",
      mssqlRenameStep(tmp, d),
      `${mssqlRenameStep(d, previous)}\n${mssqlRenameStep(tmp, d)}`,
    ],
  };
}

/**
 * Drop a scratch, whatever state a crashed run left it in: SINGLE_USER only
 * when it is ONLINE (a database left RESTORING refuses it; a plain DROP
 * works there).
 */
export function mssqlDropScratchQuery(name: string): string {
  const lit = sqlQuoteString(name);
  const id = sqlBracketId(name);
  return (
    `IF DB_ID(N'${lit}') IS NOT NULL\n` +
    "BEGIN\n" +
    `  IF (SELECT state_desc FROM sys.databases WHERE name = N'${lit}') = N'ONLINE'\n` +
    `    ALTER DATABASE [${id}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n` +
    `  DROP DATABASE [${id}];\n` +
    "END;"
  );
}
