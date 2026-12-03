import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Disk-full schema (coded run errors, server disk status, backup metadata)
// against a real Postgres: the local menara-postgres container, a scratch
// database migrated with `menara migrate` and dropped afterwards.
//
//   DISK_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/disk-schema-scratch.test.ts
const enabled = process.env.DISK_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "disk_schema_scratch";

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

describe.skipIf(!enabled)("disk schema on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;
  let environmentId = "";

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
    const [project] = await client`
      insert into projects (name, key) values ('ACME', 'ACME') returning id`;
    const [env] = await client`
      insert into environments (project_id, name, slug)
      values (${project?.id}::uuid, 'ACME env', 'acme-env') returning id`;
    environmentId = env?.id as string;
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  async function insertRun() {
    const [row] = await client`
      insert into runs (environment_id, description, status, output, run_at)
      values (${environmentId}::uuid, 'disk schema', 'started', '', now())
      returning id`;
    return row?.id as string;
  }

  it("failRun stores the code and params next to the message", async () => {
    const { failRun } = await import("@/lib/run-progress");
    const id = await insertRun();
    await failRun(id, {
      message: "Not enough disk space",
      code: "disk_full",
      params: { mount: "/var", freeBytes: 1024 },
    });
    const [row] = await client`
      select status, error_message, error_code, error_params
      from runs where id = ${id}::uuid`;
    expect(row).toMatchObject({
      status: "failed",
      error_message: "Not enough disk space",
      error_code: "disk_full",
      error_params: { mount: "/var", freeBytes: 1024 },
    });
  });

  it("failRun with a string leaves the code columns null", async () => {
    const { failRun } = await import("@/lib/run-progress");
    const id = await insertRun();
    await failRun(id, "boom");
    const [row] = await client`
      select error_message, error_code, error_params
      from runs where id = ${id}::uuid`;
    expect(row).toMatchObject({
      error_message: "boom",
      error_code: null,
      error_params: null,
    });
  });

  it("stores a server disk status document", async () => {
    const disk = {
      checkedAt: "2026-12-03T00:00:00.000Z",
      status: "warning",
      mounts: [
        {
          mount: "/var",
          paths: ["/var/lib/docker"],
          totalBytes: 100,
          freeBytes: 4,
          checkedAt: "2026-12-03T00:00:00.000Z",
        },
      ],
    };
    const [server] = await client`
      insert into servers (name, host, username, disk)
      values ('acme-1', '192.0.2.10', 'deploy', ${client.json(disk)})
      returning disk`;
    expect(server?.disk).toEqual(disk);
  });

  it("upserts database_backups keeping an existing note", async () => {
    const upsert = (size: number) => client`
      insert into database_backups (environment_id, file_name, database_name, size_bytes)
      values (${environmentId}::uuid, 'acme.sql.gz', 'acme', ${size})
      on conflict (environment_id, file_name)
      do update set size_bytes = excluded.size_bytes, updated_at = now()`;
    await upsert(10);
    await client`update database_backups set note = 'before upgrade'
      where file_name = 'acme.sql.gz'`;
    await upsert(20);
    const rows = await client`
      select note, size_bytes from database_backups
      where environment_id = ${environmentId}::uuid`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ note: "before upgrade", size_bytes: "20" });
  });

  it("removes backup rows with their environment", async () => {
    await client`delete from environments where id = ${environmentId}::uuid`;
    const [count] =
      await client`select count(*)::int as n from database_backups`;
    expect(count?.n).toBe(0);
  });
});
