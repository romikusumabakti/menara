import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionScopeMock } from "./support/session-scope";

// The New environment API (server/services/new-environment) without a
// database: the context it reads, the order of its writes, and how it maps
// refusals. The services it drives (the setup, service registration,
// detection, builds) are stubbed; their own rules are tested in their own files.

process.env.SECRETS_KEY ??= Buffer.alloc(32, 7).toString("base64");

const PROJECT_ID = "0197f3a0-1b2c-7def-8000-0123456789f1";
const OPEN_SERVER = "0197f3a0-1b2c-7def-8000-0123456789c1";
const RESTRICTED_SERVER = "0197f3a0-1b2c-7def-8000-0123456789c2";
const DB_HOST = "0197f3a0-1b2c-7def-8000-0123456789d1";
const CI = "0197f3a0-1b2c-7def-8000-0123456789b1";
const ZONE = "0197f3a0-1b2c-7def-8000-0123456789e1";
const ENV_ID = "0197f3a0-1b2c-7def-8000-012345678901";
const TARGET_ID = "0197f3a0-1b2c-7def-8000-012345678902";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  projectRole: "engineer" as string | null,
  orgRole: "engineer",
  // Rows by table name; the fake db ignores `where` (fixtures are per test).
  rows: {} as Record<string, Row[]>,
  updates: [] as { table: string; values: Row; where: unknown }[],
  inserts: [] as string[],
  services: [] as Row[],
  calls: [] as string[],
  activity: [] as Row[],
}));

vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Row) => {
    state.activity.push(input);
  },
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => ({
    user: { id: "user-1", role: state.orgRole },
    session: { signInMethod: "passkey" },
  })),
}));

// The routes' cores take the session's scope (accessScopeFromSession),
// answered from the session fakes below.
vi.mock("@/lib/access-scope", (importOriginal) =>
  sessionScopeMock(importOriginal)
);
vi.mock("@/lib/authz", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/authz")>();
  const { canProject } = await import("@/lib/permissions");
  const { HTTPException } = await import("hono/http-exception");
  return {
    ...real,
    getProjectAccess: vi.fn(async () => ({
      all: false,
      roles: { [PROJECT_ID]: state.projectRole },
    })),
    requireProjectPermission: vi.fn(
      async (_scope: unknown, perms: Parameters<typeof canProject>[1]) => {
        const role = state.projectRole;
        if (!role) throw new HTTPException(404, { message: "Not Found" });
        if (!canProject(role as "viewer", perms)) {
          throw new HTTPException(403, { message: "Forbidden" });
        }
        return {
          session: {
            user: { id: "user-1", role: state.orgRole },
            session: { signInMethod: "passkey" },
          },
          role,
          projectId: PROJECT_ID,
        };
      }
    ),
  };
});

vi.mock("@/lib/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const chain = (table: unknown) => {
    const rows = () => state.rows[getTableName(table as never)] ?? [];
    const q: Record<string, unknown> = {};
    for (const m of ["where", "limit", "orderBy", "innerJoin", "leftJoin"]) {
      q[m] = () => q;
    }
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is awaited
    q.then = (resolve: (r: Row[]) => unknown, reject: () => unknown) =>
      Promise.resolve(rows()).then(resolve, reject);
    return q;
  };
  return {
    db: {
      select: () => ({ from: chain }),
      update: (table: unknown) => ({
        set: (values: Row) => ({
          where: (where: unknown) => {
            state.updates.push({
              table: getTableName(table as never),
              values,
              where,
            });
            // Awaited as is, or with .returning() (the conditional default).
            return Object.assign(Promise.resolve(), {
              returning: async () => [{ id: PROJECT_ID }],
            });
          },
        }),
      }),
      insert: (table: unknown) => {
        state.inserts.push(getTableName(table as never));
        throw new Error("unexpected insert");
      },
      transaction: () => {
        throw new Error("unexpected transaction");
      },
    },
  };
});

vi.mock("@/lib/service-catalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/service-catalog")>()),
  listServices: vi.fn(async () => state.services),
}));

vi.mock("@/lib/domains/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domains/repository")>()),
  listZones: vi.fn(async () => [{ id: ZONE, name: "Example.test" }]),
}));

