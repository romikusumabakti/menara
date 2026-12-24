import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import { REDACTED_LINE } from "@/lib/assistant/secret-filter";
import type { OrgRole, ProjectRole } from "@/lib/permissions";

// Provisioning, the setup wizard and the service catalog for agents (batch
// 12b Task 11): the actions run the scope-taking cores the setup,
// provisioning and service catalog routes call, against a fake database
// that answers each table's rows, a fake CI provider and fake approval
// stores. A copy source and a New environment plan reach an agent with
// variable names only; a rotated notify secret never comes back; choosing a
// pipeline is strong (a grant for a preview, a strong approval for a
// create); a build through deploy:run follows the agent environment rule of
// the strictest environment the build deploys to.

const ME = "0197f3a0-1b2c-7def-8000-0123456789a9";
const P = "0197f3a0-1b2c-7def-8000-0123456789f1";
const ENV = "0197f3a0-1b2c-7def-8000-0123456789e1";
const OTHER_ENV = "0197f3a0-1b2c-7def-8000-0123456789e2";
const SERVER = "0197f3a0-1b2c-7def-8000-0123456789d1";
const CI = "0197f3a0-1b2c-7def-8000-0123456789c1";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  activity: [] as Record<string, unknown>[],
  /** The next activity write throws (the feed's database is down). */
  activityFails: false,
  /** Rows per table name; the fake ignores `where`. */
  tables: {} as Record<string, Record<string, unknown>[]>,
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => {
    throw new Error("An agent call has no session");
  }),
  getServerSession: vi.fn(async () => null),
}));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    if (state.activityFails) throw new Error("activity insert failed");
    state.activity.push(input);
  },
}));
vi.mock("@/lib/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const from = (table: unknown) => {
    const rows = () => state.tables[getTableName(table as never)] ?? [];
    const q: Record<string, unknown> = {};
    for (const m of ["where", "orderBy", "limit", "innerJoin", "leftJoin"]) {
      q[m] = () => q;
    }
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve(rows()).then(resolve);
    return q;
  };
  return {
    db: {
      select: () => ({ from }),
      selectDistinct: () => ({ from }),
    },
    pgClient: vi.fn(),
  };
});
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));

const provisioningRepo = vi.hoisted(() => ({
  loadProvisioningConfig: vi.fn(async (): Promise<unknown> => null),
  listSteps: vi.fn(async () => []),
  getActiveProvisionRunId: vi.fn(async () => null),
  hasSuccessfulDeployment: vi.fn(async () => false),
  savePlan: vi.fn(async () => undefined),
  startProvisioningRun: vi.fn(
    async (): Promise<Record<string, unknown>> => ({ runId: "run-1" })
  ),
  withAdvisoryXactLock: vi.fn(),
}));
vi.mock("@/lib/provisioning/repository", () => provisioningRepo);
const queue = vi.hoisted(() => ({ enqueue: vi.fn(async () => undefined) }));
vi.mock("@/lib/queue", () => queue);
vi.mock("@/lib/run-progress", () => ({ failRun: vi.fn() }));

const variablesRepo = vi.hoisted(() => ({
  listVariables: vi.fn(async (): Promise<Row[]> => []),
  listServiceTemplates: vi.fn(async (): Promise<Row[]> => []),
  listEnvironmentServiceKeys: vi.fn(async () => []),
  deployDirInUse: vi.fn(async () => false),
}));
vi.mock("@/lib/variables/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/variables/repository")>()),
  ...variablesRepo,
}));

const apps = vi.hoisted(() => ({
  getComponent: vi.fn(async (): Promise<Row | undefined> => undefined),
  componentTargetBranches: vi.fn(
    async (): Promise<{ projectId: string; sourceBranch: string }[]> => []
  ),
  environmentsBuiltFrom: vi.fn(
    async (): Promise<
      { environmentId: string; kind: string | null; deploysBuild: boolean }[]
    > => []
  ),
  setNotifySecret: vi.fn(async () => undefined),
  latestComponentPipelineUrl: vi.fn(async () => null),
  latestConnectionPipelineUrl: vi.fn(async () => null),
  setPipelineFileCommit: vi.fn(async () => undefined),
  buildsOfPipelines: vi.fn(async (): Promise<unknown[]> => []),
  branchPipelineUrlsByNumber: vi.fn(async (): Promise<string[]> => []),
  newestBuildReceivedAt: vi.fn(async (): Promise<Date | null> => null),
}));
vi.mock("@/lib/apps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/apps")>()),
  ...apps,
}));
vi.mock("@/lib/secrets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/secrets")>()),
  encryptSecret: (value: string) => `enc:${value}`,
  decryptSecret: (value: string) => value.replace(/^enc:/, ""),
}));
const catalog = vi.hoisted(() => ({
  listServiceOverview: vi.fn(async () => []),
}));
vi.mock("@/lib/service-catalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/service-catalog")>()),
  ...catalog,
}));

const provider = vi.hoisted(() => ({
  upsertRepoSecret: vi.fn(
    async (_repo: string, _name: string, _secret: string) => undefined
  ),
  listRepoSecrets: vi.fn(async () => []),
  triggerPipeline: vi.fn(async () => ({ number: 12 })),
  listPipelines: vi.fn(async (): Promise<unknown[]> => []),
  getPipelineDetail: vi.fn(),
  getStepLog: vi.fn(),
  cancelPipeline: vi.fn(async () => undefined),
  restartPipeline: vi.fn(async () => ({ number: 14 })),
}));
vi.mock("@/server/services/ci-connections", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/server/services/ci-connections")
  >()),
  getProviderForConnection: vi.fn(async () => provider),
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

// The create cores run for real unless a test stands one in (the checks
// before them are what most tests are about).
const cores = vi.hoisted(() => ({
  createNewEnvironmentFor: vi.fn(),
  previewNewEnvironmentFor: vi.fn(),
  createEnvironmentSetupFor: vi.fn(),
}));
vi.mock("@/server/services/new-environment", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/server/services/new-environment")>();
  cores.createNewEnvironmentFor.mockImplementation(
    real.createNewEnvironmentFor
  );
  cores.previewNewEnvironmentFor.mockImplementation(
    real.previewNewEnvironmentFor
  );
  return {
    ...real,
    createNewEnvironmentFor: cores.createNewEnvironmentFor,
    previewNewEnvironmentFor: cores.previewNewEnvironmentFor,
  };
});
vi.mock("@/server/services/environment-setup", async (importOriginal) => {
  const real =
    await importOriginal<
      typeof import("@/server/services/environment-setup")
    >();
  cores.createEnvironmentSetupFor.mockImplementation(
    real.createEnvironmentSetupFor
  );
  return {
    ...real,
    createEnvironmentSetupFor: cores.createEnvironmentSetupFor,
  };
});

