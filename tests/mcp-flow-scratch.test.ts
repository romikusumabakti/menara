import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "@/lib/db/schema";

// The whole MCP path against a real Postgres, the real better-auth instance
// (lib/auth.ts: jwt + mcp + cimd) and the real app: an agent registers by
// its client metadata document, a signed-in user approves part of what it
// asks for, the agent redeems the code with PKCE, lists and calls tools,
// rotates its refresh token, and loses everything once the grant is revoked.
// It also covers the write tools against real rows: the step-up from a
// read-only grant to databases:write, exact document edits (version race, the
// refusal on documents whose view hides text), collection resolution and bulk issue updates.
// Same setup as issue-writes-scratch.test.ts: the local menara-postgres
// container, a scratch database migrated with `menara migrate` and dropped
// afterwards. Only the CIMD transport (no network), the job queue, Valkey
// (REDIS_URL empty: the quota fails open) and Entra's token endpoint (for the
// Microsoft sign-in resume) are stand-ins.
//
//   MCP_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/mcp-flow-scratch.test.ts
const enabled = process.env.MCP_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "mcp_flow_scratch";

const CLIENT_ID = "https://client.example/cimd.json";
const CLIENT_NAME = "Acme Agent";
const CIMD_DOCUMENT = {
  client_id: CLIENT_ID,
  client_name: CLIENT_NAME,
  client_uri: "https://client.example",
  redirect_uris: ["http://127.0.0.1/callback"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};

vi.mock("@/lib/mcp/cimd-fetch", () => ({
  fetchClientMetadataSafely: vi.fn(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== CLIENT_ID) return new Response("not found", { status: 404 });
    return Response.json(CIMD_DOCUMENT);
  }),
}));
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  enqueue: async () => {},
}));

