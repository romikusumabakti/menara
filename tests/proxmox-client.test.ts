import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { createServer as createTlsServer, TLSSocket } from "node:tls";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { z } from "zod";
import {
  fetchCertificateFingerprint,
  getGuestConfig,
  getPermissions,
  getVersion,
  listGuests,
  type ProxmoxCreds,
  ProxmoxError,
  proxmoxGet,
} from "@/lib/proxmox/client";

// A local HTTPS stand-in for a Proxmox node, serving the test-only self-signed
// fixture certificate (CN proxmox.test). Never a real node.
const FIXTURES = new URL("./fixtures/proxmox-tls/", import.meta.url);
const CERT = readFileSync(new URL("cert.pem", FIXTURES));
const KEY = readFileSync(new URL("key.pem", FIXTURES));
// `openssl x509 -in cert.pem -noout -fingerprint -sha256`
const FINGERPRINT =
  "D4:7C:98:BD:F7:87:55:39:BB:D5:0A:E8:9A:0E:3B:8F:A2:3B:31:8A:46:01:FB:8A:51:EF:01:C6:EC:E4:11:8D";
const OTHER_FINGERPRINT =
  "00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF";
const SECRET = "3f2a9c1e-test-secret-value";

type Seen = { method: string; url: string; authorization?: string };
type Reply = { status: number; body?: unknown; hang?: boolean };

let server: Server;
let apiUrl: string;
let seen: Seen[] = [];
let routes: Record<string, Reply> = {};

beforeAll(async () => {
  server = createServer({ cert: CERT, key: KEY }, (req, res) => {
    seen.push({
      method: req.method ?? "",
      url: req.url ?? "",
      authorization: req.headers.authorization,
    });
    const reply = routes[req.url ?? ""] ?? {
      status: 404,
      body: { data: null },
    };
    if (reply.hang) return;
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(JSON.stringify(reply.body ?? { data: null }));
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  );
  apiUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen = [];
  routes = {};
});

function creds(fingerprint = FINGERPRINT): ProxmoxCreds {
  return {
    apiUrl,
    tokenId: "menara@pve!discovery",
    tokenSecret: SECRET,
    fingerprint,
  };
}

async function caught(promise: Promise<unknown>): Promise<ProxmoxError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ProxmoxError);
    return error as ProxmoxError;
  }
  throw new Error("expected a ProxmoxError");
}

function expectNoSecret(error: ProxmoxError) {
  expect(error.message).not.toContain(SECRET);
  expect(JSON.stringify(error.params ?? {})).not.toContain(SECRET);
  expect(String(error.stack)).not.toContain(SECRET);
}