await import("@/lib/actions");
const setupArea = await import("@/lib/actions/areas/setup");
const catalogArea = await import("@/lib/actions/areas/services-catalog");
const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");
const { getCopySourceFor } = await import(
  "@/server/services/environment-setup"
);
const { maskWriteOnly, sealPendingTurn, unsealPendingTurn } = await import(
  "@/lib/assistant/write-only"
);

function scopeOf(
  orgRole: OrgRole,
  projectRole?: ProjectRole,
  extra: Partial<AccessScope> = {}
): AccessScope {
  return {
    userId: ME,
    orgRole,
    projectRoles: projectRole ? { [P]: projectRole } : {},
    seesAllProjects: orgRole === "admin",
    ...extra,
  };
}
const admin = scopeOf("admin", "engineer");
const engineer = scopeOf("engineer", "engineer");
const qa = scopeOf("qa", "qa");
const caller = (scope: AccessScope) => ({
  scope,
  via: VIA,
  bindingKey: "client-1",
});
const run = (scope: AccessScope, id: string, input: unknown) =>
  runAgentAction(caller(scope), id, input);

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

/** The environment the fake database answers (one row: `where` is ignored). */
function environment(kind: string | null) {
  state.tables.environments = [
    { id: ENV, projectId: P, name: "Acme dev", kind },
  ];
}

const component = (over: Row = {}): Row => ({
  componentKey: "acme-web",
  ciConnectionId: CI,
  repoFullName: "acme/web",
  ciRepoId: "7",
  notifySecret: "enc:old-secret",
  notifySecretName: "menara_notify",
  pipelineMode: "custom",
  buildSpec: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  state.activity = [];
  state.activityFails = false;
  state.tables = {};
  approvals.consumeApproval.mockResolvedValue({ status: "none" });
  approvals.activeStrongReadGrant.mockResolvedValue(null);
  consumed.consumedApproval.mockResolvedValue(null);
  consumed.verifiedStrongReadGrant.mockResolvedValue(false);
  apps.getComponent.mockResolvedValue(component());
  apps.componentTargetBranches.mockResolvedValue([]);
  apps.environmentsBuiltFrom.mockResolvedValue([]);
  provider.triggerPipeline.mockResolvedValue({ number: 12 });
});

const SETUP_IDS = [
  "provisioning.get",
  "provisioning.start",
  "setup.detect",
  "setup.repos",
  "setup.options",
  "setup.accessPolicies",
  "setup.copySource",
  "setup.preview",
  "setup.create",
  "setup.newEnvironmentPreview",
  "setup.newEnvironment",
];
const CATALOG_IDS = [
  "serviceCatalog.list",
  "serviceCatalog.overview",
  "serviceCatalog.get",
  "serviceCatalog.pipelinePreview",
  "serviceCatalog.activeBuild",
  "builds.pipelines",
  "builds.pipeline",
  "builds.stepLog",
  "serviceCatalog.register",
  "serviceCatalog.build",
  "builds.cancel",
  "builds.restart",
  "serviceCatalog.commitPipelineFile",
  "serviceCatalog.rotateSecret",
];

describe("the definitions", () => {
  it("registers the setup and provisioning actions under environments", () => {
    expect(setupArea.SETUP_ACTIONS.map((a) => a.id)).toEqual(SETUP_IDS);
    for (const id of SETUP_IDS) {
      expect(action(id).area, id).toBe("environments");
      const def = action(id);
      const write = typeof def.risk === "string" && def.risk !== "read";
      expect(actionScope(def), id).toBe(write ? "environments:write" : "read");
    }
  });

  it("files the catalog under admin, its build and running build under deploys", () => {
    expect(catalogArea.SERVICE_CATALOG_ACTIONS.map((a) => a.id)).toEqual(
      CATALOG_IDS
    );
    for (const id of CATALOG_IDS) {
      const deploys =
        id === "serviceCatalog.build" ||
        id === "serviceCatalog.activeBuild" ||
        id.startsWith("builds.");
      expect(action(id).area, id).toBe(deploys ? "deploys" : "admin");
    }
    expect(actionScope(action("serviceCatalog.register"))).toBe("admin:write");
    expect(actionScope(action("serviceCatalog.rotateSecret"))).toBe(
      "admin:write"
    );
    expect(actionScope(action("serviceCatalog.build"))).toBe("deploys:write");
  });

  it("asks an approval only for the strong and the irreversible", () => {
    const reasons = (id: string, input: unknown) =>
      needsApproval(action(id), input, null, admin).reasons;
    expect(reasons("serviceCatalog.rotateSecret", {})).toEqual([
      "irreversible",
      "strong",
    ]);
    expect(reasons("serviceCatalog.commitPipelineFile", {})).toEqual([
      "irreversible",
      "strong",
    ]);
    expect(
      reasons("serviceCatalog.register", {
        services: [{ pipelineMode: "custom" }],
      })
    ).toEqual([]);
    expect(
      reasons("serviceCatalog.register", {
        services: [{ pipelineMode: "generated" }],
      })
    ).toEqual(["strong"]);
    // A create reaches no environment it names: the rule weighs the kind
    // the call reaches (here a dev one).
    const dev = { kind: "dev" as const };
    expect(
      needsApproval(
        action("setup.newEnvironment"),
        {
          projectId: P,
          advanced: { pipelines: [{ repoFullName: "acme/web" }] },
        },
        dev,
        admin
      ).reasons
    ).toEqual(["strong"]);
    expect(
      needsApproval(
        action("setup.newEnvironment"),
        { projectId: P },
        dev,
        admin
      ).reasons
    ).toEqual([]);
    expect(
      needsApproval(action("setup.create"), { projectId: P }, dev, engineer)
        .reasons
    ).toEqual([]);
  });

  it("keeps the inputs' variable values write-only", () => {
    for (const id of ["setup.preview", "setup.create"]) {
      expect(action(id).writeOnlyInputs, id).toEqual(["variables[].value"]);
    }
    for (const id of ["setup.newEnvironmentPreview", "setup.newEnvironment"]) {
      expect(action(id).writeOnlyInputs, id).toEqual([
        "advanced.variables[].value",
      ]);
    }
  });

  it("masks only the variable values in the Assistant's audit", () => {
    const input = {
      projectId: P,
      name: "Acme dev",
      advanced: {
        kind: "prod",
        variables: [
          { name: "DB_PASSWORD", kind: "secret", value: "s3cr3t" },
          { name: "TOKEN", kind: "generated" },
        ],
      },
    };
    const masked = maskWriteOnly("create_new_environment", input);
    expect(masked).toEqual({
      ...input,
      advanced: {
        kind: "prod",
        variables: [
          { name: "DB_PASSWORD", kind: "secret", value: "[write-only]" },
          { name: "TOKEN", kind: "generated" },
        ],
      },
    });
    expect(
      maskWriteOnly("create_environment_setup", {
        variables: [{ name: "API_KEY", kind: "secret", value: "k3y" }],
      })
    ).toEqual({
      variables: [{ name: "API_KEY", kind: "secret", value: "[write-only]" }],
    });
  });

  it("seals the nested values of an answer awaiting approval and opens them again", () => {
    const input = {
      advanced: { kind: "dev", variables: [{ name: "A", value: "s3cr3t" }] },
    };
    const turn = {
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolName: "create_new_environment",
              input,
            },
          ],
        },
      ],
      approvals: [],
    } as unknown as Parameters<typeof sealPendingTurn>[0];
    const sealed = sealPendingTurn(turn);
    const sealedInput = (
      sealed.messages[0] as { content: { input: typeof input }[] }
    ).content[0]?.input;
    expect(sealedInput?.advanced.variables[0]?.value).toBe("enc:s3cr3t");
    expect(sealedInput?.advanced.kind).toBe("dev");
    expect(unsealPendingTurn(sealed)).toEqual(turn);
  });
});

