import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Notification schema (new kinds, push subscriptions, user preferences)
// against a real Postgres: the local menara-postgres container, a scratch
// database migrated with `menara migrate` and dropped afterwards.
//
//   NOTIFY_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/notify-schema-scratch.test.ts
const enabled = process.env.NOTIFY_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "notify_schema_scratch";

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

describe.skipIf(!enabled)("notification schema on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let userId = "";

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
    client = postgres(url, { max: 1, onnotice: () => {} });
    const [user] = await client`
      insert into users (id, name, email)
      values (uuidv7(), 'ACME User', 'user@example.com') returning id`;
    userId = user?.id as string;
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  it("accepts every notification kind", async () => {
    const kinds = [
      "run_succeeded",
      "issue_commented",
      "issue_status_changed",
      "server_disk_low",
      "server_disk_recovered",
      "chat_shared",
    ];
    for (const kind of kinds) {
      await client`
        insert into notifications (user_id, type, data)
        values (${userId}::uuid, ${kind}::notification_type, '{}'::jsonb)`;
    }
    const [row] = await client`
      select count(*)::int as n from notifications where user_id = ${userId}::uuid`;
    expect(row?.n).toBe(kinds.length);
  });

  it("stores locale and notification preferences on users", async () => {
    const prefs = { run_failed: { push: false } };
    await client`
      update users set locale = 'id', notification_prefs = ${client.json(prefs)}
      where id = ${userId}::uuid`;
    const [row] = await client`
      select locale, notification_prefs from users where id = ${userId}::uuid`;
    expect(row).toMatchObject({ locale: "id", notification_prefs: prefs });
  });

  it("keeps push subscription endpoints unique and cascades with the session and the user", async () => {
    const session = (id: string) => client`
      insert into sessions (id, user_id, token, expires_at)
      values (${id}::uuid, ${userId}::uuid, ${`token-${id}`},
        now() + interval '1 day')`;
    const S1 = "00000000-0000-7000-8000-0000000000c1";
    const S2 = "00000000-0000-7000-8000-0000000000c2";
    await session(S1);
    await session(S2);
    const insert = (sessionId: string, endpoint: string) => client`
      insert into push_subscriptions (user_id, session_id, endpoint, p256dh, auth)
      values (${userId}::uuid, ${sessionId}::uuid, ${endpoint}, 'key', 'auth')
      returning id, failure_count, created_at`;
    const [first] = await insert(S1, "https://push.example.com/abc");
    expect(first?.failure_count).toBe(0);
    await expect(insert(S1, "https://push.example.com/abc")).rejects.toThrow(
      /unique|duplicate/i
    );
    await insert(S2, "https://push.example.com/def");
    // Signing out deletes the session row, and its subscriptions with it.
    await client`delete from sessions where id = ${S1}::uuid`;
    const [left] =
      await client`select count(*)::int as n from push_subscriptions`;
    expect(left?.n).toBe(1);
    await client`delete from users where id = ${userId}::uuid`;
    const [count] =
      await client`select count(*)::int as n from push_subscriptions`;
    expect(count?.n).toBe(0);
  });
});
