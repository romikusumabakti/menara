import { readFileSync } from "node:fs";
import {
  Client,
  type ElicitRequestURLParams,
  ProtocolError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { type CryptoKey, exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type { ActionPermission } from "@/lib/actions/types";
import { MCP_RESOURCE } from "@/lib/mcp/config";
import {
  canOrgAccess,
  canProject,
  holdsEngineerAnywhere,
  type OrgPermissions,
  type ProjectPermissions,
  type ProjectRole,
  projectRoleForOrgRole,
  requiresStrongSignIn,
  SETUP_PERMISSIONS,
} from "@/lib/permissions";

// The MCP tools generated from the action registry (lib/mcp/action-tools),
// through /api/mcp with the in-process SDK client: the listing by role, every
// call through the agent runner, and a call that needs the person's approval
// answered per client kind — a 2026-07-28 client with URL elicitation (an
// input-required result, then the retry runs it), a 2025-11-25 client (the
// -32042 error) and a client without URL elicitation (a tool error with the
// URL). The approval store is an in-memory fake with the real store's answers
// (tests/approvals-scratch covers its SQL); the deploy core is a spy.

const RESOURCE = MCP_RESOURCE;
const HOST = new URL(RESOURCE).host;
const ORIGIN = new URL(RESOURCE).origin;
const ISSUER = `${RESOURCE.replace(/\/api\/mcp$/, "")}/api/auth`;
const CLIENT_ID = "https://agent.example.com/oauth/client.json";
const USER_ID = "01900000-0000-7000-8000-0000000000a1";
const ACME_ID = "01900000-0000-7000-8000-000000000001";
const ENV_ID = "01900000-0000-7000-8000-000000001001";
const TARGET_ID = "01900000-0000-7000-8000-000000002001";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  jwks: { keys: [] as unknown[] },
  grantScopes: [] as string[],
  scope: null as AccessScope | null,
  tables: new Map<unknown, Row[]>(),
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
          clientName: "Acme Agent",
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
  return {
    ...actual,
    loadAssistantViewer: vi.fn(async () =>
      actual.buildAssistantViewer(state.scope as AccessScope)
    ),
    loadProjectEntries: vi.fn(async () => [
      {
        id: ACME_ID,
        key: "ACME",
        name: "ACME",
        group: null,
        description: null,
      },
    ]),
  };
});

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

const deploys = vi.hoisted(() => ({ deployTagFor: vi.fn() }));
vi.mock("@/server/services/deploys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/deploys")>()),
  deployTagFor: deploys.deployTagFor,
}));

// The approval store: one row per binding, as the real store keeps them.
type Approval = {
  id: string;
  binding: string;
  status: "pending" | "approved" | "denied" | "consumed";
};
const approvals = vi.hoisted(() => ({ rows: [] as Approval[], next: 1 }));
vi.mock("@/lib/approvals/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/approvals/store")>();
  const key = (b: {
    userId: string;
    channel: string;
    bindingKey: string;
    actionId: string;
    inputHash: string;
  }) => [b.userId, b.channel, b.bindingKey, b.actionId, b.inputHash].join("|");
  return {
    ...actual,
    consumeApproval: vi.fn(async (b: Parameters<typeof key>[0]) => {
      const mine = approvals.rows.filter((row) => row.binding === key(b));
      const approved = mine.find((row) => row.status === "approved");
      if (approved) {
        approved.status = "consumed";
        return { status: "consumed", id: approved.id };
      }
      const latest = mine.at(-1);
      if (!latest || latest.status === "consumed") return { status: "none" };
      return { status: latest.status, id: latest.id };
    }),
    requestApproval: vi.fn(
      async (input: {
        scope: AccessScope;
        via: { channel: string; clientId?: string };
        action: { id: string };
        inputHash: string;
      }) => {
        const binding = key({
          userId: input.scope.userId,
          channel: input.via.channel,
          bindingKey: input.via.clientId ?? "",
          actionId: input.action.id,
          inputHash: input.inputHash,
        });
        const open = approvals.rows.find(
          (row) => row.binding === binding && row.status === "pending"
        );
        const id = open?.id ?? `approval-${approvals.next++}`;
        if (!open) approvals.rows.push({ id, binding, status: "pending" });
        return {
          id,
          url: actual.approvalUrl(id),
          expiresAt: new Date("2026-12-07T10:10:00Z"),
          reused: open !== undefined,
        };
      }
    ),
  };
});

const schema = await import("@/lib/db/schema");
const { createBaseApp } = await import("@/server/app");
const { mcpRouter } = await import("@/server/routes/mcp");
const { invalidateMcpEnabled } = await import("@/lib/mcp/config");
const { resetGrantUsageThrottle } = await import("@/lib/mcp/gate");
const { setRateLimitConnectionForTests } = await import("@/lib/mcp/rate-limit");
const { autoToolCatalog } = await import("@/lib/assistant/tool-defs");
const { buildAssistantViewer } = await import("@/lib/assistant/viewer");

const app = createBaseApp().route("/api/mcp", mcpRouter);

let signingKey: CryptoKey;
const KID = "test-key";

beforeAll(async () => {
  const pair = await generateKeyPair("ES256");
  signingKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  state.jwks = { keys: [{ ...jwk, kid: KID, alg: "ES256", use: "sig" }] };
});

function scopeAs(
  orgRole: "engineer" | "qa" | "admin",
  projectRole: "engineer" | "qa" = orgRole === "qa" ? "qa" : "engineer"
): AccessScope {
  return {
    userId: USER_ID,
    orgRole,
    projectRoles: { [ACME_ID]: projectRole },
    seesAllProjects: orgRole === "admin",
  };
}

const ALL_SCOPES = "read issues:write deploys:write";

