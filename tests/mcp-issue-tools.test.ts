import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { HTTPException } from "hono/http-exception";
import { type CryptoKey, exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import { MCP_RESOURCE } from "@/lib/mcp/config";

// The MCP issue write tools (bulk_update_issues, record_test_run) through
// /api/mcp: names resolved inside the viewer's scope, the one-change rule,
// the client in `via`, and core refusals as coded tool errors. The cores are
// stubbed (their own suites cover them).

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

const issueCores = vi.hoisted(() => ({
  bulkSetStatusFor: vi.fn(),
  bulkSetAssigneeFor: vi.fn(),
  resolveIssueKeyFor: vi.fn(),
}));
vi.mock("@/server/services/issues", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/issues")>()),
  ...issueCores,
}));

const testRunCores = vi.hoisted(() => ({ recordTestRunFor: vi.fn() }));
vi.mock("@/server/services/test-runs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/test-runs")>()),
  ...testRunCores,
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

function scopeAs(role: "engineer" | "qa"): AccessScope {
  return {
    userId: USER_ID,
    orgRole: role,
    projectRoles: { [ACME_ID]: role },
    seesAllProjects: false,
  };
}

const ALL_SCOPES = "read issues:write knowledge:write";

function _environmentRow(kind: string | null): Row {
  return { id: ENV_ID, projectId: ACME_ID, slug: "qa", kind };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("REDIS_URL", "");
  setRateLimitConnectionForTests(undefined);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  state.scope = scopeAs("engineer");
  state.grantScopes = ["read", "issues:write", "knowledge:write"];
  state.activity = [];
  state.tables = new Map<unknown, Row[]>([
    [
      schema.issues,
      [
        { id: ISSUE_ID, projectId: ACME_ID, number: 12, jiraKey: null },
        { id: ISSUE_ID_2, projectId: ACME_ID, number: 13, jiraKey: null },
      ],
    ],
    [schema.users, [{ id: ASSIGNEE_ID, email: "dev@example.com" }]],
  ]);
  invalidateMcpEnabled();
  resetGrantUsageThrottle();
  issueCores.resolveIssueKeyFor.mockResolvedValue(null);
  issueCores.bulkSetStatusFor.mockResolvedValue({ success: true });
  issueCores.bulkSetAssigneeFor.mockResolvedValue({ success: true });
  testRunCores.recordTestRunFor.mockResolvedValue({ success: true });
});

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

