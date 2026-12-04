import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The instance's VAPID keys against a real Postgres: the local menara-postgres
// container, a scratch database migrated with `menara migrate` and dropped
// afterwards.
//
//   PUSH_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/push-vapid-scratch.test.ts
const enabled = process.env.PUSH_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "push_vapid_scratch";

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

describe.skipIf(!enabled)("VAPID keys on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;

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
    process.env.SECRETS_KEY = Buffer.alloc(32, 5).toString("base64");
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  it("starts with no VAPID keys", async () => {
    const [row] = await client`
      select vapid_public_key, vapid_private_key from instance_settings
      where id = 1`;
    expect(row).toEqual({ vapid_public_key: null, vapid_private_key: null });
  });

  it("rejects half a key pair", async () => {
    await expect(
      client`update instance_settings set vapid_public_key = 'x' where id = 1`
    ).rejects.toThrow(/instance_settings_vapid_complete_check/);
  });

  it("generates the pair once, stores the private key encrypted", async () => {
    const { getVapidKeys, resetVapidKeysCache } = await import(
      "@/lib/push/vapid"
    );
    const first = await getVapidKeys();
    const [row] = await client`
      select vapid_public_key, vapid_private_key from instance_settings
      where id = 1`;
    expect(row?.vapid_public_key).toBe(first.publicKey);
    expect(row?.vapid_private_key).toMatch(/^enc:v1:/);
    expect(row?.vapid_private_key).not.toContain(first.privateKey);

    resetVapidKeysCache();
    const again = await getVapidKeys();
    expect(again).toEqual(first);
  });
});
