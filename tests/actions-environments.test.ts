import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import {
  type ActionContext,
  type ActionDefinition,
  type EnvironmentKind,
  SUMMARY_SECRET_CHANGED,
  SUMMARY_VALUE_REMOVED,
} from "@/lib/actions/types";
import type { WriteVia } from "@/lib/activity";
import type { ProjectRole } from "@/lib/permissions";

// The Environments area for agents (batch 12a Task 11): the scope-taking
// cores behind creating, editing and deleting an environment, its teardown,
// domain, storage and the database access toggles enforce the UI's
// permission, and what the UI asks a strong sign-in for stands only on a
// consumed approval decided with a strong sign-in (read back from the
// store, never assumed); a teardown's approval is its typed confirm. The
// actions classify per the approval rule, summaries name the environment
// without a secret, and every write records the agent's via. The database,
// queue, Cloudflare and teardown repositories are stand-ins; the session
// routes keep their own suites (environment-*-api, environment-delete, …).

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const PROJECT_ID = "0197f3a0-1b2c-7def-8000-0123456789f1";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const SERVER_ID = "0197f3a0-1b2c-7def-8000-0123456789c2";
const ZONE_ID = "0197f3a0-1b2c-7def-8000-0123456789c5";
const RUN_ID = "0197f3a0-1b2c-7def-8000-0123456789c1";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};
// A consumed approval as the runner hands it to a core: its id and the
// proof of its call (action, input hash) the store checks.
const PROOF = { actionId: "acme.action", inputHash: "hash-7" };
const APPROVED = { ...VIA, approvalId: "approval-7", approvalProof: PROOF };
const SECRET = "s3cr3t-value";

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  kind: "dev" as string | null,
  activity: [] as Record<string, unknown>[],
  rows: {} as Record<string, Row[]>,
  deleted: [] as string[],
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
// Selects answer the table's rows (the environment row by default), deletes
// and updates the same; inserts answer what they insert.
vi.mock("@/lib/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const rowsOf = (table: unknown) => {
    const name = getTableName(table as never);
    if (name === "environments") {
      return [
        {
          id: ENV_ID,
          projectId: PROJECT_ID,
          kind: state.kind,
          name: "ACME QA",
          slug: "qa",
        },
      ];
    }
    return state.rows[name] ?? [];
  };
  const query = (rows: () => unknown[]) => {
    const q: Record<string, unknown> = {};
    for (const m of [
      "where",
      "limit",
      "orderBy",
      "innerJoin",
      "leftJoin",
      "for",
      "returning",
      "onConflictDoUpdate",
      "onConflictDoNothing",
    ]) {
      q[m] = () => q;
    }
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => void) =>
      Promise.resolve(rows()).then(resolve, reject);
    return q;
  };
  const handle: Record<string, unknown> = {
    select: () => ({ from: (table: unknown) => query(() => rowsOf(table)) }),
    insert: () => ({
      values: (values: Row) =>
        query(() => [{ ...values, updatedAt: new Date(0) }]),
    }),
    delete: (table: unknown) => {
      state.deleted.push(getTableName(table as never));
      return query(() => rowsOf(table));
    },
    update: (table: unknown) => ({ set: () => query(() => rowsOf(table)) }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(handle),
  };
  return { db: handle, pgClient: vi.fn() };
});
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));

// The approval the call consumed, as the store reads it back.
const consumed = vi.hoisted(() => ({
  consumedApproval: vi.fn(
    async (): Promise<{ strong: boolean } | null> => null
  ),
}));
vi.mock("@/lib/approvals/consumed", () => consumed);
const approvals = vi.hoisted(() => ({
  requestApproval: vi.fn(async () => ({
    id: "approval-1",
    url: "https://ops.example.com/approvals/approval-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
    reused: false,
  })),
  consumeApproval: vi.fn(
    async (): Promise<{ status: string; id?: string }> => ({ status: "none" })
  ),
  peekApproval: vi.fn(async () => "none"),
}));
vi.mock("@/lib/approvals/store", () => approvals);

vi.mock("@/lib/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environments")>()),
  loadEnvironmentWithServers: vi.fn(async () => null),
  environmentName: vi.fn(async () => "ACME QA"),
}));
const teardown = vi.hoisted(() => ({
  loadTeardownSubject: vi.fn(),
  teardownState: vi.fn(),
  environmentBusy: vi.fn(async () => false),
  startTeardownRun: vi.fn(async () => ({ runId: RUN_ID })),
  saveTeardownSteps: vi.fn(async () => {}),
  listTeardownSteps: vi.fn(
    async (): Promise<
      { kind: string; status: string; lastError: string }[]
    > => []
  ),
  latestTeardownRunId: vi.fn(async () => RUN_ID),
  cancelTeardownSteps: vi.fn(async () => ({ canceled: true })),
  confirmTeardownEscrowedDeletion: vi.fn(async () => {}),
}));
vi.mock("@/lib/teardown/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/teardown/repository")>()),
  ...teardown,
}));
vi.mock("@/lib/teardown/plan", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/teardown/plan")>()),
  buildTeardownPlan: vi.fn(async () => ({
    steps: [{ kind: "delete_environment", params: {} }],
  })),
}));
vi.mock("@/lib/teardown/guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/teardown/guard")>()),
  holdEnvironmentExclusive: async () => {},
  tearingDownIn: async () => false,
  teardownBlocks: async () => false,
}));
const jobs = vi.hoisted(() => ({
  enqueue: vi.fn(async () => {}),
  pendingJobData: vi.fn(async () => []),
}));
vi.mock("@/lib/queue", () => jobs);
vi.mock("@/lib/db-client/registry", () => ({
  closeDbClientSessions: vi.fn(async () => {}),
}));
vi.mock("@/lib/run-progress", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/run-progress")>()),
  failRun: vi.fn(async () => {}),
}));
const s3 = vi.hoisted(() => ({
  testS3Connection: vi.fn(
    async (): Promise<{ ok: true } | { ok: false; message: string }> => ({
      ok: true,
    })
  ),
}));
vi.mock("@/lib/explorer/s3", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/explorer/s3")>()),
  ...s3,
}));
vi.mock("@/lib/environment-storage", () => ({
  drainLegacyConnections: async () => {},
}));
vi.mock("@/lib/restricted-targets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/restricted-targets")>()),
  overlapsBackupDestination: async () => false,
}));
vi.mock("@/lib/secrets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/secrets")>()),
  encryptSecret: (value: string) => `enc:${value.length}`,
  encryptNullable: (value: string | null | undefined) =>
    value ? `enc:${value.length}` : null,
}));
const domains = vi.hoisted(() => ({
  getEnvironmentRow: vi.fn(async () => ({ name: "ACME QA", entryPort: null })),
  getDomain: vi.fn(async (): Promise<Row | null> => null),
  getDomainView: vi.fn(async () => null),
  hasProvisioningProgress: vi.fn(async () => false),
  listDeployServerIds: vi.fn(async () => [SERVER_ID]),
  getRemoteTunnelByServer: vi.fn(async () => ({
    id: "tunnel-row-1",
    originHost: "10.0.0.5",
  })),
  getZone: vi.fn(async () => ({ id: ZONE_ID, name: "example.com" })),
  hostnameTakenByOther: vi.fn(async () => false),
  listZones: vi.fn(async () => [{ id: ZONE_ID, name: "example.com" }]),
  saveDomain: vi.fn(async () => "saved"),
  deleteDomain: vi.fn(async () => true),
  listRemoteTunnels: vi.fn(
    async (): Promise<{ id: string; name: string; serverName: string }[]> => []
  ),
}));
vi.mock("@/lib/domains/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domains/repository")>()),
  ...domains,
}));
vi.mock("@/server/services/preflight-repository", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/server/services/preflight-repository")
  >()),
  listEntryPortsOnServer: async () => [],
}));

