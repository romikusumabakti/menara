import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The environment kind migration (spec D): qa and sandbox rows become dev,
// then the type is recreated with the four kinds (Postgres cannot drop an
// enum value in place).
const dir = readdirSync("drizzle").find((d) =>
  d.endsWith("_environment_kind_four")
);
const sql = dir ? readFileSync(`drizzle/${dir}/migration.sql`, "utf8") : "";

describe("environment kind migration", () => {
  it("follows the migrator rules", () => {
    expect(dir).toBeDefined();
    expect(sql.startsWith("SET LOCAL lock_timeout = '5s';")).toBe(true);
    expect(sql).not.toMatch(/\b(BEGIN|COMMIT)\b/);
    expect(dir! > "20261209000019_deploy_lock_reason_optional").toBe(true);
  });

  it("moves qa and sandbox to dev before the type swap", () => {
    const update = sql.search(
      /UPDATE "environments" SET "kind" = 'dev' WHERE "kind" IN \('qa', ?'sandbox'\)/
    );
    const rename = sql.search(
      /ALTER TYPE "environment_kind" RENAME TO "environment_kind_old"/
    );
    const create = sql.search(/CREATE TYPE "environment_kind" AS ENUM/);
    const alter = sql.search(
      /ALTER TABLE "environments" ALTER COLUMN "kind" (SET DATA )?TYPE "environment_kind" USING "kind"::text::"environment_kind"/
    );
    const drop = sql.search(/DROP TYPE "environment_kind_old"/);
    expect(update).toBeGreaterThan(0);
    expect(rename).toBeGreaterThan(update);
    expect(create).toBeGreaterThan(rename);
    expect(alter).toBeGreaterThan(create);
    expect(drop).toBeGreaterThan(alter);
  });

  it("creates the type with exactly the four kinds", () => {
    expect(sql).toContain(
      `CREATE TYPE "environment_kind" AS ENUM('dev', 'release', 'prod', 'demo');`
    );
  });
});
