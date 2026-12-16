import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  "drizzle/20261216000000_instance_backups_s3_location/migration.sql",
  "utf8"
);

describe("instance backups s3 location migration", () => {
  it("follows the migrator rules", () => {
    expect(sql).not.toMatch(/\b(BEGIN|COMMIT)\b/);
    expect(sql).toMatch(/^(--.*\n)*SET LOCAL lock_timeout = '5s';/);
  });

  it("only adds nullable columns (expand)", () => {
    for (const column of ["s3_endpoint", "s3_bucket", "s3_key_prefix"]) {
      expect(sql).toContain(
        `ALTER TABLE "instance_backups" ADD COLUMN "${column}" text;`
      );
    }
    expect(sql).not.toMatch(/\bDROP\b|ADD COLUMN[^;]*NOT NULL/);
  });

  it("backfills s3 rows from today's destination, when one is set", () => {
    expect(sql).toMatch(/UPDATE "instance_backups"/);
    expect(sql).toContain(`b."location" = 's3'`);
    expect(sql).toContain(`s."backup_s3_bucket" IS NOT NULL`);
  });
});