// The project and environment names an agent's input resolves.
vi.mock("@/lib/assistant/viewer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/viewer")>()),
  loadProjectEntries: vi.fn(async () => [
    {
      id: PROJECT_ID,
      key: "ACME",
      name: "Acme",
      group: null,
      description: null,
    },
  ]),
}));
vi.mock("@/lib/environment-slug", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environment-slug")>()),
  resolveEnvironmentBySlug: vi.fn(async (projectId: string, slug: string) =>
    projectId === PROJECT_ID && slug === "qa"
      ? {
          environment: { id: ENV_ID, projectId: PROJECT_ID, slug: "qa" },
          canonicalSlug: "qa",
          viaAlias: false,
        }
      : null
  ),
}));

const environments = await import("@/server/services/environments");
const teardownService = await import("@/server/services/environment-teardown");
const domainService = await import("@/server/services/environment-domains");
const storageService = await import("@/server/services/environment-storage");
const assistantDb = await import("@/server/services/environment-assistant-db");
const dbClientAccess = await import("@/server/services/db-client-access");
const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { permissionFor } = await import("@/lib/actions/permission");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");
const { canonicalInputHash } = await import("@/lib/actions/input-hash");

function scopeOf(role: ProjectRole | null, orgRole = "engineer"): AccessScope {
  return {
    userId: USER_ID,
    orgRole: (role === "qa" ? "qa" : orgRole) as AccessScope["orgRole"],
    projectRoles: role ? { [PROJECT_ID]: role } : {},
    seesAllProjects: orgRole === "admin",
  };
}
const engineer = scopeOf("engineer");
const admin = scopeOf("engineer", "admin");

const subject = (extra: Row = {}) => ({
  name: "ACME QA",
  kind: state.kind,
  hasEscrowedVariables: false,
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  state.kind = "dev";
  state.activity = [];
  state.rows = {};
  state.deleted = [];
  consumed.consumedApproval.mockResolvedValue(null);
  teardown.loadTeardownSubject.mockImplementation(async () => subject());
  teardown.teardownState.mockResolvedValue({
    running: false,
    progressed: false,
    planned: true,
  });
});

/** A strong (or weak) approval the store reads back for approval-7. */
function approval(strong: boolean) {
  consumed.consumedApproval.mockResolvedValue({ strong });
}

const STRONG_REFUSAL = { status: 403, code: "strong_sign_in_required" };
const STORAGE = {
  endpoint: "https://s3.example.com",
  region: "us-east-1",
  bucket: "acme-qa",
  accessKeyId: "AKIAEXAMPLE",
  secretKey: SECRET,
  forcePathStyle: true,
};
const TUNNEL_ID = "0197f3a0-1b2c-7def-8000-0123456789c6";
const ADOPTED = {
  hostname: "app.acme.example.com",
  remoteTunnelId: TUNNEL_ID,
  service: "http://10.0.0.5:8100",
};

// --- the scope cores: the UI's permission, role × action ---------------------

type Core = {
  needs: string;
  allowed: readonly ProjectRole[];
  call(scope: AccessScope): Promise<unknown>;
};

const CORES: Record<string, Core> = {
  getTeardownFor: {
    needs: "project:read",
    allowed: ["engineer", "qa", "viewer"],
    call: (s) => teardownService.getTeardownFor(s, ENV_ID),
  },
  startTeardownFor: {
    needs: "environment:delete",
    allowed: ["engineer"],
    call: (s) => teardownService.startTeardownFor(s, ENV_ID, {}, APPROVED),
  },
  retryTeardownFor: {
    needs: "environment:delete",
    allowed: ["engineer"],
    call: (s) => teardownService.retryTeardownFor(s, ENV_ID, {}, VIA),
  },
  cancelTeardownFor: {
    needs: "environment:delete",
    allowed: ["engineer"],
    call: (s) => teardownService.cancelTeardownFor(s, ENV_ID, VIA),
  },
  getEnvironmentDomainFor: {
    needs: "deploy:view",
    allowed: ["engineer", "qa", "viewer"],
    call: (s) => domainService.getEnvironmentDomainFor(s, ENV_ID),
  },
  putEnvironmentDomainFor: {
    needs: "deploy:configure",
    allowed: ["engineer"],
    call: (s) =>
      domainService.putEnvironmentDomainFor(
        s,
        ENV_ID,
        { kind: "external", hostname: "app.acme.example.org" },
        VIA
      ),
  },
  deleteEnvironmentDomainFor: {
    needs: "deploy:configure",
    allowed: ["engineer"],
    call: (s) => domainService.deleteEnvironmentDomainFor(s, ENV_ID, VIA),
  },
  getEnvironmentStorageFor: {
    needs: "project:read",
    allowed: ["engineer", "qa", "viewer"],
    call: (s) => storageService.getEnvironmentStorageFor(s, ENV_ID),
  },
};

const ROLES: readonly ProjectRole[] = ["engineer", "qa", "viewer"];

