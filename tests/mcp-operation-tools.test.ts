import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { type CryptoKey, exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import { MCP_RESOURCE } from "@/lib/mcp/config";

// The MCP operations tools (deploy locks, backups, databases, services, mock
// time) through /api/mcp: the agent environment rule before every core
// (nothing queued when it refuses), the client in `via`, scopes and
// annotations, and the shared-database confinement of the real cores. The
// cores are spies except where a test delegates to the real one. through

// Derived from the instance URL (BETTER_AUTH_URL), so the Host/Origin checks
// and the token audience hold under any configured base URL, including a
// localhost one with a port.
const RESOURCE = MCP_RESOURCE;
const HOST = new URL(RESOURCE).host;
const ISSUER = `${RESOURCE.replace(/\/api\/mcp$/, "")}/api/auth`;
const CLIENT_ID = "https://agent.example.com/oauth/client.json";
const USER_ID = "01900000-0000-7000-8000-0000000000a1";
const ASSIGNEE_ID = "01900000-0000-7000-8000-0000000000a2";
const ACME_ID = "01900000-0000-7000-8000-000000000001";
const BETA_ID = "01900000-0000-7000-8000-000000000002";
const ENV_ID = "01900000-0000-7000-8000-000000001001";
const _TARGET_ID = "01900000-0000-7000-8000-000000002001";
const _BUILD_ID = "01900000-0000-7000-8000-000000003001";
const ISSUE_ID = "01900000-0000-7000-8000-000000004001";
const ISSUE_ID_2 = "01900000-0000-7000-8000-000000004002";
const _LABEL_BUG = "01900000-0000-7000-8000-000000005001";
const _LABEL_INFRA = "01900000-0000-7000-8000-000000005002";
const _TAG = "origin-acme-development-abc1234";
const _PREVIOUS_TAG = "origin-acme-development-0000001";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  jwks: { keys: [] as unknown[] },
  grantScopes: [] as string[],
  scope: null as AccessScope | null,
  tables: new Map<unknown, Row[]>(),
  activity: [] as Row[],
}));

vi.mock("@/lib/auth", () => {
  const jwtPlugin = {
    id: "jwt",
    options: {},
    endpoints: { getJwks: async () => state.jwks },
  };
  const context = {
    baseURL: ISSUER,
    getPlugin: (id: string) => (id === "jwt" ? jwtPlugin : undefined),
    adapter: {},
    internalAdapter: { reserveVerificationValue: vi.fn() },
    options: {},
  };
  return {
    auth: {
      options: {},
      $context: Promise.resolve(context),
      api: { getSession: vi.fn() },
    },
  };
});

// A table-keyed stand-in for the database: a select resolves to the rows the
// test put under its table, filters ignored.
vi.mock("@/lib/db", async () => {
  const schema = await import("@/lib/db/schema");
  const rowsOf = (table: unknown): unknown[] => {
    if (table === schema.instanceSettings) return [{ enabled: true }];
    if (table === schema.oauthConsents) {
      return [
        {
          scopes: state.grantScopes,
          clientName: "Test Agent",
          disabled: false,
          approvedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ];
    }
    return state.tables.get(table) ?? [];
  };
  const selectFrom = (table: unknown) => {
    const query = {
      innerJoin: () => query,
      leftJoin: () => query,
      where: () => query,
      orderBy: () => query,
      limit: () => query,
      // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => void) =>
        Promise.resolve(rowsOf(table)).then(resolve, reject),
    };
    return query;
  };
  const insert = () => ({
    values: () => ({ onConflictDoUpdate: async () => {} }),
  });
  return {
    db: { select: () => ({ from: selectFrom }), insert },
    pgClient: vi.fn(),
  };
});

vi.mock("@/lib/assistant/viewer", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/assistant/viewer")>();
  const entry = (id: string, key: string) => ({
    id,
    key,
    name: key,
    group: null,
    description: null,
  });
  return {
    ...actual,
    loadAssistantViewer: vi.fn(async () =>
      actual.buildAssistantViewer(state.scope as AccessScope)
    ),
    loadProjectEntries: vi.fn(async () => [
      entry(ACME_ID, "ACME"),
      entry(BETA_ID, "BETA"),
    ]),
  };
});

