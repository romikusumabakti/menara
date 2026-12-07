import { parseRestoreArtifact } from "@/lib/db-restore/names";
import {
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
 * from the catalog and run the generated statements with `\gexec`, because
 * CREATE DATABASE cannot run inside a DO block or function. `\gexec` runs
 * each statement on its own, so these must not be run with `psql -1`.
 *
 * Nothing read from the catalog is ever emitted as SQL text: names go
 * through `%I`, values through `%L` / quote_literal. A database owner (not a
 * superuser) controls its settings and comment, and these scripts run as
 * postgres.
 *
 * Order for a PostgreSQL restore: pgCreateScratchSql → load the dump →
 * pgCopyDatabaseSettingsSql → pgFinalizeDatabaseSql → pgSwapSql. Settings
 * and the finalize step come after the load so a copied
 * `default_transaction_read_only`, `statement_timeout` or
 * `ALLOW_CONNECTIONS false` cannot get in its way.
 */

// --- PostgreSQL -------------------------------------------------------------

/**
 * Settings whose value Postgres stores as a list of identifiers, quoted
 * where needed (GUC_LIST_QUOTE, the ones settable per database; pg_dump's
 * variable_is_guc_list_quote). Quoting the stored text as ONE literal would
 * turn the list into a single element, so it is split into its elements and
 * each is passed as its own literal — the way pg_dump does it.
 */
const PG_LIST_SETTINGS = [
  "local_preload_libraries",
  "search_path",
  "session_preload_libraries",
  "temp_tablespaces",
];

/**
 * SQL expression turning the stored list text `p.raw` into comma-separated
 * literals: an element is `"…"` (with `""` for a quote) or a bare run up to
 * the next comma. Every element goes through quote_literal, so whatever the
 * stored text holds (an owner can plant arbitrary text with set_config +
 * SET … FROM CURRENT), the output is literals only. `""` (an empty list)
 * becomes `''`.
 */
const PG_LIST_AS_LITERALS =
  "(SELECT string_agg(quote_literal(coalesce(replace(m[1], '\"\"', '\"'), rtrim(m[2]))), ', ' ORDER BY o)\n" +
  '      FROM regexp_matches(p.raw, \'"((?:[^"]|"")*)"|([^",[:space:]][^,]*)\', \'g\') WITH ORDINALITY AS x(m, o))';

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
 * LC_CTYPE, its ICU or builtin locale (and ICU rules) when it has one, and
 * its tablespace when that is not pg_default, from template0. The locale
 * columns are read through to_jsonb so the script also runs on servers that
 * lack them (datlocprovider < 15, daticulocale 15–16, datlocale 17+,
 * daticurules 16+). Fails when `d` does not exist or `scratch` already does.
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
    "  || CASE WHEN t.spcname = 'pg_default' THEN '' ELSE format(' TABLESPACE %I', t.spcname) END\n" +
    "FROM pg_database d CROSS JOIN LATERAL to_jsonb(d) AS j\n" +
    "JOIN pg_tablespace t ON t.oid = d.dattablespace\n" +
    `WHERE d.datname = ${pgQuoteLiteral(d)} \\gexec`;
  return `${pgRequireDatabase(d)}\n${create}`;
}

/**
 * Give the loaded `scratch` what is keyed by `d`'s OID and so cannot come
 * from the dump: every pg_db_role_setting row (database-wide → ALTER
 * DATABASE SET, per role → ALTER ROLE IN DATABASE SET), the connection
 * limit, the comment, and the ACL. The ACL is made equal to `d`'s: when `d`
 * has one, the scratch's defaults (PUBLIC and the owner) are revoked and
 * every datacl entry is granted again in order, as its grantor when that is
 * not the owner. A `d` without an ACL keeps the defaults the scratch
 * already has. Run after the load (see the module comment).
 */