vi.mock("@/lib/deploy/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/deploy/repository")>()),
  flagDeployNextBuild: vi.fn(async (id: string) => {
    state.calls.push(`flag:${id}`);
  }),
}));

const detection = vi.hoisted(() => ({
  composeFile: "compose.yaml",
  composeOverrides: [] as string[],
  projectName: null,
  services: [
    {
      name: "web",
      image: null,
      build: ".",
      ports: [{ host: "8080", container: 80 }],
      profiles: [] as string[],
      containerName: null,
    },
  ],
  dockerfiles: ["Dockerfile"],
  pipeline: { kind: "none" } as
    | { kind: "none" }
    | { kind: "custom"; notifiesMenara: boolean },
  entryService: "web",
  entryContainerPort: 80,
  issues: [] as string[],
}));

vi.mock("@/server/services/setup-detect", () => ({
  detectComponentRepo: vi.fn(async () => {
    state.calls.push("detect");
    return detection;
  }),
}));

vi.mock("@/server/services/preflight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/preflight")>()),
  freeEntryPort: vi.fn(async () => 8104),
}));

vi.mock("@/server/services/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/environments")>()),
  uniqueEnvSlug: vi.fn(async () => "dev"),
}));

vi.mock("@/server/services/environment-domains", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/server/services/environment-domains")
  >()),
  listProjectAccessPoliciesFor: vi.fn(async () => [
    { id: "pol-other", name: "Contractors" },
    { id: "pol-internal", name: "Example Internal" },
  ]),
}));

vi.mock("@/server/services/ci-connections", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/server/services/ci-connections")
  >()),
  listConnectionOptions: vi.fn(async () => [
    { id: CI, name: "Woodpecker", forge: "bitbucket", hasForgeToken: true },
  ]),
  getProviderForConnection: vi.fn(async () => ({
    listRepos: async () => [
      {
        ciRepoId: "",
        fullName: "acme/canary-a",
        forgeRemoteId: "{r1}",
        active: false,
      },
      {
        ciRepoId: "7",
        fullName: "acme/hris",
        forgeRemoteId: "{r2}",
        active: true,
      },
      {
        ciRepoId: "8",
        fullName: "acme/other-thing",
        forgeRemoteId: "{r3}",
        active: true,
        defaultBranch: "develop",
      },
    ],
  })),
}));

const setup = vi.hoisted(() => ({
  previewEnvironmentSetup: vi.fn(),
  createEnvironmentSetup: vi.fn(),
  getCopySource: vi.fn(),
}));
// The New environment core calls the scope variants (`…For(scope, …)`):
// the fakes record the arguments after the scope.
vi.mock("@/server/services/environment-setup", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/server/services/environment-setup")
  >()),
  previewEnvironmentSetupFor: (_scope: unknown, input: unknown) =>
    setup.previewEnvironmentSetup(input),
  createEnvironmentSetupFor: (_scope: unknown, input: unknown) =>
    setup.createEnvironmentSetup(input),
  getCopySourceFor: (_scope: unknown, id: string) => setup.getCopySource(id),
}));

const apps = vi.hoisted(() => ({
  registerSetupServices: vi.fn(),
  ensureComponentBranch: vi.fn(),
  triggerComponentBuild: vi.fn(),
}));
vi.mock("@/server/services/apps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/apps")>()),
  registerSetupServices: apps.registerSetupServices,
  // The scope the core passes last is the session's (not recorded).
  ensureComponentBranch: (key: string, branch: string, projectId: string) =>
    apps.ensureComponentBranch(key, branch, projectId),
  triggerComponentBuildFor: (_scope: unknown, key: string, branch: string) =>
    apps.triggerComponentBuild(key, branch),
}));

const { app } = await import("@/server/app");
const { PgDialect } = await import("drizzle-orm/pg-core");
type SQL = import("drizzle-orm").SQL;
const { CodedHTTPException } = await import("@/server/errors");