describe("provisioning", () => {
  const config = {
    name: "Acme dev",
    targets: [{ kind: "compose" }],
    db: null,
    domain: null,
  };

  it("starts a run on a dev environment without an approval, naming the agent", async () => {
    environment("dev");
    provisioningRepo.loadProvisioningConfig.mockResolvedValue(config);
    expect(
      await run(engineer, "provisioning.start", { environmentId: ENV })
    ).toEqual({ status: "ok", output: { runId: "run-1" } });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(queue.enqueue).toHaveBeenCalledWith("provision/run.requested", {
      environmentId: ENV,
      runId: "run-1",
    });
    expect(state.activity).toEqual([
      expect.objectContaining({
        actorId: ME,
        action: "environment.provision",
        data: expect.objectContaining({
          environment: "Acme dev",
          viaChannel: "mcp",
          viaClient: "ACME Agent",
        }),
      }),
    ]);
  });

  it("refuses an engineer on production, and a QA anywhere", async () => {
    environment("prod");
    expect(
      await run(engineer, "provisioning.start", { environmentId: ENV })
    ).toMatchObject({ status: "refused", code: "agentEnvironmentReadOnly" });
    environment("dev");
    expect(
      await run(qa, "provisioning.start", { environmentId: ENV })
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(provisioningRepo.startProvisioningRun).not.toHaveBeenCalled();
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("answers a run already active as provisioningRunning", async () => {
    environment("dev");
    provisioningRepo.loadProvisioningConfig.mockResolvedValue(config);
    provisioningRepo.startProvisioningRun.mockResolvedValueOnce({
      conflict: true,
    });
    expect(
      await run(engineer, "provisioning.start", { environmentId: ENV })
    ).toMatchObject({ status: "refused", code: "provisioningRunning" });
  });

  it("refuses an unplannable environment with its reason", async () => {
    environment("dev");
    provisioningRepo.loadProvisioningConfig.mockResolvedValue({
      ...config,
      targets: [],
    });
    expect(
      await run(engineer, "provisioning.start", { environmentId: ENV })
    ).toMatchObject({
      status: "refused",
      code: "provisioningPlanRefused",
      params: { reason: "no_targets" },
    });
  });
});

describe("the copy source", () => {
  beforeEach(() => {
    environment("dev");
    state.tables.deploy_targets = [];
    variablesRepo.listVariables.mockResolvedValue([
      {
        name: "API_URL",
        kind: "plain",
        escrow: false,
        value: "https://api.acme.example",
      },
      { name: "DB_PASSWORD", kind: "secret", escrow: false, value: "s3cr3t" },
    ]);
  });

  it("gives an agent the variables by name, never a value", async () => {
    const result = await run(engineer, "setup.copySource", {
      environmentId: ENV,
    });
    expect(result.status).toBe("ok");
    const output = (result as { output: { variables: Row[] } }).output;
    expect(output.variables.map((v) => v.name)).toEqual([
      "API_URL",
      "DB_PASSWORD",
    ]);
    for (const variable of output.variables) {
      expect(variable).not.toHaveProperty("value");
    }
    expect(JSON.stringify(output)).not.toContain("api.acme.example");
    expect(JSON.stringify(output)).not.toContain("s3cr3t");
  });

  it("keeps the plain values for the UI's scope (variable:read)", async () => {
    const view = await getCopySourceFor(
      scopeOf("engineer", "engineer", { strongSignIn: true }),
      ENV
    );
    expect(view.variables[0]).toMatchObject({
      name: "API_URL",
      value: "https://api.acme.example",
    });
    expect(view.variables[1]).not.toHaveProperty("value");
  });
});

describe("a New environment that chooses a pipeline", () => {
  const input = {
    projectId: P,
    name: "Acme qa",
    needsDatabase: false,
    address: null,
    repos: [{ ciConnectionId: CI, repoFullName: "acme/web", branch: "main" }],
    advanced: {
      kind: "dev" as const,
      pipelines: [{ repoFullName: "acme/web", mode: "custom" as const }],
    },
  };

  it("waits for a strong approval to create it", async () => {
    const result = await run(admin, "setup.newEnvironment", input);
    expect(result).toMatchObject({
      status: "approvalRequired",
      approvalId: "approval-1",
    });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ strong: true, reasons: ["strong"] })
    );
  });

  it("reads its preview under a strong-read grant", async () => {
    expect(
      await run(admin, "setup.newEnvironmentPreview", input)
    ).toMatchObject({ status: "approvalRequired", approvalId: "grant-1" });
    expect(approvals.requestStrongReadGrant).toHaveBeenCalled();
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("refuses an engineer before any approval or grant exists", async () => {
    for (const id of ["setup.newEnvironment", "setup.newEnvironmentPreview"]) {
      expect(await run(engineer, id, input), id).toMatchObject({
        status: "refused",
        code: "forbidden",
      });
    }
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(approvals.requestStrongReadGrant).not.toHaveBeenCalled();
  });

  it("refuses an approval decided without a strong sign-in in the core", async () => {
    approved(false);
    expect(await run(admin, "setup.newEnvironment", input)).toMatchObject({
      status: "refused",
      code: "pipelineForbidden",
    });
  });

  it("asks nothing without a pipeline choice", async () => {
    const { advanced: _advanced, ...plain } = input;
    expect(
      needsApproval(
        action("setup.newEnvironment"),
        plain,
        { kind: "dev" },
        engineer
      )
    ).toEqual({ needed: false, reasons: [] });
  });
});

describe("what an agent's create reaches", () => {
  const newInput = (over: Row = {}) => ({
    projectId: P,
    name: "Acme qa",
    needsDatabase: false,
    address: null,
    services: [{ componentKey: "acme-web", branch: "main" }],
    advanced: { kind: "dev" },
    ...over,
  });
  const setupInput = (over: Row = {}) => ({
    projectId: P,
    name: "Acme qa",
    kind: "dev",
    server: { serverId: SERVER },
    targets: [
      {
        componentKey: "acme-web",
        sourceBranch: "main",
        deployDir: "/deployments/acme-qa",
        services: ["web"],
      },
    ],
    services: [{ role: "backend", serviceName: "acme-qa-web-1" }],
    database: { kind: "none" },
    domain: { kind: "none" },
    ...over,
  });
  const created = { environmentId: OTHER_ENV, runId: "run-1" };

  beforeEach(() => {
    environment("dev");
  });

  it("refuses an engineer before anything is created when a first build deploys to production", async () => {
    apps.environmentsBuiltFrom.mockResolvedValue([
      { environmentId: OTHER_ENV, kind: "prod", deploysBuild: true },
    ]);
    expect(
      await run(engineer, "setup.newEnvironment", newInput())
    ).toMatchObject({ status: "refused", code: "agentEnvironmentReadOnly" });
    expect(apps.environmentsBuiltFrom).toHaveBeenCalledWith("acme-web", "main");
    expect(cores.createNewEnvironmentFor).not.toHaveBeenCalled();
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    // An admin may, behind an elevated approval.
    expect(await run(admin, "setup.newEnvironment", newInput())).toMatchObject({
      status: "approvalRequired",
    });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["elevated"] })
    );
    expect(cores.createNewEnvironmentFor).not.toHaveBeenCalled();
  });

  it("names the release, prod, demo or unset environments the create reaches on its approval", async () => {
    apps.environmentsBuiltFrom.mockResolvedValue([
      { environmentId: OTHER_ENV, kind: "prod", deploysBuild: true },
    ]);
    // The fake database answers these rows whatever ids are asked for.
    state.tables.environments = [
      { projectKey: "ACME", slug: "production", kind: "prod" },
      { projectKey: "ACME", slug: "dev", kind: "dev" },
      { projectKey: "ACME", slug: "showcase", kind: "demo" },
    ];
    const newEnv = action("setup.newEnvironment");
    const parsed = newEnv.input.parse(newInput());
    expect(await newEnv.summaryTarget?.(parsed)).toBe(
      "ACME/production (prod), ACME/showcase (demo)"
    );
    // Nothing reached: no target.
    apps.environmentsBuiltFrom.mockResolvedValue([]);
    expect(await newEnv.summaryTarget?.(parsed)).toBeNull();
    // setup.create reaches its copy source.
    expect(
      await action("setup.create").summaryTarget?.({
        copyFromEnvironmentId: ENV,
      })
    ).toBe("ACME/production (prod), ACME/showcase (demo)");
    expect(await action("setup.create").summaryTarget?.({})).toBeNull();
  });

  it("asks for an approval when a first build deploys to a demo", async () => {
    apps.environmentsBuiltFrom.mockResolvedValue([
      { environmentId: OTHER_ENV, kind: "demo", deploysBuild: true },
    ]);
    expect(
      await run(engineer, "setup.newEnvironment", newInput())
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["demo"] })
    );
  });

  it("weighs the copy source's targets when nothing is picked", async () => {
    state.tables.deploy_targets = [
      { componentKey: "acme-api", branch: "release" },
    ];
    apps.environmentsBuiltFrom.mockResolvedValue([
      { environmentId: OTHER_ENV, kind: "release", deploysBuild: true },
    ]);
    expect(
      await run(
        engineer,
        "setup.newEnvironment",
        newInput({ services: [], copyFromEnvironmentId: ENV })
      )
    ).toMatchObject({ status: "refused", code: "agentEnvironmentReadOnly" });
    expect(apps.environmentsBuiltFrom).toHaveBeenCalledWith(
      "acme-api",
      "release"
    );
  });

  it("creates on dev without an approval, ignoring targets that do not deploy the build", async () => {
    apps.environmentsBuiltFrom.mockResolvedValue([
      { environmentId: OTHER_ENV, kind: "prod", deploysBuild: false },
    ]);
    cores.createNewEnvironmentFor.mockResolvedValueOnce(created);
    expect(await run(engineer, "setup.newEnvironment", newInput())).toEqual({
      status: "ok",
      output: created,
    });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(cores.createNewEnvironmentFor).toHaveBeenCalledWith(
      engineer,
      expect.objectContaining({ projectId: P }),
      expect.objectContaining({ channel: "mcp", client: "ACME Agent" })
    );
  });

  it.each([
    [
      "setup.newEnvironment",
      (kind: unknown) => newInput({ advanced: { kind } }),
    ],
    ["setup.create", (kind: unknown) => setupInput({ kind })],
  ] as const)(
    "%s follows the rule on the new environment's kind (its provisioning starts)",
    async (id, input) => {
      for (const kind of ["prod", "release", null]) {
        expect(
          await run(engineer, id, input(kind)),
          String(kind)
        ).toMatchObject({
          status: "refused",
          code: "agentEnvironmentReadOnly",
        });
      }
      expect(await run(admin, id, input("prod"))).toMatchObject({
        status: "approvalRequired",
      });
      expect(approvals.requestApproval).toHaveBeenLastCalledWith(
        expect.objectContaining({ reasons: ["elevated"] })
      );
      expect(await run(engineer, id, input("demo"))).toMatchObject({
        status: "approvalRequired",
      });
      expect(approvals.requestApproval).toHaveBeenLastCalledWith(
        expect.objectContaining({ reasons: ["demo"] })
      );
      expect(cores.createNewEnvironmentFor).not.toHaveBeenCalled();
      expect(cores.createEnvironmentSetupFor).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["setup.newEnvironment", newInput({ copyFromEnvironmentId: ENV })],
    ["setup.create", setupInput({ copyFromEnvironmentId: ENV })],
  ] as const)(
    "%s weighs the copy source like a write to it",
    async (id, input) => {
      environment("prod");
      expect(await run(engineer, id, input)).toMatchObject({
        status: "refused",
        code: "agentEnvironmentReadOnly",
      });
      expect(await run(admin, id, input)).toMatchObject({
        status: "approvalRequired",
      });
      expect(approvals.requestApproval).toHaveBeenLastCalledWith(
        expect.objectContaining({ reasons: ["elevated"] })
      );
      environment("demo");
      expect(await run(engineer, id, input)).toMatchObject({
        status: "approvalRequired",
      });
      expect(approvals.requestApproval).toHaveBeenLastCalledWith(
        expect.objectContaining({ reasons: ["demo"] })
      );
      // A source the person does not see is not found.
      expect(await run(scopeOf("engineer"), id, input)).toMatchObject({
        status: "refused",
        code: "notFound",
      });
      expect(cores.createNewEnvironmentFor).not.toHaveBeenCalled();
      expect(cores.createEnvironmentSetupFor).not.toHaveBeenCalled();
    }
  );

  it("creates a setup on dev from a dev source without an approval", async () => {
    cores.createEnvironmentSetupFor.mockResolvedValueOnce(created);
    expect(
      await run(
        engineer,
        "setup.create",
        setupInput({ copyFromEnvironmentId: ENV })
      )
    ).toEqual({ status: "ok", output: created });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("shows the approver the kind and the variable names, never a value", () => {
    const def = action("setup.newEnvironment");
    const summary = def.summary(
      def.input.parse(
        newInput({
          advanced: {
            kind: "prod",
            variables: [
              { name: "DB_PASSWORD", kind: "secret", value: "s3cr3t" },
            ],
          },
        })
      ) as never
    );
    expect(summary.params).toMatchObject({
      kind: "prod",
      variables: "DB_PASSWORD",
    });
    expect(JSON.stringify(summary)).not.toContain("s3cr3t");
  });

  it("previews a plan without variable values", async () => {
    cores.previewNewEnvironmentFor.mockResolvedValueOnce({
      plan: {
        registrations: [],
        issues: [],
        setup: {
          name: "Acme qa",
          variables: [
            {
              name: "API_URL",
              kind: "plain",
              value: "https://api.acme.example",
            },
            { name: "DB_PASSWORD", kind: "secret", value: "s3cr3t" },
          ],
        },
      },
      preview: null,
    });
    const result = await run(
      engineer,
      "setup.newEnvironmentPreview",
      newInput()
    );
    expect(result).toMatchObject({
      status: "ok",
      output: {
        plan: {
          setup: {
            name: "Acme qa",
            variables: [
              { name: "API_URL", kind: "plain" },
              { name: "DB_PASSWORD", kind: "secret" },
            ],
          },
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain("api.acme.example");
    expect(JSON.stringify(result)).not.toContain("s3cr3t");
  });
});

describe("rotating a notify secret", () => {
  it("waits for a strong, irreversible approval", async () => {
    expect(
      await run(admin, "serviceCatalog.rotateSecret", {
        componentKey: "acme-web",
      })
    ).toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        strong: true,
        reasons: ["irreversible", "strong"],
      })
    );
    expect(provider.upsertRepoSecret).not.toHaveBeenCalled();
  });

  it("rotates under the approval and never answers the secret", async () => {
    approved(true);
    const result = await run(admin, "serviceCatalog.rotateSecret", {
      componentKey: "acme-web",
    });
    expect(result).toEqual({ status: "ok", output: { rotated: true } });
    const secret = provider.upsertRepoSecret.mock.calls[0]?.[2] ?? "";
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(apps.setNotifySecret).toHaveBeenCalledWith(
      "acme-web",
      `enc:${secret}`
    );
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "serviceCatalog.secretRotated",
        data: expect.objectContaining({
          componentKey: "acme-web",
          viaChannel: "mcp",
          approvalId: "approval-7",
        }),
      }),
    ]);
    expect(JSON.stringify(state.activity)).not.toContain(secret);
  });

  it("answers a done rotation even when its activity row cannot be written", async () => {
    approved(true);
    state.activityFails = true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      await run(admin, "serviceCatalog.rotateSecret", {
        componentKey: "acme-web",
      })
    ).toEqual({ status: "ok", output: { rotated: true } });
    expect(apps.setNotifySecret).toHaveBeenCalled();
    expect(errors).toHaveBeenCalledWith(
      "Failed to record serviceCatalog.secretRotated activity:",
      expect.any(Error)
    );
    errors.mockRestore();
  });

  it("refuses an approval decided without a strong sign-in, and an engineer", async () => {
    approved(false);
    expect(
      await run(admin, "serviceCatalog.rotateSecret", {
        componentKey: "acme-web",
      })
    ).toMatchObject({ status: "refused", code: "strong_sign_in_required" });
    expect(
      await run(engineer, "serviceCatalog.rotateSecret", {
        componentKey: "acme-web",
      })
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(provider.upsertRepoSecret).not.toHaveBeenCalled();
  });
});

