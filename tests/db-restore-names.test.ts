import { describe, expect, it } from "vitest";
import {
  exchangeTempName,
  hiddenRestoreArtifacts,
  isReservedFor,
  isRestoreArtifactName,
  parseRestoreArtifact,
  previousName,
  type RestoreEngine,
  retiringName,
  safetyDumpFilename,
  scratchName,
} from "@/lib/db-restore/names";
import { backupFilenameSchema } from "@/lib/validation";

const AT = new Date(Date.UTC(2026, 11, 5, 7, 8, 9));
const STAMP = "20261205070809";
const bytes = (s: string) => Buffer.byteLength(s);
// A 63-byte name: the PostgreSQL maximum, so every suffix has to shorten it.
const LONG63 = `acme_${"x".repeat(58)}`;
// Same first 50 bytes as LONG63, different tail: shortened names must differ.
const LONG63_TWIN = `${LONG63.slice(0, 50)}${"y".repeat(13)}`;
// 4-byte UTF-8 characters, so a byte cut could land inside one.
const EMOJI = `acme_${"🦊".repeat(14)}`;

const limitOf: Record<RestoreEngine, (s: string) => boolean> = {
  postgres: (s) => bytes(s) <= 63,
  mssql: (s) => s.length <= 128,
  mysql: (s) => [...s].length <= 64,
};

describe("short names", () => {
  it("appends the plain suffixes", () => {
    expect(previousName("postgres", "acme")).toBe("acme__previous");
    expect(scratchName("postgres", "acme", AT)).toBe(
      `acme__restoring_${STAMP}`
    );
    expect(exchangeTempName("postgres", "acme")).toBe("acme__swapping");
    expect(retiringName("postgres", "acme")).toBe("acme__retiring");
    expect(retiringName("mssql", "acme")).toBe("acme__retiring");
    expect(previousName("mssql", "acme")).toBe("acme__previous");
    expect(scratchName("mssql", "acme", AT)).toBe(`acme__restoring_${STAMP}`);
  });

  it("names the safety dump D_previous_<stamp>.<ext>", () => {
    expect(safetyDumpFilename("acme", AT, "sql.gz")).toBe(
      `acme_previous_${STAMP}.sql.gz`
    );
    expect(safetyDumpFilename("acme", AT, ".sql")).toBe(
      `acme_previous_${STAMP}.sql`
    );
  });
});

describe.each([
  ["63-byte ASCII", LONG63],
  ["emoji", EMOJI],
])("long names (%s)", (_label, d) => {
  for (const engine of ["postgres", "mssql", "mysql"] as const) {
    it(`stay within the ${engine} limit, distinct and deterministic`, () => {
      const names = [
        previousName(engine, d),
        scratchName(engine, d, AT),
        exchangeTempName(engine, d),
        retiringName(engine, d),
      ];
      for (const n of names) expect(limitOf[engine](n)).toBe(true);
      expect(new Set([d, ...names]).size).toBe(5);
      expect(retiringName(engine, d)).toBe(retiringName(engine, d));
      expect(previousName(engine, d)).toBe(previousName(engine, d));
      expect(scratchName(engine, d, AT)).toBe(scratchName(engine, d, AT));
      // Never a broken UTF-8 sequence (U+FFFD after a round trip).
      for (const n of names) {
        expect(Buffer.from(n, "utf8").toString("utf8")).toBe(n);
        expect(n).not.toContain("�");
        expect(n.isWellFormed()).toBe(true);
      }
    });
  }
});