function useEnvironment(kind: string | null) {
  state.tables.set(schema.environments, [
    { id: ENV_ID, projectId: ACME_ID, slug: "web", kind },
  ]);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("REDIS_URL", "");
  setRateLimitConnectionForTests(undefined);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  state.scope = scopeAs("engineer");
  state.grantScopes = ALL_SCOPES.split(" ");
  state.tables = new Map<unknown, Row[]>([
    [schema.deployTargets, [{ id: TARGET_ID, componentKey: "acme-api" }]],
  ]);
  useEnvironment("dev");
  approvals.rows = [];
  approvals.next = 1;
  invalidateMcpEnabled();
  resetGrantUsageThrottle();
  deploys.deployTagFor.mockResolvedValue({ deployId: "deploy-1" });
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

type Kind = "modern-url" | "modern-plain" | "legacy-url";

/**
 * The SDK client of `kind`. A URL-elicitation client hands each elicitation
 * to `onElicit` (the person, opening the page) and answers what it returns.
 */
async function connect(
  kind: Kind,
  onElicit: (
    params: ElicitRequestURLParams
  ) => Promise<"accept" | "decline"> = async () => "accept",
  scope = ALL_SCOPES
): Promise<Client> {
  const bearer = await token(scope);
  const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), {
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("host", HOST);
      headers.set("authorization", `Bearer ${bearer}`);
      return app.request(String(input), { ...init, headers });
    },
  });
  const withUrl = kind !== "modern-plain";
  const client = new Client(
    { name: "acme-test-agent", version: "1.0.0" },
    {
      capabilities: withUrl ? { elicitation: { url: {} } } : {},
      ...(kind !== "legacy-url" && {
        versionNegotiation: { mode: { pin: "2026-07-28" } },
      }),
    }
  );
  if (withUrl) {
    client.setRequestHandler("elicitation/create", async (request) => ({
      action: await onElicit(request.params as ElicitRequestURLParams),
    }));
  }
  await client.connect(transport);
  return client;
}

const DEPLOY = {
  name: "deploy",
  arguments: {
    projectKey: "ACME",
    environmentSlug: "web",
    component: "acme-api",
    tag: "origin-acme-development-abc1234",
  },
};

/** What the person does on the approval page: approve the open approval. */
function approveOpen(): string {
  const open = approvals.rows.find((row) => row.status === "pending");
  if (!open) throw new Error("no open approval");
  open.status = "approved";
  return open.id;
}

const textOf = (result: { content?: unknown }) =>
  (result.content as { type: string; text: string }[])[0]?.text ?? "";

const deployVia = (approvalId?: string) => ({
  channel: "mcp",
  client: "Acme Agent",
  clientId: CLIENT_ID,
  ...(approvalId && {
    approvalId,
    // The proof of the call it was consumed for (lib/approvals/consumed).
    approvalProof: {
      actionId: "deploy.run",
      inputHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    },
  }),
});

// What MCP listed before the registry (lib/mcp at f0512de3): the
// Assistant's automatic read catalog for the viewer, get_run, and each
// write tool whose statement the role holds in a visible project (or on the
// org, outside the strong-only statements).
const PREVIOUS_WRITES: Record<string, ActionPermission> = {
  create_issue: { project: { issue: ["write"] } },
  update_issue: { project: { issue: ["write"] } },
  add_issue_comment: { project: { issue: ["write"] } },
  bulk_update_issues: { project: { issue: ["write"] } },
  record_test_run: { project: { issue: ["write"] } },
  create_document: { org: { knowledge: ["write"] } },
  update_document: { org: { knowledge: ["write"] } },
  move_document: { org: { knowledge: ["write"] } },
  deploy: { project: { deploy: ["run"] } },
  rollback: { project: { deploy: ["rollback"] } },
  lock_deploys: { project: { deploy: ["run"] } },
  unlock_deploys: { project: { deploy: ["run"] } },
  create_backup: { project: { database: ["backup"] } },
  set_backup_note: { project: { database: ["backup"] } },
  create_database: { project: { database: ["create"] } },
  control_service: { project: { service: ["restart"] } },
  set_mock_time: { project: { clock: ["control"] } },
};

// The DB client tools (Task 8), which replaced list_tables and
// query_database: offered by database:query (the engineer and QA sets), the
// reads also on the org role alone (Ruling 16), the writes only in a visible
// project.
const DB_CLIENT_READS = [
  "get_db_client_access",
  "list_tables",
  "query_database",
  "read_table",
  "fetch_more_rows",
  "cancel_query",
  // A cleanup of the agent's own session (Ruling 25).
  "rollback_transaction",
];
const DB_CLIENT_WRITES = [
  "execute_sql",
  "apply_table_edits",
  "commit_transaction",
];

function dbClientListing(scope: AccessScope): string[] {
  const statement = { database: ["query"] } as const;
  const inProject = Object.values(scope.projectRoles).some((role) =>
    canProject(role, statement)
  );
  const byOrgRole = canProject(projectRoleForOrgRole(scope.orgRole), statement);
  return [
    ...(inProject || byOrgRole ? DB_CLIENT_READS : []),
    ...(inProject ? DB_CLIENT_WRITES : []),
  ];
}

// The Databases area (Task 9): each tool by the statements that offer it,
// reads also on the org role alone (Ruling 16), writes only in a visible
// project.
const DATABASE_READS: Record<string, ProjectPermissions[]> = {
  list_databases: [{ project: ["read"] }],
  list_backups: [{ database: ["backup"] }, { database: ["restore"] }],
  list_previous_copies: [
    { database: ["restore"] },
    { database: ["backup"] },
    { database: ["drop"] },
  ],
};
const DATABASE_WRITES: Record<string, ProjectPermissions[]> = {
  drop_database: [{ database: ["drop"] }],
  rename_database: [{ database: ["rename"] }],
  restore_database: [{ database: ["restore"] }],
  delete_backups: [{ database: ["backup"] }],
  undo_restore: [{ database: ["restore"] }],
  adopt_previous_copy: [{ database: ["drop"] }],
  delete_previous_copy: [{ database: ["drop"] }, { database: ["backup"] }],
};

function databaseListing(scope: AccessScope): string[] {
  const holds = (statements: ProjectPermissions[], orgRoleToo: boolean) =>
    statements.some(
      (statement) =>
        Object.values(scope.projectRoles).some((role) =>
          canProject(role, statement)
        ) ||
        (orgRoleToo &&
          canProject(projectRoleForOrgRole(scope.orgRole), statement))
    );
  return [
    ...Object.entries(DATABASE_READS)
      .filter(([, statements]) => holds(statements, true))
      .map(([name]) => name),
    ...Object.entries(DATABASE_WRITES)
      .filter(([, statements]) => holds(statements, false))
      .map(([name]) => name),
  ];
}

// The Deploys area (Task 10), the same way; force_unlock_deploys is an org
// statement (integration:manage) and delete_release one (server:manage),
// listed though the UI asks for a strong sign-in: an agent's call waits for
// a strong approval.
const DEPLOY_READS: Record<string, ProjectPermissions[]> = {
  list_deploy_targets: [{ deploy: ["view"] }],
  list_releases: [{ deploy: ["view"] }],
  get_release_download: [{ release: ["download"] }],
  list_config_components: [{ deploy: ["view"] }],
  get_deploy_lock: [{ deploy: ["view"] }],
  list_release_config_environments: [{ release: ["create"] }],
  list_importable_repositories: [{ deploy: ["view"] }],
};
const DEPLOY_WRITES: Record<string, ProjectPermissions[]> = {
  create_deploy_target: [{ deploy: ["configure"] }],
  update_deploy_target: [{ deploy: ["configure"] }],
  delete_deploy_target: [{ deploy: ["configure"] }],
  create_release: [{ release: ["create"] }],
  import_repository: [{ deploy: ["configure"] }],
  update_release_notes: [{ release: ["create"] }],
};