vi.mock("@/lib/activity", () => ({
  recordActivity: vi.fn(async (row: Row) => {
    state.activity.push(row);
  }),
}));

// The slug resolver (current slug, then a renamed one's alias) on the
// environment rows of the test.
vi.mock("@/lib/environment-slug", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/environment-slug")>();
  const { environments } = await import("@/lib/db/schema");
  return {
    ...actual,
    resolveEnvironmentBySlug: vi.fn(async (projectId: string, slug: string) => {
      const row = (state.tables.get(environments) ?? []).find(
        (e) => e.projectId === projectId && e.slug === slug.toLowerCase()
      );
      if (!row) return null;
      const environment = {
        id: row.id as string,
        projectId: row.projectId as string,
        slug: row.slug as string,
      };
      return { environment, canonicalSlug: environment.slug, viaAlias: false };
    }),
  };
});

// The operation cores are spies; a test that needs the real core (permission
// checks, shared-database confinement) delegates to it with `useReal`.
const cores = vi.hoisted(() => ({
  lockEnvironmentFor: vi.fn(),
  unlockEnvironmentFor: vi.fn(),
  createDatabaseBackupFor: vi.fn(),
  setBackupNoteFor: vi.fn(),
  createDatabaseFor: vi.fn(),
  controlServiceFor: vi.fn(),
  setMockTimeFor: vi.fn(),
}));
vi.mock("@/server/services/deploy-locks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/deploy-locks")>()),
  lockEnvironmentFor: cores.lockEnvironmentFor,
  unlockEnvironmentFor: cores.unlockEnvironmentFor,
}));
vi.mock("@/server/services/backups", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/backups")>()),
  createDatabaseBackupFor: cores.createDatabaseBackupFor,
  setBackupNoteFor: cores.setBackupNoteFor,
}));
vi.mock("@/server/services/databases", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/databases")>()),
  createDatabaseFor: cores.createDatabaseFor,
}));
vi.mock("@/server/services/services", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/services")>()),
  controlServiceFor: cores.controlServiceFor,
}));
vi.mock("@/server/services/mock-time", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/mock-time")>()),
  setMockTimeFor: cores.setMockTimeFor,
}));

// What the real shared-database confinement reads: the environment's
// bindings, then the queue and run bookkeeping the cores would reach.
const shared = vi.hoisted(() => ({ dbKind: "shared" as string | null }));
vi.mock("@/lib/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environments")>()),
  loadEnvironmentWithServers: async (id: string) => {
    const server = {
      id: "s1",
      host: "10.0.0.5",
      username: "ops",
      password: "pw",
    };
    return {
      id,
      name: "Sandbox 1",
      projectId: "p",
      services: [
        {
          role: "db",
          serverId: "s1",
          server,
          serviceType: "docker",
          serviceName: "acme-postgres",
          dbType: "postgres",
          dbName: "cnry_sandbox1",
          dbBackupPath: "/var/lib/postgresql/backups",
          dbKind: shared.dbKind,
        },
        {
          role: "backend",
          serverId: "s1",
          server,
          serviceType: "docker",
          serviceName: "cnry-sandbox1-api",
        },
      ],
    };
  },
}));
const jobs = vi.hoisted(() => ({
  enqueue: vi.fn(),
  createRun: vi.fn(),
  guardedRun: vi.fn(),
}));
vi.mock("@/lib/queue", () => ({ enqueue: jobs.enqueue }));
vi.mock("@/lib/run-progress", () => ({ createRun: jobs.createRun }));
vi.mock("@/lib/teardown/guard", () => ({
  createRunUnlessTearingDown: jobs.guardedRun,
}));
// The approval store: a spy, so a test can see no approval was asked for.
const approvalStore = vi.hoisted(() => ({ requestApproval: vi.fn() }));
vi.mock("@/lib/approvals/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/approvals/store")>()),
  requestApproval: approvalStore.requestApproval,
}));
vi.mock("@/lib/ssh", () => ({
  executeRemoteCommand: vi.fn(),
  streamRemoteCommand: vi.fn(),
}));

const schema = await import("@/lib/db/schema");
const { createBaseApp } = await import("@/server/app");
const { mcpRouter } = await import("@/server/routes/mcp");
const { invalidateMcpEnabled } = await import("@/lib/mcp/config");
const { resetGrantUsageThrottle } = await import("@/lib/mcp/gate");
const { setRateLimitConnectionForTests } = await import("@/lib/mcp/rate-limit");

