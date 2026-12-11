import { describe, expect, it } from "vitest";
import { matchBackupDatabase } from "@/lib/backups/match-database";
import { backupDatabase, backupSource } from "@/lib/backups/metadata";

const STAMP = "2026-12-08T16-41-28-885Z";

describe("backupDatabase", () => {
  it("prefers the recorded database", () => {
    expect(
      backupDatabase(`x_${STAMP}.sql.gz`, "portal_dev", ["demo_dev"])
    ).toBe("portal_dev");
  });

  it("matches a labeled name by prefix", () => {
    expect(
      backupDatabase(
        "portal_dev_pre_release_contribution_migration_2026-12-08T16-40-05-218Z.sql.gz",
        null,
        ["portal_dev", "demo_dev"]
      )
    ).toBe("portal_dev");
  });

  it("picks the longest database name", () => {
    expect(
      backupDatabase("app_v2_2026-12-01T00-00-00-000Z.sql.gz", null, [
        "app",
        "app_v2",
      ])
    ).toBe("app_v2");
  });

  it("returns null without a match", () => {
    expect(backupDatabase(`other_${STAMP}.sql.gz`, null, ["app"])).toBeNull();
    expect(backupDatabase(`apple_${STAMP}.sql.gz`, null, ["app"])).toBeNull();
    expect(backupDatabase(`app_${STAMP}.sql.gz`, "", ["app"])).toBe("app");
  });
});

describe("matchBackupDatabase", () => {
  it("returns the longest name the file starts with, before an underscore", () => {
    expect(
      matchBackupDatabase(`app_v2_${STAMP}.sql.gz`, ["app", "app_v2"])
    ).toBe("app_v2");
    expect(matchBackupDatabase(`app_${STAMP}.sql.gz`, ["app", "app_v2"])).toBe(
      "app"
    );
  });

  it("returns null without a match", () => {
    expect(matchBackupDatabase(`apple_${STAMP}.sql.gz`, ["app"])).toBeNull();
    expect(matchBackupDatabase(`_${STAMP}.sql.gz`, [""])).toBeNull();
    expect(matchBackupDatabase("app.sql.gz", ["app"])).toBeNull();
  });
});

describe("backupSource", () => {
  const user = { id: "u", name: "Ada", image: null };
  it("classifies the origin", () => {
    expect(
      backupSource({ recorded: true, createdBy: user, runDescription: null })
    ).toBe("user");
    expect(
      backupSource({ recorded: false, createdBy: null, runDescription: null })
    ).toBe("external");
    expect(
      backupSource({
        recorded: true,
        createdBy: null,
        runDescription: "Pre-deploy backup for backend v1.2.3",
      })
    ).toBe("pre-deploy");
    expect(
      backupSource({ recorded: true, createdBy: null, runDescription: "x" })
    ).toBe("unknown");
  });
});
