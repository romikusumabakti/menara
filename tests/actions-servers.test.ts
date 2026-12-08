import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type { OrgRole, ProjectRole } from "@/lib/permissions";

// Servers and database hosts for agents (batch 12b Task 7): the actions run
// the scope-taking cores the servers and database-hosts routes call
// (`…For(scope, …, via?)`), against a fake database and mocked SSH. Managing
// servers is the strong org right server:manage: its reads run under a
// strong-read grant, every change, probe or SSH job waits for its own strong
// approval, and deletes are irreversible. A password is write-only: the
// approval shows it as changed, the audit masks it and no activity row or
// output carries it. Checking a disk mirrors the route's two paths.

const ME = "0197f3a0-1b2c-7def-8000-0123456789a9";
const SERVER = "0197f3a0-1b2c-7def-8000-0123456789a1";
const OTHER_SERVER = "0197f3a0-1b2c-7def-8000-0123456789a2";
const PROJECT = "0197f3a0-1b2c-7def-8000-0123456789c1";
const HOST = "0197f3a0-1b2c-7def-8000-0123456789d1";
const SECRET = "hunter2-live-ssh-password";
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

const ssh = vi.hoisted(() => ({
  executeRemoteCommand: vi.fn(async (_creds: unknown, command: string) => {
    state.remote.push(command);
    return "160004\n";
  }),
  testSshConnection: vi.fn(
    async (): Promise<
      { ok: true } | { ok: false; message: string; code?: "hostKeyMismatch" }
    > => ({ ok: true })
  ),
  openSsh: vi.fn(async () => {
    throw new Error("no SSH in unit tests");
  }),
}));
vi.mock("@/lib/ssh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ssh")>()),
  ...ssh,
}));
const keys = vi.hoisted(() => ({
  /** null: another key job holds the server's lock. */
  serverKeyLock: vi.fn(async (): Promise<(() => Promise<void>) | null> => null),
}));
vi.mock("@/lib/ssh-keys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ssh-keys")>()),
  ...keys,
}));
const connect = vi.hoisted(() => ({
  trustOfferedHostKey: vi.fn(
    async (): Promise<
      { ok: true } | { ok: false; code: "hostKeyChanged" }
    > => ({
      ok: true,
    })
  ),
}));
vi.mock("@/lib/ssh-connect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ssh-connect")>()),
  ...connect,
}));
vi.mock("@/lib/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environments")>()),
  loadServerCredentials: vi.fn(async () => ({
    host: "10.0.0.5",
    username: "ops",
    password: SECRET,
  })),
}));
const preflightStore = vi.hoisted(() => ({
  getStoredPreflight: vi.fn(
    async (): Promise<Row | null> => ({
      name: "acme-node",
      preflight: { listeningPorts: [22, 8080], publishedPorts: [] },
      preflightAt: new Date("2026-12-08T09:00:00Z"),
    })
  ),
  saveServerPreflight: vi.fn(async () => undefined),
  listEntryPortsOnServer: vi.fn(async () => [8081]),
}));
vi.mock("@/server/services/preflight-repository", () => preflightStore);
vi.mock("@/lib/provisioning/preflight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/provisioning/preflight")>()),
  buildPreflightCommand: () => "preflight-scan",
  parsePreflight: () => ({ listeningPorts: [22], publishedPorts: [] }),
}));
const diskRepo = vi.hoisted(() => ({
  findServerForDiskCheck: vi.fn(
    async (): Promise<{
      id: string;
      infraOnly: boolean;
      disk: null;
    } | null> => ({ id: SERVER, infraOnly: false, disk: null })
  ),
  projectIdsUsingServer: vi.fn(async (): Promise<string[]> => [PROJECT]),
}));
vi.mock("@/server/services/server-disk-repository", () => diskRepo);
const DISK = {
  checkedAt: "2026-12-08T10:00:00.000Z",
  status: "ok",
  mounts: [],
};
const monitor = vi.hoisted(() => ({ checkServerDisk: vi.fn() }));
vi.mock("@/lib/disk/monitor", () => monitor);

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