function deployListing(scope: AccessScope): string[] {
  const holds = (statements: ProjectPermissions[], orgRoleToo: boolean) =>
    statements.some(
      (statement) =>
        Object.values(scope.projectRoles).some((role) =>
          canProject(role, statement)
        ) ||
        (orgRoleToo &&
          canProject(projectRoleForOrgRole(scope.orgRole), statement))
    );
  return [
    ...Object.entries(DEPLOY_READS)
      .filter(([, statements]) => holds(statements, true))
      .map(([name]) => name),
    ...Object.entries(DEPLOY_WRITES)
      .filter(([, statements]) => holds(statements, false))
      .map(([name]) => name),
    ...(canOrgAccess(scope.orgRole, { integration: ["manage"] })
      ? ["force_unlock_deploys"]
      : []),
    ...(canOrgAccess(scope.orgRole, { server: ["manage"] })
      ? ["delete_release"]
      : []),
  ];
}

// Task 11's environment tools: listed to whoever holds any statement the
// tool can need (a project one, or an org one for admin-only inputs).
const ENVIRONMENT_READS: Record<string, ProjectPermissions[]> = {
  get_teardown: [{ project: ["read"] }],
  get_environment_domain: [{ deploy: ["view"] }],
  list_domain_access_policies: [{ deploy: ["configure"] }],
  get_environment_storage: [{ project: ["read"] }],
};
const ENVIRONMENT_WRITES: Record<
  string,
  { project?: ProjectPermissions; org?: OrgPermissions[] }
> = {
  create_environment: { project: { environment: ["create"] } },
  update_environment: {
    project: { environment: ["update"] },
    org: [{ server: ["manage"] }],
  },
  delete_environment: { org: [{ server: ["manage"] }] },
  start_teardown: {
    project: { environment: ["delete"] },
    org: [{ server: ["manage"] }, { integration: ["manage"] }],
  },
  retry_teardown: {
    project: { environment: ["delete"] },
    org: [{ server: ["manage"] }, { integration: ["manage"] }],
  },
  cancel_teardown: {
    project: { environment: ["delete"] },
    org: [{ server: ["manage"] }],
  },
  set_environment_domain: {
    project: { deploy: ["configure"] },
    org: [{ server: ["manage"] }],
  },
  remove_environment_domain: { project: { deploy: ["configure"] } },
  adopt_environment_domain: { org: [{ server: ["manage"] }] },
  test_environment_storage: { project: { environment: ["update"] } },
  set_environment_storage: { project: { environment: ["update"] } },
  remove_environment_storage: { project: { environment: ["update"] } },
  enable_assistant_db_access: { org: [{ server: ["manage"] }] },
  disable_assistant_db_access: { org: [{ server: ["manage"] }] },
  enable_db_client_access: { org: [{ server: ["manage"] }] },
  disable_db_client_access: { org: [{ server: ["manage"] }] },
};

function environmentListing(scope: AccessScope): string[] {
  const held = (statement: ProjectPermissions, orgRoleToo: boolean) =>
    Object.values(scope.projectRoles).some((role) =>
      canProject(role, statement)
    ) ||
    (orgRoleToo && canProject(projectRoleForOrgRole(scope.orgRole), statement));
  return [
    ...Object.entries(ENVIRONMENT_READS)
      .filter(([, statements]) => statements.some((s) => held(s, true)))
      .map(([name]) => name),
    ...Object.entries(ENVIRONMENT_WRITES)
      .filter(
        ([, { project, org }]) =>
          (project !== undefined && held(project, false)) ||
          (org ?? []).some((perms) => canOrgAccess(scope.orgRole, perms))
      )
      .map(([name]) => name),
  ];
}

// Task 12's issue, run and clock tools: "signedIn" for what the UI asks
// only a session for (saved views, labels).
const ISSUE_AREA_READS: Record<string, ProjectPermissions | "signedIn"> = {
  list_saved_views: "signedIn",
  list_labels: "signedIn",
  list_issue_attachments: { project: ["read"] },
  list_issue_test_runs: { project: ["read"] },
  read_issue_attachment: { project: ["read"] },
  list_environment_runs: { project: ["read"] },
  get_mock_time: { project: ["read"] },
};
const ISSUE_AREA_WRITES: Record<string, ProjectPermissions | "signedIn"> = {
  delete_issue: { issue: ["delete"] },
  bulk_delete_issues: { issue: ["delete"] },
  set_issue_status: { issue: ["write"] },
  create_saved_view: "signedIn",
  delete_saved_view: "signedIn",
  delete_issue_attachment: { issue: ["write"] },
  acknowledge_failed_runs: { run: ["acknowledge"] },
  unacknowledge_runs: { run: ["acknowledge"] },
  // Reacting to a comment needs only read access to the issue.
  add_comment_reaction: { project: ["read"] },
  remove_comment_reaction: { project: ["read"] },
  // Editing or deleting one's own comment needs issue write rights.
  update_issue_comment: { issue: ["write"] },
  delete_issue_comment: { issue: ["write"] },
  retry_comment_push: { issue: ["write"] },
};

// Batch 12b's knowledge tools: each listed where the role holds the org
// statement the knowledge page checks (the history page needs write).
const KNOWLEDGE_TOOLS: Record<string, OrgPermissions> = {
  list_knowledge_collections: { knowledge: ["read"] },
  get_knowledge_tree: { knowledge: ["read"] },
  list_recent_knowledge: { knowledge: ["read"] },
  list_knowledge_backlinks: { knowledge: ["read"] },
  list_document_revisions: { knowledge: ["write"] },
  create_knowledge_collection: { knowledge: ["manage"] },
  update_knowledge_collection: { knowledge: ["manage"] },
  move_knowledge_collection: { knowledge: ["manage"] },
  restore_document_revision: { knowledge: ["write"] },
  delete_knowledge_collection: { knowledge: ["manage"] },
  delete_document: { knowledge: ["manage"] },
};

function knowledgeListing(scope: AccessScope): string[] {
  return Object.entries(KNOWLEDGE_TOOLS)
    .filter(([, perms]) => canOrgAccess(scope.orgRole, perms))
    .map(([name]) => name);
}

