import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Discovery, adopt, link and drift against a real Postgres (the local
// menara-postgres container, a scratch database migrated with `menara
// migrate`, dropped after). Guests are inserted as a sync would store them:
// no Proxmox node is contacted, and DNS is a stub.
//
//   PROXMOX_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/proxmox-discovery-scratch.test.ts
const enabled = process.env.PROXMOX_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "proxmox_discovery_scratch";

const ADMIN = "00000000-0000-7000-8000-00000000a001";
const OBSERVER = "00000000-0000-7000-8000-00000000a002";
const who = vi.hoisted(() => ({ id: "", role: "admin" }));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => {
  const current = async () => ({
    user: { id: who.id, role: who.role },
    session: { signInMethod: "passkey" },
  });
  return { requireSession: current, getServerSession: current };
});

// Requests never resolve: only the sync does, with an injected resolver here.
const dns = vi.hoisted(() => ({
  resolve4: vi.fn(async (): Promise<string[]> => {
    throw new Error("DNS must not be resolved outside the sync");
  }),
}));
vi.mock("node:dns/promises", () => ({ ...dns, default: dns }));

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

type Discovery = typeof import("@/server/services/proxmox-discovery");
type Servers = typeof import("@/server/services/servers");
type Sync = typeof import("@/lib/proxmox/sync");

const dnsMap: Record<string, string[]> = {
  "app.example.test": ["10.20.0.41"],
};
const T1 = new Date("2026-12-04T09:00:00Z");
const T2 = new Date("2026-12-04T09:01:00Z");
const resolve = async (host: string) => {
  const ips = dnsMap[host];
  if (!ips) throw new Error(`ENOTFOUND ${host}`);
  return ips;
};

async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as { status?: number; code?: string };
  }
  throw new Error("expected a rejection");
}

