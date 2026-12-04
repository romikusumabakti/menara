import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";

// A local HTTPS stand-in for a Proxmox node, serving the test-only
// self-signed fixture certificate (CN proxmox.test). Never a real node.
const FIXTURES = new URL("../fixtures/proxmox-tls/", import.meta.url);
const CERT = readFileSync(new URL("cert.pem", FIXTURES));
const KEY = readFileSync(new URL("key.pem", FIXTURES));

// `openssl x509 -in cert.pem -noout -fingerprint -sha256`
export const FIXTURE_FINGERPRINT =
  "D4:7C:98:BD:F7:87:55:39:BB:D5:0A:E8:9A:0E:3B:8F:A2:3B:31:8A:46:01:FB:8A:51:EF:01:C6:EC:E4:11:8D";
export const OTHER_FINGERPRINT =
  "00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF";

export type MockReply = { status: number; body?: unknown };

export type MockProxmox = {
  apiUrl: string;
  /** Request paths (under /api2/json) in arrival order. */
  seen: string[];
  /** Path under /api2/json → reply; anything else is a 404. */
  routes: Record<string, MockReply>;
  close(): Promise<void>;
};

export async function startMockProxmox(): Promise<MockProxmox> {
  let server: Server | undefined;
  const mock: MockProxmox = {
    apiUrl: "",
    seen: [],
    routes: {},
    close: async () => {
      server?.closeAllConnections();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    },
  };
  server = createServer({ cert: CERT, key: KEY }, (req, res) => {
    const path = (req.url ?? "").replace(/^\/api2\/json/, "");
    mock.seen.push(path);
    const reply = mock.routes[path] ?? { status: 404, body: { data: null } };
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(JSON.stringify(reply.body ?? { data: null }));
  });
  await new Promise<void>((resolve) =>
    server?.listen(0, "127.0.0.1", () => resolve())
  );
  mock.apiUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return mock;
}

/** A raw `/cluster/resources?type=vm` entry. */
export function rawGuest(
  node: string,
  vmid: number,
  name: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    node,
    vmid,
    type: "qemu",
    name,
    status: "running",
    template: 0,
    maxcpu: 2,
    cpu: 0.25,
    maxmem: 4 * 1024 ** 3,
    mem: 1024 ** 3,
    maxdisk: 32 * 1024 ** 3,
    uptime: 3600,
    ...extra,
  };
}

/** Serve `guests` as the cluster resources and `configs` per guest. */
export function serveInventory(
  mock: MockProxmox,
  guests: Record<string, unknown>[],
  configs: Record<string, Record<string, string | number>> = {}
): void {
  mock.routes["/cluster/resources?type=vm"] = {
    status: 200,
    body: { data: guests },
  };
  for (const g of guests) {
    const path = `/nodes/${g.node}/${g.type}/${g.vmid}/config`;
    mock.routes[path] = {
      status: 200,
      body: { data: configs[`${g.node}/${g.vmid}`] ?? {} },
    };
  }
}

/** The config paths among `mock.seen`. */
export function configReads(mock: MockProxmox): string[] {
  return mock.seen.filter((p) => p.endsWith("/config"));
}
