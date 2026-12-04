import { describe, expect, it } from "vitest";
import {
  mssqlDropScratchQuery,
  mssqlExchangeSteps,
  mssqlSwapSteps,
  pgCopyDatabaseSettingsSql,
  pgCreateScratchSql,
  pgDropDatabaseIfExistsSql,
  pgExchangeSql,
  pgSwapSql,
} from "@/lib/db-restore/sql";

// A name that needs quoting in every dialect.
const ODD = `ac"me'x]`;

describe("pgCreateScratchSql", () => {
  const sql = pgCreateScratchSql("acme", "acme__restoring_1");

  it("fails when the source database is missing", () => {
    expect(sql).toMatch(/^DO '.*RAISE EXCEPTION/s);
  });

  it("builds CREATE DATABASE from pg_database via \\gexec", () => {
    expect(sql).toContain("TEMPLATE template0");
    expect(sql).toContain("pg_get_userbyid(d.datdba)");
    expect(sql).toContain("pg_encoding_to_char(d.encoding)");
    expect(sql).toContain("LC_COLLATE %L LC_CTYPE %L");
    expect(sql).toContain("LOCALE_PROVIDER icu ICU_LOCALE %L");
    expect(sql).toContain("LOCALE_PROVIDER builtin BUILTIN_LOCALE %L");
    expect(sql).toContain("ICU_RULES %L");
    expect(sql).toContain("WHERE d.datname = 'acme'");
    expect(sql.trimEnd().endsWith("\\gexec")).toBe(true);
  });

  it("passes the scratch name to format() as a literal, never inline", () => {
    const odd = pgCreateScratchSql(ODD, `${ODD}__restoring_1`);
    expect(odd).toContain(`'ac"me''x]__restoring_1'`);
    expect(odd).toContain(`d.datname = 'ac"me''x]'`);
    // The DO body is itself a literal, so the quote inside is doubled twice.
    expect(odd).toContain(`datname = ''ac"me''''x]''`);
  });
});

describe("pgCopyDatabaseSettingsSql", () => {
  const sql = pgCopyDatabaseSettingsSql("acme", "acme__restoring_1");

  it("re-applies database-wide and per-role settings", () => {
    expect(sql).toContain("pg_db_role_setting");
    expect(sql).toContain("ALTER DATABASE %I SET %I TO %s");
    expect(sql).toContain("ALTER ROLE %I IN DATABASE %I SET %I TO %s");
  });

  it("resets the scratch ACL and regrants every datacl entry", () => {
    expect(sql).toContain("REVOKE ALL ON DATABASE %I FROM PUBLIC, %I");
    expect(sql).toContain("aclexplode(d.datacl)");
    expect(sql).toContain("GRANT %s ON DATABASE %I TO %s%s");
  });

  it("copies the connection limit and the comment", () => {
    expect(sql).toContain("CONNECTION LIMIT");
    expect(sql).toContain("COMMENT ON DATABASE %I IS %L");
  });

  it("runs every generated statement through \\gexec", () => {
    const selects = sql.match(/^SELECT /gm)?.length ?? 0;
    const gexecs = sql.match(/\\gexec$/gm)?.length ?? 0;
    expect(selects).toBeGreaterThan(0);
    expect(gexecs).toBe(selects);
  });

  it("quotes odd names as literals", () => {
    const odd = pgCopyDatabaseSettingsSql(ODD, `${ODD}__restoring_1`);
    expect(odd).toContain(`'ac"me''x]__restoring_1'`);
    expect(odd).not.toContain(`"ac"me`);
  });
});

describe("pgSwapSql", () => {
  it("ends sessions on both, then renames both in one transaction", () => {
    expect(pgSwapSql("acme", "acme__restoring_1", "acme__previous")).toBe(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity " +
        "WHERE datname IN ('acme', 'acme__restoring_1') AND pid <> pg_backend_pid();\n" +
        "BEGIN;\n" +
        'ALTER DATABASE "acme" RENAME TO "acme__previous";\n' +
        'ALTER DATABASE "acme__restoring_1" RENAME TO "acme";\n' +
        "COMMIT;"
    );
  });

  it("quotes identifiers and literals", () => {
    const sql = pgSwapSql(ODD, `${ODD}_s`, `${ODD}_p`);
    expect(sql).toContain(`IN ('ac"me''x]', 'ac"me''x]_s')`);
    expect(sql).toContain(
      `ALTER DATABASE "ac""me'x]" RENAME TO "ac""me'x]_p";`
    );
  });
});

describe("pgExchangeSql", () => {
  it("rotates through the temporary name in one transaction", () => {
    expect(pgExchangeSql("acme", "acme__previous", "acme__swapping")).toBe(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity " +
        "WHERE datname IN ('acme', 'acme__previous') AND pid <> pg_backend_pid();\n" +
        "BEGIN;\n" +
        'ALTER DATABASE "acme" RENAME TO "acme__swapping";\n' +
        'ALTER DATABASE "acme__previous" RENAME TO "acme";\n' +
        'ALTER DATABASE "acme__swapping" RENAME TO "acme__previous";\n' +
        "COMMIT;"
    );
  });
});

describe("pgDropDatabaseIfExistsSql", () => {
  it("drops with FORCE and quotes", () => {
    expect(pgDropDatabaseIfExistsSql(ODD)).toBe(
      `DROP DATABASE IF EXISTS "ac""me'x]" WITH (FORCE);`
    );
  });
});

describe("mssqlSwapSteps", () => {
  const s = mssqlSwapSteps("acme", "acme__restoring_1", "acme__previous");

  it("renames D away first, then the scratch in", () => {
    expect(s.first).toContain(
      "ALTER DATABASE [acme] MODIFY NAME = [acme__previous];"
    );
    expect(s.second).toContain(
      "ALTER DATABASE [acme__restoring_1] MODIFY NAME = [acme];"
    );
    expect(s.compensate).toContain(
      "ALTER DATABASE [acme__previous] MODIFY NAME = [acme];"
    );
  });

  it("puts the database back to MULTI_USER when MODIFY NAME fails", () => {
    expect(s.first).toBe(
      "ALTER DATABASE [acme] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n" +
        "BEGIN TRY\n" +
        "  ALTER DATABASE [acme] MODIFY NAME = [acme__previous];\n" +
        "END TRY\n" +
        "BEGIN CATCH\n" +
        "  ALTER DATABASE [acme] SET MULTI_USER;\n" +
        "  THROW;\n" +
        "END CATCH;\n" +
        "ALTER DATABASE [acme__previous] SET MULTI_USER;"
    );
  });

  it("doubles closing brackets", () => {
    const odd = mssqlSwapSteps(ODD, `${ODD}_s`, `${ODD}_p`);
    expect(odd.first).toContain(`[ac"me'x]]] MODIFY NAME = [ac"me'x]]_p]`);
  });
});

describe("mssqlExchangeSteps", () => {
  const e = mssqlExchangeSteps("acme", "acme__previous", "acme__swapping");

  it("rotates D, previous and the temporary name in three steps", () => {
    expect(e.steps).toHaveLength(3);
    expect(e.steps[0]).toContain("[acme] MODIFY NAME = [acme__swapping]");
    expect(e.steps[1]).toContain("[acme__previous] MODIFY NAME = [acme]");
    expect(e.steps[2]).toContain(
      "[acme__swapping] MODIFY NAME = [acme__previous]"
    );
  });

  it("has, per step, the compensation for when that step fails", () => {
    expect(e.compensate).toHaveLength(3);
    expect(e.compensate[0]).toBe("");
    expect(e.compensate[1]).toContain("[acme__swapping] MODIFY NAME = [acme]");
    const c2 = e.compensate[2] ?? "";
    const back = c2.indexOf("[acme] MODIFY NAME = [acme__previous]");
    const home = c2.indexOf("[acme__swapping] MODIFY NAME = [acme]");
    expect(back).toBeGreaterThan(-1);
    expect(home).toBeGreaterThan(back);
  });
});

describe("mssqlDropScratchQuery", () => {
  it("only sets SINGLE_USER when the database is ONLINE", () => {
    expect(mssqlDropScratchQuery(ODD)).toBe(
      `IF DB_ID(N'ac"me''x]') IS NOT NULL\n` +
        "BEGIN\n" +
        `  IF (SELECT state_desc FROM sys.databases WHERE name = N'ac"me''x]') = N'ONLINE'\n` +
        `    ALTER DATABASE [ac"me'x]]] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n` +
        `  DROP DATABASE [ac"me'x]]];\n` +
        "END;"
    );
  });
});