describe.skipIf(!enabled)("proxmox discovery on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;
  let previousKey: string | undefined;
  let svc: Discovery;
  let servers: Servers;
  let sync: Sync;
  let connA = "";
  let connB = "";

  async function guest(
    conn: string,
    node: string,
    vmid: number,
    name: string,
    addresses: Array<{ address: string; source: "config" | "name" }>,
    extra: { template?: boolean; missing?: boolean; hidden?: boolean } = {}
  ): Promise<string> {
    const [row] = await client`
      insert into proxmox_guests
        (connection_id, node, vmid, type, name, status, template, maxcpu, cpu,
         maxmem, mem, uptime, addresses, last_seen_at, missing_since, hidden_at)
      values (${conn}::uuid, ${node}, ${vmid}, 'qemu', ${name}, 'running',
        ${extra.template ?? false}, 4, 0.25, ${8 * 1024 ** 3}, ${2 * 1024 ** 3},
        3600, ${client.json(addresses)}, '2026-12-04 08:00:00',
        ${extra.missing ? "2026-12-04 08:05:00" : null},
        ${extra.hidden ? "2026-12-04 08:00:00" : null})
      returning id`;
    return row?.id as string;
  }

  async function server(
    name: string,
    host: string,
    linkedGuest: string | null = null,
    username = "ops"
  ): Promise<string> {
    const [row] = await client`
      insert into servers (name, host, username, auth, proxmox_guest_id,
        host_key_type, host_key, host_key_fingerprint, host_key_pinned_at)
      values (${name}, ${host}, ${username}, 'key', ${linkedGuest},
        'ssh-ed25519', 'AAAA', 'SHA256:pinned', now())
      returning id`;
    return row?.id as string;
  }

  async function linkOf(serverId: string) {
    const [row] = await client`
      select proxmox_guest_id from servers where id = ${serverId}::uuid`;
    return (row?.proxmox_guest_id as string | null) ?? null;
  }

  async function activity(action: string) {
    const rows = await client`
      select actor_id, entity_id, data from activity_log
      where action = ${action} order by created_at, id`;
    return rows.map((r) => ({ ...r }));
  }

  const asAdmin = () => {
    who.id = ADMIN;
    who.role = "admin";
  };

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

    await client`
      insert into users (id, name, email, role) values
        (${ADMIN}, 'Admin One', 'admin@example.com', 'admin'),
        (${OBSERVER}, 'Observer One', 'observer@example.com', 'observer')`;
    const [a] = await client`
      insert into proxmox_connections (name, api_url, token_id, token_secret, fingerprint)
      values ('Node A', 'https://10.20.0.2:8006', 'menara@pve!discovery', 'x', 'AA')
      returning id`;
    const [b] = await client`
      insert into proxmox_connections (name, api_url, token_id, token_secret, fingerprint)
      values ('Node B', 'https://10.30.0.2:8006', 'menara@pve!discovery', 'x', 'BB')
      returning id`;
    connA = a?.id as string;
    connB = b?.id as string;

    svc = await import("@/server/services/proxmox-discovery");
    servers = await import("@/server/services/servers");
    sync = await import("@/lib/proxmox/sync");
    asAdmin();
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    process.env.DATABASE_URL = previousUrl;
    process.env.SECRETS_KEY = previousKey;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  it("lists unlinked guests, never templates or missing ones, hidden only when asked", async () => {
    const free = await guest(connA, "pve1", 101, "app-15", [
      { address: "10.20.0.15", source: "config" },
    ]);
    const linked = await guest(connA, "pve1", 102, "db-16", [
      { address: "10.20.0.16", source: "config" },
    ]);
    await server("Linked 16", "10.20.0.16", linked);
    await guest(connA, "pve1", 9000, "tmpl-50", [], { template: true });
    await guest(connA, "pve1", 104, "gone-17", [], { missing: true });
    const hidden = await guest(connA, "pve1", 105, "desk-18", [], {
      hidden: true,
    });
    const other = await guest(connB, "pve2", 101, "other-19", [
      { address: "10.30.0.19", source: "name" },
    ]);

    const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();
    expect(ids(await svc.listDiscovered({}))).toEqual([free, other].sort());
    expect(ids(await svc.listDiscovered({ includeHidden: true }))).toEqual(
      [free, hidden, other].sort()
    );
    expect(ids(await svc.listDiscovered({ connectionId: connB }))).toEqual([
      other,
    ]);
    const [row] = await svc.listDiscovered({ connectionId: connB });
    expect(row).toMatchObject({
      connectionId: connB,
      connectionName: "Node B",
      node: "pve2",
      vmid: 101,
      type: "qemu",
      name: "other-19",
      status: "running",
      cpu: 0.25,
      maxcpu: 4,
      mem: 2 * 1024 ** 3,
      maxmem: 8 * 1024 ** 3,
      addresses: [{ address: "10.30.0.19", source: "name" }],
      hiddenAt: null,
    });
    expect(JSON.stringify(row)).not.toContain("menara@pve");
  });

  it("hides and unhides a guest with who and when, and records both", async () => {
    const id = await guest(connA, "pve1", 110, "printer-20", []);
    await svc.hideGuest(id);
    const [hiddenRow] = await client`
      select hidden_at, hidden_by from proxmox_guests where id = ${id}::uuid`;
    expect(hiddenRow?.hidden_at).not.toBeNull();
    expect(hiddenRow?.hidden_by).toBe(ADMIN);
    expect((await svc.listDiscovered({})).some((g) => g.id === id)).toBe(false);

    await svc.unhideGuest(id);
    const [shown] = await client`
      select hidden_at, hidden_by from proxmox_guests where id = ${id}::uuid`;
    expect(shown).toEqual({ hidden_at: null, hidden_by: null });
    const expected = {
      actor_id: ADMIN,
      entity_id: id,
      data: {
        guest: "printer-20",
        connection: "Node A",
        node: "pve1",
        vmid: 110,
      },
    };
    expect(await activity("proxmox.guest.hidden")).toEqual([expected]);
    expect(await activity("proxmox.guest.unhidden")).toEqual([expected]);
  });

  it("adopts a guest: the server is created and linked, with both activity rows", async () => {
    const id = await guest(connA, "pve1", 120, "api-21", [
      { address: "10.20.0.21", source: "config" },
    ]);
    const result = await svc.adoptGuest(id, {
      name: "api-21",
      host: "10.20.0.21",
      username: "deploy",
      auth: "key",
      sshFrom: "10.20.0.1",
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.proxmoxGuestId).toBe(id);
    expect(await linkOf(result.data.id)).toBe(id);
    expect(
      (await activity("server.created")).map((r) => r.entity_id)
    ).toContain(result.data.id);
    expect(await activity("proxmox.guest.adopted")).toEqual([
      {
        actor_id: ADMIN,
        entity_id: result.data.id,
        data: {
          server: "api-21",
          guest: "api-21",
          connection: "Node A",
          node: "pve1",
          vmid: 120,
        },
      },
    ]);
    expect((await svc.listDiscovered({})).some((g) => g.id === id)).toBe(false);

    const again = await rejection(
      svc.adoptGuest(id, {
        name: "api-21 again",
        host: "10.20.0.21",
        username: "deploy",
        password: "secret",
      })
    );
    expect(again).toMatchObject({
      status: 409,
      code: "proxmoxGuestAlreadyLinked",
    });
    const [{ count }] = (await client`
      select count(*)::int as count from servers where name = 'api-21 again'`) as unknown as [
      { count: number },
    ];
    expect(count).toBe(0);
  });

  it("refuses a missing guest and leaves no server or link when creating fails", async () => {
    const missing = await guest(connA, "pve1", 130, "old-22", [], {
      missing: true,
    });
    expect(
      await rejection(
        svc.adoptGuest(missing, {
          name: "old-22",
          host: "10.20.0.22",
          username: "ops",
          password: "secret",
        })
      )
    ).toMatchObject({ status: 409, code: "proxmoxGuestMissing" });

    const id = await guest(connA, "pve1", 131, "new-23", []);
    // Invalid input: a key server needs its from= address.
    const invalid = await svc.adoptGuest(id, {
      name: "new-23",
      host: "10.20.0.23",
      username: "ops",
      auth: "key",
    });
    expect(invalid.success).toBe(false);

    // The insert itself fails.
    await client.unsafe(`
      create function fail_insert() returns trigger language plpgsql as
        $$ begin raise exception 'insert refused'; end $$;
      create trigger fail_insert before insert on servers
        for each row execute function fail_insert();`);
    try {
      const failed = await svc.adoptGuest(id, {
        name: "new-23",
        host: "10.20.0.23",
        username: "ops",
        password: "secret",
      });
      expect(failed.success).toBe(false);
    } finally {
      await client.unsafe(`
        drop trigger fail_insert on servers;
        drop function fail_insert();`);
    }
    const rows = await client`
      select id from servers where proxmox_guest_id = ${id}::uuid or name = 'new-23'`;
    expect(rows).toHaveLength(0);
    expect((await svc.listDiscovered({})).some((g) => g.id === id)).toBe(true);
  });

  it("prefills from the config address over the name guess and remembers the last username per connection", async () => {
    const both = await guest(connA, "pve1", 140, "cache-24", [
      { address: "10.20.0.99", source: "config" },
      { address: "10.20.0.24", source: "name" },
    ]);
    const guessed = await guest(connA, "pve1", 141, "queue-25", [
      { address: "10.20.0.25", source: "name" },
    ]);
    const bare = await guest(connB, "pve2", 142, "bare", []);

    // The last adopt on Node A used "deploy" (previous test).
    expect(await svc.adoptDefaults(both)).toEqual({
      name: "cache-24",
      host: "10.20.0.99",
      hostSource: "config",
      username: "deploy",
    });
    expect(await svc.adoptDefaults(guessed)).toMatchObject({
      host: "10.20.0.25",
      hostSource: "name",
    });
    expect(await svc.adoptDefaults(bare)).toEqual({
      name: "bare",
      host: null,
      hostSource: null,
      username: null,
    });

    const adopted = await svc.adoptGuest(guessed, {
      name: "queue-25",
      host: "10.20.0.25",
      username: "admin2",
      password: "secret",
    });
    expect(adopted.success).toBe(true);
    expect((await svc.adoptDefaults(both)).username).toBe("admin2");
  });

  it("suggests a re-link when the linked VM moved, and linkServer re-links it", async () => {
    const before = await guest(connA, "pve1", 150, "moved-30", [
      { address: "10.20.0.30", source: "config" },
    ]);
    const srv = await server("Moved 30", "10.20.0.30", before);
    await client`
      update proxmox_guests set missing_since = '2026-12-04 08:10:00'
      where id = ${before}::uuid`;
    const after = await guest(connB, "pve2", 250, "moved-30", [
      { address: "10.20.0.30", source: "config" },
    ]);
    // A hidden guest with the same address is never offered.
    await guest(
      connB,
      "pve2",
      251,
      "decoy-30",
      [{ address: "10.20.0.30", source: "config" }],
      { hidden: true }
    );

    const suggestions = await svc.linkSuggestions(srv);
    expect(suggestions).toEqual([
      expect.objectContaining({
        serverId: srv,
        serverName: "Moved 30",
        kind: "moved",
        // The guest the server is linked to now, for the replace confirm.
        current: { connectionName: "Node A", node: "pve1", vmid: 150 },
        guests: [
          expect.objectContaining({
            id: after,
            connectionName: "Node B",
            node: "pve2",
            vmid: 250,
          }),
        ],
      }),
    ]);
    // Still linked to the missing guest: nothing changes on its own.
    expect(await linkOf(srv)).toBe(before);

    await svc.linkServer(srv, after);
    expect(await linkOf(srv)).toBe(after);
    expect(await svc.linkSuggestions(srv)).toEqual([]);
    expect(await activity("server.proxmoxLinked")).toEqual([
      {
        actor_id: ADMIN,
        entity_id: srv,
        data: {
          server: "Moved 30",
          guest: "moved-30",
          connection: "Node B",
          node: "pve2",
          vmid: 250,
          fromGuest: "moved-30",
          fromConnection: "Node A",
          fromNode: "pve1",
          fromVmid: 150,
        },
      },
    ]);

    // Another server cannot take a linked guest.
    const second = await server("Second 30", "10.20.0.31");
    expect(await rejection(svc.linkServer(second, after))).toMatchObject({
      status: 409,
      code: "proxmoxGuestAlreadyLinked",
    });
  });

  it("offers a guessed match and strips guests a server already links", async () => {
    const g = await guest(connA, "pve1", 160, "guess-32", [
      { address: "10.20.0.32", source: "name" },
    ]);
    const srv = await server("Guess 32", "10.20.0.32");
    const all = await svc.linkSuggestions();
    expect(all.find((s) => s.serverId === srv)).toMatchObject({
      kind: "guessed",
      current: null,
      guests: [expect.objectContaining({ id: g })],
    });
    const other = await server("Taker 32", "10.20.0.132");
    await svc.linkServer(other, g);
    // A first link names no previous guest.
    const [first] = (await activity("server.proxmoxLinked")).filter(
      (r) => r.entity_id === other
    );
    expect(first?.data).toEqual({
      server: "Taker 32",
      guest: "guess-32",
      connection: "Node A",
      node: "pve1",
      vmid: 160,
    });
    expect(
      (await svc.linkSuggestions()).find((s) => s.serverId === srv)
    ).toBeUndefined();
  });

  it("shows drift on a DNS host as a warning only and refuses to replace the name", async () => {
    const g = await guest(connA, "pve1", 170, "app-40", [
      { address: "10.20.0.40", source: "config" },
    ]);
    const srv = await server("Named 40", "app.example.test", g);
    // Never resolved yet: no comparable addresses, so no drift.
    expect((await servers.getServerById(srv))?.proxmox?.drift).toBeNull();

    // The sync stores the lookup of every DNS host, linked ones too.
    await sync.refreshLinks(resolve, T1, new Set([connA]));
    const stored = async () =>
      (
        await client`
          select resolved_addresses, resolved_at from servers where id = ${srv}::uuid`
      )[0];
    expect(await stored()).toEqual({
      resolved_addresses: ["10.20.0.41"],
      resolved_at: T1,
    });
    // A failed lookup keeps the last value and its time: drift stays.
    await sync.refreshLinks(
      async () => {
        throw new Error("queryA ETIMEOUT");
      },
      T2,
      new Set([connA])
    );
    expect(await stored()).toEqual({
      resolved_addresses: ["10.20.0.41"],
      resolved_at: T1,
    });

    const view = await servers.getServerById(srv);
    expect(view?.proxmox).toEqual({
      connectionName: "Node A",
      node: "pve1",
      vmid: 170,
      type: "qemu",
      status: "running",
      cpu: 0.25,
      maxcpu: 4,
      mem: 2 * 1024 ** 3,
      maxmem: 8 * 1024 ** 3,
      uptime: 3600,
      lastSeenAt: expect.any(Date),
      webUrl: "https://10.20.0.2:8006/#v1:0:=qemu%2F170:4:::::::",
      drift: { configAddresses: ["10.20.0.40"] },
    });
    expect(
      await rejection(svc.updateServerAddressFromGuest(srv))
    ).toMatchObject({ status: 409, code: "proxmoxAddressNotIp" });

    // A name that no longer exists clears the stored lookup: no drift.
    await sync.refreshLinks(
      async () => {
        throw Object.assign(new Error("queryA ENOTFOUND"), {
          code: "ENOTFOUND",
        });
      },
      T2,
      new Set([connA])
    );
    expect(await stored()).toEqual({
      resolved_addresses: null,
      resolved_at: null,
    });
    expect((await servers.getServerById(srv))?.proxmox?.drift).toBeNull();

    // A name that never resolved: no drift, and no error.
    const g2 = await guest(connA, "pve1", 171, "app-42", [
      { address: "10.20.0.42", source: "config" },
    ]);
    const unresolved = await server("Unresolved", "nowhere.example.test", g2);
    expect(
      (await servers.getServerById(unresolved))?.proxmox?.drift
    ).toBeNull();
  });

  it("updates an IP host from the single config address through updateServer, clearing the pin", async () => {
    const g = await guest(connA, "pve1", 180, "ip-51", [
      { address: "10.20.0.51", source: "config" },
    ]);
    const srv = await server("Ip 50", "10.20.0.50", g);
    expect((await servers.getServerById(srv))?.proxmox?.drift).toEqual({
      configAddresses: ["10.20.0.51"],
    });

    const result = await svc.updateServerAddressFromGuest(srv);
    expect(result.success).toBe(true);
    const [row] = await client`
      select host, host_key, host_key_fingerprint from servers where id = ${srv}::uuid`;
    expect(row).toEqual({
      host: "10.20.0.51",
      host_key: null,
      host_key_fingerprint: null,
    });
    const updated = (await activity("server.updated")).filter(
      (r) => r.entity_id === srv
    );
    expect(updated).toHaveLength(1);
    expect(updated[0]?.data).toMatchObject({ hostKeyCleared: "true" });
    expect((await servers.getServerById(srv))?.proxmox?.drift).toBeNull();

    const two = await guest(connA, "pve1", 181, "two-52", [
      { address: "10.20.0.52", source: "config" },
      { address: "10.20.0.53", source: "config" },
    ]);
    const multi = await server("Multi 52", "10.20.0.60", two);
    expect(
      await rejection(svc.updateServerAddressFromGuest(multi))
    ).toMatchObject({ status: 409, code: "proxmoxNoConfigAddress" });
    const lone = await server("Lone", "10.20.0.61");
    expect(
      await rejection(svc.updateServerAddressFromGuest(lone))
    ).toMatchObject({ status: 409, code: "proxmoxNotLinked" });
  });

  it("unlinks on request and refuses a second unlink", async () => {
    const g = await guest(connA, "pve1", 190, "unlink-70", []);
    const srv = await server("Unlink 70", "10.20.0.70", g);
    await svc.unlinkServer(srv);
    expect(await linkOf(srv)).toBeNull();
    expect(await activity("server.proxmoxUnlinked")).toEqual([
      {
        actor_id: ADMIN,
        entity_id: srv,
        data: {
          server: "Unlink 70",
          guest: "unlink-70",
          connection: "Node A",
          node: "pve1",
          vmid: 190,
        },
      },
    ]);
    expect(await rejection(svc.unlinkServer(srv))).toMatchObject({
      status: 409,
      code: "proxmoxNotLinked",
    });
  });

  it("shows a viewer the status of servers they can see, but refuses discovery and adopt", async () => {
    const g = await guest(connB, "pve2", 300, "seen-80", []);
    const srv = await server("Seen 80", "10.30.0.80", g);
    who.id = OBSERVER;
    who.role = "observer";
    try {
      const list = await servers.getServers();
      const seen = list.find((s) => s.id === srv);
      expect(seen?.proxmox).toMatchObject({
        connectionName: "Node B",
        status: "running",
        webUrl: "https://10.30.0.2:8006/#v1:0:=qemu%2F300:4:::::::",
        drift: null,
      });
      expect(list.find((s) => s.name === "Lone")?.proxmox).toBeNull();
      expect(JSON.stringify(list)).not.toContain("menara@pve");

      const free = await guest(connB, "pve2", 301, "free-81", []);
      for (const call of [
        () => svc.listDiscovered({}),
        () => svc.hideGuest(free),
        () => svc.adoptDefaults(free),
        () =>
          svc.adoptGuest(free, {
            name: "x",
            host: "10.30.0.81",
            username: "ops",
            password: "secret",
          }),
        () => svc.linkSuggestions(),
        () => svc.linkServer(srv, free),
        () => svc.unlinkServer(srv),
        () => svc.updateServerAddressFromGuest(srv),
      ])
        expect(await rejection(call())).toMatchObject({ status: 403 });
    } finally {
      asAdmin();
    }
  });

  it("gives one server the same suggestion the full list gives it", async () => {
    const g = await guest(connA, "pve1", 400, "shared-90", [
      { address: "10.20.0.90", source: "config" },
    ]);
    const a = await server("Shared A", "10.20.0.90");
    const b = await server("Shared B", "10.20.0.90");
    const all = await svc.linkSuggestions();
    for (const id of [a, b]) {
      const own = await svc.linkSuggestions(id);
      expect(own).toEqual([
        expect.objectContaining({
          serverId: id,
          kind: "ambiguous",
          guests: [expect.objectContaining({ id: g })],
        }),
      ]);
      expect(own).toEqual(all.filter((s) => s.serverId === id));
    }
  });

  it("never auto-links a hidden guest, and the reader agrees with the sync", async () => {
    const hidden = await guest(
      connA,
      "pve1",
      410,
      "hidden-95",
      [{ address: "10.20.0.95", source: "config" }],
      { hidden: true }
    );
    const visible = await guest(connA, "pve1", 411, "web-95", [
      { address: "10.20.0.95", source: "name" },
    ]);
    const srv = await server("Hidden 95", "10.20.0.95");

    await sync.refreshLinks(resolve, T2, new Set([connA]));

    expect(await linkOf(srv)).toBeNull();
    const own = await svc.linkSuggestions(srv);
    expect(own).toEqual([
      expect.objectContaining({
        kind: "guessed",
        guests: [expect.objectContaining({ id: visible })],
      }),
    ]);
    expect(JSON.stringify(own)).not.toContain(hidden);
    expect(dns.resolve4).not.toHaveBeenCalled();
  });
});
