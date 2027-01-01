import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// An impersonation that an older version started says so in `impersonated_by`
// alone. Deleting its administrator clears that, and the row would pass for the
// person's own session (lib/session-guard), so the migration ends them all.
// On a throwaway database in the local menara-postgres container (superuser
// password read from the container, never printed), dropped afterwards: every
// migration before this one runs first, the sessions go in, then the real
// drizzle/ folder runs it.
//
//   IMPERSONATION_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/impersonation-migration-scratch.test.ts
const enabled = process.env.IMPERSONATION_SCRATCH_DB === "1";

const migrations = readdirSync("drizzle").sort();
const MIGRATION = migrations.find((name) =>
  name.endsWith("_end_impersonations")
);
const dbName = `impersonation_${randomBytes(4).toString("hex")}`;

describe.skipIf(!enabled)("the migration that ends impersonations", () => {
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let before = "";

  beforeAll(async () => {
    const password = encodeURIComponent(
      execFileSync("podman", [
        "exec",
        "menara-postgres",
        "printenv",
        "POSTGRES_PASSWORD",
      ])
        .toString()
        .trim()
    );
    const base = `postgres://postgres:${password}@127.0.0.1:5432`;
    admin = postgres(`${base}/postgres`, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${dbName}`);
    sql = postgres(`${base}/${dbName}`, { max: 1, onnotice: () => {} });
    before = mkdtempSync(join(tmpdir(), "menara-impersonation-"));
    for (const name of migrations) {
      if (MIGRATION && name >= MIGRATION) continue;
      cpSync(join("drizzle", name), join(before, name), { recursive: true });
    }
    await migrate(drizzle({ client: sql }), { migrationsFolder: before });
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin?.end();
    if (before) rmSync(before, { recursive: true });
  });

  it("deletes those of every version and no ordinary session", async () => {
    const [holder, person] = [Bun.randomUUIDv7(), Bun.randomUUIDv7()];
    await sql`insert into users (id, name, email, role) values
      (${holder}, 'Holder', 'holder@example.com', 'admin'),
      (${person}, 'Person', 'person@example.com', 'engineer')`;
    const add = (
      token: string,
      user: string,
      method: string | null,
      impersonatedBy: string | null = null
    ) => sql`insert into sessions
      (id, user_id, token, expires_at, sign_in_method, impersonated_by)
      values (${Bun.randomUUIDv7()}, ${user}, ${token},
        now() + interval '1 day', ${method}, ${impersonatedBy})`;
    await add("older impersonation", person, null, holder);
    await add("impersonation", person, "impersonation", holder);
    await add("own", person, "passkey");
    await add("own without a method", person, null);
    await add("the holder's own", holder, "password+totp");

    await migrate(drizzle({ client: sql }), { migrationsFolder: "drizzle" });
    const left = await sql`select token from sessions order by token`;
    expect(left.map(({ token }) => token)).toEqual([
      "own",
      "own without a method",
      "the holder's own",
    ]);
  });
});
