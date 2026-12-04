import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Proxmox discovery schema against a real Postgres: the local menara-postgres
// container, a scratch database migrated with `menara migrate`, dropped after.
//
//   PROXMOX_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/proxmox-schema-scratch.test.ts
const enabled = process.env.PROXMOX_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "proxmox_schema_scratch";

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

describe.skipIf(!enabled)("proxmox schema on Postgres", () => {
  let client: ReturnType<typeof postgres>;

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
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  async function connection(name: string) {
    const [row] = await client`
      insert into proxmox_connections (name, api_url, token_id, token_secret, fingerprint)
      values (${name}, 'https://10.0.0.1:8006', 'user@pve!menara', 'enc', 'AA:BB')
      returning id`;
    return row?.id as string;
  }

  async function guest(connectionId: string, node: string, vmid: number) {
    const [row] = await client`
      insert into proxmox_guests (connection_id, node, vmid, type, name, status, last_seen_at)
      values (${connectionId}::uuid, ${node}, ${vmid}, 'qemu', 'vm', 'running', now())
      returning id`;
    return row?.id as string;
  }

  async function server(name: string, guestId: string | null) {
    const [row] = await client`
      insert into servers (name, host, username, proxmox_guest_id)
      values (${name}, '10.0.0.5', 'deploy', ${guestId}::uuid)
      returning id`;
    return row?.id as string;
  }

  it("applies the migration with defaults", async () => {
    const c = await connection("node-a");
    const g = await guest(c, "pve1", 100);
    const [row] = await client`
      select template, tags, addresses, maxmem from proxmox_guests where id = ${g}::uuid`;
    expect(row).toMatchObject({ template: false, tags: [], addresses: [] });
  });

  it("rejects a duplicate (connection, node, vmid) but allows the same VMID elsewhere", async () => {
    const a = await connection("node-b");
    const b = await connection("node-c");
    await guest(a, "pve1", 200);
    await expect(guest(a, "pve1", 200)).rejects.toThrow(/duplicate key/);
    await expect(guest(b, "pve1", 200)).resolves.toBeTruthy();
    await expect(guest(a, "pve2", 200)).resolves.toBeTruthy();
  });

  it("allows one server per guest", async () => {
    const c = await connection("node-d");
    const g = await guest(c, "pve1", 300);
    await server("first", g);
    await expect(server("second", g)).rejects.toThrow(/duplicate key/);
    await expect(server("unlinked-1", null)).resolves.toBeTruthy();
    await expect(server("unlinked-2", null)).resolves.toBeTruthy();
  });

  it("sets the server link to null when the guest is deleted", async () => {
    const c = await connection("node-e");
    const g = await guest(c, "pve1", 400);
    const s = await server("linked", g);
    await client`delete from proxmox_guests where id = ${g}::uuid`;
    const [row] = await client`
      select proxmox_guest_id from servers where id = ${s}::uuid`;
    expect(row?.proxmox_guest_id).toBeNull();
  });

  it("deleting a connection removes its guests and unlinks servers", async () => {
    const c = await connection("node-f");
    const g = await guest(c, "pve1", 500);
    const s = await server("cascade", g);
    await client`delete from proxmox_connections where id = ${c}::uuid`;
    const [count] = await client`
      select count(*)::int as n from proxmox_guests where id = ${g}::uuid`;
    const [row] = await client`
      select proxmox_guest_id from servers where id = ${s}::uuid`;
    expect(count?.n).toBe(0);
    expect(row?.proxmox_guest_id).toBeNull();
  });
});