describe("the scope cores enforce the UI's permission", () => {
  const cases = Object.entries(CORES).flatMap(([name, core]) =>
    ROLES.map((role) => ({ name, role, core }))
  );

  it.each(cases)("$name as $role", async ({ core, role }) => {
    approval(false);
    const result = core.call(scopeOf(role));
    if (core.allowed.includes(role)) {
      await expect(result).resolves.not.toBeInstanceOf(Error);
    } else {
      await expect(result).rejects.toMatchObject({ status: 403 });
      expect(jobs.enqueue).not.toHaveBeenCalled();
      expect(domains.saveDomain).not.toHaveBeenCalled();
      expect(state.activity).toEqual([]);
    }
  });

  it.each(Object.keys(CORES))(
    "%s refuses a scope without the project as not found",
    async (name) => {
      await expect(CORES[name]?.call(scopeOf(null))).rejects.toMatchObject({
        status: 404,
      });
    }
  );
});

describe("what needs a strong sign-in stands on a strong approval only", () => {
  // Each core past its org gate: the refusal or call that follows it.
  const STRONG_CORES: Record<
    string,
    { call(scope: AccessScope, via: WriteVia): Promise<unknown> }
  > = {
    setAssistantDbAccessFor: {
      call: (s, via) =>
        assistantDb.setAssistantDbAccessFor(s, ENV_ID, true, via),
    },
    setDbClientAccessFor: {
      call: (s, via) =>
        dbClientAccess.setDbClientAccessFor(s, ENV_ID, true, via),
    },
    deleteEnvironmentFor: {
      call: (s, via) => environments.deleteEnvironmentFor(s, ENV_ID, {}, via),
    },
    saveEnvironmentStorageFor: {
      call: (s, via) =>
        storageService.saveEnvironmentStorageFor(
          s,
          ENV_ID,
          {
            endpoint: "https://s3.example.com",
            region: "us-east-1",
            bucket: "acme-qa",
            accessKeyId: "AKIAEXAMPLE",
            secretKey: SECRET,
            forcePathStyle: true,
          },
          via
        ),
    },
    removeEnvironmentStorageFor: {
      call: (s, via) =>
        storageService.removeEnvironmentStorageFor(s, ENV_ID, via),
    },
    testEnvironmentStorageFor: {
      call: (s, via) =>
        storageService.testEnvironmentStorageFor(s, ENV_ID, STORAGE, via),
    },
    adoptEnvironmentDomainFor: {
      call: (s, via) =>
        domainService.adoptEnvironmentDomainFor(s, ENV_ID, ADOPTED, via),
    },
  };

  it.each(Object.keys(STRONG_CORES))(
    "%s: refused without an approval, and on a weak one",
    async (name) => {
      const core = STRONG_CORES[name];
      await expect(core?.call(admin, VIA)).rejects.toMatchObject(
        STRONG_REFUSAL
      );
      approval(false);
      await expect(core?.call(admin, APPROVED)).rejects.toMatchObject(
        STRONG_REFUSAL
      );
      // An approval the store does not know (another person's, unused).
      consumed.consumedApproval.mockResolvedValue(null);
      await expect(core?.call(admin, APPROVED)).rejects.toMatchObject(
        STRONG_REFUSAL
      );
      expect(consumed.consumedApproval).toHaveBeenCalledWith(
        { id: "approval-7", ...PROOF },
        USER_ID
      );
      // An approval id without the proof of its call: never looked up.
      consumed.consumedApproval.mockClear();
      approval(true);
      await expect(
        core?.call(admin, { ...VIA, approvalId: "approval-7" })
      ).rejects.toMatchObject(STRONG_REFUSAL);
      expect(consumed.consumedApproval).not.toHaveBeenCalled();
      expect(state.activity).toEqual([]);
    }
  );

  it("passes the gate on a strong approval of an admin, never of an engineer", async () => {
    approval(true);
    // The access toggles then look for the database service (none here).
    await expect(
      assistantDb.setAssistantDbAccessFor(admin, ENV_ID, true, APPROVED)
    ).rejects.toMatchObject({ status: 409, code: "assistantDbNoDatabase" });
    await expect(
      dbClientAccess.setDbClientAccessFor(admin, ENV_ID, false, APPROVED)
    ).rejects.toMatchObject({ status: 409, code: "dbClientNoDatabase" });
    // server:manage is the org admin's (and infra's).
    await expect(
      assistantDb.setAssistantDbAccessFor(engineer, ENV_ID, true, APPROVED)
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      environments.deleteEnvironmentFor(engineer, ENV_ID, {}, APPROVED)
    ).rejects.toMatchObject({ status: 403 });
  });

  it("removes an environment from Menara and records the via and approval", async () => {
    approval(true);
    state.rows.environment_variables = [{ name: "API_TOKEN", escrow: false }];
    await expect(
      environments.deleteEnvironmentFor(admin, ENV_ID, {}, APPROVED)
    ).resolves.toMatchObject({ success: true });
    expect(state.deleted).toContain("environments");
    expect(state.activity).toEqual([
      expect.objectContaining({
        actorId: USER_ID,
        action: "environment.deletedWithVariables",
        data: expect.objectContaining({
          viaClient: "ACME Agent",
          approvalId: "approval-7",
        }),
      }),
    ]);
  });

  it("records the removal with the via even without variables", async () => {
    approval(true);
    await expect(
      environments.deleteEnvironmentFor(admin, ENV_ID, {}, APPROVED)
    ).resolves.toMatchObject({ success: true });
    expect(state.activity).toEqual([
      expect.objectContaining({
        actorId: USER_ID,
        action: "environment.deleted",
        entityId: ENV_ID,
        data: expect.objectContaining({
          environment: "ACME QA",
          viaClient: "ACME Agent",
          approvalId: "approval-7",
        }),
      }),
    ]);
  });

  it("adopts a published hostname only on an admin's strong approval", async () => {
    approval(true);
    await expect(
      domainService.adoptEnvironmentDomainFor(
        engineer,
        ENV_ID,
        ADOPTED,
        APPROVED
      )
    ).rejects.toMatchObject({ status: 403 });
    // Past the gate: the environment already has a domain.
    domains.getDomain.mockResolvedValueOnce({ hostname: "old.example.com" });
    await expect(
      domainService.adoptEnvironmentDomainFor(admin, ENV_ID, ADOPTED, APPROVED)
    ).rejects.toMatchObject({ status: 409, code: "domainProvisioned" });
  });

  it("probes storage on a strong approval, the probe's answer only", async () => {
    approval(true);
    s3.testS3Connection.mockResolvedValueOnce({
      ok: false,
      message: "NoSuchBucket",
    });
    await expect(
      storageService.testEnvironmentStorageFor(
        engineer,
        ENV_ID,
        STORAGE,
        APPROVED
      )
    ).resolves.toEqual({
      ok: false,
      code: "s3ProbeFailed",
      message: "NoSuchBucket",
    });
    expect(s3.testS3Connection).toHaveBeenCalledWith(
      expect.objectContaining({ bucket: "acme-qa", secretKey: SECRET })
    );
    expect(state.activity).toEqual([]);
  });

  it("deletes escrowed variables only on an admin's strong approval", async () => {
    approval(true);
    state.rows.environment_variables = [{ name: "DATA_KEY", escrow: true }];
    await expect(
      environments.deleteEnvironmentFor(admin, ENV_ID, {}, APPROVED)
    ).rejects.toMatchObject({
      status: 409,
      code: "environmentHasEscrowedVariables",
    });
    await expect(
      environments.deleteEnvironmentFor(
        { ...admin, orgRole: "infra" },
        ENV_ID,
        { confirmEscrowedDeletion: true },
        APPROVED
      )
    ).rejects.toMatchObject({ code: "environmentHasEscrowedVariables" });
    await expect(
      environments.deleteEnvironmentFor(
        admin,
        ENV_ID,
        { confirmEscrowedDeletion: true },
        APPROVED
      )
    ).resolves.toMatchObject({ success: true });
  });

  it("marks an environment production only on an admin's strong approval", async () => {
    const { loadEnvironmentWithServers } = await import("@/lib/environments");
    vi.mocked(loadEnvironmentWithServers).mockResolvedValue({
      id: ENV_ID,
      projectId: PROJECT_ID,
      name: "ACME QA",
      slug: "qa",
      kind: "dev",
      ownerId: null,
      url: null,
      // An environment made through the form always has a backend.
      services: [{ role: "backend", serverId: "server-old" }],
    } as never);
    const mark = (scope: AccessScope, via: typeof VIA) =>
      environments.updateEnvironmentFor(scope, ENV_ID, { kind: "prod" }, via);
    await expect(mark(engineer, APPROVED)).rejects.toMatchObject({
      code: "environmentKindProductionAdminOnly",
    });
    await expect(mark(admin, VIA)).rejects.toMatchObject({
      code: "environmentKindProductionAdminOnly",
    });
    approval(false);
    await expect(mark(admin, APPROVED)).rejects.toMatchObject({
      code: "environmentKindProductionAdminOnly",
    });
    approval(true);
    await expect(mark(admin, APPROVED)).resolves.toMatchObject({
      success: true,
    });
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "environment.updated",
        data: expect.objectContaining({
          viaClient: "ACME Agent",
          approvalId: "approval-7",
        }),
      }),
    ]);
    // A rebind past the first deploy needs server:manage on a strong one.
    approval(false);
    state.rows.deployments = [{ id: "deployment-1" }];
    await expect(
      environments.updateEnvironmentFor(
        admin,
        ENV_ID,
        { backendServerId: SERVER_ID },
        APPROVED
      )
    ).rejects.toMatchObject(STRONG_REFUSAL);
  });

  it("saves storage on a strong approval, never returning the secret", async () => {
    approval(true);
    const saved = await storageService.saveEnvironmentStorageFor(
      engineer,
      ENV_ID,
      {
        endpoint: "https://s3.example.com",
        region: "us-east-1",
        bucket: "acme-qa",
        accessKeyId: "AKIAEXAMPLE",
        secretKey: SECRET,
        forcePathStyle: true,
      },
      APPROVED
    );
    expect(saved).toMatchObject({ bucket: "acme-qa", hasSecret: true });
    expect(JSON.stringify(saved)).not.toContain(SECRET);
    expect(saved).not.toHaveProperty("secretKey");
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "storage.configured",
        data: expect.objectContaining({
          viaChannel: "mcp",
          approvalId: "approval-7",
        }),
      }),
    ]);
    expect(JSON.stringify(state.activity)).not.toContain(SECRET);
  });

  it("publishes a domain without Access only on an admin's strong approval", async () => {
    const tunnel = {
      kind: "tunnel" as const,
      zoneId: ZONE_ID,
      label: "acme-qa",
      accessPolicyId: null,
      entryPort: 8100,
    };
    await expect(
      domainService.putEnvironmentDomainFor(admin, ENV_ID, tunnel, VIA)
    ).rejects.toMatchObject({ status: 403, code: "domainPublicForbidden" });
    approval(false);
    await expect(
      domainService.putEnvironmentDomainFor(admin, ENV_ID, tunnel, APPROVED)
    ).rejects.toMatchObject({ code: "domainPublicForbidden" });
    approval(true);
    await expect(
      domainService.putEnvironmentDomainFor(engineer, ENV_ID, tunnel, APPROVED)
    ).rejects.toMatchObject({ code: "domainPublicForbidden" });
    await expect(
      domainService.putEnvironmentDomainFor(admin, ENV_ID, tunnel, APPROVED)
    ).resolves.toEqual({ hostname: "acme-qa.example.com" });
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "environment.domain.update",
        data: expect.objectContaining({
          hostname: "acme-qa.example.com",
          approvalId: "approval-7",
        }),
      }),
    ]);
  });
});

