import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type { OrgRole } from "@/lib/permissions";

// Proxmox connections and discovered guests for agents (batch 12b Task 8): the
// actions run the scope-taking cores the proxmox routes call
// (`…For(scope, …, via?)`), against a fake database with the Proxmox API and
// the certificate fetch mocked. Everything is the strong org right
// server:manage: its reads run under a strong-read grant, every change waits
// for its own strong approval and deleting a connection is irreversible. The
// token secret and the adopted server's password are write-only: an approval
// shows them as changed and no output, audit or activity row carries one.

const ME = "0197f3a0-1b2c-7def-8000-0123456789a9";
const SERVER = "0197f3a0-1b2c-7def-8000-0123456789a1";
const CONNECTION = "0197f3a0-1b2c-7def-8000-0123456789e1";
const GUEST = "0197f3a0-1b2c-7def-8000-0123456789f1";
const OTHER_GUEST = "0197f3a0-1b2c-7def-8000-0123456789f2";
const SECRET = "5d0b6c0e-9a1f-4c55-8f3e-2b7a1c9d0e42";
const PASSWORD = "hunter2-live-ssh-password";
const PIN =
  "D4:7C:98:BD:F7:87:55:39:BB:D5:0A:E8:9A:0E:3B:8F:A2:3B:31:8A:46:01:FB:8A:51:EF:01:C6:EC:E4:11:8D";
const OTHER_PIN =
  "00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  activity: [] as Record<string, unknown>[],
  tables: new Map<string, Record<string, unknown>[]>(),
  /** The rows the next `limit(1)`/`for()` lookups answer, in call order. */
  lookups: [] as Record<string, unknown>[][],
  /** What the next write's `returning()` answers, in call order. */
  returns: [] as unknown[][],
  /** Thrown by the next delete (a pg error), once. */
  deleteError: null as unknown,
  writes: [] as { op: string; table: string; values?: unknown }[],
  remote: [] as string[],
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => {
    throw new Error("An agent call has no session");
  }),
  getServerSession: vi.fn(async () => null),
}));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.activity.push(input);
  },
}));
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));
vi.mock("@/lib/secrets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/secrets")>()),
  encryptSecret: () => "ciphertext",
  decryptNullable: (value: string | null) => value,
}));

vi.mock("@/lib/db", async () => {
  const { getTableName: nameOf } = await import("drizzle-orm");
  const query = (table: string) => {
    let limited = false;
    const q: Record<string, unknown> = {};
    for (const m of ["where", "orderBy", "innerJoin", "leftJoin"]) {
      q[m] = () => q;
    }
    q.limit = () => {
      limited = true;
      return q;
    };
    q.for = () => {
      limited = true;
      return q;
    };
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => void) =>
      Promise.resolve(
        limited
          ? (state.lookups.shift() ?? [])
          : (state.tables.get(table) ?? [])
      ).then(resolve, reject);
    return q;
  };
  const write = (op: string) => (table: unknown) => {
    const name = nameOf(table as never);
    const entry: { op: string; table: string; values?: unknown } = {
      op,
      table: name,
    };
    state.writes.push(entry);
    const q: Record<string, unknown> = {};
    q.set = (values: unknown) => {
      entry.values = values;
      return q;
    };
    q.values = (values: unknown) => {
      entry.values = values;
      return q;
    };
    q.where = () => q;
    q.onConflictDoNothing = () => q;
    const answer = async () => {
      if (op === "delete" && state.deleteError) {
        const error = state.deleteError;
        state.deleteError = null;
        throw error;
      }
      const next = state.returns.shift();
      if (next) return next;
      return op === "insert"
        ? [{ id: SERVER, ...(entry.values as object) }]
        : [{ id: SERVER }];
    };
    q.returning = answer;
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => void) =>
      answer().then(resolve, reject);
    return q;
  };
  const handle: Record<string, unknown> = {
    select: () => ({
      from: (table: unknown) => query(nameOf(table as never)),
    }),
    insert: write("insert"),
    update: write("update"),
    delete: write("delete"),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(handle),
  };
  return { db: handle, pgClient: vi.fn() };
});

