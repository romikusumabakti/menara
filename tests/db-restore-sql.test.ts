import { describe, expect, it } from "vitest";
import {
  type MssqlDatabaseState,
  mssqlDropScratchQuery,
  mssqlExchangeRecovery,
  mssqlExchangeSteps,
  mssqlRenameStateQuery,
  mssqlSwapRecovery,
  mssqlSwapSteps,
  parseMssqlRenameState,
  pgCopyDatabaseSettingsSql,
  pgCreateScratchSql,
  pgDropDatabaseIfExistsSql,
  pgExchangeSql,
  pgFinalizeDatabaseSql,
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
    expect(sql).toContain("TABLESPACE %I");
    expect(sql).toContain("t.spcname = 'pg_default'");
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

  it("never emits a stored value as SQL text", () => {
    // Plain settings: one literal. List settings: one literal per element.
    expect(sql).toContain("ELSE quote_literal(p.raw) END AS value");
    expect(sql).toContain("string_agg(quote_literal(");
    expect(sql).not.toMatch(/ELSE p\.raw/);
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

describe("pgSwapSql with an older previous copy", () => {
  it("ends sessions on all three, then retires previous before the swap, in one transaction", () => {
    expect(
      pgSwapSql("acme", "acme__restoring_1", "acme__previous", "acme__retiring")
    ).toBe(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity " +
        "WHERE datname IN ('acme', 'acme__restoring_1', 'acme__previous') AND pid <> pg_backend_pid();\n" +
        "BEGIN;\n" +
        'ALTER DATABASE "acme__previous" RENAME TO "acme__retiring";\n' +
        'ALTER DATABASE "acme" RENAME TO "acme__previous";\n' +
        'ALTER DATABASE "acme__restoring_1" RENAME TO "acme";\n' +
        "COMMIT;"
    );
  });
});

describe("pgFinalizeDatabaseSql", () => {
  const sql = pgFinalizeDatabaseSql("acme", "acme__restoring_1");

  it("re-applies security labels, ALLOW_CONNECTIONS and IS_TEMPLATE", () => {
    expect(sql).toContain("SECURITY LABEL FOR %I ON DATABASE %I IS %L");
    expect(sql).toContain("pg_shseclabel");
    expect(sql).toContain("ALLOW_CONNECTIONS false");
    expect(sql).toContain("NOT d.datallowconn");
    expect(sql).toContain("IS_TEMPLATE true");
    expect(sql).toContain("d.datistemplate");
    expect(sql.match(/\\gexec$/gm)).toHaveLength(3);
    // IS_TEMPLATE last: nothing after it needs the database to be ordinary.
    expect(sql.indexOf("IS_TEMPLATE")).toBeGreaterThan(
      sql.indexOf("ALLOW_CONNECTIONS")
    );
  });
});

describe("pgDropDatabaseIfExistsSql", () => {
  it("clears a template flag, then drops with FORCE and quotes", () => {
    const sql = pgDropDatabaseIfExistsSql(`${ODD}__previous`);
    expect(sql).toContain(
      `WHERE datname = 'ac"me''x]__previous' AND datistemplate \\gexec`
    );
    expect(
      sql.endsWith(
        `DROP DATABASE IF EXISTS "ac""me'x]__previous" WITH (FORCE);`
      )
    ).toBe(true);
  });

  it.each(["acme", "acme_previous", `acme_previous_20261205070809.sql.gz`])(
    "refuses to drop %s",
    (name) => {
      expect(() => pgDropDatabaseIfExistsSql(name)).toThrow(
        /not a restore artifact/
      );
    }
  );

  it.each([
    "acme__previous",
    "acme__restoring_20261205070809",
    "acme__swapping",
    "acme__retiring",
  ])("drops %s", (name) => {
    expect(() => pgDropDatabaseIfExistsSql(name)).not.toThrow();
  });
});

const STEP_TAIL =
  "BEGIN TRY\n" +
  "  ALTER DATABASE [acme__previous] SET MULTI_USER;\n" +
  "END TRY\n" +
  "BEGIN CATCH\n" +
  "  PRINT 'MULTI_USER not restored after the rename';\n" +
  "END CATCH;";

describe("mssqlSwapSteps", () => {
  const s = mssqlSwapSteps("acme", "acme__restoring_1", "acme__previous");

  it("renames D away first, then the scratch in", () => {
    expect(s).toHaveLength(2);
    expect(s[0]).toContain(
      "ALTER DATABASE [acme] MODIFY NAME = [acme__previous];"
    );
    expect(s[1]).toContain(
      "ALTER DATABASE [acme__restoring_1] MODIFY NAME = [acme];"
    );
  });

  it("retires an older previous copy first when given", () => {
    const r = mssqlSwapSteps(
      "acme",
      "acme__restoring_1",
      "acme__previous",
      "acme__retiring"
    );
    expect(r).toHaveLength(3);
    expect(r[0]).toContain(
      "ALTER DATABASE [acme__previous] MODIFY NAME = [acme__retiring];"
    );
    expect(r[1]).toContain(
      "ALTER DATABASE [acme] MODIFY NAME = [acme__previous];"
    );
    expect(r[2]).toContain(
      "ALTER DATABASE [acme__restoring_1] MODIFY NAME = [acme];"
    );
  });

  it("puts D back to MULTI_USER when MODIFY NAME fails; a failing trailing MULTI_USER does not fail the step", () => {
    expect(s[0]).toBe(
      "ALTER DATABASE [acme] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n" +
        "BEGIN TRY\n" +
        "  ALTER DATABASE [acme] MODIFY NAME = [acme__previous];\n" +
        "END TRY\n" +
        "BEGIN CATCH\n" +
        "  ALTER DATABASE [acme] SET MULTI_USER;\n" +
        "  THROW;\n" +
        "END CATCH;\n" +
        STEP_TAIL
    );
  });

  it("doubles closing brackets", () => {
    const odd = mssqlSwapSteps(ODD, `${ODD}_s`, `${ODD}_p`);
    expect(odd[0]).toContain(`[ac"me'x]]] MODIFY NAME = [ac"me'x]]_p]`);
  });
});

describe("mssqlExchangeSteps", () => {
  it("rotates D, previous and the temporary name in three steps", () => {
    const steps = mssqlExchangeSteps(
      "acme",
      "acme__previous",
      "acme__swapping"
    );
    expect(steps).toHaveLength(3);
    expect(steps[0]).toContain("[acme] MODIFY NAME = [acme__swapping]");
    expect(steps[1]).toContain("[acme__previous] MODIFY NAME = [acme]");
    expect(steps[2]).toContain(
      "[acme__swapping] MODIFY NAME = [acme__previous]"
    );
  });
});

describe("mssqlRenameStateQuery / parseMssqlRenameState", () => {
  it("selects name, id, state and user access for the given names", () => {
    expect(mssqlRenameStateQuery(["acme", ODD])).toBe(
      "SET NOCOUNT ON;\n" +
        "SELECT name, database_id, state_desc, user_access_desc FROM sys.databases " +
        `WHERE name IN (N'acme', N'ac"me''x]');`
    );
  });

  it("parses ~-separated rows and skips noise", () => {
    expect(
      parseMssqlRenameState(
        "acme~5~ONLINE~MULTI_USER\nac~me__previous~7~RESTORING~SINGLE_USER  \n\n(2 rows affected)\n"
      )
    ).toEqual([
      {
        name: "acme",
        databaseId: 5,
        state: "ONLINE",
        userAccess: "MULTI_USER",
      },
      {
        name: "ac~me__previous",
        databaseId: 7,
        state: "RESTORING",
        userAccess: "SINGLE_USER",
      },
    ]);
  });
});

const db = (
  name: string,
  databaseId: number,
  userAccess = "MULTI_USER"
): MssqlDatabaseState => ({ name, databaseId, state: "ONLINE", userAccess });

describe("mssqlSwapRecovery", () => {
  const recover = (states: MssqlDatabaseState[]) =>
    mssqlSwapRecovery("acme", "acme__restoring_1", "acme__previous", states);

  it("reads the state from the names that exist", () => {
    expect(recover([db("acme", 5), db("acme__restoring_1", 6)])).toEqual({
      state: "before",
      script: "",
    });
    expect(recover([db("acme", 6), db("acme__previous", 5)])).toEqual({
      state: "after",
      script: "",
    });
    const half = recover([db("acme__restoring_1", 6), db("acme__previous", 5)]);
    expect(half?.state).toBe("partial");
    expect(half?.script).toContain(
      "ALTER DATABASE [acme__previous] MODIFY NAME = [acme];"
    );
  });

  it("compares names case-insensitively", () => {
    expect(recover([db("ACME", 5), db("Acme__Restoring_1", 6)])?.state).toBe(
      "before"
    );
  });

  it("puts a database left in SINGLE_USER back to MULTI_USER", () => {
    expect(
      recover([db("acme", 5, "SINGLE_USER"), db("acme__restoring_1", 6)])
        ?.script
    ).toBe("ALTER DATABASE [acme] SET MULTI_USER;");
  });

  it("returns null for a state it does not know", () => {
    expect(recover([db("acme__restoring_1", 6)])).toBeNull();
    expect(
      recover([
        db("acme", 5),
        db("acme__restoring_1", 6),
        db("acme__previous", 4),
      ])
    ).toBeNull();
  });
});

describe("mssqlSwapRecovery with an older previous copy", () => {
  const recover = (states: MssqlDatabaseState[]) =>
    mssqlSwapRecovery(
      "acme",
      "acme__restoring_1",
      "acme__previous",
      states,
      "acme__retiring"
    );

  it("knows before and after from the names", () => {
    expect(
      recover([
        db("acme", 5),
        db("acme__restoring_1", 6),
        db("acme__previous", 4),
      ])
    ).toEqual({ state: "before", script: "" });
    expect(
      recover([db("acme", 6), db("acme__previous", 5), db("acme__retiring", 4)])
    ).toEqual({ state: "after", script: "" });
  });

  it("renames retiring back after the first step", () => {
    const r = recover([
      db("acme", 5),
      db("acme__restoring_1", 6),
      db("acme__retiring", 4),
    ]);
    expect(r?.state).toBe("partial");
    expect(r?.script).toContain(
      "ALTER DATABASE [acme__retiring] MODIFY NAME = [acme__previous];"
    );
    expect(r?.script).not.toContain("MODIFY NAME = [acme];");
  });

  it("puts D and previous back, in order, after the second step", () => {
    const r = recover([
      db("acme__restoring_1", 6),
      db("acme__previous", 5),
      db("acme__retiring", 4),
    ]);
    expect(r?.state).toBe("partial");
    const script = r?.script ?? "";
    const home = script.indexOf("[acme__previous] MODIFY NAME = [acme];");
    const back = script.indexOf(
      "[acme__retiring] MODIFY NAME = [acme__previous];"
    );
    expect(home).toBeGreaterThan(-1);
    expect(back).toBeGreaterThan(home);
  });

  it("returns null for a state it does not know", () => {
    expect(recover([db("acme", 5), db("acme__retiring", 4)])).toBeNull();
  });
});

describe("mssqlExchangeRecovery", () => {
  const recover = (states: MssqlDatabaseState[]) =>
    mssqlExchangeRecovery(
      "acme",
      "acme__previous",
      "acme__swapping",
      states,
      5
    );

  it("tells not-started from done by D's database_id", () => {
    expect(recover([db("acme", 5), db("acme__previous", 6)])?.state).toBe(
      "before"
    );
    expect(recover([db("acme", 6), db("acme__previous", 5)])?.state).toBe(
      "after"
    );
    expect(recover([db("acme", 7), db("acme__previous", 6)])).toBeNull();
  });

  it("puts the names back after one step", () => {
    const r = recover([db("acme__swapping", 5), db("acme__previous", 6)]);
    expect(r?.state).toBe("partial");
    expect(r?.script).toContain(
      "ALTER DATABASE [acme__swapping] MODIFY NAME = [acme];"
    );
  });

  it("puts the names back after two steps, in order", () => {
    const r = recover([db("acme__swapping", 5), db("acme", 6)]);
    expect(r?.state).toBe("partial");
    const script = r?.script ?? "";
    const back = script.indexOf("[acme] MODIFY NAME = [acme__previous]");
    const home = script.indexOf("[acme__swapping] MODIFY NAME = [acme]");
    expect(back).toBeGreaterThan(-1);
    expect(home).toBeGreaterThan(back);
  });

  it("returns null when tmp is not the original D", () => {
    expect(
      recover([db("acme__swapping", 9), db("acme__previous", 6)])
    ).toBeNull();
  });
});

describe("mssqlDropScratchQuery", () => {
  it("only sets SINGLE_USER when the database is ONLINE", () => {
    expect(mssqlDropScratchQuery(`${ODD}__restoring_20261205070809`)).toBe(
      `IF DB_ID(N'ac"me''x]__restoring_20261205070809') IS NOT NULL\n` +
        "BEGIN\n" +
        `  IF (SELECT state_desc FROM sys.databases WHERE name = N'ac"me''x]__restoring_20261205070809') = N'ONLINE'\n` +
        `    ALTER DATABASE [ac"me'x]]__restoring_20261205070809] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;\n` +
        `  DROP DATABASE [ac"me'x]]__restoring_20261205070809];\n` +
        "END;"
    );
  });

  it("refuses a name that is not a restore artifact", () => {
    expect(() => mssqlDropScratchQuery("acme")).toThrow(
      /not a restore artifact/
    );
  });
});
