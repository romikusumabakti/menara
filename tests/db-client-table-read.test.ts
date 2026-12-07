import { describe, expect, it } from "vitest";
import {
  largeColumnExpr,
  likePattern,
  nextCursor,
  planTableRead,
  TableReadError,
  type TableReadMeta,
} from "@/lib/db-client/table-read";

// The Data tab's table read (spec Goal 6) as one parameterized SELECT per
// page: names checked against the catalog and quoted per engine, values
// only as parameters, keyset paging by the whole primary key when the sort
// is the key (else offset paging), filters from a fixed list of operators.

const ITEMS: TableReadMeta = {
  columns: [
    { name: "id", type: "integer", nullable: false },
    { name: "label", type: "text", nullable: true },
    { name: "created", type: "timestamp(6) without time zone", nullable: true },
  ],
  primaryKey: ["id"],
};

const EVENTS: TableReadMeta = {
  columns: [
    { name: "at", type: "timestamp(6)", nullable: false },
    { name: "seq", type: "int", nullable: false },
    { name: "note", type: "text", nullable: true },
  ],
  primaryKey: ["at", "seq"],
};

const NO_KEY: TableReadMeta = {
  columns: [
    { name: "line", type: "text", nullable: true },
    { name: "n", type: "int", nullable: true },
  ],
  primaryKey: [],
};

const req = (over: Record<string, unknown> = {}) => ({
  schema: "app",
  table: "items",
  ...over,
});

describe("planTableRead: large columns cut inside the engine", () => {
  it("cuts unbounded text, JSON, XML and binary to CELL_LIMIT + 1 (chars for text, bytes for binary), never a key", () => {
    const meta = (types: string[]): TableReadMeta => ({
      columns: [
        { name: "id", type: types[0] ?? "", nullable: false },
        ...types.slice(1).map((type, i) => ({
          name: `c${i}`,
          type,
          nullable: true,
        })),
      ],
      primaryKey: ["id"],
    });
    const pg = planTableRead(
      "postgres",
      meta([
        "text",
        "jsonb",
        "bytea",
        "character varying(20)",
        "integer",
        "text[]",
      ]),
      req()
    ).sql;
    expect(pg).toBe(
      'SELECT "t"."id", substr(CAST("t"."c0" AS text), 1, 65537) AS "c0", substring("t"."c1" from 1 for 65537) AS "c1", "t"."c2", "t"."c3", "t"."c4" FROM "app"."items" AS "t" ORDER BY "t"."id" ASC LIMIT 1001'
    );
    const ms = planTableRead(
      "mssql",
      {
        ...meta([
          "int",
          "nvarchar(max)",
          "varbinary(max)",
          "xml",
          "nvarchar(50)",
          "notes_t",
        ]),
        columns: [
          ...meta([
            "int",
            "nvarchar(max)",
            "varbinary(max)",
            "xml",
            "nvarchar(50)",
          ]).columns,
          // An alias type of nvarchar(max): cut by its base type.
          {
            name: "c4",
            type: "notes_t",
            baseType: "nvarchar(max)",
            nullable: true,
          },
        ],
      },
      req()
    ).sql;
    expect(ms).toContain("SUBSTRING([t].[c0], 1, 65537) AS [c0]");
    expect(ms).toContain("SUBSTRING([t].[c1], 1, 65537) AS [c1]");
    expect(ms).toContain(
      "SUBSTRING(CAST([t].[c2] AS nvarchar(max)), 1, 65537) AS [c2]"
    );
    expect(ms).toContain("[t].[c3],");
    expect(ms).toContain("SUBSTRING([t].[c4], 1, 65537) AS [c4]");
    const my = planTableRead(
      "mysql",
      meta(["int", "longtext", "json", "longblob", "text", "varchar(20)"]),
      req()
    ).sql;
    expect(my).toBe(
      "SELECT `t`.`id`, SUBSTRING(`t`.`c0`, 1, 65537) AS `c0`, SUBSTRING(`t`.`c1`, 1, 65537) AS `c1`, SUBSTRING(`t`.`c2`, 1, 65537) AS `c2`, `t`.`c3`, `t`.`c4` FROM `app`.`items` AS `t` ORDER BY `t`.`id` ASC LIMIT 1001"
    );
    // PG: character(n) is never cut (CAST to text drops trailing blanks);
    // character varying(n) only past the limit.
    for (const [type, cut] of [
      ["character(10)", false],
      ["bpchar", false],
      ["character varying(65536)", false],
      ["character varying(70000)", true],
      ["character varying", true],
    ] as const) {
      expect(largeColumnExpr("postgres", type, '"c"') !== null, type).toBe(cut);
    }
    // SQL Server's legacy LOB types: SUBSTRING on them stops at 8,000
    // bytes, so they are cast to their max type first.
    expect(largeColumnExpr("mssql", "text", "[c]")).toBe(
      "SUBSTRING(CAST([c] AS varchar(max)), 1, 65537)"
    );
    expect(largeColumnExpr("mssql", "ntext", "[c]")).toBe(
      "SUBSTRING(CAST([c] AS nvarchar(max)), 1, 65537)"
    );
    expect(largeColumnExpr("mssql", "image", "[c]")).toBe(
      "SUBSTRING(CAST([c] AS varbinary(max)), 1, 65537)"
    );
    expect(largeColumnExpr("mssql", "nvarchar(4000)", "[c]")).toBeNull();
    // A text key stays whole (paging and edits need it exact).
    const keyed = planTableRead(
      "postgres",
      {
        columns: [{ name: "k", type: "text", nullable: false }],
        primaryKey: ["k"],
      },
      req()
    ).sql;
    expect(keyed).toBe(
      'SELECT "k" FROM "app"."items" ORDER BY "k" ASC LIMIT 1001'
    );
  });
});

