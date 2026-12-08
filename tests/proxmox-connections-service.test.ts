import { beforeEach, describe, expect, it, vi } from "vitest";

// Proxmox connections over the API: org server:manage on every route, the
// token tested before anything is saved, the secret never echoed or logged.
// The Proxmox client and the database are mocked.

const PIN =
  "D4:7C:98:BD:F7:87:55:39:BB:D5:0A:E8:9A:0E:3B:8F:A2:3B:31:8A:46:01:FB:8A:51:EF:01:C6:EC:E4:11:8D";
const NEW_PIN =
  "00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF";
const SECRET = "5d0b6c0e-9a1f-4c55-8f3e-2b7a1c9d0e42";
const CONN_ID = "01a157bd-38bd-7b91-a3f3-c14d8dfffb01";

const state = vi.hoisted(() => ({
  role: "admin" as string,
  rows: [] as Record<string, unknown>[],
  inserted: null as Record<string, unknown> | null,
  lastSet: null as Record<string, unknown> | null,
  deleted: false,
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => ({ user: { id: "user-1" } })),
}));

vi.mock("@/lib/access-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/access-scope")>()),
  // The signed-in admin's scope, on a strong sign-in; the real strong seam
  // (requireStrongOrgPermissionIn) decides what the role may do.
  accessScopeFromSession: vi.fn(async () => ({
    userId: "user-1",
    orgRole: state.role,
    projectRoles: {},
    seesAllProjects: false,
    strongSignIn: true,
  })),
}));

const activity = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock("@/lib/activity", () => ({ recordActivity: activity.record }));

// Any drizzle chain; awaiting it yields `result()`.
function chain(result: () => unknown): unknown {
  const target = () => undefined;
  return new Proxy(target, {
    get(_t, prop) {
      if (prop === "then")
        return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) =>
          Promise.resolve().then(result).then(ok, fail);
      return () => chain(result);
    },
  });
}

vi.mock("@/lib/db", () => ({
  db: {
    select: () => chain(() => [...state.rows]),
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        state.inserted = values;
        return chain(() => [{ id: CONN_ID, ...values }]);
      },
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        state.lastSet = values;
        return chain(() =>
          state.rows[0] ? [{ ...state.rows[0], ...values }] : []
        );
      },
    }),
    delete: () =>
      chain(() => {
        state.deleted = true;
        return state.rows.slice(0, 1);
      }),
  },
}));

const pve = vi.hoisted(() => ({
  fetchCertificateFingerprint: vi.fn(),
  getVersion: vi.fn(),
  listGuests: vi.fn(),
  getPermissions: vi.fn(),
}));
vi.mock("@/lib/proxmox/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/proxmox/client")>()),
  ...pve,
}));

const sync = vi.hoisted(() => ({
  syncAll: vi.fn(
    async (): Promise<Array<{ connectionId: string; guests: number }>> => []
  ),
}));
vi.mock("@/lib/proxmox/sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/proxmox/sync")>()),
  ...sync,
}));

const queue = vi.hoisted(() => ({
  runExclusive: vi.fn(
    async (_key: string, _ttlMs: number, fn: () => Promise<void>) => {
      await fn();
      return true;
    }
  ),
}));
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  ...queue,
}));

process.env.SECRETS_KEY ??= Buffer.alloc(32, 7).toString("base64");
const { encryptSecret, decryptSecret } = await import("@/lib/secrets");
const { ProxmoxError } = await import("@/lib/proxmox/client");
const { app } = await import("@/server/app");

function row(extra: Record<string, unknown> = {}) {
  return {
    id: CONN_ID,
    name: "Node A",
    apiUrl: "https://10.0.0.5:8006",
    tokenId: "menara@pve!discovery",
    tokenSecret: encryptSecret("stored-proxmox-secret"),
    fingerprint: PIN,
    lastSyncAt: null,
    lastErrorCode: null,
    lastErrorParams: null,
    createdBy: "user-1",
    createdAt: new Date(),
    updatedAt: new Date(),
    guestCount: 3,
    ...extra,
  };
}

