import { execFileSync, spawnSync } from "node:child_process";
import { drizzle } from "drizzle-orm/postgres-js";
import { HTTPException } from "hono/http-exception";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "@/lib/db/schema";

// The paged, filtered Activity feed against a real Postgres: keyset paging
// over rows that share a timestamp, and the actor / area / date filters.
// Same setup as knowledge-writes-scratch.test.ts: the local menara-postgres
// container, a scratch database migrated with `menara migrate` and dropped
// afterwards; no other database is touched.
//
//   ACTIVITY_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/activity-feed-scratch.test.ts
const enabled = process.env.ACTIVITY_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "activity_feed_scratch";

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/timezone", () => ({ APP_TIMEZONE: "Asia/Jakarta" }));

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

const ALICE = "00000000-0000-7000-8000-00000000a001";
const BOB = "00000000-0000-7000-8000-00000000a002";

describe.skipIf(!enabled)("activity feed on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  let service: typeof import("@/server/services/activity");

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
    previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url;
    client = postgres(url, { max: 1, onnotice: () => {} });
    d = drizzle({ client });
    service = await import("@/server/services/activity");

    for (const [id, name] of [
      [ALICE, "Alice"],
      [BOB, "Bob"],
    ] as const) {
      await d.insert(schema.users).values({
        id,
        name,
        email: `${name.toLowerCase()}@example.com`,
        role: "admin",
      });
    }
    // Five rows with one identical timestamp (a burst in one transaction).
    const same = "2026-03-10 05:00:00.123456";
    await client`insert into activity_log (actor_id, action, data, created_at)
      select ${ALICE}::uuid, 'issue.created', '{}'::jsonb, ${same}::timestamp
      from generate_series(1, 5)`;
    // 2026-03-09 23:30 UTC = 2026-03-10 06:30 in Jakarta (UTC+7).
    await client`insert into activity_log (actor_id, action, data, created_at)
      values (${BOB}::uuid, 'deployLock.locked', '{}'::jsonb, '2026-03-09 23:30:00'),
             (${BOB}::uuid, 'auth.signed_in', '{}'::jsonb, '2026-03-08 10:00:00')`;
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  const admin = { orgRole: "admin" as const };

  it("pages across equal timestamps without gaps or repeats", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await service.listActivityPageFor(admin, {
        actorId: ALICE,
        cursor,
        limit: 2,
      });
      seen.push(...page.items.map((r) => r.id));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });

  it("filters by actor, area and date range", async () => {
    const bob = await service.listActivityPageFor(admin, { actorId: BOB });
    expect(bob.items.map((r) => r.action).sort()).toEqual([
      "auth.signed_in",
      "deployLock.locked",
    ]);
    const deploys = await service.listActivityPageFor(admin, {
      area: "deploys",
    });
    expect(deploys.items.map((r) => r.action)).toEqual(["deployLock.locked"]);
    // 10 March in the app's time zone includes the 23:30 UTC row of the 9th.
    const tenth = await service.listActivityPageFor(admin, {
      from: "2026-03-10",
      to: "2026-03-10",
    });
    expect(tenth.items).toHaveLength(6);
    expect(tenth.nextCursor).toBeNull();
  });

  it("counts matching events on the first page only", async () => {
    const first = await service.listActivityPageFor(admin, { limit: 2 });
    expect(first.total).toBe(7);
    expect(first.nextCursor).not.toBeNull();
    const second = await service.listActivityPageFor(admin, {
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.total).toBeNull();
    const filtered = await service.listActivityPageFor(admin, {
      actorId: BOB,
      limit: 1,
    });
    expect(filtered.total).toBe(2);
    const deploys = await service.listActivityPageFor(admin, {
      area: "deploys",
    });
    expect(deploys.total).toBe(1);
  });

  it("rejects callers without audit:read", async () => {
    await expect(
      service.listActivityPageFor({ orgRole: "qa" }, {})
    ).rejects.toBeInstanceOf(HTTPException);
  });
});
