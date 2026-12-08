import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type { OrgRole } from "@/lib/permissions";

// Tunnels, remote tunnels, the Cloudflare account and the S3 location for
// agents (batch 12b Task 9): the actions run the scope-taking cores the
// routes call (`…For(scope, …, via?)`), against a fake database with SSH and
// the Cloudflare API mocked. Managing tunnels is the strong org right
// tunnel:manage (the remote tunnel registry and the account, server:manage):
// the strong reads run under a strong-read grant, every change waits for its
// own strong approval and deleting a tunnel, route, zone or remote tunnel is
// irreversible. API tokens are write-only: an approval shows them as changed
// and no output, audit or activity row carries one.

const ME = "0197f3a0-1b2c-7def-8000-0123456789a9";
const TUNNEL = "0197f3a0-1b2c-7def-8000-0123456789c1";
const ZONE = "0197f3a0-1b2c-7def-8000-0123456789d1";
const SERVER = "0197f3a0-1b2c-7def-8000-0123456789a1";
const REMOTE = "0197f3a0-1b2c-7def-8000-0123456789b1";
const CONNECTION = "0197f3a0-1b2c-7def-8000-0123456789e1";
const ENVIRONMENT = "0197f3a0-1b2c-7def-8000-0123456789e2";
const PROJECT = "0197f3a0-1b2c-7def-8000-0123456789e3";
const OTHER_PROJECT = "0197f3a0-1b2c-7def-8000-0123456789e4";
const CF_TUNNEL = "0197f3a0-1b2c-7def-8000-0123456789f1";
const CF_ZONE = "0123456789abcdef0123456789abcdef";
const CF_ACCOUNT = "fedcba9876543210fedcba9876543210";
const TOKEN = "cf-api-token-5d0b6c0e-9a1f";
const ACCOUNT_TOKEN = "cf-account-token-77aa";
const SSH_PASSWORD = "hunter2-live-ssh-password";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};
const CONFIG = [
  `tunnel: ${CF_TUNNEL}`,
  "credentials-file: /etc/cloudflared/creds.json",
  "ingress:",
  "  - service: http_status:404",
  "",
].join("\n");

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  activity: [] as Record<string, unknown>[],
  tables: new Map<string, Record<string, unknown>[]>(),
  /** The rows of a joined tunnel query (tunnels, servers, zones). */
  joined: [] as Record<string, unknown>[],
  /** The rows the next `limit(1)` lookups answer, in call order. */
  lookups: [] as Record<string, unknown>[][],
  /** What the next write's `returning()` answers, in call order. */
  returns: [] as unknown[][],
  /** Thrown by the next write of that kind (a pg error), once. */
  writeError: null as { op: string; error: unknown } | null,
  writes: [] as { op: string; table: string; values?: unknown }[],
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
vi.mock("@/lib/activity-names", () => ({
  serverNameOf: async () => "acme-server",
  tunnelNameOf: async () => "acme-tunnel",
  zoneNameOf: async () => "acme.example",
  bestEffort: async <T>(work: () => Promise<T>, fallback: T) => {
    try {
      return await work();
    } catch {
      return fallback;
    }
  },
}));
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));
vi.mock("@/lib/secrets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/secrets")>()),
  encryptSecret: (value: string) => `enc:${value}`,
  decryptSecret: (value: string) => value.replace(/^enc:/, ""),
  decryptNullable: (value: string | null) =>
    value === null ? null : value.replace(/^enc:/, ""),
}));

vi.mock("@/lib/db", async () => {
  const { getTableName: nameOf } = await import("drizzle-orm");
  const query = (table: string) => {
    let limited = false;
    let joined = false;
    const q: Record<string, unknown> = {};
    for (const m of ["where", "orderBy", "leftJoin"]) q[m] = () => q;
    q.innerJoin = () => {
      joined = true;
      return q;
    };
    q.limit = () => {
      limited = true;
      return q;
    };
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => void) =>
      Promise.resolve(
        joined
          ? state.joined
          : limited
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
    q.returning = async () => {
      if (state.writeError?.op === op) {
        const { error } = state.writeError;
        state.writeError = null;
        throw error;
      }
      const next = state.returns.shift();
      if (next) return next;
      return op === "insert"
        ? [{ id: ZONE, ...(entry.values as object) }]
        : [{ id: ZONE, name: "acme.example" }];
    };
    return q;
  };
  const handle = {
    select: () => ({
      from: (table: unknown) => query(nameOf(table as never)),
    }),
    insert: write("insert"),
    update: write("update"),
    delete: write("delete"),
  };
  return { db: handle, pgClient: vi.fn() };
});

const repo = vi.hoisted(() => ({
  accountRowId: "acc-row-1" as string | undefined,
  remote: null as Row | null,
  serverExists: true,
  serverTaken: false,
  registered: false,
  bindings: 0,
  inserted: null as Row | null,
  deleted: [] as string[],
}));
vi.mock("@/lib/domains/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domains/repository")>()),
  getAccountRowId: vi.fn(async () => repo.accountRowId),
  serverExists: vi.fn(async () => repo.serverExists),
  getRemoteTunnelByServer: vi.fn(async () =>
    repo.serverTaken ? { id: REMOTE } : undefined
  ),
  getRemoteTunnelByCloudflareId: vi.fn(async () =>
    repo.registered ? { id: REMOTE } : undefined
  ),
  insertRemoteTunnel: vi.fn(async (values: Row) => {
    repo.inserted = values;
    return { id: REMOTE, ...values };
  }),
  listRemoteTunnels: vi.fn(async () => [
    {
      id: REMOTE,
      serverId: SERVER,
      tunnelId: CF_TUNNEL,
      name: "acme-remote",
      originHost: "localhost",
    },
  ]),
  getRemoteTunnel: vi.fn(async (id: string) =>
    id === REMOTE ? { id, name: "acme-remote", serverId: SERVER } : undefined
  ),
  countBindings: vi.fn(async () => repo.bindings),
  deleteRemoteTunnel: vi.fn(async (id: string) => {
    repo.deleted.push(id);
  }),
}));