describe("planTableRead: paging", () => {
  it("pages by the primary key ascending when nothing is sorted (keyset)", () => {
    const plan = planTableRead("postgres", ITEMS, req());
    expect(plan.paging).toBe("keyset");
    expect(plan.sql).toBe(
      'SELECT "t"."id", substr(CAST("t"."label" AS text), 1, 65537) AS "label", "t"."created" FROM "app"."items" AS "t" ORDER BY "t"."id" ASC LIMIT 1001'
    );
    expect(plan.params).toEqual([]);
    expect(plan.order).toEqual([{ column: "id", dir: "asc" }]);
  });

  it("continues after the last key with parameters only", () => {
    const plan = planTableRead(
      "postgres",
      ITEMS,
      req({ after: { key: [41] }, limit: 50 })
    );
    expect(plan.sql).toBe(
      'SELECT "t"."id", substr(CAST("t"."label" AS text), 1, 65537) AS "label", "t"."created" FROM "app"."items" AS "t" WHERE ("t"."id" > $1) ORDER BY "t"."id" ASC LIMIT 51'
    );
    expect(plan.params).toEqual([41]);
  });

  it("expands a composite key in the sort's directions (no row-value comparison, SQL Server has none)", () => {
    const plan = planTableRead(
      "mssql",
      EVENTS,
      req({
        sort: [
          { column: "at", dir: "desc" },
          { column: "seq", dir: "asc" },
        ],
        after: { key: ["2026-01-02 03:04:05.123456", 7] },
      })
    );
    expect(plan.paging).toBe("keyset");
    expect(plan.sql).toBe(
      "SELECT [t].[at], [t].[seq], SUBSTRING(CAST([t].[note] AS varchar(max)), 1, 65537) AS [note] FROM [app].[items] AS [t] WHERE (([t].[at] < @p1) OR ([t].[at] = @p2 AND [t].[seq] > @p3)) ORDER BY [t].[at] DESC, [t].[seq] ASC OFFSET 0 ROWS FETCH NEXT 1001 ROWS ONLY"
    );
    expect(plan.params).toEqual([
      "2026-01-02 03:04:05.123456",
      "2026-01-02 03:04:05.123456",
      7,
    ]);
  });

  it("pages by offset when the sort is not the key, the key breaking ties", () => {
    const plan = planTableRead(
      "mysql",
      ITEMS,
      req({ sort: [{ column: "label", dir: "desc" }], after: { offset: 2000 } })
    );
    expect(plan.paging).toBe("offset");
    expect(plan.sql).toBe(
      "SELECT `id`, `label`, `created` FROM `app`.`items` ORDER BY `label` DESC, `id` ASC LIMIT 1001 OFFSET 2000"
    );
  });

  it("pages a table without a primary key by offset, unordered unless sorted", () => {
    expect(planTableRead("postgres", NO_KEY, req()).sql).toBe(
      'SELECT substr(CAST("t"."line" AS text), 1, 65537) AS "line", "t"."n" FROM "app"."items" AS "t" LIMIT 1001 OFFSET 0'
    );
    expect(planTableRead("mssql", NO_KEY, req()).sql).toBe(
      "SELECT SUBSTRING(CAST([t].[line] AS varchar(max)), 1, 65537) AS [line], [t].[n] FROM [app].[items] AS [t] ORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT 1001 ROWS ONLY"
    );
    expect(planTableRead("mssql", NO_KEY, req()).paging).toBe("offset");
  });

  it("refuses a cursor of the other kind, a malformed key and a bad limit", () => {
    const bad = (meta: TableReadMeta, over: Record<string, unknown>) => {
      try {
        planTableRead("postgres", meta, req(over));
      } catch (error) {
        expect(error).toBeInstanceOf(TableReadError);
        return (error as TableReadError).reason;
      }
      return "accepted";
    };
    expect(bad(ITEMS, { after: { offset: 10 } })).toBe("cursor");
    expect(bad(NO_KEY, { after: { key: [1] } })).toBe("cursor");
    expect(bad(ITEMS, { after: { key: [1, 2] } })).toBe("cursor");
    expect(bad(ITEMS, { after: { key: [null] } })).toBe("cursor");
    expect(bad(NO_KEY, { after: { offset: -1 } })).toBe("cursor");
    expect(bad(NO_KEY, { after: { offset: 1.5 } })).toBe("cursor");
    expect(bad(ITEMS, { limit: 0 })).toBe("limit");
    expect(bad(ITEMS, { limit: 1001 })).toBe("limit");
  });

  it("turns a binary key part back into bytes", () => {
    const meta: TableReadMeta = {
      columns: [{ name: "k", type: "bytea", nullable: false }],
      primaryKey: ["k"],
    };
    const plan = planTableRead(
      "postgres",
      meta,
      req({ after: { key: [{ bytes: "00ff10" }] } })
    );
    expect(plan.params[0]).toEqual(new Uint8Array([0, 255, 16]));
  });
});

