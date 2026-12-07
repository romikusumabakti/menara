import { posix } from "node:path";
import { privileged } from "@/lib/privileged";
import {
  buildDbShellCommand,
  type DatabaseType,
  dbConfig,
  MYSQL_CLIENT_RESOLVE,
  MYSQLDUMP_RESOLVE,
  mysqlConnectionFlags,
  mysqlPasswordExport,
  type ServiceType,
} from "@/lib/services";
import { shq } from "@/lib/sh";

/**
 * The string-building half of the background job handlers: SQL identifier and
 * literal escaping, the DDL and restore statements themselves, and the shell
 * pipelines they run inside.
 *
 * Split out of lib/jobs/processor.ts because everything here is pure — no SSH,
 * no database, no run bookkeeping — and it is the part that decides what
 * actually executes on a customer's database server. Kept together with its
 * escaping helpers so a builder can never reach for the wrong quoting rule, and
 * kept out of the handlers so it can be tested by asserting on the produced
 * command rather than by running one.
 */

// --- Escaping --------------------------------------------------------------
//
// Four different rules, deliberately four different functions. Postgres, SQL
// Server, and MySQL each quote identifiers differently, and an identifier and a
// string literal disagree with each other in every dialect — so a single
// generic "escape" helper would be the bug.

/**
 * Escape a value used inside a T-SQL single-quoted string literal (e.g. file
 * paths in `N'...'`). SQL standard: a single quote is doubled.
 *
 * Returns the inner text WITHOUT the surrounding quotes — call sites embed it
 * in an `N'...'` of their own.
 */
export function sqlQuoteString(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * Escape a SQL Server identifier wrapped in [brackets]. A literal `]` must be
 * doubled to `]]`. Returns the inner text WITHOUT the brackets.
 */
export function sqlBracketId(value: string): string {
  return value.replace(/]/g, "]]");
}

/**
 * Quote a Postgres identifier. A literal `"` is doubled to `""`. Unlike the two
 * above, this returns the value WITH its surrounding quotes.
 */
export function pgQuoteId(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * Quote a value used as a Postgres string literal (e.g. a datname compared in
 * WHERE). A single quote is doubled. Returns the value WITH its quotes.
 */
export function pgQuoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Quote a MySQL/MariaDB identifier. Both engines wrap identifiers in backticks
 * (ANSI_QUOTES is off by default; the Assistant's queries clear it per
 * session), and a literal backtick
 * is doubled. Returns the value WITH its backticks.
 */
export function mysqlQuoteId(value: string): string {
  return `\`${value.replace(/`/g, "``")}\``;
}

/**
 * Redirect `producer`'s stdout into `target` without ever leaving a half-written
 * file there: the dump goes to `<target>.partial` and is renamed into place only
 * once the producer exits 0, and the EXIT trap removes the partial file
 * otherwise. Without this a failed dump (e.g. a missing database) still leaves
 * an empty `.sql.gz` that the backup list shows as restorable. The `.partial`
 * suffix keeps an orphan (from a killed shell) out of that list too, since
 * dbBackupExtensionPattern is anchored at the end of the name.
 */
function writeAtomically(producer: string, target: string): string {
  return (
    `tmp=${shq(`${target}.partial`)}; trap 'rm -f -- "$tmp"' EXIT; ` +
    `${producer} > "$tmp" && mv -f -- "$tmp" ${shq(target)}`
  );
}

/**
 * Lists a container's mount destinations, one per line. Runs on the SSH host,
 * not inside the container; podman's `docker` shim understands it too.
 */
export function dockerMountsCommand(container: string): string {
  return `docker inspect --format '{{range .Mounts}}{{println .Destination}}{{end}}' ${shq(container)}`;
}

/**
 * Whether `path` (inside the container) sits on one of the `mounts` destinations
 * — i.e. whether files written there outlive the container being recreated.
 */
export function isOnMount(path: string, mounts: string[]): boolean {
  const norm = (p: string) => posix.normalize(p.trim()).replace(/\/+$/, "");
  const target = norm(path);
  return mounts
    .filter((m) => m.trim())
    .map(norm)
    .some((m) => m === "" || target === m || target.startsWith(`${m}/`));
}

/** The OS user a database engine runs as on the remote host. */
const DB_OS_USERS: Record<DatabaseType, string> = {
  postgres: "postgres",
  mssql: "mssql",
  mysql: "mysql",
};

export function dbOsUser(dbType: DatabaseType): string {
  return DB_OS_USERS[dbType];
}

/**
 * Extended-regex fragment matching the filenames an engine's backups carry.
 * SQL Server writes its own `.bak` archives; pg_dump and mysqldump both emit a
 * SQL script Menara optionally gzips. Shared by the backup listing (which
 * filters the directory with it) and, implicitly, by backupFilenameSchema.
 */
export function dbBackupExtensionPattern(dbType: DatabaseType): string {
  return dbType === "mssql" ? "\\.bak" : "\\.sql(\\.gz)?";
}

// --- Postgres --------------------------------------------------------------