function send(method: string, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const createBody = {
  name: "Node A",
  apiUrl: "https://10.0.0.5",
  tokenId: "menara@pve!discovery",
  tokenSecret: SECRET,
  fingerprint: PIN.toLowerCase().replaceAll(":", ""),
};

function activityText(): string {
  return JSON.stringify(activity.record.mock.calls);
}

beforeEach(() => {
  vi.clearAllMocks();
  state.role = "admin";
  state.rows = [row()];
  state.inserted = null;
  state.lastSet = null;
  state.deleted = false;
  pve.fetchCertificateFingerprint.mockResolvedValue(PIN);
  pve.getVersion.mockResolvedValue({ version: "8.2.2" });
  pve.listGuests.mockResolvedValue([]);
  pve.getPermissions.mockResolvedValue({ "/": { "VM.Audit": 1 } });
});

describe("permissions", () => {
  it("answers 403 on every route without server:manage", async () => {
    state.role = "engineer";
    const base = "/api/proxmox";
    const calls: [string, string, unknown?][] = [
      ["GET", `${base}/connections`],
      ["POST", `${base}/connections`, createBody],
      ["POST", `${base}/connections/preview`, { apiUrl: "https://10.0.0.5" }],
      ["PATCH", `${base}/connections/${CONN_ID}`, { name: "x" }],
      ["DELETE", `${base}/connections/${CONN_ID}`],
      ["POST", `${base}/connections/${CONN_ID}/test`],
      [
        "POST",
        `${base}/connections/${CONN_ID}/trust-certificate`,
        { fingerprint: NEW_PIN },
      ],
      ["POST", `${base}/sync`],
    ];
    for (const [method, path, body] of calls) {
      expect((await send(method, path, body)).status, path).toBe(403);
    }
    expect(state.inserted).toBeNull();
    expect(state.lastSet).toBeNull();
    expect(state.deleted).toBe(false);
    expect(pve.fetchCertificateFingerprint).not.toHaveBeenCalled();
    expect(sync.syncAll).not.toHaveBeenCalled();
  });
});

describe("GET /api/proxmox/connections", () => {
  it("lists connections without the secret", async () => {
    const res = await send("GET", "/api/proxmox/connections");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("stored-proxmox-secret");
    expect(text).not.toContain("enc:v1:");
    const [body] = JSON.parse(text);
    expect(body).not.toHaveProperty("tokenSecret");
    expect(body).toMatchObject({
      name: "Node A",
      hasToken: true,
      guestCount: 3,
    });
  });
});

describe("POST /api/proxmox/connections/preview", () => {
  it("returns the fingerprint of the normalized URL", async () => {
    const res = await send("POST", "/api/proxmox/connections/preview", {
      apiUrl: "https://10.0.0.5/some/path?x=1#y",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ fingerprint: PIN });
    expect(pve.fetchCertificateFingerprint).toHaveBeenCalledWith(
      "https://10.0.0.5:8006"
    );
  });

  it("refuses a URL that is not https", async () => {
    const res = await send("POST", "/api/proxmox/connections/preview", {
      apiUrl: "http://10.0.0.5:8006",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "proxmoxInvalidUrl" });
    expect(pve.fetchCertificateFingerprint).not.toHaveBeenCalled();
  });
});

describe("POST /api/proxmox/connections", () => {
  it("tests the token, stores the secret encrypted and never echoes it", async () => {
    const res = await send("POST", "/api/proxmox/connections", createBody);
    expect(res.status).toBe(200);
    expect(pve.getVersion).toHaveBeenCalledTimes(1);
    expect(pve.listGuests).toHaveBeenCalledTimes(1);
    expect(pve.getVersion.mock.calls[0]?.[0]).toEqual({
      apiUrl: "https://10.0.0.5:8006",
      tokenId: "menara@pve!discovery",
      tokenSecret: SECRET,
      fingerprint: PIN,
    });
    expect(state.inserted).toMatchObject({
      name: "Node A",
      apiUrl: "https://10.0.0.5:8006",
      fingerprint: PIN,
      createdBy: "user-1",
    });
    expect(decryptSecret(state.inserted?.tokenSecret as string)).toBe(SECRET);
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    expect(JSON.parse(text)).toMatchObject({ hasToken: true });
    expect(JSON.parse(text)).not.toHaveProperty("tokenSecret");
    expect(activity.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "proxmox.connection.created" })
    );
    expect(activityText()).not.toContain(SECRET);
    expect(activityText()).not.toContain("enc:v1:");
  });

  it("refuses a token Proxmox rejects and saves nothing", async () => {
    pve.getVersion.mockRejectedValue(
      new ProxmoxError("proxmoxUnauthorized", { status: 401 })
    );
    const res = await send("POST", "/api/proxmox/connections", createBody);
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({
      code: "proxmoxUnauthorized",
      params: { status: 401 },
    });
    expect(text).not.toContain(SECRET);
    expect(state.inserted).toBeNull();
    expect(activity.record).not.toHaveBeenCalled();
  });

  it("refuses a pin that differs from the certificate the node presents now", async () => {
    pve.fetchCertificateFingerprint.mockResolvedValue(NEW_PIN);
    const res = await send("POST", "/api/proxmox/connections", createBody);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "proxmoxCertificateChanged",
      params: { expected: PIN, actual: NEW_PIN },
    });
    expect(pve.getVersion).not.toHaveBeenCalled();
    expect(state.inserted).toBeNull();
  });

  it("refuses a malformed pin", async () => {
    const res = await send("POST", "/api/proxmox/connections", {
      ...createBody,
      fingerprint: "AA:BB",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "proxmoxInvalidFingerprint",
    });
    expect(pve.fetchCertificateFingerprint).not.toHaveBeenCalled();
  });

  it.each([
    ["tokenId", { tokenId: "menara@pve" }],
    ["tokenId", { tokenId: "menara pve!x" }],
    ["tokenSecret", { tokenSecret: "abc\r\nX-Injected: 1" }],
    ["tokenSecret", { tokenSecret: "has space" }],
  ])("refuses an invalid %s before any call", async (field, patch) => {
    const res = await send("POST", "/api/proxmox/connections", {
      ...createBody,
      ...patch,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "proxmoxInvalidToken",
      params: { field },
    });
    expect(pve.fetchCertificateFingerprint).not.toHaveBeenCalled();
    expect(pve.getVersion).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/proxmox/connections/:id", () => {
  it("tests a new secret before storing it encrypted", async () => {
    const res = await send("PATCH", `/api/proxmox/connections/${CONN_ID}`, {
      tokenSecret: SECRET,
    });
    expect(res.status).toBe(200);
    expect(pve.getVersion.mock.calls[0]?.[0]).toMatchObject({
      tokenId: "menara@pve!discovery",
      tokenSecret: SECRET,
    });
    expect(decryptSecret(state.lastSet?.tokenSecret as string)).toBe(SECRET);
    expect(await res.text()).not.toContain(SECRET);
    expect(activityText()).not.toContain(SECRET);
    expect(activity.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "proxmox.connection.updated" })
    );
  });

  it("replaces a secret that no longer decrypts", async () => {
    // A rotated SECRETS_KEY: the stored secret is unreadable.
    state.rows = [
      row({ tokenSecret: `enc:v1:${Buffer.alloc(40, 1).toString("base64")}` }),
    ];
    const res = await send("PATCH", `/api/proxmox/connections/${CONN_ID}`, {
      tokenSecret: SECRET,
    });
    expect(res.status).toBe(200);
    expect(pve.getVersion.mock.calls[0]?.[0]).toMatchObject({
      tokenSecret: SECRET,
    });
    expect(decryptSecret(state.lastSet?.tokenSecret as string)).toBe(SECRET);
  });

  it("renames without touching Proxmox", async () => {
    const res = await send("PATCH", `/api/proxmox/connections/${CONN_ID}`, {
      name: "Node B",
    });
    expect(res.status).toBe(200);
    expect(state.lastSet).toMatchObject({ name: "Node B" });
    expect(state.lastSet).not.toHaveProperty("tokenSecret");
    expect(pve.getVersion).not.toHaveBeenCalled();
  });

  it("keeps the stored secret when the new one is refused", async () => {
    pve.getVersion.mockRejectedValue(
      new ProxmoxError("proxmoxUnauthorized", { status: 401 })
    );
    const res = await send("PATCH", `/api/proxmox/connections/${CONN_ID}`, {
      tokenSecret: SECRET,
    });
    expect(res.status).toBe(502);
    expect(state.lastSet).toBeNull();
  });
});

