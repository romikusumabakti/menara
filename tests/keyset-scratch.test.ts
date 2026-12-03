import { execFileSync, spawnSync } from "node:child_process";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  decodeCursor,
  encodeCursor,
  type KeysetKey,
  keysetAfter,
  keysetOrderBy,
  keysetPosition,
} from "@/lib/keyset";

// Keyset paging against a real Postgres: heavy ties, nulls, microsecond
// timestamps. Same setup as issue-key-resolve-scratch.test.ts.
//
//   KEYSET_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/keyset-scratch.test.ts
const enabled = process.env.KEYSET_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "keyset_scratch";

function psql(db: string, args: string[]) {
  return execFileSync(
    "podman",
    [
      "exec",
      CONTAINER,
      "psql",
      "-U",
      "postgres",
      "-d",
      db,
      "-q",
      "-v",
      "ON_ERROR_STOP=1",
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
}

describe.skipIf(!enabled)("keyset paging on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;

  beforeAll(async () => {
    const password = encodeURIComponent(
      execFileSync("podman", [
        "exec",
        CONTAINER,
        "printenv",
        "POSTGRES_PASSWORD",
      ])
        .toString()
        .trim()
    );
    const url = `postgres://postgres:${password}@127.0.0.1:5432/${DB_NAME}`;
    psql("postgres", [
      "-c",
      `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`,
      "-c",
      `CREATE DATABASE ${DB_NAME}`,
    ]);
    // Proves the repo migrations (including the keyset indexes) apply.
    const result = spawnSync("bun", ["scripts/cli.ts", "migrate"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        DATABASE_URL: url,
      },
    });
    if (result.status !== 0)
      throw new Error(`migrate failed: ${result.stderr}`);
    client = postgres(url, { max: 1, onnotice: () => {} });
    db = drizzle({ client });
    await client.unsafe(`
      create type ks_status as enum ('open', 'done', 'blocked');
      create table ks_rows (
        id uuid primary key,
        name text,
        status ks_status not null,
        n int not null,
        at timestamptz not null,
        naive timestamp not null
      );
      -- 300 rows: 5 names + nulls, 3 statuses, 4 distinct instants with
      -- microsecond parts, so ties are everywhere.
      insert into ks_rows
      select
        ('00000000-0000-7000-8000-' || lpad(to_hex(i), 12, '0'))::uuid,
        case when i % 6 = 0 then null else 'name-' || (i % 5) end,
        (array['open','done','blocked'])[1 + i % 3]::ks_status,
        i % 4,
        timestamptz '2026-12-03 10:00:00.123456+00' + ((i % 4) * interval '1 microsecond'),
        timestamp '2026-12-03 10:00:00.000001' + ((i % 4) * interval '1 microsecond')
      from generate_series(1, 300) i;
    `);
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  const col = (name: string) => sql.raw(name);
  const ID: KeysetKey = { expr: col("id"), cast: "uuid" };

  const keySets: Record<string, KeysetKey[]> = {
    "nullable text (nullsLast) + id": [
      { expr: col("name"), cast: "text", nullsLast: true },
      ID,
    ],
    "timestamptz + id": [{ expr: col("at"), cast: "timestamptz" }, ID],
    "timestamp (naive) + id": [{ expr: col("naive"), cast: "timestamp" }, ID],
    "enum + int + id": [
      { expr: col("status"), cast: "ks_status" },
      { expr: col("n"), cast: "int" },
      ID,
    ],
    "nullsLast name + timestamp + id": [
      { expr: col("name"), cast: "text", nullsLast: true },
      { expr: col("naive"), cast: "timestamp" },
      ID,
    ],
  };

  async function fullOrder(keys: KeysetKey[], dir: "asc" | "desc") {
    const rows = await db.execute<{ id: string }>(
      sql`select id from ks_rows order by ${sql.join(keysetOrderBy(keys, dir), sql`, `)}`
    );
    return [...rows].map((r) => r.id);
  }

  async function paged(keys: KeysetKey[], dir: "asc" | "desc", limit: number) {
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 100; guard++) {
      const values = cursor ? decodeCursor(cursor, keys.length) : null;
      if (cursor && !values) throw new Error("cursor did not decode");
      const where = values ? keysetAfter(keys, dir, values) : sql`true`;
      const rows = await db.execute<{ id: string; position: string[] }>(
        sql`select id, ${keysetPosition(keys)} as position from ks_rows
            where ${where}
            order by ${sql.join(keysetOrderBy(keys, dir), sql`, `)}
            limit ${limit + 1}`
      );
      const list = [...rows];
      ids.push(...list.slice(0, limit).map((r) => r.id));
      if (list.length <= limit) return ids;
      cursor = encodeCursor(list[limit - 1]?.position ?? []);
    }
    throw new Error("did not terminate");
  }

  for (const [label, keys] of Object.entries(keySets)) {
    for (const dir of ["asc", "desc"] as const) {
      it(`pages ${label} ${dir} to exactly the full ORDER BY`, async () => {
        const expected = await fullOrder(keys, dir);
        expect(expected).toHaveLength(300);
        expect(await paged(keys, dir, 7)).toEqual(expected);
      });
    }
  }

  it("keeps nulls last in both directions for a nullsLast key", async () => {
    const keys = keySets["nullable text (nullsLast) + id"] as KeysetKey[];
    for (const dir of ["asc", "desc"] as const) {
      const rows = await db.execute<{ name: string | null }>(
        sql`select name from ks_rows order by ${sql.join(keysetOrderBy(keys, dir), sql`, `)}`
      );
      const names = [...rows].map((r) => r.name);
      expect(names.slice(-50).every((n) => n === null)).toBe(true);
      expect(names.slice(0, 250).every((n) => n !== null)).toBe(true);
    }
  });

  it("round-trips microsecond timestamps exactly", async () => {
    for (const cast of ["timestamp", "timestamptz"] as const) {
      const key: KeysetKey = {
        expr: col(cast === "timestamp" ? "naive" : "at"),
        cast,
      };
      const rows = await db.execute<{ position: string[]; same: boolean }>(
        sql`select ${keysetPosition([key])} as position,
                   (${keysetPosition([key])})[1]::${sql.raw(cast)} = ${key.expr} as same
            from ks_rows limit 20`
      );
      for (const r of rows) {
        expect(r.same).toBe(true);
        expect(r.position[0]).toMatch(/\.\d{6}/);
      }
    }
  });

  it("serves a keyset page from the new indexes", async () => {
    const cases = [
      { table: "issues", col: "updated_at", where: "" },
      { table: "issues", col: "created_at", where: "" },
      { table: "activity_log", col: "created_at", where: "" },
    ];
    // Realistic volume so the planner prefers the index over seq scan + sort.
    await client.unsafe(`
      insert into projects (id, name, key)
        values ('00000000-0000-7000-8000-0000000000a1', 'ACME', 'ACME');
      insert into issues (project_id, number, title, created_at, updated_at)
        select '00000000-0000-7000-8000-0000000000a1', i, 'issue ' || i,
               now() - (i * interval '1 second'), now() - (i * interval '1 second')
        from generate_series(1, 30000) i;
      insert into activity_log (action, data, created_at)
        select 'test', '{}'::jsonb,
               now() - (i * interval '1 second')
        from generate_series(1, 30000) i;
      analyze issues; analyze activity_log;
    `);
    for (const { table, col } of cases) {
      const keys: KeysetKey[] = [{ expr: sql.raw(col), cast: "timestamp" }, ID];
      const [first] = await db.execute<{ position: string[] }>(
        sql`select ${keysetPosition(keys)} as position from ${sql.raw(table)}
            order by ${sql.join(keysetOrderBy(keys, "desc"), sql`, `)} offset 100 limit 1`
      );
      const plan = await db.execute<{ "QUERY PLAN": string }>(
        sql`explain select id from ${sql.raw(table)}
            where ${keysetAfter(keys, "desc", first?.position ?? [])}
            order by ${sql.join(keysetOrderBy(keys, "desc"), sql`, `)} limit 50`
      );
      const text = [...plan].map((r) => r["QUERY PLAN"]).join("\n");
      expect(text, `${table}.${col}\n${text}`).toMatch(/Index (Only )?Scan/);
      expect(text, text).not.toMatch(/Sort/);
    }
  });

  it("an all-null position on nullsLast keys matches nothing", async () => {
    const nullable: KeysetKey[] = [
      { expr: col("name"), cast: "text", nullsLast: true },
      { expr: col("n"), cast: "int", nullsLast: true },
    ];
    for (const dir of ["asc", "desc"] as const) {
      const rows = await db.execute<{ id: string }>(
        sql`select id from ks_rows where ${keysetAfter(nullable, dir, [null, null])}`
      );
      expect([...rows]).toHaveLength(0);
    }
  });
});