/**
 * Wrap a Postgres statement in the pipeline that feeds it to `psql`.
 *
 * The query is piped inside the INNER shell on purpose: on systemd in
 * sudo-password mode the outer shell's stdin is already carrying the sudo
 * password (`sudo -S`), so a pipeline built outside would compete with it.
 * `-v ON_ERROR_STOP=on` aborts at the first failing statement instead of
 * continuing through a half-applied change.
 */
export function pgPsqlPipeline(query: string): string {
  return `printf '%s\\n' ${shq(query)} | psql -v ON_ERROR_STOP=on -U postgres -d postgres`;
}

/**
 * The inner shell command that dumps `database` to `target`.
 *
 * `--clean --if-exists` emits idempotent DROP IF EXISTS for every object before
 * the CREATE statements, so the dump can be restored into a database that
 * already has the schema (otherwise CREATE TABLE errors out on re-restore).
 * When piping through gzip, `set -o pipefail` so pg_dump failures bubble up
 * instead of getting masked by gzip's exit 0.
 */
export function pgBackupPipeline(
  database: string,
  target: string,
  compress: boolean
): string {
  const dumpCmd = `pg_dump -U postgres --clean --if-exists ${shq(database)}`;
  return compress
    ? `set -o pipefail; ${writeAtomically(`${dumpCmd} | gzip`, target)}`
    : writeAtomically(dumpCmd, target);
}

/**
 * `pg_restore -C -l` entries that make up the database itself: the DATABASE
 * entry (CREATE DATABASE with its encoding and locale, plus its owner), its
 * DATABASE PROPERTIES (per-database and per-role settings) and its comment,
 * ACL and security labels. Selecting whole archive entries instead of SQL
 * lines keeps multi-line string literals intact.
 */
const PG_DATABASE_TOC_PATTERN =
  "^[0-9]+; [0-9]+ [0-9]+ (DATABASE|DATABASE PROPERTIES|(COMMENT|ACL|SECURITY LABEL) - DATABASE) ";

/**
 * The inner shell command that drops and recreates `database`, so a dump pipes
 * into a clean database — this is what lets us restore dumps produced both
 * with and without `--clean --if-exists`.
 *
 * A bare CREATE DATABASE would hand the database to postgres with default
 * privileges: the app role loses ownership (and with it the PG15+ `public`
 * schema, owned by pg_database_owner), REVOKEs from PUBLIC are undone and
 * per-database settings vanish. So when the database exists, a schema-less
 * archive of it is taken before the drop and only its database-level entries
 * are restored with `pg_restore --create`. Any capture failure exits before
 * the DROP. `WITH (FORCE)` (Postgres 13+) terminates active connections so the
 * DROP doesn't fail with "database is being accessed by other users".
 */
export function pgRecreateDatabasePipeline(database: string): string {
  const dbId = pgQuoteId(database);
  const drop = `printf '%s\\n' ${shq(`DROP DATABASE IF EXISTS ${dbId} WITH (FORCE);`)} | psql -X -q -v ON_ERROR_STOP=on -U postgres -d postgres`;
  const exists =
    `exists=$(psql -X -At -v ON_ERROR_STOP=on -U postgres -d postgres ` +
    `-c ${shq(`SELECT 1 FROM pg_database WHERE datname = ${pgQuoteLiteral(database)}`)}) || exit 1`;
  const fresh = pgPsqlPipeline(`CREATE DATABASE ${dbId};`);
  const replay = [
    `dir=$(mktemp -d) || exit 1`,
    `trap 'rm -rf "$dir"' EXIT`,
    `pg_dump -U postgres -Fc --create --schema-only --exclude-schema='*' -f "$dir/db.dump" ${shq(database)} || exit 1`,
    `pg_restore -C -l "$dir/db.dump" | grep -E ${shq(PG_DATABASE_TOC_PATTERN)} > "$dir/db.list" || exit 1`,
    `${drop} || exit 1`,
    `pg_restore -U postgres -d postgres --create --exit-on-error -L "$dir/db.list" "$dir/db.dump"`,
  ].join("; ");
  return `set -o pipefail; ${exists}; if [ "$exists" != 1 ]; then ${fresh}; exit; fi; ${replay}`;
}

export function pgCreateDatabaseQuery(database: string): string {
  return `CREATE DATABASE ${pgQuoteId(database)};`;
}

/** See pgRecreateDatabasePipeline for why `WITH (FORCE)`. */
export function pgDropDatabaseQuery(database: string): string {
  return `DROP DATABASE IF EXISTS ${pgQuoteId(database)} WITH (FORCE);`;
}

/**
 * Terminate active sessions first — `ALTER DATABASE ... RENAME` fails while
 * other sessions hold the source database open. `pid <> pg_backend_pid()` keeps
 * the statement from killing its own connection.
 */