const pve = vi.hoisted(() => ({
  fetchCertificateFingerprint: vi.fn(async (_apiUrl: string) => "" as string),
  getVersion: vi.fn(async () => ({ version: "8.3" })),
  listGuests: vi.fn(async (): Promise<Row[]> => []),
  getPermissions: vi.fn(
    async (): Promise<Record<string, Record<string, number>>> => ({
      "/": { "VM.Audit": 1, "Sys.Audit": 1 },
    })
  ),
}));
vi.mock("@/lib/proxmox/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/proxmox/client")>()),
  ...pve,
}));
const sync = vi.hoisted(() => ({
  syncAll: vi.fn(async () => [
    { connectionId: "c1", guests: 3 },
    { connectionId: "c2", guests: 0, error: "proxmoxUnreachable" },
  ]),
  connectionCreds: vi.fn((row: Row) => ({
    apiUrl: row.apiUrl,
    tokenId: row.tokenId,
    tokenSecret: SECRET,
    fingerprint: row.fingerprint,
  })),
}));
vi.mock("@/lib/proxmox/sync", () => sync);
vi.mock("@/lib/proxmox/sync-repository", () => ({
  loadLinkInputs: vi.fn(async () => ({ guests: [], servers: [] })),
}));
const queue = vi.hoisted(() => ({
  /** false: another sync holds the lock. */
  free: true,
  runExclusive: vi.fn(
    async (_key: string, _ttl: number, work: () => Promise<void>) => {
      if (!queue.free) return false;
      await work();
      return true;
    }
  ),
}));
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  runExclusive: queue.runExclusive,
}));

const consumed = vi.hoisted(() => ({
  consumedApproval: vi.fn(
    async (): Promise<{ strong: boolean } | null> => null
  ),
  verifiedStrongReadGrant: vi.fn(async () => false),
}));
vi.mock("@/lib/approvals/consumed", () => consumed);
const approvals = vi.hoisted(() => ({
  requestApproval: vi.fn(async (_input: Record<string, unknown>) => ({
    id: "approval-1",
    url: "https://ops.example.com/approvals/approval-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
    reused: false,
  })),
  consumeApproval: vi.fn(
    async (): Promise<{ status: string; id?: string }> => ({ status: "none" })
  ),
  peekApproval: vi.fn(async () => "none"),
  activeStrongReadGrant: vi.fn(
    async (): Promise<{
      id: string;
      proof: { id: string; actionId: string; inputHash: string };
    } | null> => null
  ),
  recentlyDeniedStrongReadGrant: vi.fn(async () => null),
  requestStrongReadGrant: vi.fn(async () => ({
    id: "grant-1",
    url: "https://ops.example.com/approvals/grant-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
  })),
}));
vi.mock("@/lib/approvals/store", () => approvals);

const { REFUSALS } = await import("@/lib/actions/areas/proxmox");
const { REFUSALS: SERVER_REFUSALS } = await import(
  "@/lib/actions/areas/servers"
);
const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");
const { maskWriteOnly, WRITE_ONLY_MASK } = await import(
  "@/lib/assistant/write-only"
);
const connections = await import("@/server/services/proxmox-connections");
const discovery = await import("@/server/services/proxmox-discovery");

function scopeOf(
  orgRole: OrgRole,
  extra: Partial<AccessScope> = {}
): AccessScope {
  return {
    userId: ME,
    orgRole,
    projectRoles: {},
    seesAllProjects: orgRole === "admin" || orgRole === "infra",
    ...extra,
  };
}
const admin = scopeOf("admin");
const engineer = scopeOf("engineer");
const strongAdminUi = scopeOf("admin", { strongSignIn: true });
const weakAdminUi = scopeOf("admin", { strongSignIn: false });
const caller = (scope: AccessScope) => ({
  scope,
  via: VIA,
  bindingKey: "client-1",
});

function action(id: string) {
  const def = getAction(id);
  if (!def) throw new Error(`missing action ${id}`);
  return def;
}

/** A consumed approval the store reads back (strong or not). */
function approved(strong: boolean) {
  approvals.consumeApproval.mockResolvedValue({
    status: "consumed",
    id: "approval-7",
  });
  consumed.consumedApproval.mockResolvedValue({ strong });
}

/** An active strong-read grant the store confirms. */
function grant() {
  approvals.activeStrongReadGrant.mockResolvedValue({
    id: "grant-1",
    proof: { id: "grant-1", actionId: "grant.strongReads", inputHash: "g" },
  });
  consumed.verifiedStrongReadGrant.mockResolvedValue(true);
}

const connectionRow = (extra: Row = {}): Row => ({
  id: CONNECTION,
  name: "acme-pve",
  apiUrl: "https://10.20.0.2:8006",
  tokenId: "menara@pve!audit",
  tokenSecret: "ciphertext",
  fingerprint: PIN,
  lastErrorCode: null,
  lastErrorParams: null,
  ...extra,
});
const guestRow = (extra: Row = {}): Row => ({
  id: GUEST,
  connectionId: CONNECTION,
  connectionName: "acme-pve",
  node: "pve1",
  vmid: 101,
  type: "qemu",
  name: "acme-app",
  template: false,
  missingSince: null,
  addresses: [{ source: "config", address: "10.20.0.9" }],
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  state.activity = [];
  state.tables = new Map();
  state.lookups = [];
  state.returns = [];
  state.deleteError = null;
  state.writes = [];
  queue.free = true;
  approvals.consumeApproval.mockResolvedValue({ status: "none" });
  approvals.activeStrongReadGrant.mockResolvedValue(null);
  consumed.consumedApproval.mockResolvedValue(null);
  consumed.verifiedStrongReadGrant.mockResolvedValue(false);
  pve.fetchCertificateFingerprint.mockResolvedValue(PIN);
  pve.listGuests.mockResolvedValue([]);
});