describe("planTableRead: names", () => {
  it("quotes names with quotes, brackets and unicode per engine", () => {
    const meta: TableReadMeta = {
      columns: [{ name: 'we"ird]`col', type: "text", nullable: true }],
      primaryKey: ['we"ird]`col'],
    };
    const r = { schema: 'sch]e`m"a', table: 'tä]b`l"e' };
    expect(planTableRead("postgres", meta, r).sql).toBe(
      'SELECT "we""ird]`col" FROM "sch]e`m""a"."tä]b`l""e" ORDER BY "we""ird]`col" ASC LIMIT 1001'
    );
    expect(planTableRead("mssql", meta, r).sql).toContain(
      'SELECT [we"ird]]`col] FROM [sch]]e`m"a].[tä]]b`l"e]'
    );
    expect(planTableRead("mysql", meta, r).sql).toContain(
      'SELECT `we"ird]``col` FROM `sch]e``m"a`.`tä]b``l"e`'
    );
  });

  it("refuses a sort or filter column the table doesn't have", () => {
    for (const over of [
      { sort: [{ column: "nope", dir: "asc" }] },
      { filters: [{ column: 'id"; drop table x; --', op: "eq", value: "1" }] },
    ]) {
      expect(() => planTableRead("postgres", ITEMS, req(over))).toThrow(
        expect.objectContaining({ reason: "unknownColumn" })
      );
    }
    expect(() =>
      planTableRead(
        "postgres",
        ITEMS,
        req({ sort: [{ column: "id", dir: "sideways" }] })
      )
    ).toThrow(expect.objectContaining({ reason: "sort" }));
    expect(() =>
      planTableRead(
        "postgres",
        ITEMS,
        req({
          sort: [
            { column: "id", dir: "asc" },
            { column: "id", dir: "desc" },
          ],
        })
      )
    ).toThrow(expect.objectContaining({ reason: "sort" }));
  });
});