// Batch 12b's variable tools: the environment's project statements (reads
// also by the org role, as the environment reads); the service templates
// are org integration:manage (strong), listed for the role like the Jira
// link tools.
const VARIABLE_READS: Record<string, ProjectPermissions> = {
  list_variables: { variable: ["read"] },
};
const VARIABLE_WRITES: Record<string, ProjectPermissions> = {
  set_variable: { variable: ["write"] },
  regenerate_variable: { variable: ["write"] },
  apply_variable_templates: { variable: ["write"] },
  import_variables: { variable: ["read", "write"] },
  set_env_file_managed: { variable: ["write"], deploy: ["configure"] },
  delete_variable: { variable: ["write"] },
};
const VARIABLE_TEMPLATE_TOOLS = [
  "list_variable_templates",
  "set_variable_template",
  "delete_variable_template",
];

function variableListing(scope: AccessScope): string[] {
  const held = (statement: ProjectPermissions, orgRoleToo: boolean) =>
    Object.values(scope.projectRoles).some((role) =>
      canProject(role, statement)
    ) ||
    (orgRoleToo && canProject(projectRoleForOrgRole(scope.orgRole), statement));
  return [
    ...Object.entries(VARIABLE_READS)
      .filter(([, statement]) => held(statement, true))
      .map(([name]) => name),
    ...Object.entries(VARIABLE_WRITES)
      .filter(([, statement]) => held(statement, false))
      .map(([name]) => name),
    ...(canOrgAccess(scope.orgRole, { integration: ["manage"] })
      ? VARIABLE_TEMPLATE_TOOLS
      : []),
  ];
}

// Batch 12b's own-data tools (every signed-in person), mail (project mail
// statements; the connection settings are environment:update, read by the org
// role too like the other reads) and the DB client's editor data (project
// database:query, reads also by the org role).
const OWN_DATA_TOOLS = [
  "favorite_environment",
  "unfavorite_environment",
  "list_favorite_environments",
  "list_notifications",
  "get_unread_notification_count",
  "mark_notification_read",
  "mark_all_notifications_read",
  "get_notification_preferences",
  "set_notification_preferences",
  "get_my_profile",
  "update_my_profile",
  "set_my_status",
  "clear_my_status",
  "set_my_accent_color",
  "set_my_motif",
  "set_my_time_zone",
  "set_my_locale",
  "remove_my_avatar",
  // Team chat: the actions decide which channels are the person's.
  "list_chat_channels",
  "read_chat_channel",
  "read_chat_thread",
  "search_chat",
  "send_chat_message",
];
const MAIL_READS: Record<string, ProjectPermissions> = {
  is_mail_configured: { mail: ["read"] },
  list_mail: { mail: ["read"] },
  get_mail: { mail: ["read"] },
  get_mail_source: { mail: ["read"] },
  get_mailpit_settings: { environment: ["update"] },
  list_db_client_history: { database: ["query"] },
  list_saved_queries: { database: ["query"] },
};
const MAIL_WRITES: Record<string, ProjectPermissions> = {
  delete_mail: { mail: ["delete"] },
  save_mailpit_settings: { environment: ["update"] },
  test_mailpit_connection: { environment: ["update"] },
  create_saved_query: { database: ["query"] },
  update_saved_query: { database: ["query"] },
  delete_saved_query: { database: ["query"] },
};

function profileMailListing(scope: AccessScope): string[] {
  const held = (statement: ProjectPermissions, orgRoleToo: boolean) =>
    Object.values(scope.projectRoles).some((role) =>
      canProject(role, statement)
    ) ||
    (orgRoleToo && canProject(projectRoleForOrgRole(scope.orgRole), statement));
  return [
    ...OWN_DATA_TOOLS,
    ...Object.entries(MAIL_READS)
      .filter(([, statement]) => held(statement, true))
      .map(([name]) => name),
    ...Object.entries(MAIL_WRITES)
      .filter(([, statement]) => held(statement, false))
      .map(([name]) => name),
  ];
}

// The Jira link card's tools: org integration admins (Ruling 33); the
// changes need a strong sign-in, as the strong org writes are listed.
const JIRA_LINK_TOOLS = [
  "get_jira_link",
  "refresh_jira_status_map",
  "link_jira_project",
  "unlink_jira_project",
  "sync_jira_project",
  "import_jira_history",
];

// Batch 12b's people tools: org rights, strong ones included (a strong
// sign-in is asked at the call, as for the Jira link tools).
const PEOPLE_TOOLS: Record<string, OrgPermissions> = {
  list_users: { user: ["list"] },
  get_access_matrix: { audit: ["read"] },
  list_invitations: { user: ["invite"] },
  invite_user: { user: ["invite"] },
  resend_invitation: { user: ["invite"] },
  revoke_invitation: { user: ["invite"] },
  bulk_revoke_invitations: { user: ["invite"] },
  update_user_role: { user: ["set-role"] },
  update_user_profile: { user: ["update"] },
  remove_user_avatar: { user: ["update"] },
  offboard_user: { user: ["offboard"] },
  delete_user: { user: ["delete"] },
  bulk_delete_users: { user: ["delete"] },
};

function peopleListing(scope: AccessScope): string[] {
  return Object.entries(PEOPLE_TOOLS)
    .filter(([, perms]) => canOrgAccess(scope.orgRole, perms))
    .map(([name]) => name);
}

// Batch 12b's project tools: reads are offered on the job role too, writes on
// a visible project (or the org right, or any engineer-set role to create).
const PROJECT_READS: Record<string, ProjectPermissions> = {
  list_project_groups: { project: ["read"] },
  list_project_members: { member: ["manage"] },
  list_member_candidates: { member: ["manage"] },
  list_project_sources: { environment: ["update"] },
};
const PROJECT_PROJECT_WRITES: Record<string, ProjectPermissions> = {
  update_project: { environment: ["update"] },
  add_project_member: { member: ["manage"] },
  remove_project_member: { member: ["manage"] },
  add_project_source: { environment: ["create"] },
  remove_project_source: { environment: ["create"] },
  set_component_branch: { environment: ["update"] },
};
const PROJECT_ORG_WRITES: Record<string, OrgPermissions> = {
  delete_project: { project: ["delete"] },
  create_project_group: { project: ["create"] },
  rename_project_group: { project: ["create"] },
  reorder_project_group: { project: ["create"] },
  merge_project_groups: { project: ["create"] },
  delete_project_group: { project: ["create"] },
};

function projectsListing(scope: AccessScope): string[] {
  const roleRoles = [
    ...Object.values(scope.projectRoles),
    projectRoleForOrgRole(scope.orgRole),
  ];
  const reads = Object.entries(PROJECT_READS)
    .filter(([, statement]) => roleRoles.some((r) => canProject(r, statement)))
    .map(([name]) => name);
  const projectWrites = Object.entries(PROJECT_PROJECT_WRITES)
    .filter(([, statement]) =>
      Object.values(scope.projectRoles).some((r) => canProject(r, statement))
    )
    .map(([name]) => name);
  const orgWrites = Object.entries(PROJECT_ORG_WRITES)
    .filter(([, perms]) => canOrgAccess(scope.orgRole, perms))
    .map(([name]) => name);
  return [
    ...reads,
    ...projectWrites,
    ...orgWrites,
    ...(holdsEngineerAnywhere(scope.orgRole) ? ["create_project"] : []),
  ];
}