describe("DELETE /api/proxmox/connections/:id", () => {
  it("deletes and records it", async () => {
    const res = await send("DELETE", `/api/proxmox/connections/${CONN_ID}`);
    expect(res.status).toBe(200);
    expect(state.deleted).toBe(true);
    expect(activity.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "proxmox.connection.deleted",
        data: { connection: "Node A" },
      })
    );
  });
});

describe("POST /api/proxmox/connections/:id/trust-certificate", () => {
  it("pins the certificate the node presents now and clears the error", async () => {
    state.rows = [row({ lastErrorCode: "proxmoxCertificateChanged" })];
    pve.fetchCertificateFingerprint.mockResolvedValue(NEW_PIN);
    const res = await send(
      "POST",
      `/api/proxmox/connections/${CONN_ID}/trust-certificate`,
      { fingerprint: NEW_PIN.toLowerCase() }
    );
    expect(res.status).toBe(200);
    expect(state.lastSet).toMatchObject({
      fingerprint: NEW_PIN,
      lastErrorCode: null,
      lastErrorParams: null,
    });
    expect(activity.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "proxmox.connection.certificateTrusted",
      })
    );
  });

  it("refuses a fingerprint the node does not present", async () => {
    pve.fetchCertificateFingerprint.mockResolvedValue(PIN);
    const res = await send(
      "POST",
      `/api/proxmox/connections/${CONN_ID}/trust-certificate`,
      { fingerprint: NEW_PIN }
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "proxmoxCertificateChanged",
    });
    expect(state.lastSet).toBeNull();
  });
});

