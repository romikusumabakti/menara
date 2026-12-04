import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  configReads,
  FIXTURE_FINGERPRINT,
  type MockProxmox,
  OTHER_FINGERPRINT,
  rawGuest,
  serveInventory,
  startMockProxmox,
} from "./support/proxmox-server";

// The Proxmox inventory sync against a real Postgres (the local
// menara-postgres container, a scratch database migrated with `menara
// migrate`, dropped after) and local HTTPS stand-ins for two nodes.
//
//   PROXMOX_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/proxmox-sync-scratch.test.ts
const enabled = process.env.PROXMOX_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "proxmox_sync_scratch";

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

const T0 = new Date("2026-12-04T08:00:00Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const noDns = async () => [] as string[];

describe.skipIf(!enabled)("proxmox sync on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;
  let previousKey: string | undefined;
  let nodeA: MockProxmox;
  let nodeB: MockProxmox;
  let connA = "";
  let connB = "";
  let srvConfig = "";
  let srvGuess = "";
  let syncAll: typeof import("@/lib/proxmox/sync").syncAll;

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
    previousKey = process.env.SECRETS_KEY;
    process.env.DATABASE_URL = url;
    process.env.SECRETS_KEY = Buffer.alloc(32, 9).toString("base64");
    client = postgres(url, {
      max: 1,
      onnotice: () => {},
      connection: { TimeZone: "UTC" },
    });

    nodeA = await startMockProxmox();
    nodeB = await startMockProxmox();
    const { encryptSecret } = await import("@/lib/secrets");
    const secret = encryptSecret("scratch-secret");
    const [a] = await client`
      insert into proxmox_connections (name, api_url, token_id, token_secret, fingerprint)
      values ('Node A', ${nodeA.apiUrl}, 'menara@pve!discovery', ${secret}, ${FIXTURE_FINGERPRINT})
      returning id`;
    const [b] = await client`
      insert into proxmox_connections (name, api_url, token_id, token_secret, fingerprint)
      values ('Node B', ${nodeB.apiUrl}, 'menara@pve!discovery', ${secret}, ${OTHER_FINGERPRINT})
      returning id`;
    connA = a?.id as string;
    connB = b?.id as string;
    await client`
      insert into proxmox_guests (connection_id, node, vmid, type, name, status, last_seen_at)
      values (${connB}::uuid, 'pve2', 300, 'qemu', 'kept', 'running', '2026-12-01 00:00:00')`;
    const [s1] = await client`
      insert into servers (name, host, username, auth)
      values ('Example 1', '10.20.0.15', 'ops', 'key') returning id`;
    const [s2] = await client`
      insert into servers (name, host, username, auth)
      values ('Example 2', '127.0.0.112', 'ops', 'key') returning id`;
    srvConfig = s1?.id as string;
    srvGuess = s2?.id as string;

    ({ syncAll } = await import("@/lib/proxmox/sync"));
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    await nodeA?.close();
    await nodeB?.close();
    process.env.DATABASE_URL = previousUrl;
    process.env.SECRETS_KEY = previousKey;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  const full = () => [
    rawGuest("pve1", 101, "app"),
    rawGuest("pve1", 112, "Ubuntu-DB-112", { type: "lxc" }),
    rawGuest("pve1", 9000, "tmpl-50", { template: 1 }),
  ];
  const configs = {
    "pve1/101": { ipconfig0: "ip=10.20.0.15/24,gw=10.20.0.1" },
    "pve1/112": { net0: "name=eth0,bridge=vmbr0,ip=dhcp" },
  };

  async function guest(vmid: number) {
    const [row] = await client`
      select id, name, type, status, template, tags, cpu, maxmem::text as maxmem,
             addresses, config_read_at::text as config_read_at,
             last_seen_at::text as last_seen_at,
             missing_since::text as missing_since
      from proxmox_guests where connection_id = ${connA}::uuid and vmid = ${vmid}`;
    return row;
  }

  async function connection(id: string) {
    const [row] = await client`
      select last_sync_at::text as last_sync_at, last_error_code, last_error_params
      from proxmox_connections where id = ${id}::uuid`;
    return row;
  }

  async function linkOf(serverId: string) {
    const [row] = await client`
      select proxmox_guest_id from servers where id = ${serverId}::uuid`;
    return row?.proxmox_guest_id ?? null;
  }

  it("upserts guests, links a unique config match and isolates a failing connection", async () => {
    serveInventory(nodeA, full(), configs);
    const results = await syncAll({ now: at(0), resolve: noDns });

    expect(results).toEqual([
      { connectionId: connA, guests: 3 },
      { connectionId: connB, guests: 0, error: "proxmoxCertificateChanged" },
    ]);
    expect(await guest(101)).toMatchObject({
      name: "app",
      type: "qemu",
      status: "running",
      template: false,
      cpu: 0.25,
      maxmem: String(4 * 1024 ** 3),
      addresses: [{ address: "10.20.0.15", source: "config" }],
      config_read_at: "2026-12-04 08:00:00",
      last_seen_at: "2026-12-04 08:00:00",
      missing_since: null,
    });
    expect((await guest(112))?.addresses).toEqual([
      { address: "127.0.0.112", source: "name" },
    ]);
    expect(await guest(9000)).toMatchObject({
      template: true,
      addresses: [],
      config_read_at: null,
    });
    expect(await connection(connA)).toMatchObject({
      last_sync_at: "2026-12-04 08:00:00",
      last_error_code: null,
    });
    expect(await connection(connB)).toMatchObject({
      last_sync_at: null,
      last_error_code: "proxmoxCertificateChanged",
      last_error_params: {
        expected: OTHER_FINGERPRINT,
        actual: FIXTURE_FINGERPRINT,
      },
    });
    expect(nodeB.seen).toEqual([]);
    const [kept] = await client`
      select name, missing_since from proxmox_guests where connection_id = ${connB}::uuid`;
    expect(kept).toEqual({ name: "kept", missing_since: null });

    expect(await linkOf(srvConfig)).toBe((await guest(101))?.id);
    expect(await linkOf(srvGuess)).toBeNull();
    const rows = await client`
      select actor_id, entity_type, entity_id, data from activity_log
      where action = 'server.proxmoxAutoLinked'`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      {
        actor_id: null,
        entity_type: "server",
        entity_id: srvConfig,
        data: {
          server: "Example 1",
          connection: "Node A",
          node: "pve1",
          vmid: 101,
          address: "10.20.0.15",
        },
      },
    ]);
  });

  it("keeps the config read time between reads and marks a vanished guest missing once", async () => {
    nodeA.seen = [];
    serveInventory(nodeA, [rawGuest("pve1", 101, "app")], configs);
    await syncAll({ now: at(1), resolve: noDns });
    await syncAll({ now: at(2), resolve: noDns });

    expect(configReads(nodeA)).toEqual([]);
    expect(await guest(101)).toMatchObject({
      config_read_at: "2026-12-04 08:00:00",
      last_seen_at: "2026-12-04 08:02:00",
      missing_since: null,
    });
    expect((await guest(112))?.missing_since).toBe("2026-12-04 08:01:00");
    expect((await guest(9000))?.missing_since).toBe("2026-12-04 08:01:00");

    serveInventory(nodeA, full(), configs);
    await syncAll({ now: at(3), resolve: noDns });
    expect((await guest(112))?.missing_since).toBeNull();
    // Still linked: nothing unlinks automatically, and no second record.
    expect(await linkOf(srvConfig)).toBe((await guest(101))?.id);
    const [{ count }] = (await client`
      select count(*)::int as count from activity_log
      where action = 'server.proxmoxAutoLinked'`) as unknown as [
      { count: number },
    ];
    expect(count).toBe(1);
  });

  it("links a server only to a guest that is neither hidden nor missing", async () => {
    const { linkServerToGuest } = await import("@/lib/proxmox/sync-repository");
    const insertGuest = async (
      vmid: number,
      extra: { hidden?: boolean; missing?: boolean } = {}
    ) => {
      const [row] = await client`
        insert into proxmox_guests (connection_id, node, vmid, type, name, status,
          last_seen_at, hidden_at, missing_since)
        values (${connB}::uuid, 'pve2', ${vmid}, 'qemu', ${`guest-${vmid}`}, 'running',
          '2026-12-01 00:00:00',
          ${extra.hidden ? "2026-12-01 00:00:00" : null},
          ${extra.missing ? "2026-12-01 00:00:00" : null})
        returning id`;
      return row?.id as string;
    };
    const hidden = await insertGuest(310, { hidden: true });
    const missing = await insertGuest(311, { missing: true });
    const plain = await insertGuest(312);
    const [srv] = await client`
      insert into servers (name, host, username, auth)
      values ('Example 3', '10.20.0.31', 'ops', 'key') returning id`;
    const id = srv?.id as string;

    expect(await linkServerToGuest(id, hidden)).toBe(false);
    expect(await linkServerToGuest(id, missing)).toBe(false);
    expect(await linkOf(id)).toBeNull();
    expect(await linkServerToGuest(id, plain)).toBe(true);
    expect(await linkOf(id)).toBe(plain);
  });

  it("drops a connection's guests and their server links with the connection", async () => {
    await client`delete from proxmox_connections where id = ${connA}::uuid`;
    const [{ count }] = (await client`
      select count(*)::int as count from proxmox_guests where connection_id = ${connA}::uuid`) as unknown as [
      { count: number },
    ];
    expect(count).toBe(0);
    expect(await linkOf(srvConfig)).toBeNull();
  });
});
