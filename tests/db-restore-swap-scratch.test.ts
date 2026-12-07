import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  exchangeTempName,
  previousName,
  retiringName,
  scratchName,
} from "@/lib/db-restore/names";
import {
  pgCopyDatabaseSettingsSql,
  pgCreateScratchSql,
  pgDropDatabaseIfExistsSql,
  pgExchangeSql,
  pgFinalizeDatabaseSql,
  pgSwapSql,
} from "@/lib/db-restore/sql";
import { pgPsqlPipeline, pgQuoteId, pgQuoteLiteral } from "@/lib/jobs/commands";

// The restore-to-the-side SQL against a real Postgres: the local
// menara-postgres container only. Every script runs exactly as a job runs it
// on a database host — `sh -c "printf … | psql -v ON_ERROR_STOP=on -U
// postgres -d postgres"` — here through `podman exec`, so `\gexec`, the
// shell quoting and ON_ERROR_STOP are what is under test. Creates and drops
// acme_restore_test* databases and roles only.
//
//   SAFE_RESTORE_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/db-restore-swap-scratch.test.ts
const enabled = process.env.SAFE_RESTORE_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const PREFIX = "acme_restore_test";
const OWNER = `${PREFIX}_owner`;
const APP = `${PREFIX}_app`;
const GRANTOR = `${PREFIX}_grantor`;
const READER = `${PREFIX}_reader`;
// Must never come to exist: the role a planted setting tries to create.
const PWNED = `${PREFIX}_pwned`;
const ROLES = [PWNED, READER, GRANTOR, APP, OWNER];
const TABLESPACE = `${PREFIX}_ts`;
const TABLESPACE_DIR = `/tmp/${PREFIX}_ts`;