const { REFUSALS } = await import("@/lib/actions/areas/servers");
const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");
const { maskWriteOnly, WRITE_ONLY_MASK } = await import(
  "@/lib/assistant/write-only"
);
const servers = await import("@/server/services/servers");
const databaseHosts = await import("@/server/services/database-hosts");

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
const admin = scopeOf("admin", { projectRoles: { [PROJECT]: "engineer" } });
const engineer = scopeOf("engineer");
const qaOnProject = scopeOf("qa", {
  projectRoles: { [PROJECT]: "qa" as ProjectRole },
});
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

const serverRow = (extra: Row = {}): Row => ({
  id: SERVER,
  name: "acme-node",
  host: "10.0.0.5",
  username: "ops",
  password: "ciphertext",
  auth: "password",
  sftpRoot: "/",
  placement: "restricted",
  infraOnly: false,
  sshKeyId: null,
  sshFrom: null,
  keyError: null,
  hostKeyType: null,
  hostKey: null,
  hostKeyFingerprint: null,
  hostKeyOfferedType: null,
  hostKeyOffered: null,
  hostKeyOfferedFingerprint: null,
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
  state.remote = [];
  approvals.consumeApproval.mockResolvedValue({ status: "none" });
  approvals.activeStrongReadGrant.mockResolvedValue(null);
  consumed.consumedApproval.mockResolvedValue(null);
  consumed.verifiedStrongReadGrant.mockResolvedValue(false);
  keys.serverKeyLock.mockResolvedValue(null);
  connect.trustOfferedHostKey.mockResolvedValue({ ok: true });
  ssh.testSshConnection.mockResolvedValue({ ok: true });
  diskRepo.findServerForDiskCheck.mockResolvedValue({
    id: SERVER,
    infraOnly: false,
    disk: null,
  });
  diskRepo.projectIdsUsingServer.mockResolvedValue([PROJECT]);
  monitor.checkServerDisk.mockResolvedValue(DISK);
});

const STRONG_READS = [
  "servers.authorizedLine",
  "servers.freePort",
  "servers.preflight",
];
const STRONG_WRITES = [
  "servers.runPreflight",
  "servers.checkKeyLogin",
  "servers.moveToKey",
  "servers.reinstallKey",
  "servers.trustHostKey",
  "servers.testConnection",
  "servers.create",
  "servers.update",
  "databaseHosts.create",
  "databaseHosts.updateNetwork",
];
const REMOVALS = [
  "servers.delete",
  "servers.bulkDelete",
  "databaseHosts.delete",
];
const IDS = [
  "servers.usage",
  "databaseHosts.list",
  "servers.checkDisk",
  ...STRONG_READS,
  ...STRONG_WRITES,
  ...REMOVALS,
];

describe("the server actions' definitions", () => {
  it("registers the nineteen actions in the servers area, writes under servers:write", () => {
    expect(new Set(IDS).size).toBe(19);
    for (const id of IDS) {
      expect(action(id).area, id).toBe("servers");
      const read = id === "servers.usage" || id === "databaseHosts.list";
      expect(actionScope(action(id)), id).toBe(
        read || STRONG_READS.includes(id) ? "read" : "servers:write"
      );
    }
  });

  it("keeps the usage and database host list weak, the reads of server:manage strong", () => {
    for (const id of ["servers.usage", "databaseHosts.list"]) {
      expect(action(id).strong, id).toBe(false);
    }
    for (const id of STRONG_READS) {
      expect(action(id).strong, id).toBe(true);
      expect(needsApproval(action(id), {}, null, admin).needed, id).toBe(false);
    }
  });

  it("asks an approval for every write: strong, plus irreversible for removals", () => {
    for (const id of [...STRONG_WRITES, ...REMOVALS]) {
      const reasons = needsApproval(action(id), {}, null, admin).reasons;
      expect(reasons, id).toContain("strong");
      expect(reasons.includes("irreversible"), id).toBe(REMOVALS.includes(id));
    }
  });

  it("asks a strong approval for a disk check only on the server manager's path", () => {
    const def = action("servers.checkDisk");
    expect(needsApproval(def, { serverId: SERVER }, null, admin).needed).toBe(
      false
    );
    expect(
      needsApproval(
        def,
        { serverId: SERVER, asServerManager: true },
        null,
        admin
      ).reasons
    ).toEqual(["strong"]);
  });
});