const app = createBaseApp().route("/api/mcp", mcpRouter);

let signingKey: CryptoKey;
const KID = "test-key";

beforeAll(async () => {
  const pair = await generateKeyPair("ES256");
  signingKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  state.jwks = { keys: [{ ...jwk, kid: KID, alg: "ES256", use: "sig" }] };
});

function scopeAs(role: "engineer" | "qa" | "admin"): AccessScope {
  return {
    userId: USER_ID,
    orgRole: role,
    projectRoles: { [ACME_ID]: role === "admin" ? "engineer" : role },
    seesAllProjects: role === "admin",
  };
}

const ALL_SCOPES =
  "read deploys:write databases:write services:write clock:write";

function environmentRow(kind: string | null): Row {
  return { id: ENV_ID, projectId: ACME_ID, slug: "qa", kind };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("REDIS_URL", "");
  setRateLimitConnectionForTests(undefined);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  state.scope = scopeAs("engineer");
  state.grantScopes = ALL_SCOPES.split(" ");
  state.activity = [];
  state.tables = new Map<unknown, Row[]>([
    [schema.environments, [environmentRow("dev")]],
  ]);
  shared.dbKind = null;
  invalidateMcpEnabled();
  resetGrantUsageThrottle();
  jobs.createRun.mockResolvedValue("run-1");
  jobs.guardedRun.mockResolvedValue("run-1");
  cores.lockEnvironmentFor.mockResolvedValue({
    lock: {
      lockedBy: { id: USER_ID, name: "Dev" },
      reason: "Release freeze",
      expiresAt: new Date("2026-12-05T10:00:00Z"),
    },
    heldCount: 2,
  });
  cores.unlockEnvironmentFor.mockResolvedValue({ queued: ["d1", "d2"] });
  cores.createDatabaseBackupFor.mockResolvedValue({ runId: RUN_ID });
  cores.setBackupNoteFor.mockResolvedValue(undefined);
  cores.createDatabaseFor.mockResolvedValue({ runId: RUN_ID });
  cores.controlServiceFor.mockResolvedValue({ runId: RUN_ID });
  cores.setMockTimeFor.mockResolvedValue({
    mode: "native",
    clock: { now: "2026-12-10T00:00:00.000Z", mocked: true, frozen: false },
  });
});

const RUN_ID = "01900000-0000-7000-8000-000000009001";

async function token(scope = ALL_SCOPES): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ azp: CLIENT_ID, scope })
    .setProtectedHeader({ alg: "ES256", kid: KID, typ: "at+jwt" })
    .setSubject(USER_ID)
    .setIssuer(ISSUER)
    .setAudience(RESOURCE)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .setJti(crypto.randomUUID())
    .sign(signingKey);
}

async function connect(scope = ALL_SCOPES): Promise<Client> {
  const bearer = await token(scope);
  const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), {
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("host", HOST);
      headers.set("authorization", `Bearer ${bearer}`);
      return app.request(String(input), { ...init, headers });
    },
  });
  const client = new Client(
    { name: "test-agent", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } }
  );
  await client.connect(transport);
  return client;
}

type ToolResult = {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
};

async function call(
  name: string,
  args: Record<string, unknown>,
  scope = ALL_SCOPES
): Promise<ToolResult> {
  const client = await connect(scope);
  try {
    return (await client.callTool({ name, arguments: args })) as ToolResult;
  } finally {
    await client.close();
  }
}

const textOf = (result: ToolResult) =>
  result.content.map((c) => c.text ?? "").join("\n");

const VIA = {
  channel: "mcp" as const,
  client: "Test Agent",
  clientId: CLIENT_ID,
};
const BASE = { project: "ACME", environment: "qa" };

const ENV_TOOLS: [string, Record<string, unknown>, keyof typeof cores][] = [
  ["lock_deploys", { ...BASE, reason: "Freeze" }, "lockEnvironmentFor"],
  ["unlock_deploys", BASE, "unlockEnvironmentFor"],
  ["create_backup", BASE, "createDatabaseBackupFor"],
  [
    "set_backup_note",
    { ...BASE, backup: "a.sql.gz", note: "n" },
    "setBackupNoteFor",
  ],
  ["create_database", { ...BASE, database: "scratch" }, "createDatabaseFor"],
  [
    "control_service",
    { ...BASE, service: "backend", action: "restart" },
    "controlServiceFor",
  ],
  ["set_mock_time", { ...BASE, action: "reset" }, "setMockTimeFor"],
];