describe("starting a build", () => {
  const input = {
    componentKey: "acme-web",
    branch: "main",
    environmentId: ENV,
  };

  beforeEach(() => {
    environment("dev");
    apps.componentTargetBranches.mockResolvedValue([
      { projectId: P, sourceBranch: "main" },
    ]);
  });

  it("runs through deploy:run on dev without an approval", async () => {
    apps.environmentsBuiltFrom.mockResolvedValue([
      { environmentId: ENV, kind: "dev", deploysBuild: true },
    ]);
    expect(await run(engineer, "serviceCatalog.build", input)).toEqual({
      status: "ok",
      output: { number: 12 },
    });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(provider.triggerPipeline).toHaveBeenCalledWith("7", "main");
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "app.build.trigger",
        data: expect.objectContaining({
          component: "acme-web",
          branch: "main",
          viaChannel: "mcp",
        }),
      }),
    ]);
  });

  it("weighs the strictest environment the build deploys to", async () => {
    apps.environmentsBuiltFrom.mockResolvedValue([
      { environmentId: ENV, kind: "dev", deploysBuild: true },
      { environmentId: OTHER_ENV, kind: "prod", deploysBuild: true },
    ]);
    expect(await run(engineer, "serviceCatalog.build", input)).toMatchObject({
      status: "refused",
      code: "agentEnvironmentReadOnly",
    });
    apps.environmentsBuiltFrom.mockResolvedValue([
      { environmentId: ENV, kind: "dev", deploysBuild: true },
      { environmentId: OTHER_ENV, kind: "demo", deploysBuild: true },
    ]);
    expect(await run(engineer, "serviceCatalog.build", input)).toMatchObject({
      status: "approvalRequired",
    });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["demo"] })
    );
    // A target that does not deploy the build does not count.
    approvals.requestApproval.mockClear();
    apps.environmentsBuiltFrom.mockResolvedValue([
      { environmentId: ENV, kind: "dev", deploysBuild: true },
      { environmentId: OTHER_ENV, kind: "prod", deploysBuild: false },
    ]);
    expect(await run(engineer, "serviceCatalog.build", input)).toMatchObject({
      status: "ok",
    });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("is not found for an environment that does not build the branch", async () => {
    apps.environmentsBuiltFrom.mockResolvedValue([
      { environmentId: OTHER_ENV, kind: "dev", deploysBuild: true },
    ]);
    expect(await run(engineer, "serviceCatalog.build", input)).toMatchObject({
      status: "refused",
      code: "notFound",
    });
    expect(provider.triggerPipeline).not.toHaveBeenCalled();
  });

  it("needs the environment once the service deploys somewhere", async () => {
    expect(
      await run(engineer, "serviceCatalog.build", {
        componentKey: "acme-web",
        branch: "main",
      })
    ).toMatchObject({
      status: "refused",
      code: "serviceBuildNeedsEnvironment",
    });
    expect(provider.triggerPipeline).not.toHaveBeenCalled();
  });

  it("builds a fresh service's first build for a registrant", async () => {
    apps.componentTargetBranches.mockResolvedValue([]);
    apps.getComponent.mockResolvedValue(
      component({ createdAt: new Date(Date.now() - 60_000) })
    );
    expect(
      await run(engineer, "serviceCatalog.build", {
        componentKey: "acme-web",
        branch: "main",
      })
    ).toEqual({ status: "ok", output: { number: 12 } });
  });

  it("takes the integration manager's path only behind a strong approval", async () => {
    const asManager = {
      componentKey: "acme-web",
      branch: "release/9",
      asIntegrationManager: true,
    };
    expect(
      await run(engineer, "serviceCatalog.build", asManager)
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(await run(admin, "serviceCatalog.build", asManager)).toMatchObject({
      status: "approvalRequired",
    });
    approved(true);
    expect(await run(admin, "serviceCatalog.build", asManager)).toEqual({
      status: "ok",
      output: { number: 12 },
    });
    expect(provider.triggerPipeline).toHaveBeenCalledWith("7", "release/9");
    // The build's activity row names the approval it stood on.
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "app.build.trigger",
        data: expect.objectContaining({
          branch: "release/9",
          viaChannel: "mcp",
          approvalId: "approval-7",
        }),
      }),
    ]);
  });
});

