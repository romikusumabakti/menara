import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dir = readdirSync("drizzle").find((d) =>
  d.endsWith("_environment_config_components")
);
const sql = dir ? readFileSync(`drizzle/${dir}/migration.sql`, "utf8") : "";

describe("environment config components migration", () => {
  it("follows the migrator rules", () => {
    expect(dir).toBeDefined();
    expect(sql).not.toMatch(/\b(BEGIN|COMMIT)\b/);
    expect(
      sql.startsWith("SET LOCAL lock_timeout = '5s';--> statement-breakpoint")
    ).toBe(true);
    expect(dir! > "20261206000000_jira_status_map").toBe(true);
  });

  it("is expand-only", () => {
    expect(sql).not.toMatch(/\b(DROP|RENAME)\b/);
  });

  it("keys the link table on (environment, component)", () => {
    expect(sql).toContain(`CREATE TABLE "environment_config_components"`);
    expect(sql).toMatch(
      /CONSTRAINT "environment_config_components_pkey" PRIMARY KEY\("environment_id","component_key"\)/
    );
    expect(sql).toContain(
      `CREATE INDEX "environment_config_components_component_idx" ON "environment_config_components" ("component_key")`
    );
  });

  it("cascades an environment delete but never a component delete", () => {
    expect(sql).toMatch(
      /FOREIGN KEY \("environment_id"\) REFERENCES "environments"\("id"\) ON DELETE CASCADE;/
    );
    expect(sql).toMatch(
      /FOREIGN KEY \("component_key"\) REFERENCES "app_components"\("component_key"\) ON DELETE RESTRICT;?/
    );
  });
});

const releaseDir = readdirSync("drizzle").find((d) =>
  d.endsWith("_release_config_environment")
);
const releaseSql = releaseDir
  ? readFileSync(`drizzle/${releaseDir}/migration.sql`, "utf8")
  : "";

describe("release config environment migration", () => {
  it("follows the migrator rules and sorts after the config components", () => {
    expect(releaseDir).toBe("20261207000001_release_config_environment");
    expect(releaseSql).not.toMatch(/\b(BEGIN|COMMIT)\b/);
    expect(
      releaseSql.startsWith(
        "SET LOCAL lock_timeout = '5s';--> statement-breakpoint"
      )
    ).toBe(true);
    expect(dir).toBeDefined();
    expect(releaseDir! > dir!).toBe(true);
  });

  it("is expand-only: two nullable columns", () => {
    expect(releaseSql).not.toMatch(/\b(DROP|RENAME)\b/);
    expect(releaseSql).not.toMatch(/NOT NULL/);
    expect(releaseSql).toContain(
      `ALTER TABLE "releases" ADD COLUMN "config_environment_id" uuid;`
    );
    expect(releaseSql).toContain(
      `ALTER TABLE "releases" ADD COLUMN "config_environment_name" text;`
    );
  });

  it("keeps a release when its config environment is deleted", () => {
    expect(releaseSql).toMatch(
      /FOREIGN KEY \("config_environment_id"\) REFERENCES "environments"\("id"\) ON DELETE SET NULL;?/
    );
  });
});