describe("shortening", () => {
  it("keeps the plain suffix and adds a hash of D when D is too long", () => {
    const p = previousName("postgres", LONG63);
    expect(p.endsWith("__previous")).toBe(true);
    expect(bytes(p)).toBe(63);
    expect(p).toMatch(/_[0-9a-f]{8}__previous$/);
    expect(scratchName("postgres", LONG63, AT)).toMatch(
      new RegExp(`_[0-9a-f]{8}__restoring_${STAMP}$`)
    );
  });

  it("gives two long names with the same head different results", () => {
    expect(previousName("postgres", LONG63)).not.toBe(
      previousName("postgres", LONG63_TWIN)
    );
    expect(scratchName("postgres", LONG63, AT)).not.toBe(
      scratchName("postgres", LONG63_TWIN, AT)
    );
  });

  it("does not shorten a 63-byte name for SQL Server", () => {
    expect(previousName("mssql", LONG63)).toBe(`${LONG63}__previous`);
  });

  it("counts SQL Server's limit in UTF-16 units", () => {
    const d = "🦊".repeat(60); // 120 UTF-16 units
    const p = previousName("mssql", d);
    expect(p.length).toBeLessThanOrEqual(128);
    expect(p.isWellFormed()).toBe(true);
  });

  it("keeps the safety dump filename within 255 bytes", () => {
    const d = "a".repeat(255);
    const f = safetyDumpFilename(d, AT, "sql.gz");
    expect(bytes(f)).toBeLessThanOrEqual(255);
    expect(f).toMatch(new RegExp(`_[0-9a-f]{8}_previous_${STAMP}\\.sql\\.gz$`));
  });

  // Ruling 3: a database name the backup filename check rejects gets the
  // shortened+hash form, cut before the first rejected character.
  it.each([
    ["acme$x", "acme"],
    ["acme$", "acme"],
    ["acme..x", "acme."],
    ["acme x", "acme"],
    [EMOJI, "acme_"],
  ])(
    "gives %s a safety filename the backup filename check accepts",
    (d, head) => {
      const f = safetyDumpFilename(d, AT, "sql.gz");
      expect(backupFilenameSchema.safeParse(f).success).toBe(true);
      expect(f).toMatch(
        new RegExp(
          `^${head.replace(".", "\\.")}_[0-9a-f]{8}_previous_${STAMP}\\.sql\\.gz$`
        )
      );
      expect(safetyDumpFilename(d, AT, "sql.gz")).toBe(f);
      expect(parseRestoreArtifact(f)?.kind).toBe("safetyDump");
    }
  );

  it("keeps the plain form for names the backup filename check accepts", () => {
    for (const d of ["acme", "acme-db", "acme.v2", "ACME_1"]) {
      const f = safetyDumpFilename(d, AT, "sql");
      expect(f).toBe(`${d}_previous_${STAMP}.sql`);
      expect(backupFilenameSchema.safeParse(f).success).toBe(true);
    }
  });

  it("gives two rejected names with the same head different filenames", () => {
    expect(safetyDumpFilename("acme$1", AT, "sql")).not.toBe(
      safetyDumpFilename("acme$2", AT, "sql")
    );
  });
});

describe("isReservedFor", () => {
  it("matches D's previous, scratch and exchange names", () => {
    expect(isReservedFor("postgres", "acme", "acme__previous")).toBe(true);
    expect(isReservedFor("postgres", "acme", `acme__restoring_${STAMP}`)).toBe(
      true
    );
    expect(isReservedFor("postgres", "acme", "acme__swapping")).toBe(true);
    expect(isReservedFor("postgres", "acme", "acme__retiring")).toBe(true);
    expect(isReservedFor("mssql", "acme", "ACME__Retiring")).toBe(true);
    expect(
      isReservedFor(
        "postgres",
        LONG63,
        scratchName("postgres", LONG63, new Date(0))
      )
    ).toBe(true);
    expect(
      isReservedFor("postgres", LONG63, previousName("postgres", LONG63))
    ).toBe(true);
    expect(isReservedFor("mssql", LONG63, `${LONG63}__previous`)).toBe(true);
  });

  it("does not match other names", () => {
    for (const name of [
      "acme",
      "acme_previous",
      "acme__restoring_2026",
      `acme__restoring_${STAMP}0`,
      "other__previous",
      `acme2__restoring_${STAMP}`,
    ]) {
      expect(isReservedFor("postgres", "acme", name)).toBe(false);
    }
  });

  it("is exact for PostgreSQL and case-insensitive for SQL Server and MySQL", () => {
    expect(isReservedFor("postgres", "acme", "ACME__previous")).toBe(false);
    expect(isReservedFor("postgres", "Acme", "acme__previous")).toBe(false);
    for (const engine of ["mssql", "mysql"] as const) {
      expect(isReservedFor(engine, "acme", "ACME__Previous")).toBe(true);
      expect(isReservedFor(engine, "Acme", "acme__swapping")).toBe(true);
      expect(isReservedFor(engine, "acme", `Acme__RESTORING_${STAMP}`)).toBe(
        true
      );
    }
  });
});