export function pgRenameDatabaseQuery(from: string, to: string): string {
  const terminate =
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity ` +
    `WHERE datname = ${pgQuoteLiteral(from)} AND pid <> pg_backend_pid();`;
  const rename = `ALTER DATABASE ${pgQuoteId(from)} RENAME TO ${pgQuoteId(to)};`;
  return `${terminate}\n${rename}`;
}

/**
 * awk filter that drops the ownership and privilege statements of a plain
 * pg_dump script which name a role the target server doesn't have. A dump
 * taken on another server carries `ALTER ... OWNER TO <role>` and
 * `GRANT ... TO <role>` for that server's roles, and under ON_ERROR_STOP the
 * first missing role aborts the restore halfway. Statements naming roles that
 * do exist are kept, so a same-server restore keeps its ownership exactly; a
 * dropped OWNER TO leaves the object owned by postgres.
 *
 * `roles` is the newline-separated `pg_roles` list. COPY data blocks are passed
 * through untouched so a data row that happens to look like a GRANT is never
 * filtered. A role list that can't be parsed reads as unknown, which drops the
 * statement — losing one grant beats aborting the whole restore.
 */
const PG_ROLE_FILTER_AWK = String.raw`
function known_list(s,   n, i, parts, name) {
  n = split(s, parts, ", ")
  for (i = 1; i <= n; i++) {
    name = parts[i]
    gsub(/"/, "", name)
    if (!(name in known)) return 0
  }
  return 1
}
function roles_ok(line,   rest) {
  if (match(line, /GRANTED BY [^;]*/)) {
    if (!known_list(substr(line, RSTART + 11, RLENGTH - 11))) return 0
    sub(/ GRANTED BY [^;]*/, "", line)
  }
  sub(/ WITH (GRANT|ADMIN) OPTION/, "", line)
  if (match(line, /FOR ROLE .* (IN SCHEMA|GRANT|REVOKE) /)) {
    rest = substr(line, RSTART + 9)
    sub(/ (IN SCHEMA|GRANT|REVOKE) .*/, "", rest)
    if (!known_list(rest)) return 0
  }
  if (match(line, /.* (OWNER TO|TO|FROM) /)) {
    rest = substr(line, RLENGTH + 1)
    sub(/;$/, "", rest)
    if (!known_list(rest)) return 0
  }
  return 1
}
BEGIN {
  n = split(roles, r, "\n")
  for (i = 1; i <= n; i++) known[r[i]] = 1
  known["PUBLIC"] = 1
}
copy { print; if ($0 == "\\.") copy = 0; next }
/^COPY .* FROM stdin;$/ { copy = 1; print; next }
/^(ALTER .* OWNER TO |GRANT |REVOKE |ALTER DEFAULT PRIVILEGES ).*;$/ {
  if (!roles_ok($0)) next
}
{ print }
`;

/**
 * awk guard for a plain dump restored into a database of Menara's choosing:
 * a line (outside COPY data, ignoring case and leading blanks) that switches
 * databases (`\connect`, `\c`) or creates or drops one would act outside
 * the target, so the stream stops before it with
 * `restoreDumpUnsupported: <statement>` on stderr and exit 3 (pipefail fails
 * the restore; psql never sees the line). Line by line, so a dump of any
 * size streams through. Menara's own dumps (pg_dump without --create)
 * contain none of these.
 */
const PG_DUMP_GUARD_AWK = String.raw`
copy { print; if ($0 == "\\.") copy = 0; next }
/^COPY .* FROM stdin;$/ { copy = 1; print; next }
{
  l = tolower($0)
  sub(/^[ \t]+/, "", l)
  bad = ""
  if (l ~ /^\\(c|connect)([ \t]|$)/) bad = "\\connect"
  else if (l ~ /^drop[ \t]+database([ \t]|$)/) bad = "DROP DATABASE"
  else if (l ~ /^create[ \t]+database([ \t]|$)/) bad = "CREATE DATABASE"
  if (bad != "") {
    print "restoreDumpUnsupported: " bad > "/dev/stderr"
    exit 3
  }
  print
}
`;

/**
 * The inner shell command that feeds a dump file into `psql`. Branches on the
 * file suffix so both gzipped (`.sql.gz`) and plain (`.sql`) dumps produced by
 * the backup handler restore. `set -o pipefail` is what makes a failing
 * `gunzip` (or the role filter) fail the whole command instead of being masked
 * by psql's exit code.
 *
 * PG_DUMP_GUARD_AWK refuses a dump that would leave the target database.
 * The dump runs through PG_ROLE_FILTER_AWK so a dump from another server
 * restores even when its roles don't exist here. psql's stdout — one command
 * tag per statement — goes to /dev/null: it is thousands of lines of noise that
 * buried the real error, which psql writes to stderr.
 */
export function pgRestorePipeline(
  database: string,
  source: string,
  gzipped: boolean
): string {
  const roles =
    `roles=$(psql -X -At -U postgres -d postgres ` +
    `-c ${shq("SELECT rolname FROM pg_roles")}) || exit 1`;
  const reader = gzipped ? `gunzip -c ${shq(source)}` : `cat ${shq(source)}`;
  const guard = `awk ${shq(PG_DUMP_GUARD_AWK)}`;
  const filter = `awk -v roles="$roles" ${shq(PG_ROLE_FILTER_AWK)}`;
  const psqlCmd = `psql -X -q -v ON_ERROR_STOP=on -U postgres -d ${shq(database)} > /dev/null`;
  return `set -o pipefail; ${roles}; ${reader} | ${guard} | ${filter} | ${psqlCmd}`;
}

// --- Shared Postgres databases ----------------------------------------------
//
// A shared binding's database lives in a container other environments use
// (lib/provisioning/database). Its role owns the database and its password is
// handed to the environment, so anything that role defined (a function in a
// CHECK constraint, a generated column, a trigger) would run with superuser
// rights if a dump were replayed or taken as postgres. Backup and restore of a
// shared binding therefore run entirely as the binding's role, never as
// postgres, and the restore never drops or recreates the database. These
// builders must never contain `-U postgres`.

/** The role a shared binding's dump and restore run as. */
export function sharedDbRole(db: { dbRole: string | null }): string {
  if (!db.dbRole) {
    throw new Error("Shared database binding has no role configured");
  }
  return db.dbRole;
}

/** pg_dump as the binding's role (trusted local socket inside the container). */
export function pgSharedBackupPipeline(
  database: string,
  role: string,
  target: string,
  compress: boolean
): string {
  const dumpCmd = `pg_dump -U ${shq(role)} --clean --if-exists ${shq(database)}`;
  return compress
    ? `set -o pipefail; ${writeAtomically(`${dumpCmd} | gzip`, target)}`
    : writeAtomically(dumpCmd, target);
}

/**
 * Restore into a shared database as its role, atomically: `DROP OWNED BY
 * CURRENT_USER` (emptying what the role owns in that database) and the dump
 * replay go through ONE `psql -1` session under ON_ERROR_STOP, so any failing
 * statement rolls the reset back too and the database keeps its data.
 *
 * `-1` alone commits at EOF, so a gzip stream that dies exactly at a
 * statement boundary would commit a partial restore; a `.gz` file is
 * therefore fully checked with `gunzip -t` (and any file with `test -r`)
 * before the database is touched. The role filter knows only the role itself
 * (and PUBLIC), so `OWNER TO`/`GRANT` naming any other role is dropped
 * instead of failing; it passes the leading DROP OWNED line through.
 */
export function pgSharedRestorePipeline(
  database: string,
  role: string,
  source: string,
  gzipped: boolean
): string {
  const file = shq(source);
  const fail = (what: string) =>
    `{ echo ${shq(`backup ${source} ${what}`)} >&2; exit 1; }`;
  const checks = [
    `test -r ${file} || ${fail("is not readable")}`,
    ...(gzipped
      ? [`gunzip -t ${file} || ${fail("is not a complete gzip file")}`]
      : []),
  ];
  const reader = gzipped ? `gunzip -c ${file}` : `cat ${file}`;
  const filter = `awk -v roles=${shq(role)} ${shq(PG_ROLE_FILTER_AWK)}`;
  const psqlCmd = `psql -X -q -1 -v ON_ERROR_STOP=on -U ${shq(role)} -d ${shq(database)} > /dev/null`;
  return `set -o pipefail; ${checks.join("; ")}; { echo ${shq("DROP OWNED BY CURRENT_USER;")}; ${reader}; } | ${filter} | ${psqlCmd}`;
}

// --- MySQL / MariaDB -------------------------------------------------------
//
// One code path for both engines. Every pipeline below resolves its client
// binary at run time (MariaDB 11 renamed them) and passes the password through
// MYSQL_PWD so it never reaches argv — see lib/services for both helpers.

/**
 * The dump flags that make a mysqldump a faithful, restorable copy of a schema.
 *
 * `--single-transaction` takes the snapshot inside one consistent read instead
 * of locking the tables. `--routines --triggers --events` are each off by
 * default, and omitting them silently drops stored programs from the dump.
 * `--no-tablespaces` avoids requiring the PROCESS privilege for a statement no
 * restore here needs. Deliberately no `--set-gtid-purged` or
 * `--column-statistics`: those are MySQL-only flags that MariaDB's dumper
 * rejects outright.
 */
const MYSQLDUMP_FLAGS =
  "--single-transaction --routines --triggers --events --no-tablespaces";

/**
 * The inner shell command that dumps `database` to `target`.
 *
 * mysqldump writes a plain SQL script, so compression is gzip exactly as it is
 * for pg_dump, and `set -o pipefail` keeps a dump failure from being masked by
 * gzip's exit 0.
 */
export function mysqlBackupPipeline(
  database: string,
  target: string,
  compress: boolean,
  user: string,
  password: string
): string {
  const prelude = `${MYSQLDUMP_RESOLVE}; ${mysqlPasswordExport(password)};`;
  const dumpCmd =
    `"$MYSQLDUMP" ${mysqlConnectionFlags(user)} ${MYSQLDUMP_FLAGS} ` +
    shq(database);
  return compress
    ? `set -o pipefail; ${prelude} ${writeAtomically(`${dumpCmd} | gzip`, target)}`
    : `${prelude} ${writeAtomically(dumpCmd, target)}`;
}

/**
 * The inner shell command that feeds a dump file back into the client, matching
 * pgRestorePipeline's handling of both `.sql` and `.sql.gz`. The client aborts
 * on the first failing statement in batch mode, so no equivalent of psql's
 * ON_ERROR_STOP is needed.
 */
export function mysqlRestorePipeline(
  database: string,
  source: string,
  gzipped: boolean,
  user: string,
  password: string
): string {
  const prelude = `${MYSQL_CLIENT_RESOLVE}; ${mysqlPasswordExport(password)};`;
  const client = `"$MYSQL" ${mysqlConnectionFlags(user)} ${shq(database)}`;
  return gzipped
    ? `set -o pipefail; ${prelude} gunzip -c ${shq(source)} | ${client}`
    : `${prelude} ${client} < ${shq(source)}`;
}

/**
 * Prints 1 when `database` exists, else 0 (run with `-N -B`). The name is a
 * string literal: backslashes doubled (the default sql_mode treats them as
 * escapes), single quotes doubled.
 */
export function mysqlDatabaseExistsQuery(database: string): string {
  const literal = `'${database.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
  return `SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${literal};`;
}

export function mysqlCreateDatabaseQuery(database: string): string {
  return `CREATE DATABASE ${mysqlQuoteId(database)};`;
}

/**
 * Drop and recreate so a dump loads into a clean schema — mysqldump output is
 * only conditionally idempotent (`--routines` in particular emits bare CREATEs),
 * so restoring over a populated schema would collide.
 */
export function mysqlRecreateDatabaseQuery(database: string): string {
  const dbId = mysqlQuoteId(database);
  return `DROP DATABASE IF EXISTS ${dbId}; CREATE DATABASE ${dbId};`;
}

export function mysqlDropDatabaseQuery(database: string): string {
  return `DROP DATABASE IF EXISTS ${mysqlQuoteId(database)};`;
}

/**
 * Rename by copying, because neither engine can do it directly: MySQL removed
 * `RENAME DATABASE` in 5.1.23 (it could corrupt data) and MariaDB never shipped
 * it. The documented replacement is to move the contents into a fresh schema,
 * and dump-and-load is the variant that carries views, routines, triggers, and
 * events across — a `RENAME TABLE` loop moves only tables and silently leaves
 * the rest behind in the old schema.
 *
 * Returns an inner shell command rather than a query, since it spans three
 * client invocations. They are `&&`-chained so a failure at any step leaves the
 * source database intact and untouched — the run is then safe to retry.
 */
export function mysqlRenameDatabasePipeline(
  from: string,
  to: string,
  user: string,
  password: string
): string {
  const conn = mysqlConnectionFlags(user);
  // The preamble is `;`-separated because each resolve already exits on its own
  // failure; only the three database steps are `&&`-chained, so mixing the two
  // operators (which share a precedence level) can't reorder anything.
  const preamble = [
    MYSQL_CLIENT_RESOLVE,
    MYSQLDUMP_RESOLVE,
    mysqlPasswordExport(password),
    "set -o pipefail",
  ].join("; ");
  const create = `"$MYSQL" ${conn} -e ${shq(mysqlCreateDatabaseQuery(to))}`;
  const copy = `"$MYSQLDUMP" ${conn} ${MYSQLDUMP_FLAGS} ${shq(from)} | "$MYSQL" ${conn} ${shq(to)}`;
  const dropOld = `"$MYSQL" ${conn} -e ${shq(mysqlDropDatabaseQuery(from))}`;
  // Roll the destination back if the copy (or the final drop) fails, so a
  // failed rename leaves the server exactly as it was rather than stranding a
  // half-populated schema. Only reachable once CREATE succeeded, so this can
  // never drop a database that was already there.
  const rollback = `"$MYSQL" ${conn} -e ${shq(mysqlDropDatabaseQuery(to))}; exit 1`;
  return `${preamble}; ${create} && { ${copy} && ${dropOld} || { ${rollback}; }; }`;
}

// --- SQL Server ------------------------------------------------------------

/**
 * Back `database` up to `target`.
 *
 * The .bak format is the same regardless of compression — the COMPRESSION
 * option just toggles internal block-level compression. NO_COMPRESSION is the
 * explicit opt-out (also the engine default when omitted, but explicit is
 * clearer in the audit log).
 */
export function mssqlBackupQuery(
  database: string,
  target: string,
  compress: boolean
): string {
  const compressionClause = compress ? "COMPRESSION" : "NO_COMPRESSION";
  return (
    `BACKUP DATABASE [${sqlBracketId(database)}] ` +
    `TO DISK = N'${sqlQuoteString(target)}' ` +
    `WITH FORMAT, INIT, ${compressionClause}, STATS = 5`
  );
}

export function mssqlCreateDatabaseQuery(database: string): string {
  return `CREATE DATABASE [${sqlBracketId(database)}];`;
}

/**
 * Flip to SINGLE_USER WITH ROLLBACK IMMEDIATE to kill active connections, then
 * drop. The ALTER is guarded by an existence check so dropping a database that
 * isn't there is a no-op rather than a hard error.
 */
export function mssqlDropDatabaseQuery(database: string): string {
  const dbId = sqlBracketId(database);
  return (
    `IF DB_ID(N'${sqlQuoteString(database)}') IS NOT NULL\n` +
    `BEGIN\n` +
    `  ALTER DATABASE [${dbId}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n` +
    `  DROP DATABASE [${dbId}];\n` +
    `END;`
  );
}

/** Kill connections, rename, then hand the database back to MULTI_USER. */
export function mssqlRenameDatabaseQuery(from: string, to: string): string {
  const fromId = sqlBracketId(from);
  const toId = sqlBracketId(to);
  return (
    `ALTER DATABASE [${fromId}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n` +
    `ALTER DATABASE [${fromId}] MODIFY NAME = [${toId}];\n` +
    `ALTER DATABASE [${toId}] SET MULTI_USER;`
  );
}

export type MssqlBackupFile = {
  logical: string;
  physical: string;
  type: string;
};

/** Read the logical file layout of a backup, so we can build WITH MOVE clauses. */
export function mssqlFileListQuery(source: string): string {
  return `RESTORE FILELISTONLY FROM DISK = N'${sqlQuoteString(source)}';`;
}

/**
 * Column flags that make `RESTORE FILELISTONLY` output parseable: `-h -1` drops
 * headers, `-W` trims padding, `-s ~` separates columns with a character that
 * won't appear in a path or logical name.
 */
export const MSSQL_FILE_LIST_FLAGS = ["-h", "-1", "-W", "-s", "~"];

// The file types SQL Server reports. Anything else — notably sqlcmd's trailing
// "(N rows affected)" line — is not a file and is dropped.
const MSSQL_FILE_TYPES = new Set(["D", "L", "S", "F"]);

/** Parse the `~`-separated rows produced by mssqlFileListQuery. */
export function parseMssqlFileList(output: string): MssqlBackupFile[] {
  const files: MssqlBackupFile[] = [];
  for (const line of output.split("\n")) {
    const parts = line.split("~");
    if (parts.length < 3) continue;
    const type = parts[2]?.trim().toUpperCase();
    if (!type || !MSSQL_FILE_TYPES.has(type)) continue;
    // `parts.length < 3` was skipped above, so 0 and 1 are present.
    files.push({
      logical: parts[0]?.trim() ?? "",
      physical: parts[1]?.trim() ?? "",
      type,
    });
  }
  return files;
}

/** Where the TARGET instance keeps data and log files for `database`. */
export type MssqlTargetDirs = { data: string; log: string };

/**
 * Ask the target instance where `database`'s files belong: the directories of
 * its current data (type 0) and log (type 1) file when it exists, else the
 * instance defaults. One row, `~`-separated (run with MSSQL_FILE_LIST_FLAGS):
 * `file~<data file>~<log file>` or `default~<data dir>~<log dir>`.
 */
export function mssqlTargetDirsQuery(database: string): string {
  const dbLit = sqlQuoteString(database);
  const files = (type: number) =>
    `(SELECT TOP 1 physical_name FROM sys.master_files ` +
    `WHERE database_id = DB_ID(N'${dbLit}') AND type = ${type} ORDER BY file_id)`;
  return (
    `SET NOCOUNT ON;\n` +
    `IF DB_ID(N'${dbLit}') IS NOT NULL\n` +
    `  SELECT 'file', ${files(0)}, ${files(1)};\n` +
    `ELSE\n` +
    `  SELECT 'default', ` +
    `CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS NVARCHAR(4000)), ` +
    `CAST(SERVERPROPERTY('InstanceDefaultLogPath') AS NVARCHAR(4000));`
  );
}

// Last `/` or `\`: SQL Server on Linux reports mixed paths such as
// `/var/opt/mssql/data\x.mdf`, and a Windows target uses `\` only.
function lastSeparator(p: string): number {
  return Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
}

/**
 * Parse mssqlTargetDirsQuery's row into directories, or null when either one
 * is missing — the caller must then fail rather than guess.
 */
export function parseMssqlTargetDirs(output: string): MssqlTargetDirs | null {
  for (const line of output.split("\n")) {
    const [source, data, log] = line.split("~").map((s) => s.trim());
    if (source !== "file" && source !== "default") continue;
    const dir = (value: string | undefined): string => {
      if (!value || value.toUpperCase() === "NULL") return "";
      if (source === "default") return value.replace(/[\\/]+$/, "");
      const i = lastSeparator(value);
      return i > 0 ? value.slice(0, i) : "";
    };
    const dirs = { data: dir(data), log: dir(log) };
    return dirs.data && dirs.log ? dirs : null;
  }
  return null;
}

/**
 * Map each logical file in the backup to a fresh physical path named after the
 * TARGET database, inside the TARGET instance's directories. Without the rename,
 * restoring one DB's backup into a differently named DB (e.g. heron2's .bak into
 * heron3) fails with Msg 1834/3156, because the backup's stored paths point at
 * the source DB's live, in-use files. The backup's own directory is never used:
 * it may not exist on the target, or be a Windows path on a Linux server.
 * First data file → .mdf, extra data files → .ndf, logs → .ldf.
 */
export function buildMssqlMoveClauses(
  files: MssqlBackupFile[],
  database: string,
  dirs: MssqlTargetDirs
): string[] {
  let dataIdx = 0;
  let logIdx = 0;
  return files.map((f) => {
    let dir: string;
    let name: string;
    if (f.type === "L") {
      dir = dirs.log;
      name = `${database}_log${logIdx ? `_${logIdx}` : ""}.ldf`;
      logIdx++;
    } else if (dataIdx === 0) {
      dir = dirs.data;
      name = `${database}.mdf`;
      dataIdx++;
    } else {
      dir = dirs.data;
      name = `${database}_${dataIdx}.ndf`;
      dataIdx++;
    }
    const newPath = `${dir}${dir.includes("/") ? "/" : "\\"}${name}`;
    return `  MOVE N'${sqlQuoteString(f.logical)}' TO N'${sqlQuoteString(newPath)}'`;
  });
}

/**
 * Restore a .bak into `database`, relocating its files onto the target's own
 * paths (see buildMssqlMoveClauses).
 *
 * A plain batch, no TRY/CATCH: CATCH sees only the LAST error (the generic
 * Msg 3013), while sqlcmd -b passes every message (3634, 3156, 3119, 3013) on
 * to the run's error. The DB_ID guards handle a target that doesn't exist yet.
 * RESTORE errors are statement-level, so the trailing MULTI_USER still runs
 * after a failed RESTORE, in the session that holds the single-user slot (a
 * separate session could lose that slot to an app's connection pool, Msg 5064).
 */
export function mssqlRestoreQuery(
  database: string,
  source: string,
  moves: string[]
): string {
  const dbId = sqlBracketId(database);
  const dbLit = sqlQuoteString(database);
  const restoreOptions = ["REPLACE", ...moves].join(",\n  ");
  return (
    `IF DB_ID(N'${dbLit}') IS NOT NULL\n` +
    `  ALTER DATABASE [${dbId}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n` +
    `RESTORE DATABASE [${dbId}] FROM DISK = N'${sqlQuoteString(source)}' WITH\n  ${restoreOptions};\n` +
    `IF DB_ID(N'${dbLit}') IS NOT NULL\n` +
    `  ALTER DATABASE [${dbId}] SET MULTI_USER;`
  );
}

// --- Cross-server restore transfer -----------------------------------------
//
// When the source backup lives on a different DB server/service than the
// restore target (only the dbType matches), the file must be physically copied
// into the target's backup dir before the normal restore can read it. The move
// hops through Menara: extract the source file into an SSH-owned temp on the
// source host, SFTP it down to Menara, SFTP it up to the target host, then
// place it into the target's backup dir with the DB user's ownership. Streaming
// host-to-host directly isn't possible (SFTP is per-connection), and passing
// the bytes through a shell would collide with `sudo -S`'s stdin (in
// sudo-password mode; see lib/privileged).

/**
 * The slice of an environment the three builders below actually read.
 *
 * Structural rather than `EnvironmentWithServers` so a test can hand them a
 * literal instead of a full row with its 30 unrelated columns —
 * `EnvironmentWithServers` still satisfies it, so call sites are unchanged.
 */
export type CommandTargetEnvironment = {
  id: string;
  services: {
    role: string;
    serviceType: ServiceType;
    serviceName: string;
    dbType: DatabaseType | null;
    dbName: string | null;
    dbBackupPath: string | null;
    server: {
      host: string;
      username: string;
      password: string | null;
      auth: "password" | "key";
    };
  }[];
};

/**
 * Command (run on the SOURCE host as the SSH user) that writes the backup file
 * to `hostTmp`, an SSH-owned path. The db-shell wrapper `cat`s the file from
 * inside the container / as the DB OS user; the `> hostTmp` redirect runs in
 * the outer SSH-user shell so the temp ends up SSH-readable for SFTP.
 */
export function buildExtractCommand(
  environment: CommandTargetEnvironment,
  filePath: string,
  hostTmp: string
): string {
  const db = dbConfig(environment);
  const inner = buildDbShellCommand(
    db.serviceType,
    db.serviceName,
    `cat ${shq(filePath)}`,
    {
      runAsUser: dbOsUser(db.dbType),
      server: db.server,
    }
  );
  return `${inner} > ${shq(hostTmp)}`;
}

/**
 * Command (run on the TARGET host) that moves the SSH-owned `hostTmp` into the
 * target's backup dir as `dst`, owned/readable by the DB process.
 */
export function buildPlaceCommand(
  environment: CommandTargetEnvironment,
  hostTmp: string,
  dst: string
): string {
  const db = dbConfig(environment);
  const name = db.serviceName;
  if (db.serviceType === "docker") {
    return (
      `docker cp ${shq(hostTmp)} ${shq(`${name}:${dst}`)} && ` +
      `docker exec ${shq(name)} chmod 644 ${shq(dst)}`
    );
  }
  if (db.serviceType === "kubernetes") {
    // `kubectl cp` needs a pod name, not a deploy/, so stream via `exec -i`.
    const write = `cat > ${shq(dst)}`;
    return (
      `kubectl exec -i deploy/${shq(name)} -- bash -c ${shq(write)} < ${shq(hostTmp)} && ` +
      `kubectl exec deploy/${shq(name)} -- chmod 644 ${shq(dst)}`
    );
  }
  // systemd: copy in as root, then hand ownership to the DB user. A sudo
  // password only feeds sudo (the file is an argument, not stdin), so there's
  // no stdin conflict.
  const user = dbOsUser(db.dbType);
  const script =
    `cp ${shq(hostTmp)} ${shq(dst)}; ` +
    `chown ${user}:${user} ${shq(dst)}; ` +
    `chmod 644 ${shq(dst)}`;
  return privileged(`bash -c ${shq(script)}`, db.server);
}

/**
 * Command (run on the TARGET host) removing the staged copy from the backup dir
 * once the restore has consumed it, so foreign backups don't linger.
 */
export function buildRemovePlacedCommand(
  environment: CommandTargetEnvironment,
  dst: string
): string {
  const db = dbConfig(environment);
  const name = db.serviceName;
  if (db.serviceType === "docker") {
    return `docker exec ${shq(name)} rm -f ${shq(dst)}`;
  }
  if (db.serviceType === "kubernetes") {
    return `kubectl exec deploy/${shq(name)} -- rm -f ${shq(dst)}`;
  }
  return privileged(`rm -f ${shq(dst)}`, db.server);
}

// --- Scripts on stdin --------------------------------------------------------
//
// For SQL that carries a secret (a generated password), the script and every
// password travel on the command's stdin, never in argv where any user on the
// host could read them from `ps`. The first stdin line is the login's
// password, read into the engine's password variable; the rest is the script.
// Only for the TCP-authenticating engines (sqlcmd, the MySQL client), which
// need no `runAsUser`, so no `sudo -S` competes for stdin.

/**
 * Wrap `inner` for the service type with stdin attached (`docker exec -i`,
 * `kubectl exec -i`, a plain `bash -c` on systemd).
 */
export function dbStdinShellCommand(
  serviceType: ServiceType,
  serviceName: string,
  inner: string
): string {
  if (serviceType === "docker") {
    return `docker exec -i ${shq(serviceName)} bash -c ${shq(inner)}`;
  }
  if (serviceType === "kubernetes") {
    return `kubectl exec -i deploy/${shq(serviceName)} -- bash -c ${shq(inner)}`;
  }
  return `bash -c ${shq(inner)}`;
}

/**
 * sqlcmd as `user`, its password read from the first stdin line into
 * SQLCMDPASSWORD (which sqlcmd reads instead of `-P`), the script from the
 * rest of stdin. Same binary probe and flags as buildSqlcmdCommand, plus
 * `-x`: no scripting-variable substitution, so a `$(…)` in a database or
 * login name (or anywhere in the script) is never expanded, least of all to
 * an environment variable such as SQLCMDPASSWORD.
 */
export function sqlcmdStdinCommand(
  user: string,
  serviceType: ServiceType,
  serviceName: string,
  extraArgs: string[] = []
): string {
  const args = [
    "-S",
    "localhost",
    "-U",
    user,
    "-C",
    "-b",
    "-r0",
    ...(extraArgs.includes("-x") ? [] : ["-x"]),
    ...extraArgs,
  ]
    .map(shq)
    .join(" ");
  const inner =
    "IFS= read -r SQLCMDPASSWORD || exit 1; export SQLCMDPASSWORD; " +
    "for p in /opt/mssql-tools18/bin/sqlcmd /opt/mssql-tools/bin/sqlcmd; do " +
    `[ -x "$p" ] && exec "$p" ${args}; done; exec sqlcmd ${args}`;
  return dbStdinShellCommand(serviceType, serviceName, inner);
}

/**
 * The MySQL/MariaDB client as `user`, its password read from the first stdin
 * line into MYSQL_PWD, the script from the rest of stdin.
 */
export function mysqlStdinCommand(
  user: string,
  serviceType: ServiceType,
  serviceName: string,
  extraArgs: string[] = []
): string {
  const args = extraArgs.map(shq).join(" ");
  const inner =
    `${MYSQL_CLIENT_RESOLVE}; ` +
    "IFS= read -r MYSQL_PWD || exit 1; export MYSQL_PWD; " +
    `"$MYSQL" ${mysqlConnectionFlags(user)}${args ? ` ${args}` : ""}`;
  return dbStdinShellCommand(serviceType, serviceName, inner);
}