function post(path: string, body: unknown) {
  return app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const freshInput = {
  projectId: PROJECT_ID,
  name: "Dev",
  repos: [
    { ciConnectionId: CI, repoFullName: "acme/canary-a", branch: "main" },
  ],
  needsDatabase: false,
  address: { label: "" },
  serverId: OPEN_SERVER,
};

/** A registered service (once of the legacy app `hris`). */
const hrisService = (pipelineMode: "custom" | "generated") => ({
  key: "hris",
  ciConnectionId: CI,
  repoFullName: "acme/hris",
  ciRepoId: "7",
  pipelineMode,
  buildSpec:
    pipelineMode === "generated"
      ? {
          branches: ["main"],
          images: [{ name: "hris", dockerfile: "Dockerfile", context: "." }],
          bundleFiles: [{ from: "compose.yaml", to: "compose.yaml" }],
          checks: [],
          timeoutMinutes: 60,
        }
      : null,
});

const emptyPreview = {
  issues: [],
  plan: [],
  creates: [],
  suggestedEntryPort: 8104,
  suggestedServices: [],
  slug: "dev",
};

afterEach(() => {
  delete process.env.ACCESS_DEFAULT_POLICY_NAME;
});

beforeEach(() => {
  // The instance names its default Access policy; matched case-insensitively.
  process.env.ACCESS_DEFAULT_POLICY_NAME = "example internal";
  state.projectRole = "engineer";
  state.orgRole = "engineer";
  state.rows = {
    projects: [
      { id: PROJECT_ID, key: "CNRY", name: "Canary", defaultServerId: null },
    ],
    servers: [
      { id: OPEN_SERVER, name: "dev-1", placement: "open" },
      { id: RESTRICTED_SERVER, name: "prod-1", placement: "restricted" },
    ],
    database_hosts: [{ id: DB_HOST, serverId: OPEN_SERVER }],
    environment_services: [],
    environments: [],
    deploy_targets: [{ id: TARGET_ID }],
  };
  state.updates = [];
  state.inserts = [];
  state.services = [];
  state.calls = [];
  state.activity = [];
  detection.pipeline = { kind: "none" };
  for (const fn of [...Object.values(setup), ...Object.values(apps)]) {
    fn.mockReset();
  }
  setup.previewEnvironmentSetup.mockImplementation(async () => {
    state.calls.push("preview");
    return emptyPreview;
  });
  setup.createEnvironmentSetup.mockImplementation(async () => {
    state.calls.push("create");
    return {
      environmentId: ENV_ID,
      projectKey: "CNRY",
      envSlug: "dev",
      runId: "run-1",
    };
  });
  apps.registerSetupServices.mockImplementation(async () => {
    state.calls.push("register");
    return [];
  });
  apps.ensureComponentBranch.mockImplementation(async () => {
    state.calls.push("ensureBranch");
    return { added: true, pipelineFileFailures: [] };
  });
  apps.triggerComponentBuild.mockImplementation(async () => {
    state.calls.push("build");
    return { number: 1 };
  });
});

describe("POST /api/setup/new-environment", () => {
  it("creates from a fresh repo", async () => {
    const res = await post("/api/setup/new-environment", freshInput);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      environmentId: ENV_ID,
      envSlug: "dev",
      runId: "run-1",
      buildFailures: [],
      pipelineFileFailures: [],
    });

    // One new generated service, named from the repo, without an app.
    expect(apps.registerSetupServices).toHaveBeenCalledTimes(1);
    expect(apps.registerSetupServices.mock.calls[0]?.[0]).toMatchObject([
      {
        componentKey: "canary-a",
        ciConnectionId: CI,
        forgeRemoteId: "{r1}",
        bundleImage: "canary-a-deploy",
        pipelineMode: "generated",
        buildSpec: { branches: ["main"] },
      },
    ]);
    // The build spec is detection's (server-derived); the new environment's
    // branch is the one that builds.
    expect(apps.registerSetupServices.mock.calls[0]?.[1]).toEqual({
      "canary-a": ["main"],
    });

    // The resolved setup: no app.
    const created = setup.createEnvironmentSetup.mock.calls[0]?.[0];
    expect(created).not.toHaveProperty("appId");
    expect(created).toMatchObject({
      projectId: PROJECT_ID,
      name: "Dev",
      server: { serverId: OPEN_SERVER },
      targets: [{ componentKey: "canary-a", sourceBranch: "main" }],
      domain: {
        kind: "tunnel",
        zoneId: ZONE,
        label: "cnry-dev",
        accessPolicyId: "pol-internal",
        entryPort: 8104,
      },
    });

    // Checked before registering. Provisioning started (runId) and flags
    // the targets itself, after its database and domain steps: never here.
    expect(state.calls).toEqual([
      "detect",
      "preview",
      "register",
      "create",
      "build",
    ]);
    const deploys = await import("@/lib/deploy/repository");
    expect(deploys.flagDeployNextBuild).not.toHaveBeenCalled();
    expect(apps.triggerComponentBuild).toHaveBeenCalledWith("canary-a", "main");
  });

  it("records one serviceCatalog.registered row per registered repo", async () => {
    const res = await post("/api/setup/new-environment", freshInput);
    expect(res.status).toBe(201);
    expect(
      state.activity.filter((a) => a.action === "serviceCatalog.registered")
    ).toEqual([
      {
        actorId: "user-1",
        action: "serviceCatalog.registered",
        entityType: "service",
        entityId: "canary-a",
        data: {
          componentKey: "canary-a",
          repo: "acme/canary-a",
          connection: "Woodpecker",
          pipelineMode: "generated",
          project: "Canary",
        },
      },
    ]);
  });

  it("first server choice becomes the project default", async () => {
    const res = await post("/api/setup/new-environment", freshInput);
    expect(res.status).toBe(201);
    expect(state.updates).toMatchObject([
      { table: "projects", values: { defaultServerId: OPEN_SERVER } },
    ]);
    // Only while the project has none: a default set meanwhile stays.
    const { sql, params } = new PgDialect().sqlToQuery(
      state.updates[0]?.where as SQL
    );
    expect(sql).toBe(
      '(("projects"."id" = $1) and (("projects"."default_server_id" is null)))'
    );
    expect(params).toEqual([PROJECT_ID]);
    // The same row and data editProject writes for a default server change.
    expect(
      state.activity.filter((a) => a.action !== "serviceCatalog.registered")
    ).toEqual([
      {
        actorId: "user-1",
        action: "project.defaultServerChanged",
        entityType: "project",
        entityId: PROJECT_ID,
        data: { project: "Canary", server: "dev-1" },
      },
    ]);
  });

  it("a server manager's restricted choice becomes the default", async () => {
    state.orgRole = "admin";
    const res = await post("/api/setup/new-environment", {
      ...freshInput,
      serverId: RESTRICTED_SERVER,
    });
    expect(res.status).toBe(201);
    expect(state.updates).toMatchObject([
      { table: "projects", values: { defaultServerId: RESTRICTED_SERVER } },
    ]);
  });

  it("an engineer cannot make a restricted server the default", async () => {
    const res = await post("/api/setup/new-environment", {
      ...freshInput,
      serverId: RESTRICTED_SERVER,
    });
    // Not placeable for the engineer: refused before anything is written.
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "invalid" });
    expect(state.updates).toEqual([]);
    expect(setup.createEnvironmentSetup).not.toHaveBeenCalled();
  });

  it("never overwrites a set default, even with another choice", async () => {
    state.orgRole = "admin";
    state.rows.projects = [
      { id: PROJECT_ID, key: "CNRY", defaultServerId: OPEN_SERVER },
    ];
    const res = await post("/api/setup/new-environment", {
      ...freshInput,
      serverId: RESTRICTED_SERVER,
    });
    expect(res.status).toBe(201);
    expect(state.updates).toEqual([]);
    expect(
      state.activity.filter((a) => a.action !== "serviceCatalog.registered")
    ).toEqual([]);
  });

  it("keeps an existing project default", async () => {
    state.rows.projects = [
      { id: PROJECT_ID, key: "CNRY", defaultServerId: OPEN_SERVER },
    ];
    const res = await post("/api/setup/new-environment", {
      ...freshInput,
      serverId: undefined,
    });
    expect(res.status).toBe(201);
    expect(state.updates).toEqual([]);
  });

  it("adds the environment branch", async () => {
    state.services = [hrisService("generated")];
    const res = await post("/api/setup/new-environment", {
      ...freshInput,
      repos: [{ ciConnectionId: CI, repoFullName: "acme/hris", branch: "uat" }],
    });
    expect(res.status).toBe(201);
    expect(apps.registerSetupServices).not.toHaveBeenCalled();
    expect(apps.ensureComponentBranch).toHaveBeenCalledWith(
      "hris",
      "uat",
      PROJECT_ID
    );
    expect(setup.createEnvironmentSetup.mock.calls[0]?.[0]).toMatchObject({
      targets: [{ componentKey: "hris", sourceBranch: "uat" }],
    });
    expect(state.calls.indexOf("ensureBranch")).toBeLessThan(
      state.calls.indexOf("create")
    );
  });

  it("registers a new repo as a service next to a registered one", async () => {
    state.services = [hrisService("custom")];
    const res = await post("/api/setup/new-environment", {
      ...freshInput,
      repos: [
        { ciConnectionId: CI, repoFullName: "acme/hris", branch: "main" },
        {
          ciConnectionId: CI,
          repoFullName: "acme/canary-a",
          branch: "main",
        },
      ],
    });
    expect(res.status).toBe(201);
    expect(apps.registerSetupServices).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          componentKey: "canary-a",
          forgeRemoteId: "{r1}",
        }),
      ],
      { hris: ["main"], "canary-a": ["main"] },
      // The session's person registers, through their scope.
      expect.objectContaining({ userId: "user-1" })
    );
    expect(
      setup.createEnvironmentSetup.mock.calls[0]?.[0].targets
    ).toMatchObject([{ componentKey: "hris" }, { componentKey: "canary-a" }]);
  });

  it("deploys registered services picked by key, of any former app", async () => {
    state.services = [
      hrisService("custom"),
      { ...hrisService("custom"), key: "ledger", repoFullName: "acme/ledger" },
    ];
    const res = await post("/api/setup/new-environment", {
      ...freshInput,
      repos: [],
      services: [
        { componentKey: "ledger", branch: "kestrel/dev" },
        { componentKey: "hris", branch: "main" },
      ],
    });
    expect(res.status).toBe(201);
    expect(apps.registerSetupServices).not.toHaveBeenCalled();
    expect(
      setup.createEnvironmentSetup.mock.calls[0]?.[0].targets
    ).toMatchObject([
      { componentKey: "ledger", sourceBranch: "kestrel/dev" },
      { componentKey: "hris", sourceBranch: "main" },
    ]);
  });

  it("accepts only the project's services once it has sources", async () => {
    state.services = [
      hrisService("custom"),
      { ...hrisService("custom"), key: "ledger", repoFullName: "acme/ledger" },
    ];
    state.rows.project_services = [{ key: "hris" }];
    const refused = await post("/api/setup/new-environment", {
      ...freshInput,
      repos: [],
      services: [{ componentKey: "ledger", branch: "main" }],
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: "componentNotInSources",
    });
    expect(setup.createEnvironmentSetup).not.toHaveBeenCalled();

    const accepted = await post("/api/setup/new-environment", {
      ...freshInput,
      repos: [],
      services: [{ componentKey: "hris", branch: "main" }],
    });
    expect(accepted.status).toBe(201);
  });

  it("accepts any registered service while the project has no sources", async () => {
    state.services = [
      { ...hrisService("custom"), key: "ledger", repoFullName: "acme/ledger" },
    ];
    state.rows.project_services = [];
    const res = await post("/api/setup/new-environment", {
      ...freshInput,
      repos: [],
      services: [{ componentKey: "ledger", branch: "main" }],
    });
    expect(res.status).toBe(201);
  });

  it("unique violation maps to an issue", async () => {
    for (const [refusal, code] of [
      ["environmentNameTaken", "nameTaken"],
      ["environmentSlugTaken", "nameTaken"],
      ["environmentSlugAliasTaken", "nameTaken"],
      ["domainHostnameTaken", "domainTaken"],
    ] as const) {
      setup.createEnvironmentSetup.mockRejectedValueOnce(
        new CodedHTTPException(409, refusal, "taken")
      );
      const res = await post("/api/setup/new-environment", freshInput);
      expect(res.status, refusal).toBe(409);
      expect(await res.json(), refusal).toMatchObject({ code });
    }
  });

  it("passes a chosen URL name to the setup instead of deriving one", async () => {
    const { uniqueEnvSlug } = await import("@/server/services/environments");
    vi.mocked(uniqueEnvSlug).mockClear();
    const res = await post("/api/setup/new-environment", {
      ...freshInput,
      slug: "canary-west",
    });
    expect(res.status).toBe(201);
    expect(uniqueEnvSlug).not.toHaveBeenCalled();
    expect(setup.previewEnvironmentSetup.mock.calls[0]?.[0]).toMatchObject({
      slug: "canary-west",
    });
    expect(setup.createEnvironmentSetup.mock.calls[0]?.[0]).toMatchObject({
      slug: "canary-west",
    });
  });

  it("leaves the slug out of the setup when none is chosen", async () => {
    await post("/api/setup/new-environment", freshInput);
    expect(setup.createEnvironmentSetup.mock.calls[0]?.[0]).not.toHaveProperty(
      "slug"
    );
  });

  it("a chosen URL name's refusals keep their codes", async () => {
    for (const [code, status] of [
      ["environmentSlugInvalid", 400],
      ["environmentSlugReserved", 400],
      ["environmentSlugTaken", 409],
      ["environmentSlugAliasTaken", 409],
    ] as const) {
      setup.previewEnvironmentSetup.mockResolvedValueOnce({
        ...emptyPreview,
        issues: [{ field: "slug", code }],
      });
      const res = await post("/api/setup/new-environment", {
        ...freshInput,
        slug: "canary-west",
      });
      expect(res.status, code).toBe(status);
      expect(await res.json(), code).toMatchObject({ code });
    }
    expect(setup.createEnvironmentSetup).not.toHaveBeenCalled();
    // Taken between the check and the insert: still the slug's refusal.
    setup.createEnvironmentSetup.mockRejectedValueOnce(
      new CodedHTTPException(409, "environmentSlugTaken", "taken")
    );
    const res = await post("/api/setup/new-environment", {
      ...freshInput,
      slug: "canary-west",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "environmentSlugTaken" });
  });

  it("refuses before registering when the setup checks fail", async () => {
    setup.previewEnvironmentSetup.mockResolvedValueOnce({
      ...emptyPreview,
      issues: [{ field: "name", code: "environmentNameTaken" }],
    });
    const res = await post("/api/setup/new-environment", freshInput);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "nameTaken" });
    expect(apps.registerSetupServices).not.toHaveBeenCalled();
    expect(setup.createEnvironmentSetup).not.toHaveBeenCalled();
  });

  it("a failed registration leaves no environment", async () => {
    apps.registerSetupServices.mockRejectedValueOnce(
      new CodedHTTPException(409, "pipelineFileExists", "exists")
    );
    const res = await post("/api/setup/new-environment", freshInput);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "pipelineFileExists" });
    expect(setup.createEnvironmentSetup).not.toHaveBeenCalled();
  });

  it("returns pipeline file commit failures per branch", async () => {
    const failure = {
      componentKey: "canary-a",
      branch: "main",
      code: null,
      error: "Branch main does not exist",
    };
    apps.registerSetupServices.mockResolvedValueOnce([failure]);
    const res = await post("/api/setup/new-environment", freshInput);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ pipelineFileFailures: [failure] });
  });

  it("returns the added branch's pipeline file failure", async () => {
    state.services = [hrisService("generated")];
    const failure = {
      componentKey: "hris",
      branch: "uat",
      code: "pipelineFileExists",
      error: "pipelineFileExists",
    };
    apps.ensureComponentBranch.mockResolvedValueOnce({
      added: true,
      pipelineFileFailures: [failure],
    });
    const res = await post("/api/setup/new-environment", {
      ...freshInput,
      repos: [{ ciConnectionId: CI, repoFullName: "acme/hris", branch: "uat" }],
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ pipelineFileFailures: [failure] });
  });

  it("reports a failed first build without failing the create", async () => {
    apps.triggerComponentBuild.mockRejectedValueOnce(
      new CodedHTTPException(409, "componentNotActivated", "no repo")
    );
    const res = await post("/api/setup/new-environment", freshInput);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      environmentId: ENV_ID,
      buildFailures: [
        { componentKey: "canary-a", code: "componentNotActivated" },
      ],
    });
  });

  it("answers stable codes when a repo cannot be read", async () => {
    const { HTTPException } = await import("hono/http-exception");
    const detect = await import("@/server/services/setup-detect");
    for (const [status, code] of [
      [400, "repoUnreadable"],
      [404, "repoNotFound"],
      [502, "ciUnavailable"],
    ] as const) {
      vi.mocked(detect.detectComponentRepo).mockRejectedValueOnce(
        new HTTPException(status, { message: "x" })
      );
      const res = await post("/api/setup/new-environment/preview", freshInput);
      expect(res.status, code).toBe(status);
      expect(await res.json(), code).toMatchObject({ code });
    }
  });

  it("answers repoNotFound when the CI server no longer lists the repo", async () => {
    const ci = await import("@/server/services/ci-connections");
    vi.mocked(ci.getProviderForConnection).mockResolvedValueOnce({
      listRepos: async () => [],
    } as never);
    const res = await post("/api/setup/new-environment", freshInput);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "repoNotFound" });
    expect(apps.registerSetupServices).not.toHaveBeenCalled();
  });

  it("answers ciUnavailable when the CI server fails", async () => {
    const ci = await import("@/server/services/ci-connections");
    const { CiProviderError } = await import("@/lib/ci/types");
    vi.mocked(ci.getProviderForConnection).mockResolvedValueOnce({
      listRepos: async () => {
        throw new CiProviderError("down", 503);
      },
    } as never);
    const res = await post("/api/setup/new-environment", freshInput);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "ciUnavailable" });
  });

  it("only an integration manager chooses a pipeline", async () => {
    const chosen = {
      ...freshInput,
      advanced: {
        pipelines: [{ repoFullName: "acme/canary-a", mode: "custom" }],
      },
    };
    for (const path of [
      "/api/setup/new-environment",
      "/api/setup/new-environment/preview",
    ]) {
      const res = await post(path, chosen);
      expect(res.status, path).toBe(403);
      expect(await res.json()).toMatchObject({ code: "pipelineForbidden" });
    }
    expect(state.calls).toEqual([]);
    state.orgRole = "admin";
    const res = await post("/api/setup/new-environment/preview", chosen);
    expect(res.status).toBe(200);
    expect((await res.json()).plan.registrations[0]).toMatchObject({
      pipelineMode: "custom",
      buildSpec: null,
    });
  });

  it("qa cannot create environments", async () => {
    state.orgRole = "qa";
    state.projectRole = "qa";
    for (const path of [
      "/api/setup/new-environment",
      "/api/setup/new-environment/preview",
    ]) {
      const res = await post(path, freshInput);
      expect(res.status, path).toBe(403);
    }
    expect(state.calls).toEqual([]);
  });
});