describe("fetchCertificateFingerprint", () => {
  it("reads the peer certificate as uppercase hex with colons", async () => {
    const fingerprint = await fetchCertificateFingerprint(apiUrl);
    expect(fingerprint).toBe(FINGERPRINT);
    expect(fingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    // Only the handshake: no HTTP request, so no token could have been sent.
    expect(seen).toEqual([]);
  });

  it("reports an unreachable host as proxmoxUnreachable", async () => {
    const error = await caught(
      fetchCertificateFingerprint("https://127.0.0.1:1")
    );
    expect(error.code).toBe("proxmoxUnreachable");
  });
});

describe("proxmoxGet", () => {
  it("sends the API token over a pinned connection and parses { data }", async () => {
    routes["/api2/json/version"] = {
      status: 200,
      body: { data: { version: "8.3.0", release: "8.3", repoid: "abc" } },
    };
    const data = await proxmoxGet(
      creds(),
      "/version",
      z.object({ version: z.string() })
    );
    expect(data).toEqual({ version: "8.3.0" });
    expect(seen).toEqual([
      {
        method: "GET",
        url: "/api2/json/version",
        authorization: `PVEAPIToken=menara@pve!discovery=${SECRET}`,
      },
    ]);
  });

  it("accepts a pinned fingerprint in lowercase", async () => {
    routes["/api2/json/version"] = {
      status: 200,
      body: { data: { version: "8.3.0" } },
    };
    await expect(
      getVersion(creds(FINGERPRINT.toLowerCase()))
    ).resolves.toMatchObject({ version: "8.3.0" });
  });

  it("refuses a different certificate before the request is sent", async () => {
    routes["/api2/json/version"] = {
      status: 200,
      body: { data: { version: "8.3.0" } },
    };
    const error = await caught(getVersion(creds(OTHER_FINGERPRINT)));
    expect(error.code).toBe("proxmoxCertificateChanged");
    expect(error.params).toEqual({
      expected: OTHER_FINGERPRINT,
      actual: FINGERPRINT,
    });
    expectNoSecret(error);
    // The handshake happened (`actual` is the served certificate), but no
    // request, and so no token, reached the server, even a moment later.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seen).toEqual([]);
  });

  it.each([
    ["a different pin", OTHER_FINGERPRINT],
    ["an empty pin", ""],
  ])("writes no bytes at all on a connection with %s", async (_label, pin) => {
    // A raw TLS endpoint: it records every application byte the client sends,
    // so even a request aborted mid-way (headers only) would show up here.
    const received: Buffer[] = [];
    const raw = createTlsServer({ cert: CERT, key: KEY }, (socket) => {
      socket.on("data", (chunk: Buffer) => received.push(chunk));
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) =>
      raw.listen(0, "127.0.0.1", () => resolve())
    );
    try {
      const port = (raw.address() as AddressInfo).port;
      const error = await caught(
        getVersion({
          ...creds(pin),
          apiUrl: `https://127.0.0.1:${port}`,
        })
      );
      expect(error.code).toBe("proxmoxCertificateChanged");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(Buffer.concat(received).toString("utf8")).toBe("");
    } finally {
      await new Promise<void>((resolve) => raw.close(() => resolve()));
    }
  });

  it("fails closed when neither a pin nor a peer fingerprint is there", async () => {
    // "" === "" must not count as a match.
    const spy = vi
      .spyOn(TLSSocket.prototype, "getPeerCertificate")
      .mockReturnValue({} as ReturnType<TLSSocket["getPeerCertificate"]>);
    try {
      const error = await caught(getVersion(creds("")));
      expect(error.code).toBe("proxmoxCertificateChanged");
      expect(spy).toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(seen).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ["a non-https URL", "http://10.0.0.5:8006"],
    ["a garbage URL", "not a url"],
  ])(
    "rejects %s with proxmoxInvalidUrl instead of throwing",
    async (_label, url) => {
      const get = proxmoxGet(
        { ...creds(), apiUrl: url },
        "/version",
        z.unknown()
      );
      expect(get).toBeInstanceOf(Promise);
      const error = await caught(get);
      expect(error.code).toBe("proxmoxInvalidUrl");
      expect(error.params).toEqual({ reason: expect.any(String) });
      expectNoSecret(error);

      const fingerprint = fetchCertificateFingerprint(url);
      expect(fingerprint).toBeInstanceOf(Promise);
      expect((await caught(fingerprint)).code).toBe("proxmoxInvalidUrl");
    }
  );

  it("lets one bad connection fail without aborting the others", async () => {
    routes["/api2/json/version"] = {
      status: 200,
      body: { data: { version: "8.3.0" } },
    };
    const results = await Promise.allSettled(
      ["not a url", apiUrl].map((url) =>
        getVersion({ ...creds(), apiUrl: url })
      )
    );
    expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
    expect((results[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "proxmoxInvalidUrl",
    });
  });

  it("maps 401 to proxmoxUnauthorized without the secret", async () => {
    routes["/api2/json/version"] = { status: 401, body: { data: null } };
    const error = await caught(getVersion(creds()));
    expect(error.code).toBe("proxmoxUnauthorized");
    expect(error.params).toEqual({ status: 401 });
    expectNoSecret(error);
  });

  it("maps 403 to proxmoxForbidden", async () => {
    routes["/api2/json/version"] = { status: 403, body: { data: null } };
    const error = await caught(getVersion(creds()));
    expect(error.code).toBe("proxmoxForbidden");
    expectNoSecret(error);
  });

  it("maps other non-2xx statuses to proxmoxBadResponse", async () => {
    routes["/api2/json/version"] = { status: 500, body: { data: null } };
    const error = await caught(getVersion(creds()));
    expect(error.code).toBe("proxmoxBadResponse");
    expect(error.params).toEqual({ status: 500 });
  });

  it("maps a body that does not match the schema to proxmoxBadResponse", async () => {
    routes["/api2/json/version"] = {
      status: 200,
      body: { data: { version: 8 } },
    };
    const error = await caught(getVersion(creds()));
    expect(error.code).toBe("proxmoxBadResponse");
    expectNoSecret(error);
  });

  it("maps a timeout to proxmoxUnreachable", async () => {
    routes["/api2/json/version"] = { status: 200, hang: true };
    const error = await caught(
      proxmoxGet(creds(), "/version", z.unknown(), { timeoutMs: 200 })
    );
    expect(error.code).toBe("proxmoxUnreachable");
    expect(error.params).toEqual({ reason: "timeout" });
    expectNoSecret(error);
  });

  it("maps a refused connection to proxmoxUnreachable", async () => {
    const error = await caught(
      getVersion({ ...creds(), apiUrl: "https://127.0.0.1:1" })
    );
    expect(error.code).toBe("proxmoxUnreachable");
    expectNoSecret(error);
  });
});

describe("typed helpers", () => {
  it("listGuests normalizes template, tags, cpu and missing numbers", async () => {
    routes["/api2/json/cluster/resources?type=vm"] = {
      status: 200,
      body: {
        data: [
          {
            id: "qemu/101",
            type: "qemu",
            node: "pve1",
            vmid: 101,
            name: "db-01",
            status: "running",
            template: 1,
            tags: "db;prod",
            maxcpu: 4,
            cpu: 0.25,
            maxmem: 8589934592,
            mem: 4294967296,
            maxdisk: 34359738368,
            disk: 0,
            uptime: 3600,
          },
          {
            id: "lxc/200",
            type: "lxc",
            node: "pve2",
            vmid: 200,
            status: "stopped",
          },
          {
            id: "qemu/102",
            type: "qemu",
            node: "pve1",
            vmid: 102,
            name: "odd",
            status: "paused",
            template: 0,
            tags: "",
          },
        ],
      },
    };
    const guests = await listGuests(creds());
    expect(guests).toEqual([
      {
        node: "pve1",
        vmid: 101,
        type: "qemu",
        name: "db-01",
        status: "running",
        template: true,
        tags: ["db", "prod"],
        maxcpu: 4,
        cpu: 0.25,
        maxmem: 8589934592,
        mem: 4294967296,
        maxdisk: 34359738368,
        uptime: 3600,
      },
      {
        node: "pve2",
        vmid: 200,
        type: "lxc",
        name: "",
        status: "stopped",
        template: false,
        tags: [],
        maxcpu: 0,
        cpu: 0,
        maxmem: 0,
        mem: 0,
        maxdisk: 0,
        uptime: 0,
      },
      expect.objectContaining({ vmid: 102, status: "unknown", tags: [] }),
    ]);
    expect(seen[0]?.url).toBe("/api2/json/cluster/resources?type=vm");
  });

  it("getGuestConfig reads one guest's config", async () => {
    routes["/api2/json/nodes/pve1/lxc/200/config"] = {
      status: 200,
      body: {
        data: { hostname: "web", net0: "name=eth0,ip=10.0.0.5/24", cores: 2 },
      },
    };
    await expect(getGuestConfig(creds(), "pve1", "lxc", 200)).resolves.toEqual({
      hostname: "web",
      net0: "name=eth0,ip=10.0.0.5/24",
      cores: 2,
    });
  });

  it("getPermissions reads the token's privileges per path", async () => {
    routes["/api2/json/access/permissions"] = {
      status: 200,
      body: { data: { "/": { "VM.Audit": 1, "Sys.Audit": 1 } } },
    };
    await expect(getPermissions(creds())).resolves.toEqual({
      "/": { "VM.Audit": 1, "Sys.Audit": 1 },
    });
  });

  it("only ever issues GET", async () => {
    routes["/api2/json/version"] = {
      status: 200,
      body: { data: { version: "8.3.0" } },
    };
    routes["/api2/json/access/permissions"] = {
      status: 200,
      body: { data: {} },
    };
    await getVersion(creds());
    await getPermissions(creds());
    expect(seen.map((s) => s.method)).toEqual(["GET", "GET"]);
  });
});