describe("a teardown's approval is its typed confirm", () => {
  it("starts on an approved call and records the via", async () => {
    approval(false);
    await expect(
      teardownService.startTeardownFor(engineer, ENV_ID, {}, APPROVED)
    ).resolves.toEqual({ runId: RUN_ID });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      "environment/teardown.requested",
      { environmentId: ENV_ID, runId: RUN_ID }
    );
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "environment.teardownStarted",
        data: expect.objectContaining({
          runId: RUN_ID,
          viaClient: "ACME Agent",
          approvalId: "approval-7",
        }),
      }),
    ]);
  });

  it("never takes a proofless or unproven approval as the typed confirm", async () => {
    // The approval id alone (no proof of its call): not looked up.
    await expect(
      teardownService.startTeardownFor(
        engineer,
        ENV_ID,
        {},
        { ...VIA, approvalId: "approval-7" }
      )
    ).rejects.toMatchObject({ code: "confirmNameMismatch" });
    expect(consumed.consumedApproval).not.toHaveBeenCalled();
    // The store finds no consumed approval of this call (another action or
    // input, stale): no confirm either.
    consumed.consumedApproval.mockResolvedValue(null);
    await expect(
      teardownService.startTeardownFor(engineer, ENV_ID, {}, APPROVED)
    ).rejects.toMatchObject({ code: "confirmNameMismatch" });
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("refuses a call without a consumed approval as an unconfirmed name", async () => {
    await expect(
      teardownService.startTeardownFor(engineer, ENV_ID, {}, VIA)
    ).rejects.toMatchObject({ status: 422, code: "confirmNameMismatch" });
    // An approval id the store does not know confirms nothing.
    await expect(
      teardownService.startTeardownFor(engineer, ENV_ID, {}, APPROVED)
    ).rejects.toMatchObject({ code: "confirmNameMismatch" });
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("tears production down only on an admin's strong approval", async () => {
    state.kind = "prod";
    approval(true);
    await expect(
      teardownService.startTeardownFor(engineer, ENV_ID, {}, APPROVED)
    ).rejects.toMatchObject({ status: 403, code: "environmentIsProduction" });
    approval(false);
    await expect(
      teardownService.startTeardownFor(admin, ENV_ID, {}, APPROVED)
    ).rejects.toMatchObject({ code: "environmentIsProduction" });
    approval(true);
    await expect(
      teardownService.startTeardownFor(admin, ENV_ID, {}, APPROVED)
    ).resolves.toEqual({ runId: RUN_ID });
    expect(state.activity).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ production: "true" }),
      }),
    ]);
    await expect(
      teardownService.cancelTeardownFor(admin, ENV_ID, VIA)
    ).rejects.toMatchObject({ code: "environmentIsProduction" });
    await expect(
      teardownService.cancelTeardownFor(admin, ENV_ID, APPROVED)
    ).resolves.toEqual({ canceled: true });
  });

  it("deletes escrowed variables only on an integration admin's strong approval", async () => {
    teardown.loadTeardownSubject.mockImplementation(async () =>
      subject({ hasEscrowedVariables: true })
    );
    approval(false);
    await expect(
      teardownService.startTeardownFor(
        admin,
        ENV_ID,
        { confirmEscrowedDeletion: true },
        APPROVED
      )
    ).rejects.toMatchObject({ code: "environmentHasEscrowedVariables" });
    await expect(
      teardownService.retryTeardownFor(
        admin,
        ENV_ID,
        { confirmEscrowedDeletion: true },
        APPROVED
      )
    ).rejects.toMatchObject({ code: "environmentHasEscrowedVariables" });
    approval(true);
    await expect(
      teardownService.startTeardownFor(
        admin,
        ENV_ID,
        { confirmEscrowedDeletion: true },
        APPROVED
      )
    ).resolves.toEqual({ runId: RUN_ID });
    expect(teardown.saveTeardownSteps).toHaveBeenCalledWith(ENV_ID, [
      { kind: "delete_environment", params: { confirmEscrowedDeletion: true } },
    ]);
  });
});

