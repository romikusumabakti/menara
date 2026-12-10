import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type {
  ActionContext,
  ActionDefinition,
  ApprovalSummary,
  EnvironmentKind,
} from "@/lib/actions/types";
import { REDACTED_LINE } from "@/lib/assistant/secret-filter";
import type { DeployLockWithLocker } from "@/lib/deploy/repository";
import type { ProjectRole } from "@/lib/permissions";

// The Deploys area for agents (batch 12a Task 10): the scope-taking cores
// behind deploy targets, the force-unlock, releases and the repository
// import enforce the same permission as the UI (role × action), the actions
// classify per the approval rule (a target delete is irreversible, the
// force-unlock is strong), every summary names the target without a secret,
// releases expose metadata only, and an agent call acts on the environment
// the runner checked and records its via. The repositories, the queue and
// the CI are stand-ins; the session routes keep their own suites
// (deploys-api, deploy-locks-api, releases-service, deploys-import-service).

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const PROJECT_ID = "0197f3a0-1b2c-7def-8000-0123456789f1";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const TARGET_ID = "0197f3a0-1b2c-7def-8000-0123456789b1";
const SERVER_ID = "0197f3a0-1b2c-7def-8000-0123456789c2";
const DEPLOYMENT_ID = "0197f3a0-1b2c-7def-8000-0123456789d1";
const RELEASE_ID = "0197f3a0-1b2c-7def-8000-0123456789d2";
const RUN_ID = "0197f3a0-1b2c-7def-8000-0123456789c1";
const CONNECTION_ID = "0197f3a0-1b2c-7def-8000-0123456789c3";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};
const SECRET_COMMAND = "API_TOKEN=s3cr3t-value ./migrate.sh";
// A call's consumed approval as the runner hands it to the core: its id and
// the proof (action, input hash) the store checks (lib/approvals/consumed).
const proofed = (actionId: string) => ({
  ...VIA,
  approvalId: "approval-7",
  approvalProof: { actionId, inputHash: `hash-of-${actionId}` },
});

const state = vi.hoisted(() => ({
  kind: "dev" as string | null,
  activity: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => {
    throw new Error("An agent call has no session");
  }),
}));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.activity.push(input);
  },
}));
const jobs = vi.hoisted(() => ({
  enqueue: vi.fn(async () => {}),
  pendingJobData: vi.fn(async () => []),
}));
vi.mock("@/lib/queue", () => jobs);
// Every select answers one environment row: its project and kind.
vi.mock("@/lib/db", () => {
  const query = {
    from: () => query,
    innerJoin: () => query,
    leftJoin: () => query,
    where: () => query,
    orderBy: () => query,
    limit: () => query,
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => void) =>
      Promise.resolve([
        { id: ENV_ID, projectId: PROJECT_ID, kind: state.kind, name: "Acme" },
      ]).then(resolve, reject),
  };
  return {
    db: {
      select: () => query,
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
    },
    pgClient: vi.fn(),
  };
});
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));

const target = () => ({
  id: TARGET_ID,
  environmentId: ENV_ID,
  componentKey: "acme-api",
  serverId: SERVER_ID,
  sourceBranch: "develop",
  autoDeploy: false,
  kind: "compose" as const,
  jarName: null,
  systemdUnit: null,
  deployDir: "/srv/acme",
  services: ["api"],
  tagVariable: "IMAGE_TAG",
  preStartCommand: SECRET_COMMAND,
  healthUrl: "https://ops:pw@acme.example.com/health?token=t0k3n",
  healthTimeoutSeconds: 180,
  backupBeforeDeploy: false,
  deployNextBuild: false,
  createdAt: new Date("2026-12-01T01:00:00Z"),
  updatedAt: new Date("2026-12-01T01:00:00Z"),
});

const repo = vi.hoisted(() => ({
  getTarget: vi.fn(),
  getTargetForComponent: vi.fn(),
  listEnvironmentServers: vi.fn(),
  listTargetsForEnvironment: vi.fn(),
  environmentUsesServer: vi.fn(async () => true),
  upsertTarget: vi.fn(),
  deleteTarget: vi.fn(async () => {}),
  listTargetDirsOnMachine: vi.fn(async () => []),
  supersedeHeldDeployments: vi.fn(async () => {}),
  getDeployLock: vi.fn(async (): Promise<DeployLockWithLocker | null> => null),
  insertDeployLock: vi.fn(async () => ({ held: [], canceled: [] })),
  countHeldDeployments: vi.fn(async () => 0),
  getEnvironmentForLock: vi.fn(async () => ({
    id: ENV_ID,
    name: "ACME QA",
    ownerId: null,
  })),
}));
vi.mock("@/lib/deploy/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/deploy/repository")>()),
  ...repo,
}));
const lockRelease = vi.hoisted(() => ({
  releaseLock: vi.fn(async () => ({ released: true, queued: ["dep-1"] })),
}));
vi.mock("@/lib/deploy/lock-release", () => lockRelease);
vi.mock("@/lib/environments/config-environment", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/environments/config-environment")
  >()),
  listConfigComponentKeys: async () => [],
}));
vi.mock("@/lib/teardown/guard", () => ({ tearingDownIn: async () => false }));
vi.mock("@/lib/variables/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/variables/repository")>()),
  getVariable: async () => null,
  listEnvironmentServiceKeys: async () => [],
}));
vi.mock("@/lib/service-catalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/service-catalog")>()),
  getService: async () => ({ key: "acme-web", buildSpec: null }),
  listServices: async () => [],
}));
const sources = vi.hoisted(() => ({
  recordTargetSourceIn: vi.fn(async () => {}),
  insertProjectService: vi.fn(async () => true),
}));
vi.mock("@/lib/project-sources", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-sources")>()),
  ...sources,
}));
vi.mock("@/lib/apps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/apps")>()),
  // A registered service whose pipeline Menara does not generate.
  getComponent: async (componentKey: string) => ({
    componentKey,
    pipelineMode: "manual",
    buildSpec: null,
  }),
  linkedCiRepos: async () => [
    { componentKey: "acme-api", ciRepoId: "7", repoFullName: "acme/api" },
  ],
}));
// The CI behind the import: the registrant gates run for the agent's scope
// (an agent call has no session: requireSession throws).
const ci = vi.hoisted(() => ({
  listConnectionOptions: vi.fn(async () => [
    {
      id: "0197f3a0-1b2c-7def-8000-0123456789c3",
      name: "ACME CI",
      forge: "bitbucket",
      hasForgeToken: true,
    },
  ]),
  listRepos: vi.fn(async () => [
    {
      ciRepoId: "7",
      fullName: "acme/api",
      forgeRemoteId: "{r2}",
      active: true,
      defaultBranch: "main",
    },
    {
      ciRepoId: "",
      fullName: "acme/web",
      forgeRemoteId: "{r3}",
      active: false,
      defaultBranch: "develop",
    },
  ]),
}));
vi.mock("@/server/services/ci-connections", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/server/services/ci-connections")
  >()),
  listConnectionOptions: ci.listConnectionOptions,
  getProviderForConnection: async () => ({ listRepos: ci.listRepos }),
}));