export function pgCopyDatabaseSettingsSql(d: string, scratch: string): string {
  const s = pgQuoteLiteral(scratch);
  const from = `pg_database d WHERE d.datname = ${pgQuoteLiteral(d)}`;
  const lists = PG_LIST_SETTINGS.map(pgQuoteLiteral).join(", ");
  const settings =
    "SELECT CASE WHEN r.setrole = 0\n" +
    `    THEN format('ALTER DATABASE %I SET %I TO %s', ${s}, p.name, v.value)\n` +
    `    ELSE format('ALTER ROLE %I IN DATABASE %I SET %I TO %s', pg_get_userbyid(r.setrole), ${s}, p.name, v.value) END\n` +
    "FROM pg_database d\n" +
    "JOIN pg_db_role_setting r ON r.setdatabase = d.oid\n" +
    "CROSS JOIN LATERAL unnest(r.setconfig) WITH ORDINALITY AS u(cfg, n)\n" +
    "CROSS JOIN LATERAL (SELECT split_part(u.cfg, '=', 1) AS name, substr(u.cfg, strpos(u.cfg, '=') + 1) AS raw) p\n" +
    "CROSS JOIN LATERAL (SELECT CASE\n" +
    `    WHEN lower(p.name) IN (${lists}) THEN coalesce(${PG_LIST_AS_LITERALS}, '''''')\n` +
    "    ELSE quote_literal(p.raw) END AS value) v\n" +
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

/**
 * The last properties of `d`, applied to the loaded scratch just before the
 * swap: security labels, ALLOW_CONNECTIONS false and IS_TEMPLATE true.
 * (A template database cannot be dropped; pgDropDatabaseIfExistsSql clears
 * the flag first.)
 */
export function pgFinalizeDatabaseSql(d: string, scratch: string): string {
  const s = pgQuoteLiteral(scratch);
  const from = `pg_database d WHERE d.datname = ${pgQuoteLiteral(d)}`;
  const labels =
    `SELECT format('SECURITY LABEL FOR %I ON DATABASE %I IS %L', l.provider, ${s}, l.label)\n` +
    "FROM pg_database d JOIN pg_shseclabel l ON l.objoid = d.oid AND l.classoid = 'pg_database'::regclass\n" +
    `WHERE d.datname = ${pgQuoteLiteral(d)} ORDER BY l.provider \\gexec`;
  const allowConn =
    `SELECT format('ALTER DATABASE %I ALLOW_CONNECTIONS false', ${s})\n` +
    `FROM ${from} AND NOT d.datallowconn \\gexec`;
  const template =
    `SELECT format('ALTER DATABASE %I IS_TEMPLATE true', ${s})\n` +
    `FROM ${from} AND d.datistemplate \\gexec`;
  return [labels, allowConn, template].join("\n");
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
 * transaction. When an older previous copy exists, pass `retiring`: it is
 * renamed previous → retiring first, in the same transaction (the caller
 * drops it once the swap has succeeded). A session that connects between
 * the terminate and the renames makes them fail with 55006 and change
 * nothing; the caller retries and reads pg_database back.
 */
export function pgSwapSql(
  d: string,
  scratch: string,
  previous: string,
  retiring?: string
): string {
  if (retiring === undefined) {
    return `${pgTerminateSql([d, scratch])}\n${pgRenamesSql([
      [d, previous],
      [scratch, d],
    ])}`;
  }
  return `${pgTerminateSql([d, scratch, previous])}\n${pgRenamesSql([
    [previous, retiring],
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

/** Defence in depth: the drop builders only ever drop restore artifacts. */
function requireDroppableArtifact(name: string): void {
  const artifact = parseRestoreArtifact(name);
  if (!artifact || artifact.kind === "safetyDump") {
    throw new Error(`refusing to drop ${name}: not a restore artifact name`);
  }
}

/**
 * Drop a scratch or previous copy (`WITH (FORCE)` ends its sessions). A
 * template flag copied by pgFinalizeDatabaseSql is cleared first, since a
 * template cannot be dropped. Throws unless `name` is shaped like a restore
 * artifact.
 */
export function pgDropDatabaseIfExistsSql(name: string): string {
  requireDroppableArtifact(name);
  return (
    "SELECT format('ALTER DATABASE %I IS_TEMPLATE false', datname) FROM pg_database\n" +
    `WHERE datname = ${pgQuoteLiteral(name)} AND datistemplate \\gexec\n` +
    `DROP DATABASE IF EXISTS ${pgQuoteId(name)} WITH (FORCE);`
  );
}

// --- SQL Server -------------------------------------------------------------
//
// MODIFY NAME cannot run in a transaction, so a swap or exchange is a series
// of rename steps (sqlcmd -b: a failed step exits non-zero). Contract for the
// caller: after the steps — on success AND after any failure, including a
// lost connection — run mssqlRenameStateQuery over all involved names, parse
// it with parseMssqlRenameState, and hand the states to mssqlSwapRecovery /
// mssqlExchangeRecovery. They decide from the names that actually exist
// (never from which step failed) whether nothing happened, everything
// happened or it stopped half way, and return the script that puts the
// original names back (plus MULTI_USER for any database a failed step left
// in SINGLE_USER), or null for a state they do not recognise — report that,
// never guess.

/**
 * One rename step. A failed MODIFY NAME puts the database back to
 * MULTI_USER and rethrows (THROW ends the batch). The trailing MULTI_USER on
 * the new name cannot fail the step once the rename is done; a database it
 * leaves in SINGLE_USER is fixed by the recovery script.
 */
export function mssqlRenameStep(from: string, to: string): string {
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
    "BEGIN TRY\n" +
    `  ALTER DATABASE [${t}] SET MULTI_USER;\n` +
    "END TRY\n" +
    "BEGIN CATCH\n" +
    "  PRINT 'MULTI_USER not restored after the rename';\n" +
    "END CATCH;"
  );
}

/**
 * The swap as rename steps: D → previous, scratch → D; with `retiring` (an
 * older previous copy exists) previous → retiring comes first.
 */
export function mssqlSwapSteps(
  d: string,
  scratch: string,
  previous: string,
  retiring?: string
): string[] {
  return [
    ...(retiring === undefined ? [] : [mssqlRenameStep(previous, retiring)]),
    mssqlRenameStep(d, previous),
    mssqlRenameStep(scratch, d),
  ];
}

/** The exchange: D → tmp, previous → D, tmp → previous. */
export function mssqlExchangeSteps(
  d: string,
  previous: string,
  tmp: string
): string[] {
  return [
    mssqlRenameStep(d, tmp),
    mssqlRenameStep(previous, d),
    mssqlRenameStep(tmp, previous),
  ];
}

/**
 * Which of `names` exist, with their id, state and user access. Run with
 * MSSQL_FILE_LIST_FLAGS (`-h -1 -W -s ~`) and parse with
 * parseMssqlRenameState.
 */
export function mssqlRenameStateQuery(names: string[]): string {
  const list = names.map((n) => `N'${sqlQuoteString(n)}'`).join(", ");
  return (
    "SET NOCOUNT ON;\n" +
    "SELECT name, database_id, state_desc, user_access_desc FROM sys.databases " +
    `WHERE name IN (${list});`
  );
}

export type MssqlDatabaseState = {
  name: string;
  databaseId: number;
  state: string;
  userAccess: string;
};

/** Parse mssqlRenameStateQuery's `~`-separated rows. */
export function parseMssqlRenameState(output: string): MssqlDatabaseState[] {
  const rows: MssqlDatabaseState[] = [];
  for (const line of output.split("\n")) {
    const parts = line.trimEnd().split("~");
    if (parts.length < 4) continue;
    // The last three columns never contain `~`; the name might.
    const userAccess = parts.pop() ?? "";
    const state = parts.pop() ?? "";
    const id = Number(parts.pop());
    if (!Number.isInteger(id)) continue;
    rows.push({ name: parts.join("~"), databaseId: id, state, userAccess });
  }
  return rows;
}

export type MssqlRecovery = {
  /** before: nothing renamed; after: all renamed; partial: half way. */
  state: "before" | "after" | "partial";
  /** Puts the original names back (partial) and fixes SINGLE_USER; may be "". */
  script: string;
};

/** SQL Server's default collation compares names case-insensitively. */
function stateLookup(states: MssqlDatabaseState[]) {
  const byName = new Map(states.map((s) => [s.name.toLowerCase(), s]));
  return (name: string) => byName.get(name.toLowerCase());
}

function multiUserFixes(states: MssqlDatabaseState[]): string[] {
  return states
    .filter((s) => s.userAccess.toUpperCase() === "SINGLE_USER")
    .map((s) => `ALTER DATABASE [${sqlBracketId(s.name)}] SET MULTI_USER;`);
}

function recovery(
  state: MssqlRecovery["state"],
  states: MssqlDatabaseState[],
  renames: [string, string][]
): MssqlRecovery {
  const script = [
    ...multiUserFixes(states),
    ...renames.map(([from, to]) => mssqlRenameStep(from, to)),
  ].join("\n");
  return { state, script };
}

/**
 * See the contract above. `states` = mssqlRenameStateQuery([d, scratch,
 * previous, retiring?]); pass the same `retiring` as to mssqlSwapSteps.
 */
export function mssqlSwapRecovery(
  d: string,
  scratch: string,
  previous: string,
  states: MssqlDatabaseState[],
  retiring?: string
): MssqlRecovery | null {
  const get = stateLookup(states);
  const [D, S, P] = [get(d), get(scratch), get(previous)];
  if (retiring === undefined) {
    if (D && S && !P) return recovery("before", states, []);
    if (D && !S && P) return recovery("after", states, []);
    if (!D && S && P) return recovery("partial", states, [[previous, d]]);
    return null;
  }
  const R = get(retiring);
  if (D && S && P && !R) return recovery("before", states, []);
  if (D && !S && P && R) return recovery("after", states, []);
  // previous → retiring done.
  if (D && S && !P && R) {
    return recovery("partial", states, [[retiring, previous]]);
  }
  // … and D → previous done.
  if (!D && S && P && R) {
    return recovery("partial", states, [
      [previous, d],
      [retiring, previous],
    ]);
  }
  return null;
}

/**
 * See the contract above. `states` = mssqlRenameStateQuery([d, previous,
 * tmp]); `dIdBefore` is D's database_id read before the first step — with
 * both names present and tmp absent, it tells "not started" from "done".
 */
export function mssqlExchangeRecovery(
  d: string,
  previous: string,
  tmp: string,
  states: MssqlDatabaseState[],
  dIdBefore: number
): MssqlRecovery | null {
  const get = stateLookup(states);
  const [D, P, T] = [get(d), get(previous), get(tmp)];
  if (D && P && !T) {
    if (D.databaseId === dIdBefore) return recovery("before", states, []);
    if (P.databaseId === dIdBefore) return recovery("after", states, []);
    return null;
  }
  if (!D && P && T?.databaseId === dIdBefore) {
    return recovery("partial", states, [[tmp, d]]);
  }
  if (D && !P && T?.databaseId === dIdBefore) {
    return recovery("partial", states, [
      [d, previous],
      [tmp, d],
    ]);
  }
  return null;
}

/**
 * Drop a scratch or previous copy, whatever state a crashed run left it in:
 * SINGLE_USER only when it is ONLINE (a database left RESTORING refuses it;
 * a plain DROP works there). Throws unless `name` is shaped like a restore
 * artifact.
 */
export function mssqlDropScratchQuery(name: string): string {
  requireDroppableArtifact(name);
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