describe("parseRestoreArtifact", () => {
  it.each([
    ["acme__previous", "acme", "previous"],
    [`acme__restoring_${STAMP}`, "acme", "restoring"],
    ["acme__swapping", "acme", "swapping"],
    ["acme__retiring", "acme", "retiring"],
    [`acme_previous_${STAMP}.sql.gz`, "acme", "safetyDump"],
    [`acme_previous_${STAMP}.sql`, "acme", "safetyDump"],
    [`acme_previous_${STAMP}.bak`, "acme", "safetyDump"],
    ["sales__previous", "sales", "previous"],
    ["a__previous__previous", "a__previous", "previous"],
  ])("%s → %s (%s)", (name, base, kind) => {
    expect(parseRestoreArtifact(name)).toEqual({ base, kind });
  });

  it.each([
    "acme",
    "acme_previous",
    "__previous",
    "acme__restoring_",
    "acme__restoring_2026120507080",
    `acme__restoring_${STAMP}0`,
    `acme__restoring_${STAMP}.sql`,
    // A safety dump needs its extension.
    `acme_previous_${STAMP}`,
    `acme_previous_${STAMP}.txt`,
    // An ordinary backup of a database named acme_previous.
    "acme_previous_2026-12-05T07-08-09-000Z.sql.gz",
  ])("%s is not an artifact", (name) => {
    expect(parseRestoreArtifact(name)).toBeNull();
  });
});

describe("which restore artifacts are kept out of database lists", () => {
  const at = new Date("2026-12-05T10:00:00Z");

  it("hides recorded copies and scratch/swapping leftovers whose base exists, never by suffix alone", () => {
    const long = "a".repeat(60);
    const names = [
      "acme",
      previousName("postgres", "acme"),
      scratchName("postgres", "acme", at),
      exchangeTempName("postgres", "acme"),
      retiringName("postgres", "acme"),
      // No base, no record: someone's own databases.
      "sales__previous",
      "crm__restoring_20261205100000",
      // Recorded, though its base was dropped.
      "billing__previous",
      // Shortened names follow their base too.
      long,
      previousName("postgres", long),
      scratchName("postgres", long, at),
    ];
    const hidden = hiddenRestoreArtifacts("postgres", names, [
      "billing__previous",
    ]);
    // Unrecorded previous and retiring databases stay visible (Ruling 22).
    expect([...hidden].sort()).toEqual(
      [
        scratchName("postgres", "acme", at),
        exchangeTempName("postgres", "acme"),
        "billing__previous",
        scratchName("postgres", long, at),
      ].sort()
    );
  });

  it("compares names case-insensitively on SQL Server and MySQL only", () => {
    expect([
      ...hiddenRestoreArtifacts("mssql", ["ACME", "acme__SWAPPING"], []),
    ]).toEqual(["acme__SWAPPING"]);
    expect([
      ...hiddenRestoreArtifacts(
        "mssql",
        ["ACME", "acme__PREVIOUS"],
        ["Acme__previous"]
      ),
    ]).toEqual(["acme__PREVIOUS"]);
    expect([
      ...hiddenRestoreArtifacts("postgres", ["ACME", "acme__swapping"], []),
    ]).toEqual([]);
  });

  it("names shaped like a restore's database are reserved; safety files are not database names", () => {
    expect(isRestoreArtifactName("postgres", "x__previous")).toBe(true);
    expect(
      isRestoreArtifactName("postgres", "x__restoring_20261205100000")
    ).toBe(true);
    expect(isRestoreArtifactName("mysql", "X__SWAPPING")).toBe(true);
    expect(isRestoreArtifactName("postgres", "x__PREVIOUS")).toBe(false);
    expect(
      isRestoreArtifactName("postgres", "x_previous_20261205100000.sql.gz")
    ).toBe(false);
    expect(isRestoreArtifactName("postgres", "previous")).toBe(false);
  });
});
