import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type { OrgRole } from "@/lib/permissions";

// Admin and instance settings, CI connections and Jira sites for agents
// (batch 12b Task 12): the actions run the scope-taking cores the instance,
// MCP, Assistant settings, CI and Jira routes call (`…For(scope, …, via?)`),
// against a fake database with the queue, S3, the CI server and Jira mocked.
// Strong reads run under a strong-read grant, every change waits for its own
// strong approval, and the secrets (the backup destination's secretKey, the
// Assistant's apiKey, the CI tokens, the Jira apiToken) are write-only: no
// output, audit or activity row carries one, and the Jira list never carries
// the webhook URL.

const ME = "0197f3a0-1b2c-7def-8000-0123456789a9";
const BACKUP = "0197f3a0-1b2c-7def-8000-0123456789b1";
const CI = "0197f3a0-1b2c-7def-8000-0123456789c1";
const JIRA = "0197f3a0-1b2c-7def-8000-0123456789d1";
const JOB = "0197f3a0-1b2c-7def-8000-0123456789e1";
const S3_SECRET = "s3-live-secret-key-value";
const LLM_KEY = "sk-live-provider-key";
const CI_TOKEN = "woodpecker-live-token";
const JIRA_TOKEN = "jira-live-api-token";
const WEBHOOK_SECRET = "webhook-path-secret-value";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  activity: [] as Record<string, unknown>[],
  tables: new Map<string, Record<string, unknown>[]>(),
  writes: [] as { op: string; table: string; values?: unknown }[],
  enqueued: [] as { name: string; data: unknown; options: unknown }[],
  scheduled: [] as string[],
  jira: [] as Record<string, unknown>[],
  s3: [] as Record<string, unknown>[],
  /** The next update fails as a lost database would. */
  failUpdate: false,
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
  encryptNullable: (value: string | null) => (value ? "ciphertext" : value),
  decryptSecret: (value: string) => `decrypted:${value}`,
}));

// A table-per-name fake: a select answers the table's rows (projected by
// the selected fields), an update merges into every row of its table.
vi.mock("@/lib/db", async () => {
  const { getTableName: nameOf } = await import("drizzle-orm");
  const camel = (name: string) =>
    name.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
  const project = (
    rows: Record<string, unknown>[],
    fields?: Record<string, { name?: string }>
  ) =>
    fields
      ? rows.map((row) =>
          Object.fromEntries(
            Object.entries(fields).map(([alias, column]) => [
              alias,
              alias in row ? row[alias] : row[camel(column.name ?? alias)],
            ])
          )
        )
      : rows;
  const query = (table: string, fields?: Record<string, { name?: string }>) => {
    const q: Record<string, unknown> = {};
    for (const m of [
      "where",
      "orderBy",
      "innerJoin",
      "leftJoin",
      "groupBy",
      "limit",
      "for",
    ]) {
      q[m] = () => q;
    }
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => void) =>
      Promise.resolve(project(state.tables.get(table) ?? [], fields)).then(
        resolve,
        reject
      );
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
    for (const m of ["where", "onConflictDoNothing", "onConflictDoUpdate"]) {
      q[m] = () => q;
    }
    q.set = (values: unknown) => {
      entry.values = values;
      return q;
    };
    q.values = (values: unknown) => {
      entry.values = values;
      return q;
    };
    const answer = async () => {
      const rows = state.tables.get(name) ?? [];
      if (op === "update" && state.failUpdate) {
        throw new Error("connection terminated");
      }
      if (op === "update") {
        const merged = rows.map((row) => ({
          ...row,
          ...(entry.values as object),
        }));
        state.tables.set(name, merged);
        return merged;
      }
      if (op === "delete") {
        state.tables.set(name, []);
        return rows;
      }
      const inserted = { id: JOB, ...(entry.values as object) };
      state.tables.set(name, [...rows, inserted]);
      return [inserted];
    };
    q.returning = answer;
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => void) =>
      answer().then(resolve, reject);
    return q;
  };
  const handle: Record<string, unknown> = {
    select: (fields?: Record<string, { name?: string }>) => ({
      from: (table: unknown) => query(nameOf(table as never), fields),
    }),
    insert: write("insert"),
    update: write("update"),
    delete: write("delete"),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(handle),
  };
  return { db: handle, pgClient: vi.fn() };
});

vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  enqueue: vi.fn(async (name: string, data: unknown, options: unknown) => {
    state.enqueued.push({ name, data, options });
  }),
  jobExists: vi.fn(async () => false),
  scheduleInstanceBackup: vi.fn(async (time: string) => {
    state.scheduled.push(time);
  }),
  scheduleJiraSweep: vi.fn(async () => {}),
  unscheduleJiraSweep: vi.fn(async () => {}),
}));
vi.mock("@/lib/instance-backup/archive", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instance-backup/archive")>()),
  isBackupRunning: vi.fn(async () => false),
}));
vi.mock("@/lib/ssh-keys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ssh-keys")>()),
  keyJobLockHeld: vi.fn(async () => false),
}));
vi.mock("@/lib/explorer/s3", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/explorer/s3")>()),
  testS3Connection: vi.fn(async (config: Record<string, unknown>) => {
    state.s3.push(config);
    return { ok: true };
  }),
}));
vi.mock("@/lib/jira/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/jira/client")>();
  return {
    ...actual,
    JiraClient: class {
      constructor(credentials: Record<string, unknown>) {
        state.jira.push(credentials);
      }
      getMyself = async () => ({ displayName: "Acme Bot" });
    },
  };
});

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

const { REFUSALS } = await import("@/lib/actions/areas/admin");
const { getAction, listActions } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");
const { exclusionFor } = await import("@/lib/actions/exclusions");
const { routeActionMap } = await import("@/lib/actions/route-map");
const { isMcpEnabled, invalidateMcpEnabled } = await import("@/lib/mcp/config");
const { maskWriteOnly, WRITE_ONLY_MASK } = await import(
  "@/lib/assistant/write-only"
);

function scopeOf(orgRole: OrgRole): AccessScope {
  return {
    userId: ME,
    orgRole,
    projectRoles: {},
    seesAllProjects: orgRole === "admin" || orgRole === "infra",
  };
}
const admin = scopeOf("admin");
const engineer = scopeOf("engineer");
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

const settingsRow = (extra: Row = {}): Row => ({
  id: 1,
  backupTime: "02:30",
  backupKeepDaily: 14,
  backupKeepWeekly: 8,
  secretsKeyFingerprint: "0123456789abcdef",
  backupS3Endpoint: "https://s3.acme.test",
  backupS3Region: "eu-1",
  backupS3Bucket: "acme-backups",
  backupS3AccessKeyId: "AKIAACME",
  backupS3SecretKey: "stored-ciphertext",
  backupS3ForcePathStyle: true,
  backupS3KeyPrefix: null,
  mcpEnabled: true,
  assistantEnabled: true,
  assistantProvider: "openai",
  assistantApiKey: "llm-ciphertext",
  assistantBaseUrl: null,
  assistantModel: "acme-model",
  assistantEffort: "low",
  assistantPriceInput: "1",
  assistantPriceOutput: "2",
  assistantPriceCacheRead: "0.1",
  assistantPriceCacheWrite: "1",
  assistantDailyCapUsd: "5.00",
  assistantOrgContext: "We are Acme.",
  ...extra,
});
const jiraRow = (extra: Row = {}): Row => ({
  id: JIRA,
  name: "acme-jira",
  baseUrl: "https://acme.atlassian.net",
  flavor: "cloud",
  email: "bot@acme.test",
  apiToken: "jira-ciphertext",
  webhookSecret: WEBHOOK_SECRET,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  ...extra,
});
const ciRow = (extra: Row = {}): Row => ({
  id: CI,
  name: "acme-ci",
  provider: "woodpecker",
  forge: "bitbucket",
  baseUrl: "https://ci.acme.test",
  forgeUsername: "acme-bot",
  apiToken: "ci-ciphertext",
  forgeToken: null,
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  state.activity = [];
  state.failUpdate = false;
  state.tables = new Map([["instance_settings", [settingsRow()]]]);
  state.writes = [];
  state.enqueued = [];
  state.scheduled = [];
  state.jira = [];
  state.s3 = [];
  approvals.consumeApproval.mockResolvedValue({ status: "none" });
  approvals.activeStrongReadGrant.mockResolvedValue(null);
  consumed.consumedApproval.mockResolvedValue(null);
  consumed.verifiedStrongReadGrant.mockResolvedValue(false);
  invalidateMcpEnabled();
});