describe("MCP operations tools", () => {
  it("lock_deploys passes the reason and expiry with the client in via", async () => {
    const result = await call("lock_deploys", {
      ...BASE,
      reason: "Release freeze",
      expiresAt: "2026-12-05T10:00:00Z",
    });
    expect(result.isError).toBeFalsy();
    expect(cores.lockEnvironmentFor).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID }),
      ENV_ID,
      { reason: "Release freeze", expiresAt: "2026-12-05T10:00:00Z" },
      VIA
    );
    expect(result.structuredContent).toMatchObject({
      locked: true,
      reason: "Release freeze",
      expiresAt: "2026-12-05T10:00:00.000Z",
      heldDeploys: 2,
    });
  });

  it("lock_deploys locks without a reason", async () => {
    cores.lockEnvironmentFor.mockResolvedValueOnce({
      lock: {
        lockedBy: { id: USER_ID, name: "Dev" },
        reason: null,
        expiresAt: new Date("2026-12-05T10:00:00Z"),
      },
      heldCount: 0,
    });
    const result = await call("lock_deploys", BASE);
    expect(result.isError).toBeFalsy();
    expect(cores.lockEnvironmentFor).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID }),
      ENV_ID,
      {},
      VIA
    );
    expect(result.structuredContent).toMatchObject({
      locked: true,
      reason: null,
      expiresAt: "2026-12-05T10:00:00.000Z",
    });
  });

  it("lock_deploys describes the reason as optional", async () => {
    const { lockInput } = await import("@/lib/mcp/tools/operations");
    expect(lockInput.shape.reason.description).toBe(
      "Optional. Shown to anyone who tries to deploy."
    );
  });

  it("unlock_deploys releases and reports the queued builds", async () => {
    const result = await call("unlock_deploys", BASE);
    expect(cores.unlockEnvironmentFor).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID }),
      ENV_ID,
      VIA
    );
    expect(result.structuredContent).toMatchObject({
      unlocked: true,
      queuedDeploys: 2,
    });
  });

  it("create_backup, create_database and control_service return the run and its link", async () => {
    const backup = await call("create_backup", {
      ...BASE,
      database: "cnry",
      compress: false,
      note: "before migration",
    });
    expect(cores.createDatabaseBackupFor).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID }),
      ENV_ID,
      { database: "cnry", compress: false, note: "before migration" },
      VIA
    );
    const created = await call("create_database", {
      ...BASE,
      database: "scratch",
    });
    expect(cores.createDatabaseFor).toHaveBeenCalledWith(
      expect.anything(),
      ENV_ID,
      { database: "scratch" },
      VIA
    );
    // A stop waits for the person's approval (tests/mcp-action-tools).
    const control = await call("control_service", {
      ...BASE,
      service: "db",
      action: "restart",
    });
    expect(cores.controlServiceFor).toHaveBeenCalledWith(
      expect.anything(),
      ENV_ID,
      "db",
      "restart",
      VIA
    );
    for (const result of [backup, created, control]) {
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ runId: RUN_ID });
      // The run's own page, not the History list.
      expect(result.structuredContent?.runUrl).toMatch(
        new RegExp(`/ACME/qa/history/${RUN_ID}$`)
      );
    }
  });

  it("set_backup_note saves the note on the named file", async () => {
    const result = await call("set_backup_note", {
      ...BASE,
      backup: "cnry_2026-12-01T01-00-00-000Z.sql.gz",
      note: "kept",
    });
    expect(cores.setBackupNoteFor).toHaveBeenCalledWith(
      expect.anything(),
      ENV_ID,
      "cnry_2026-12-01T01-00-00-000Z.sql.gz",
      "kept",
      VIA
    );
    expect(result.structuredContent).toMatchObject({ saved: true });
  });

  it("set_mock_time maps each action to the core's change and returns its result", async () => {
    const calls: [Record<string, unknown>, unknown][] = [
      [
        { action: "travel", to: "2026-12-10T00:00:00Z" },
        { action: "travel", to: "2026-12-10T00:00:00Z" },
      ],
      [
        { action: "advance", by: "PT90M" },
        { action: "advance", by: "PT90M" },
      ],
      [{ action: "freeze" }, { action: "freeze" }],
      [{ action: "reset" }, { action: "reset" }],
    ];
    for (const [args, change] of calls) {
      const result = await call("set_mock_time", { ...BASE, ...args });
      expect(result.isError).toBeFalsy();
      expect(cores.setMockTimeFor).toHaveBeenLastCalledWith(
        expect.anything(),
        ENV_ID,
        change,
        VIA
      );
      expect(result.structuredContent).toMatchObject({ mode: "native" });
    }
  });

  it("set_mock_time asks for the missing to or by, and shows a legacy run", async () => {
    for (const args of [{ action: "travel" }, { action: "advance" }]) {
      const result = await call("set_mock_time", { ...BASE, ...args });
      expect(textOf(result)).toMatch(/^mockTimeInvalidInput: /);
    }
    expect(cores.setMockTimeFor).not.toHaveBeenCalled();
    cores.setMockTimeFor.mockResolvedValue({ mode: "legacy", runId: RUN_ID });
    const legacy = await call("set_mock_time", { ...BASE, action: "reset" });
    expect(legacy.structuredContent).toMatchObject({
      mode: "legacy",
      runId: RUN_ID,
    });
    expect(legacy.structuredContent?.runUrl).toMatch(
      new RegExp(`/ACME/qa/history/${RUN_ID}$`)
    );
  });

  // Demo waits for an approval instead (tests/mcp-action-tools).
  it("refuses every environment-acting tool on release, prod and unset, queuing nothing", async () => {
    for (const kind of ["release", "prod", null]) {
      state.tables.set(schema.environments, [environmentRow(kind)]);
      for (const [name, args] of ENV_TOOLS) {
        const result = await call(name, args);
        expect(result.isError, `${name} on ${kind}`).toBe(true);
        expect(textOf(result)).toMatch(/^agentEnvironmentReadOnly: /);
        expect(result.structuredContent).toMatchObject({
          code: "agentEnvironmentReadOnly",
          params: { kind: kind ?? "unset" },
        });
      }
    }
    for (const core of Object.values(cores))
      expect(core).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("names the valid projects and environments of an unknown one", async () => {
    const project = await call("create_backup", { ...BASE, project: "NOPE" });
    expect(textOf(project)).toMatch(/^unknownProject: .*ACME/);
    const environment = await call("create_backup", {
      ...BASE,
      environment: "nope",
    });
    expect(textOf(environment)).toMatch(/^unknownEnvironment: .*qa/);
    expect(cores.createDatabaseBackupFor).not.toHaveBeenCalled();
  });

  it("refuses a QA user's control_service stop before any approval, and lets QA restart", async () => {
    state.scope = scopeAs("qa");
    const actual = await vi.importActual<
      typeof import("@/server/services/services")
    >("@/server/services/services");
    cores.controlServiceFor.mockImplementation(actual.controlServiceFor);
    // A stop needs service:control, which QA lacks: the runner's pre-check
    // refuses it, so the person is never asked to approve it.
    const stop = await call("control_service", {
      ...BASE,
      service: "backend",
      action: "stop",
    });
    expect(stop.isError).toBe(true);
    expect(textOf(stop)).toMatch(/^forbidden: /);
    expect(approvalStore.requestApproval).not.toHaveBeenCalled();
    expect(cores.controlServiceFor).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
    // The same QA user restarts.
    const restart = await call("control_service", {
      ...BASE,
      service: "backend",
      action: "restart",
    });
    expect(restart.isError).toBeFalsy();
    expect(jobs.enqueue).toHaveBeenCalledTimes(1);
  });

  it("an admin scope is still confined on a shared database host (create_database, control_service db)", async () => {
    state.scope = scopeAs("admin");
    shared.dbKind = "shared";
    const real = {
      db: await vi.importActual<typeof import("@/server/services/databases")>(
        "@/server/services/databases"
      ),
      services: await vi.importActual<
        typeof import("@/server/services/services")
      >("@/server/services/services"),
      backups: await vi.importActual<
        typeof import("@/server/services/backups")
      >("@/server/services/backups"),
    };
    cores.createDatabaseFor.mockImplementation(real.db.createDatabaseFor);
    cores.controlServiceFor.mockImplementation(real.services.controlServiceFor);
    cores.createDatabaseBackupFor.mockImplementation(
      real.backups.createDatabaseBackupFor
    );

    const create = await call("create_database", {
      ...BASE,
      database: "cnry_sandbox1_copy",
    });
    expect(create.isError).toBe(true);
    expect(textOf(create)).toMatch(/^forbidden: .*database host is shared/);

    const db = await call("control_service", {
      ...BASE,
      service: "db",
      action: "restart",
    });
    expect(db.isError).toBe(true);
    expect(textOf(db)).toMatch(/^forbidden: .*shared/);

    // Another database on the shared host is refused too; the environment's own
    // services are not confined.
    const other = await call("create_backup", {
      ...BASE,
      database: "hris_acme",
    });
    expect(other.isError).toBe(true);
    expect(textOf(other)).toMatch(/^forbidden: .*shared/);
    expect(jobs.enqueue).not.toHaveBeenCalled();

    const backend = await call("control_service", {
      ...BASE,
      service: "backend",
      action: "restart",
    });
    expect(backend.isError).toBeFalsy();
    expect(jobs.enqueue).toHaveBeenCalledTimes(1);
  });

  it("rejects an invalid database, backup name or note as input errors, calling no core", async () => {
    const bad: [string, Record<string, unknown>][] = [
      ["create_database", { ...BASE, database: "bad name; drop" }],
      ["create_backup", { ...BASE, database: "../x" }],
      ["create_backup", { ...BASE, note: "x".repeat(2001) }],
      ["set_backup_note", { ...BASE, backup: "../../etc/passwd", note: "n" }],
      ["set_backup_note", { ...BASE, backup: "notes.txt", note: "n" }],
      ["set_backup_note", { ...BASE, backup: "a.sql", note: "x".repeat(2001) }],
    ];
    for (const [name, args] of bad) {
      const result = await call(name, args);
      expect(result.isError, name).toBe(true);
      expect(textOf(result)).not.toMatch(/failed unexpectedly/);
    }
    for (const core of Object.values(cores))
      expect(core).not.toHaveBeenCalled();
  });

  it("lists the tools with their scope sentence and the binding annotations", async () => {
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      const scopes: Record<string, string> = {
        lock_deploys: "deploys:write",
        unlock_deploys: "deploys:write",
        create_backup: "databases:write",
        set_backup_note: "databases:write",
        create_database: "databases:write",
        control_service: "services:write",
        set_mock_time: "clock:write",
      };
      const idempotent = ["set_backup_note", "lock_deploys", "unlock_deploys"];
      for (const [name, scope] of Object.entries(scopes)) {
        const tool = tools.find((t) => t.name === name);
        expect(tool, name).toBeDefined();
        expect(tool?.description?.endsWith(` Needs scope \`${scope}\`.`)).toBe(
          true
        );
        expect(tool?.annotations).toMatchObject({
          readOnlyHint: false,
          openWorldHint: false,
        });
        expect(tool?.annotations?.destructiveHint).toBe(
          name === "control_service"
        );
        expect(tool?.annotations?.idempotentHint === true).toBe(
          idempotent.includes(name)
        );
      }
      expect(
        tools.find((t) => t.name === "set_mock_time")?.description
      ).toMatch(
        /ISO-8601.*only D, H, M and S.*PT90M.*P3D.*weeks, months and years are refused/
      );
    } finally {
      await client.close();
    }
  });

  it("lists a role only what it can use: a viewer sees none of them", async () => {
    state.scope = { ...scopeAs("qa"), projectRoles: { [ACME_ID]: "viewer" } };
    const client = await connect();
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      for (const [name] of ENV_TOOLS) expect(names).not.toContain(name);
    } finally {
      await client.close();
    }
  });

  it("asks for the scope instead of running the call", async () => {
    for (const [name, args] of ENV_TOOLS) {
      await expect(call(name, args, "read")).rejects.toThrow();
    }
    for (const core of Object.values(cores))
      expect(core).not.toHaveBeenCalled();
  });
});
