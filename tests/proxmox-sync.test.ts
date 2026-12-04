import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { AddressCandidate } from "@/lib/proxmox/addresses";
import type { GuestAddrs } from "@/lib/proxmox/matching";
import type { GuestWrite, KnownGuest } from "@/lib/proxmox/sync-repository";
import {
  configReads,
  FIXTURE_FINGERPRINT,
  type MockProxmox,
  OTHER_FINGERPRINT,
  rawGuest,
  serveInventory,
  startMockProxmox,
} from "./support/proxmox-server";

// The inventory sync against local HTTPS stand-ins for Proxmox nodes, with the
// database replaced by an in-memory store (the SQL itself is covered by
// tests/proxmox-sync-scratch.test.ts). DNS is injected.

type StoredGuest = GuestWrite & {
  id: string;
  hidden?: boolean;
  connectionId: string;
  lastSeenAt: Date;
  missingSince: Date | null;
};
type StoredConnection = {
  id: string;
  name: string;
  apiUrl: string;
  tokenId: string;
  tokenSecret: string;
  fingerprint: string;
  lastSyncAt: Date | null;
  lastErrorCode: string | null;
  lastErrorParams: Record<string, string | number> | null;
};
type StoredServer = {
  id: string;
  host: string;
  proxmoxGuestId: string | null;
  resolvedAddresses?: string[] | null;
  resolvedAt?: Date | null;
};

const store = vi.hoisted(() => ({
  connections: [] as StoredConnection[],
  guests: [] as StoredGuest[],
  servers: [] as StoredServer[],
  nextId: 1,
  // Simulates a link that lost a race with an adopt or a manual link.
  refuseLinks: false,
}));

const activity = vi.hoisted(() => ({ record: vi.fn(async () => {}) }));
vi.mock("@/lib/activity", () => ({ recordActivity: activity.record }));

vi.mock("@/lib/proxmox/sync-repository", () => ({
  listSyncConnections: async () => store.connections.map((c) => ({ ...c })),
  findSyncConnection: async (id: string) =>
    store.connections.find((c) => c.id === id) ?? null,
  listKnownGuests: async (connectionId: string): Promise<KnownGuest[]> =>
    store.guests
      .filter((g) => g.connectionId === connectionId)
      .map((g) => ({
        id: g.id,
        node: g.node,
        vmid: g.vmid,
        name: g.name,
        configReadAt: g.configReadAt,
        addresses: g.addresses,
      })),
  saveSyncedGuests: async (
    connectionId: string,
    now: Date,
    rows: GuestWrite[]
  ) => {
    const seen = new Set<string>();
    for (const row of rows) {
      const existing = store.guests.find(
        (g) =>
          g.connectionId === connectionId &&
          g.node === row.node &&
          g.vmid === row.vmid
      );
      if (existing) {
        Object.assign(existing, {
          ...row,
          configReadAt: row.configReadAt ?? existing.configReadAt,
          lastSeenAt: now,
          missingSince: null,
        });
        seen.add(existing.id);
      } else {
        const id = `guest-${store.nextId++}`;
        store.guests.push({
          ...row,
          id,
          connectionId,
          lastSeenAt: now,
          missingSince: null,
        });
        seen.add(id);
      }
    }
    for (const g of store.guests) {
      if (g.connectionId === connectionId && !seen.has(g.id))
        g.missingSince ??= now;
    }
    const c = store.connections.find((x) => x.id === connectionId);
    if (c)
      Object.assign(c, {
        lastSyncAt: now,
        lastErrorCode: null,
        lastErrorParams: null,
      });
  },
  recordSyncFailure: async (
    connectionId: string,
    code: string,
    params: Record<string, string | number> | null
  ) => {
    const c = store.connections.find((x) => x.id === connectionId);
    if (c) Object.assign(c, { lastErrorCode: code, lastErrorParams: params });
  },
  loadLinkInputs: async () => ({
    servers: store.servers.map((s) => ({
      ...s,
      resolvedAddresses: s.resolvedAddresses ?? null,
      name: `Server ${s.id}`,
    })),
    guests: store.guests.map(
      (
        g
      ): GuestAddrs & {
        connectionName: string;
        node: string;
        vmid: number;
      } => ({
        guestId: g.id,
        connectionId: g.connectionId,
        connectionName:
          store.connections.find((c) => c.id === g.connectionId)?.name ?? "",
        node: g.node,
        vmid: g.vmid,
        missing: g.missingSince !== null,
        hidden: g.hidden ?? false,
        linkedServerId:
          store.servers.find((s) => s.proxmoxGuestId === g.id)?.id ?? null,
        addresses: g.addresses,
      })
    ),
  }),
  saveResolvedAddresses: async (
    name: string,
    addresses: string[],
    now: Date
  ) => {
    for (const s of store.servers)
      if (s.host.trim().toLowerCase() === name)
        Object.assign(s, { resolvedAddresses: addresses, resolvedAt: now });
  },
  clearResolvedAddresses: async (name: string) => {
    for (const s of store.servers)
      if (s.host.trim().toLowerCase() === name)
        Object.assign(s, { resolvedAddresses: null, resolvedAt: null });
  },
  linkServerToGuest: async (serverId: string, guestId: string) => {
    const server = store.servers.find((s) => s.id === serverId);
    if (store.refuseLinks || !server || server.proxmoxGuestId) return false;
    if (store.servers.some((s) => s.proxmoxGuestId === guestId)) return false;
    server.proxmoxGuestId = guestId;
    return true;
  },
}));