// SSH: the host side is mocked; every call is recorded in order.
const ssh = vi.hoisted(() => ({
  calls: [] as string[],
  originState: "running" as "running" | "stopped" | "not-found",
  originNets: ["acme-net"] as string[],
  tunnelNets: ["acme-net"] as string[],
  healthy: true,
  applyError: null as Error | null,
  config: "" as string,
  restored: true,
  containers: [] as Row[],
}));
vi.mock("@/lib/tunnels/remote", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/tunnels/remote")>();
  const note =
    <T>(name: string, answer: () => T) =>
    async () => {
      ssh.calls.push(name);
      return answer();
    };
  return {
    ...real,
    readRemoteText: note("read", () => ssh.config),
    tunnelImage: note("image", () => "cloudflare/cloudflared"),
    stageRemoteText: note("stage", () => "/tmp/staged"),
    validateIngressFile: note("validate", () => undefined),
    commitStagedFile: note("commit", () => undefined),
    discardStagedFile: note("discard", () => undefined),
    writeRemoteTextAtomically: note("write", () => undefined),
    validateCompose: note("validateCompose", () => undefined),
    applyStack: vi.fn(async () => {
      ssh.calls.push("apply");
      if (ssh.applyError) throw ssh.applyError;
    }),
    assertConfigApplied: note("assert", () => undefined),
    waitForTunnelHealth: note("health", () =>
      ssh.healthy ? { healthy: true } : { healthy: false, detail: "not ready" }
    ),
    probeTunnelHealth: note("probe", () => ({ healthy: true })),
    restoreBackup: note("restore", () => ssh.restored),
    containerState: vi.fn(async (_creds: unknown, name: string) => {
      ssh.calls.push(`state:${name}`);
      return name === "cloudflared" ? "running" : ssh.originState;
    }),
    containerNetworks: vi.fn(async (_creds: unknown, name: string) =>
      name === "cloudflared" ? ssh.tunnelNets : ssh.originNets
    ),
    listContainers: note("list", () => ssh.containers),
  };
});

// The Cloudflare DNS API.
const dns = vi.hoisted(() => ({
  record: null as Row | null,
  created: [] as Row[],
  deleted: [] as string[],
  verify: vi.fn(async (_zone: { zoneId: string; apiToken: string }) => {}),
}));
vi.mock("@/lib/tunnels/cloudflare", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tunnels/cloudflare")>()),
  findDnsRecord: vi.fn(async () => dns.record),
  createCnameRecord: vi.fn(async (_zone: unknown, record: Row) => {
    dns.created.push(record);
  }),
  deleteDnsRecord: vi.fn(async (_zone: unknown, id: string) => {
    dns.deleted.push(id);
  }),
  checkDnsRecord: vi.fn(async () => ({ state: "missing" })),
  verifyZoneAccess: dns.verify,
}));

// The Cloudflare account API.
const cf = vi.hoisted(() => ({
  verifyAccount: vi.fn(async () => ({ tunnels: 3 })),
  listTunnels: vi.fn(
    async (): Promise<Row[]> => [
      {
        id: CF_TUNNEL,
        name: "acme-remote",
        status: "healthy",
        remoteConfig: true,
      },
    ]
  ),
  listAccessPolicies: vi.fn(
    async (): Promise<Row[]> => [
      { id: "pol-1", name: "acme-staff", decision: "allow", everyone: false },
    ]
  ),
  listIdentityProviders: vi.fn(
    async (): Promise<Row[]> => [
      { id: "idp-1", name: "acme-sso", type: "oidc" },
    ]
  ),
}));
vi.mock("@/lib/cloudflare/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cloudflare/api")>()),
  ...cf,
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

const { REFUSALS } = await import("@/lib/actions/areas/tunnels");
const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");
const { maskWriteOnly, WRITE_ONLY_MASK } = await import(
  "@/lib/assistant/write-only"
);
const tunnels = await import("@/server/services/tunnels");
const accounts = await import("@/server/services/cloudflare-account");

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
const observer = scopeOf("observer");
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

const serverRow = (): Row => ({
  id: SERVER,
  name: "acme-server",
  host: "10.20.0.9",
  username: "deploy",
  password: `enc:${SSH_PASSWORD}`,
  auth: "password",
  hostKey: "AAAA",
  keyError: null,
});
const tunnelRow = (extra: Row = {}): Row => ({
  id: TUNNEL,
  name: "acme-tunnel",
  zoneId: ZONE,
  serverId: SERVER,
  tunnelId: CF_TUNNEL,
  stackDir: "/opt/cloudflared",
  configPath: "config.yml",
  containerName: "cloudflared",
  ...extra,
});
const zoneRow = (extra: Row = {}): Row => ({
  id: ZONE,
  name: "acme.example",
  zoneId: CF_ZONE,
  apiToken: `enc:${TOKEN}`,
  ...extra,
});
const joinedRow = (zone: Row = zoneRow()) => ({
  tunnels: tunnelRow(),
  servers: serverRow(),
  cloudflare_zones: zone,
});
const accountRow = (extra: Row = {}): Row => ({
  id: "acc-row-1",
  accountId: CF_ACCOUNT,
  name: "Cloudflare",
  apiToken: `enc:${ACCOUNT_TOKEN}`,
  accessIdpId: null,
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  state.activity = [];
  state.tables = new Map();
  state.joined = [];
  state.lookups = [];
  state.returns = [];
  state.writeError = null;
  state.writes = [];
  repo.accountRowId = "acc-row-1";
  repo.serverExists = true;
  repo.serverTaken = false;
  repo.registered = false;
  repo.bindings = 0;
  repo.inserted = null;
  repo.deleted = [];
  ssh.calls = [];
  ssh.originState = "running";
  ssh.originNets = ["acme-net"];
  ssh.tunnelNets = ["acme-net"];
  ssh.healthy = true;
  ssh.applyError = null;
  ssh.config = CONFIG;
  ssh.restored = true;
  ssh.containers = [];
  dns.record = null;
  dns.created = [];
  dns.deleted = [];
  approvals.consumeApproval.mockResolvedValue({ status: "none" });
  approvals.activeStrongReadGrant.mockResolvedValue(null);
  consumed.consumedApproval.mockResolvedValue(null);
  consumed.verifiedStrongReadGrant.mockResolvedValue(false);
});