describe("planTableRead: filters", () => {
  it("compares with parameters from the fixed operator list", () => {
    const plan = planTableRead(
      "postgres",
      ITEMS,
      req({
        filters: [
          { column: "id", op: "ge", value: "10" },
          { column: "id", op: "ne", value: "12" },
          { column: "created", op: "lt", value: "2026-01-02 03:04:05.123456" },
          { column: "label", op: "isNull" },
        ],
        after: { key: [11] },
      })
    );
    expect(plan.sql).toBe(
      'SELECT "t"."id", substr(CAST("t"."label" AS text), 1, 65537) AS "label", "t"."created" FROM "app"."items" AS "t" WHERE "t"."id" >= $1 AND "t"."id" <> $2 AND "t"."created" < $3 AND "t"."label" IS NULL AND ("t"."id" > $4) ORDER BY "t"."id" ASC LIMIT 1001'
    );
    expect(plan.params).toEqual(["10", "12", "2026-01-02 03:04:05.123456", 11]);
  });

  it("matches text with LIKE and an escape character that means the same on every engine", () => {
    const filters = [
      { column: "label", op: "contains", value: "50%_off!" },
      { column: "id", op: "startsWith", value: "[1" },
      { column: "created", op: "isNotNull" },
    ];
    const pg = planTableRead("postgres", ITEMS, req({ filters }));
    expect(pg.sql).toContain(
      `WHERE CAST("t"."label" AS text) ILIKE $1 ESCAPE '!' AND CAST("t"."id" AS text) ILIKE $2 ESCAPE '!' AND "t"."created" IS NOT NULL`
    );
    expect(pg.params).toEqual(["%50!%!_off!!%", "[1%"]);
    const ms = planTableRead("mssql", ITEMS, req({ filters }));
    expect(ms.sql).toContain(
      "WHERE CAST([t].[label] AS nvarchar(max)) LIKE @p1 ESCAPE '!' AND CAST([t].[id] AS nvarchar(max)) LIKE @p2 ESCAPE '!'"
    );
    // SQL Server's [ is a wildcard too.
    expect(ms.params).toEqual(["%50!%!_off!!%", "![1%"]);
    const my = planTableRead("mysql", ITEMS, req({ filters }));
    expect(my.sql).toContain(
      "WHERE CAST(`label` AS CHAR) LIKE ? ESCAPE '!' AND CAST(`id` AS CHAR) LIKE ? ESCAPE '!'"
    );
  });

  it("refuses an unknown operator, a missing or oversized value and too many filters", () => {
    const reason = (filters: unknown[]) => {
      try {
        planTableRead("postgres", ITEMS, req({ filters }));
        return "accepted";
      } catch (error) {
        return (error as TableReadError).reason;
      }
    };
    expect(reason([{ column: "id", op: "regex", value: "1" }])).toBe(
      "filterOp"
    );
    expect(reason([{ column: "id", op: "eq" }])).toBe("filterValue");
    expect(reason([{ column: "id", op: "eq", value: 5 }])).toBe("filterValue");
    expect(reason([{ column: "id", op: "eq", value: "x".repeat(4097) }])).toBe(
      "filterValue"
    );
    expect(
      reason(Array.from({ length: 21 }, () => ({ column: "id", op: "isNull" })))
    ).toBe("count");
  });

  it("likePattern escapes the escape character itself", () => {
    expect(likePattern("postgres", "a!b", "contains")).toBe("%a!!b%");
    expect(likePattern("mysql", "_x", "startsWith")).toBe("!_x%");
  });
});