describe("POST /api/proxmox/connections/:id/test", () => {
  it("reports the nodes, the guest count and the missing privileges", async () => {
    pve.listGuests.mockResolvedValue([
      { node: "pve2", vmid: 101 },
      { node: "pve1", vmid: 102 },
      { node: "pve1", vmid: 103 },
    ]);
    pve.getPermissions.mockResolvedValue({
      "/": { "VM.Audit": 1 },
      "/vms": { "Sys.Audit": 1 },
    });
    const res = await send("POST", `/api/proxmox/connections/${CONN_ID}/test`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      nodes: ["pve1", "pve2"],
      guestCount: 3,
      missingPrivileges: ["Sys.Audit"],
    });
    expect(pve.listGuests.mock.calls[0]?.[0]).toMatchObject({
      tokenSecret: "stored-proxmox-secret",
    });
  });

  it("answers the coded error of a failed call", async () => {
    pve.listGuests.mockRejectedValue(
      new ProxmoxError("proxmoxCertificateChanged", {
        expected: PIN,
        actual: NEW_PIN,
      })
    );
    const res = await send("POST", `/api/proxmox/connections/${CONN_ID}/test`);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "proxmoxCertificateChanged",
    });
  });
});

describe("POST /api/proxmox/sync", () => {
  it("syncs every connection under the sync lock", async () => {
    sync.syncAll.mockResolvedValue([{ connectionId: CONN_ID, guests: 2 }]);
    const res = await send("POST", "/api/proxmox/sync");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      running: false,
      results: [{ connectionId: CONN_ID, guests: 2 }],
    });
    expect(queue.runExclusive.mock.calls[0]?.[0]).toBe(
      "menara:proxmox-sync:lock"
    );
  });

  it("answers running without waiting while a sync holds the lock", async () => {
    queue.runExclusive.mockResolvedValueOnce(false);
    const res = await send("POST", "/api/proxmox/sync");
    expect(await res.json()).toEqual({ running: true });
    expect(sync.syncAll).not.toHaveBeenCalled();
  });
});