const STRONG_READS = [
  "proxmox.listConnections",
  "proxmox.previewConnection",
  "proxmox.testConnection",
  "proxmox.discovered",
  "proxmox.suggestions",
  "proxmox.adoptDefaults",
];
const STRONG_WRITES = [
  "proxmox.createConnection",
  "proxmox.updateConnection",
  "proxmox.trustCertificate",
  "proxmox.adoptGuest",
  "proxmox.hideGuest",
  "proxmox.unhideGuest",
  "proxmox.linkServer",
  "proxmox.unlinkServer",
  "proxmox.updateServerAddress",
  "proxmox.sync",
];
const REMOVALS = ["proxmox.deleteConnection"];
const IDS = [...STRONG_READS, ...STRONG_WRITES, ...REMOVALS];

describe("the Proxmox actions' definitions", () => {
  it("registers the seventeen actions in the servers area, writes under servers:write", () => {
    expect(new Set(IDS).size).toBe(17);
    for (const id of IDS) {
      expect(action(id).area, id).toBe("servers");
      expect(actionScope(action(id)), id).toBe(
        STRONG_READS.includes(id) ? "read" : "servers:write"
      );
      expect(action(id).strong, id).toBe(true);
    }
  });

  it("runs the strong reads on a grant alone, without an approval", () => {
    for (const id of STRONG_READS) {
      expect(needsApproval(action(id), {}, null, admin).needed, id).toBe(false);
    }
  });

  it("asks an approval for every write: strong, plus irreversible for the delete", () => {
    for (const id of [...STRONG_WRITES, ...REMOVALS]) {
      const reasons = needsApproval(action(id), {}, null, admin).reasons;
      expect(reasons, id).toContain("strong");
      expect(reasons.includes("irreversible"), id).toBe(REMOVALS.includes(id));
    }
  });

  it("masks the secrets of the write inputs in the Assistant's audit", () => {
    expect(
      maskWriteOnly("create_proxmox_connection", { tokenSecret: SECRET })
    ).toEqual({ tokenSecret: WRITE_ONLY_MASK });
    expect(
      maskWriteOnly("update_proxmox_connection", { tokenSecret: SECRET })
    ).toEqual({ tokenSecret: WRITE_ONLY_MASK });
    expect(
      maskWriteOnly("adopt_proxmox_guest", { password: PASSWORD })
    ).toEqual({ password: WRITE_ONLY_MASK });
  });
});