describe("the catalog's reads", () => {
  it("reads the overview only under a strong-read grant", async () => {
    expect(await run(admin, "serviceCatalog.overview", {})).toMatchObject({
      status: "approvalRequired",
      approvalId: "grant-1",
    });
    expect(catalog.listServiceOverview).not.toHaveBeenCalled();
    grant();
    expect(await run(admin, "serviceCatalog.overview", {})).toEqual({
      status: "ok",
      output: { services: [] },
    });
  });

  it("refuses the overview to an engineer before any grant", async () => {
    expect(await run(engineer, "serviceCatalog.overview", {})).toMatchObject({
      status: "refused",
      code: "forbidden",
    });
    expect(approvals.requestStrongReadGrant).not.toHaveBeenCalled();
  });

  it("previews a generated pipeline for a registrant, not a QA", async () => {
    vi.stubEnv("DEPLOY_REGISTRY", "registry.example.com");
    const input = {
      componentKey: "acme-web",
      buildSpec: {
        images: [
          {
            name: "acme-web",
            dockerfile: "Dockerfile",
            context: ".",
          },
        ],
        bundleFiles: [{ from: "compose.yaml", to: "compose.yaml" }],
        branches: ["main"],
      },
    };
    const ok = await run(engineer, "serviceCatalog.pipelinePreview", input);
    expect(ok).toMatchObject({ status: "ok" });
    expect(JSON.stringify(ok)).toContain("acme-web");
    expect(
      await run(qa, "serviceCatalog.pipelinePreview", input)
    ).toMatchObject({ status: "refused", code: "forbidden" });
    vi.unstubAllEnvs();
  });
});