describe("POST /api/setup/new-environment/preview", () => {
  it("does not register anything or write the database", async () => {
    const res = await post("/api/setup/new-environment/preview", freshInput);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.plan.issues).toEqual([]);
    expect(body.plan.summary).toEqual({
      serverName: "dev-1",
      port: 8104,
      databaseName: null,
      url: "https://cnry-dev.example.test",
    });
    // The setup preview ran for the not-yet-registered service, without the
    // refusal its absence causes.
    expect(body.preview).toMatchObject({ issues: [], slug: "dev" });
    expect(apps.registerSetupServices).not.toHaveBeenCalled();
    expect(apps.ensureComponentBranch).not.toHaveBeenCalled();
    expect(apps.triggerComponentBuild).not.toHaveBeenCalled();
    expect(setup.createEnvironmentSetup).not.toHaveBeenCalled();
    expect(state.updates).toEqual([]);
    expect(state.inserts).toEqual([]);
  });

  it("port suggestion survives other issues", async () => {
    // The server has no database host: a shared database is refused.
    state.rows.database_hosts = [];
    const res = await post("/api/setup/new-environment/preview", {
      ...freshInput,
      needsDatabase: true,
      advanced: { database: { kind: "shared" } },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.plan.issues).toEqual([
      { field: "database.databaseHostId", code: "required" },
    ]);
    expect(body.plan.summary.port).toBe(8104);
    expect(body.preview).toBeNull();
    expect(setup.previewEnvironmentSetup).not.toHaveBeenCalled();
  });

  it("suggests a database name free of the copy source's", async () => {
    state.services = [hrisService("custom")];
    // The copy source's own database, on another host.
    state.rows.environment_services = [
      { dbName: "cnry_dev", dbRole: "cnry_dev", dbUser: null },
    ];
    setup.getCopySource.mockResolvedValue({
      environment: { id: ENV_ID, name: "Dev", projectId: PROJECT_ID },
      serverId: OPEN_SERVER,
      targets: [
        {
          componentKey: "hris",
          sourceBranch: "main",
          autoDeploy: true,
          deployDir: "/deployments/cnry-dev",
          services: ["web"],
          tagVariable: "IMAGE_TAG",
          preStartCommand: null,
          healthUrl: null,
          healthTimeoutSeconds: 180,
          backupBeforeDeploy: false,
        },
      ],
      database: { kind: "shared", databaseHostId: DB_HOST },
      domain: { kind: "none", zoneId: null, accessPolicyId: null },
      variables: [],
    });
    const res = await post("/api/setup/new-environment/preview", {
      ...freshInput,
      copyFromEnvironmentId: ENV_ID,
      repos: [],
      needsDatabase: true,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.plan.summary.databaseName).toBe("cnry_dev2");
    expect(body.plan.setup.targets).toMatchObject([
      { componentKey: "hris", sourceBranch: "main" },
    ]);
  });

  it("preselects no Access policy when the instance names none", async () => {
    delete process.env.ACCESS_DEFAULT_POLICY_NAME;
    const res = await post("/api/setup/new-environment/preview", freshInput);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.plan.issues).toEqual([
      { field: "domain.accessPolicyId", code: "required" },
    ]);
  });

  it("asks for an Access policy when Cloudflare cannot be read", async () => {
    const domains = await import("@/server/services/environment-domains");
    vi.mocked(domains.listProjectAccessPoliciesFor).mockRejectedValueOnce(
      new Error("fetch failed")
    );
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post("/api/setup/new-environment/preview", freshInput);
    errors.mockRestore();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.plan.issues).toEqual([
      { field: "domain.accessPolicyId", code: "required" },
    ]);
  });

  it("offers only placeable servers", async () => {
    const res = await post("/api/setup/new-environment/preview", {
      ...freshInput,
      serverId: RESTRICTED_SERVER,
    });
    const body = await res.json();
    expect(body.plan.issues).toContainEqual({
      field: "serverId",
      code: "invalid",
    });
    expect(body.preview).toBeNull();
  });
});

