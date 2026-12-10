import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The environment kind migration on real rows: a throwaway database made in
// the local menara-postgres container (superuser password read from the
// container, never printed) and dropped afterwards. Every migration before
// the environment kind one runs first, environments of every old kind go in,
// then the real drizzle/ folder runs it.
//
//   ENVIRONMENT_KIND_SCRATCH=1 env -u SECRETS_KEY bun --bun vitest run tests/environment-kind-migration-scratch.test.ts
const enabled = process.env.ENVIRONMENT_KIND_SCRATCH === "1";
const MIGRATION = readdirSync("drizzle").find((d) =>
  d.endsWith("_environment_kind_four")
);

const dbName = `environment_kind_${randomBytes(4).toString("hex")}`;
const password = enabled
  ? encodeURIComponent(
      execFileSync("podman", [
        "exec",
        "menara-postgres",
        "printenv",
        "POSTGRES_PASSWORD",
      ])
        .toString()
        .trim()
    )
  : "";
const base = `postgres://postgres:${password}@127.0.0.1:5432`;

// A fictional project and one environment per old kind (null: unset).
const PROJECT = "0196a000-0000-7000-8000-0000000000a1";
const ENVS = [
  { id: "0196a000-0000-7000-8000-0000000000b1", slug: "qa", kind: "qa" },
  { id: "0196a000-0000-7000-8000-0000000000b2", slug: "sbx", kind: "sandbox" },
  { id: "0196a000-0000-7000-8000-0000000000b3", slug: "dev", kind: "dev" },
  { id: "0196a000-0000-7000-8000-0000000000b4", slug: "prod", kind: "prod" },
  { id: "0196a000-0000-7000-8000-0000000000b5", slug: "unset", kind: null },
] as const;

describe.skipIf(!enabled)(
  "environment kind migration on a real Postgres",
  () => {
    const admin = postgres(`${base}/postgres`, { max: 1, onnotice: () => {} });
    let sql: ReturnType<typeof postgres>;
    let before: string | undefined;

    beforeAll(async () => {
      expect(MIGRATION).toBeDefined();
      await admin.unsafe(`create database ${dbName}`);
      sql = postgres(`${base}/${dbName}`, { max: 2, onnotice: () => {} });
      const db = drizzle({ client: sql });

      before = mkdtempSync(join(tmpdir(), "menara-environment-kind-"));
      for (const entry of readdirSync("drizzle")) {
        if (entry >= MIGRATION!) continue;
        cpSync(join("drizzle", entry), join(before, entry), {
          recursive: true,
        });
      }
      await migrate(db, { migrationsFolder: before });

      await sql`insert into projects (id, name, key)
        values (${PROJECT}, 'Kestrel', 'KSTR')`;
      for (const env of ENVS) {
        await sql`insert into environments (id, project_id, name, slug, kind)
          values (${env.id}, ${PROJECT}, ${env.slug}, ${env.slug},
            ${env.kind}::environment_kind)`;
      }

      await migrate(db, { migrationsFolder: "drizzle" });
    });

    afterAll(async () => {
      if (before) rmSync(before, { recursive: true, force: true });
      await sql?.end();
      await admin.unsafe(`drop database if exists ${dbName} with (force)`);
      await admin.end();
    });

    it("qa and sandbox environments become dev", async () => {
      const rows = await sql`select slug, kind::text as kind
        from environments where project_id = ${PROJECT}`;
      const kinds = Object.fromEntries(rows.map((r) => [r.slug, r.kind]));
      expect(kinds).toEqual({
        qa: "dev",
        sbx: "dev",
        dev: "dev",
        prod: "prod",
        unset: null,
      });
    });

    it("leaves the type with exactly the four kinds", async () => {
      const rows = await sql`select e.enumlabel from pg_enum e
        join pg_type t on t.oid = e.enumtypid
        where t.typname = 'environment_kind' order by e.enumsortorder`;
      expect(rows.map((r) => r.enumlabel)).toEqual([
        "dev",
        "release",
        "prod",
        "demo",
      ]);
      const [old] = await sql`select count(*)::int as n from pg_type
        where typname = 'environment_kind_old'`;
      expect(old?.n).toBe(0);
    });

    it("refuses a legacy kind", async () => {
      await expect(
        sql`update environments set kind = 'qa' where id = ${ENVS[2].id}`
      ).rejects.toThrow(/invalid input value for enum environment_kind/);
    });
  }
);