/** A script through the same pipeline the jobs use. */
function script(sql: string) {
  const r = spawnSync(
    "podman",
    ["exec", "-i", CONTAINER, "sh", "-c", pgPsqlPipeline(sql)],
    { encoding: "utf8" }
  );
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function run(sql: string): void {
  const r = script(sql);
  if (r.status !== 0) throw new Error(`psql exited ${r.status}: ${r.stderr}`);
}

/** One value from a query, unaligned. */
function value(sql: string, db = "postgres"): string {
  const r = spawnSync(
    "podman",
    [
      "exec",
      CONTAINER,
      "psql",
      "-X",
      "-At",
      "-v",
      "ON_ERROR_STOP=on",
      "-U",
      "postgres",
      "-d",
      db,
      "-c",
      sql,
    ],
    { encoding: "utf8" }
  );
  if (r.status !== 0) throw new Error(`psql exited ${r.status}: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * Everything a scratch must share with D: owner, encoding, locale,
 * tablespace, template / allow-connections flags, the connection limit, the
 * ACL, the comment and the settings rows (role name +
 * setting, so per-role rows compare by role).
 */
function props(name: string): unknown {
  return JSON.parse(
    value(`select json_build_object(
      'owner', pg_get_userbyid(d.datdba),
      'enc', pg_encoding_to_char(d.encoding),
      'collate', d.datcollate, 'ctype', d.datctype,
      'provider', d.datlocprovider, 'locale', d.datlocale,
      'rules', d.daticurules, 'connlimit', d.datconnlimit,
      'tablespace', (select spcname from pg_tablespace where oid = d.dattablespace),
      'template', d.datistemplate, 'allowconn', d.datallowconn,
      'acl', (select array_agg(a::text order by a::text) from unnest(d.datacl) a),
      'comment', shobj_description(d.oid, 'pg_database'),
      'settings', (select array_agg(x order by x) from (
          select case when s.setrole = 0 then '' else pg_get_userbyid(s.setrole) end
            || ':' || c as x
          from pg_db_role_setting s, unnest(s.setconfig) c
          where s.setdatabase = d.oid) t))
      from pg_database d where d.datname = ${pgQuoteLiteral(name)}`)
  );
}

function tables(db: string): string {
  return value(
    "select string_agg(table_name || '=' || (xpath('/row/n/text()', " +
      "query_to_xml('select count(*) as n from ' || quote_ident(table_name), false, true, '')))[1]::text, ',' " +
      "order by table_name) from information_schema.tables where table_schema = 'public'",
    db
  );
}

function exists(name: string): boolean {
  return (
    value(
      `select count(*) from pg_database where datname = ${pgQuoteLiteral(name)}`
    ) === "1"
  );
}

function dropAll(): void {
  const names = value(
    `select string_agg(datname, E'\\n') from pg_database where starts_with(datname, ${pgQuoteLiteral(PREFIX)})`
  );
  // Not pgDropDatabaseIfExistsSql: it refuses names that are not artifacts.
  for (const n of names.split("\n").filter(Boolean)) {
    run(
      `ALTER DATABASE ${pgQuoteId(n)} IS_TEMPLATE false;\n` +
        `DROP DATABASE ${pgQuoteId(n)} WITH (FORCE);`
    );
  }
  run(`DROP TABLESPACE IF EXISTS ${pgQuoteId(TABLESPACE)};`);
  for (const r of ROLES) run(`DROP ROLE IF EXISTS ${pgQuoteId(r)};`);
  spawnSync("podman", ["exec", CONTAINER, "rm", "-rf", TABLESPACE_DIR]);
}

function roleExists(name: string): boolean {
  return (
    value(
      `select count(*) from pg_roles where rolname = ${pgQuoteLiteral(name)}`
    ) === "1"
  );
}

function settingsOf(name: string): string[] {
  const out = value(
    `select string_agg(c, E'\\n' order by c) from pg_db_role_setting s
      join pg_database d on d.oid = s.setdatabase, unnest(s.setconfig) c
      where d.datname = ${pgQuoteLiteral(name)} and s.setrole = 0`
  );
  return out.split("\n");
}

/** D with owner, settings (wide, per role, list, custom), ACL and data. */
function createSource(d: string, create: string): void {
  const id = pgQuoteId(d);
  run(
    [
      `${create};`,
      `ALTER DATABASE ${id} SET work_mem = '8MB';`,
      `ALTER DATABASE ${id} SET search_path = "$user", public, "Odd Schema";`,
      `ALTER DATABASE ${id} SET acme.tenant = 'o''k';`,
      `ALTER ROLE ${pgQuoteId(APP)} IN DATABASE ${id} SET statement_timeout = '5s';`,
      `ALTER ROLE ${pgQuoteId(READER)} IN DATABASE ${id} SET search_path = '';`,
      `ALTER DATABASE ${id} WITH CONNECTION LIMIT 50;`,
      `COMMENT ON DATABASE ${id} IS 'ACME ''live''';`,
      `REVOKE ALL ON DATABASE ${id} FROM PUBLIC;`,
      `GRANT CONNECT, TEMPORARY ON DATABASE ${id} TO ${pgQuoteId(APP)};`,
      `GRANT CONNECT ON DATABASE ${id} TO ${pgQuoteId(GRANTOR)} WITH GRANT OPTION;`,
      `SET ROLE ${pgQuoteId(GRANTOR)};`,
      `GRANT CONNECT ON DATABASE ${id} TO ${pgQuoteId(READER)};`,
      `RESET ROLE;`,
    ].join("\n")
  );
  value("create table old_data(id int); insert into old_data values (1)", d);
}

/**
 * The job's order: create the scratch, load it, copy settings and grants,
 * finalize, swap. Returns the names used and the scratch's properties just
 * before the swap.
 */
function restoreToSide(d: string) {
  const scratch = scratchName("postgres", d, new Date());
  const previous = previousName("postgres", d);
  run(pgCreateScratchSql(d, scratch));
  value(
    "create table new_data(id int); insert into new_data values (1), (2)",
    scratch
  );
  run(pgCopyDatabaseSettingsSql(d, scratch));
  run(pgFinalizeDatabaseSql(d, scratch));
  const copied = props(scratch);
  run(pgSwapSql(d, scratch, previous));
  return { scratch, previous, copied };
}

describe.skipIf(!enabled)("safe restore SQL on a real Postgres", () => {
  beforeAll(() => {
    dropAll();
    run(
      [
        `CREATE ROLE ${pgQuoteId(OWNER)};`,
        `CREATE ROLE ${pgQuoteId(APP)};`,
        `CREATE ROLE ${pgQuoteId(GRANTOR)};`,
        `CREATE ROLE ${pgQuoteId(READER)};`,
      ].join("\n")
    );
  });
  afterAll(() => {
    dropAll();
  });

  it("restores to the side and swaps, keeping settings and grants", () => {
    const d = PREFIX;
    createSource(
      d,
      `CREATE DATABASE ${pgQuoteId(d)} OWNER ${pgQuoteId(OWNER)} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`
    );
    const before = props(d);
    const { scratch, previous, copied } = restoreToSide(d);

    expect(copied).toEqual(before);
    expect(props(d)).toEqual(before);
    expect(tables(d)).toBe("new_data=2");
    expect(tables(previous)).toBe("old_data=1");
    expect(exists(scratch)).toBe(false);
    // The settings moved with the old database too (they follow the OID).
    expect(props(previous)).toEqual(before);

    // Undo: exchange twice and everything is back.
    const tmp = exchangeTempName("postgres", d);
    run(pgExchangeSql(d, previous, tmp));
    expect(tables(d)).toBe("old_data=1");
    expect(tables(previous)).toBe("new_data=2");
    expect(exists(tmp)).toBe(false);
    run(pgExchangeSql(d, previous, tmp));
    expect(tables(d)).toBe("new_data=2");
    expect(tables(previous)).toBe("old_data=1");
    expect(props(d)).toEqual(before);
  });

  it("copies ICU locale and rules for a name that needs quoting", () => {
    const d = `${PREFIX}_Q"'$x`;
    createSource(
      d,
      `CREATE DATABASE ${pgQuoteId(d)} OWNER ${pgQuoteId(OWNER)} TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C' LOCALE_PROVIDER icu ICU_LOCALE 'en-US' ICU_RULES '&a < g'`
    );
    const before = props(d) as Record<string, unknown>;
    expect(before.provider).toBe("i");
    expect(before.rules).toBe("&a < g");
    const { previous, copied } = restoreToSide(d);
    expect(copied).toEqual(before);
    expect(props(d)).toEqual(before);
    expect(tables(d)).toBe("new_data=2");
    expect(tables(previous)).toBe("old_data=1");
  });

  it("copies the builtin locale provider", () => {
    const d = `${PREFIX}_builtin`;
    createSource(
      d,
      `CREATE DATABASE ${pgQuoteId(d)} OWNER ${pgQuoteId(OWNER)} TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C' LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8'`
    );
    const before = props(d) as Record<string, unknown>;
    expect(before.provider).toBe("b");
    const scratch = scratchName("postgres", d, new Date());
    run(pgCreateScratchSql(d, scratch));
    run(pgCopyDatabaseSettingsSql(d, scratch));
    run(pgFinalizeDatabaseSql(d, scratch));
    expect(props(scratch)).toEqual(before);
  });

  it("never runs a planted setting value as SQL, and keeps the value", () => {
    const d = `${PREFIX}_planted`;
    const id = pgQuoteId(d);
    run(
      `CREATE DATABASE ${id} OWNER ${pgQuoteId(OWNER)};\n` +
        // As the owner, not a superuser: plant raw text into a list setting
        // (set_config skips Postgres' own quoting) and a plain one.
        `SET ROLE ${pgQuoteId(OWNER)};\n` +
        `SELECT set_config('search_path', ${pgQuoteLiteral(`x;CREATE/**/ROLE/**/${PWNED};--`)}, false);\n` +
        `ALTER DATABASE ${id} SET search_path FROM CURRENT;\n` +
        `SELECT set_config('application_name', ${pgQuoteLiteral(`'; CREATE ROLE ${PWNED}; --`)}, false);\n` +
        `ALTER DATABASE ${id} SET application_name FROM CURRENT;\n` +
        "RESET ROLE;"
    );
    expect(settingsOf(d)).toContain(
      `search_path=x;CREATE/**/ROLE/**/${PWNED};--`
    );
    restoreToSide(d);
    expect(roleExists(PWNED)).toBe(false);
    // The list element survives, in Postgres' canonical quoted form.
    expect(settingsOf(d)).toEqual([
      `application_name='; CREATE ROLE ${PWNED}; --`,
      `search_path="x;CREATE/**/ROLE/**/${PWNED};--"`,
    ]);
  });

  it("copies the tablespace, IS_TEMPLATE and ALLOW_CONNECTIONS; the drop clears the template flag", () => {
    const mk = spawnSync("podman", [
      "exec",
      CONTAINER,
      "sh",
      "-c",
      `mkdir -p ${TABLESPACE_DIR} && chown postgres:postgres ${TABLESPACE_DIR}`,
    ]);
    expect(mk.status).toBe(0);
    run(
      `CREATE TABLESPACE ${pgQuoteId(TABLESPACE)} LOCATION ${pgQuoteLiteral(TABLESPACE_DIR)};`
    );
    const d = `${PREFIX}_tmpl`;
    run(
      `CREATE DATABASE ${pgQuoteId(d)} OWNER ${pgQuoteId(OWNER)} TABLESPACE ${pgQuoteId(TABLESPACE)};`
    );
    value("create table old_data(id int); insert into old_data values (1)", d);
    run(
      `ALTER DATABASE ${pgQuoteId(d)} IS_TEMPLATE true;\n` +
        `ALTER DATABASE ${pgQuoteId(d)} ALLOW_CONNECTIONS false;`
    );
    const before = props(d) as Record<string, unknown>;
    expect(before).toMatchObject({
      tablespace: TABLESPACE,
      template: true,
      allowconn: false,
    });
    const { previous, copied } = restoreToSide(d);
    expect(copied).toEqual(before);
    expect(props(d)).toEqual(before);
    expect(props(previous)).toEqual(before);
    run(pgDropDatabaseIfExistsSql(previous));
    expect(exists(previous)).toBe(false);
  });

  it("stops with a non-zero exit when the source is missing or the scratch exists", () => {
    const missing = script(
      pgCreateScratchSql(`${PREFIX}_missing`, `${PREFIX}_missing__restoring_1`)
    );
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("does not exist");
    expect(exists(`${PREFIX}_missing__restoring_1`)).toBe(false);

    const d = `${PREFIX}_twice`;
    run(`CREATE DATABASE ${pgQuoteId(d)};`);
    const scratch = `${d}__restoring_1`;
    run(pgCreateScratchSql(d, scratch));
    const again = script(pgCreateScratchSql(d, scratch));
    expect(again.status).not.toBe(0);
    expect(again.stderr).toContain("already exists");
  });

  it("leaves both databases untouched when the swap cannot rename", () => {
    const d = `${PREFIX}_blocked`;
    run(`CREATE DATABASE ${pgQuoteId(d)};`);
    const scratch = `${d}__restoring_1`;
    run(`CREATE DATABASE ${pgQuoteId(scratch)};`);
    // A real database already holds the previous name: the rename fails
    // inside the transaction and nothing changes.
    const previous = previousName("postgres", d);
    run(`CREATE DATABASE ${pgQuoteId(previous)};`);
    const r = script(pgSwapSql(d, scratch, previous));
    expect(r.status).not.toBe(0);
    expect(exists(d)).toBe(true);
    expect(exists(scratch)).toBe(true);
    expect(exists(previous)).toBe(true);
  });

  it("swaps with an older previous copy present, retiring it and dropping nothing", () => {
    const d = `${PREFIX}_retire`;
    const previous = previousName("postgres", d);
    const retiring = retiringName("postgres", d);
    const scratch = scratchName("postgres", d, new Date());
    run(`CREATE DATABASE ${pgQuoteId(d)};`);
    value(
      "create table live_data(id int); insert into live_data values (1)",
      d
    );
    run(`CREATE DATABASE ${pgQuoteId(previous)};`);
    value(
      "create table older_data(id int); insert into older_data values (1), (2), (3)",
      previous
    );
    run(pgCreateScratchSql(d, scratch));
    value(
      "create table new_data(id int); insert into new_data values (1), (2)",
      scratch
    );
    run(pgCopyDatabaseSettingsSql(d, scratch));
    run(pgFinalizeDatabaseSql(d, scratch));
    run(pgSwapSql(d, scratch, previous, retiring));
    expect(tables(d)).toBe("new_data=2");
    expect(tables(previous)).toBe("live_data=1");
    expect(tables(retiring)).toBe("older_data=3");
    expect(exists(scratch)).toBe(false);
  });

  it("rolls all three renames back when the third one fails", () => {
    const d = `${PREFIX}_third`;
    const previous = previousName("postgres", d);
    const retiring = retiringName("postgres", d);
    run(`CREATE DATABASE ${pgQuoteId(d)};`);
    value("create table live_data(id int)", d);
    run(`CREATE DATABASE ${pgQuoteId(previous)};`);
    value("create table older_data(id int)", previous);
    // The scratch is missing: the first two renames succeed, the third fails.
    const r = script(pgSwapSql(d, `${d}__restoring_1`, previous, retiring));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("does not exist");
    expect(tables(d)).toBe("live_data=0");
    expect(tables(previous)).toBe("older_data=0");
    expect(exists(retiring)).toBe(false);
  });

  it("rolls the first rename back when the second one fails", () => {
    const d = `${PREFIX}_second`;
    run(`CREATE DATABASE ${pgQuoteId(d)};`);
    const previous = previousName("postgres", d);
    // The scratch is missing: D → previous succeeds, scratch → D fails.
    const r = script(pgSwapSql(d, `${d}__restoring_1`, previous));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("does not exist");
    expect(exists(d)).toBe(true);
    expect(exists(previous)).toBe(false);
  });
});