describe("GET /api/setup/repos", () => {
  it("lists matching repos with the service that builds each", async () => {
    state.services = [hrisService("custom")];
    const res = await app.request("/api/setup/repos?q=h");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      {
        ciConnectionId: CI,
        repoFullName: "acme/hris",
        componentKey: "hris",
        // The CI server does not know it: the usual name.
        defaultBranch: "main",
      },
      {
        ciConnectionId: CI,
        repoFullName: "acme/other-thing",
        componentKey: null,
        defaultBranch: "develop",
      },
    ]);
  });

  it("names a repo's non-artifact service when it builds several", async () => {
    // The artifact service sorts first.
    state.services = [
      {
        ...hrisService("custom"),
        key: "hris-legacy-web",
        pipelineMode: "generated",
        buildSpec: {
          branches: [],
          images: [],
          bundleFiles: [],
          artifact: { kind: "static", path: "dist" },
          checks: [
            { name: "b", image: "oven/bun:1", dir: ".", commands: ["x"] },
          ],
          timeoutMinutes: 60,
        },
      },
      hrisService("custom"),
    ];
    const res = await app.request("/api/setup/repos?q=hris");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject([
      { repoFullName: "acme/hris", componentKey: "hris" },
    ]);
  });

  it("refuses a user who may not register repos", async () => {
    state.orgRole = "qa";
    state.projectRole = "qa";
    const res = await app.request("/api/setup/repos?q=");
    expect(res.status).toBe(403);
  });
});
