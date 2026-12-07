import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { type CryptoKey, exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import { MCP_RESOURCE } from "@/lib/mcp/config";

// The MCP knowledge write tools (create_document, update_document,
// move_document) through /api/mcp: collections found by name or slug inside
// what the person sees, the version guard, exact text edits on the stored
// content, the refusal of edits on a document whose view hides text
// (redacted secret lines or a cut tail), and the client in `via`. The
// knowledge cores and readers are stubbed (their own suites cover them).

// Derived from the instance URL (BETTER_AUTH_URL), so the Host/Origin checks
// and the token audience hold under any configured base URL, including a
// localhost one with a port.
const RESOURCE = MCP_RESOURCE;
const HOST = new URL(RESOURCE).host;
const ISSUER = `${RESOURCE.replace(/\/api\/mcp$/, "")}/api/auth`;
const CLIENT_ID = "https://agent.example.com/oauth/client.json";
const USER_ID = "01900000-0000-7000-8000-0000000000a1";
const _ASSIGNEE_ID = "01900000-0000-7000-8000-0000000000a2";
const ACME_ID = "01900000-0000-7000-8000-000000000001";
const BETA_ID = "01900000-0000-7000-8000-000000000002";
const ENV_ID = "01900000-0000-7000-8000-000000001001";
const _TARGET_ID = "01900000-0000-7000-8000-000000002001";
const _BUILD_ID = "01900000-0000-7000-8000-000000003001";
const _ISSUE_ID = "01900000-0000-7000-8000-000000004001";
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

const knowledgeCores = vi.hoisted(() => ({
  createDocumentFor: vi.fn(),
  updateDocumentFor: vi.fn(),
  moveDocumentFor: vi.fn(),
}));
vi.mock("@/server/services/knowledge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/knowledge")>()),
  ...knowledgeCores,
}));

const knowledgeReads = vi.hoisted(() => ({
  loadCollections: vi.fn(),
  loadDocumentBySlug: vi.fn(),
  appendDocumentRank: vi.fn(),
}));
vi.mock("@/lib/knowledge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/knowledge")>()),
  ...knowledgeReads,
}));

const _schema = await import("@/lib/db/schema");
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

function scopeAs(role: "engineer" | "qa" | "staff"): AccessScope {
  return {
    userId: USER_ID,
    orgRole: role,
    projectRoles: role === "staff" ? {} : { [ACME_ID]: role },
    seesAllProjects: false,
  };
}

const ALL_SCOPES = "read issues:write knowledge:write";

function _environmentRow(kind: string | null): Row {
  return { id: ENV_ID, projectId: ACME_ID, slug: "qa", kind };
}

const COLLECTION_ID = "01900000-0000-7000-8000-000000006001";
const OTHER_COLLECTION_ID = "01900000-0000-7000-8000-000000006002";
const DOC_ID = "01900000-0000-7000-8000-000000007001";

function storedDocument(overrides: Record<string, unknown> = {}) {
  return {
    id: DOC_ID,
    slug: "deploy-runbook",
    title: "Deploy runbook",
    content: "Step one.\nCheck the logs.\nStep two.",
    version: 3,
    publishedAt: null,
    collection: { id: COLLECTION_ID, name: "Runbooks" },
    ...overrides,
  };
}