describe("MCP issue write tools", () => {
  it("bulk_update_issues sets a status on every key, with the client in via", async () => {
    const result = await call("bulk_update_issues", {
      keys: ["ACME-12", "ACME-13"],
      status: "closed",
    });
    expect(result.isError).toBeFalsy();
    expect(issueCores.bulkSetStatusFor).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID }),
      [ISSUE_ID, ISSUE_ID_2],
      "closed",
      VIA
    );
    expect(result.structuredContent).toMatchObject({
      updated: 2,
      keys: ["ACME-12", "ACME-13"],
      status: "closed",
    });
  });

  it("bulk_update_issues assigns by email and unassigns with none", async () => {
    await call("bulk_update_issues", {
      keys: ["ACME-12"],
      assignee: "DEV@example.com",
    });
    expect(issueCores.bulkSetAssigneeFor).toHaveBeenLastCalledWith(
      expect.anything(),
      [ISSUE_ID],
      ASSIGNEE_ID,
      VIA
    );
    await call("bulk_update_issues", { keys: ["ACME-12"], assignee: "none" });
    expect(issueCores.bulkSetAssigneeFor).toHaveBeenLastCalledWith(
      expect.anything(),
      [ISSUE_ID],
      null,
      VIA
    );
  });

  it("bulk_update_issues needs exactly one of status and assignee", async () => {
    for (const args of [
      { keys: ["ACME-12"], status: "closed", assignee: "none" },
      { keys: ["ACME-12"] },
    ]) {
      const result = await call("bulk_update_issues", args);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/^oneChangeRequired: /);
    }
    expect(issueCores.bulkSetStatusFor).not.toHaveBeenCalled();
    expect(issueCores.bulkSetAssigneeFor).not.toHaveBeenCalled();
  });

  it("bulk_update_issues refuses unknown keys, listing them, and changes nothing", async () => {
    const result = await call("bulk_update_issues", {
      keys: ["ACME-12", "ACME-99", "BETA-1"],
      status: "closed",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^unknownIssues: .*ACME-99.*BETA-1/);
    expect(result.structuredContent).toMatchObject({
      code: "unknownIssues",
      params: { keys: ["ACME-99", "BETA-1"] },
    });
    expect(issueCores.bulkSetStatusFor).not.toHaveBeenCalled();
  });

  it("bulk_update_issues lists the valid assignees for an unknown email", async () => {
    const result = await call("bulk_update_issues", {
      keys: ["ACME-12"],
      assignee: "nobody@example.com",
    });
    expect(textOf(result)).toMatch(/^unknownAssignee: .*dev@example\.com/);
    expect(issueCores.bulkSetAssigneeFor).not.toHaveBeenCalled();
  });

  it("bulk_update_issues maps a core refusal to a coded tool error", async () => {
    issueCores.bulkSetStatusFor.mockRejectedValue(
      new HTTPException(403, { message: "Forbidden" })
    );
    const result = await call("bulk_update_issues", {
      keys: ["ACME-12"],
      status: "closed",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^forbidden: /);
  });

  it("bulk_update_issues takes 1 to 100 keys", async () => {
    await expect(
      call("bulk_update_issues", { keys: [], status: "closed" })
    ).resolves.toMatchObject({ isError: true });
    await expect(
      call("bulk_update_issues", {
        keys: Array.from({ length: 101 }, (_, i) => `ACME-${i + 1}`),
        status: "closed",
      })
    ).resolves.toMatchObject({ isError: true });
    expect(issueCores.bulkSetStatusFor).not.toHaveBeenCalled();
  });

  it("record_test_run records a result with the client in via", async () => {
    const result = await call("record_test_run", {
      key: "ACME-12",
      passed: false,
      note: "Fails on login",
    });
    expect(result.isError).toBeFalsy();
    expect(testRunCores.recordTestRunFor).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID }),
      { issueId: ISSUE_ID, passed: false, note: "Fails on login" },
      VIA
    );
    expect(result.structuredContent).toMatchObject({
      key: "ACME-12",
      passed: false,
      recorded: true,
    });
  });

  it("record_test_run names the missing environment and unknown keys", async () => {
    testRunCores.recordTestRunFor.mockResolvedValue({
      success: false,
      message: "no_environment",
    });
    const noEnvironment = await call("record_test_run", {
      key: "ACME-12",
      passed: true,
    });
    expect(textOf(noEnvironment)).toMatch(/^issueHasNoEnvironment: /);

    const bad = await call("record_test_run", { key: "nope", passed: true });
    expect(textOf(bad)).toMatch(/^invalidIssueKey: /);
  });

  it("lists both tools with the scope sentence and write annotations", async () => {
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      for (const name of ["bulk_update_issues", "record_test_run"]) {
        const tool = tools.find((t) => t.name === name);
        expect(tool?.description).toMatch(/ Needs scope `issues:write`\.$/);
        expect(tool?.annotations).toMatchObject({
          readOnlyHint: false,
          openWorldHint: false,
        });
        expect(tool?.annotations?.destructiveHint).not.toBe(true);
        expect(tool?.annotations?.idempotentHint).not.toBe(true);
      }
    } finally {
      await client.close();
    }
  });

  it("asks for the issues:write scope instead of running the call", async () => {
    await expect(
      call(
        "bulk_update_issues",
        { keys: ["ACME-12"], status: "closed" },
        "read"
      )
    ).rejects.toThrow();
    expect(issueCores.bulkSetStatusFor).not.toHaveBeenCalled();
  });
});
