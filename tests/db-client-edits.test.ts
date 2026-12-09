import { describe, expect, it } from "vitest";
import {
  buildEditStatement,
  GridEditError,
  quoteIdent,
} from "@/lib/db-client/edits";

// Grid edits (spec Goal 7) become parameterized statements keyed by the
// table's primary key only: values never enter the SQL text, names are
// quoted per engine, and a table without a primary key, a key that is not
// exactly the primary key, or a column the table doesn't have is refused.

const items = {
  columns: ["id", "tenant", "label", "note"],
  primaryKey: ["tenant", "id"],
};
const table = { schema: "app", name: "items" };

describe("quoteIdent", () => {
  it("quotes and escapes per engine", () => {
    expect(quoteIdent("postgres", 'we"ird')).toBe('"we""ird"');
    expect(quoteIdent("mssql", "we]ird")).toBe("[we]]ird]");
    expect(quoteIdent("mysql", "we`ird")).toBe("`we``ird`");
  });
});

describe("buildEditStatement", () => {
  it("updates by the whole primary key with placeholders on Postgres", () => {
    const built = buildEditStatement(
      "postgres",
      {
        table,
        op: "update",
        key: { id: 7, tenant: "acme" },
        values: { label: "x'; drop table items; --", note: null },
      },
      items
    );
    expect(built.sql).toBe(
      'UPDATE "app"."items" SET "label" = $1, "note" = $2 WHERE "tenant" = $3 AND "id" = $4'
    );
    expect(built.params).toEqual(["x'; drop table items; --", null, "acme", 7]);
  });

  it("inserts with @p placeholders on SQL Server", () => {
    const built = buildEditStatement(
      "mssql",
      { table, op: "insert", values: { id: 8, tenant: "acme", label: "b" } },
      items
    );
    expect(built.sql).toBe(
      "INSERT INTO [app].[items] ([id], [tenant], [label]) VALUES (@p1, @p2, @p3)"
    );
    expect(built.params).toEqual([8, "acme", "b"]);
  });

  it("deletes by key with ? placeholders on MySQL", () => {
    const built = buildEditStatement(
      "mysql",
      { table, op: "delete", key: { tenant: "acme", id: 7 } },
      items
    );
    expect(built.sql).toBe(
      "DELETE FROM `app`.`items` WHERE `tenant` = ? AND `id` = ?"
    );
    expect(built.params).toEqual(["acme", 7]);
  });

  it("refuses a table without a primary key", () => {
    expect(() =>
      buildEditStatement(
        "postgres",
        { table, op: "delete", key: { id: 1 } },
        { columns: ["id"], primaryKey: [] }
      )
    ).toThrow(expect.objectContaining({ reason: "noPrimaryKey" }));
    // Inserts too: the grid edits only tables it can address by key.
    expect(() =>
      buildEditStatement(
        "postgres",
        { table, op: "insert", values: { id: 1 } },
        { columns: ["id"], primaryKey: [] }
      )
    ).toThrow(GridEditError);
  });

  it("refuses a key that is not exactly the primary key", () => {
    for (const key of [
      { id: 7 },
      { id: 7, tenant: "acme", label: "x" },
      { id: 7, tenant: null },
      {},
    ]) {
      expect(() =>
        buildEditStatement("postgres", { table, op: "delete", key }, items)
      ).toThrow(expect.objectContaining({ reason: "keyMismatch" }));
    }
  });

  it("reads key parts as own properties only (a column named constructor)", () => {
    const meta = {
      columns: ["constructor", "label"],
      primaryKey: ["constructor"],
    };
    expect(() =>
      buildEditStatement("postgres", { table, op: "delete", key: {} }, meta)
    ).toThrow(expect.objectContaining({ reason: "keyMismatch" }));
    const built = buildEditStatement(
      "postgres",
      { table, op: "delete", key: { constructor: 3 } },
      meta
    );
    expect(built).toEqual({
      sql: 'DELETE FROM "app"."items" WHERE "constructor" = $1',
      params: [3],
    });
    // An inherited name is not a key part either.
    expect(() =>
      buildEditStatement(
        "postgres",
        { table, op: "delete", key: { toString: 1 } },
        meta
      )
    ).toThrow(expect.objectContaining({ reason: "keyMismatch" }));
  });

  it("refuses unknown columns and empty changes", () => {
    expect(() =>
      buildEditStatement(
        "postgres",
        {
          table,
          op: "update",
          key: { id: 7, tenant: "acme" },
          values: { 'label" = 1; --': "x" },
        },
        items
      )
    ).toThrow(expect.objectContaining({ reason: "unknownColumn" }));
    expect(() =>
      buildEditStatement(
        "postgres",
        { table, op: "update", key: { id: 7, tenant: "acme" }, values: {} },
        items
      )
    ).toThrow(expect.objectContaining({ reason: "noValues" }));
    expect(() =>
      buildEditStatement("postgres", { table, op: "insert", values: {} }, items)
    ).toThrow(expect.objectContaining({ reason: "noValues" }));
  });
});