function issueAreaListing(scope: AccessScope): string[] {
  const held = (statement: ProjectPermissions, orgRoleToo: boolean) =>
    Object.values(scope.projectRoles).some((role) =>
      canProject(role, statement)
    ) ||
    (orgRoleToo && canProject(projectRoleForOrgRole(scope.orgRole), statement));
  const listed = (
    tools: Record<string, ProjectPermissions | "signedIn">,
    orgRoleToo: boolean
  ) =>
    Object.entries(tools)
      .filter(
        ([, statement]) =>
          statement === "signedIn" || held(statement, orgRoleToo)
      )
      .map(([name]) => name);
  return [
    ...listed(ISSUE_AREA_READS, true),
    ...listed(ISSUE_AREA_WRITES, false),
    ...(canOrgAccess(scope.orgRole, { integration: ["manage"] })
      ? JIRA_LINK_TOOLS
      : []),
  ];
}

// Batch 12b's server tools: where a server is used is the weak server:read;
// everything else on servers and database hosts is server:manage (strong,
// asked at the call), except the database host list (any project user, a
// read offered on the job role too) and the disk check (also any role on a
// visible project).
const SERVER_MANAGE_TOOLS = [
  "get_server_authorized_line",
  "suggest_server_entry_port",
  "get_server_preflight",
  "run_server_preflight",
  "check_server_key_login",
  "move_server_to_key",
  "reinstall_server_key",
  "trust_server_host_key",
  "test_server_connection",
  "create_server",
  "update_server",
  "delete_server",
  "bulk_delete_servers",
  "create_database_host",
  "set_database_host_network",
  "delete_database_host",
  // Proxmox (every one is server:manage).
  "list_proxmox_connections",
  "preview_proxmox_connection",
  "test_proxmox_connection",
  "list_discovered_proxmox_guests",
  "suggest_proxmox_links",
  "get_proxmox_adopt_defaults",
  "create_proxmox_connection",
  "update_proxmox_connection",
  "trust_proxmox_certificate",
  "delete_proxmox_connection",
  "sync_proxmox",
  "adopt_proxmox_guest",
  "hide_proxmox_guest",
  "unhide_proxmox_guest",
  "link_server_to_proxmox_guest",
  "unlink_server_from_proxmox_guest",
  "update_server_address_from_proxmox",
];

const TUNNEL_READ_TOOLS = [
  "list_tunnels",
  "get_tunnel",
  "get_tunnel_routes",
  "list_tunnel_origin_candidates",
  "list_cloudflare_zones",
];
const TUNNEL_MANAGE_TOOLS = [
  "test_cloudflare_zone",
  "create_tunnel",
  "update_tunnel",
  "create_tunnel_route",
  "attach_tunnel_network",
  "create_cloudflare_zone",
  "update_cloudflare_zone",
  "delete_tunnel",
  "delete_tunnel_route",
  "delete_cloudflare_zone",
];
// The remote tunnel registry and the Cloudflare account are server:manage.
const CLOUDFLARE_MANAGE_TOOLS = [
  "list_remote_tunnels",
  "register_remote_tunnel",
  "delete_remote_tunnel",
  "get_cloudflare_account",
  "verify_cloudflare_account",
  "list_cloudflare_account_tunnels",
  "list_cloudflare_access_policies",
  "list_cloudflare_identity_providers",
  "save_cloudflare_account",
];

function tunnelsListing(scope: AccessScope): string[] {
  const projectRead = (role: ProjectRole) =>
    canProject(role, { project: ["read"] });
  return [
    ...(canOrgAccess(scope.orgRole, { tunnel: ["read"] })
      ? TUNNEL_READ_TOOLS
      : []),
    ...(canOrgAccess(scope.orgRole, { tunnel: ["manage"] })
      ? TUNNEL_MANAGE_TOOLS
      : []),
    ...(canOrgAccess(scope.orgRole, { server: ["manage"] })
      ? CLOUDFLARE_MANAGE_TOOLS
      : []),
    ...(Object.values(scope.projectRoles).some(projectRead) ||
    projectRead(projectRoleForOrgRole(scope.orgRole))
      ? ["get_s3_connection_location"]
      : []),
  ];
}

const FILE_READ_TOOLS = [
  "list_server_files",
  "get_server_folder_stats",
  "read_server_file",
];
const FILE_WRITE_TOOLS = [
  "save_server_file",
  "create_server_folder",
  "rename_server_file",
  "move_server_file",
  "copy_server_file",
  "compress_server_files",
  "delete_server_file",
];

// A server's files (server:files), or an environment's storage (its
// variable:read to read, environment:update to change); commands
// (server:terminal).
function filesListing(scope: AccessScope): string[] {
  const files = canOrgAccess(scope.orgRole, { server: ["files"] });
  const onProject = (perms: Parameters<typeof canProject>[1]) =>
    Object.values(scope.projectRoles).some((role) => canProject(role, perms));
  return [
    ...(files || onProject({ variable: ["read"] }) ? FILE_READ_TOOLS : []),
    ...(files || onProject({ environment: ["update"] })
      ? FILE_WRITE_TOOLS
      : []),
    ...(canOrgAccess(scope.orgRole, { server: ["terminal"] })
      ? ["run_command"]
      : []),
  ];
}