describe("CI pipelines of a branch", () => {
  const input = { componentKey: "acme-web", branch: "main" };
  const pipeline = (number: number, status: string) => ({
    number,
    status,
    event: "push",
    branch: "main",
    commitSha: `sha${number}`,
    message: `Change ${number}`,
    author: "dev-one",
    createdAt: new Date(),
    startedAt: null,
    finishedAt: null,
    errors: [],
  });
  const detail = (number: number, status: string) => ({
    ...pipeline(number, status),
    workflows: [
      {
        id: 1,
        name: "build",
        state: status,
        steps: [
          {
            id: 9,
            pid: 2,
            name: "test",
            state: status,
            exitCode: 1,
            error: null,
            startedAt: null,
            finishedAt: null,
          },
        ],
      },
    ],
  });

  beforeEach(() => {
    apps.componentTargetBranches.mockResolvedValue([
      { projectId: P, sourceBranch: "main" },
    ]);
  });

  it("lists the unregistered pipelines of a branch", async () => {
    provider.listPipelines.mockResolvedValue([pipeline(8, "failure")]);
    provider.getPipelineDetail.mockResolvedValue(detail(8, "failure"));
    const result = await run(engineer, "builds.pipelines", input);
    expect(result).toMatchObject({
      status: "ok",
      output: { ciUnavailable: false, pipelines: [{ number: 8 }] },
    });
    expect(provider.listPipelines).toHaveBeenCalledWith(
      "7",
      "main",
      expect.anything()
    );
  });

  it("reads one pipeline with its steps", async () => {
    provider.getPipelineDetail.mockResolvedValue(detail(8, "failure"));
    const result = await run(engineer, "builds.pipeline", {
      ...input,
      number: 8,
    });
    expect(result).toMatchObject({
      status: "ok",
      output: {
        number: 8,
        workflows: [{ steps: [{ id: 9, name: "test" }] }],
      },
    });
  });

  it("caps a step log at 300 lines for an agent", async () => {
    provider.getPipelineDetail.mockResolvedValue(detail(8, "failure"));
    provider.getStepLog.mockResolvedValue({
      lines: Array.from({ length: 301 }, (_, i) => `line ${i}`),
      truncated: false,
    });
    const result = await run(engineer, "builds.stepLog", {
      ...input,
      number: 8,
      stepId: 9,
    });
    expect(result).toEqual({
      status: "ok",
      output: {
        lines: Array.from({ length: 300 }, (_, i) => `line ${i + 1}`),
        truncated: true,
      },
    });
    // The whole log is read, to be filtered before it is cut.
    expect(provider.getStepLog).toHaveBeenCalledWith("7", 8, 9, 5000);
  });

  it("hides credentials and personal data in a step log", async () => {
    provider.getPipelineDetail.mockResolvedValue(detail(8, "failure"));
    provider.getStepLog.mockResolvedValue({
      lines: [
        // The cut of the log can fall inside a key.
        "c2VjcmV0LWtleS1ib2R5LW9uZQ==",
        "-----END PRIVATE KEY-----",
        "+ ./gradlew build",
        "DB_PASSWORD=hunter2hunter",
        "-----BEGIN PRIVATE KEY-----",
        "c2VjcmV0LWtleS1ib2R5LXR3bw==",
        "-----END PRIVATE KEY-----",
        "notified dev@example.com",
        "BUILD FAILED in 12s",
      ],
      truncated: true,
    });
    const result = await run(engineer, "builds.stepLog", {
      ...input,
      number: 8,
      stepId: 9,
    });
    expect(result).toEqual({
      status: "ok",
      output: {
        lines: [
          REDACTED_LINE,
          "+ ./gradlew build",
          REDACTED_LINE,
          REDACTED_LINE,
          expect.stringMatching(/^notified (?!dev@example\.com)/),
          "BUILD FAILED in 12s",
        ],
        truncated: true,
      },
    });
  });

  it("hides a key that starts above the cut, and colored credentials", async () => {
    provider.getPipelineDetail.mockResolvedValue(detail(8, "failure"));
    provider.getStepLog.mockResolvedValue({
      lines: [
        "#12 0.3 -----BEGIN PRIVATE KEY-----",
        ...Array.from({ length: 20 }, () => "#12 0.3 c2VjcmV0LWtleQ=="),
        "#12 0.3 -----END PRIVATE KEY-----",
        "\u001b[1mDB_PASSWORD\u001b[0m=hunter2hunter",
        ...Array.from({ length: 290 }, (_, i) => `line ${i}`),
      ],
      truncated: false,
    });
    const text = JSON.stringify(
      await run(engineer, "builds.stepLog", { ...input, number: 8, stepId: 9 })
    );
    expect(text).toContain("line 289");
    expect(text).not.toContain("c2VjcmV0");
    expect(text).not.toContain("hunter2");
  });

  it("keeps an empty step log empty", async () => {
    provider.getPipelineDetail.mockResolvedValue(detail(8, "failure"));
    provider.getStepLog.mockResolvedValue({ lines: [], truncated: false });
    expect(
      await run(engineer, "builds.stepLog", { ...input, number: 8, stepId: 9 })
    ).toEqual({ status: "ok", output: { lines: [], truncated: false } });
  });

  it("hides credentials and addresses in what a pipeline says", async () => {
    const said = {
      message: "Fix login\npassword: hunter2hunter",
      author: "dev@example.com",
      errors: ["token: hunter2hunter"],
    };
    const broken = detail(8, "error");
    for (const step of broken.workflows[0]?.steps ?? []) {
      Object.assign(step, { error: "secret: hunter2hunter" });
    }
    provider.listPipelines.mockResolvedValue([
      { ...pipeline(8, "error"), ...said },
    ]);
    provider.getPipelineDetail.mockResolvedValue({ ...broken, ...said });
    for (const [id, more] of [
      ["builds.pipelines", {}],
      ["builds.pipeline", { number: 8 }],
    ] as const) {
      const text = JSON.stringify(
        await run(engineer, id, { ...input, ...more })
      );
      expect(text, id).toContain("Fix login");
      expect(text, id).not.toContain("hunter2");
      expect(text, id).not.toContain("dev@example.com");
    }
  });

  it("cancels a running pipeline without an approval and records it", async () => {
    provider.getPipelineDetail.mockResolvedValue(detail(8, "running"));
    expect(
      await run(engineer, "builds.cancel", { ...input, number: 8 })
    ).toEqual({ status: "ok", output: { number: 8 } });
    expect(provider.cancelPipeline).toHaveBeenCalledWith("7", 8);
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "app.build.cancel",
        data: expect.objectContaining({
          component: "acme-web",
          branch: "main",
          number: 8,
          viaChannel: "mcp",
        }),
      }),
    ]);
  });

  it("restarts a finished pipeline and answers the new number", async () => {
    provider.getPipelineDetail.mockResolvedValue(detail(8, "failure"));
    expect(
      await run(engineer, "builds.restart", { ...input, number: 8 })
    ).toEqual({ status: "ok", output: { number: 14 } });
    expect(provider.restartPipeline).toHaveBeenCalledWith("7", 8);
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "app.build.restart",
        data: expect.objectContaining({ number: 8, newNumber: 14 }),
      }),
    ]);
  });

  it("refuses a QA the run actions", async () => {
    provider.getPipelineDetail.mockResolvedValue(detail(8, "running"));
    for (const id of ["builds.cancel", "builds.restart"]) {
      expect(await run(qa, id, { ...input, number: 8 }), id).toMatchObject({
        status: "refused",
        code: "forbidden",
      });
    }
    expect(provider.cancelPipeline).not.toHaveBeenCalled();
    expect(provider.restartPipeline).not.toHaveBeenCalled();
  });

  it("weighs the environments a restart deploys to like a build", async () => {
    provider.getPipelineDetail.mockResolvedValue(detail(8, "failure"));
    environment("dev");
    const reaches = (kind: string, deploysBuild = true) =>
      apps.environmentsBuiltFrom.mockResolvedValue([
        { environmentId: ENV, kind: "dev", deploysBuild: true },
        { environmentId: OTHER_ENV, kind, deploysBuild },
      ]);
    reaches("prod");
    const refusal = {
      status: "refused",
      code: "agentEnvironmentReadOnly",
    };
    expect(
      await run(engineer, "builds.restart", { ...input, number: 8 })
    ).toMatchObject(refusal);
    expect(
      await run(engineer, "serviceCatalog.build", {
        ...input,
        environmentId: ENV,
      })
    ).toMatchObject(refusal);
    expect(provider.restartPipeline).not.toHaveBeenCalled();
    reaches("demo");
    expect(
      await run(engineer, "builds.restart", { ...input, number: 8 })
    ).toMatchObject({ status: "approvalRequired" });
    expect(provider.restartPipeline).not.toHaveBeenCalled();
    // A target that does not deploy the build does not count.
    reaches("prod", false);
    expect(
      await run(engineer, "builds.restart", { ...input, number: 8 })
    ).toMatchObject({ status: "ok" });
    // Canceling deploys nothing: no environment rule.
    reaches("prod");
    provider.getPipelineDetail.mockResolvedValue(detail(8, "running"));
    expect(
      await run(engineer, "builds.cancel", { ...input, number: 8 })
    ).toMatchObject({ status: "ok" });
  });

  it("acts in the project that grants deploy:run among the branch's targets", async () => {
    const OTHER_P = "0197f3a0-1b2c-7def-8000-0123456789f2";
    const both = scopeOf("engineer", "engineer", {
      projectRoles: { [OTHER_P]: "viewer", [P]: "engineer" },
    });
    provider.getPipelineDetail.mockResolvedValue(detail(8, "running"));
    apps.componentTargetBranches.mockResolvedValue([
      { projectId: OTHER_P, sourceBranch: "main" },
      { projectId: P, sourceBranch: "main" },
    ]);
    expect(
      await run(both, "builds.cancel", { ...input, number: 8 })
    ).toMatchObject({ status: "ok" });
    // The only runnable project targets another branch: forbidden.
    provider.cancelPipeline.mockClear();
    apps.componentTargetBranches.mockResolvedValue([
      { projectId: OTHER_P, sourceBranch: "main" },
      { projectId: P, sourceBranch: "release" },
    ]);
    expect(
      await run(both, "builds.cancel", { ...input, number: 8 })
    ).toMatchObject({ status: "refused", code: "forbidden" });
    expect(provider.cancelPipeline).not.toHaveBeenCalled();
  });

  it("waits for a strong approval when acting as an integration manager", async () => {
    provider.getPipelineDetail.mockResolvedValue(detail(8, "running"));
    expect(
      await run(admin, "builds.cancel", {
        ...input,
        number: 8,
        asIntegrationManager: true,
      })
    ).toMatchObject({ status: "approvalRequired" });
    expect(provider.cancelPipeline).not.toHaveBeenCalled();
  });
});