const WEAK_READS = [
  "admin.backupAttention",
  "admin.ciConnectionOptions",
  "admin.ciRepos",
  "admin.ciRepoBranches",
];
const STRONG_READS = [
  "admin.backups",
  "admin.backupDestination",
  "admin.updates",
  "admin.checkUpdates",
  "admin.sshKey",
  "admin.sshKeyAuthorizedLine",
  "admin.branding",
  "admin.mcp",
  "admin.environmentArchives",
  "admin.assistantSettings",
  "admin.assistantUsage",
  "admin.assistantRatings",
  "admin.testAssistant",
  "admin.ciConnections",
  "admin.verifyCiConnection",
  "admin.jiraConnections",
  "admin.jiraConnection",
  "admin.testJiraConnection",
];
const STRONG_WRITES = [
  "admin.runBackup",
  "admin.acknowledgeBackup",
  "admin.saveBackupSettings",
  "admin.saveBackupDestination",
  "admin.testBackupDestination",
  "admin.saveUpdateSettings",
  "admin.rotateSshKey",
  "admin.moveAllToKey",
  "admin.saveBranding",
  "admin.setMcpEnabled",
  "admin.saveAssistantSettings",
  "admin.updateCiConnection",
  "admin.createJiraConnection",
  "admin.updateJiraConnection",
];
const REMOVALS = [
  "admin.clearBackupDestination",
  "admin.removeBrandLogo",
  "admin.deleteJiraConnection",
];
const IDS = [...WEAK_READS, ...STRONG_READS, ...STRONG_WRITES, ...REMOVALS];

describe("the admin actions' definitions", () => {
  it("registers the thirty-nine actions in the admin area, writes under admin:write", () => {
    expect(new Set(IDS).size).toBe(39);
    expect(
      listActions()
        .filter((def) => def.area === "admin" && def.id.startsWith("admin."))
        .map((def) => def.id)
        .sort()
    ).toEqual([...IDS].sort());
    for (const id of IDS) {
      const def = action(id);
      expect(actionScope(def), id).toBe(
        def.risk === "read" ? "read" : "admin:write"
      );
      expect(def.strong, id).toBe(!WEAK_READS.includes(id));
    }
  });

  it("maps every admin route an agent may use to its action", () => {
    const mapped = Object.entries(routeActionMap).filter(([, id]) =>
      id.startsWith("admin.")
    );
    expect(mapped).toHaveLength(39);
    expect(new Set(mapped.map(([, id]) => id))).toEqual(new Set(IDS));
  });

  it("keeps the restore, update, secrets-key and webhook URL routes away from agents for good, with reasons", () => {
    for (const key of [
      "POST /api/instance/backups/:id/restore",
      "POST /api/instance/updates/apply",
      "POST /api/instance/updates/restore-safety-backup",
      "POST /api/instance/backups/verify-key",
      "GET /api/integrations/jira/get-jira-webhook-url",
    ]) {
      const exclusion = exclusionFor(key);
      expect(exclusion, key).toBeDefined();
      expect(exclusion?.reason.length, key).toBeGreaterThan(40);
      expect(routeActionMap[key], key).toBeUndefined();
    }
  });

  it("runs the reads without an approval", () => {
    for (const id of [...WEAK_READS, ...STRONG_READS]) {
      expect(needsApproval(action(id), {}, null, admin).needed, id).toBe(false);
    }
  });

  it("asks an approval for every write: strong, plus irreversible for the removals", () => {
    for (const id of [...STRONG_WRITES, ...REMOVALS]) {
      const reasons = needsApproval(action(id), {}, null, admin).reasons;
      expect(reasons, id).toContain("strong");
      expect(reasons.includes("irreversible"), id).toBe(REMOVALS.includes(id));
    }
  });

  it("masks every secret input in the Assistant's audit", () => {
    expect(
      maskWriteOnly("save_backup_destination", { secretKey: S3_SECRET })
    ).toEqual({ secretKey: WRITE_ONLY_MASK });
    expect(
      maskWriteOnly("test_backup_destination", { secretKey: S3_SECRET })
    ).toEqual({ secretKey: WRITE_ONLY_MASK });
    expect(
      maskWriteOnly("save_assistant_settings", { apiKey: LLM_KEY })
    ).toEqual({ apiKey: WRITE_ONLY_MASK });
    expect(
      maskWriteOnly("update_ci_connection", {
        apiToken: CI_TOKEN,
        forgeToken: CI_TOKEN,
      })
    ).toEqual({ apiToken: WRITE_ONLY_MASK, forgeToken: WRITE_ONLY_MASK });
    for (const tool of [
      "create_jira_connection",
      "update_jira_connection",
      "test_jira_connection",
    ]) {
      expect(maskWriteOnly(tool, { apiToken: JIRA_TOKEN }), tool).toEqual({
        apiToken: WRITE_ONLY_MASK,
      });
    }
  });

  it("tells the agent that turning MCP off ends its own MCP access", () => {
    expect(action("admin.setMcpEnabled").description).toMatch(
      /MCP endpoint answers 404 to your next call/
    );
  });
});

