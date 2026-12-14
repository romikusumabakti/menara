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

const runCores = vi.hoisted(() => ({
  getRunSnapshotFor: vi.fn(),
  createDatabaseBackupFor: vi.fn(),
}));
vi.mock("@/server/services/backups", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/backups")>()),
  createDatabaseBackupFor: runCores.createDatabaseBackupFor,
}));
vi.mock("@/server/services/runs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/runs")>()),
  getRunSnapshotFor: runCores.getRunSnapshotFor,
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

const ALL_SCOPES = "read databases:write";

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
  state.grantScopes = ["read", "databases:write"];
  state.activity = [];
  state.tables = new Map<unknown, Row[]>([
    [schema.runs, [{ kind: "backup", projectKey: "ACME", slug: "qa" }]],
    [schema.environments, [environmentRow("dev")]],
  ]);
  invalidateMcpEnabled();
  resetGrantUsageThrottle();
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

function snapshot(over: Record<string, unknown> = {}) {
  return {
    id: RUN_ID,
    environmentId: ENV_ID,
    description: "Backup database (cnry)",
    status: "completed",
    output: "start\ndone\n",
    errorMessage: null,
    errorCode: null,
    errorParams: null,
    runAt: new Date("2026-12-04T01:00:00Z"),
    completedAt: new Date("2026-12-04T01:00:09Z"),
    triggeredBy: null,
    user: { id: USER_ID, name: "Ada Lovelace", image: null },
    autoUser: null,
    backupFile: "cnry_2026-12-04T01-00-00-000Z.sql.gz",
    ...over,
  };
}

describe("MCP get_run", () => {
  it("returns kind, status, times and the log of a visible run, as a read-only read tool", async () => {
    runCores.getRunSnapshotFor.mockResolvedValue(snapshot());
    const result = await call("get_run", { runId: RUN_ID }, "read");
    expect(result.isError).toBeFalsy();
    expect(runCores.getRunSnapshotFor).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID }),
      RUN_ID
    );
    expect(result.structuredContent).toMatchObject({
      runId: RUN_ID,
      kind: "backup",
      status: "completed",
      startedAt: "2026-12-04T01:00:00.000Z",
      finishedAt: "2026-12-04T01:00:09.000Z",
      error: null,
      log: "start\ndone",
      logTruncated: false,
      actor: { kind: "user", name: "Ada Lovelace" },
      backupFile: "cnry_2026-12-04T01-00-00-000Z.sql.gz",
    });
    // The run's own page, not the History list.
    expect(String(result.structuredContent?.runUrl)).toMatch(
      new RegExp(`/ACME/qa/history/${RUN_ID}$`)
    );

    const client = await connect("read");
    try {
      const tool = (await client.listTools()).tools.find(
        (t) => t.name === "get_run"
      );
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.description).not.toMatch(/Needs scope/);
      // It says what runUrl is: the run's page.
      expect(tool?.description).toMatch(/runUrl[^.]*run's page/);
    } finally {
      await client.close();
    }
  });

  it("returns a failed run's coded error and keeps secrets out of the log tail", async () => {
    runCores.getRunSnapshotFor.mockResolvedValue(
      snapshot({
        status: "failed",
        errorCode: "diskFull",
        errorParams: { path: "/var" },
        errorMessage: "No space left",
        output: [
          "dump started",
          "password=hunter2-secret-value",
          ...Array.from({ length: 300 }, (_, i) => `line ${i}`),
        ].join("\n"),
      })
    );
    const result = await call("get_run", { runId: RUN_ID }, "read");
    expect(result.structuredContent).toMatchObject({
      status: "failed",
      error: {
        code: "diskFull",
        params: { path: "/var" },
        message: "No space left",
      },
      logTruncated: true,
    });
    const log = String(result.structuredContent?.log);
    expect(log).toContain("line 299");
    expect(log.split("\n").length).toBeLessThanOrEqual(200);
    expect(textOf(result)).not.toContain("hunter2");
  });

  it("refuses a run that is not visible or unknown with runNotFound", async () => {
    runCores.getRunSnapshotFor.mockResolvedValue(null);
    for (const runId of [RUN_ID, "not-a-uuid"]) {
      const result = await call("get_run", { runId }, "read");
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/^runNotFound: /);
      expect(result.structuredContent).toMatchObject({ code: "runNotFound" });
    }
  });

  it("returns the run that create_backup queued", async () => {
    runCores.createDatabaseBackupFor.mockResolvedValue({ runId: RUN_ID });
    runCores.getRunSnapshotFor.mockResolvedValue(
      snapshot({ status: "started", completedAt: null, output: "" })
    );
    const queued = await call(
      "create_backup",
      { project: "ACME", environment: "qa" },
      "read databases:write"
    );
    expect(queued.structuredContent).toMatchObject({ runId: RUN_ID });
    expect(runCores.createDatabaseBackupFor).toHaveBeenCalledWith(
      expect.anything(),
      ENV_ID,
      {},
      VIA
    );
    const run = await call(
      "get_run",
      { runId: String(queued.structuredContent?.runId) },
      "read"
    );
    expect(run.structuredContent).toMatchObject({
      runId: RUN_ID,
      status: "started",
      finishedAt: null,
    });
  });
});