describe("the refusal codes", () => {
  const REFUSALS = { ...setupArea.REFUSALS, ...catalogArea.REFUSALS };

  it.each(["ar", "en", "es", "id", "zh"])(
    "words every code the setup and catalog actions can emit in %s",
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

  it("lists every code the cores throw", () => {
    const thrown = new Set<string>();
    for (const name of [
      "apps",
      "provisioning",
      "new-environment",
      "setup-detect",
      "environment-setup",
    ]) {
      const source = readFileSync(`server/services/${name}.ts`, "utf8");
      for (const match of source.matchAll(
        /CodedHTTPException\(\s*\d+,\s*"(\w+)"/g
      )) {
        if (match[1]) thrown.add(match[1]);
      }
      for (const match of source.matchAll(
        /fail\(\s*\d+,\s*(?:`[^`]*`|"[^"]*"),\s*"(\w+)"\s*\)/g
      )) {
        if (match[1]) thrown.add(match[1]);
      }
    }
    const setupErrors = readFileSync(
      "server/services/environment-setup.ts",
      "utf8"
    );
    const block = /export const SETUP_ERRORS = \{([\s\S]*?)\n\}/.exec(
      setupErrors
    )?.[1];
    for (const match of block?.matchAll(/^ {2}(\w+):/gm) ?? []) {
      // `forbidden` is the plain 403's code, worded by the status.
      if (match[1] && match[1] !== "forbidden") thrown.add(match[1]);
    }
    thrown.add("pipelineFileExists");
    for (const code of thrown) {
      expect(Object.keys(REFUSALS), code).toContain(code);
    }
  });
});