describe("weak reads", () => {
  it("answers Home's backup card to an admin at once, and null to a role without instance:manage", async () => {
    state.tables.set("instance_backups", [
      {
        id: BACKUP,
        status: "failed",
        errorCode: "backupUploadFailed",
        startedAt: new Date("2026-12-07T19:30:00Z"),
        acknowledgedAt: null,
      },
    ]);
    const asAdmin = await runAgentAction(
      caller(admin),
      "admin.backupAttention",
      {}
    );
    expect(asAdmin).toMatchObject({ status: "ok" });
    expect(
      (asAdmin as { output: { attention: unknown } }).output.attention
    ).not.toBeNull();
    expect(approvals.requestStrongReadGrant).not.toHaveBeenCalled();

    expect(
      await runAgentAction(caller(engineer), "admin.backupAttention", {})
    ).toMatchObject({ status: "ok", output: { attention: null } });
  });

  it("lists the CI connection options for a registrant without a grant, never a URL or token", async () => {
    state.tables.set("ci_connections", [ciRow()]);
    const result = await runAgentAction(
      caller(engineer),
      "admin.ciConnectionOptions",
      {}
    );
    expect(result).toMatchObject({ status: "ok" });
    expect(JSON.stringify(result)).not.toContain("ci-ciphertext");
    expect(JSON.stringify(result)).not.toContain("https://ci.acme.test");
  });
});