process.env.SECRETS_KEY ??= Buffer.alloc(32, 7).toString("base64");
const { encryptSecret } = await import("@/lib/secrets");
const { syncAll, syncConnection } = await import("@/lib/proxmox/sync");
const { computeLinks } = await import("@/lib/proxmox/matching");
const { serverAddrs } = await import("@/lib/proxmox/resolve");
const repository = await import("@/lib/proxmox/sync-repository");

let nodeA: MockProxmox;
let nodeB: MockProxmox;

beforeAll(async () => {
  nodeA = await startMockProxmox();
  nodeB = await startMockProxmox();
});

afterAll(async () => {
  await nodeA.close();
  await nodeB.close();
});

function connection(
  id: string,
  apiUrl: string,
  fingerprint = FIXTURE_FINGERPRINT
): StoredConnection {
  return {
    id,
    name: id,
    apiUrl,
    tokenId: "menara@pve!discovery",
    tokenSecret: encryptSecret("sync-test-secret"),
    fingerprint,
    lastSyncAt: null,
    lastErrorCode: null,
    lastErrorParams: null,
  };
}

const T0 = new Date("2026-12-04T08:00:00Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const noDns = vi.fn(async (_host: string): Promise<string[]> => []);

function guestOf(connectionId: string, vmid: number): StoredGuest {
  const g = store.guests.find(
    (x) => x.connectionId === connectionId && x.vmid === vmid
  );
  if (!g) throw new Error(`no guest ${connectionId}/${vmid}`);
  return g;
}

const configAddrs = (g: StoredGuest): AddressCandidate[] =>
  g.addresses.filter((a) => a.source === "config");

beforeEach(() => {
  store.connections = [connection("conn-a", nodeA.apiUrl)];
  store.guests = [];
  store.servers = [];
  nodeA.routes = {};
  nodeA.seen = [];
  nodeB.routes = {};
  nodeB.seen = [];
  noDns.mockClear();
  store.refuseLinks = false;
  activity.record.mockClear();
});

describe("syncConnection", () => {
  it("stores every guest with its metrics and clears the error", async () => {
    store.connections[0] = {
      ...(store.connections[0] as StoredConnection),
      lastErrorCode: "proxmoxUnreachable",
    };
    serveInventory(
      nodeA,
      [
        rawGuest("pve1", 101, "app-15", { tags: "db;prod" }),
        rawGuest("pve1", 102, "worker", { type: "lxc", status: "stopped" }),
      ],
      { "pve1/101": { ipconfig0: "ip=10.20.0.15/24,gw=10.20.0.1" } }
    );

    const result = await syncConnection("conn-a", { now: T0, resolve: noDns });

    expect(result).toEqual({ guests: 2 });
    const app = guestOf("conn-a", 101);
    expect(app).toMatchObject({
      node: "pve1",
      type: "qemu",
      name: "app-15",
      status: "running",
      tags: ["db", "prod"],
      cpu: 0.25,
      maxcpu: 2,
      configReadAt: T0,
      lastSeenAt: T0,
      missingSince: null,
    });
    expect(app.addresses).toEqual([
      { address: "10.20.0.15", source: "config" },
      // The mock node listens on 127.0.0.1, so the name guess lands there.
      { address: "127.0.0.15", source: "name" },
    ]);
    expect(guestOf("conn-a", 102)).toMatchObject({
      type: "lxc",
      status: "stopped",
    });
    expect(store.connections[0]).toMatchObject({
      lastSyncAt: T0,
      lastErrorCode: null,
    });
  });

  it("marks a vanished guest missing once and clears it when it returns", async () => {
    const both = [rawGuest("pve1", 101, "app"), rawGuest("pve1", 102, "db")];
    serveInventory(nodeA, both);
    await syncConnection("conn-a", { now: at(0), resolve: noDns });

    serveInventory(nodeA, [rawGuest("pve1", 101, "app")]);
    await syncConnection("conn-a", { now: at(1), resolve: noDns });
    await syncConnection("conn-a", { now: at(2), resolve: noDns });
    expect(guestOf("conn-a", 102).missingSince).toEqual(at(1));
    expect(guestOf("conn-a", 101).missingSince).toBeNull();

    serveInventory(nodeA, both);
    await syncConnection("conn-a", { now: at(3), resolve: noDns });
    expect(guestOf("conn-a", 102).missingSince).toBeNull();
    expect(store.guests).toHaveLength(2);
  });

  it("reads configs only for new, renamed or stale guests, never templates", async () => {
    serveInventory(nodeA, [
      rawGuest("pve1", 101, "app"),
      rawGuest("pve1", 102, "db"),
      rawGuest("pve1", 9000, "ubuntu-tmpl-50", { template: 1 }),
    ]);
    await syncConnection("conn-a", { now: at(0), resolve: noDns });
    expect(configReads(nodeA).sort()).toEqual([
      "/nodes/pve1/qemu/101/config",
      "/nodes/pve1/qemu/102/config",
    ]);

    nodeA.seen = [];
    await syncConnection("conn-a", { now: at(1), resolve: noDns });
    expect(configReads(nodeA)).toEqual([]);

    serveInventory(nodeA, [
      rawGuest("pve1", 101, "app-renamed"),
      rawGuest("pve1", 102, "db"),
      rawGuest("pve1", 9000, "ubuntu-tmpl-50", { template: 1 }),
    ]);
    nodeA.seen = [];
    await syncConnection("conn-a", { now: at(2), resolve: noDns });
    expect(configReads(nodeA)).toEqual(["/nodes/pve1/qemu/101/config"]);

    nodeA.seen = [];
    await syncConnection("conn-a", { now: at(15), resolve: noDns });
    expect(configReads(nodeA)).toEqual([]);

    nodeA.seen = [];
    await syncConnection("conn-a", { now: at(16), resolve: noDns });
    // 102 was read at 0 (16 minutes ago); 101 at 2 (14 minutes ago).
    expect(configReads(nodeA)).toEqual(["/nodes/pve1/qemu/102/config"]);
    expect(guestOf("conn-a", 9000).addresses).toEqual([]);
  });

  it("keeps a guest's old config addresses when its config read fails", async () => {
    serveInventory(nodeA, [rawGuest("pve1", 101, "app")], {
      "pve1/101": { ipconfig0: "ip=10.20.0.15/24" },
    });
    await syncConnection("conn-a", { now: at(0), resolve: noDns });

    serveInventory(nodeA, [
      rawGuest("pve1", 101, "app-7"),
      rawGuest("pve1", 102, "db"),
    ]);
    nodeA.routes["/nodes/pve1/qemu/101/config"] = { status: 500 };
    const result = await syncConnection("conn-a", {
      now: at(1),
      resolve: noDns,
    });

    expect(result).toEqual({ guests: 2 });
    const app = guestOf("conn-a", 101);
    expect(app.name).toBe("app-7");
    expect(configAddrs(app)).toEqual([
      { address: "10.20.0.15", source: "config" },
    ]);
    // The name guess follows the new name; the failed read is retried later.
    expect(app.addresses).toContainEqual({
      address: "127.0.0.7",
      source: "name",
    });
    expect(app.configReadAt).toEqual(at(0));
    expect(guestOf("conn-a", 102).configReadAt).toEqual(at(1));
  });
});

describe("syncAll", () => {
  it("records a changed certificate on one connection and still syncs the other", async () => {
    store.connections = [
      connection("conn-a", nodeA.apiUrl, OTHER_FINGERPRINT),
      connection("conn-b", nodeB.apiUrl),
    ];
    store.guests = [rawGuestRow("conn-a", 101, "kept")];
    serveInventory(nodeA, [rawGuest("pve1", 101, "renamed")]);
    serveInventory(nodeB, [rawGuest("pve2", 201, "other")]);

    const results = await syncAll({ now: at(5), resolve: noDns });

    expect(results).toEqual([
      { connectionId: "conn-a", guests: 0, error: "proxmoxCertificateChanged" },
      { connectionId: "conn-b", guests: 1 },
    ]);
    const a = store.connections[0] as StoredConnection;
    expect(a.lastErrorCode).toBe("proxmoxCertificateChanged");
    expect(a.lastErrorParams).toMatchObject({
      expected: OTHER_FINGERPRINT,
      actual: FIXTURE_FINGERPRINT,
    });
    expect(a.lastSyncAt).toBeNull();
    // The last data stays: not renamed, not marked missing.
    expect(guestOf("conn-a", 101)).toMatchObject({
      name: "kept",
      missingSince: null,
    });
    // Nothing was asked of the node with the wrong certificate.
    expect(nodeA.seen).toEqual([]);
    expect(guestOf("conn-b", 201).name).toBe("other");
    expect(store.connections[1]?.lastSyncAt).toEqual(at(5));
  });

  it("keeps the same VMID on two connections as two guests and links the right one", async () => {
    store.connections.push(connection("conn-b", nodeB.apiUrl));
    serveInventory(nodeA, [rawGuest("pve1", 100, "app")], {
      "pve1/100": { ipconfig0: "ip=10.20.0.15/24" },
    });
    serveInventory(nodeB, [rawGuest("pve2", 100, "app")], {
      "pve2/100": { ipconfig0: "ip=10.30.0.15/24" },
    });
    store.servers = [{ id: "srv-1", host: "10.30.0.15", proxmoxGuestId: null }];

    await syncAll({ now: T0, resolve: noDns });

    expect(store.guests).toHaveLength(2);
    expect(store.servers[0]?.proxmoxGuestId).toBe(guestOf("conn-b", 100).id);
  });

  it("auto-links a unique config match but not a guessed one", async () => {
    serveInventory(
      nodeA,
      [rawGuest("pve1", 101, "app"), rawGuest("pve1", 112, "Ubuntu-DB-112")],
      { "pve1/101": { ipconfig0: "ip=10.20.0.15/24" } }
    );
    store.servers = [
      { id: "srv-config", host: "10.20.0.15", proxmoxGuestId: null },
      { id: "srv-guess", host: "127.0.0.112", proxmoxGuestId: null },
    ];

    await syncAll({ now: T0, resolve: noDns });

    expect(store.servers).toEqual([
      {
        id: "srv-config",
        host: "10.20.0.15",
        proxmoxGuestId: guestOf("conn-a", 101).id,
      },
      { id: "srv-guess", host: "127.0.0.112", proxmoxGuestId: null },
    ]);
    // Neither host is a name: nothing to resolve.
    expect(noDns).not.toHaveBeenCalled();
    expect(activity.record).toHaveBeenCalledTimes(1);
    expect(activity.record).toHaveBeenCalledWith({
      actorId: null,
      action: "server.proxmoxAutoLinked",
      entityType: "server",
      entityId: "srv-config",
      data: {
        server: "Server srv-config",
        connection: "conn-a",
        node: "pve1",
        vmid: 101,
        address: "10.20.0.15",
      },
    });
  });

  it("records nothing when the link loses a race", async () => {
    serveInventory(nodeA, [rawGuest("pve1", 101, "app")], {
      "pve1/101": { ipconfig0: "ip=10.20.0.15/24" },
    });
    store.servers = [
      { id: "srv-config", host: "10.20.0.15", proxmoxGuestId: null },
    ];
    store.refuseLinks = true;

    await syncAll({ now: T0, resolve: noDns });

    expect(store.servers[0]?.proxmoxGuestId).toBeNull();
    expect(activity.record).not.toHaveBeenCalled();
  });

  it("resolves each DNS host once and treats a failed lookup as no address", async () => {
    serveInventory(
      nodeA,
      [rawGuest("pve1", 101, "app"), rawGuest("pve1", 102, "db")],
      {
        "pve1/101": { ipconfig0: "ip=10.20.0.15/24" },
        "pve1/102": { ipconfig0: "ip=10.20.0.16/24" },
      }
    );
    store.servers = [
      { id: "srv-1", host: "app.example.test", proxmoxGuestId: null },
      { id: "srv-2", host: "APP.example.test", proxmoxGuestId: null },
      { id: "srv-3", host: "gone.example.test", proxmoxGuestId: null },
    ];
    const resolve = vi.fn(async (host: string) => {
      if (host === "app.example.test") return ["10.20.0.15"];
      throw Object.assign(new Error("queryA ENOTFOUND"), { code: "ENOTFOUND" });
    });

    const results = await syncAll({ now: T0, resolve });

    expect(results).toEqual([{ connectionId: "conn-a", guests: 2 }]);
    expect(resolve.mock.calls.map((c) => c[0]).sort()).toEqual([
      "app.example.test",
      "gone.example.test",
    ]);
    // Two servers claim the same guest: neither is auto-linked.
    expect(store.servers.map((s) => s.proxmoxGuestId)).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("links a DNS host to the guest its name resolves to", async () => {
    serveInventory(nodeA, [rawGuest("pve1", 101, "app")], {
      "pve1/101": { ipconfig0: "ip=10.20.0.15/24" },
    });
    store.servers = [
      { id: "srv-1", host: "app.example.test", proxmoxGuestId: null },
    ];

    await syncAll({
      now: T0,
      resolve: async () => ["10.20.0.15"],
    });

    expect(store.servers[0]?.proxmoxGuestId).toBe(guestOf("conn-a", 101).id);
    expect(activity.record).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId: "srv-1",
        data: expect.objectContaining({ address: "10.20.0.15" }),
      })
    );
  });
});