describe("nextCursor", () => {
  it("carries the last row's key in the plan's order, as wire cells", () => {
    const plan = planTableRead(
      "postgres",
      EVENTS,
      req({
        sort: [
          { column: "seq", dir: "desc" },
          { column: "at", dir: "desc" },
        ],
      })
    );
    expect(
      nextCursor(plan, EVENTS, ["2026-01-02 03:04:05.123456", 9n, "x"], 1000)
    ).toEqual({ key: ["9", "2026-01-02 03:04:05.123456"] });
  });

  it("moves the offset by the rows kept", () => {
    const plan = planTableRead(
      "postgres",
      NO_KEY,
      req({ after: { offset: 40 } })
    );
    expect(nextCursor(plan, NO_KEY, ["a", 1], 25)).toEqual({ offset: 65 });
  });
});

describe("typed parameters and numeric values (fix round 1)", () => {
  const VARCHAR_KEY: TableReadMeta = {
    columns: [
      { name: "code", type: "varchar(20)", nullable: false },
      { name: "name", type: "char(10)", nullable: true },
      { name: "note", type: "nvarchar(50)", nullable: true },
    ],
    primaryKey: ["code"],
  };

  it("SQL Server compares char/varchar columns with a varchar parameter (keys: the column's own type)", () => {
    const plan = planTableRead("mssql", VARCHAR_KEY, {
      schema: "dbo",
      table: "t",
      after: { key: ["a-b"] },
      filters: [
        { column: "name", op: "ge", value: "x" },
        { column: "note", op: "eq", value: "y" },
      ],
    });
    expect(plan.sql).toBe(
      "SELECT [code], [name], [note] FROM [dbo].[t] WHERE [name] >= CAST(@p1 AS varchar(max)) AND [note] = @p2 AND ([code] > CAST(@p3 AS varchar(20))) ORDER BY [code] ASC OFFSET 0 ROWS FETCH NEXT 1001 ROWS ONLY"
    );
  });

  it("MySQL compares integer and decimal columns with a cast parameter, not as doubles", () => {
    const meta: TableReadMeta = {
      columns: [
        { name: "id", type: "bigint(20)", nullable: false },
        { name: "price", type: "decimal(10,2)", nullable: true },
      ],
      primaryKey: ["id"],
    };
    const plan = planTableRead("mysql", meta, {
      schema: "db",
      table: "t",
      after: { key: ["9007199254740993"] },
      filters: [{ column: "price", op: "lt", value: "10.5" }],
    });
    expect(plan.sql).toContain(
      "WHERE `price` < CAST(? AS DECIMAL(10,2)) AND (`id` > CAST(? AS SIGNED))"
    );
    expect(plan.params).toEqual(["10.5", "9007199254740993"]);
  });

  it("refuses non-numeric text for a numeric column (filters and keys)", () => {
    const meta: TableReadMeta = {
      columns: [
        { name: "id", type: "int", nullable: false },
        { name: "amount", type: "numeric(12,2)", nullable: true },
        { name: "label", type: "text", nullable: true },
      ],
      primaryKey: ["id"],
    };
    const reason = (over: Record<string, unknown>) => {
      try {
        planTableRead("mysql", meta, { schema: "s", table: "t", ...over });
        return "accepted";
      } catch (error) {
        return (error as TableReadError).reason;
      }
    };
    for (const value of ["abc", "", " 1", "1 ", "0x10", "1,5"]) {
      expect(
        reason({ filters: [{ column: "amount", op: "eq", value }] }),
        value
      ).toBe("filterValue");
    }
    for (const value of ["12", "-1.5", "+3", ".5", "1e3", "9007199254740993"]) {
      expect(
        reason({ filters: [{ column: "amount", op: "gt", value }] }),
        value
      ).toBe("accepted");
    }
    // Text columns and LIKE take any text.
    expect(
      reason({ filters: [{ column: "label", op: "eq", value: "abc" }] })
    ).toBe("accepted");
    expect(
      reason({ filters: [{ column: "id", op: "contains", value: "a" }] })
    ).toBe("accepted");
    expect(reason({ after: { key: ["abc"] } })).toBe("cursor");
    expect(reason({ after: { key: ["12"] } })).toBe("accepted");
  });

  it("SQL Server reads decimal columns as exact text, sorting by the column itself", () => {
    const meta: TableReadMeta = {
      columns: [
        { name: "id", type: "int", nullable: false },
        { name: "amount", type: "decimal(38,10)", nullable: true },
      ],
      primaryKey: ["id"],
    };
    const plan = planTableRead("mssql", meta, {
      schema: "dbo",
      table: "t",
      sort: [{ column: "amount", dir: "desc" }],
    });
    expect(plan.sql).toBe(
      "SELECT [t].[id], CONVERT(varchar(64), [t].[amount]) AS [amount] FROM [dbo].[t] AS [t] ORDER BY [t].[amount] DESC, [t].[id] ASC OFFSET 0 ROWS FETCH NEXT 1001 ROWS ONLY"
    );
  });
});