// --- the actions -----------------------------------------------------------

function action(id: string): ActionDefinition {
  const def = getAction(id);
  if (!def) throw new Error(`no action ${id}`);
  return def;
}

const where = { project: "ACME", environment: "qa" };
const SERVER_MANAGE = { org: { server: ["manage"] } };
const ENV_DELETE = { project: { environment: ["delete"] } };

/**
 * The parity table: per action its tool name, the statement it needs on a
 * qa environment (and on prod when it differs), risk, strong sign-in (qa,
 * prod), an input and its summary params.
 */
const ACTIONS: Record<
  string,
  {
    tool: string;
    permission: unknown;
    onProd?: unknown;
    risk: "read" | "write" | "destructive";
    strong: [boolean, boolean];
    environment: "none" | "agentRule";
    input: Record<string, unknown>;
    params: Record<string, unknown>;
    /** The approval reasons on a qa environment. */
    onDev: string[];
  }
> = {
  "environments.create": {
    tool: "create_environment",
    permission: { project: { environment: ["create"] } },
    risk: "write",
    strong: [false, false],
    environment: "none",
    input: {
      project: "ACME",
      name: "ACME QA 2",
      kind: "dev",
      backendServerId: SERVER_ID,
      backendServiceType: "docker",
      backendServiceName: "acme-api",
      backendMockTimeApiKey: SECRET,
      hasDatabase: false,
      hasFrontend: false,
    },
    params: {
      project: "ACME",
      name: "ACME QA 2",
      kind: "dev",
      backendServerId: SERVER_ID,
      backendServiceType: "docker",
      backendServiceName: "acme-api",
      backendMockTimeApiKey: SUMMARY_SECRET_CHANGED,
      hasDatabase: "false",
      hasFrontend: "false",
    },
    onDev: [],
  },
  "environments.update": {
    tool: "update_environment",
    permission: { project: { environment: ["update"] } },
    risk: "write",
    strong: [false, false],
    environment: "agentRule",
    input: { ...where, name: "ACME QA (old)", url: "https://qa.example.com" },
    params: { ...where, name: "ACME QA (old)", url: "https://qa.example.com" },
    onDev: [],
  },
  "environments.delete": {
    tool: "delete_environment",
    permission: SERVER_MANAGE,
    risk: "destructive",
    strong: [true, true],
    environment: "agentRule",
    input: where,
    params: where,
    onDev: ["irreversible", "strong"],
  },
  "teardown.get": {
    tool: "get_teardown",
    permission: { project: { project: ["read"] } },
    risk: "read",
    strong: [false, false],
    environment: "agentRule",
    input: where,
    params: where,
    onDev: [],
  },
  "teardown.start": {
    tool: "start_teardown",
    permission: ENV_DELETE,
    onProd: SERVER_MANAGE,
    risk: "destructive",
    strong: [false, true],
    environment: "agentRule",
    input: where,
    params: where,
    onDev: ["irreversible"],
  },
  "teardown.retry": {
    tool: "retry_teardown",
    permission: ENV_DELETE,
    onProd: SERVER_MANAGE,
    risk: "write",
    strong: [false, true],
    environment: "agentRule",
    input: where,
    params: where,
    onDev: [],
  },
  "teardown.cancel": {
    tool: "cancel_teardown",
    permission: ENV_DELETE,
    onProd: SERVER_MANAGE,
    risk: "write",
    strong: [false, true],
    environment: "agentRule",
    input: where,
    params: where,
    onDev: [],
  },
  "domains.get": {
    tool: "get_environment_domain",
    permission: { project: { deploy: ["view"] } },
    risk: "read",
    strong: [false, false],
    environment: "agentRule",
    input: where,
    params: where,
    onDev: [],
  },
  "domains.accessPolicies": {
    tool: "list_domain_access_policies",
    permission: { project: { deploy: ["configure"] } },
    risk: "read",
    strong: [false, false],
    environment: "agentRule",
    input: where,
    params: where,
    onDev: [],
  },
  "domains.add": {
    tool: "set_environment_domain",
    permission: { project: { deploy: ["configure"] } },
    risk: "write",
    strong: [false, false],
    environment: "agentRule",
    input: {
      ...where,
      kind: "tunnel",
      zone: "example.com",
      label: "acme-qa",
      accessPolicyId: "policy-1",
      entryPort: 8100,
    },
    // The approval names the full hostname, not the label alone.
    params: {
      ...where,
      kind: "tunnel",
      hostname: "acme-qa.example.com",
      entryPort: 8100,
    },
    onDev: [],
  },
  "domains.adopt": {
    tool: "adopt_environment_domain",
    permission: SERVER_MANAGE,
    risk: "write",
    strong: [true, true],
    environment: "agentRule",
    input: {
      ...where,
      hostname: "app.acme.example.com",
      tunnel: "acme-tunnel",
      service: "http://10.0.0.5:8100",
    },
    params: {
      ...where,
      hostname: "app.acme.example.com",
      tunnel: "acme-tunnel",
      service: "http://10.0.0.5:8100",
    },
    onDev: ["strong"],
  },
  "storage.test": {
    tool: "test_environment_storage",
    permission: { project: { environment: ["update"] } },
    // No lasting effect, but a strong one (it uses the stored secret):
    // classified write so the strong approval is asked (reads never ask).
    risk: "write",
    strong: [true, true],
    environment: "agentRule",
    input: { ...where, ...STORAGE, endpoint: "https://ops:pw@s3.example.com" },
    params: {
      ...where,
      endpoint: "https://s3.example.com",
      region: "us-east-1",
      bucket: "acme-qa",
      accessKeyId: SUMMARY_SECRET_CHANGED,
      secretKey: SUMMARY_SECRET_CHANGED,
      forcePathStyle: "true",
    },
    onDev: ["strong"],
  },
  "domains.remove": {
    tool: "remove_environment_domain",
    permission: { project: { deploy: ["configure"] } },
    risk: "destructive",
    strong: [false, false],
    environment: "agentRule",
    input: where,
    params: where,
    onDev: ["irreversible"],
  },
  "storage.get": {
    tool: "get_environment_storage",
    permission: { project: { project: ["read"] } },
    risk: "read",
    strong: [false, false],
    environment: "agentRule",
    input: where,
    params: where,
    onDev: [],
  },
  "storage.update": {
    tool: "set_environment_storage",
    permission: { project: { environment: ["update"] } },
    risk: "write",
    strong: [true, true],
    environment: "agentRule",
    input: {
      ...where,
      endpoint: "https://ops:pw@s3.example.com",
      region: "us-east-1",
      bucket: "acme-qa",
      accessKeyId: "AKIAEXAMPLE",
      secretKey: SECRET,
      forcePathStyle: true,
    },
    params: {
      ...where,
      endpoint: "https://s3.example.com",
      region: "us-east-1",
      bucket: "acme-qa",
      accessKeyId: SUMMARY_SECRET_CHANGED,
      secretKey: SUMMARY_SECRET_CHANGED,
      forcePathStyle: "true",
    },
    onDev: ["strong"],
  },
  "storage.remove": {
    tool: "remove_environment_storage",
    permission: { project: { environment: ["update"] } },
    risk: "destructive",
    strong: [true, true],
    environment: "agentRule",
    input: where,
    params: where,
    onDev: ["irreversible", "strong"],
  },
  "assistantDb.enable": {
    tool: "enable_assistant_db_access",
    permission: SERVER_MANAGE,
    risk: "write",
    strong: [true, true],
    environment: "agentRule",
    input: where,
    params: where,
    onDev: ["strong"],
  },
  "assistantDb.disable": {
    tool: "disable_assistant_db_access",
    permission: SERVER_MANAGE,
    risk: "write",
    strong: [true, true],
    environment: "agentRule",
    input: where,
    params: where,
    onDev: ["strong"],
  },
  "dbClient.enableAccess": {
    tool: "enable_db_client_access",
    permission: SERVER_MANAGE,
    risk: "write",
    strong: [true, true],
    environment: "agentRule",
    input: where,
    params: where,
    onDev: ["strong"],
  },
  "dbClient.disableAccess": {
    tool: "disable_db_client_access",
    permission: SERVER_MANAGE,
    risk: "write",
    strong: [true, true],
    environment: "agentRule",
    input: where,
    params: where,
    onDev: ["strong"],
  },
};