const WEAK_READS = [
  "tunnels.list",
  "tunnels.get",
  "tunnels.routes",
  "tunnels.originCandidates",
  "tunnels.cloudflareZones",
  "s3.connectionLocation",
];
const STRONG_READS = [
  "remoteTunnels.list",
  "cloudflareAccount.get",
  "cloudflareAccount.verify",
  "cloudflareAccount.tunnels",
  "cloudflareAccount.accessPolicies",
  "cloudflareAccount.identityProviders",
  "tunnels.testCloudflareZone",
];
const STRONG_WRITES = [
  "tunnels.create",
  "tunnels.update",
  "tunnels.createRoute",
  "tunnels.attachNetwork",
  "tunnels.createCloudflareZone",
  "tunnels.updateCloudflareZone",
  "remoteTunnels.register",
  "cloudflareAccount.save",
];
const REMOVALS = [
  "tunnels.delete",
  "tunnels.deleteRoute",
  "tunnels.deleteCloudflareZone",
  "remoteTunnels.delete",
];
const IDS = [...WEAK_READS, ...STRONG_READS, ...STRONG_WRITES, ...REMOVALS];

describe("the tunnel actions' definitions", () => {
  it("registers the 25 actions in the servers area, writes under servers:write", () => {
    expect(new Set(IDS).size).toBe(25);
    for (const id of IDS) {
      expect(action(id).area, id).toBe("servers");
      expect(actionScope(action(id)), id).toBe(
        [...WEAK_READS, ...STRONG_READS].includes(id) ? "read" : "servers:write"
      );
      expect(action(id).strong === true, id).toBe(!WEAK_READS.includes(id));
    }
  });

  it("runs every read without a one-shot approval", () => {
    for (const id of [...WEAK_READS, ...STRONG_READS]) {
      expect(needsApproval(action(id), {}, null, admin).needed, id).toBe(false);
    }
  });

  it("asks a strong approval for every write, plus irreversible for a removal", () => {
    for (const id of [...STRONG_WRITES, ...REMOVALS]) {
      const reasons = needsApproval(action(id), {}, null, admin).reasons;
      expect(reasons, id).toContain("strong");
      expect(reasons.includes("irreversible"), id).toBe(REMOVALS.includes(id));
    }
  });

  it("masks the API tokens of the write inputs", () => {
    for (const tool of [
      "create_cloudflare_zone",
      "update_cloudflare_zone",
      "test_cloudflare_zone",
      "save_cloudflare_account",
    ]) {
      expect(maskWriteOnly(tool, { apiToken: TOKEN }), tool).toEqual({
        apiToken: WRITE_ONLY_MASK,
      });
    }
  });
});