const release = () => ({
  id: RELEASE_ID,
  projectId: PROJECT_ID,
  projectName: "Acme",
  componentKey: "acme-batch",
  environmentId: ENV_ID,
  environmentName: "ACME QA",
  deploymentId: DEPLOYMENT_ID,
  branch: "main",
  tag: "acme-batch-main-abc1234",
  commitSha: "abc1234",
  version: "1.4.0",
  notes: "Fixes the 2026 report",
  status: "ready" as const,
  error: null,
  objectKey: "releases/acme/acme-batch-1.4.0.jar",
  fileName: "acme-batch-1.4.0.jar",
  sizeBytes: 2048,
  sha256: "f".repeat(64),
  configEnvironmentId: null,
  configEnvironmentName: null,
  createdBy: USER_ID,
  createdByName: "Ada",
  createdByImage: null,
  createdAt: new Date("2026-12-02T01:00:00Z"),
  updatedAt: new Date("2026-12-02T01:00:00Z"),
});
const releases = vi.hoisted(() => ({
  getReleaseSource: vi.fn(),
  insertReleaseWithRun: vi.fn(),
  getRelease: vi.fn(),
  listProjectReleases: vi.fn(),
  setReleaseNotes: vi.fn(),
  deleteReleaseRow: vi.fn(),
  listProjectEnvironments: vi.fn(),
}));
vi.mock("@/lib/releases/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/releases/repository")>()),
  ...releases,
}));
const garage = vi.hoisted(() => ({ read: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/instance-backup/destination", () => ({
  garageSource: () => garage,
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
// The store's answer for a proof: a strong approval unless a test says not.
const consumed = vi.hoisted(() => ({
  consumedApproval: vi.fn(
    async (): Promise<{ strong: boolean } | null> => ({ strong: true })
  ),
}));
vi.mock("@/lib/approvals/consumed", () => consumed);

const deploys = await import("@/server/services/deploys");
const locks = await import("@/server/services/deploy-locks");
const releaseService = await import("@/server/services/releases");
const imports = await import("@/server/services/deploys-import");
const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");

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

beforeEach(() => {
  vi.clearAllMocks();
  state.kind = "dev";
  state.activity = [];
  repo.getTarget.mockResolvedValue(target());
  repo.getTargetForComponent.mockImplementation(
    async (_env: string, component: string) =>
      component === "acme-api" ? target() : null
  );
  repo.listEnvironmentServers.mockResolvedValue([
    { id: SERVER_ID, name: "acme-app-1" },
  ]);
  repo.listTargetsForEnvironment.mockResolvedValue([
    {
      ...target(),
      currentTag: "acme-api-develop-abc1234",
      currentStatus: "success",
      previousTag: null,
      repoFullName: "acme/api",
      recentBuilds: [],
      recentDeployments: [
        {
          id: DEPLOYMENT_ID,
          tag: "acme-api-develop-abc1234",
          status: "success",
          trigger: "manual",
          createdAt: new Date("2026-12-01T02:00:00Z"),
        },
      ],
    },
  ]);
  repo.upsertTarget.mockImplementation(
    async (row: Record<string, unknown>) => ({
      ...target(),
      ...row,
    })
  );
  releases.getReleaseSource.mockResolvedValue({
    deploymentId: DEPLOYMENT_ID,
    environmentId: ENV_ID,
    environmentName: "ACME QA",
    projectId: PROJECT_ID,
    projectName: "Acme",
    componentKey: "acme-batch",
    targetKind: "jar",
    status: "success",
    branch: "main",
    tag: "acme-batch-main-abc1234",
    commitSha: "abc1234",
  });
  releases.insertReleaseWithRun.mockResolvedValue({
    releaseId: RELEASE_ID,
    runId: RUN_ID,
  });
  releases.getRelease.mockResolvedValue(release());
  releases.listProjectReleases.mockResolvedValue([release()]);
  releases.setReleaseNotes.mockImplementation(
    async (_id: string, notes: string | null) => ({ ...release(), notes })
  );
  releases.deleteReleaseRow.mockResolvedValue({ objectKey: null });
  releases.listProjectEnvironments.mockResolvedValue([]);
});

// --- the scope cores: the UI's permission, role × action ---------------------

type Core = {
  /** The UI's statement, as the session route checks it. */
  needs: string;
  allowed: readonly ProjectRole[];
  call(scope: AccessScope): Promise<unknown>;
};

const CORES: Record<string, Core> = {
  listDeployTargetsFor: {
    needs: "deploy:view",
    allowed: ["engineer", "qa", "viewer"],
    call: (s) => deploys.listDeployTargetsFor(s, ENV_ID),
  },
  createDeployTargetFor: {
    needs: "deploy:configure",
    allowed: ["engineer"],
    call: (s) =>
      deploys.createDeployTargetFor(
        s,
        deploys.createTargetSchema.parse({
          environmentId: ENV_ID,
          componentKey: "acme-web",
          serverId: SERVER_ID,
          sourceBranch: "develop",
          deployDir: "/srv/acme-web",
          services: ["web"],
        }),
        VIA
      ),
  },
  updateDeployTargetFor: {
    needs: "deploy:configure",
    allowed: ["engineer"],
    call: (s) =>
      deploys.updateDeployTargetFor(
        s,
        TARGET_ID,
        { autoDeploy: true, sourceBranch: "main" },
        VIA
      ),
  },
  deleteDeployTargetFor: {
    needs: "deploy:configure",
    allowed: ["engineer"],
    call: async (s) => {
      await deploys.deleteDeployTargetFor(s, TARGET_ID, VIA);
      return true;
    },
  },
  listReleasesFor: {
    needs: "deploy:view",
    allowed: ["engineer", "qa", "viewer"],
    call: (s) => releaseService.listReleasesFor(s, PROJECT_ID),
  },
  createReleaseFor: {
    needs: "release:create",
    allowed: ["engineer"],
    call: (s) =>
      releaseService.createReleaseFor(
        s,
        ENV_ID,
        { deploymentId: DEPLOYMENT_ID, version: "1.4.0" },
        VIA
      ),
  },
  releaseDownloadFor: {
    needs: "release:download",
    allowed: ["engineer"],
    call: (s) => releaseService.releaseDownloadFor(s, RELEASE_ID),
  },
  updateReleaseNotesFor: {
    needs: "release:create",
    allowed: ["engineer"],
    call: (s) =>
      releaseService.updateReleaseNotesFor(
        s,
        RELEASE_ID,
        "Ready for ACME",
        VIA
      ),
  },
  listReleaseConfigEnvironmentsFor: {
    needs: "release:create",
    allowed: ["engineer"],
    call: (s) =>
      releaseService.listReleaseConfigEnvironmentsFor(s, ENV_ID, DEPLOYMENT_ID),
  },
  getImportOptionsFor: {
    needs: "deploy:view",
    allowed: ["engineer", "qa", "viewer"],
    call: (s) => imports.getImportOptionsFor(s, ENV_ID),
  },
  listImportableReposFor: {
    needs: "deploy:configure (+ registering services)",
    allowed: ["engineer"],
    call: (s) => imports.listImportableReposFor(s, ENV_ID),
  },
  importRepositoryFor: {
    needs: "deploy:configure (+ registering services)",
    allowed: ["engineer"],
    call: (s) =>
      imports.importRepositoryFor(
        s,
        ENV_ID,
        { connection: CONNECTION_ID, repository: "{r2}" },
        VIA
      ),
  },
};

const ROLES: readonly ProjectRole[] = ["engineer", "qa", "viewer"];

describe("the scope cores enforce the UI's permission", () => {
  const cases = Object.entries(CORES).flatMap(([name, core]) =>
    ROLES.map((role) => ({ name, role, core }))
  );

  it.each(cases)("$name as $role", async ({ core, role }) => {
    const result = core.call(scopeOf(role));
    if (core.allowed.includes(role)) {
      await expect(result).resolves.toBeDefined();
    } else {
      await expect(result).rejects.toMatchObject({ status: 403 });
      expect(jobs.enqueue).not.toHaveBeenCalled();
      expect(repo.upsertTarget).not.toHaveBeenCalled();
      expect(repo.deleteTarget).not.toHaveBeenCalled();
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

  it("force-unlocks for an org admin on an approved call only", async () => {
    const via = proofed("deploys.forceUnlock");
    await expect(
      locks.forceUnlockEnvironmentFor(
        admin,
        ENV_ID,
        { reason: "Release freeze lifted" },
        via
      )
    ).resolves.toEqual({ queued: ["dep-1"] });
    expect(consumed.consumedApproval).toHaveBeenCalledWith(
      {
        id: "approval-7",
        actionId: "deploys.forceUnlock",
        inputHash: "hash-of-deploys.forceUnlock",
      },
      USER_ID
    );
    expect(lockRelease.releaseLock).toHaveBeenCalledWith(
      ENV_ID,
      "force",
      USER_ID,
      { reason: "Release freeze lifted", via }
    );
    // The strong sign-in the UI asks for is the approval's: none, refused.
    await expect(
      locks.forceUnlockEnvironmentFor(
        admin,
        ENV_ID,
        { reason: "Release freeze lifted" },
        VIA
      )
    ).rejects.toMatchObject({ status: 403, code: "strong_sign_in_required" });
    // integration:manage is the org admin's.
    await expect(
      locks.forceUnlockEnvironmentFor(
        engineer,
        ENV_ID,
        { reason: "Release freeze lifted" },
        via
      )
    ).rejects.toMatchObject({ status: 403 });
    expect(lockRelease.releaseLock).toHaveBeenCalledTimes(1);
  });

  it("refuses a strong-only call on a foreign, weak or proofless approval", async () => {
    const forceUnlock = (via: Parameters<typeof proofed>[0] | object) =>
      locks.forceUnlockEnvironmentFor(
        admin,
        ENV_ID,
        { reason: "Release freeze lifted" },
        via as ReturnType<typeof proofed>
      );
    // An approval id with no proof of its call: never looked up.
    await expect(
      forceUnlock({ ...VIA, approvalId: "approval-7" })
    ).rejects.toMatchObject({ status: 403, code: "strong_sign_in_required" });
    expect(consumed.consumedApproval).not.toHaveBeenCalled();
    // The store knows no such consumed call (another action or input,
    // another person's, stale), or it was not decided strong.
    for (const answer of [null, { strong: false }]) {
      consumed.consumedApproval.mockResolvedValueOnce(answer);
      await expect(
        forceUnlock(proofed("deploys.forceUnlock"))
      ).rejects.toMatchObject({ code: "strong_sign_in_required" });
      consumed.consumedApproval.mockResolvedValueOnce(answer);
      await expect(
        releaseService.deleteReleaseFor(
          admin,
          RELEASE_ID,
          proofed("releases.delete")
        )
      ).rejects.toMatchObject({ code: "strong_sign_in_required" });
    }
    expect(lockRelease.releaseLock).not.toHaveBeenCalled();
    expect(releases.deleteReleaseRow).not.toHaveBeenCalled();
  });

  it("deletes a release for an org admin on an approved call only", async () => {
    await expect(
      releaseService.deleteReleaseFor(
        engineer,
        RELEASE_ID,
        proofed("releases.delete")
      )
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      releaseService.deleteReleaseFor(admin, RELEASE_ID, VIA)
    ).rejects.toMatchObject({ status: 403, code: "strong_sign_in_required" });
    expect(releases.deleteReleaseRow).not.toHaveBeenCalled();
    await releaseService.deleteReleaseFor(
      admin,
      RELEASE_ID,
      proofed("releases.delete")
    );
    expect(garage.delete).toHaveBeenCalledWith([release().objectKey]);
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "release.deleted",
        data: expect.objectContaining({
          viaClient: "ACME Agent",
          approvalId: "approval-7",
        }),
      }),
    ]);
  });

  it("offers the import only to whoever may import, without a session", async () => {
    await expect(
      imports.getImportOptionsFor(scopeOf("viewer"), ENV_ID)
    ).resolves.toEqual({ canImport: false, connections: [] });
    await expect(
      imports.getImportOptionsFor(engineer, ENV_ID)
    ).resolves.toEqual({
      canImport: true,
      connections: [{ id: CONNECTION_ID, name: "ACME CI" }],
    });
    await expect(
      imports.listImportableReposFor(engineer, ENV_ID)
    ).resolves.toEqual([
      {
        connection: "ACME CI",
        repositories: [
          { fullName: "acme/api", defaultBranch: "main", service: "acme-api" },
          { fullName: "acme/web", defaultBranch: "develop", service: null },
        ],
        more: 0,
      },
    ]);
  });

  it("refuses a force-unlock without a reason, coded", async () => {
    await expect(
      locks.forceUnlockEnvironmentFor(
        admin,
        ENV_ID,
        { reason: " " },
        proofed("deploys.forceUnlock")
      )
    ).rejects.toMatchObject({
      status: 400,
      code: "deployForceUnlockReasonRequired",
    });
  });

  it("refuses the repository import to a role that may not register services", async () => {
    // A QA job role on an engineer membership: deploy:configure alone is
    // not enough (canRegisterApp), as on the target dialog.
    await expect(
      imports.importRepositoryFor(
        { ...engineer, orgRole: "qa" },
        ENV_ID,
        { connection: CONNECTION_ID, repository: "{r2}" },
        VIA
      )
    ).rejects.toMatchObject({ status: 403 });
  });

  it("imports a repository named by connection and repository names", async () => {
    await expect(
      imports.importRepositoryFor(
        engineer,
        ENV_ID,
        { connection: "acme ci", repository: "ACME/api" },
        VIA
      )
    ).resolves.toMatchObject({ componentKey: "acme-api", registered: false });
  });

  it("names the valid connections and repositories when one is unknown", async () => {
    await expect(
      imports.importRepositoryFor(
        engineer,
        ENV_ID,
        { connection: "Other CI", repository: "acme/api" },
        VIA
      )
    ).rejects.toMatchObject({
      code: "noRegistrationConnection",
      params: { connections: "ACME CI" },
    });
    await expect(
      imports.importRepositoryFor(
        engineer,
        ENV_ID,
        { repository: "acme/missing" },
        VIA
      )
    ).rejects.toMatchObject({ status: 404, code: "repoNotFound" });
  });
});

describe("the scope cores record the agent's via", () => {
  const writes: [string, string][] = [
    ["createDeployTargetFor", "deployTarget.created"],
    ["updateDeployTargetFor", "deployTarget.updated"],
    ["deleteDeployTargetFor", "deployTarget.deleted"],
    ["createReleaseFor", "release.created"],
    ["importRepositoryFor", "project.sourceAdded"],
    ["updateReleaseNotesFor", "release.notesUpdated"],
  ];
  it.each(writes)("%s writes %s with the via", async (name, action) => {
    await CORES[name]?.call(engineer);
    expect(state.activity).toEqual([
      expect.objectContaining({
        actorId: USER_ID,
        action,
        data: expect.objectContaining({
          viaChannel: "mcp",
          viaClient: "ACME Agent",
          viaClientId: "client-1",
        }),
      }),
    ]);
  });
});

describe("the coded refusals an agent can meet", () => {
  it("refuses a field the target's kind does not have, coded", async () => {
    await expect(
      deploys.updateDeployTargetFor(engineer, TARGET_ID, {
        jarName: "acme.jar",
      })
    ).rejects.toMatchObject({
      status: 400,
      code: "targetFieldsForeign",
      params: { kind: "compose", fields: "jarName" },
    });
  });

  it("refuses a server the environment does not use, coded", async () => {
    repo.environmentUsesServer.mockResolvedValueOnce(false);
    await expect(
      deploys.updateDeployTargetFor(engineer, TARGET_ID, {
        serverId: "0197f3a0-1b2c-7def-8000-0123456789c9",
      })
    ).rejects.toMatchObject({
      status: 400,
      code: "targetServerNotInEnvironment",
    });
  });

  it("refuses an unknown target, coded", async () => {
    repo.getTarget.mockResolvedValueOnce(null);
    await expect(
      deploys.deleteDeployTargetFor(engineer, TARGET_ID)
    ).rejects.toMatchObject({ status: 404, code: "targetNotFound" });
  });

  it("names the environment's targets when a component has none", async () => {
    await expect(
      deploys.deployTargetOfComponentFor(engineer, ENV_ID, "acme-web")
    ).rejects.toMatchObject({
      status: 404,
      code: "targetNotFound",
      params: { component: "acme-web", components: "acme-api" },
    });
  });
});

// --- the actions -----------------------------------------------------------

function action(id: string): ActionDefinition {
  const def = getAction(id);
  if (!def) throw new Error(`no action ${id}`);
  return def;
}

const where = { project: "ACME", environment: "qa" };

/**
 * The permission parity table: per action its tool name, the UI's
 * statement, risk, strong sign-in, environment rule, an input and its
 * summary params.
 */
const ACTIONS: Record<
  string,
  {
    tool: string;
    permission: ActionDefinition["permission"];
    risk: "read" | "write" | "destructive";
    strong: boolean;
    environment: "none" | "agentRule";
    input: Record<string, unknown>;
    params: Record<string, unknown>;
    /** The approval reasons on a qa environment (engineer, or admin). */
    onDev: string[];
  }
> = {
  "deployTargets.list": {
    tool: "list_deploy_targets",
    permission: { project: { deploy: ["view"] } },
    risk: "read",
    strong: false,
    environment: "agentRule",
    input: where,
    params: where,
    onDev: [],
  },
  "deployTargets.create": {
    tool: "create_deploy_target",
    permission: { project: { deploy: ["configure"] } },
    risk: "write",
    strong: false,
    environment: "agentRule",
    input: {
      ...where,
      component: "acme-web",
      server: "acme-app-1",
      sourceBranch: "develop",
      deployDir: "/srv/acme-web",
      services: ["web"],
      preStartCommand: SECRET_COMMAND,
    },
    params: {
      ...where,
      component: "acme-web",
      kind: "compose",
      server: "acme-app-1",
      sourceBranch: "develop",
      deployDir: "/srv/acme-web",
      services: "web",
      preStartCommand: REDACTED_LINE,
    },
    onDev: [],
  },
  "deployTargets.update": {
    tool: "update_deploy_target",
    permission: { project: { deploy: ["configure"] } },
    risk: "write",
    strong: false,
    environment: "agentRule",
    input: {
      ...where,
      component: "acme-api",
      autoDeploy: true,
      preStartCommand: SECRET_COMMAND,
    },
    params: {
      ...where,
      component: "acme-api",
      autoDeploy: "true",
      preStartCommand: REDACTED_LINE,
    },
    onDev: [],
  },
  "deployTargets.delete": {
    tool: "delete_deploy_target",
    permission: { project: { deploy: ["configure"] } },
    risk: "destructive",
    strong: false,
    environment: "agentRule",
    input: { ...where, component: "acme-api" },
    params: { ...where, component: "acme-api" },
    onDev: ["irreversible"],
  },
  "deploys.forceUnlock": {
    tool: "force_unlock_deploys",
    permission: { org: { integration: ["manage"] } },
    risk: "write",
    strong: true,
    environment: "agentRule",
    input: { ...where, reason: "Release freeze lifted" },
    params: { ...where, reason: "Release freeze lifted" },
    onDev: ["strong"],
  },
  "releases.list": {
    tool: "list_releases",
    permission: { project: { deploy: ["view"] } },
    risk: "read",
    strong: false,
    environment: "none",
    input: { project: "ACME" },
    params: { project: "ACME" },
    onDev: [],
  },
  "releases.create": {
    tool: "create_release",
    permission: { project: { release: ["create"] } },
    risk: "write",
    strong: false,
    environment: "none",
    input: { ...where, deploymentId: DEPLOYMENT_ID, version: "1.4.0" },
    params: { ...where, deploymentId: DEPLOYMENT_ID, version: "1.4.0" },
    onDev: [],
  },
  "releases.downloadMetadata": {
    tool: "get_release_download",
    permission: { project: { release: ["download"] } },
    risk: "read",
    strong: false,
    environment: "none",
    input: { releaseId: RELEASE_ID },
    params: { releaseId: RELEASE_ID },
    onDev: [],
  },
  "repositories.import": {
    tool: "import_repository",
    permission: { project: { deploy: ["configure"] } },
    risk: "write",
    strong: false,
    environment: "none",
    input: { ...where, repository: "acme/api" },
    params: { ...where, repository: "acme/api" },
    onDev: [],
  },
  // The remaining deploy routes (Ruling 28).
  "deployTargets.configComponents": {
    tool: "list_config_components",
    permission: { project: { deploy: ["view"] } },
    risk: "read",
    strong: false,
    environment: "agentRule",
    input: where,
    params: where,
    onDev: [],
  },
  "deploys.lockState": {
    tool: "get_deploy_lock",
    permission: { project: { deploy: ["view"] } },
    risk: "read",
    strong: false,
    environment: "agentRule",
    input: where,
    params: where,
    onDev: [],
  },
  "releases.configEnvironments": {
    tool: "list_release_config_environments",
    permission: { project: { release: ["create"] } },
    risk: "read",
    strong: false,
    environment: "none",
    input: { ...where, deploymentId: DEPLOYMENT_ID },
    params: { ...where, deploymentId: DEPLOYMENT_ID },
    onDev: [],
  },
  "releases.updateNotes": {
    tool: "update_release_notes",
    permission: { project: { release: ["create"] } },
    risk: "write",
    strong: false,
    environment: "none",
    input: { releaseId: RELEASE_ID, notes: SECRET_COMMAND },
    params: { releaseId: RELEASE_ID },
    onDev: [],
  },
  "releases.delete": {
    tool: "delete_release",
    permission: { org: { server: ["manage"] } },
    risk: "destructive",
    strong: true,
    environment: "none",
    input: { releaseId: RELEASE_ID },
    params: { releaseId: RELEASE_ID },
    onDev: ["irreversible", "strong"],
  },
  "repositories.importOptions": {
    tool: "list_importable_repositories",
    permission: { project: { deploy: ["view"] } },
    risk: "read",
    strong: false,
    environment: "none",
    input: where,
    params: where,
    onDev: [],
  },
};

describe("the deploy actions", () => {
  it.each(Object.entries(ACTIONS))(
    "%s: tool name, permission, scope and classification",
    (id, expected) => {
      const def = action(id);
      expect(def.mcpName).toBe(expected.tool);
      expect(def.area).toBe("deploys");
      expect(def.permission).toEqual(expected.permission);
      expect(def.environment).toBe(expected.environment);
      expect(def.strong).toBe(expected.strong);
      expect(def.titleKey).toBe(`actions.${id}`);
      if (expected.environment === "agentRule") {
        expect(def.environmentOf).toBeTypeOf("function");
      } else if ("project" in expected.permission) {
        expect(def.projectOf).toBeTypeOf("function");
      }
      const input = def.input.parse(expected.input);
      const risk = typeof def.risk === "function" ? def.risk(input) : def.risk;
      expect(risk).toBe(expected.risk);
      expect(actionScope(def)).toBe(
        expected.risk === "read" ? "read" : "deploys:write"
      );
      const caller = "org" in expected.permission ? admin : engineer;
      expect(needsApproval(def, input, { kind: "dev" }, caller)).toEqual({
        needed: expected.onDev.length > 0,
        reasons: expected.onDev,
      });
    }
  );

  it.each(Object.entries(ACTIONS))(
    "%s: the summary names the target and carries no secret",
    (id, expected) => {
      const def = action(id);
      const summary = def.summary(def.input.parse(expected.input));
      expect(summary.titleKey).toBe(`actions.${id}`);
      expect(summary.params).toEqual(expected.params);
      if ("environment" in expected.input) {
        expect(summary.target).toContain("ACME/qa");
        expect(summary.environment).toBe("qa");
      }
      expect(JSON.stringify(summary)).not.toContain("s3cr3t");
    }
  );

  it("titles every action and words every new refusal in 5 locales", () => {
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
      expect(
        messages.activity?.releaseNotesUpdated,
        `${locale} releaseNotesUpdated`
      ).toMatch(/\{version\}/);
      for (const code of [
        "targetNotFound",
        "targetServerNotInEnvironment",
        "targetKindImmutable",
        "targetFieldsForeign",
      ]) {
        expect(messages.actionErrors?.[code], `${locale} ${code}`).toBeTypeOf(
          "string"
        );
      }
    }
  });

  it("keeps the existing deploy, rollback and lock tools", () => {
    for (const [id, tool] of [
      ["deploy.run", "deploy"],
      ["deploy.rollback", "rollback"],
      ["deploys.lock", "lock_deploys"],
      ["deploys.unlock", "unlock_deploys"],
    ]) {
      expect(action(id as string).mcpName).toBe(tool);
      expect(action(id as string).area).toBe("deploys");
    }
  });

  it("asks on demo and refuses an engineer's target change on prod", () => {
    const update = action("deployTargets.update");
    const input = update.input.parse(
      ACTIONS["deployTargets.update"]?.input ?? {}
    );
    expect(needsApproval(update, input, { kind: "demo" }, engineer)).toEqual({
      needed: true,
      reasons: ["demo"],
    });
    expect(() =>
      needsApproval(update, input, { kind: "prod" }, engineer)
    ).toThrow(expect.objectContaining({ code: "agentEnvironmentReadOnly" }));
    // An admin's force-unlock on prod: strong and elevated.
    const force = action("deploys.forceUnlock");
    expect(
      needsApproval(
        force,
        force.input.parse(ACTIONS["deploys.forceUnlock"]?.input ?? {}),
        { kind: "prod" },
        admin
      )
    ).toEqual({ needed: true, reasons: ["strong", "elevated"] });
    // Reads are open everywhere.
    const list = action("deployTargets.list");
    expect(needsApproval(list, where, { kind: "prod" }, engineer).needed).toBe(
      false
    );
  });

  it("resolves the target environment and its kind", async () => {
    await expect(
      action("deployTargets.delete").environmentOf?.(
        { ...where, component: "acme-api" },
        engineer
      )
    ).resolves.toEqual({ id: ENV_ID, kind: "dev" });
  });

  it("resolves the project of a release and of a project key", async () => {
    await expect(
      action("releases.downloadMetadata").projectOf?.(
        { releaseId: RELEASE_ID },
        engineer
      )
    ).resolves.toEqual({ projectId: PROJECT_ID });
    await expect(
      action("releases.list").projectOf?.({ project: "acme" }, engineer)
    ).resolves.toEqual({ projectId: PROJECT_ID });
    await expect(
      action("releases.create").projectOf?.(
        { ...where, deploymentId: DEPLOYMENT_ID, version: "1.4.0" },
        engineer
      )
    ).resolves.toEqual({ environmentId: ENV_ID });
  });
});

describe("running the deploy actions", () => {
  const ctx = (extra: Partial<ActionContext> = {}): ActionContext => ({
    via: VIA,
    environment: { id: ENV_ID, kind: "dev" as EnvironmentKind },
    ...extra,
  });

  it("lists targets with their servers, never a credential of the health URL", async () => {
    const def = action("deployTargets.list");
    expect(def.outputFilter?.secretLines).toContain("preStartCommand");
    const output = (await def.run(engineer, where, ctx())) as {
      servers: { id: string; name: string }[];
      targets: Record<string, unknown>[];
    };
    expect(output.servers).toEqual([{ id: SERVER_ID, name: "acme-app-1" }]);
    expect(output.targets).toEqual([
      expect.objectContaining({
        component: "acme-api",
        kind: "compose",
        server: "acme-app-1",
        sourceBranch: "develop",
        currentTag: "acme-api-develop-abc1234",
        healthUrl: "https://acme.example.com/health",
        recentDeployments: [
          expect.objectContaining({ id: DEPLOYMENT_ID, status: "success" }),
        ],
      }),
    ]);
    expect(JSON.stringify(output)).not.toContain("pw@");
    expect(JSON.stringify(output)).not.toContain("t0k3n");
  });

  it("creates a target on the checked environment, its server named", async () => {
    const def = action("deployTargets.create");
    await def.run(
      engineer,
      def.input.parse(ACTIONS["deployTargets.create"]?.input),
      ctx({ approvalId: "approval-9" })
    );
    expect(repo.upsertTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: ENV_ID,
        componentKey: "acme-web",
        serverId: SERVER_ID,
        kind: "compose",
        preStartCommand: SECRET_COMMAND,
      }),
      expect.anything()
    );
    expect(state.activity[0]).toMatchObject({
      action: "deployTarget.created",
      data: { viaClient: "ACME Agent", approvalId: "approval-9" },
    });
  });

  it("refuses an unknown server by name, listing the environment's", async () => {
    const def = action("deployTargets.create");
    await expect(
      def.run(
        engineer,
        def.input.parse({
          ...ACTIONS["deployTargets.create"]?.input,
          server: "elsewhere",
        }),
        ctx()
      )
    ).rejects.toMatchObject({
      code: "unknownServer",
      params: { valid: ["acme-app-1"] },
    });
    expect(repo.upsertTarget).not.toHaveBeenCalled();
  });

  it("updates the named component's target with only the given fields", async () => {
    const def = action("deployTargets.update");
    await def.run(
      engineer,
      def.input.parse({ ...where, component: "acme-api", autoDeploy: true }),
      ctx()
    );
    expect(repo.upsertTarget).toHaveBeenCalledWith(
      { autoDeploy: true, id: TARGET_ID },
      expect.anything()
    );
  });

  it("asks before a target delete through the runner", async () => {
    const caller = { scope: engineer, via: VIA, bindingKey: "client-1" };
    await expect(
      runAgentAction(caller, "deployTargets.delete", {
        ...where,
        component: "acme-api",
      })
    ).resolves.toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["irreversible"], strong: false })
    );
    expect(repo.deleteTarget).not.toHaveBeenCalled();
  });

  it("runs a target change at once on qa through the runner", async () => {
    const caller = { scope: engineer, via: VIA, bindingKey: "client-1" };
    await expect(
      runAgentAction(caller, "deployTargets.update", {
        ...where,
        component: "acme-api",
        autoDeploy: true,
      })
    ).resolves.toMatchObject({ status: "ok" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("locks without a reason through the runner", async () => {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    repo.getDeployLock.mockResolvedValueOnce(null).mockResolvedValueOnce({
      environmentId: ENV_ID,
      lockedBy: USER_ID,
      lockerName: "Alex Doe",
      reason: null,
      expiresAt,
      createdAt: new Date(),
    });
    const caller = { scope: engineer, via: VIA, bindingKey: "client-1" };
    await expect(
      runAgentAction(caller, "deploys.lock", where)
    ).resolves.toEqual({
      status: "ok",
      output: {
        locked: true,
        reason: null,
        expiresAt: expiresAt.toISOString(),
        heldDeploys: 0,
      },
    });
    expect(repo.insertDeployLock).toHaveBeenCalledWith(
      expect.objectContaining({ lockedBy: USER_ID, reason: null })
    );
  });

  it("asks an admin for a strong approval before a force-unlock", async () => {
    const caller = { scope: admin, via: VIA, bindingKey: "client-1" };
    await expect(
      runAgentAction(caller, "deploys.forceUnlock", {
        ...where,
        reason: "Release freeze lifted",
      })
    ).resolves.toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["strong"], strong: true })
    );
    expect(lockRelease.releaseLock).not.toHaveBeenCalled();
  });

  it("force-unlocks once the strong approval is consumed", async () => {
    approvals.consumeApproval.mockResolvedValueOnce({
      status: "consumed",
      id: "approval-3",
    });
    const caller = { scope: admin, via: VIA, bindingKey: "client-1" };
    await expect(
      runAgentAction(caller, "deploys.forceUnlock", {
        ...where,
        reason: "Release freeze lifted",
      })
    ).resolves.toEqual({ status: "ok", output: { queued: ["dep-1"] } });
    expect(lockRelease.releaseLock).toHaveBeenCalledWith(
      ENV_ID,
      "force",
      USER_ID,
      expect.objectContaining({
        via: expect.objectContaining({ approvalId: "approval-3" }),
      })
    );
  });

  it("refuses an engineer's force-unlock before asking anyone", async () => {
    const caller = { scope: engineer, via: VIA, bindingKey: "client-1" };
    await expect(
      runAgentAction(caller, "deploys.forceUnlock", {
        ...where,
        reason: "Release freeze lifted",
      })
    ).resolves.toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("never force-unlocks outside an approved call", async () => {
    const def = action("deploys.forceUnlock");
    await expect(
      def.run(admin, { ...where, reason: "Release freeze lifted" }, ctx())
    ).rejects.toMatchObject({ status: 403, code: "strong_sign_in_required" });
    expect(lockRelease.releaseLock).not.toHaveBeenCalled();
  });

  it("lists releases as metadata: no storage key", async () => {
    const def = action("releases.list");
    expect(def.outputFilter?.secretLines).toEqual(
      expect.arrayContaining(["notes", "error"])
    );
    const output = (await def.run(engineer, { project: "ACME" }, ctx())) as {
      releases: Record<string, unknown>[];
      totalBytes: number;
    };
    expect(output.totalBytes).toBe(2048);
    expect(output.releases).toEqual([
      expect.objectContaining({
        id: RELEASE_ID,
        version: "1.4.0",
        component: "acme-batch",
        status: "ready",
        createdBy: "Ada",
      }),
    ]);
    expect(output.releases[0]).not.toHaveProperty("objectKey");
  });

  it("creates a release from a deployment of the named environment", async () => {
    const def = action("releases.create");
    await expect(
      def.run(
        engineer,
        def.input.parse(ACTIONS["releases.create"]?.input),
        ctx()
      )
    ).resolves.toMatchObject({ releaseId: RELEASE_ID, runId: RUN_ID });
    expect(jobs.enqueue).toHaveBeenCalledWith("release/prepare.requested", {
      releaseId: RELEASE_ID,
      runId: RUN_ID,
    });
  });

  it("answers a release's download metadata without reading the file", async () => {
    const def = action("releases.downloadMetadata");
    const output = await def.run(engineer, { releaseId: RELEASE_ID }, ctx());
    expect(output).toEqual({
      id: RELEASE_ID,
      version: "1.4.0",
      component: "acme-batch",
      status: "ready",
      ready: true,
      fileName: "acme-batch-1.4.0.jar",
      sizeBytes: 2048,
      sha256: "f".repeat(64),
      downloadUrl: expect.stringMatching(
        new RegExp(`/api/releases/${RELEASE_ID}/download$`)
      ),
    });
    expect(garage.read).not.toHaveBeenCalled();
    // A download is recorded when it happens, in the browser.
    expect(state.activity).toEqual([]);
  });

  it("returns a saved target without a credential (create, update)", async () => {
    const caller = { scope: engineer, via: VIA, bindingKey: "client-1" };
    const updated = await runAgentAction(caller, "deployTargets.update", {
      ...where,
      component: "acme-api",
      autoDeploy: true,
    });
    const created = await runAgentAction(
      caller,
      "deployTargets.create",
      ACTIONS["deployTargets.create"]?.input
    );
    for (const result of [updated, created]) {
      expect(result).toMatchObject({
        status: "ok",
        output: { component: expect.any(String), pipelineFileFailures: [] },
      });
      const text = JSON.stringify(result);
      for (const secret of ["pw@", "t0k3n", "s3cr3t"]) {
        expect(text).not.toContain(secret);
      }
    }
    expect(updated).toMatchObject({
      output: {
        autoDeploy: true,
        server: "acme-app-1",
        healthUrl: "https://acme.example.com/health",
      },
    });
  });

  it("refuses an engineer's target change on prod and asks on demo", async () => {
    const caller = { scope: engineer, via: VIA, bindingKey: "client-1" };
    const input = { ...where, component: "acme-api", autoDeploy: true };
    state.kind = "prod";
    await expect(
      runAgentAction(caller, "deployTargets.update", input)
    ).resolves.toMatchObject({
      status: "refused",
      code: "agentEnvironmentReadOnly",
    });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    state.kind = "demo";
    await expect(
      runAgentAction(caller, "deployTargets.update", input)
    ).resolves.toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["demo"] })
    );
    expect(repo.upsertTarget).not.toHaveBeenCalled();
  });

  it("shows a prod target change's new values on its approval, never a secret", async () => {
    const caller = { scope: admin, via: VIA, bindingKey: "client-1" };
    state.kind = "prod";
    const input = {
      ...where,
      component: "acme-api",
      sourceBranch: "release/2.0",
      preStartCommand: "./migrate.sh --verbose && ./seed.sh",
      healthUrl: "https://ops:t0ken@acme.example.com/health?key=hunter3",
      healthTimeoutSeconds: 90,
    };
    await expect(
      runAgentAction(caller, "deployTargets.update", input)
    ).resolves.toMatchObject({ status: "approvalRequired" });
    const [asked] = approvals.requestApproval.mock.calls.at(-1) as unknown as [
      { action: { summary: (input: unknown) => ApprovalSummary } },
    ];
    const summary = asked.action.summary(input);
    expect(summary.params).toEqual({
      ...where,
      component: "acme-api",
      sourceBranch: "release/2.0",
      preStartCommand: "./migrate.sh --verbose && ./seed.sh",
      healthUrl: "https://acme.example.com/health",
      healthTimeoutSeconds: 90,
    });
    expect(JSON.stringify(summary)).not.toMatch(/hunter|t0ken/);
    // A command holding a credential shows with that line redacted.
    expect(
      asked.action.summary({
        ...input,
        preStartCommand: "DB_PASSWORD=hunter2 ./seed.sh",
      }).params.preStartCommand
    ).toBe(REDACTED_LINE);
    expect(repo.upsertTarget).not.toHaveBeenCalled();
  });

  it("shows a force-unlock reason on the approval through the secret filter", () => {
    const def = action("deploys.forceUnlock");
    const summary = def.summary(
      def.input.parse({ ...where, reason: "password=hunter2 for the hotfix" })
    );
    expect(JSON.stringify(summary)).not.toContain("hunter2");
  });

  it("asks an admin for a strong approval before a release delete", async () => {
    const caller = { scope: admin, via: VIA, bindingKey: "client-1" };
    await expect(
      runAgentAction(caller, "releases.delete", { releaseId: RELEASE_ID })
    ).resolves.toMatchObject({ status: "approvalRequired" });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        reasons: ["irreversible", "strong"],
        strong: true,
      })
    );
    expect(releases.deleteReleaseRow).not.toHaveBeenCalled();
  });

  it("updates release notes, filtered on the way out", async () => {
    const caller = { scope: engineer, via: VIA, bindingKey: "client-1" };
    const result = await runAgentAction(caller, "releases.updateNotes", {
      releaseId: RELEASE_ID,
      notes: SECRET_COMMAND,
    });
    expect(result).toMatchObject({
      status: "ok",
      output: { id: RELEASE_ID, version: "1.4.0" },
    });
    expect(JSON.stringify(result)).not.toContain("s3cr3t");
    expect(JSON.stringify(result)).not.toContain("objectKey");
  });

  it("reads the lock state, config components and release config environments", async () => {
    const caller = { scope: engineer, via: VIA, bindingKey: "client-1" };
    await expect(
      runAgentAction(caller, "deploys.lockState", where)
    ).resolves.toMatchObject({
      status: "ok",
      output: { locked: false, heldCount: 0 },
    });
    await expect(
      runAgentAction(caller, "deployTargets.configComponents", where)
    ).resolves.toMatchObject({ status: "ok", output: { components: [] } });
    // A jar's release carries no runtime config.
    await expect(
      runAgentAction(caller, "releases.configEnvironments", {
        ...where,
        deploymentId: DEPLOYMENT_ID,
      })
    ).resolves.toEqual({
      status: "ok",
      output: { configFile: null, environments: [] },
    });
  });

  it("lists importable repositories through the runner", async () => {
    const caller = { scope: engineer, via: VIA, bindingKey: "client-1" };
    await expect(
      runAgentAction(caller, "repositories.importOptions", {
        ...where,
        connection: "acme ci",
      })
    ).resolves.toMatchObject({
      status: "ok",
      output: {
        canImport: true,
        connections: [
          expect.objectContaining({
            connection: "ACME CI",
            repositories: expect.arrayContaining([
              expect.objectContaining({ fullName: "acme/web" }),
            ]),
          }),
        ],
      },
    });
  });

  it("imports a repository through the runner without an approval", async () => {
    const caller = { scope: engineer, via: VIA, bindingKey: "client-1" };
    await expect(
      runAgentAction(caller, "repositories.import", {
        ...where,
        repository: "acme/api",
      })
    ).resolves.toMatchObject({
      status: "ok",
      output: { componentKey: "acme-api", registered: false },
    });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });
});