describe("fix round 2", () => {
  const reason = (meta: TableReadMeta, over: Record<string, unknown>) => {
    try {
      planTableRead("mysql", meta, { schema: "s", table: "t", ...over });
      return "accepted";
    } catch (error) {
      return (error as TableReadError).reason;
    }
  };
  const INTS: TableReadMeta = {
    columns: [
      { name: "id", type: "bigint(20) unsigned", nullable: false },
      { name: "n", type: "int(11)", nullable: true },
      { name: "tags", type: "integer[]", nullable: true },
    ],
    primaryKey: ["id"],
  };

  it("refuses fractions and exponents for integer columns, and a sign for unsigned ones", () => {
    for (const value of ["1.5", "1e3", "-1"]) {
      expect(
        reason(INTS, { filters: [{ column: "id", op: "eq", value }] }),
        value
      ).toBe("filterValue");
    }
    expect(
      reason(INTS, { filters: [{ column: "n", op: "eq", value: "-1" }] })
    ).toBe("accepted");
    expect(
      reason(INTS, { filters: [{ column: "n", op: "eq", value: "1.5" }] })
    ).toBe("filterValue");
    expect(reason(INTS, { after: { key: ["-1"] } })).toBe("cursor");
  });

  it("treats an array column as not numeric", () => {
    expect(
      reason(INTS, { filters: [{ column: "tags", op: "eq", value: "{1,2}" }] })
    ).toBe("accepted");
  });

  it("SQL Server casts filter values to varchar(max) and keeps the key's declared length", () => {
    const meta: TableReadMeta = {
      columns: [{ name: "code", type: "varchar(5)", nullable: false }],
      primaryKey: ["code"],
    };
    const plan = planTableRead("mssql", meta, {
      schema: "dbo",
      table: "t",
      after: { key: ["abc"] },
      filters: [{ column: "code", op: "lt", value: "abcdefghij" }],
    });
    expect(plan.sql).toContain(
      "WHERE [code] < CAST(@p1 AS varchar(max)) AND ([code] > CAST(@p2 AS varchar(5)))"
    );
  });

  it("casts an alias-typed column by its base type, showing the alias", () => {
    const meta: TableReadMeta = {
      columns: [
        {
          name: "code",
          type: "Code",
          baseType: "varchar(20)",
          nullable: false,
        },
      ],
      primaryKey: ["code"],
    };
    const plan = planTableRead("mssql", meta, {
      schema: "dbo",
      table: "t",
      after: { key: ["a-b"] },
    });
    expect(plan.sql).toContain("([code] > CAST(@p1 AS varchar(20)))");
  });
});