describe("the weak reads", () => {
  it("lists the tunnels for an observer without any secret, and none for staff", async () => {
    state.joined = [joinedRow()];
    const result = await runAgentAction(caller(observer), "tunnels.list", {});
    expect(result).toMatchObject({
      status: "ok",
      output: {
        tunnels: [
          {
            id: TUNNEL,
            name: "acme-tunnel",
            server: { id: SERVER, host: "10.20.0.9" },
            zone: { id: ZONE, name: "acme.example", zoneId: CF_ZONE },
          },
        ],
      },
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain(SSH_PASSWORD);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("hostKey");

    expect(
      await runAgentAction(caller(scopeOf("staff")), "tunnels.list", {})
    ).toMatchObject({ status: "refused", code: "forbidden" });
  });

  it("answers one tunnel, or null", async () => {
    state.joined = [joinedRow()];
    expect(
      await runAgentAction(caller(observer), "tunnels.get", { id: TUNNEL })
    ).toMatchObject({
      status: "ok",
      output: { tunnel: { id: TUNNEL, containerName: "cloudflared" } },
    });
    state.joined = [];
    expect(
      await runAgentAction(caller(observer), "tunnels.get", { id: TUNNEL })
    ).toEqual({ status: "ok", output: { tunnel: null } });
  });

  it("lists the zones as the safe rows: hasToken, never the token", async () => {
    state.tables.set("cloudflare_zones", [
      zoneRow(),
      zoneRow({ apiToken: null }),
    ]);
    const result = await runAgentAction(
      caller(observer),
      "tunnels.cloudflareZones",
      {}
    );
    expect(result).toMatchObject({
      status: "ok",
      output: {
        zones: [
          { name: "acme.example", hasToken: true },
          { name: "acme.example", hasToken: false },
        ],
      },
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("apiToken");
  });

  it("reads a tunnel's routes over SSH and answers a dead host as an error", async () => {
    state.joined = [joinedRow()];
    ssh.config = [
      CONFIG.replace(
        "  - service: http_status:404",
        "  - hostname: app.acme.example\n    service: http://acme-app:8080\n  - service: http_status:404"
      ),
    ].join("");
    const result = await runAgentAction(caller(observer), "tunnels.routes", {
      id: TUNNEL,
    });
    expect(result).toMatchObject({
      status: "ok",
      output: {
        containerState: "running",
        routes: [{ hostname: "app.acme.example", dns: { state: "missing" } }],
      },
    });
    expect(JSON.stringify(result)).not.toContain(SSH_PASSWORD);
  });

  it("lists the origin candidates with whether the tunnel reaches them", async () => {
    state.joined = [joinedRow()];
    ssh.containers = [
      { name: "acme-app", state: "running", networks: ["acme-net"] },
      { name: "acme-db", state: "running", networks: ["other-net"] },
      { name: "cloudflared", state: "running", networks: ["acme-net"] },
    ];
    expect(
      await runAgentAction(caller(observer), "tunnels.originCandidates", {
        id: TUNNEL,
      })
    ).toMatchObject({
      status: "ok",
      output: {
        candidates: [
          { name: "acme-app", reachable: true },
          { name: "acme-db", reachable: false },
        ],
      },
    });
  });

  it("answers where an S3 connection's storage lives to a member of its project, not found to anyone else", async () => {
    const located = {
      environmentId: ENVIRONMENT,
      envSlug: "dev",
      projectKey: "ACME",
    };
    const member = scopeOf("engineer", {
      projectRoles: { [PROJECT]: "viewer" },
    });
    state.lookups = [[located], [{ projectId: PROJECT }]];
    expect(
      await runAgentAction(caller(member), "s3.connectionLocation", {
        connectionId: CONNECTION,
      })
    ).toEqual({
      status: "ok",
      output: { kind: "environment", projectKey: "ACME", envSlug: "dev" },
    });

    // A project the caller has no role on is the same 404 as a missing row.
    state.lookups = [[located], [{ projectId: OTHER_PROJECT }]];
    expect(
      await runAgentAction(caller(member), "s3.connectionLocation", {
        connectionId: CONNECTION,
      })
    ).toMatchObject({ status: "refused", code: "notFound" });
    state.lookups = [[{ environmentId: null }]];
    expect(
      await runAgentAction(caller(member), "s3.connectionLocation", {
        connectionId: CONNECTION,
      })
    ).toMatchObject({ status: "refused", code: "notFound" });
  });
});

describe("strong reads", () => {
  it("asks a strong-read grant without one, then lists the remote tunnels under it", async () => {
    expect(
      await runAgentAction(caller(admin), "remoteTunnels.list", {})
    ).toMatchObject({ status: "approvalRequired", approvalId: "grant-1" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();

    grant();
    expect(
      await runAgentAction(caller(admin), "remoteTunnels.list", {})
    ).toMatchObject({
      status: "ok",
      output: { remoteTunnels: [{ id: REMOTE, name: "acme-remote" }] },
    });
  });

  it("refuses an engineer (no server:manage, no tunnel:manage) before any grant", async () => {
    for (const id of STRONG_READS) {
      const input =
        id === "tunnels.testCloudflareZone" ? { zoneId: CF_ZONE } : {};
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
      await runAgentAction(caller(admin), "cloudflareAccount.get", {})
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
  });

  it("refuses the UI's weak sign-in the same reads and lets a strong one through", async () => {
    await expect(
      accounts.getCloudflareAccountFor(weakAdminUi)
    ).rejects.toMatchObject({ code: "strong_sign_in_required" });
    state.lookups = [[accountRow()]];
    expect(await accounts.getCloudflareAccountFor(strongAdminUi)).toMatchObject(
      { accountId: CF_ACCOUNT, hasToken: true }
    );
  });

  it("answers the account without its token", async () => {
    grant();
    state.lookups = [[accountRow()]];
    const result = await runAgentAction(
      caller(admin),
      "cloudflareAccount.get",
      {}
    );
    expect(result).toMatchObject({
      status: "ok",
      output: { account: { accountId: CF_ACCOUNT, hasToken: true } },
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain(ACCOUNT_TOKEN);
    expect(text).not.toContain("apiToken");
  });

  it("verifies the account and lists its tunnels, policies and identity providers", async () => {
    grant();
    state.lookups = [
      [accountRow()],
      [accountRow()],
      [accountRow()],
      [accountRow()],
    ];
    expect(
      await runAgentAction(caller(admin), "cloudflareAccount.verify", {})
    ).toEqual({ status: "ok", output: { tunnels: 3 } });
    expect(cf.verifyAccount).toHaveBeenCalledWith({
      accountId: CF_ACCOUNT,
      apiToken: ACCOUNT_TOKEN,
    });
    expect(
      await runAgentAction(caller(admin), "cloudflareAccount.tunnels", {})
    ).toMatchObject({
      status: "ok",
      output: { tunnels: [{ id: CF_TUNNEL, remoteConfig: true }] },
    });
    expect(
      await runAgentAction(
        caller(admin),
        "cloudflareAccount.accessPolicies",
        {}
      )
    ).toMatchObject({
      status: "ok",
      output: { policies: [{ id: "pol-1" }] },
    });
    expect(
      await runAgentAction(
        caller(admin),
        "cloudflareAccount.identityProviders",
        {}
      )
    ).toMatchObject({
      status: "ok",
      output: { providers: [{ id: "idp-1", type: "oidc" }] },
    });
  });

  it("words a Cloudflare failure with its code and no token", async () => {
    grant();
    state.lookups = [[accountRow()]];
    const { CloudflareApiError } = await import("@/lib/cloudflare/api");
    cf.verifyAccount.mockRejectedValueOnce(
      new CloudflareApiError("Authentication error")
    );
    const result = await runAgentAction(
      caller(admin),
      "cloudflareAccount.verify",
      {}
    );
    expect(result).toMatchObject({
      status: "refused",
      code: "cloudflareApiError",
    });
    expect(JSON.stringify(result)).not.toContain(ACCOUNT_TOKEN);
  });

  it("refuses when no Cloudflare account is set up", async () => {
    grant();
    state.lookups = [[]];
    expect(
      await runAgentAction(caller(admin), "cloudflareAccount.verify", {})
    ).toMatchObject({ status: "refused", code: "cloudflareNotConfigured" });
  });

  it("probes a typed token under the grant and keeps it out of the answer", async () => {
    grant();
    const result = await runAgentAction(
      caller(admin),
      "tunnels.testCloudflareZone",
      { zoneId: CF_ZONE, apiToken: TOKEN }
    );
    expect(result).toEqual({ status: "ok", output: { ok: true } });
    expect(dns.verify).toHaveBeenCalledWith({
      zoneId: CF_ZONE,
      apiToken: TOKEN,
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    // A probe stores nothing.
    expect(state.writes).toEqual([]);
    expect(state.activity).toEqual([]);
  });

  it("answers Cloudflare's own message when the probe fails", async () => {
    grant();
    dns.verify.mockRejectedValueOnce(new Error("Invalid request headers"));
    expect(
      await runAgentAction(caller(admin), "tunnels.testCloudflareZone", {
        zoneId: CF_ZONE,
        apiToken: TOKEN,
      })
    ).toEqual({
      status: "ok",
      output: { ok: false, message: "Invalid request headers" },
    });
  });

  it("redacts a probe failure that echoes the typed token", async () => {
    grant();
    dns.verify.mockRejectedValueOnce(
      new Error(`Bad credentials\napi_token = ${TOKEN}`)
    );
    const result = await runAgentAction(
      caller(admin),
      "tunnels.testCloudflareZone",
      { zoneId: CF_ZONE, apiToken: TOKEN }
    );
    expect(result).toMatchObject({
      status: "ok",
      output: {
        ok: false,
        message: expect.stringContaining("Bad credentials"),
      },
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("tests a stored zone's token by id", async () => {
    grant();
    state.lookups = [[{ apiToken: `enc:${TOKEN}` }]];
    await runAgentAction(caller(admin), "tunnels.testCloudflareZone", {
      zoneId: CF_ZONE,
      id: ZONE,
    });
    expect(dns.verify).toHaveBeenCalledWith({
      zoneId: CF_ZONE,
      apiToken: TOKEN,
    });
  });
});

describe("registering and changing tunnels", () => {
  const input = {
    zoneId: ZONE,
    serverId: SERVER,
    name: "acme-tunnel",
    tunnelId: CF_TUNNEL,
    stackDir: "/opt/cloudflared",
    configPath: "config.yml",
    containerName: "cloudflared",
  };

  it("waits for a strong approval before registering anything", async () => {
    expect(
      await runAgentAction(caller(admin), "tunnels.create", input)
    ).toMatchObject({ status: "approvalRequired", approvalId: "approval-1" });
    expect(approvals.requestApproval.mock.calls[0]?.[0]).toMatchObject({
      strong: true,
      reasons: ["strong"],
    });
    expect(state.writes).toEqual([]);
  });

  it("registers on a strong approval and records the agent's via", async () => {
    approved(true);
    state.returns = [[tunnelRow()]];
    expect(
      await runAgentAction(caller(admin), "tunnels.create", input)
    ).toEqual({ status: "ok", output: { id: TUNNEL } });
    expect(state.writes[0]).toMatchObject({ op: "insert", table: "tunnels" });
    expect(state.activity[0]).toMatchObject({
      action: "tunnel.created",
      actorId: ME,
      data: expect.objectContaining({
        tunnel: "acme-tunnel",
        viaChannel: "mcp",
        approvalId: "approval-7",
      }),
    });
  });

  it("refuses an approval decided without a strong sign-in", async () => {
    approved(false);
    expect(
      await runAgentAction(caller(admin), "tunnels.create", input)
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
    expect(state.writes).toEqual([]);
  });

  it("refuses an observer (tunnel:read only) before any approval", async () => {
    for (const id of [...STRONG_WRITES, ...REMOVALS]) {
      expect(await runAgentAction(caller(observer), id, {}), id).toMatchObject({
        status: "refused",
      });
    }
    expect(
      await runAgentAction(caller(observer), "tunnels.create", input)
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("refuses a malformed stack directory with invalidInput", async () => {
    approved(true);
    expect(
      await runAgentAction(caller(admin), "tunnels.create", {
        ...input,
        stackDir: "relative/dir",
      })
    ).toMatchObject({ status: "refused" });
    expect(state.writes).toEqual([]);
  });

  it("changes only the fields sent and answers a missing tunnel with tunnelNotFound", async () => {
    approved(true);
    state.lookups = [[tunnelRow()]];
    state.returns = [[tunnelRow({ name: "acme-renamed" })]];
    expect(
      await runAgentAction(caller(admin), "tunnels.update", {
        id: TUNNEL,
        name: "acme-renamed",
      })
    ).toEqual({ status: "ok", output: {} });
    expect(state.writes[0]).toMatchObject({
      op: "update",
      table: "tunnels",
      values: { name: "acme-renamed" },
    });
    expect(state.activity[0]).toMatchObject({
      action: "tunnel.updated",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });

    state.returns = [[]];
    expect(
      await runAgentAction(caller(admin), "tunnels.update", {
        id: TUNNEL,
        name: "acme-renamed",
      })
    ).toMatchObject({ status: "refused", code: "tunnelNotFound" });
  });

  it("removes only the registration, asking a strong approval for an irreversible delete", async () => {
    expect(
      await runAgentAction(caller(admin), "tunnels.delete", { id: TUNNEL })
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval.mock.calls[0]?.[0]).toMatchObject({
      strong: true,
      reasons: ["irreversible", "strong"],
    });
    approved(true);
    state.returns = [[{ id: TUNNEL }]];
    expect(
      await runAgentAction(caller(admin), "tunnels.delete", { id: TUNNEL })
    ).toEqual({ status: "ok", output: {} });
    expect(state.activity[0]).toMatchObject({
      action: "tunnel.deleted",
      data: expect.objectContaining({ approvalId: "approval-7" }),
    });
    // No SSH: the tunnel keeps running on its host.
    expect(ssh.calls).toEqual([]);
  });
});

describe("publishing and withdrawing hostnames", () => {
  const route = {
    id: TUNNEL,
    label: "app",
    originHost: "acme-app",
    originPort: 8080,
  };

  it("shows what is published in the approval and touches nothing before it", async () => {
    state.joined = [joinedRow()];
    expect(
      await runAgentAction(caller(admin), "tunnels.createRoute", route)
    ).toMatchObject({ status: "approvalRequired" });
    expect(action("tunnels.createRoute").summary(route).params).toEqual(route);
    expect(ssh.calls).toEqual([]);
    expect(dns.created).toEqual([]);
  });

  it("edits the ingress, applies, waits for health and only then creates the DNS record", async () => {
    approved(true);
    state.joined = [joinedRow()];
    const result = await runAgentAction(
      caller(admin),
      "tunnels.createRoute",
      route
    );
    expect(result).toEqual({
      status: "ok",
      output: { hostname: "app.acme.example" },
    });
    expect(ssh.calls.indexOf("commit")).toBeGreaterThan(
      ssh.calls.indexOf("validate")
    );
    expect(ssh.calls.indexOf("apply")).toBeGreaterThan(
      ssh.calls.indexOf("commit")
    );
    expect(ssh.calls.indexOf("health")).toBeGreaterThan(
      ssh.calls.indexOf("apply")
    );
    expect(dns.created).toEqual([
      expect.objectContaining({
        name: "app.acme.example",
        tunnelId: CF_TUNNEL,
      }),
    ]);
    expect(state.activity[0]).toMatchObject({
      action: "tunnel.route.created",
      actorId: ME,
      data: expect.objectContaining({
        hostname: "app.acme.example",
        origin: "http://acme-app:8080",
        viaChannel: "mcp",
        approvalId: "approval-7",
      }),
    });
    const text = JSON.stringify([result, state.activity]);
    expect(text).not.toContain(SSH_PASSWORD);
    expect(text).not.toContain(TOKEN);
  });

  it("refuses a missing origin container before writing anything", async () => {
    approved(true);
    state.joined = [joinedRow()];
    ssh.originState = "not-found";
    expect(
      await runAgentAction(caller(admin), "tunnels.createRoute", route)
    ).toMatchObject({
      status: "refused",
      code: "routeOriginNotFound",
      params: { originHost: "acme-app" },
    });
    expect(ssh.calls).not.toContain("commit");
    expect(dns.created).toEqual([]);
  });

  it("refuses an origin on another network with the names to attach", async () => {
    approved(true);
    state.joined = [joinedRow()];
    ssh.originNets = ["other-net"];
    expect(
      await runAgentAction(caller(admin), "tunnels.createRoute", route)
    ).toMatchObject({
      status: "refused",
      code: "routeNoSharedNetwork",
      params: {
        originHost: "acme-app",
        container: "cloudflared",
        network: "other-net",
      },
    });
    expect(ssh.calls).not.toContain("commit");
  });

  it("refuses a hostname whose DNS record points elsewhere", async () => {
    approved(true);
    state.joined = [joinedRow()];
    dns.record = { id: "rec-1", content: "203.0.113.5" };
    expect(
      await runAgentAction(caller(admin), "tunnels.createRoute", route)
    ).toMatchObject({
      status: "refused",
      code: "routeDnsTaken",
      params: { hostname: "app.acme.example", content: "203.0.113.5" },
    });
    expect(dns.created).toEqual([]);
  });

  it("restores the old config and creates no DNS record when the tunnel does not come back", async () => {
    approved(true);
    state.joined = [joinedRow()];
    ssh.healthy = false;
    const result = await runAgentAction(
      caller(admin),
      "tunnels.createRoute",
      route
    );
    expect(result).toMatchObject({
      status: "refused",
      code: "routeApplyFailed",
      params: { detail: "not ready" },
    });
    expect(ssh.calls).toContain("restore");
    expect(dns.created).toEqual([]);
    expect(state.activity).toEqual([]);
  });

  it("refuses a dotted label with its message", async () => {
    approved(true);
    state.joined = [joinedRow()];
    expect(
      await runAgentAction(caller(admin), "tunnels.createRoute", {
        ...route,
        label: "a.b",
      })
    ).toMatchObject({ status: "refused", code: "invalidInput" });
    expect(ssh.calls).toEqual([]);
  });

  it("answers an unknown tunnel with tunnelNotFound", async () => {
    approved(true);
    state.joined = [];
    expect(
      await runAgentAction(caller(admin), "tunnels.createRoute", route)
    ).toMatchObject({ status: "refused", code: "tunnelNotFound" });
  });

  it("withdraws a route as strong and irreversible, removing the ingress before the DNS record", async () => {
    const input = { id: TUNNEL, hostname: "app.acme.example" };
    state.joined = [joinedRow()];
    ssh.config = CONFIG.replace(
      "  - service: http_status:404",
      "  - hostname: app.acme.example\n    service: http://acme-app:8080\n  - service: http_status:404"
    );
    expect(
      await runAgentAction(caller(admin), "tunnels.deleteRoute", input)
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval.mock.calls[0]?.[0]).toMatchObject({
      strong: true,
      reasons: ["irreversible", "strong"],
    });
    expect(ssh.calls).toEqual([]);

    approved(true);
    dns.record = { id: "rec-1", content: `${CF_TUNNEL}.cfargotunnel.com` };
    expect(
      await runAgentAction(caller(admin), "tunnels.deleteRoute", input)
    ).toEqual({ status: "ok", output: {} });
    expect(ssh.calls.indexOf("apply")).toBeGreaterThan(-1);
    expect(dns.deleted).toEqual(["rec-1"]);
    expect(state.activity[0]).toMatchObject({
      action: "tunnel.route.deleted",
      data: expect.objectContaining({
        hostname: "app.acme.example",
        viaChannel: "mcp",
        approvalId: "approval-7",
      }),
    });
  });

  it("keeps the DNS record when the apply fails and the old config comes back", async () => {
    approved(true);
    state.joined = [joinedRow()];
    ssh.config = CONFIG.replace(
      "  - service: http_status:404",
      "  - hostname: app.acme.example\n    service: http://acme-app:8080\n  - service: http_status:404"
    );
    ssh.healthy = false;
    expect(
      await runAgentAction(caller(admin), "tunnels.deleteRoute", {
        id: TUNNEL,
        hostname: "app.acme.example",
      })
    ).toMatchObject({ status: "refused", code: "routeApplyFailed" });
    expect(dns.deleted).toEqual([]);
  });

  it("attaches a network, answering success when it already is", async () => {
    approved(true);
    state.joined = [joinedRow()];
    ssh.config = [
      "services:",
      "  cloudflared:",
      "    image: cloudflare/cloudflared",
      "    container_name: cloudflared",
      "    networks:",
      "      - default",
      "",
    ].join("\n");
    const result = await runAgentAction(
      caller(admin),
      "tunnels.attachNetwork",
      { id: TUNNEL, network: "acme-net" }
    );
    expect(result).toEqual({ status: "ok", output: {} });
    expect(state.activity[0]).toMatchObject({
      action: "tunnel.network.attached",
      data: expect.objectContaining({ network: "acme-net", viaChannel: "mcp" }),
    });
  });

  it("restores the compose file when the network attach does not come up", async () => {
    approved(true);
    state.joined = [joinedRow()];
    ssh.config = [
      "services:",
      "  cloudflared:",
      "    image: cloudflare/cloudflared",
      "    container_name: cloudflared",
      "",
    ].join("\n");
    ssh.healthy = false;
    expect(
      await runAgentAction(caller(admin), "tunnels.attachNetwork", {
        id: TUNNEL,
        network: "acme-net",
      })
    ).toMatchObject({ status: "refused", code: "routeApplyFailed" });
    expect(ssh.calls).toContain("restore");
    expect(state.activity).toEqual([]);
  });

  it("refuses the UI's weak sign-in the same writes before any SSH", async () => {
    await expect(
      tunnels.createTunnelRouteFor(weakAdminUi, {
        tunnelId: TUNNEL,
        label: "app",
        originHost: "acme-app",
        originPort: 8080,
      })
    ).rejects.toMatchObject({ code: "strong_sign_in_required" });
    await expect(
      tunnels.deleteTunnelRouteFor(weakAdminUi, {
        tunnelId: TUNNEL,
        hostname: "app.acme.example",
      })
    ).rejects.toMatchObject({ code: "strong_sign_in_required" });
    expect(ssh.calls).toEqual([]);
    expect(state.writes).toEqual([]);
    expect(strongAdminUi.strongSignIn).toBe(true);
  });
});

describe("zones", () => {
  it("adds a zone with its own token: the approval shows it as changed, the row stores it encrypted, nothing echoes it", async () => {
    const input = { name: "acme.example", zoneId: CF_ZONE, apiToken: TOKEN };
    expect(
      await runAgentAction(caller(admin), "tunnels.createCloudflareZone", input)
    ).toMatchObject({ status: "approvalRequired" });
    const summary = action("tunnels.createCloudflareZone").summary(input);
    expect(summary.params).toMatchObject({
      name: "acme.example",
      apiToken: "[changed]",
    });
    expect(JSON.stringify(summary)).not.toContain(TOKEN);

    approved(true);
    const result = await runAgentAction(
      caller(admin),
      "tunnels.createCloudflareZone",
      input
    );
    expect(result).toEqual({ status: "ok", output: { id: ZONE } });
    expect(state.writes[0]).toMatchObject({
      op: "insert",
      table: "cloudflare_zones",
      values: { apiToken: `enc:${TOKEN}` },
    });
    expect(state.activity[0]).toMatchObject({
      action: "cloudflareZone.created",
      data: expect.objectContaining({
        hasOwnToken: "true",
        viaChannel: "mcp",
        approvalId: "approval-7",
      }),
    });
    expect(JSON.stringify([result, state.activity])).not.toContain(TOKEN);
  });

  it("keeps a typed token masked on the runner path to the approval", async () => {
    const input = { name: "acme.example", zoneId: CF_ZONE, apiToken: TOKEN };
    await runAgentAction(caller(admin), "tunnels.createCloudflareZone", input);
    const asked = approvals.requestApproval.mock.calls.at(-1)?.[0] as {
      action: { summary: (input: unknown) => unknown };
      input: unknown;
    };
    // The store files the summary the action builds from the runner's input.
    const summary = JSON.stringify(asked.action.summary(asked.input));
    expect(summary).toContain("[changed]");
    expect(summary).not.toContain(TOKEN);
    expect(
      maskWriteOnly("create_cloudflare_zone", asked.input as Row)
    ).toMatchObject({ apiToken: WRITE_ONLY_MASK });
    expect(state.activity).toEqual([]);
  });

  it("refuses a zone without a token when no account is set up", async () => {
    approved(true);
    repo.accountRowId = undefined;
    expect(
      await runAgentAction(caller(admin), "tunnels.createCloudflareZone", {
        name: "acme.example",
        zoneId: CF_ZONE,
      })
    ).toMatchObject({ status: "refused", code: "cloudflareNotConfigured" });
    expect(state.writes).toEqual([]);
  });

  it("refuses a malformed Cloudflare zone id", async () => {
    approved(true);
    expect(
      await runAgentAction(caller(admin), "tunnels.createCloudflareZone", {
        name: "acme.example",
        zoneId: "not-hex",
      })
    ).toMatchObject({ status: "refused" });
    expect(state.writes).toEqual([]);
  });

  it("changes a zone's token as changed in the activity, never its value", async () => {
    approved(true);
    state.lookups = [[{ name: "acme.example", zoneId: CF_ZONE }]];
    state.returns = [[zoneRow()]];
    const change = { id: ZONE, apiToken: TOKEN };
    expect(
      action("tunnels.updateCloudflareZone").summary(change).params
    ).toEqual({ id: ZONE, apiToken: "[changed]" });
    const result = await runAgentAction(
      caller(admin),
      "tunnels.updateCloudflareZone",
      change
    );
    expect(result).toEqual({ status: "ok", output: {} });
    expect(state.writes[0]).toMatchObject({
      op: "update",
      values: { apiToken: `enc:${TOKEN}` },
    });
    expect(state.activity[0]).toMatchObject({
      action: "cloudflareZone.updated",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
    expect(JSON.stringify([result, state.activity])).not.toContain(TOKEN);
  });

  it("answers an unknown zone with zoneNotFound", async () => {
    approved(true);
    state.returns = [[]];
    expect(
      await runAgentAction(caller(admin), "tunnels.updateCloudflareZone", {
        id: ZONE,
        name: "acme.example",
      })
    ).toMatchObject({ status: "refused", code: "zoneNotFound" });
  });

  it("deletes a zone as strong and irreversible, refusing while a tunnel uses it", async () => {
    expect(
      await runAgentAction(caller(admin), "tunnels.deleteCloudflareZone", {
        id: ZONE,
      })
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval.mock.calls[0]?.[0]).toMatchObject({
      reasons: ["irreversible", "strong"],
    });

    approved(true);
    state.writeError = {
      op: "delete",
      error: Object.assign(new Error("fk"), { code: "23503" }),
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      await runAgentAction(caller(admin), "tunnels.deleteCloudflareZone", {
        id: ZONE,
      })
    ).toMatchObject({ status: "refused", code: "zoneInUse" });
    expect(state.activity).toEqual([]);

    state.returns = [[{ id: ZONE }]];
    expect(
      await runAgentAction(caller(admin), "tunnels.deleteCloudflareZone", {
        id: ZONE,
      })
    ).toEqual({ status: "ok", output: {} });
    expect(state.activity[0]).toMatchObject({
      action: "cloudflareZone.deleted",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
  });
});

describe("remote tunnels", () => {
  const input = { serverId: SERVER, tunnelId: CF_TUNNEL };

  it("registers a remotely-managed tunnel of the account on a strong approval", async () => {
    expect(
      await runAgentAction(caller(admin), "remoteTunnels.register", input)
    ).toMatchObject({ status: "approvalRequired" });
    approved(true);
    state.lookups = [[accountRow()]];
    const result = await runAgentAction(
      caller(admin),
      "remoteTunnels.register",
      input
    );
    expect(result).toMatchObject({
      status: "ok",
      output: { remoteTunnel: { id: REMOTE, name: "acme-remote" } },
    });
    expect(repo.inserted).toMatchObject({
      serverId: SERVER,
      tunnelId: CF_TUNNEL,
      originHost: "localhost",
    });
    expect(state.activity[0]).toMatchObject({
      action: "tunnel.remoteRegistered",
      data: expect.objectContaining({
        server: "acme-server",
        viaChannel: "mcp",
        approvalId: "approval-7",
      }),
    });
    expect(JSON.stringify(result)).not.toContain(ACCOUNT_TOKEN);
  });

  it.each([
    ["serverExists", false, "serverUnknown"],
    ["serverTaken", true, "tunnelServerTaken"],
    ["registered", true, "tunnelAlreadyRegistered"],
  ] as const)(
    "refuses with the code when %s is %s",
    async (key, value, code) => {
      approved(true);
      state.lookups = [[accountRow()]];
      repo[key] = value as never;
      expect(
        await runAgentAction(caller(admin), "remoteTunnels.register", input)
      ).toMatchObject({ status: "refused", code });
      expect(repo.inserted).toBeNull();
    }
  );

  it("refuses a tunnel the account does not list, and a locally managed one", async () => {
    approved(true);
    state.lookups = [[accountRow()], [accountRow()]];
    cf.listTunnels.mockResolvedValueOnce([]);
    expect(
      await runAgentAction(caller(admin), "remoteTunnels.register", input)
    ).toMatchObject({ status: "refused", code: "tunnelUnknown" });
    cf.listTunnels.mockResolvedValueOnce([
      {
        id: CF_TUNNEL,
        name: "acme-local",
        status: "healthy",
        remoteConfig: false,
      },
    ]);
    expect(
      await runAgentAction(caller(admin), "remoteTunnels.register", input)
    ).toMatchObject({ status: "refused", code: "tunnelNotRemote" });
  });

  it("deletes irreversibly, refusing while an environment is bound", async () => {
    expect(
      await runAgentAction(caller(admin), "remoteTunnels.delete", {
        id: REMOTE,
      })
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval.mock.calls[0]?.[0]).toMatchObject({
      reasons: ["irreversible", "strong"],
    });
    approved(true);
    repo.bindings = 2;
    expect(
      await runAgentAction(caller(admin), "remoteTunnels.delete", {
        id: REMOTE,
      })
    ).toMatchObject({ status: "refused", code: "tunnelBound" });
    expect(repo.deleted).toEqual([]);

    repo.bindings = 0;
    expect(
      await runAgentAction(caller(admin), "remoteTunnels.delete", {
        id: REMOTE,
      })
    ).toEqual({ status: "ok", output: {} });
    expect(repo.deleted).toEqual([REMOTE]);
    expect(state.activity[0]).toMatchObject({
      action: "tunnel.remoteDeleted",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
  });
});

describe("the Cloudflare account", () => {
  it("saves the account with its token write-only: changed in the approval, encrypted in the row, field names in the activity", async () => {
    const input = { accountId: CF_ACCOUNT, apiToken: TOKEN };
    expect(
      await runAgentAction(caller(admin), "cloudflareAccount.save", input)
    ).toMatchObject({ status: "approvalRequired" });
    const summary = action("cloudflareAccount.save").summary(input);
    expect(summary.params).toEqual({
      accountId: CF_ACCOUNT,
      apiToken: "[changed]",
    });

    approved(true);
    state.lookups = [[]];
    state.returns = [[accountRow({ apiToken: `enc:${TOKEN}` })]];
    const result = await runAgentAction(
      caller(admin),
      "cloudflareAccount.save",
      input
    );
    expect(result).toMatchObject({
      status: "ok",
      output: { account: { accountId: CF_ACCOUNT, hasToken: true } },
    });
    expect(state.writes[0]).toMatchObject({
      op: "insert",
      table: "cloudflare_accounts",
      values: { apiToken: `enc:${TOKEN}` },
    });
    expect(state.activity[0]).toMatchObject({
      action: "cloudflare_account.update",
      actorId: ME,
      data: expect.objectContaining({
        fields: "accountId, accessIdpId, apiToken",
        viaChannel: "mcp",
        approvalId: "approval-7",
      }),
    });
    expect(JSON.stringify([result, state.activity])).not.toContain(TOKEN);
  });

  it("refuses the first save without a token, and a new account id without one", async () => {
    approved(true);
    state.lookups = [[]];
    expect(
      await runAgentAction(caller(admin), "cloudflareAccount.save", {
        accountId: CF_ACCOUNT,
      })
    ).toMatchObject({ status: "refused", code: "cloudflareTokenRequired" });
    state.lookups = [[accountRow({ accountId: "0".repeat(32) })]];
    expect(
      await runAgentAction(caller(admin), "cloudflareAccount.save", {
        accountId: CF_ACCOUNT,
      })
    ).toMatchObject({
      status: "refused",
      code: "cloudflareTokenRequiredForAccountChange",
    });
    expect(state.writes).toEqual([]);
  });

  it("refuses an engineer and the UI's weak sign-in the save", async () => {
    expect(
      await runAgentAction(caller(engineer), "cloudflareAccount.save", {
        accountId: CF_ACCOUNT,
        apiToken: TOKEN,
      })
    ).toMatchObject({ status: "refused", code: "forbidden" });
    await expect(
      accounts.saveCloudflareAccountFor(weakAdminUi, {
        accountId: CF_ACCOUNT,
        apiToken: TOKEN,
      })
    ).rejects.toMatchObject({ code: "strong_sign_in_required" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(state.writes).toEqual([]);
  });
});

describe("the refusal codes", () => {
  it.each(["ar", "en", "es", "id", "zh"])(
    "words every code the tunnel actions can emit in %s",
    (locale) => {
      const messages = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as { actionErrors?: Record<string, unknown> };
      for (const code of Object.keys(REFUSALS)) {
        expect(messages.actionErrors?.[code], `${locale} ${code}`).toBeTypeOf(
          "string"
        );
      }
    }
  );
});