const strongOn = (
  def: ActionDefinition,
  input: unknown,
  kind: EnvironmentKind
) =>
  typeof def.strong === "function" ? def.strong(input, { kind }) : def.strong;

describe("the environment actions", () => {
  it.each(Object.entries(ACTIONS))(
    "%s: tool name, permission, scope and classification",
    (id, expected) => {
      const def = action(id);
      expect(def.mcpName).toBe(expected.tool);
      expect(def.area).toBe("environments");
      expect(def.environment).toBe(expected.environment);
      expect(def.titleKey).toBe(`actions.${id}`);
      if (expected.environment === "agentRule") {
        expect(def.environmentOf).toBeTypeOf("function");
      } else {
        expect(def.projectOf).toBeTypeOf("function");
      }
      const input = def.input.parse(expected.input);
      const dev = { id: ENV_ID, kind: "dev" as const };
      const prod = { id: ENV_ID, kind: "prod" as const };
      expect(permissionFor(def, input, dev)).toEqual(expected.permission);
      expect(permissionFor(def, input, prod)).toEqual(
        expected.onProd ?? expected.permission
      );
      const risk = typeof def.risk === "function" ? def.risk(input) : def.risk;
      expect(risk).toBe(expected.risk);
      expect([
        strongOn(def, input, "dev"),
        strongOn(def, input, "prod"),
      ]).toEqual(expected.strong);
      expect(actionScope(def)).toBe(
        expected.risk === "read" ? "read" : "environments:write"
      );
      const caller =
        "org" in (expected.permission as object) ? admin : engineer;
      expect(needsApproval(def, input, { kind: "dev" }, caller)).toEqual({
        needed: expected.onDev.length > 0,
        reasons: expected.onDev,
      });
    }
  );

  it.each(Object.entries(ACTIONS))(
    "%s: the summary names the environment and carries no secret",
    (id, expected) => {
      const def = action(id);
      const summary = def.summary(def.input.parse(expected.input));
      expect(summary.titleKey).toBe(`actions.${id}`);
      expect(summary.params).toEqual(expected.params);
      if ("environment" in expected.input) {
        expect(summary.target).toBe("ACME/qa");
        expect(summary.environment).toBe("qa");
      } else {
        expect(summary.target).toBe("ACME");
      }
      expect(JSON.stringify(summary)).not.toContain(SECRET);
      expect(JSON.stringify(summary)).not.toContain("AKIAEXAMPLE");
      expect(JSON.stringify(summary)).not.toContain("ops:pw");
    }
  );

  it("declares the inputs that set a secret as write-only", () => {
    const secrets = ["dbPassword", "backendMockTimeApiKey"];
    expect(action("environments.create").writeOnlyInputs).toEqual(secrets);
    expect(action("environments.update").writeOnlyInputs).toEqual(secrets);
    expect(action("storage.update").writeOnlyInputs).toEqual(["secretKey"]);
    expect(action("storage.test").writeOnlyInputs).toEqual(["secretKey"]);
  });

  it("shows a prod update's new values on its approval, secrets only as changed", () => {
    const def = action("environments.update");
    const summary = def.summary(
      def.input.parse({
        ...where,
        kind: "prod",
        dbUser: "acme_admin",
        dbPassword: SECRET,
        url: "https://qa.example.com/app?token=t0k3n#x",
        backendMockTimeApiUrl:
          "https://clock:pw@qa.example.com/mock-time?token=t0k3n",
        backendMockTimeApiKey: null,
      })
    );
    expect(summary.params).toEqual({
      ...where,
      kind: "prod",
      dbUser: "acme_admin",
      dbPassword: SUMMARY_SECRET_CHANGED,
      url: "https://qa.example.com/app",
      backendMockTimeApiUrl: "https://qa.example.com/mock-time",
      backendMockTimeApiKey: SUMMARY_VALUE_REMOVED,
    });
    expect(JSON.stringify(summary)).not.toMatch(
      new RegExp(`${SECRET}|pw@|t0k3n`)
    );
    // The storage endpoint too: origin and path, no query.
    const storage = action("storage.update");
    expect(
      storage.summary(
        storage.input.parse({
          ...where,
          ...STORAGE,
          endpoint: "https://s3.example.com/?X-Amz-Signature=t0k3n",
        })
      ).params.endpoint
    ).toBe("https://s3.example.com");
  });

  it("titles every action in 5 locales", () => {
    for (const locale of ["ar", "en", "es", "id", "zh"]) {
      const messages = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as Record<string, Record<string, Record<string, string>>>;
      for (const id of Object.keys(ACTIONS)) {
        const [area = "", verb = ""] = id.split(".");
        expect(messages.actions?.[area]?.[verb], `${locale} ${id}`).toMatch(
          /\S/
        );
      }
    }
  });

  it("asks a strong sign-in for a rebind or a production mark change", () => {
    const update = action("environments.update");
    const strong = (input: Record<string, unknown>, kind: EnvironmentKind) =>
      strongOn(update, update.input.parse({ ...where, ...input }), kind);
    expect(strong({ backendServerId: SERVER_ID }, "dev")).toBe(true);
    expect(strong({ dbPassword: SECRET }, "dev")).toBe(true);
    expect(strong({ hasFrontend: false }, "dev")).toBe(true);
    expect(strong({ moveToProject: "OTHER" }, "dev")).toBe(true);
    expect(strong({ kind: "prod" }, "dev")).toBe(true);
    expect(strong({ kind: "dev" }, "prod")).toBe(true);
    expect(strong({ kind: "release" }, "dev")).toBe(false);
    expect(strong({ slug: "qa-2", ownerId: USER_ID }, "dev")).toBe(false);
    // Without the target any kind change could be one.
    expect(
      typeof update.strong === "function" &&
        update.strong(update.input.parse({ ...where, kind: "dev" }))
    ).toBe(true);
  });

  it("asks server:manage before an approval for what only admins may change", () => {
    const update = action("environments.update");
    const statement = (input: Record<string, unknown>, kind: EnvironmentKind) =>
      permissionFor(update, update.input.parse({ ...where, ...input }), {
        id: ENV_ID,
        kind,
      });
    expect(statement({ dbPassword: SECRET }, "dev")).toEqual(SERVER_MANAGE);
    expect(statement({ backendServiceName: "acme-api-2" }, "dev")).toEqual(
      SERVER_MANAGE
    );
    expect(statement({ hasFrontend: false }, "dev")).toEqual(SERVER_MANAGE);
    expect(statement({ kind: "prod" }, "dev")).toEqual(SERVER_MANAGE);
    // An engineer may move a never-deployed environment to other servers,
    // or into a project whose servers admit them (the core decides).
    expect(statement({ backendServerId: SERVER_ID }, "dev")).toEqual({
      project: { environment: ["update"] },
    });
    expect(statement({ moveToProject: "OTHER" }, "dev")).toEqual({
      project: { environment: ["update"] },
    });
    const add = action("domains.add");
    const input = ACTIONS["domains.add"]?.input ?? {};
    expect(
      permissionFor(add, add.input.parse({ ...input, accessPolicyId: null }))
    ).toEqual(SERVER_MANAGE);
  });

  it("asks a strong sign-in to publish a domain without Access or off the free ports", () => {
    const add = action("domains.add");
    const input = ACTIONS["domains.add"]?.input ?? {};
    const strong = (extra: Record<string, unknown>) =>
      strongOn(add, add.input.parse({ ...input, ...extra }), "dev");
    expect(strong({})).toBe(false);
    expect(strong({ accessPolicyId: null })).toBe(true);
    expect(strong({ entryPort: 443 })).toBe(true);
  });

  it("asks an escrow confirm as strong and, on a retry, irreversible", () => {
    const retry = action("teardown.retry");
    const input = retry.input.parse({
      ...where,
      confirmEscrowedDeletion: true,
    });
    expect(permissionFor(retry, input, { id: ENV_ID, kind: "dev" })).toEqual({
      org: { integration: ["manage"] },
    });
    expect(needsApproval(retry, input, { kind: "dev" }, admin)).toEqual({
      needed: true,
      reasons: ["irreversible", "strong"],
    });
  });

  it("tears down prod as an admin behind an irreversible, strong, elevated approval", () => {
    const start = action("teardown.start");
    const input = start.input.parse(where);
    expect(needsApproval(start, input, { kind: "prod" }, admin)).toEqual({
      needed: true,
      reasons: ["irreversible", "strong", "elevated"],
    });
    expect(() =>
      needsApproval(start, input, { kind: "prod" }, engineer)
    ).toThrow(expect.objectContaining({ code: "agentEnvironmentReadOnly" }));
    expect(needsApproval(start, input, { kind: "demo" }, engineer)).toEqual({
      needed: true,
      reasons: ["irreversible", "demo"],
    });
  });

  it("resolves the target environment and the project of a create", async () => {
    await expect(
      action("teardown.start").environmentOf?.(where, engineer)
    ).resolves.toEqual({ id: ENV_ID, kind: "dev" });
    await expect(
      action("environments.create").projectOf?.(
        ACTIONS["environments.create"]?.input,
        engineer
      )
    ).resolves.toEqual({ projectId: PROJECT_ID });
  });
});