function rawGuestRow(
  connectionId: string,
  vmid: number,
  name: string
): StoredGuest {
  return {
    id: `seed-${vmid}`,
    connectionId,
    node: "pve1",
    vmid,
    type: "qemu",
    name,
    status: "running",
    template: false,
    tags: [],
    maxcpu: 1,
    cpu: 0,
    maxmem: 0,
    mem: 0,
    maxdisk: 0,
    uptime: 0,
    addresses: [],
    configReadAt: T0,
    lastSeenAt: T0,
    missingSince: null,
  };
}

describe("stored DNS lookups", () => {
  const OLD = new Date("2026-12-01T00:00:00Z");

  it("stores every DNS host's lookup, linked or not, and keeps the last one on a failure", async () => {
    serveInventory(nodeA, [rawGuest("pve1", 101, "app")], {
      "pve1/101": { ipconfig0: "ip=10.20.0.15/24" },
    });
    store.servers = [
      { id: "srv-ip", host: "10.20.0.99", proxmoxGuestId: null },
      {
        id: "srv-ok",
        host: "App.example.test ",
        proxmoxGuestId: "guest-x",
        resolvedAddresses: ["10.20.0.9"],
        resolvedAt: OLD,
      },
      {
        id: "srv-fail",
        host: "gone.example.test",
        proxmoxGuestId: null,
        resolvedAddresses: ["10.20.0.8"],
        resolvedAt: OLD,
      },
    ];
    const resolve = vi.fn(async (host: string) => {
      if (host === "app.example.test") return ["10.20.0.15", "fd00::1"];
      throw Object.assign(new Error("queryA ETIMEOUT"), { code: "ETIMEOUT" });
    });

    await syncAll({ now: T0, resolve });

    expect(
      store.servers.map((s) => [s.id, s.resolvedAddresses, s.resolvedAt])
    ).toEqual([
      ["srv-ip", undefined, undefined],
      ["srv-ok", ["10.20.0.15"], T0],
      ["srv-fail", ["10.20.0.8"], OLD],
    ]);
  });

  it("never auto-links on stored addresses when the lookup fails this run", async () => {
    serveInventory(nodeA, [rawGuest("pve1", 101, "app")], {
      "pve1/101": { ipconfig0: "ip=10.20.0.15/24" },
    });
    store.servers = [
      {
        id: "srv-1",
        host: "app.example.test",
        proxmoxGuestId: null,
        resolvedAddresses: ["10.20.0.15"],
        resolvedAt: OLD,
      },
    ];

    await syncAll({
      now: T0,
      resolve: async () => {
        throw Object.assign(new Error("queryA ESERVFAIL"), {
          code: "ESERVFAIL",
        });
      },
    });

    expect(store.servers[0]?.proxmoxGuestId).toBeNull();
    expect(activity.record).not.toHaveBeenCalled();
  });

  it.each(["ENOTFOUND", "ENODATA"])(
    "clears the stored lookup when the name is gone (%s) and never links on it",
    async (code) => {
      serveInventory(nodeA, [rawGuest("pve1", 101, "app")], {
        "pve1/101": { ipconfig0: "ip=10.20.0.15/24" },
      });
      store.servers = [
        {
          id: "srv-1",
          host: "Gone.example.test",
          proxmoxGuestId: null,
          resolvedAddresses: ["10.20.0.15"],
          resolvedAt: OLD,
        },
      ];

      await syncAll({
        now: T0,
        resolve: async () => {
          throw Object.assign(new Error(`queryA ${code}`), { code });
        },
      });

      expect(store.servers[0]).toMatchObject({
        proxmoxGuestId: null,
        resolvedAddresses: null,
        resolvedAt: null,
      });
      expect(activity.record).not.toHaveBeenCalled();
    }
  );

  it("keeps the stored lookup on a transient error, so drift still shows", async () => {
    serveInventory(nodeA, [rawGuest("pve1", 101, "app")], {
      "pve1/101": { ipconfig0: "ip=10.20.0.15/24" },
    });
    await syncAll({ now: T0, resolve: noDns });
    const linked = guestOf("conn-a", 101).id;
    store.servers = [
      {
        id: "srv-1",
        host: "app.example.test",
        proxmoxGuestId: linked,
        resolvedAddresses: ["10.20.0.99"],
        resolvedAt: OLD,
      },
    ];

    await syncAll({
      now: at(1),
      resolve: async () => {
        throw Object.assign(new Error("queryA ETIMEOUT"), {
          code: "ETIMEOUT",
        });
      },
    });

    expect(store.servers[0]).toMatchObject({
      resolvedAddresses: ["10.20.0.99"],
      resolvedAt: OLD,
    });
    const inputs = await repository.loadLinkInputs();
    expect(
      computeLinks(serverAddrs(inputs.servers), inputs.guests).drift
    ).toEqual([
      { serverId: "srv-1", guestId: linked, configAddresses: ["10.20.0.15"] },
    ]);
  });

  it("never auto-links a guest of a connection that failed this run", async () => {
    store.connections = [
      connection("conn-a", nodeA.apiUrl, OTHER_FINGERPRINT),
      connection("conn-b", nodeB.apiUrl),
    ];
    store.guests = [
      {
        ...rawGuestRow("conn-a", 101, "stale"),
        addresses: [{ address: "10.20.0.15", source: "config" }],
      },
    ];
    serveInventory(nodeB, [rawGuest("pve2", 201, "other")]);
    store.servers = [{ id: "srv-1", host: "10.20.0.15", proxmoxGuestId: null }];

    await syncAll({ now: T0, resolve: noDns });
    expect(store.servers[0]?.proxmoxGuestId).toBeNull();

    // A sync of only the other connection does not vouch for it either.
    store.connections[0] = connection("conn-a", nodeA.apiUrl);
    await syncConnection("conn-b", { now: at(1), resolve: noDns });
    expect(store.servers[0]?.proxmoxGuestId).toBeNull();
    expect(activity.record).not.toHaveBeenCalled();
  });

  it("never auto-links a hidden guest", async () => {
    // The mock node listens on 127.0.0.1, so a name guess lands in 127.0.0.x.
    const inventory = () =>
      serveInventory(
        nodeA,
        [rawGuest("pve1", 101, "desk"), rawGuest("pve1", 102, "web-15")],
        { "pve1/101": { ipconfig0: "ip=127.0.0.15/8" } }
      );
    inventory();
    await syncAll({ now: T0, resolve: noDns });
    guestOf("conn-a", 101).hidden = true;
    store.servers = [{ id: "srv-1", host: "127.0.0.15", proxmoxGuestId: null }];
    inventory();

    await syncAll({ now: at(1), resolve: noDns });

    expect(store.servers[0]?.proxmoxGuestId).toBeNull();
    expect(activity.record).not.toHaveBeenCalled();
  });
});
