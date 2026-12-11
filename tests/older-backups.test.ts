import { describe, expect, it } from "vitest";
import { olderBackupNames } from "../web/routes/$locale/_app/-components/env/databases/older-backups";

const b = (name: string, database: string | null, modifiedAt: string) => ({
  name,
  database,
  modifiedAt,
});

describe("olderBackupNames", () => {
  it("keeps the newest per database", () => {
    expect(
      olderBackupNames([
        b("a_1", "a", "2026-12-01T00:00:00Z"),
        b("a_2", "a", "2026-12-03T00:00:00Z"),
        b("b_1", "b", "2026-12-02T00:00:00Z"),
      ])
    ).toEqual(["a_1"]);
  });

  it("never selects a database's only backup", () => {
    expect(olderBackupNames([b("c_1", "c", "2026-12-01T00:00:00Z")])).toEqual(
      []
    );
  });

  it("breaks a modifiedAt tie by name", () => {
    const at = "2026-12-08T16:41:28Z";
    expect(
      olderBackupNames([
        b("a_2026-12-08T16-41-28Z", "a", at),
        b("a_2026-12-08T16-41-27Z", "a", at),
      ])
    ).toEqual(["a_2026-12-08T16-41-27Z"]);
  });

  it("skips backups without a database", () => {
    expect(
      olderBackupNames([
        b("x", null, "2026-11-01T00:00:00Z"),
        b("a_1", "a", "2026-12-01T00:00:00Z"),
        b("a_2", "a", "2026-12-03T00:00:00Z"),
      ])
    ).toEqual(["a_1"]);
  });
});