describe("running the environment actions", () => {
  const caller = (scope: AccessScope) => ({
    scope,
    via: VIA,
    bindingKey: "client-1",
  });

  it("asks an admin for a strong approval to tear prod down, then runs it", async () => {
    state.kind = "prod";
    await expect(
      runAgentAction(caller(admin), "teardown.start", where)
    ).resolves.toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        reasons: ["irreversible", "strong", "elevated"],
        strong: true,
        environmentId: ENV_ID,
      })
    );
    expect(jobs.enqueue).not.toHaveBeenCalled();

    approvals.consumeApproval.mockResolvedValueOnce({
      status: "consumed",
      id: "approval-7",
    });
    approval(true);
    await expect(
      runAgentAction(caller(admin), "teardown.start", where)
    ).resolves.toEqual({ status: "ok", output: { runId: RUN_ID } });
    // The core checked the proof of this very call against the store.
    expect(consumed.consumedApproval).toHaveBeenCalledWith(
      {
        id: "approval-7",
        actionId: "teardown.start",
        inputHash: canonicalInputHash("teardown.start", where),
      },
      USER_ID
    );
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "environment.teardownStarted",
        data: expect.objectContaining({
          production: "true",
          approvalId: "approval-7",
        }),
      }),
    ]);
  });

  it("creates an environment as the server placement admits the person", async () => {
    const input = {
      ...ACTIONS["environments.create"]?.input,
      backendServiceName: "acme-api-2",
    };
    state.rows.projects = [{ key: "ACME", defaultServerId: null }];
    // A restricted server is the admins' to place on.
    state.rows.servers = [{ id: SERVER_ID, placement: "restricted" }];
    await expect(
      runAgentAction(caller(engineer), "environments.create", input)
    ).resolves.toMatchObject({ status: "refused", code: "placementForbidden" });
    state.rows.servers = [{ id: SERVER_ID, placement: "open" }];
    const created = await runAgentAction(
      caller(engineer),
      "environments.create",
      input
    );
    expect(created).toMatchObject({
      status: "ok",
      output: { project: "ACME", name: "ACME QA 2", kind: "dev" },
    });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "environment.created",
        data: expect.objectContaining({ viaClient: "ACME Agent" }),
      }),
    ]);
    expect(JSON.stringify([created, state.activity])).not.toContain(SECRET);
  });

  it("refuses an engineer's prod teardown before any approval", async () => {
    state.kind = "prod";
    await expect(
      runAgentAction(caller(engineer), "teardown.start", where)
    ).resolves.toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("removes a domain on an approved call", async () => {
    domains.getDomain.mockResolvedValue({
      hostname: "app.acme.example.org",
      accessAppId: null,
      dnsRecordId: null,
    });
    approvals.consumeApproval.mockResolvedValueOnce({
      status: "consumed",
      id: "approval-7",
    });
    approval(false);
    await expect(
      runAgentAction(caller(engineer), "domains.remove", where)
    ).resolves.toEqual({ status: "ok", output: { removed: true } });
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "environment.domain.delete",
        data: expect.objectContaining({ approvalId: "approval-7" }),
      }),
    ]);
  });

  it("filters the storage probe's answer for secrets", async () => {
    s3.testS3Connection.mockResolvedValueOnce({
      ok: false,
      message: `AccessDenied\nAWS_SECRET_ACCESS_KEY=${SECRET}`,
    });
    approvals.consumeApproval.mockResolvedValueOnce({
      status: "consumed",
      id: "approval-7",
    });
    approval(true);
    const result = await runAgentAction(caller(engineer), "storage.test", {
      ...where,
      ...STORAGE,
    });
    expect(result).toMatchObject({
      status: "ok",
      output: { ok: false, code: "s3ProbeFailed" },
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("names the zone and tunnel the agent gave, refusing unknown ones", async () => {
    domains.listRemoteTunnels.mockResolvedValue([
      { id: TUNNEL_ID, name: "acme-tunnel", serverName: "acme-app-1" },
    ]);
    const add = await runAgentAction(caller(engineer), "domains.add", {
      ...ACTIONS["domains.add"]?.input,
      zone: "other.example.net",
    });
    expect(add).toMatchObject({ status: "refused", code: "unknownZone" });
    approvals.consumeApproval.mockResolvedValueOnce({
      status: "consumed",
      id: "approval-7",
    });
    approval(true);
    const adopt = await runAgentAction(caller(admin), "domains.adopt", {
      ...ACTIONS["domains.adopt"]?.input,
      tunnel: "missing-tunnel",
    });
    expect(adopt).toMatchObject({ status: "refused", code: "unknownTunnel" });
  });

  it("filters a teardown step's error for secrets", async () => {
    teardown.listTeardownSteps.mockResolvedValue([
      {
        kind: "stop_stack",
        status: "failed",
        lastError: `PASSWORD=${SECRET}\nssh failed`,
      },
    ]);
    const result = await runAgentAction(
      caller(engineer),
      "teardown.get",
      where
    );
    expect(result.status).toBe("ok");
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("acts on the environment the runner checked", async () => {
    const def = action("domains.remove");
    const ctx: ActionContext = {
      via: VIA,
      environment: { id: ENV_ID, kind: "dev" },
    };
    domains.getDomain.mockResolvedValue(null);
    await expect(def.run(engineer, where, ctx)).resolves.toEqual({
      removed: false,
    });
    expect(domains.getDomain).toHaveBeenCalledWith(ENV_ID);
  });
});

describe("the favorite actions (a person's own starred environments)", () => {
  const FAVORITES = {
    "environments.favorite": ["favorite_environment", "write"],
    "environments.unfavorite": ["unfavorite_environment", "write"],
    "environments.listFavorites": ["list_favorite_environments", "read"],
  } as const;

  it.each(Object.entries(FAVORITES))(
    "%s: %s needs only a sign-in, no environment rule, no approval",
    (id, [tool, risk]) => {
      const def = action(id);
      expect(def.mcpName).toBe(tool);
      expect(def.area).toBe("environments");
      expect(def.titleKey).toBe(`actions.${id}`);
      expect(def.environment).toBe("none");
      expect(def.permission).toEqual({ signedIn: true });
      expect(def.risk).toBe(risk);
      const input = def.input.parse(id.endsWith("listFavorites") ? {} : where);
      expect(needsApproval(def, input, null, engineer)).toEqual({
        needed: false,
        reasons: [],
      });
    }
  );

  it("names the environment by project key and slug", () => {
    expect(action("environments.favorite").input.safeParse(where).success).toBe(
      true
    );
    expect(
      action("environments.favorite").input.safeParse({ project: "ACME" })
        .success
    ).toBe(false);
  });
});