// Provisioning, the setup wizard and the service catalog (batch 12b): reads
// by any project role (the org role's too), project writes by a held
// project role, registration and repository reads by the engineer set, the
// catalog's management by integration:manage (strong: listed, then asked).
const SETUP_CATALOG_PROJECT_READS: Record<string, ProjectPermissions> = {
  get_provisioning: { deploy: ["run"] },
  get_setup_options: { environment: ["create"] },
  list_setup_access_policies: { deploy: ["configure"] },
  get_setup_copy_source: { project: ["read"] },
  preview_environment_setup: SETUP_PERMISSIONS,
  preview_new_environment: SETUP_PERMISSIONS,
  list_service_catalog: { project: ["read"] },
  get_active_service_build: { deploy: ["view"] },
  list_build_pipelines: { deploy: ["view"] },
  get_build_pipeline: { deploy: ["view"] },
  get_build_step_log: { deploy: ["view"] },
};
const SETUP_CATALOG_PROJECT_WRITES: Record<string, ProjectPermissions> = {
  start_provisioning: { deploy: ["run"] },
  create_environment_setup: SETUP_PERMISSIONS,
  create_new_environment: SETUP_PERMISSIONS,
  start_service_build: { deploy: ["run"] },
  cancel_build_pipeline: { deploy: ["run"] },
  restart_build_pipeline: { deploy: ["run"] },
};
const SETUP_CATALOG_REGISTRANT_TOOLS = [
  "detect_setup_repository",
  "search_setup_repositories",
  "preview_service_pipeline",
  "register_services",
  "start_service_build",
];
const SETUP_CATALOG_INTEGRATION_TOOLS = [
  "preview_new_environment",
  "create_new_environment",
  "get_service_catalog_overview",
  "get_catalog_service",
  "get_active_service_build",
  "list_build_pipelines",
  "get_build_pipeline",
  "get_build_step_log",
  "register_services",
  "start_service_build",
  "cancel_build_pipeline",
  "restart_build_pipeline",
  "commit_service_pipeline_file",
  "rotate_service_notify_secret",
];

function setupCatalogListing(scope: AccessScope): string[] {
  const roleRoles = [
    ...Object.values(scope.projectRoles),
    projectRoleForOrgRole(scope.orgRole),
  ];
  const reads = Object.entries(SETUP_CATALOG_PROJECT_READS)
    .filter(([, statement]) => roleRoles.some((r) => canProject(r, statement)))
    .map(([name]) => name);
  const writes = Object.entries(SETUP_CATALOG_PROJECT_WRITES)
    .filter(([, statement]) =>
      Object.values(scope.projectRoles).some((r) => canProject(r, statement))
    )
    .map(([name]) => name);
  return [
    ...new Set([
      ...reads,
      ...writes,
      ...(holdsEngineerAnywhere(scope.orgRole)
        ? SETUP_CATALOG_REGISTRANT_TOOLS
        : []),
      ...(canOrgAccess(scope.orgRole, { integration: ["manage"] })
        ? SETUP_CATALOG_INTEGRATION_TOOLS
        : []),
    ]),
  ];
}

// Admin and instance settings, CI connections and Jira sites (batch 12b):
// strong org rights listed by the job role (then asked), Home's backup card on
// instance:manage, the CI options and repositories for the registrant roles.
const ADMIN_INSTANCE_TOOLS = [
  "get_instance_backup_attention",
  "get_instance_backups",
  "run_instance_backup",
  "acknowledge_instance_backup",
  "save_instance_backup_settings",
  "get_backup_destination",
  "save_backup_destination",
  "test_backup_destination",
  "clear_backup_destination",
  "get_instance_updates",
  "check_instance_updates",
  "save_instance_update_settings",
  "get_branding",
  "save_branding",
  "remove_brand_logo",
  "get_mcp_settings",
  "set_mcp_enabled",
  "list_environment_archives",
];
const ADMIN_SERVER_TOOLS = [
  "get_instance_ssh_key",
  "get_instance_ssh_key_authorized_line",
  "rotate_instance_ssh_key",
  "move_all_servers_to_key",
];
const ADMIN_ASSISTANT_TOOLS = [
  "get_assistant_settings",
  "save_assistant_settings",
  "get_assistant_usage",
  "list_assistant_ratings",
  "test_assistant_connection",
];
const ADMIN_INTEGRATION_TOOLS = [
  "list_ci_connections",
  "verify_ci_connection",
  "update_ci_connection",
  "list_jira_connections",
  "get_jira_connection",
  "create_jira_connection",
  "update_jira_connection",
  "delete_jira_connection",
  "test_jira_connection",
];
const ADMIN_REGISTRANT_TOOLS = [
  "list_ci_connection_options",
  "list_ci_repositories",
];

function adminListing(scope: AccessScope): string[] {
  const holds = (perms: Parameters<typeof canOrgAccess>[1]) =>
    canOrgAccess(scope.orgRole, perms);
  return [
    ...(holds({ instance: ["manage"] }) ? ADMIN_INSTANCE_TOOLS : []),
    ...(holds({ server: ["manage"] }) ? ADMIN_SERVER_TOOLS : []),
    ...(holds({ assistant: ["manage"] }) ? ADMIN_ASSISTANT_TOOLS : []),
    ...(holds({ integration: ["manage"] }) ? ADMIN_INTEGRATION_TOOLS : []),
    ...(holdsEngineerAnywhere(scope.orgRole) ? ADMIN_REGISTRANT_TOOLS : []),
    // The branch pickers' list: registrants, or project members who
    // configure environments or deploys.
    ...(holdsEngineerAnywhere(scope.orgRole) ||
    Object.values(scope.projectRoles).some(
      (role) =>
        canProject(role, { environment: ["update"] }) ||
        canProject(role, { deploy: ["configure"] })
    )
      ? ["list_ci_repo_branches"]
      : []),
  ];
}

function serversListing(scope: AccessScope): string[] {
  const manages = canOrgAccess(scope.orgRole, { server: ["manage"] });
  const projectRead = (role: ProjectRole) =>
    canProject(role, { project: ["read"] });
  const onProject = Object.values(scope.projectRoles).some(projectRead);
  return [
    ...(canOrgAccess(scope.orgRole, { server: ["read"] })
      ? ["get_server_usage"]
      : []),
    ...(manages ? SERVER_MANAGE_TOOLS : []),
    ...(manages || onProject ? ["check_server_disk"] : []),
    ...(onProject || projectRead(projectRoleForOrgRole(scope.orgRole))
      ? ["list_database_hosts"]
      : []),
  ];
}

function previousListing(scope: AccessScope): string[] {
  const reads = [
    ...autoToolCatalog(buildAssistantViewer(scope)).map((e) => e.name),
    ...dbClientListing(scope),
    ...databaseListing(scope),
    ...deployListing(scope),
    ...environmentListing(scope),
    ...issueAreaListing(scope),
    ...knowledgeListing(scope),
    ...variableListing(scope),
    ...profileMailListing(scope),
    ...peopleListing(scope),
    ...projectsListing(scope),
    ...serversListing(scope),
    ...tunnelsListing(scope),
    ...filesListing(scope),
    ...setupCatalogListing(scope),
    ...adminListing(scope),
  ];
  const writes = Object.entries(PREVIOUS_WRITES)
    .filter(([, permission]) => {
      if ("project" in permission) {
        return Object.values(scope.projectRoles).some((role) =>
          canProject(role, permission.project)
        );
      }
      return (
        "org" in permission &&
        canOrgAccess(scope.orgRole, permission.org) &&
        !requiresStrongSignIn(permission.org)
      );
    })
    .map(([name]) => name);
  return [...reads, "get_run", ...writes].sort();
}