describe("strong reads", () => {
  it("asks a strong-read grant, then lists the Jira sites without the webhook URL", async () => {
    vi.stubEnv("BETTER_AUTH_URL", "https://ops.acme.test");
    state.tables.set("jira_connections", [jiraRow()]);
    expect(
      await runAgentAction(caller(admin), "admin.jiraConnections", {})
    ).toMatchObject({ status: "approvalRequired", approvalId: "grant-1" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();

    grant();
    const result = await runAgentAction(
      caller(admin),
      "admin.jiraConnections",
      {}
    );
    expect(result).toMatchObject({
      status: "ok",
      output: {
        connections: [
          { id: JIRA, name: "acme-jira", hasToken: true, hasWebhook: true },
        ],
      },
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain("webhookUrl");
    expect(text).not.toContain(WEBHOOK_SECRET);
    expect(text).not.toContain("/api/jira/webhook");
    expect(text).not.toContain("jira-ciphertext");
    vi.unstubAllEnvs();
  });

  it("answers the backup destination without its secret", async () => {
    grant();
    const result = await runAgentAction(
      caller(admin),
      "admin.backupDestination",
      {}
    );
    expect(result).toMatchObject({
      status: "ok",
      output: {
        destination: {
          bucket: "acme-backups",
          accessKeyId: "AKIAACME",
          secretSet: true,
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain("secretKey");
    expect(JSON.stringify(result)).not.toContain("stored-ciphertext");
  });

  it("answers the backups page with the fingerprint and no key material", async () => {
    grant();
    const result = await runAgentAction(caller(admin), "admin.backups", {});
    expect(result).toMatchObject({
      status: "ok",
      output: {
        settings: { time: "02:30", secretsKeyFingerprint: "0123456789abcdef" },
        destination: { secretSet: true },
      },
    });
    expect(JSON.stringify(result)).not.toContain("stored-ciphertext");
  });

  it("answers the Assistant settings with hasApiKey only", async () => {
    grant();
    const result = await runAgentAction(
      caller(admin),
      "admin.assistantSettings",
      {}
    );
    expect(result).toMatchObject({
      status: "ok",
      output: { hasApiKey: true, model: "acme-model", dailyCapUsd: 5 },
    });
    expect(JSON.stringify(result)).not.toContain("llm-ciphertext");
    expect(JSON.stringify(result)).not.toContain('apiKey"');
  });

  it("lists rated answers with nothing that leads to the chat", async () => {
    state.tables.set("assistant_message_ratings", [
      {
        id: "rating-1",
        conversationId: "chat-private",
        messageId: "message-private",
        rating: "down",
        comment: "Wrong\nDB_PASSWORD=hunter2-acme-value",
        answeredAt: new Date("2026-12-01T03:00:42Z"),
        errorCode: null,
        userId: ME,
        userName: "Wulan",
        position: ["2026-12-01T03:01:00.000000", "rating-1"],
      },
    ]);
    grant();
    const result = await runAgentAction(
      caller(admin),
      "admin.assistantRatings",
      { rating: "down" }
    );
    expect(result).toEqual({
      status: "ok",
      output: {
        ratings: [
          {
            id: "rating-1",
            rating: "down",
            comment: expect.stringContaining("Wrong"),
            answeredAt: "2026-12-01T03:00:42.000Z",
            errorCode: null,
            person: { id: ME, name: "Wulan" },
          },
        ],
        nextCursor: null,
      },
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("private");
  });

  it("refuses a cursor that is too long or malformed", async () => {
    grant();
    const read = (cursor: string) =>
      runAgentAction(caller(admin), "admin.assistantRatings", { cursor });
    expect(await read("x".repeat(501))).toMatchObject({
      status: "refused",
      code: "invalidInput",
    });
    expect(await read("not-a-cursor")).toMatchObject({
      status: "refused",
      code: "invalid_cursor",
    });
  });

  it("offers the rated answers only with assistant:manage", async () => {
    expect(action("admin.assistantRatings").mcpName).toBe(
      "list_assistant_ratings"
    );
    expect(
      await runAgentAction(caller(engineer), "admin.assistantRatings", {})
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestStrongReadGrant).not.toHaveBeenCalled();
  });

  it("answers the CI connections with has…Token flags only", async () => {
    state.tables.set("ci_connections", [ciRow()]);
    grant();
    const result = await runAgentAction(
      caller(admin),
      "admin.ciConnections",
      {}
    );
    expect(result).toMatchObject({
      status: "ok",
      output: {
        connections: [{ id: CI, hasApiToken: true, hasForgeToken: false }],
      },
    });
    expect(JSON.stringify(result)).not.toContain("ci-ciphertext");
  });

  it("refuses an engineer (no instance:manage) before any grant", async () => {
    for (const id of ["admin.backups", "admin.mcp", "admin.branding"]) {
      expect(await runAgentAction(caller(engineer), id, {}), id).toMatchObject({
        status: "refused",
        code: "forbidden",
      });
    }
    expect(approvals.requestStrongReadGrant).not.toHaveBeenCalled();
  });

  it("refuses the core on a grant the store does not confirm", async () => {
    grant();
    consumed.verifiedStrongReadGrant.mockResolvedValue(false);
    expect(
      await runAgentAction(caller(admin), "admin.backupDestination", {})
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
  });

  it("tests Jira credentials with a typed token, its message filtered", async () => {
    grant();
    const result = await runAgentAction(
      caller(admin),
      "admin.testJiraConnection",
      {
        baseUrl: "https://acme.atlassian.net",
        flavor: "cloud",
        email: "bot@acme.test",
        apiToken: JIRA_TOKEN,
      }
    );
    expect(result).toMatchObject({
      status: "ok",
      output: { ok: true, account: "Acme Bot" },
    });
    expect(JSON.stringify(result)).not.toContain(JIRA_TOKEN);
  });

  it("refuses a new base URL without a new token: the stored one never follows the site", async () => {
    state.tables.set("jira_connections", [jiraRow()]);
    approved(true);
    expect(
      await runAgentAction(caller(admin), "admin.updateJiraConnection", {
        connectionId: JIRA,
        baseUrl: "https://evil.example.com",
      })
    ).toMatchObject({
      status: "refused",
      code: "jiraTokenRequiredForUrlChange",
    });
    expect(
      state.writes.filter((write) => write.table === "jira_connections")
    ).toEqual([]);
    // The same URL (normalized) keeps the token; a new URL with a token goes.
    for (const input of [
      { baseUrl: "https://acme.atlassian.net/" },
      { baseUrl: "https://jira.acme.test", apiToken: JIRA_TOKEN },
    ]) {
      const result = await runAgentAction(
        caller(admin),
        "admin.updateJiraConnection",
        { connectionId: JIRA, ...input }
      );
      expect(result, JSON.stringify(input.baseUrl)).not.toMatchObject({
        code: "jiraTokenRequiredForUrlChange",
      });
    }
    expect(
      state.writes.filter((write) => write.table === "jira_connections")
    ).toHaveLength(2);
  });

  it("sends a saved site's token only to that site's own base URL", async () => {
    state.tables.set("jira_connections", [jiraRow()]);
    grant();
    expect(
      await runAgentAction(caller(admin), "admin.testJiraConnection", {
        baseUrl: "https://evil.example.com",
        flavor: "cloud",
        email: "bot@acme.test",
        connectionId: JIRA,
      })
    ).toMatchObject({
      status: "ok",
      output: { ok: false, message: "jiraTokenRequiredForTest" },
    });
    expect(state.jira).toEqual([]);

    expect(
      await runAgentAction(caller(admin), "admin.testJiraConnection", {
        baseUrl: "https://acme.atlassian.net/",
        flavor: "cloud",
        email: "bot@acme.test",
        connectionId: JIRA,
      })
    ).toMatchObject({ status: "ok", output: { ok: true } });
    expect(state.jira).toEqual([
      expect.objectContaining({
        baseUrl: "https://acme.atlassian.net/",
        token: "decrypted:jira-ciphertext",
      }),
    ]);
  });
});

describe("the MCP switch", () => {
  it("waits for a strong approval to turn MCP off", async () => {
    expect(
      await runAgentAction(caller(admin), "admin.setMcpEnabled", {
        enabled: false,
      })
    ).toMatchObject({ status: "approvalRequired", approvalId: "approval-1" });
    expect(approvals.requestApproval.mock.calls[0]?.[0]).toMatchObject({
      strong: true,
      reasons: ["strong"],
    });
    expect(state.writes).toEqual([]);
  });

  it("turns MCP off on a strong approval: the endpoint's switch reads off from the next call", async () => {
    expect(await isMcpEnabled()).toBe(true);
    approved(true);
    expect(
      await runAgentAction(caller(admin), "admin.setMcpEnabled", {
        enabled: false,
      })
    ).toMatchObject({ status: "ok", output: { enabled: false } });
    expect(state.writes).toContainEqual({
      op: "update",
      table: "instance_settings",
      values: { mcpEnabled: false },
    });
    // server/routes/mcp answers 404 while this reads false.
    expect(await isMcpEnabled()).toBe(false);
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "instance.mcpToggled",
        actorId: ME,
        data: expect.objectContaining({
          enabled: "false",
          viaChannel: "mcp",
          approvalId: "approval-7",
        }),
      }),
    ]);
  });

  it("refuses an approval decided without a strong sign-in", async () => {
    approved(false);
    expect(
      await runAgentAction(caller(admin), "admin.setMcpEnabled", {
        enabled: false,
      })
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
    expect(state.writes).toEqual([]);
    expect(await isMcpEnabled()).toBe(true);
  });
});

describe("strong writes", () => {
  const destination = {
    endpoint: "https://s3.acme.test",
    region: "eu-1",
    bucket: "acme-backups-2",
    accessKeyId: "AKIAACME",
    secretKey: S3_SECRET,
    forcePathStyle: true,
    keyPrefix: null,
  };

  it("refuses an engineer before any approval", async () => {
    for (const [id, input] of [
      ["admin.runBackup", {}],
      ["admin.saveBackupDestination", destination],
      ["admin.rotateSshKey", {}],
      ["admin.setMcpEnabled", { enabled: false }],
      ["admin.deleteJiraConnection", { connectionId: JIRA }],
    ] as const) {
      expect(
        await runAgentAction(caller(engineer), id, input),
        id
      ).toMatchObject({ status: "refused", code: "forbidden" });
    }
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("shows the destination's secret key only as changed in the approval", async () => {
    expect(
      await runAgentAction(
        caller(admin),
        "admin.saveBackupDestination",
        destination
      )
    ).toMatchObject({ status: "approvalRequired" });
    const summary = action("admin.saveBackupDestination").summary(destination);
    expect(summary.params).toMatchObject({
      bucket: "acme-backups-2",
      secretKey: "[changed]",
    });
    expect(JSON.stringify(summary)).not.toContain(S3_SECRET);
  });

  it("saves the destination on a strong approval: the secret stored encrypted, never answered or recorded", async () => {
    approved(true);
    const result = await runAgentAction(
      caller(admin),
      "admin.saveBackupDestination",
      destination
    );
    expect(result).toMatchObject({
      status: "ok",
      output: { destination: { bucket: "acme-backups-2", secretSet: true } },
    });
    expect(state.writes).toContainEqual(
      expect.objectContaining({
        op: "update",
        table: "instance_settings",
        values: expect.objectContaining({ backupS3SecretKey: "ciphertext" }),
      })
    );
    expect(JSON.stringify(result)).not.toContain(S3_SECRET);
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "instance.backupDestinationChanged",
        data: expect.objectContaining({ state: "set", viaChannel: "mcp" }),
      }),
    ]);
    expect(JSON.stringify(state.activity)).not.toContain(S3_SECRET);
  });

  it("probes a destination on a strong approval, the stored secret only for the stored location", async () => {
    approved(true);
    const { secretKey: _secret, ...withoutSecret } = destination;
    expect(
      await runAgentAction(caller(admin), "admin.testBackupDestination", {
        ...withoutSecret,
        bucket: "acme-backups",
      })
    ).toMatchObject({ status: "ok", output: { ok: true } });
    expect(state.s3).toEqual([
      expect.objectContaining({
        bucket: "acme-backups",
        secretKey: "decrypted:stored-ciphertext",
      }),
    ]);
    // The probe sent a secret: recorded with the agent and its approval.
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "instance.backupDestinationTested",
        data: expect.objectContaining({
          bucket: "acme-backups",
          ok: "true",
          viaChannel: "mcp",
          approvalId: "approval-7",
        }),
      }),
    ]);
    expect(JSON.stringify(state.activity)).not.toContain("stored-ciphertext");
    state.activity.length = 0;
    expect(
      await runAgentAction(
        caller(admin),
        "admin.testBackupDestination",
        withoutSecret
      )
    ).toMatchObject({
      status: "refused",
      code: "s3SecretRequiredForLocationChange",
    });
    expect(state.s3).toHaveLength(1);
    expect(state.writes).toEqual([]);
    expect(state.activity).toEqual([]);
  });

  it("clears the destination only after a strong, irreversible approval", async () => {
    await runAgentAction(caller(admin), "admin.clearBackupDestination", {});
    expect(approvals.requestApproval.mock.calls[0]?.[0]).toMatchObject({
      reasons: ["irreversible", "strong"],
    });
    approved(true);
    expect(
      await runAgentAction(caller(admin), "admin.clearBackupDestination", {})
    ).toMatchObject({ status: "ok", output: { success: true } });
    expect(state.activity[0]).toMatchObject({
      action: "instance.backupDestinationChanged",
      data: expect.objectContaining({
        state: "cleared",
        approvalId: "approval-7",
      }),
    });
  });

  it("queues a backup on a strong approval, recorded with the agent", async () => {
    approved(true);
    expect(
      await runAgentAction(caller(admin), "admin.runBackup", {})
    ).toMatchObject({ status: "ok", output: { queued: true } });
    expect(state.enqueued[0]).toMatchObject({ name: "instance/backup.run" });
    expect(state.activity[0]).toMatchObject({
      action: "instance.backupRequested",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
  });

  it("refuses a second backup while one runs with backupAlreadyRunning", async () => {
    const archive = await import("@/lib/instance-backup/archive");
    vi.mocked(archive.isBackupRunning).mockResolvedValueOnce(true);
    approved(true);
    expect(
      await runAgentAction(caller(admin), "admin.runBackup", {})
    ).toMatchObject({ status: "refused", code: "backupAlreadyRunning" });
    expect(state.enqueued).toEqual([]);
  });

  it("enqueues the key rotation like the page and answers the job's id", async () => {
    approved(true);
    expect(
      await runAgentAction(caller(admin), "admin.rotateSshKey", {})
    ).toMatchObject({ status: "ok", output: { queued: true, jobId: JOB } });
    expect(state.enqueued).toEqual([
      {
        name: "server-key-rotate",
        data: { keyJobId: JOB },
        options: { jobId: JOB },
      },
    ]);
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "instance.sshKeyJobRequested",
        entityId: JOB,
        data: expect.objectContaining({ kind: "rotate", viaChannel: "mcp" }),
      }),
    ]);
  });

  it("refuses a key job while one is open with keyJobRunning", async () => {
    const { db } = await import("@/lib/db");
    approved(true);
    // The unique open-job index: the insert returns no row.
    const insert = vi.spyOn(db, "insert").mockReturnValueOnce({
      values: () => ({
        onConflictDoNothing: () => ({ returning: async () => [] }),
      }),
    } as never);
    expect(
      await runAgentAction(caller(admin), "admin.moveAllToKey", {})
    ).toMatchObject({ status: "refused", code: "keyJobRunning" });
    expect(state.enqueued).toEqual([]);
    insert.mockRestore();
  });

  it("saves the Assistant settings with the key write-only", async () => {
    const input = { apiKey: LLM_KEY, dailyCapUsd: 10 };
    const summary = action("admin.saveAssistantSettings").summary(input);
    expect(summary.params).toMatchObject({
      apiKey: "[changed]",
      dailyCapUsd: 10,
    });
    expect(JSON.stringify(summary)).not.toContain(LLM_KEY);

    approved(true);
    const result = await runAgentAction(
      caller(admin),
      "admin.saveAssistantSettings",
      input
    );
    expect(result).toMatchObject({ status: "ok", output: { saved: true } });
    expect(state.writes).toContainEqual(
      expect.objectContaining({
        values: expect.objectContaining({
          assistantApiKey: "ciphertext",
          assistantDailyCapUsd: "10.00",
        }),
      })
    );
    expect(state.activity[0]).toMatchObject({
      action: "assistant.configured",
      data: expect.objectContaining({ keyChanged: "true", viaChannel: "mcp" }),
    });
    expect(JSON.stringify(state.activity)).not.toContain(LLM_KEY);
  });

  it("refuses to enable an incomplete Assistant with assistantSettingsIncomplete", async () => {
    state.tables.set("instance_settings", [
      settingsRow({ assistantEnabled: false, assistantApiKey: null }),
    ]);
    approved(true);
    expect(
      await runAgentAction(caller(admin), "admin.saveAssistantSettings", {
        enabled: true,
      })
    ).toMatchObject({ status: "refused", code: "assistantSettingsIncomplete" });
  });

  it("answers a failed Assistant settings save with its code", async () => {
    approved(true);
    state.failUpdate = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      await runAgentAction(caller(admin), "admin.saveAssistantSettings", {
        dailyCapUsd: 10,
      })
    ).toMatchObject({ status: "refused", code: "assistantSettingsSaveFailed" });
    expect(state.activity).toEqual([]);
  });

  it("changes a CI connection's tokens as changed or removed, never their values", async () => {
    state.tables.set("ci_connections", [ciRow()]);
    const input = { connectionId: CI, apiToken: CI_TOKEN, forgeToken: "" };
    const summary = action("admin.updateCiConnection").summary(input);
    expect(summary.params).toMatchObject({
      apiToken: "[changed]",
      forgeToken: "[removed]",
    });
    approved(true);
    const result = await runAgentAction(
      caller(admin),
      "admin.updateCiConnection",
      input
    );
    expect(result).toMatchObject({
      status: "ok",
      output: { connection: { id: CI, hasApiToken: true } },
    });
    expect(JSON.stringify(result)).not.toContain(CI_TOKEN);
    expect(state.activity[0]).toMatchObject({
      action: "ciConnection.updated",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
    expect(JSON.stringify(state.activity)).not.toContain(CI_TOKEN);
  });

  it("refuses a CI base URL change without the token with its code", async () => {
    state.tables.set("ci_connections", [ciRow()]);
    approved(true);
    expect(
      await runAgentAction(caller(admin), "admin.updateCiConnection", {
        connectionId: CI,
        baseUrl: "https://other-ci.acme.test",
      })
    ).toMatchObject({ status: "refused", code: "ciTokenRequiredForUrlChange" });
  });

  it("adds a Jira site on a strong approval, answering the safe row without the webhook secret", async () => {
    approved(true);
    const result = await runAgentAction(
      caller(admin),
      "admin.createJiraConnection",
      {
        name: "acme-jira",
        baseUrl: "https://acme.atlassian.net",
        flavor: "cloud",
        email: "bot@acme.test",
        apiToken: JIRA_TOKEN,
      }
    );
    expect(result).toMatchObject({
      status: "ok",
      output: { connection: { name: "acme-jira", hasToken: true } },
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain(JIRA_TOKEN);
    expect(text).not.toContain("webhookSecret");
    expect(state.activity[0]).toMatchObject({
      action: "jiraConnection.created",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
    expect(JSON.stringify(state.activity)).not.toContain(JIRA_TOKEN);
  });

  it("refuses a cloud site without an email before any approval", async () => {
    expect(
      await runAgentAction(caller(admin), "admin.createJiraConnection", {
        name: "acme-jira",
        baseUrl: "https://acme.atlassian.net",
        flavor: "cloud",
        apiToken: JIRA_TOKEN,
      })
    ).toMatchObject({ status: "refused" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("deletes a Jira site only after a strong, irreversible approval", async () => {
    state.tables.set("jira_connections", [jiraRow()]);
    await runAgentAction(caller(admin), "admin.deleteJiraConnection", {
      connectionId: JIRA,
    });
    expect(approvals.requestApproval.mock.calls[0]?.[0]).toMatchObject({
      reasons: ["irreversible", "strong"],
    });
    approved(true);
    expect(
      await runAgentAction(caller(admin), "admin.deleteJiraConnection", {
        connectionId: JIRA,
      })
    ).toMatchObject({ status: "ok", output: { deleted: true } });
    expect(state.activity[0]).toMatchObject({
      action: "jiraConnection.deleted",
      data: expect.objectContaining({ approvalId: "approval-7" }),
    });
  });

  it("removes the logo after a strong, irreversible approval, recorded with the agent", async () => {
    state.tables.set("instance_brand_logos", [
      { theme: "light", type: "image/png" },
    ]);
    approved(true);
    expect(
      await runAgentAction(caller(admin), "admin.removeBrandLogo", {
        theme: "light",
      })
    ).toMatchObject({ status: "ok" });
    expect(state.activity[0]).toMatchObject({
      action: "instance.brandingChanged",
      data: expect.objectContaining({ logoChanged: "true", viaChannel: "mcp" }),
    });
  });
});

describe("the refusal codes", () => {
  it.each(["ar", "en", "es", "id", "zh"])(
    "words every code the admin actions can emit in %s",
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