describe("strong reads", () => {
  it("asks a strong-read grant without one, then lists the connections without any secret", async () => {
    state.tables.set("proxmox_connections", [
      { ...connectionRow(), guestCount: 4 },
    ]);
    expect(
      await runAgentAction(caller(admin), "proxmox.listConnections", {})
    ).toMatchObject({ status: "approvalRequired", approvalId: "grant-1" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();

    grant();
    const result = await runAgentAction(
      caller(admin),
      "proxmox.listConnections",
      {}
    );
    expect(result).toMatchObject({
      status: "ok",
      output: {
        connections: [
          {
            id: CONNECTION,
            name: "acme-pve",
            tokenId: "menara@pve!audit",
            hasToken: true,
            guestCount: 4,
          },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toContain("tokenSecret");
    expect(JSON.stringify(result)).not.toContain("ciphertext");
  });

  it("refuses an engineer (no server:manage) before any grant", async () => {
    for (const id of STRONG_READS) {
      const input =
        id === "proxmox.previewConnection"
          ? { apiUrl: "https://10.20.0.2:8006" }
          : id === "proxmox.testConnection"
            ? { connectionId: CONNECTION }
            : id === "proxmox.adoptDefaults"
              ? { guestId: GUEST }
              : {};
      expect(
        await runAgentAction(caller(engineer), id, input),
        id
      ).toMatchObject({ status: "refused", code: "forbidden" });
    }
    expect(approvals.requestStrongReadGrant).not.toHaveBeenCalled();
  });

  it("refuses the core on a grant the store does not confirm", async () => {
    approvals.activeStrongReadGrant.mockResolvedValue({
      id: "grant-1",
      proof: { id: "grant-1", actionId: "grant.strongReads", inputHash: "g" },
    });
    expect(
      await runAgentAction(caller(admin), "proxmox.discovered", {})
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
  });

  it("refuses the UI's weak sign-in the same reads", async () => {
    await expect(
      connections.listConnectionsFor(weakAdminUi)
    ).rejects.toMatchObject({ code: "strong_sign_in_required" });
    state.tables.set("proxmox_connections", [
      { ...connectionRow(), guestCount: 0 },
    ]);
    expect(await connections.listConnectionsFor(strongAdminUi)).toHaveLength(1);
  });

  it("previews the certificate fingerprint of the URL under the grant", async () => {
    grant();
    expect(
      await runAgentAction(caller(admin), "proxmox.previewConnection", {
        apiUrl: "https://10.20.0.2",
      })
    ).toEqual({ status: "ok", output: { fingerprint: PIN } });
    expect(pve.fetchCertificateFingerprint).toHaveBeenCalledWith(
      "https://10.20.0.2:8006"
    );
  });

  it("refuses a preview of a URL that is not https with proxmoxInvalidUrl", async () => {
    grant();
    expect(
      await runAgentAction(caller(admin), "proxmox.previewConnection", {
        apiUrl: "http://10.20.0.2:8006",
      })
    ).toMatchObject({ status: "refused", code: "proxmoxInvalidUrl" });
    expect(pve.fetchCertificateFingerprint).not.toHaveBeenCalled();
  });

  it("tests a stored connection under the grant, naming the privileges it lacks", async () => {
    grant();
    state.lookups = [[connectionRow()]];
    pve.listGuests.mockResolvedValue([{ node: "pve2" }, { node: "pve1" }]);
    pve.getPermissions.mockResolvedValue({ "/": { "VM.Audit": 1 } });
    const result = await runAgentAction(
      caller(admin),
      "proxmox.testConnection",
      { connectionId: CONNECTION }
    );
    expect(result).toEqual({
      status: "ok",
      output: {
        nodes: ["pve1", "pve2"],
        guestCount: 2,
        missingPrivileges: ["Sys.Audit"],
      },
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("words a failed node call with its Proxmox code", async () => {
    grant();
    state.lookups = [[connectionRow()]];
    const { ProxmoxError } = await import("@/lib/proxmox/client");
    pve.listGuests.mockRejectedValueOnce(
      new ProxmoxError("proxmoxUnreachable")
    );
    expect(
      await runAgentAction(caller(admin), "proxmox.testConnection", {
        connectionId: CONNECTION,
      })
    ).toMatchObject({ status: "refused", code: "proxmoxUnreachable" });
  });

  it("lists the discovered guests, the hidden ones only on request", async () => {
    grant();
    state.tables.set("proxmox_guests", [
      { id: GUEST, name: "acme-app", vmid: 101, connectionName: "acme-pve" },
    ]);
    expect(
      await runAgentAction(caller(admin), "proxmox.discovered", {
        includeHidden: true,
      })
    ).toMatchObject({
      status: "ok",
      output: { guests: [{ id: GUEST, name: "acme-app" }] },
    });
  });

  it("answers the link suggestions and the adopt defaults under the grant", async () => {
    grant();
    expect(
      await runAgentAction(caller(admin), "proxmox.suggestions", {})
    ).toEqual({ status: "ok", output: { suggestions: [] } });
    state.lookups = [[guestRow()], [{ username: "ops" }]];
    expect(
      await runAgentAction(caller(admin), "proxmox.adoptDefaults", {
        guestId: GUEST,
      })
    ).toMatchObject({
      status: "ok",
      output: { name: "acme-app", host: "10.20.0.9", username: "ops" },
    });
  });

  it("answers an unknown guest with proxmoxGuestNotFound", async () => {
    grant();
    state.lookups = [[]];
    expect(
      await runAgentAction(caller(admin), "proxmox.adoptDefaults", {
        guestId: GUEST,
      })
    ).toMatchObject({ status: "refused", code: "proxmoxGuestNotFound" });
  });
});

describe("connections", () => {
  const input = {
    name: "acme-pve",
    apiUrl: "https://10.20.0.2:8006",
    tokenId: "menara@pve!audit",
    tokenSecret: SECRET,
    fingerprint: PIN,
  };

  it("waits for a strong approval whose summary shows the token secret only as changed", async () => {
    expect(
      await runAgentAction(caller(admin), "proxmox.createConnection", input)
    ).toMatchObject({ status: "approvalRequired", approvalId: "approval-1" });
    const asked = approvals.requestApproval.mock.calls[0]?.[0];
    expect(asked).toMatchObject({ strong: true, reasons: ["strong"] });
    const summary = action("proxmox.createConnection").summary(input);
    expect(summary.params).toMatchObject({
      name: "acme-pve",
      apiUrl: "https://10.20.0.2:8006",
      tokenSecret: "[changed]",
    });
    expect(JSON.stringify(summary)).not.toContain(SECRET);
    expect(state.writes).toEqual([]);
    expect(pve.fetchCertificateFingerprint).not.toHaveBeenCalled();
  });

  it("creates on a strong approval, stores the secret encrypted and answers the safe row", async () => {
    approved(true);
    const result = await runAgentAction(
      caller(admin),
      "proxmox.createConnection",
      input
    );
    expect(result).toMatchObject({
      status: "ok",
      output: {
        connection: { id: SERVER, name: "acme-pve", hasToken: true },
      },
    });
    expect(JSON.stringify(result)).not.toContain("tokenSecret");
    expect(JSON.stringify(result)).not.toContain("ciphertext");
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(state.writes[0]).toMatchObject({
      op: "insert",
      table: "proxmox_connections",
      values: { tokenSecret: "ciphertext", createdBy: ME, fingerprint: PIN },
    });
    expect(state.activity[0]).toMatchObject({
      action: "proxmox.connection.created",
      actorId: ME,
      data: expect.objectContaining({
        connection: "acme-pve",
        viaChannel: "mcp",
        approvalId: "approval-7",
      }),
    });
    expect(JSON.stringify(state.activity)).not.toContain(SECRET);
  });

  it("refuses a certificate other than the one confirmed, saving nothing", async () => {
    approved(true);
    pve.fetchCertificateFingerprint.mockResolvedValue(OTHER_PIN);
    expect(
      await runAgentAction(caller(admin), "proxmox.createConnection", input)
    ).toMatchObject({
      status: "refused",
      code: "proxmoxCertificateChanged",
    });
    expect(state.writes).toEqual([]);
  });

  it("refuses an approval decided without a strong sign-in", async () => {
    approved(false);
    expect(
      await runAgentAction(caller(admin), "proxmox.createConnection", input)
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
    expect(state.writes).toEqual([]);
  });

  it("refuses an engineer before any approval", async () => {
    expect(
      await runAgentAction(caller(engineer), "proxmox.createConnection", input)
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("refuses a malformed token id and fingerprint with their codes", async () => {
    approved(true);
    expect(
      await runAgentAction(caller(admin), "proxmox.createConnection", {
        ...input,
        tokenId: "no-realm",
      })
    ).toMatchObject({ status: "refused", code: "proxmoxInvalidToken" });
    expect(
      await runAgentAction(caller(admin), "proxmox.createConnection", {
        ...input,
        fingerprint: "abc",
      })
    ).toMatchObject({ status: "refused", code: "proxmoxInvalidFingerprint" });
  });

  it("changes the token secret as changed in the approval and the activity", async () => {
    const change = {
      connectionId: CONNECTION,
      tokenId: "menara@pve!rotated",
      tokenSecret: SECRET,
    };
    expect(
      await runAgentAction(caller(admin), "proxmox.updateConnection", change)
    ).toMatchObject({ status: "approvalRequired" });
    expect(action("proxmox.updateConnection").summary(change).params).toEqual({
      connectionId: CONNECTION,
      tokenId: "menara@pve!rotated",
      tokenSecret: "[changed]",
    });
    approved(true);
    state.lookups = [[connectionRow()]];
    state.returns = [[connectionRow({ tokenId: "menara@pve!rotated" })]];
    const result = await runAgentAction(
      caller(admin),
      "proxmox.updateConnection",
      change
    );
    expect(result).toMatchObject({
      status: "ok",
      output: { connection: { hasToken: true } },
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(state.activity[0]).toMatchObject({
      action: "proxmox.connection.updated",
      data: expect.objectContaining({
        fields: "tokenId, tokenSecret",
        viaChannel: "mcp",
      }),
    });
    expect(JSON.stringify(state.activity)).not.toContain(SECRET);
  });

  it("refuses a new token id without its secret", async () => {
    approved(true);
    state.lookups = [[connectionRow()]];
    expect(
      await runAgentAction(caller(admin), "proxmox.updateConnection", {
        connectionId: CONNECTION,
        tokenId: "menara@pve!rotated",
      })
    ).toMatchObject({ status: "refused", code: "proxmoxInvalidToken" });
    expect(state.writes).toEqual([]);
  });

  it("trusts the certificate the node presents now, only when it is the one given", async () => {
    approved(true);
    state.lookups = [
      [connectionRow({ lastErrorCode: "proxmoxCertificateChanged" })],
    ];
    pve.fetchCertificateFingerprint.mockResolvedValue(OTHER_PIN);
    expect(
      await runAgentAction(caller(admin), "proxmox.trustCertificate", {
        connectionId: CONNECTION,
        fingerprint: PIN,
      })
    ).toMatchObject({ status: "refused", code: "proxmoxCertificateChanged" });
    expect(state.writes).toEqual([]);

    state.lookups = [
      [connectionRow({ lastErrorCode: "proxmoxCertificateChanged" })],
    ];
    expect(
      await runAgentAction(caller(admin), "proxmox.trustCertificate", {
        connectionId: CONNECTION,
        fingerprint: OTHER_PIN,
      })
    ).toMatchObject({
      status: "ok",
      output: { connection: expect.anything() },
    });
    expect(state.writes[0]).toMatchObject({
      op: "update",
      values: { fingerprint: OTHER_PIN, lastErrorCode: null },
    });
    expect(state.activity[0]).toMatchObject({
      action: "proxmox.connection.certificateTrusted",
      data: expect.objectContaining({ previous: PIN, viaChannel: "mcp" }),
    });
  });

  it("deletes only after a strong, irreversible approval", async () => {
    expect(
      await runAgentAction(caller(admin), "proxmox.deleteConnection", {
        connectionId: CONNECTION,
      })
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["irreversible", "strong"] })
    );
    expect(state.writes).toEqual([]);
    approved(true);
    state.returns = [[{ id: CONNECTION, name: "acme-pve" }]];
    expect(
      await runAgentAction(caller(admin), "proxmox.deleteConnection", {
        connectionId: CONNECTION,
      })
    ).toEqual({ status: "ok", output: { id: CONNECTION } });
    expect(state.activity[0]).toMatchObject({
      action: "proxmox.connection.deleted",
      data: expect.objectContaining({
        connection: "acme-pve",
        viaChannel: "mcp",
      }),
    });
  });

  it("answers an unknown connection with notFound", async () => {
    approved(true);
    state.returns = [[]];
    expect(
      await runAgentAction(caller(admin), "proxmox.deleteConnection", {
        connectionId: CONNECTION,
      })
    ).toMatchObject({ status: "refused", code: "notFound" });
  });
});

describe("syncing", () => {
  it("syncs every connection after a strong approval, under the shared lock", async () => {
    expect(
      await runAgentAction(caller(admin), "proxmox.sync", {})
    ).toMatchObject({ status: "approvalRequired" });
    expect(sync.syncAll).not.toHaveBeenCalled();
    approved(true);
    expect(await runAgentAction(caller(admin), "proxmox.sync", {})).toEqual({
      status: "ok",
      output: {
        running: false,
        results: [
          { connectionId: "c1", guests: 3 },
          { connectionId: "c2", guests: 0, error: "proxmoxUnreachable" },
        ],
      },
    });
    expect(queue.runExclusive).toHaveBeenCalledWith(
      "menara:proxmox-sync:lock",
      expect.any(Number),
      expect.any(Function)
    );
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "proxmox.synced",
        actorId: ME,
        data: expect.objectContaining({
          connections: 2,
          guests: 3,
          failed: 1,
          viaChannel: "mcp",
          approvalId: "approval-7",
        }),
      }),
    ]);
  });

  it("answers running true at once while the one-minute sync holds the lock", async () => {
    approved(true);
    queue.free = false;
    expect(await runAgentAction(caller(admin), "proxmox.sync", {})).toEqual({
      status: "ok",
      output: { running: true },
    });
    expect(sync.syncAll).not.toHaveBeenCalled();
    expect(state.activity).toEqual([]);
  });

  it("records a person's sync without a via, and the periodic job none", async () => {
    await connections.syncNowFor(strongAdminUi);
    expect(state.activity).toHaveLength(1);
    expect(state.activity[0]).toMatchObject({ action: "proxmox.synced" });
    expect(JSON.stringify(state.activity[0])).not.toContain("viaChannel");
    state.activity = [];
    // The one-minute job calls syncAll itself, never syncNow.
    await sync.syncAll();
    expect(state.activity).toEqual([]);
  });

  it("refuses the UI's weak sign-in a sync", async () => {
    await expect(connections.syncNowFor(weakAdminUi)).rejects.toMatchObject({
      code: "strong_sign_in_required",
    });
    expect(await connections.syncNowFor(strongAdminUi)).toMatchObject({
      running: false,
    });
  });
});

describe("guests and links", () => {
  it("hides and shows a guest for everyone, recorded with the agent", async () => {
    approved(true);
    state.lookups = [[guestRow()]];
    state.returns = [
      [{ id: GUEST, hiddenAt: new Date("2026-12-08T10:00:00Z") }],
    ];
    expect(
      await runAgentAction(caller(admin), "proxmox.hideGuest", {
        guestId: GUEST,
      })
    ).toMatchObject({ status: "ok", output: { id: GUEST } });
    expect(state.writes[0]).toMatchObject({
      op: "update",
      values: { hiddenBy: ME },
    });
    expect(state.activity[0]).toMatchObject({
      action: "proxmox.guest.hidden",
      data: expect.objectContaining({ guest: "acme-app", viaChannel: "mcp" }),
    });

    state.lookups = [[guestRow()]];
    state.returns = [[{ id: GUEST, hiddenAt: null }]];
    expect(
      await runAgentAction(caller(admin), "proxmox.unhideGuest", {
        guestId: GUEST,
      })
    ).toEqual({ status: "ok", output: { id: GUEST, hiddenAt: null } });
    expect(state.activity[1]).toMatchObject({
      action: "proxmox.guest.unhidden",
    });
  });

  it("adopts a guest as a server with a password no output or row carries", async () => {
    const adopt = {
      guestId: GUEST,
      name: "acme-app",
      host: "10.20.0.9",
      username: "ops",
      password: PASSWORD,
    };
    expect(
      await runAgentAction(caller(admin), "proxmox.adoptGuest", adopt)
    ).toMatchObject({ status: "approvalRequired" });
    expect(action("proxmox.adoptGuest").summary(adopt).params).toMatchObject({
      guestId: GUEST,
      name: "acme-app",
      password: "[changed]",
    });
    approved(true);
    state.lookups = [[guestRow()], []];
    const result = await runAgentAction(
      caller(admin),
      "proxmox.adoptGuest",
      adopt
    );
    expect(result).toMatchObject({
      status: "ok",
      output: { server: { id: SERVER, name: "acme-app", hasPassword: true } },
    });
    expect(state.writes[0]).toMatchObject({
      op: "insert",
      table: "servers",
      values: { password: "ciphertext", proxmoxGuestId: GUEST },
    });
    expect(state.activity.map((a) => a.action)).toEqual([
      "server.created",
      "proxmox.guest.adopted",
    ]);
    for (const row of state.activity) {
      expect(row.data).toMatchObject({ viaChannel: "mcp" });
    }
    expect(JSON.stringify([result, state.activity])).not.toContain(PASSWORD);
    expect(JSON.stringify(result)).not.toContain("ciphertext");
  });

  it("refuses to adopt a guest another server is linked to", async () => {
    approved(true);
    state.lookups = [[guestRow()], [{ id: OTHER_GUEST }]];
    expect(
      await runAgentAction(caller(admin), "proxmox.adoptGuest", {
        guestId: GUEST,
        name: "acme-app",
        host: "10.20.0.9",
        username: "ops",
      })
    ).toMatchObject({ status: "refused", code: "proxmoxGuestAlreadyLinked" });
    expect(state.writes).toEqual([]);
  });

  it("refuses to adopt a guest Proxmox no longer reports", async () => {
    approved(true);
    state.lookups = [[guestRow({ missingSince: new Date() })]];
    expect(
      await runAgentAction(caller(admin), "proxmox.adoptGuest", {
        guestId: GUEST,
        name: "acme-app",
        host: "10.20.0.9",
        username: "ops",
      })
    ).toMatchObject({ status: "refused", code: "proxmoxGuestMissing" });
  });

  it("links a server to a guest and unlinks it, recorded with the agent", async () => {
    approved(true);
    state.lookups = [
      [
        {
          id: SERVER,
          name: "acme-node",
          host: "10.20.0.9",
          proxmoxGuestId: null,
        },
      ],
      [guestRow()],
      [],
    ];
    expect(
      await runAgentAction(caller(admin), "proxmox.linkServer", {
        serverId: SERVER,
        guestId: GUEST,
      })
    ).toEqual({
      status: "ok",
      output: { serverId: SERVER, guestId: GUEST },
    });
    expect(state.writes[0]).toMatchObject({
      op: "update",
      table: "servers",
      values: { proxmoxGuestId: GUEST },
    });
    expect(state.activity[0]).toMatchObject({
      action: "server.proxmoxLinked",
      data: expect.objectContaining({ server: "acme-node", viaChannel: "mcp" }),
    });

    state.lookups = [
      [
        {
          id: SERVER,
          name: "acme-node",
          host: "10.20.0.9",
          proxmoxGuestId: GUEST,
        },
      ],
      [guestRow()],
    ];
    expect(
      await runAgentAction(caller(admin), "proxmox.unlinkServer", {
        serverId: SERVER,
      })
    ).toEqual({ status: "ok", output: { serverId: SERVER } });
    expect(state.activity[1]).toMatchObject({
      action: "server.proxmoxUnlinked",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
  });

  it("refuses a link to a guest another server holds, and an unlink of an unlinked server", async () => {
    approved(true);
    state.lookups = [
      [
        {
          id: SERVER,
          name: "acme-node",
          host: "10.20.0.9",
          proxmoxGuestId: null,
        },
      ],
      [guestRow()],
      [{ id: OTHER_GUEST }],
    ];
    expect(
      await runAgentAction(caller(admin), "proxmox.linkServer", {
        serverId: SERVER,
        guestId: GUEST,
      })
    ).toMatchObject({ status: "refused", code: "proxmoxGuestAlreadyLinked" });

    state.lookups = [
      [
        {
          id: SERVER,
          name: "acme-node",
          host: "10.20.0.9",
          proxmoxGuestId: null,
        },
      ],
    ];
    expect(
      await runAgentAction(caller(admin), "proxmox.unlinkServer", {
        serverId: SERVER,
      })
    ).toMatchObject({ status: "refused", code: "proxmoxNotLinked" });
    expect(state.writes).toEqual([]);
  });

  it("refuses a password server's new address: its password never follows it", async () => {
    approved(true);
    state.lookups = [
      [{ host: "10.20.0.5", proxmoxGuestId: GUEST }],
      [guestRow()],
      [{ name: "acme-node", host: "10.20.0.5", auth: "password" }],
    ];
    expect(
      await runAgentAction(caller(admin), "proxmox.updateServerAddress", {
        serverId: SERVER,
      })
    ).toMatchObject({
      status: "refused",
      code: "serverPasswordRequiredForHostChange",
    });
    expect(state.writes).toEqual([]);
    expect(state.activity).toEqual([]);
  });

  it("takes the address from the linked guest through the server update core", async () => {
    approved(true);
    state.lookups = [
      [{ host: "10.20.0.5", proxmoxGuestId: GUEST }],
      [guestRow()],
      // updateServerFor: the row before, then the locked current row.
      [{ name: "acme-node", host: "10.20.0.5", auth: "key" }],
      [{ host: "10.20.0.5", auth: "key" }],
    ];
    expect(
      await runAgentAction(caller(admin), "proxmox.updateServerAddress", {
        serverId: SERVER,
      })
    ).toEqual({ status: "ok", output: {} });
    expect(state.writes[0]).toMatchObject({
      op: "update",
      table: "servers",
      values: { host: "10.20.0.9" },
    });
    expect(state.activity[0]).toMatchObject({
      action: "server.updated",
      data: expect.objectContaining({
        server: "acme-node",
        hostKeyCleared: "true",
        viaChannel: "mcp",
        approvalId: "approval-7",
      }),
    });
  });

  it("never replaces a DNS name and answers the codes of an unusable link", async () => {
    approved(true);
    state.lookups = [[{ host: "app.example.test", proxmoxGuestId: GUEST }]];
    expect(
      await runAgentAction(caller(admin), "proxmox.updateServerAddress", {
        serverId: SERVER,
      })
    ).toMatchObject({ status: "refused", code: "proxmoxAddressNotIp" });

    state.lookups = [[{ host: "10.20.0.5", proxmoxGuestId: null }]];
    expect(
      await runAgentAction(caller(admin), "proxmox.updateServerAddress", {
        serverId: SERVER,
      })
    ).toMatchObject({ status: "refused", code: "proxmoxNotLinked" });

    state.lookups = [
      [{ host: "10.20.0.5", proxmoxGuestId: GUEST }],
      [guestRow({ addresses: [] })],
    ];
    expect(
      await runAgentAction(caller(admin), "proxmox.updateServerAddress", {
        serverId: SERVER,
      })
    ).toMatchObject({ status: "refused", code: "proxmoxNoConfigAddress" });

    state.lookups = [];
    expect(
      await runAgentAction(caller(admin), "proxmox.updateServerAddress", {
        serverId: SERVER,
      })
    ).toMatchObject({ status: "refused", code: "proxmoxServerNotFound" });
    expect(state.writes).toEqual([]);
  });

  it("refuses the UI's weak sign-in every guest write the same way", async () => {
    await expect(
      discovery.hideGuestFor(weakAdminUi, GUEST)
    ).rejects.toMatchObject({ code: "strong_sign_in_required" });
    await expect(
      discovery.linkServerFor(weakAdminUi, SERVER, GUEST)
    ).rejects.toMatchObject({ code: "strong_sign_in_required" });
    expect(state.writes).toEqual([]);
  });
});

describe("the refusal codes", () => {
  it.each(["ar", "en", "es", "id", "zh"])(
    "words every code the Proxmox actions can emit in %s",
    (locale) => {
      const messages = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as { actionErrors?: Record<string, unknown> };
      for (const code of [
        ...Object.keys(REFUSALS),
        ...Object.keys(SERVER_REFUSALS),
      ]) {
        expect(messages.actionErrors?.[code], `${locale} ${code}`).toBeTypeOf(
          "string"
        );
      }
    }
  );
});