function psql(db: string, args: string[]) {
  return execFileSync(
    "podman",
    [
      "exec",
      CONTAINER,
      "psql",
      "-U",
      "postgres",
      "-d",
      db,
      "-q",
      "-v",
      "ON_ERROR_STOP=1",
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
}

const ADMIN = "00000000-0000-7000-8000-00000000f001";
const MS_TENANT = "00000000-0000-4000-8000-00000000aaaa";
const MS_OID = "00000000-0000-4000-8000-00000000bbbb";
const EMAIL = "admin@example.com";
const PASSWORD = "correct horse battery";
// The document lists the port-less loopback redirect; any port is accepted.
const REDIRECT_URI = "http://127.0.0.1:8976/callback";

type Tokens = {
  access_token: string;
  refresh_token?: string;
  scope: string;
  token_type: string;
};

describe.skipIf(!enabled)("MCP OAuth flow on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  let app: typeof import("@/server/app")["app"];
  let config: typeof import("@/lib/mcp/config");
  let grants: typeof import("@/lib/mcp/grants");
  let base = "";
  let host = "";

  beforeAll(async () => {
    const password = encodeURIComponent(
      execFileSync("podman", [
        "exec",
        CONTAINER,
        "printenv",
        "POSTGRES_PASSWORD",
      ])
        .toString()
        .trim()
    );
    const url = `postgres://postgres:${password}@127.0.0.1:5432/${DB_NAME}`;
    psql("postgres", [
      "-c",
      `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`,
      "-c",
      `CREATE DATABASE ${DB_NAME}`,
    ]);
    const result = spawnSync("bun", ["scripts/cli.ts", "migrate"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        DATABASE_URL: url,
      },
    });
    if (result.status !== 0)
      throw new Error(`migrate failed: ${result.stderr}`);
    previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url;
    // No Valkey: the MCP quota fails open.
    vi.stubEnv("REDIS_URL", "");
    // Microsoft sign-in on, against a stubbed Entra token endpoint (below).
    vi.stubEnv("MICROSOFT_CLIENT_ID", "acme-client");
    vi.stubEnv("MICROSOFT_CLIENT_SECRET", "acme-secret");
    vi.stubEnv("MICROSOFT_TENANT_ID", MS_TENANT);
    client = postgres(url, {
      max: 1,
      onnotice: () => {},
      connection: { TimeZone: "UTC" },
    });
    d = drizzle({ client });

    const { hashPassword } = await import("better-auth/crypto");
    await d.insert(schema.users).values({
      id: ADMIN,
      name: "Admin",
      email: EMAIL,
      emailVerified: true,
      role: "admin",
    });
    await d.insert(schema.accounts).values({
      id: "00000000-0000-7000-8000-00000000f002",
      userId: ADMIN,
      accountId: ADMIN,
      providerId: "credential",
      password: await hashPassword(PASSWORD),
    });
    const [project] = await d
      .insert(schema.projects)
      .values({ name: "Acme", key: "ACME" })
      .returning({ id: schema.projects.id });
    await seedFixtures(project?.id ?? "");
    await d
      .update(schema.instanceSettings)
      .set({ mcpEnabled: true })
      .where(eq(schema.instanceSettings.id, 1));

    ({ app } = await import("@/server/app"));
    config = await import("@/lib/mcp/config");
    grants = await import("@/lib/mcp/grants");
    config.invalidateMcpEnabled();
    base = new URL(config.MCP_RESOURCE).origin;
    host = new URL(config.MCP_RESOURCE).host;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  const ids = { docs: "", docsTwin: "", longDoc: "", secretDoc: "" };

  /** An environment with a database, two same-named collections, documents and issues. */
  async function seedFixtures(projectId: string) {
    const [server] = await d
      .insert(schema.servers)
      .values({
        name: "acme server",
        host: "192.0.2.10",
        username: "deploy",
        password: "unused",
        placement: "open",
      })
      .returning({ id: schema.servers.id });
    const [env] = await d
      .insert(schema.environments)
      .values({
        projectId,
        name: "Acme QA",
        slug: "qa",
        kind: "dev",
      })
      .returning({ id: schema.environments.id });
    await d.insert(schema.environmentServices).values({
      environmentId: env?.id ?? "",
      role: "db",
      serverId: server?.id ?? "",
      serviceType: "docker",
      serviceName: "acme-qa-postgres",
      dbType: "postgres",
      dbKind: "container",
      dbName: "acme_qa",
      dbBackupPath: "/backups",
    });
    const collections = await d
      .insert(schema.knowledgeCollections)
      .values([
        { name: "Runbooks", rank: "a0" },
        { name: "Runbooks", rank: "a1" },
      ])
      .returning({ id: schema.knowledgeCollections.id });
    ids.docs = collections[0]?.id ?? "";
    ids.docsTwin = collections[1]?.id ?? "";
    const published = new Date();
    const documents = await d
      .insert(schema.knowledgeDocuments)
      .values([
        {
          collectionId: ids.docs,
          title: "Restart guide",
          slug: "restart-guide",
          content: "Restart the backend first, then the worker.",
          contentText: "Restart the backend first, then the worker.",
          rank: "a0",
          publishedAt: published,
        },
        {
          collectionId: ids.docs,
          title: "Huge log",
          slug: "huge-log",
          content: `start marker\n${"x".repeat(70_000)}`,
          rank: "a1",
          publishedAt: published,
        },
        {
          collectionId: ids.docs,
          title: "Database login",
          slug: "database-login",
          content: "Intro.\npassword=Hunter2Xyz9\nOutro.",
          rank: "a2",
          publishedAt: published,
        },
      ])
      .returning({ id: schema.knowledgeDocuments.id });
    ids.longDoc = documents[1]?.id ?? "";
    ids.secretDoc = documents[2]?.id ?? "";
    await d.insert(schema.issues).values([
      { projectId, number: 1, title: "First bulk issue" },
      { projectId, number: 2, title: "Second bulk issue" },
    ]);
  }

  async function signIn(): Promise<string> {
    const res = await app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    expect(res.status).toBe(200);
    return res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  }

  /**
   * Authorize with PKCE (S256) and the MCP resource, approving `granted` of
   * `requested` when the consent page is shown. Returns the code and verifier.
   */
  async function authorize(cookie: string, requested: string, granted: string) {
    const verifier = randomBytes(32).toString("base64url");
    const state = randomBytes(8).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      scope: requested,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: config.MCP_RESOURCE,
    });
    const res = await app.request(`/api/auth/oauth2/authorize?${query}`, {
      headers: { Cookie: cookie },
    });
    expect(res.status).toBe(302);
    let callback = new URL(res.headers.get("location") ?? "", base);
    if (callback.origin === base) {
      expect(callback.pathname).toBe("/oauth/consent");
      const consent = await app.request("/api/auth/oauth2/consent", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: base,
          Cookie: cookie,
        },
        body: JSON.stringify({
          accept: true,
          scope: granted,
          oauth_query: callback.search.slice(1),
        }),
      });
      expect(consent.status).toBe(200);
      callback = new URL(((await consent.json()) as { url: string }).url);
    }
    expect(`${callback.origin}${callback.pathname}`).toBe(REDIRECT_URI);
    expect(callback.searchParams.get("state")).toBe(state);
    const code = callback.searchParams.get("code") ?? "";
    expect(code).not.toBe("");
    return { code, verifier };
  }

  const tokenRequest = (params: Record<string, string>) =>
    app.request("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        resource: config.MCP_RESOURCE,
        ...params,
      }).toString(),
    });

  async function redeem(code: string, verifier: string): Promise<Tokens> {
    const res = await tokenRequest({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    });
    expect(res.status).toBe(200);
    return (await res.json()) as Tokens;
  }

  const refresh = (refreshToken: string) =>
    tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });

  async function refusedRefresh(refreshToken: string) {
    const res = await refresh(refreshToken);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error?: string }).error).toBe(
      "invalid_grant"
    );
  }

  /** The SDK client (2026-07-28), talking to the app in process. */
  async function connect(bearer: string): Promise<Client> {
    const transport = new StreamableHTTPClientTransport(
      new URL(config.MCP_RESOURCE),
      {
        fetch: async (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set("host", host);
          headers.set("authorization", `Bearer ${bearer}`);
          return app.request(String(input), { ...init, headers });
        },
      }
    );
    const mcp = new Client(
      { name: "acme-agent", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );
    await mcp.connect(transport);
    return mcp;
  }

  async function toolNames(bearer: string): Promise<string[]> {
    const mcp = await connect(bearer);
    try {
      return (await mcp.listTools()).tools.map((t) => t.name);
    } finally {
      await mcp.close();
    }
  }

  /** A hand-written 2026-07-28 tools/call, as an agent sends it. */
  const rawCall = (bearer: string, name: string, args: unknown) =>
    app.request(config.MCP_RESOURCE, {
      method: "POST",
      headers: {
        host,
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "acme-agent",
              version: "1",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });

  const refreshRows = () =>
    d
      .select()
      .from(schema.oauthRefreshTokens)
      .where(
        and(
          eq(schema.oauthRefreshTokens.userId, ADMIN),
          eq(schema.oauthRefreshTokens.clientId, CLIENT_ID)
        )
      );

  it("completes authorize → consent → token → tools/list → tools/call → refresh → revoke", async () => {
    const cookie = await signIn();

    // 1–3. PKCE + resource; the user approves read and issues:write only.
    const { code, verifier } = await authorize(
      cookie,
      "offline_access read issues:write deploys:write",
      "offline_access read issues:write"
    );
    const [registered] = await d
      .select()
      .from(schema.oauthClients)
      .where(eq(schema.oauthClients.clientId, CLIENT_ID));
    expect(registered?.name).toBe(CLIENT_NAME);
    const [consent] = await d
      .select()
      .from(schema.oauthConsents)
      .where(eq(schema.oauthConsents.clientId, CLIENT_ID));
    expect(consent?.scopes).toEqual(["offline_access", "read", "issues:write"]);

    const first = await redeem(code, verifier);
    expect(first.token_type).toBe("Bearer");
    expect(first.scope.split(" ").sort()).toEqual([
      "issues:write",
      "offline_access",
      "read",
    ]);
    expect(first.refresh_token).toBeTruthy();

    // 4. The role decides the tools; a call outside the granted scopes gets
    // the step-up challenge, asking for the token's scopes plus the missing one.
    const names = await toolNames(first.access_token);
    expect(names).toContain("list_issues");
    expect(names).toContain("create_issue");
    expect(names).toContain("deploy");
    expect(names).toContain("rollback");
    const stepUp = await rawCall(first.access_token, "deploy", {});
    expect(stepUp.status).toBe(403);
    const challenge = stepUp.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain('error="insufficient_scope"');
    const asked = /scope="([^"]*)"/.exec(challenge)?.[1]?.split(" ") ?? [];
    expect(asked.sort()).toEqual([
      "deploys:write",
      "issues:write",
      "offline_access",
      "read",
    ]);

    // 5. A write through MCP names the client in its activity row.
    const mcp = await connect(first.access_token);
    try {
      const created = await mcp.callTool({
        name: "create_issue",
        arguments: { projectKey: "ACME", title: "Agent-filed issue" },
      });
      expect(created.isError ?? false).toBe(false);
    } finally {
      await mcp.close();
    }
    const [issue] = await d
      .select()
      .from(schema.issues)
      .where(eq(schema.issues.title, "Agent-filed issue"));
    expect(issue?.createdById).toBe(ADMIN);
    const rows = await d
      .select()
      .from(schema.activityLog)
      .where(eq(schema.activityLog.entityId, issue?.id ?? ""));
    expect(rows.map((r) => [r.action, r.actorId])).toEqual([
      ["issue.created", ADMIN],
    ]);
    expect(rows[0]?.data).toMatchObject({
      viaClient: CLIENT_NAME,
      viaClientId: CLIENT_ID,
    });

    // 6. Refresh rotates: a new pair, and the old refresh token is spent.
    const rotated = await refresh(first.refresh_token ?? "");
    expect(rotated.status).toBe(200);
    const second = (await rotated.json()) as Tokens;
    expect(second.refresh_token).toBeTruthy();
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(await toolNames(second.access_token)).toContain("create_issue");
    // Replaying the rotated token fails, and (reuse interval 0) revokes the
    // whole family: the token it was rotated into is dead too.
    await refusedRefresh(first.refresh_token ?? "");
    await refusedRefresh(second.refresh_token ?? "");

    // The consent stands, so a new authorize skips the consent page.
    const fresh = await authorize(
      cookie,
      "offline_access read issues:write",
      "offline_access read issues:write"
    );
    const third = await redeem(fresh.code, fresh.verifier);
    expect(third.refresh_token).toBeTruthy();
    expect(await toolNames(third.access_token)).toContain("list_issues");
    const live = (await refreshRows()).filter((r) => r.revoked === null);
    expect(live).toHaveLength(1);

    // 7. Revoke: the still-valid JWT and the unspent refresh token both stop.
    await grants.revokeGrant(ADMIN, ADMIN, CLIENT_ID);
    const denied = await rawCall(third.access_token, "list_issues", {});
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toContain("invalid_token");
    // Revocation marks the refresh tokens revoked (a replay of one then
    // deletes the whole family, so look before replaying).
    const revokedRows = await refreshRows();
    expect(revokedRows.length).toBeGreaterThan(0);
    expect(revokedRows.every((r) => r.revoked !== null)).toBe(true);
    await refusedRefresh(third.refresh_token ?? "");

    // 8. Approving the agent again makes a new grant; the JWT of the revoked
    // one stays dead. The approval is stored at second precision, so step
    // past the second the old token was issued in.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const again = await authorize(
      cookie,
      "offline_access read",
      "offline_access read"
    );
    const fourth = await redeem(again.code, again.verifier);
    const stale = await rawCall(third.access_token, "list_issues", {});
    expect(stale.status).toBe(401);
    expect(stale.headers.get("www-authenticate")).toContain("invalid_token");
    expect(await toolNames(fourth.access_token)).toContain("list_issues");
  });

  /** The tool result's text: parsed JSON on success, `{ text }` for a refusal. */
  const payload = (result: { content?: unknown }): Record<string, unknown> => {
    const text =
      (result.content as { text: string }[] | undefined)?.[0]?.text ?? "";
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { text };
    }
  };

  /** Calls a tool as the agent and returns the refusal code, or null on success. */
  async function callTool(
    mcp: Client,
    name: string,
    args: Record<string, unknown>
  ) {
    const result = await mcp.callTool({ name, arguments: args });
    return { result, body: payload(result) };
  }

  it("steps up from a read-only grant to databases:write for create_backup", async () => {
    const cookie = await signIn();
    // Start from no grant so the first approval is read-only.
    await grants.revokeGrant(ADMIN, ADMIN, CLIENT_ID);
    await new Promise((resolve) => setTimeout(resolve, 1100));

    const first = await authorize(
      cookie,
      "offline_access read",
      "offline_access read"
    );
    const readOnly = await redeem(first.code, first.verifier);
    // The role lists the tool, but the grant lacks its scope: 403 challenge.
    expect(await toolNames(readOnly.access_token)).toContain("create_backup");
    const args = { project: "ACME", environment: "qa" };
    const denied = await rawCall(readOnly.access_token, "create_backup", args);
    expect(denied.status).toBe(403);
    const challenge = denied.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain('error="insufficient_scope"');
    const asked = /scope="([^"]*)"/.exec(challenge)?.[1]?.split(" ") ?? [];
    expect(asked.sort()).toEqual(["databases:write", "offline_access", "read"]);
    expect(
      await d
        .select()
        .from(schema.activityLog)
        .where(eq(schema.activityLog.action, "database.backupRequested"))
    ).toHaveLength(0);

    // The client re-authorizes with the asked scopes; the consent page shows
    // (the new scope is beyond the stored consent) and the user approves.
    const approved = asked.join(" ");
    const stepped = await authorize(cookie, approved, approved);
    const widened = await redeem(stepped.code, stepped.verifier);
    expect(widened.scope.split(" ").sort()).toEqual(asked.sort());

    const mcp = await connect(widened.access_token);
    try {
      const { result } = await callTool(mcp, "create_backup", args);
      expect(result.isError ?? false).toBe(false);
    } finally {
      await mcp.close();
    }
    const [row] = await d
      .select()
      .from(schema.activityLog)
      .where(eq(schema.activityLog.action, "database.backupRequested"));
    expect(row?.actorId).toBe(ADMIN);
    expect(row?.data).toMatchObject({
      viaClient: CLIENT_NAME,
      viaClientId: CLIENT_ID,
      database: "acme_qa",
    });
  });

  describe("write tools on stored rows", () => {
    let mcp: Client;
    const ALL =
      "offline_access read issues:write knowledge:write deploys:write databases:write";

    beforeAll(async () => {
      const cookie = await signIn();
      const { code, verifier } = await authorize(cookie, ALL, ALL);
      mcp = await connect((await redeem(code, verifier)).access_token);
    });
    afterAll(async () => {
      await mcp?.close();
      // Leave no standing consent behind for the tests that follow.
      await grants.revokeGrant(ADMIN, ADMIN, CLIENT_ID);
    });

    const stored = async (id: string) => {
      const [row] = await d
        .select()
        .from(schema.knowledgeDocuments)
        .where(eq(schema.knowledgeDocuments.id, id));
      return row;
    };

    it("edits a stored document by exact replacement and bumps its version", async () => {
      const { result, body } = await callTool(mcp, "update_document", {
        slug: "restart-guide",
        version: 0,
        edits: [{ oldText: "the worker", newText: "the queue worker" }],
      });
      expect(result.isError ?? false).toBe(false);
      expect(body.version).toBe(1);
      const row = await d
        .select()
        .from(schema.knowledgeDocuments)
        .where(eq(schema.knowledgeDocuments.slug, "restart-guide"));
      expect(row[0]?.content).toBe(
        "Restart the backend first, then the queue worker."
      );
      expect(row[0]?.updatedById).toBe(ADMIN);
    });

    it("refuses a write that lost a race with another save (versionConflict)", async () => {
      const [before] = await d
        .select()
        .from(schema.knowledgeDocuments)
        .where(eq(schema.knowledgeDocuments.slug, "restart-guide"));
      const version = before?.version ?? 0;
      // A second connection holds the row lock. The tool reads the old
      // version (a plain select is not blocked) and its UPDATE waits on the
      // lock: poll until a backend is waiting, which proves the call reached
      // the write with the old version. Then the lock holder saves a newer
      // version with its own content and commits.
      const url = process.env.DATABASE_URL ?? "";
      const other = postgres(url, { max: 1, onnotice: () => {} });
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const competing = other.begin(async (trx) => {
        await trx`select id from knowledge_documents where slug = 'restart-guide' for update`;
        locked();
        await gate;
        await trx`update knowledge_documents set version = version + 1, content = 'Written by the concurrent saver.' where slug = 'restart-guide'`;
      });
      await held;
      const call = callTool(mcp, "update_document", {
        slug: "restart-guide",
        version,
        edits: [{ oldText: "backend", newText: "API" }],
      });
      const deadline = Date.now() + 10_000;
      for (;;) {
        const waiting = await client`
          select 1 from pg_stat_activity
          where datname = ${DB_NAME} and wait_event_type = 'Lock'
            and pid <> pg_backend_pid()`;
        if (waiting.length > 0) break;
        if (Date.now() > deadline) {
          release();
          await competing;
          await other.end();
          throw new Error("the tool call never waited on the row lock");
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      release();
      await competing;
      await other.end();
      const { result, body } = await call;
      expect(result.isError).toBe(true);
      expect(JSON.stringify(body)).toContain("versionConflict");
      const [after] = await d
        .select()
        .from(schema.knowledgeDocuments)
        .where(eq(schema.knowledgeDocuments.slug, "restart-guide"));
      expect(after?.version).toBe(version + 1);
      expect(after?.content).toBe("Written by the concurrent saver.");
      expect(before?.content).not.toBe(after?.content);
    });

    it("refuses text edits on a stored document longer than the agent view", async () => {
      const before = await stored(ids.longDoc);
      const { result, body } = await callTool(mcp, "update_document", {
        slug: "huge-log",
        version: before?.version ?? 0,
        edits: [{ oldText: "start marker", newText: "begin marker" }],
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(body)).toContain("documentHasHiddenText");
      const after = await stored(ids.longDoc);
      expect(after?.content).toBe(before?.content);
      expect(after?.version).toBe(before?.version);
    });

    it("refuses text edits that could unmask a redacted line, but renames", async () => {
      const before = await stored(ids.secretDoc);
      const { result, body } = await callTool(mcp, "update_document", {
        slug: "database-login",
        version: before?.version ?? 0,
        edits: [{ oldText: "password=", newText: "pw note " }],
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(body)).toContain("documentHasHiddenText");
      const after = await stored(ids.secretDoc);
      expect(after?.content).toBe(before?.content);
      expect(after?.version).toBe(before?.version);

      const renamed = await callTool(mcp, "update_document", {
        slug: "database-login",
        version: before?.version ?? 0,
        title: "Database sign-in",
      });
      expect(renamed.result.isError).toBeFalsy();
      const final = await stored(ids.secretDoc);
      expect(final?.title).toBe("Database sign-in");
      expect(final?.content).toBe(before?.content);
    });

    it("refuses two collections named alike, then resolves the retry by id", async () => {
      const { result, body } = await callTool(mcp, "create_document", {
        title: "Failover steps",
        content: "Promote the replica.",
        collection: "runbooks",
      });
      expect(result.isError).toBe(true);
      const text = JSON.stringify(body);
      expect(text).toContain("ambiguousCollection");
      expect(text).toContain(ids.docs);
      expect(text).toContain(ids.docsTwin);

      const retry = await callTool(mcp, "create_document", {
        title: "Failover steps",
        content: "Promote the replica.",
        collection: ids.docsTwin,
      });
      expect(retry.result.isError ?? false).toBe(false);
      const [doc] = await d
        .select()
        .from(schema.knowledgeDocuments)
        .where(eq(schema.knowledgeDocuments.title, "Failover steps"));
      expect(doc?.collectionId).toBe(ids.docsTwin);
      expect(doc?.createdById).toBe(ADMIN);
    });

    it("waits for the person's approval on a demo environment, then runs the repeated call once", async () => {
      const qa = eq(schema.environments.slug, "qa");
      await d.update(schema.environments).set({ kind: "demo" }).where(qa);
      const backups = async () =>
        d
          .select()
          .from(schema.activityLog)
          .where(eq(schema.activityLog.action, "database.backupRequested"));
      try {
        const before = (await backups()).length;
        const args = { project: "ACME", environment: "qa" };
        // This client declares no URL elicitation: the answer is text.
        const asked = await mcp.callTool({
          name: "create_backup",
          arguments: args,
        });
        expect(asked.isError).toBe(true);
        type Asked = { params: { approvalId: string; url: string } };
        const { approvalId, url } = (asked.structuredContent as Asked).params;
        expect(url).toBe(`${base}/approvals/${approvalId}`);
        expect(payload(asked).text).toContain(
          "call this tool again with the same arguments"
        );
        expect(await backups()).toHaveLength(before);

        const { decideApproval } = await import("@/lib/approvals/decide");
        await decideApproval(
          {
            user: { id: ADMIN },
            session: { impersonatedBy: null },
          } as unknown as Parameters<typeof decideApproval>[0],
          approvalId,
          "approve"
        );
        const ran = await mcp.callTool({
          name: "create_backup",
          arguments: args,
        });
        expect(ran.isError ?? false).toBe(false);
        const rows = await backups();
        expect(rows).toHaveLength(before + 1);
        expect(rows.at(-1)?.data).toMatchObject({
          viaClientId: CLIENT_ID,
          approvalId,
        });
        // The approval was spent: the same call asks anew.
        const again = await mcp.callTool({
          name: "create_backup",
          arguments: args,
        });
        expect(again.structuredContent).toMatchObject({
          code: "approvalRequired",
        });
        expect((again.structuredContent as Asked).params.approvalId).not.toBe(
          approvalId
        );
      } finally {
        await d.update(schema.environments).set({ kind: "dev" }).where(qa);
      }
    });

    it("resolves real issue keys in a visible project for bulk_update_issues", async () => {
      const { result, body } = await callTool(mcp, "bulk_update_issues", {
        keys: ["ACME-1", "acme-2"],
        status: "resolved",
      });
      expect(result.isError ?? false).toBe(false);
      expect(body.updated).toBe(2);
      const rows = await d
        .select()
        .from(schema.issues)
        .where(eq(schema.issues.projectId, (await projectId()) ?? ""));
      expect(
        rows.filter((r) => r.title.endsWith("bulk issue")).map((r) => r.status)
      ).toEqual(["resolved", "resolved"]);

      // All or nothing: an unknown key refuses the whole call.
      const refused = await callTool(mcp, "bulk_update_issues", {
        keys: ["ACME-1", "ACME-999"],
        status: "closed",
      });
      expect(refused.result.isError).toBe(true);
      const [first] = await d
        .select()
        .from(schema.issues)
        .where(eq(schema.issues.title, "First bulk issue"));
      expect(first?.status).toBe("resolved");
    });
  });

  async function projectId() {
    const [p] = await d
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(eq(schema.projects.key, "ACME"));
    return p?.id;
  }

  it("resumes the authorization after a Microsoft sign-in", async () => {
    // Entra's token endpoint answers with an (unverified, as in the code
    // flow) ID token for the existing user; any other request fails.
    const realFetch = globalThis.fetch;
    const idToken = [
      { alg: "none", typ: "JWT" },
      {
        oid: MS_OID,
        tid: MS_TENANT,
        sub: MS_OID,
        email: EMAIL,
        name: "Admin",
        aud: "acme-client",
      },
    ]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .concat("")
      .join(".");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith(`https://login.microsoftonline.com/${MS_TENANT}/`)) {
        return Response.json({
          access_token: "ms-access",
          id_token: idToken,
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      if (url.startsWith("https://")) {
        return new Response("not found", { status: 404 });
      }
      return realFetch(input, init);
    });

    // Signed out: the authorize URL sends the browser to the sign-in page
    // with the signed query. The scopes go beyond the standing grant, so
    // the consent page must follow.
    const query = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      scope: "offline_access read issues:write",
      state: "ms-state",
      code_challenge: createHash("sha256")
        .update("v".repeat(43))
        .digest("base64url"),
      code_challenge_method: "S256",
      resource: config.MCP_RESOURCE,
    });
    const start = await app.request(`/api/auth/oauth2/authorize?${query}`);
    expect(start.status).toBe(302);
    const signInUrl = new URL(start.headers.get("location") ?? "", base);
    expect(signInUrl.pathname).toBe("/sign-in");

    // The sign-in form's call, as the oauth-provider client plugin sends it
    // from that page: the signed query rides along as `oauth_query`.
    const social = await app.request("/api/auth/sign-in/social", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({
        provider: "microsoft",
        callbackURL: "/en",
        errorCallbackURL: "/en/sign-in",
        oauth_query: signInUrl.search.slice(1),
      }),
    });
    expect(social.status).toBe(200);
    const { url } = (await social.json()) as { url: string };
    const entra = new URL(url);
    expect(entra.host).toBe("login.microsoftonline.com");
    const stateCookie = social.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");

    // Entra sends the browser back to the callback; better-auth signs the
    // user in and, instead of the callbackURL, goes on with the authorize
    // request: the consent page.
    const callback = await app.request(
      `/api/auth/callback/microsoft?code=ms-code&state=${encodeURIComponent(
        entra.searchParams.get("state") ?? ""
      )}`,
      {
        headers: {
          Cookie: stateCookie,
          "sec-fetch-mode": "navigate",
          accept: "text/html",
        },
      }
    );
    expect(callback.status).toBe(302);
    const next = new URL(callback.headers.get("location") ?? "", base);
    expect(next.pathname).toBe("/oauth/consent");
    expect(next.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(next.searchParams.get("sig")).toBeTruthy();
  });
});