function writtenDocument(overrides: Record<string, unknown> = {}) {
  return {
    id: DOC_ID,
    slug: "deploy-runbook",
    title: "Deploy runbook",
    version: 4,
    collectionId: COLLECTION_ID,
    publishedAt: null,
    ...overrides,
  };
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
  state.tables = new Map<unknown, Row[]>();
  invalidateMcpEnabled();
  resetGrantUsageThrottle();
  knowledgeReads.loadCollections.mockResolvedValue([
    { id: COLLECTION_ID, name: "Runbooks" },
    { id: OTHER_COLLECTION_ID, name: "Team Notes" },
  ]);
  knowledgeReads.loadDocumentBySlug.mockResolvedValue(storedDocument());
  knowledgeReads.appendDocumentRank.mockResolvedValue("a1");
  knowledgeCores.createDocumentFor.mockResolvedValue({
    success: true,
    data: writtenDocument({ version: 1 }),
  });
  knowledgeCores.updateDocumentFor.mockResolvedValue({
    success: true,
    data: writtenDocument(),
  });
  knowledgeCores.moveDocumentFor.mockResolvedValue({ success: true });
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
const ACTOR = { userId: USER_ID, role: "engineer" };

describe("MCP knowledge write tools", () => {
  it("create_document makes a draft in the collection found by name, with via", async () => {
    const result = await call("create_document", {
      title: "Deploy runbook",
      content: "Step one.",
      collection: "runbooks",
    });
    expect(result.isError).toBeFalsy();
    expect(knowledgeCores.createDocumentFor).toHaveBeenCalledWith(
      ACTOR,
      {
        collectionId: COLLECTION_ID,
        title: "Deploy runbook",
        content: "Step one.",
        publishedAt: null,
      },
      { via: VIA }
    );
    expect(result.structuredContent).toMatchObject({
      slug: "deploy-runbook",
      version: 1,
      published: false,
      collection: "Runbooks",
    });
    expect(result.structuredContent?.url).toMatch(
      /\/knowledge\/deploy-runbook$/
    );
  });

  it("create_document finds a collection by slug and publishes on request", async () => {
    await call("create_document", {
      title: "Standup",
      content: "",
      collection: "team-notes",
      type: "spec",
      publish: true,
    });
    const [, data] = knowledgeCores.createDocumentFor.mock.calls[0] ?? [];
    expect(data).toMatchObject({
      collectionId: OTHER_COLLECTION_ID,
      docType: "spec",
    });
    expect(typeof data.publishedAt).toBe("string");
  });

  it("create_document lists the valid collections for an unknown one", async () => {
    const result = await call("create_document", {
      title: "x",
      content: "",
      collection: "nope",
    });
    expect(textOf(result)).toMatch(
      /^unknownCollection: .*Runbooks, Team Notes/
    );
    expect(knowledgeCores.createDocumentFor).not.toHaveBeenCalled();
  });

  it("update_document changes the title and publishes, guarded by the version", async () => {
    const result = await call("update_document", {
      slug: "deploy-runbook",
      version: 3,
      title: "Deploy guide",
      publish: true,
    });
    expect(result.isError).toBeFalsy();
    const [actor, id, data, options] =
      knowledgeCores.updateDocumentFor.mock.calls[0] ?? [];
    expect(actor).toEqual(ACTOR);
    expect(id).toBe(DOC_ID);
    expect(data).toMatchObject({ title: "Deploy guide", expectedVersion: 3 });
    expect(typeof data.publishedAt).toBe("string");
    expect(data).not.toHaveProperty("content");
    expect(options).toEqual({ via: VIA });
  });

  it("update_document applies edits to a document that hides nothing", async () => {
    const result = await call("update_document", {
      slug: "deploy-runbook",
      version: 3,
      edits: [{ oldText: "Step two.", newText: "Step 2." }],
    });
    expect(result.isError).toBeFalsy();
    const [, , data] = knowledgeCores.updateDocumentFor.mock.calls[0] ?? [];
    expect(data).toEqual({
      content: "Step one.\nCheck the logs.\nStep 2.",
      expectedVersion: 3,
    });
  });

  const SECRET_DOC = "Intro.\npassword=Hunter2Xyz9\nOutro.";

  it("update_document refuses an edit that would unmask a redacted line", async () => {
    knowledgeReads.loadDocumentBySlug.mockResolvedValue(
      storedDocument({ content: SECRET_DOC })
    );
    const result = await call("update_document", {
      slug: "deploy-runbook",
      version: 3,
      edits: [{ oldText: "password=", newText: "pw note " }],
    });
    expect(textOf(result)).toMatch(/^documentHasHiddenText: /);
    expect(textOf(result)).toMatch(/web UI/);
    expect(result.structuredContent).toMatchObject({
      code: "documentHasHiddenText",
      params: { redactedLines: 1, truncated: false },
    });
    expect(knowledgeCores.updateDocumentFor).not.toHaveBeenCalled();
  });

  it("update_document gives no match oracle on redacted text", async () => {
    knowledgeReads.loadDocumentBySlug.mockResolvedValue(
      storedDocument({ content: SECRET_DOC })
    );
    const probe = async (oldText: string) =>
      call("update_document", {
        slug: "deploy-runbook",
        version: 3,
        edits: [{ oldText, newText: oldText }],
      });
    const hit = await probe("password=H");
    const miss = await probe("password=A");
    expect(hit.structuredContent).toMatchObject({
      code: "documentHasHiddenText",
    });
    expect(miss.structuredContent).toEqual(hit.structuredContent);
    expect(textOf(miss)).toBe(textOf(hit));
    expect(knowledgeCores.updateDocumentFor).not.toHaveBeenCalled();
  });

  it("update_document still changes the title of a document with a redacted line", async () => {
    knowledgeReads.loadDocumentBySlug.mockResolvedValue(
      storedDocument({ content: SECRET_DOC })
    );
    const result = await call("update_document", {
      slug: "deploy-runbook",
      version: 3,
      title: "Deploy guide",
    });
    expect(result.isError).toBeFalsy();
    const [, , data] = knowledgeCores.updateDocumentFor.mock.calls[0] ?? [];
    expect(data).toEqual({ title: "Deploy guide", expectedVersion: 3 });
  });

  it("update_document refuses a stale version and writes nothing", async () => {
    const result = await call("update_document", {
      slug: "deploy-runbook",
      version: 2,
      title: "Deploy guide",
    });
    expect(textOf(result)).toMatch(/^versionConflict: /);
    expect(result.structuredContent).toMatchObject({
      code: "versionConflict",
      params: { currentVersion: 3 },
    });
    expect(knowledgeCores.updateDocumentFor).not.toHaveBeenCalled();
  });

  it("update_document maps a write that lost the race to versionConflict", async () => {
    knowledgeCores.updateDocumentFor.mockResolvedValue({
      success: false,
      message: "Document changed since you opened it — reload and retry",
    });
    knowledgeReads.loadDocumentBySlug
      .mockResolvedValueOnce(storedDocument())
      .mockResolvedValueOnce(storedDocument({ version: 4 }));
    const result = await call("update_document", {
      slug: "deploy-runbook",
      version: 3,
      title: "Deploy guide",
    });
    expect(result.structuredContent).toMatchObject({
      code: "versionConflict",
      params: { currentVersion: 4 },
    });
  });

  it.each([
    ["editNoMatch", { oldText: "missing", newText: "x" }],
    ["editAmbiguous", { oldText: "e", newText: "x" }],
    ["editEmpty", { oldText: "", newText: "x" }],
  ])(
    "update_document refuses a failing edit (%s) and writes nothing",
    async (code, bad) => {
      const result = await call("update_document", {
        slug: "deploy-runbook",
        version: 3,
        edits: [{ oldText: "Step one.", newText: "First." }, bad],
      });
      expect(textOf(result)).toMatch(new RegExp(`^${code}: `));
      expect(result.structuredContent).toMatchObject({
        code,
        params: { index: 1 },
      });
      expect(knowledgeCores.updateDocumentFor).not.toHaveBeenCalled();
    }
  );

  it("update_document refuses edits on a document whose view is cut, but not a title change", async () => {
    knowledgeReads.loadDocumentBySlug.mockResolvedValue(
      storedDocument({ content: `${"line of text\n".repeat(6000)}tail` })
    );
    const refused = await call("update_document", {
      slug: "deploy-runbook",
      version: 3,
      edits: [{ oldText: "tail", newText: "end" }],
    });
    expect(textOf(refused)).toMatch(/^documentHasHiddenText: /);
    expect(refused.structuredContent).toMatchObject({
      code: "documentHasHiddenText",
      params: { redactedLines: 0, truncated: true },
    });
    expect(knowledgeCores.updateDocumentFor).not.toHaveBeenCalled();

    const renamed = await call("update_document", {
      slug: "deploy-runbook",
      version: 3,
      title: "Deploy guide",
    });
    expect(renamed.isError).toBeFalsy();
    expect(knowledgeCores.updateDocumentFor).toHaveBeenCalledTimes(1);
  });

  it("update_document checks the version before the truncation", async () => {
    knowledgeReads.loadDocumentBySlug.mockResolvedValue(
      storedDocument({ content: "x".repeat(70_000) })
    );
    const result = await call("update_document", {
      slug: "deploy-runbook",
      version: 1,
      edits: [{ oldText: "x", newText: "y" }],
    });
    expect(textOf(result)).toMatch(/^versionConflict: /);
  });

  it("update_document needs a change and a known document", async () => {
    const empty = await call("update_document", {
      slug: "deploy-runbook",
      version: 3,
    });
    expect(textOf(empty)).toMatch(/^nothingToUpdate: /);
    knowledgeReads.loadDocumentBySlug.mockResolvedValue(null);
    const missing = await call("update_document", {
      slug: "nope",
      version: 1,
      title: "x",
    });
    expect(textOf(missing)).toMatch(/^documentNotFound: /);
  });

  it("move_document moves to the root of the collection found by name, with via", async () => {
    const result = await call("move_document", {
      slug: "deploy-runbook",
      collection: "Team Notes",
    });
    expect(result.isError).toBeFalsy();
    expect(knowledgeReads.appendDocumentRank).toHaveBeenCalledWith(
      OTHER_COLLECTION_ID,
      null
    );
    expect(knowledgeCores.moveDocumentFor).toHaveBeenCalledWith(
      ACTOR,
      {
        documentId: DOC_ID,
        collectionId: OTHER_COLLECTION_ID,
        parentId: null,
        rank: "a1",
      },
      { via: VIA }
    );
    expect(result.structuredContent).toMatchObject({
      slug: "deploy-runbook",
      collection: "Team Notes",
      moved: true,
    });
  });

  it("move_document lists the valid collections for an unknown one", async () => {
    const result = await call("move_document", {
      slug: "deploy-runbook",
      collection: "nope",
    });
    expect(textOf(result)).toMatch(/^unknownCollection: /);
    expect(knowledgeCores.moveDocumentFor).not.toHaveBeenCalled();
  });

  it("refuses a collection name that two collections share, then takes the id", async () => {
    knowledgeReads.loadCollections.mockResolvedValue([
      { id: COLLECTION_ID, name: "Runbooks" },
      { id: OTHER_COLLECTION_ID, name: "Runbooks" },
    ]);
    const result = await call("move_document", {
      slug: "deploy-runbook",
      collection: "runbooks",
    });
    expect(textOf(result)).toMatch(/^ambiguousCollection: /);
    expect(result.structuredContent).toMatchObject({
      code: "ambiguousCollection",
      params: {
        candidates: [
          { name: "Runbooks", id: COLLECTION_ID },
          { name: "Runbooks", id: OTHER_COLLECTION_ID },
        ],
      },
    });
    expect(knowledgeCores.moveDocumentFor).not.toHaveBeenCalled();

    const retry = await call("move_document", {
      slug: "deploy-runbook",
      collection: OTHER_COLLECTION_ID,
    });
    expect(retry.isError).toBeFalsy();
    expect(knowledgeCores.moveDocumentFor.mock.calls[0]?.[1]).toMatchObject({
      collectionId: OTHER_COLLECTION_ID,
    });
  });

  it("refuses a slug that two names collapse to, and prefers an exact name", async () => {
    knowledgeReads.loadCollections.mockResolvedValue([
      { id: COLLECTION_ID, name: "Ops & Infra" },
      { id: OTHER_COLLECTION_ID, name: "Ops Infra" },
    ]);
    const ambiguous = await call("move_document", {
      slug: "deploy-runbook",
      collection: "ops-infra",
    });
    expect(textOf(ambiguous)).toMatch(/^ambiguousCollection: /);

    const exact = await call("move_document", {
      slug: "deploy-runbook",
      collection: "Ops Infra",
    });
    expect(exact.isError).toBeFalsy();
    expect(knowledgeCores.moveDocumentFor.mock.calls[0]?.[1]).toMatchObject({
      collectionId: OTHER_COLLECTION_ID,
    });
  });

  it("does not slug-match input that has no letters or digits", async () => {
    knowledgeReads.loadCollections.mockResolvedValue([
      { id: COLLECTION_ID, name: "!!!" },
    ]);
    const result = await call("move_document", {
      slug: "deploy-runbook",
      collection: "🚀",
    });
    expect(textOf(result)).toMatch(/^unknownCollection: /);
    expect(knowledgeCores.moveDocumentFor).not.toHaveBeenCalled();
  });

  it("lists the tools by role, with the scope sentence and write annotations", async () => {
    const names = ["create_document", "update_document", "move_document"];
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      for (const name of names) {
        const tool = tools.find((t) => t.name === name);
        expect(tool?.description).toMatch(/ Needs scope `knowledge:write`\.$/);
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
    // A role that only reads the knowledge base is not offered them.
    state.scope = scopeAs("staff");
    const staff = await connect();
    try {
      const listed = (await staff.listTools()).tools.map((t) => t.name);
      for (const name of names) expect(listed).not.toContain(name);
    } finally {
      await staff.close();
    }
  });

  it("asks for the knowledge:write scope instead of running the call", async () => {
    await expect(
      call(
        "create_document",
        { title: "x", content: "", collection: "Runbooks" },
        "read"
      )
    ).rejects.toThrow();
    expect(knowledgeCores.createDocumentFor).not.toHaveBeenCalled();
  });
});