describe("typed key parameters (fix round 1)", () => {
  it("casts key parameters to the column's type where the engine would compare otherwise", () => {
    const meta = {
      columns: ["id", "code", "label"],
      primaryKey: ["id"],
      types: { id: "bigint(20) unsigned", code: "varchar(20)", label: "text" },
    };
    // MySQL compares a BIGINT with a text parameter as doubles.
    expect(
      buildEditStatement(
        "mysql",
        { table, op: "delete", key: { id: "9007199254740993" } },
        meta
      ).sql
    ).toBe("DELETE FROM `app`.`items` WHERE `id` = CAST(? AS UNSIGNED)");
    // SQL Server binds text as nvarchar: a varchar key compares under the
    // column's own collation only against a varchar parameter.
    expect(
      buildEditStatement(
        "mssql",
        {
          table,
          op: "update",
          key: { code: "a-b" },
          values: { label: "x" },
        },
        { ...meta, primaryKey: ["code"] }
      ).sql
    ).toBe(
      "UPDATE [app].[items] SET [label] = @p1 WHERE [code] = CAST(@p2 AS varchar(20))"
    );
  });

  it("leaves Postgres (typed by inference) and untyped metadata alone", () => {
    expect(
      buildEditStatement(
        "postgres",
        { table, op: "delete", key: { id: "1" } },
        { columns: ["id"], primaryKey: ["id"], types: { id: "bigint" } }
      ).sql
    ).toBe('DELETE FROM "app"."items" WHERE "id" = $1');
  });
});

describe("numeric text and typed parameters (fix round 2)", () => {
  it("recognizes numeric types only as plain scalars (no arrays, no money)", async () => {
    const { isNumericType } = await import("@/lib/db-client/edits");
    for (const type of [
      "integer",
      "bigint(20) unsigned",
      "int(11) unsigned zerofill",
      "numeric(10,2)",
      "double precision",
      "decimal(38,10)",
      "real",
    ]) {
      expect(isNumericType(type), type).toBe(true);
    }
    for (const type of [
      "integer[]",
      "numeric(10,2)[]",
      "money",
      "smallmoney",
      "interval",
      "int4range",
      "text",
    ]) {
      expect(isNumericType(type), type).toBe(false);
    }
  });

  it("accepts only whole numbers for integer types, without a sign when unsigned", async () => {
    const { numberTextFits } = await import("@/lib/db-client/edits");
    expect(numberTextFits("bigint", "-12")).toBe(true);
    expect(numberTextFits("bigint", "+9007199254740993")).toBe(true);
    for (const v of ["1.5", "1e3", " 1", ""]) {
      expect(numberTextFits("int(11)", v), v).toBe(false);
    }
    expect(numberTextFits("bigint(20) unsigned", "-1")).toBe(false);
    expect(numberTextFits("bigint(20) unsigned", "1")).toBe(true);
    expect(numberTextFits("numeric(10,2)", "-1.5e3")).toBe(true);
    expect(numberTextFits("numeric(10,2)", "abc")).toBe(false);
    // Not numeric: anything goes.
    expect(numberTextFits("text", "abc")).toBe(true);
  });

  it("SQL Server: a filter value is cast to varchar(max) (never cut), or left nvarchar when it has non-ASCII text", async () => {
    const { typedPlaceholder } = await import("@/lib/db-client/edits");
    expect(typedPlaceholder("mssql", "varchar(5)", 1)).toBe(
      "CAST(@p1 AS varchar(5))"
    );
    expect(
      typedPlaceholder("mssql", "varchar(5)", 1, { filterValue: "abcdefgh" })
    ).toBe("CAST(@p1 AS varchar(max))");
    expect(
      typedPlaceholder("mssql", "char(5)", 2, { filterValue: "abc" })
    ).toBe("CAST(@p2 AS varchar(max))");
    expect(
      typedPlaceholder("mssql", "varchar(50)", 3, { filterValue: "Çé日本" })
    ).toBe("@p3");
  });

  it("types an alias-typed key by its base type", () => {
    expect(
      buildEditStatement(
        "mssql",
        { table, op: "delete", key: { code: "a-b" } },
        {
          columns: ["code"],
          primaryKey: ["code"],
          types: { code: "varchar(20)" },
        }
      ).sql
    ).toBe("DELETE FROM [app].[items] WHERE [code] = CAST(@p1 AS varchar(20))");
  });
});