describe("strong reads", () => {
  it("asks a strong-read grant without one, then reads the stored scan", async () => {
    const input = { serverId: SERVER };
    expect(
      await runAgentAction(caller(admin), "servers.preflight", input)
    ).toMatchObject({ status: "approvalRequired", approvalId: "grant-1" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();

    grant();
    expect(
      await runAgentAction(caller(admin), "servers.preflight", input)
    ).toMatchObject({
      status: "ok",
      output: { preflight: { listeningPorts: [22, 8080] } },
    });
  });

  it("suggests the free entry port under the grant", async () => {
    grant();
    expect(
      await runAgentAction(caller(admin), "servers.freePort", {
        serverId: SERVER,
      })
    ).toMatchObject({ status: "ok", output: { port: expect.any(Number) } });
  });

  it("refuses the core on a grant the store does not confirm", async () => {
    approvals.activeStrongReadGrant.mockResolvedValue({
      id: "grant-1",
      proof: { id: "grant-1", actionId: "grant.strongReads", inputHash: "g" },
    });
    expect(
      await runAgentAction(caller(admin), "servers.preflight", {
        serverId: SERVER,
      })
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
  });

  it("refuses an engineer (no server:manage) before any grant", async () => {
    expect(
      await runAgentAction(caller(engineer), "servers.authorizedLine", {
        serverId: SERVER,
        from: "10.0.0.0/24",
      })
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestStrongReadGrant).not.toHaveBeenCalled();
  });

  it("answers notKeyServer for a password server's authorized line", async () => {
    grant();
    state.lookups = [[serverRow()]];
    expect(
      await runAgentAction(caller(admin), "servers.authorizedLine", {
        serverId: SERVER,
        from: "10.0.0.0/24",
      })
    ).toMatchObject({ status: "refused", code: "notKeyServer" });
  });

  it("refuses the UI's weak sign-in the same reads", async () => {
    const preflight = await import("@/server/services/preflight");
    await expect(
      preflight.getServerPreflightFor(weakAdminUi, SERVER)
    ).rejects.toMatchObject({ code: "strong_sign_in_required" });
    expect(
      await preflight.getServerPreflightFor(strongAdminUi, SERVER)
    ).toMatchObject({ preflight: { listeningPorts: [22, 8080] } });
  });
});

describe("the weak reads", () => {
  it("lists where a server is used for an engineer, without a grant", async () => {
    state.tables.set("environment_services", [
      {
        id: "env-1",
        name: "Dev",
        slug: "dev",
        projectKey: "ACME",
        projectName: "Acme",
        role: "backend",
      },
    ]);
    expect(
      await runAgentAction(caller(engineer), "servers.usage", {
        serverId: SERVER,
      })
    ).toMatchObject({
      status: "ok",
      output: {
        environments: [
          {
            environment: { slug: "dev", projectKey: "ACME" },
            roles: ["backend"],
          },
        ],
      },
    });
    expect(approvals.requestStrongReadGrant).not.toHaveBeenCalled();
  });

  it("lists the database hosts for project users, never for staff", async () => {
    state.tables.set("database_hosts", [
      {
        id: HOST,
        serverId: SERVER,
        label: "Shared PG",
        containerName: "pg",
        network: "acme",
      },
    ]);
    expect(
      await runAgentAction(caller(qaOnProject), "databaseHosts.list", {})
    ).toMatchObject({
      status: "ok",
      output: { hosts: [{ id: HOST, label: "Shared PG" }] },
    });
    expect(
      await runAgentAction(caller(scopeOf("staff")), "databaseHosts.list", {})
    ).toMatchObject({ status: "refused", code: "forbidden" });
  });
});

describe("adding and changing a server", () => {
  const input = {
    name: "acme-node",
    host: "10.0.0.5",
    username: "ops",
    password: SECRET,
  };

  it("waits for a strong approval whose summary shows the password only as changed", async () => {
    expect(
      await runAgentAction(caller(admin), "servers.create", input)
    ).toMatchObject({ status: "approvalRequired", approvalId: "approval-1" });
    const asked = approvals.requestApproval.mock.calls[0]?.[0];
    expect(asked).toMatchObject({ strong: true, reasons: ["strong"] });
    const summary = action("servers.create").summary(input);
    expect(summary.params).toMatchObject({
      name: "acme-node",
      host: "10.0.0.5",
      password: "[changed]",
    });
    expect(JSON.stringify(summary)).not.toContain(SECRET);
    expect(state.writes).toEqual([]);
  });

  it("masks the password in the Assistant's audit", () => {
    for (const tool of [
      "create_server",
      "update_server",
      "reinstall_server_key",
      "test_server_connection",
    ]) {
      const masked = maskWriteOnly(tool, { password: SECRET });
      expect(masked, tool).toEqual({ password: WRITE_ONLY_MASK });
    }
  });

  it("creates on a strong approval, stores the password encrypted and answers no secret", async () => {
    approved(true);
    const result = await runAgentAction(caller(admin), "servers.create", input);
    expect(result).toMatchObject({
      status: "ok",
      output: { server: { id: SERVER, name: "acme-node", hasPassword: true } },
    });
    expect(JSON.stringify(result)).not.toContain("ciphertext");
    expect(state.writes[0]).toMatchObject({
      op: "insert",
      table: "servers",
      values: { password: "ciphertext" },
    });
    expect(state.activity[0]).toMatchObject({
      action: "server.created",
      actorId: ME,
      data: expect.objectContaining({
        server: "acme-node",
        viaChannel: "mcp",
        approvalId: "approval-7",
      }),
    });
    expect(JSON.stringify(state.activity)).not.toContain(SECRET);
  });

  it("refuses an approval decided without a strong sign-in", async () => {
    approved(false);
    expect(
      await runAgentAction(caller(admin), "servers.create", input)
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
    expect(state.writes).toEqual([]);
  });

  it("refuses an engineer before any approval", async () => {
    expect(
      await runAgentAction(caller(engineer), "servers.create", input)
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("refuses a key server without its from= with the UI's code", async () => {
    approved(true);
    expect(
      await runAgentAction(caller(admin), "servers.create", {
        name: "acme-key",
        host: "10.0.0.6",
        username: "ops",
        auth: "key",
      })
    ).toMatchObject({ status: "refused", code: "invalidFrom" });
  });

  it("updates on a strong approval, recording the password as changed", async () => {
    approved(true);
    state.lookups = [
      [{ name: "acme-node", host: "10.0.0.5", auth: "password" }],
    ];
    expect(
      await runAgentAction(caller(admin), "servers.update", {
        serverId: SERVER,
        username: "deploy",
        password: SECRET,
      })
    ).toEqual({ status: "ok", output: {} });
    expect(state.writes[0]).toMatchObject({
      op: "update",
      values: { username: "deploy", password: "ciphertext" },
    });
    expect(state.activity[0]).toMatchObject({
      action: "server.updated",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
    expect(JSON.stringify(state.activity)).not.toContain(SECRET);
  });

  it("refuses a password for a key server", async () => {
    approved(true);
    state.lookups = [[{ name: "acme-node", host: "10.0.0.5", auth: "key" }]];
    expect(
      await runAgentAction(caller(admin), "servers.update", {
        serverId: SERVER,
        password: SECRET,
      })
    ).toMatchObject({ status: "refused", code: "keyServerNoPassword" });
    expect(state.writes).toEqual([]);
  });

  it("refuses a password server's new host without the password, for the UI too", async () => {
    approved(true);
    state.lookups = [
      [{ name: "acme-node", host: "10.0.0.5", auth: "password" }],
    ];
    expect(
      await runAgentAction(caller(admin), "servers.update", {
        serverId: SERVER,
        host: "10.0.0.99",
      })
    ).toMatchObject({
      status: "refused",
      code: "serverPasswordRequiredForHostChange",
    });
    state.lookups = [
      [{ name: "acme-node", host: "10.0.0.5", auth: "password" }],
    ];
    expect(
      await servers.updateServerFor(strongAdminUi, SERVER, {
        host: "10.0.0.99",
      })
    ).toEqual({
      success: false,
      message: "serverPasswordRequiredForHostChange",
      code: "serverPasswordRequiredForHostChange",
    });
    expect(state.writes).toEqual([]);
    expect(state.activity).toEqual([]);
  });

  it("answers the UI the same coded refusal", async () => {
    state.lookups = [[{ name: "acme-node", host: "10.0.0.5", auth: "key" }]];
    expect(
      await servers.updateServerFor(strongAdminUi, SERVER, {
        password: SECRET,
      })
    ).toEqual({
      success: false,
      message: "keyServerNoPassword",
      code: "keyServerNoPassword",
    });
    await expect(
      servers.updateServerFor(weakAdminUi, SERVER, { name: "x" })
    ).rejects.toMatchObject({ code: "strong_sign_in_required" });
  });

  it("tests a connection after a strong approval, the probe recorded with the agent", async () => {
    const probe = {
      host: "10.0.0.5",
      username: "ops",
      password: SECRET,
    };
    expect(
      await runAgentAction(caller(admin), "servers.testConnection", probe)
    ).toMatchObject({ status: "approvalRequired" });
    expect(ssh.testSshConnection).not.toHaveBeenCalled();
    approved(true);
    expect(
      await runAgentAction(caller(admin), "servers.testConnection", probe)
    ).toEqual({ status: "ok", output: { ok: true } });
    expect(ssh.testSshConnection).toHaveBeenCalledWith(
      expect.objectContaining({ password: SECRET, auth: "password" }),
      expect.objectContaining({
        actor: ME,
        via: expect.objectContaining({
          channel: "mcp",
          approvalId: "approval-7",
        }),
      })
    );
  });
});

describe("deleting", () => {
  it("deletes a server only after a strong, irreversible approval", async () => {
    expect(
      await runAgentAction(caller(admin), "servers.delete", {
        serverId: SERVER,
      })
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["irreversible", "strong"] })
    );
    approved(true);
    state.lookups = [[{ name: "acme-node" }]];
    expect(
      await runAgentAction(caller(admin), "servers.delete", {
        serverId: SERVER,
      })
    ).toEqual({ status: "ok", output: {} });
    expect(state.activity[0]).toMatchObject({
      action: "server.deleted",
      data: expect.objectContaining({ server: "acme-node", viaChannel: "mcp" }),
    });
  });

  it("refuses a server in use with serverInUse", async () => {
    approved(true);
    state.lookups = [[{ name: "acme-node" }]];
    state.deleteError = { code: "23503" };
    expect(
      await runAgentAction(caller(admin), "servers.delete", {
        serverId: SERVER,
      })
    ).toMatchObject({ status: "refused", code: "serverInUse" });
  });

  it("bulk-deletes and lists each failure by code", async () => {
    approved(true);
    state.tables.set("servers", [{ id: SERVER, name: "acme-node" }]);
    state.returns = [[{ id: SERVER }], []];
    expect(
      await runAgentAction(caller(admin), "servers.bulkDelete", {
        serverIds: [SERVER, OTHER_SERVER],
      })
    ).toEqual({
      status: "ok",
      output: {
        deleted: 1,
        failed: [{ id: OTHER_SERVER, code: "serverNotFound" }],
      },
    });
    expect(state.activity[0]).toMatchObject({
      action: "server.bulkDeleted",
      data: expect.objectContaining({ count: 1, viaChannel: "mcp" }),
    });
  });
});

describe("SSH jobs", () => {
  it("scans a server after a strong approval and records the agent", async () => {
    expect(
      await runAgentAction(caller(admin), "servers.runPreflight", {
        serverId: SERVER,
      })
    ).toMatchObject({ status: "approvalRequired" });
    expect(state.remote).toEqual([]);
    approved(true);
    expect(
      await runAgentAction(caller(admin), "servers.runPreflight", {
        serverId: SERVER,
      })
    ).toMatchObject({
      status: "ok",
      output: { preflight: { listeningPorts: [22] } },
    });
    expect(state.remote).toEqual(["preflight-scan"]);
    expect(state.activity[0]).toMatchObject({
      action: "server.preflight",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
  });

  it("answers a failed scan with preflightFailed", async () => {
    approved(true);
    ssh.executeRemoteCommand.mockRejectedValueOnce(new Error("timeout"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(
      await runAgentAction(caller(admin), "servers.runPreflight", {
        serverId: SERVER,
      })
    ).toMatchObject({ status: "refused", code: "preflightFailed" });
  });

  it("refuses a key move while another key job holds the server", async () => {
    approved(true);
    state.lookups = [[{ id: SERVER }]];
    expect(
      await runAgentAction(caller(admin), "servers.moveToKey", {
        serverId: SERVER,
      })
    ).toMatchObject({ status: "refused", code: "keyJobRunning" });
  });

  it("reinstalls with a password that no approval, refusal or row carries", async () => {
    const input = { serverId: SERVER, password: SECRET };
    expect(
      await runAgentAction(caller(admin), "servers.reinstallKey", input)
    ).toMatchObject({ status: "approvalRequired" });
    const summary = action("servers.reinstallKey").summary(input);
    expect(summary.params).toEqual({ serverId: SERVER, password: "[changed]" });
    approved(true);
    state.lookups = [[{ id: SERVER }]];
    const result = await runAgentAction(
      caller(admin),
      "servers.reinstallKey",
      input
    );
    expect(result).toMatchObject({ status: "refused", code: "keyJobRunning" });
    expect(JSON.stringify([result, state.activity])).not.toContain(SECRET);
  });

  it("trusts the offered host key, recorded with the agent", async () => {
    approved(true);
    state.lookups = [[{ id: SERVER }]];
    expect(
      await runAgentAction(caller(admin), "servers.trustHostKey", {
        serverId: SERVER,
        expectedFingerprint: "SHA256:abc",
      })
    ).toEqual({ status: "ok", output: {} });
    expect(connect.trustOfferedHostKey).toHaveBeenCalledWith(
      SERVER,
      ME,
      "SHA256:abc",
      expect.objectContaining({ channel: "mcp", approvalId: "approval-7" })
    );
  });

  it("refuses a key login check on a password server", async () => {
    approved(true);
    state.lookups = [[serverRow()]];
    expect(
      await runAgentAction(caller(admin), "servers.checkKeyLogin", {
        serverId: SERVER,
      })
    ).toMatchObject({ status: "refused", code: "notKeyServer" });
  });
});

describe("checking a disk", () => {
  it("runs on the project path without an approval", async () => {
    expect(
      await runAgentAction(caller(qaOnProject), "servers.checkDisk", {
        serverId: SERVER,
      })
    ).toEqual({ status: "ok", output: { disk: DISK } });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("refuses a role on no project using the server, even an infra-only one, before any approval", async () => {
    diskRepo.findServerForDiskCheck.mockResolvedValue({
      id: SERVER,
      infraOnly: true,
      disk: null,
    });
    diskRepo.projectIdsUsingServer.mockResolvedValue([]);
    expect(
      await runAgentAction(caller(engineer), "servers.checkDisk", {
        serverId: SERVER,
      })
    ).toMatchObject({ status: "refused", code: "notFound" });
    expect(
      await runAgentAction(caller(engineer), "servers.checkDisk", {
        serverId: SERVER,
        asServerManager: true,
      })
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(monitor.checkServerDisk).not.toHaveBeenCalled();
  });

  it("checks a server no project uses as a manager, on a strong approval", async () => {
    diskRepo.projectIdsUsingServer.mockResolvedValue([]);
    const input = { serverId: SERVER, asServerManager: true };
    expect(
      await runAgentAction(caller(admin), "servers.checkDisk", input)
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ strong: true })
    );
    approved(true);
    expect(
      await runAgentAction(caller(admin), "servers.checkDisk", input)
    ).toEqual({ status: "ok", output: { disk: DISK } });
  });

  it("refuses the manager path on an approval that is not strong", async () => {
    diskRepo.projectIdsUsingServer.mockResolvedValue([]);
    approved(false);
    expect(
      await runAgentAction(caller(admin), "servers.checkDisk", {
        serverId: SERVER,
        asServerManager: true,
      })
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
    expect(monitor.checkServerDisk).not.toHaveBeenCalled();
  });
});

describe("database hosts", () => {
  const input = {
    serverId: SERVER,
    containerName: "pg",
    backupPath: "/backups",
    label: "Shared PG",
  };

  it("registers a host after a strong approval and records the agent", async () => {
    expect(
      await runAgentAction(caller(admin), "databaseHosts.create", input)
    ).toMatchObject({ status: "approvalRequired" });
    approved(true);
    state.lookups = [[{ id: SERVER, name: "acme-node" }]];
    state.returns = [
      [
        {
          id: HOST,
          ...input,
          network: "acme",
        },
      ],
    ];
    ssh.executeRemoteCommand
      .mockResolvedValueOnce("160004\n")
      .mockResolvedValueOnce('{"acme":{}}');
    expect(
      await runAgentAction(caller(admin), "databaseHosts.create", input)
    ).toEqual({
      status: "ok",
      output: {
        host: {
          id: HOST,
          serverId: SERVER,
          label: "Shared PG",
          containerName: "pg",
          network: "acme",
        },
      },
    });
    expect(state.activity[0]).toMatchObject({
      action: "database_host.create",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
  });

  it("refuses an old Postgres with databaseHostVersion", async () => {
    approved(true);
    state.lookups = [[{ id: SERVER, name: "acme-node" }]];
    ssh.executeRemoteCommand.mockResolvedValueOnce("140010\n");
    expect(
      await runAgentAction(caller(admin), "databaseHosts.create", input)
    ).toMatchObject({ status: "refused", code: "databaseHostVersion" });
  });

  it("changes the network on a strong approval", async () => {
    approved(true);
    state.returns = [
      [
        {
          id: HOST,
          serverId: SERVER,
          label: "Shared PG",
          containerName: "pg",
          network: null,
        },
      ],
    ];
    state.lookups = [[{ name: "acme-node" }]];
    expect(
      await runAgentAction(caller(admin), "databaseHosts.updateNetwork", {
        databaseHostId: HOST,
        network: null,
      })
    ).toMatchObject({ status: "ok", output: { host: { network: null } } });
    expect(state.activity[0]).toMatchObject({
      action: "database_host.update",
      data: expect.objectContaining({ network: "", viaChannel: "mcp" }),
    });
  });

  it("deletes only after a strong, irreversible approval and refuses a bound one", async () => {
    expect(
      await runAgentAction(caller(admin), "databaseHosts.delete", {
        databaseHostId: HOST,
      })
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["irreversible", "strong"] })
    );
    approved(true);
    state.lookups = [
      [
        {
          id: HOST,
          serverId: SERVER,
          containerName: "pg",
          label: "Shared PG",
          server: "acme-node",
        },
      ],
      [{ id: "binding-1" }],
    ];
    expect(
      await runAgentAction(caller(admin), "databaseHosts.delete", {
        databaseHostId: HOST,
      })
    ).toMatchObject({ status: "refused", code: "databaseHostInUse" });
    expect(state.writes).toEqual([]);
  });

  it("answers an unknown host with databaseHostNotFound for the UI too", async () => {
    await expect(
      databaseHosts.deleteDatabaseHostFor(strongAdminUi, HOST)
    ).rejects.toMatchObject({ status: 404, code: "databaseHostNotFound" });
  });
});

describe("the refusal codes", () => {
  it.each(["ar", "en", "es", "id", "zh"])(
    "words every code the server actions can emit in %s",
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