describe("MCP tools from the action registry", () => {
  it("lists per role exactly what MCP listed before the registry", async () => {
    const scopes: Record<string, AccessScope> = {
      staff: { ...scopeAs("engineer"), orgRole: "staff", projectRoles: {} },
      "engineer without projects": { ...scopeAs("engineer"), projectRoles: {} },
      engineer: scopeAs("engineer"),
      qa: scopeAs("qa"),
      ba: { ...scopeAs("qa"), orgRole: "ba" },
      observer: {
        ...scopeAs("engineer"),
        orgRole: "observer",
        projectRoles: { [ACME_ID]: "viewer" },
        seesAllProjects: true,
      },
      admin: scopeAs("admin"),
    };
    for (const [label, scope] of Object.entries(scopes)) {
      state.scope = scope;
      const client = await connect("modern-plain");
      const listed = (await client.listTools()).tools.map((t) => t.name);
      await client.close();
      expect(listed.sort(), label).toEqual(previousListing(scope));
    }
  });

  it("lists control_service for QA (restart) though a stop needs service:control", async () => {
    state.scope = scopeAs("qa");
    const client = await connect("modern-plain");
    const names = (await client.listTools()).tools.map((t) => t.name);
    await client.close();
    expect(names).toContain("control_service");
    expect(names).toContain("create_issue");
    expect(names).not.toContain("deploy");
    // The chat-only tools never reach MCP.
    expect(names).not.toContain("read_upload");
    expect(names).not.toContain("create_spreadsheet");
  });

  it("keeps today's MCP tool titles", async () => {
    const client = await connect("modern-plain");
    const tools = (await client.listTools()).tools;
    await client.close();
    const titleOf = (name: string) => tools.find((t) => t.name === name)?.title;
    expect(titleOf("deploy")).toBe("Deploy build");
    expect(titleOf("create_issue")).toBe("Create issue");
    expect(titleOf("get_run")).toBe("Get run");
    expect(titleOf("list_issues")).toBeUndefined();
  });

  it("keeps today's annotations and names the scope", async () => {
    const client = await connect("modern-plain");
    const tools = (await client.listTools()).tools;
    await client.close();
    const byName = (name: string) => tools.find((t) => t.name === name);
    expect(byName("list_issues")?.annotations).toEqual({
      readOnlyHint: true,
      openWorldHint: false,
    });
    expect(byName("deploy")?.annotations).toEqual({
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: true,
    });
    expect(byName("create_issue")?.annotations).toEqual({
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
    });
    expect(byName("update_issue")?.annotations).toMatchObject({
      idempotentHint: true,
    });
    expect(byName("deploy")?.description).toMatch(
      /demo environment it waits for the person's approval.*agentEnvironmentReadOnly.*Needs scope `deploys:write`\.$/
    );
  });

  it("deploys on a dev environment at once, asking nothing", async () => {
    const onElicit = vi.fn(async () => "accept" as const);
    const client = await connect("modern-url", onElicit);
    const result = await client.callTool(DEPLOY);
    await client.close();
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      deployId: "deploy-1",
      tag: DEPLOY.arguments.tag,
    });
    expect(onElicit).not.toHaveBeenCalled();
    expect(approvals.rows).toEqual([]);
    expect(deploys.deployTagFor).toHaveBeenCalledOnce();
    expect(deploys.deployTagFor).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID }),
      TARGET_ID,
      DEPLOY.arguments.tag,
      deployVia()
    );
  });

  it("asks a 2026-07-28 client by URL elicitation on demo, and its retry runs once", async () => {
    useEnvironment("demo");
    const asked: ElicitRequestURLParams[] = [];
    const client = await connect("modern-url", async (params) => {
      asked.push(params);
      // Nothing ran while the person looks at the page.
      expect(deploys.deployTagFor).not.toHaveBeenCalled();
      approveOpen();
      return "accept";
    });
    const result = await client.callTool(DEPLOY);
    await client.close();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      mode: "url",
      url: `${ORIGIN}/approvals/approval-1`,
    });
    expect(result.isError).toBeFalsy();
    expect(deploys.deployTagFor).toHaveBeenCalledOnce();
    expect(deploys.deployTagFor).toHaveBeenCalledWith(
      expect.anything(),
      TARGET_ID,
      DEPLOY.arguments.tag,
      deployVia("approval-1")
    );
    expect(approvals.rows).toEqual([
      expect.objectContaining({ id: "approval-1", status: "consumed" }),
    ]);
  });

  it("answers a 2026-07-28 retry whose approval is still open with the text, not another elicitation", async () => {
    useEnvironment("demo");
    const onElicit = vi.fn(async () => "decline" as const);
    const client = await connect("modern-url", onElicit);
    const result = await client.callTool(DEPLOY);
    await client.close();
    expect(onElicit).toHaveBeenCalledOnce();
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^approvalRequired: /);
    expect(textOf(result)).toContain(`${ORIGIN}/approvals/approval-1`);
    expect(deploys.deployTagFor).not.toHaveBeenCalled();
  });

  it("answers a 2026-07-28 client that accepts without approving with the text, once", async () => {
    useEnvironment("demo");
    // The person opens the page but decides nothing.
    const onElicit = vi.fn(async () => "accept" as const);
    const client = await connect("modern-url", onElicit);
    const result = await client.callTool(DEPLOY);
    await client.close();
    expect(onElicit).toHaveBeenCalledOnce();
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^approvalRequired: /);
    expect(textOf(result)).toContain("approval-1");
    expect(approvals.rows).toEqual([
      expect.objectContaining({ id: "approval-1", status: "pending" }),
    ]);
    expect(deploys.deployTagFor).not.toHaveBeenCalled();
  });

  it("answers a 2025-11-25 client with the -32042 error, then runs the repeated call", async () => {
    useEnvironment("demo");
    const client = await connect("legacy-url");
    const error = await client.callTool(DEPLOY).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(ProtocolError);
    expect(error).toMatchObject({
      code: -32042,
      data: {
        elicitations: [
          {
            mode: "url",
            url: `${ORIGIN}/approvals/approval-1`,
            elicitationId: "approval-1",
          },
        ],
      },
    });
    expect((error as Error).message).toContain(
      "call this tool again with the same arguments"
    );
    expect(deploys.deployTagFor).not.toHaveBeenCalled();

    approveOpen();
    const result = await client.callTool(DEPLOY);
    await client.close();
    expect(result.isError).toBeFalsy();
    expect(deploys.deployTagFor).toHaveBeenCalledOnce();
    expect(deploys.deployTagFor).toHaveBeenCalledWith(
      expect.anything(),
      TARGET_ID,
      DEPLOY.arguments.tag,
      deployVia("approval-1")
    );
  });

  it("tells a client without URL elicitation the URL and to call again", async () => {
    useEnvironment("demo");
    const client = await connect("modern-plain");
    const asked = await client.callTool(DEPLOY);
    expect(asked.isError).toBe(true);
    expect(textOf(asked)).toBe(
      `approvalRequired: This call needs the person's approval. Open ${ORIGIN}/approvals/approval-1 to approve it, then call this tool again with the same arguments. Approval approval-1, open until 2026-12-07T10:10:00.000Z.`
    );
    expect(asked.structuredContent).toEqual({
      code: "approvalRequired",
      params: {
        approvalId: "approval-1",
        url: `${ORIGIN}/approvals/approval-1`,
        expiresAt: "2026-12-07T10:10:00.000Z",
      },
    });
    // Asking again before the decision reuses the open approval.
    const again = await client.callTool(DEPLOY);
    expect(textOf(again)).toContain("approval-1");
    expect(approvals.rows).toHaveLength(1);
    expect(deploys.deployTagFor).not.toHaveBeenCalled();

    approveOpen();
    const result = await client.callTool(DEPLOY);
    // The approval is spent: the next identical call asks anew.
    const next = await client.callTool(DEPLOY);
    await client.close();
    expect(result.isError).toBeFalsy();
    expect(deploys.deployTagFor).toHaveBeenCalledOnce();
    expect(textOf(next)).toContain("approval-2");
  });

  it("words the runner's refusals as code and message, with the params", async () => {
    useEnvironment("prod");
    const client = await connect("modern-plain");
    const prod = await client.callTool(DEPLOY);
    useEnvironment("dev");
    const unknown = await client.callTool({
      ...DEPLOY,
      arguments: { ...DEPLOY.arguments, projectKey: "NOPE" },
    });
    await client.close();
    expect(textOf(prod)).toMatch(/^agentEnvironmentReadOnly: Agents may /);
    expect(prod.structuredContent).toEqual({
      code: "agentEnvironmentReadOnly",
      params: { kind: "prod" },
    });
    expect(textOf(unknown)).toBe(
      'unknownProject: No project "NOPE". Valid: ACME'
    );
    expect(unknown.structuredContent).toEqual({
      code: "unknownProject",
      params: { name: "NOPE", valid: ["ACME"] },
    });
    expect(approvals.rows).toEqual([]);
    expect(deploys.deployTagFor).not.toHaveBeenCalled();
  });

  it("logs an unexpected failure by its summary, never the error object", async () => {
    deploys.deployTagFor.mockRejectedValue(new TypeError("boom"));
    const client = await connect("modern-plain");
    const result = await client.callTool(DEPLOY);
    await client.close();
    expect(textOf(result)).toBe("deploy failed unexpectedly");
    expect(console.error).toHaveBeenCalledWith(
      "[mcp] tool deploy failed: TypeError: boom"
    );
  });

  it("keeps the scope step-up: a deploy without deploys:write is challenged, not run", async () => {
    state.grantScopes = ["read"];
    const response = await app.request(RESOURCE, {
      method: "POST",
      headers: {
        host: HOST,
        authorization: `Bearer ${await token("read")}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: DEPLOY,
      }),
    });
    expect(response.status).toBe(403);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toMatch(/scope="read deploys:write"/);
    expect(deploys.deployTagFor).not.toHaveBeenCalled();
    expect(approvals.rows).toEqual([]);
  });

  it("counts a call that waits for an approval as a write", async () => {
    useEnvironment("demo");
    const counts = new Map<string, number>();
    setRateLimitConnectionForTests({
      multi: () => {
        let key = "";
        let by = 0;
        const chain = {
          incrby: (k: string, n: number) => {
            key = k;
            by = n;
            return chain;
          },
          expire: () => chain,
          exec: async () => {
            const next = (counts.get(key) ?? 0) + by;
            counts.set(key, next);
            return [
              [null, next],
              [null, 1],
            ] as [null, number][];
          },
        };
        return chain;
      },
    });
    const client = await connect("modern-plain");
    const asked = await client.callTool(DEPLOY);
    await client.close();
    expect(textOf(asked)).toMatch(/^approvalRequired: /);
    const counted = (kind: string) =>
      [...counts]
        .filter(([key]) => key.startsWith(`mcp:rl:${kind}:${USER_ID}:`))
        .reduce((sum, [, value]) => sum + value, 0);
    expect(counted("write")).toBe(1);
  });
});

// Per locale: the words for demo, approval, a stop, the DB client's SQL
// tools and acknowledging failed runs.
const CONSENT_WORDS = {
  en: { demo: /demo/, approval: /approval/, stop: /stop/, runs: /failed runs/ },
  id: {
    demo: /demo/,
    approval: /persetujuan|setujui/,
    stop: /menghentikan/,
    runs: /run gagal/,
  },
  es: {
    demo: /demo/,
    approval: /aprobación/,
    stop: /detener/,
    runs: /ejecuciones fallidas/,
  },
  ar: {
    demo: /العرض التوضيحي/,
    approval: /موافقت/,
    stop: /الإيقاف/,
    runs: /الفاشلة/,
  },
  zh: { demo: /演示/, approval: /批准/, stop: /停止/, runs: /失败的运行/ },
} as const;

describe("consent labels", () => {
  it.each(Object.keys(CONSENT_WORDS) as (keyof typeof CONSENT_WORDS)[])(
    "state the approval path truthfully in %s",
    (locale) => {
      const words = CONSENT_WORDS[locale];
      const labels = (
        JSON.parse(readFileSync(`messages/${locale}.json`, "utf8")) as {
          oauthConsent: Record<string, string>;
        }
      ).oauthConsent;
      // The agent environment rule: demo after approval, release and
      // production only for admins and infra.
      for (const key of [
        "scopeDeploysWrite",
        "scopeDatabasesWrite",
        "scopeServicesWrite",
        "scopeClockWrite",
        "scopeEnvironmentsWrite",
      ]) {
        const label = labels[key] ?? "";
        expect(label, `${locale} ${key}`).toMatch(words.demo);
        expect(label, `${locale} ${key}`).toMatch(words.approval);
      }
      // A stop always waits for the person.
      expect(labels.scopeServicesWrite).toMatch(words.stop);
      // databases:write covers the DB client's SQL tools.
      expect(labels.scopeDatabasesWrite).toMatch(/execute_sql/);
      // database:read is the DB client's read-only query.
      expect(labels.scopeDatabaseRead).toMatch(/query_database/);
      // issues:write covers run acknowledgements.
      expect(labels.scopeIssuesWrite).toMatch(words.runs);
    }
  );
});
