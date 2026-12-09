import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type {
  CiPipeline,
  CiPipelineDetail,
  CiPipelineStatus,
} from "@/lib/ci/types";

// The pipelines service (spec D) over faked builds and a faked Woodpecker:
// which pipelines show, their states, links, view vs run permissions, the
// branch binding, the active/finished rules, activity and CI errors.

const CONN = "0197f3a0-1b2c-7def-8000-0123456789c1";
const REPO = "4";

type BuildRef = {
  branch: string;
  commitSha: string;
  pipelineUrl: string | null;
};

const state = vi.hoisted(() => ({
  component: undefined as Record<string, unknown> | undefined,
  targetBranches: [] as { projectId: string; sourceBranch: string }[],
  builds: [] as BuildRef[],
  newestBuild: null as Date | null,
  // Pipeline URLs of the branch's builds, highest number first.
  branchUrls: [] as string[],
  repoUrl: null as string | null,
  connectionUrl: null as string | null,
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => {
      throw new Error("no database in this test");
    },
  },
}));

vi.mock("@/lib/apps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/apps")>()),
  getComponent: vi.fn(async () => state.component),
  componentTargetBranches: vi.fn(async () => [...state.targetBranches]),
  buildsOfPipelines: vi.fn(async () => [...state.builds]),
  newestBuildReceivedAt: vi.fn(async () => state.newestBuild),
  branchPipelineUrlsByNumber: vi.fn(async () => [...state.branchUrls]),
  latestComponentPipelineUrl: vi.fn(async () => state.repoUrl),
  latestConnectionPipelineUrl: vi.fn(async () => state.connectionUrl),
}));

const activity = vi.hoisted(() => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/activity", () => activity);

const locks = vi.hoisted(() => ({
  assertNotDeployLocked: vi.fn(async () => {
    throw new Error("deploy locked");
  }),
}));
vi.mock("@/server/services/deploy-locks", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...locks,
}));

const provider = vi.hoisted(() => ({
  listPipelines: vi.fn(),
  getPipelineDetail: vi.fn(),
  getStepLog: vi.fn(),
  cancelPipeline: vi.fn(),
  restartPipeline: vi.fn(),
}));
const connections = vi.hoisted(() => ({ getProviderForConnection: vi.fn() }));
vi.mock("@/server/services/ci-connections", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...connections,
}));

const { CiProviderError } = await import("@/lib/ci/types");
const svc = await import("@/server/services/ci-pipelines");

const NOW = Date.parse("2026-12-10T08:00:00Z");
const minutesAgo = (m: number) => new Date(NOW - m * 60_000);

function pipeline(
  number: number,
  status: CiPipelineStatus,
  extra: Partial<CiPipeline> = {}
): CiPipeline {
  return {
    number,
    status,
    event: "push",
    branch: "main",
    commitSha: `sha${number}`,
    message: `Change ${number}`,
    author: "dev-one",
    createdAt: minutesAgo(1),
    startedAt: null,
    finishedAt: null,
    errors: [],
    ...extra,
  };
}

function detail(
  p: CiPipeline,
  steps: {
    id: number;
    name: string;
    state: CiPipelineStatus;
    exitCode?: number;
  }[] = []
): CiPipelineDetail {
  return {
    ...p,
    workflows: [
      {
        id: 1,
        name: "build",
        state: p.status,
        steps: steps.map((s) => ({
          pid: s.id,
          exitCode: 0,
          error: null,
          startedAt: null,
          finishedAt: null,
          ...s,
        })),
      },
    ],
  };
}

const admin: AccessScope = {
  userId: "user-admin",
  orgRole: "admin",
  projectRoles: {},
  seesAllProjects: true,
  strongSignIn: true,
};
const viewer: AccessScope = {
  userId: "user-viewer",
  orgRole: "qa",
  projectRoles: { "project-1": "viewer" },
  seesAllProjects: false,
};
const engineer: AccessScope = {
  userId: "user-engineer",
  orgRole: "engineer",
  projectRoles: { "project-1": "engineer" },
  seesAllProjects: false,
};

const numbers = (r: { pipelines: { number: number }[] }) =>
  r.pipelines.map((p) => p.number);

async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(HTTPException);
  const e = error as HTTPException & { code?: string };
  return { status: e.status, code: e.code, message: e.message };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  state.component = {
    componentKey: "ledger",
    ciConnectionId: CONN,
    ciRepoId: REPO,
  };
  state.targetBranches = [{ projectId: "project-1", sourceBranch: "main" }];
  state.builds = [];
  state.newestBuild = null;
  state.branchUrls = [];
  state.repoUrl = null;
  state.connectionUrl = null;
  connections.getProviderForConnection.mockResolvedValue(provider);
  provider.getPipelineDetail.mockResolvedValue(null);
  locks.assertNotDeployLocked.mockRejectedValue(new Error("deploy locked"));
});

describe("listComponentPipelinesFor", () => {
  it("hides registered pipelines by url", async () => {
    provider.listPipelines.mockResolvedValue([
      pipeline(12, "success"),
      pipeline(11, "success"),
    ]);
    state.builds = [
      {
        branch: "main",
        commitSha: "other",
        pipelineUrl: `https://ci.example.test/repos/${REPO}/pipeline/11`,
      },
    ];
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    expect(numbers(r)).toEqual([12]);
    expect(provider.listPipelines).toHaveBeenCalledWith(REPO, "main", 10);
  });

  it("does not count a url of another repo as registered", async () => {
    provider.listPipelines.mockResolvedValue([pipeline(11, "success")]);
    state.builds = [
      {
        branch: "main",
        commitSha: "other",
        pipelineUrl: "https://ci.example.test/repos/99/pipeline/11",
      },
    ];
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    expect(numbers(r)).toEqual([11]);
  });

  it("matches a registered build by commit when the url is null", async () => {
    provider.listPipelines.mockResolvedValue([
      pipeline(12, "failure"),
      pipeline(11, "success"),
    ]);
    state.builds = [{ branch: "main", commitSha: "sha11", pipelineUrl: null }];
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    expect(numbers(r)).toEqual([12]);
  });

  it("keeps active pipelines older than the newest build (fallback by received_at when URLs are null)", async () => {
    state.builds = [{ branch: "main", commitSha: "sha20", pipelineUrl: null }];
    state.newestBuild = minutesAgo(5);
    provider.listPipelines.mockResolvedValue([
      pipeline(21, "failure", { createdAt: minutesAgo(2) }),
      pipeline(20, "success", { createdAt: minutesAgo(6) }),
      pipeline(19, "running", { createdAt: minutesAgo(30) }),
      pipeline(18, "failure", { createdAt: minutesAgo(40) }),
      pipeline(17, "blocked", { createdAt: minutesAgo(50) }),
    ]);
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    expect(numbers(r)).toEqual([21, 19, 17]);
  });

  it("shows a pipeline newer than the newest registered number though created before it registered", async () => {
    // Push A starts 20 (registers at +10 min); push B starts 21 at +2 min,
    // which fails at +5 min: 21 is older than 20's build, but newer by number.
    const url20 = `https://ci.example.test/repos/${REPO}/pipeline/20`;
    state.builds = [{ branch: "main", commitSha: "sha20", pipelineUrl: url20 }];
    state.branchUrls = [url20];
    state.newestBuild = minutesAgo(0);
    provider.listPipelines.mockResolvedValue([
      pipeline(21, "failure", { createdAt: minutesAgo(8) }),
      pipeline(20, "success", { createdAt: minutesAgo(10) }),
      pipeline(19, "failure", { createdAt: minutesAgo(20) }),
      pipeline(18, "running", { createdAt: minutesAgo(30) }),
    ]);
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    // 19 failed before the registered 20: hidden; 18 is active: kept.
    expect(numbers(r)).toEqual([21, 18]);
  });

  it("uses the highest parseable registered number of the repo", async () => {
    state.branchUrls = [
      "https://ci.example.test/repos/99/pipeline/30",
      `https://ci.example.test/repos/${REPO}/pipeline/15?x=1`,
      `https://ci.example.test/repos/${REPO}/pipeline/12`,
    ];
    state.newestBuild = minutesAgo(0);
    provider.listPipelines.mockResolvedValue([
      pipeline(14, "failure", { createdAt: minutesAgo(30) }),
      pipeline(11, "failure", { createdAt: minutesAgo(40) }),
    ]);
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    expect(numbers(r)).toEqual([14]);
  });

  it("shows all unregistered when none registered", async () => {
    provider.listPipelines.mockResolvedValue([
      pipeline(3, "failure", { createdAt: minutesAgo(90) }),
      pipeline(5, "success", { createdAt: minutesAgo(60) }),
      pipeline(4, "killed", { createdAt: minutesAgo(70) }),
      pipeline(2, "skipped", { createdAt: minutesAgo(99) }),
    ]);
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    expect(numbers(r)).toEqual([5, 4, 3]);
  });

  it.each([
    ["pending", "waiting"],
    ["created", "waiting"],
    ["running", "building"],
    ["blocked", "approval"],
    ["failure", "failed"],
    ["error", "error"],
    ["killed", "canceled"],
    ["canceled", "canceled"],
    ["declined", "canceled"],
    ["success", "notRegistered"],
  ] as const)(
    "maps every Woodpecker status: %s → %s",
    async (status, expected) => {
      provider.listPipelines.mockResolvedValue([pipeline(7, status)]);
      const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
      expect(r.pipelines[0]).toMatchObject({
        number: 7,
        status,
        state: expected,
      });
    }
  );

  it("hides skipped pipelines", async () => {
    expect(svc.pipelineState("skipped")).toBeNull();
    provider.listPipelines.mockResolvedValue([pipeline(7, "skipped")]);
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    expect(r).toEqual({ pipelines: [], ciUnavailable: false });
  });

  it("answers the row's fields as strings", async () => {
    provider.listPipelines.mockResolvedValue([
      pipeline(8, "error", {
        errors: ["yaml: line 3: bad indentation", "second"],
        startedAt: minutesAgo(1),
      }),
    ]);
    const [row] = (await svc.listComponentPipelinesFor(admin, "ledger", "main"))
      .pipelines;
    expect(row).toEqual({
      number: 8,
      state: "error",
      status: "error",
      commitSha: "sha8",
      message: "Change 8",
      author: "dev-one",
      createdAt: minutesAgo(1).toISOString(),
      startedAt: minutesAgo(1).toISOString(),
      finishedAt: null,
      stalled: false,
      currentStep: null,
      failedStep: null,
      errorMessage: "yaml: line 3: bad indentation",
      url: null,
    });
  });

  it("flags stalled after 2 minutes", async () => {
    provider.listPipelines.mockResolvedValue([
      pipeline(9, "pending", { createdAt: minutesAgo(3) }),
      pipeline(8, "pending", { createdAt: minutesAgo(1) }),
      pipeline(7, "running", { createdAt: minutesAgo(10) }),
    ]);
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    expect(r.pipelines.map((p) => [p.number, p.stalled])).toEqual([
      [9, true],
      [8, false],
      [7, false],
    ]);
  });

  it("adds failed step name and exit code", async () => {
    const failed = pipeline(9, "failure");
    const running = pipeline(10, "running");
    provider.listPipelines.mockResolvedValue([
      running,
      failed,
      pipeline(8, "success"),
    ]);
    provider.getPipelineDetail.mockImplementation(
      async (_repo: string, n: number) =>
        n === 9
          ? detail(failed, [
              { id: 91, name: "clone", state: "success" },
              { id: 92, name: "test", state: "failure", exitCode: 2 },
            ])
          : detail(running, [
              { id: 101, name: "clone", state: "success" },
              { id: 102, name: "image", state: "running" },
            ])
    );
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    expect(
      r.pipelines.map((p) => [p.number, p.currentStep, p.failedStep])
    ).toEqual([
      [10, "image", null],
      [9, null, { name: "test", exitCode: 2 }],
      [8, null, null],
    ]);
    // Steps only for the building and failed rows.
    expect(provider.getPipelineDetail).toHaveBeenCalledTimes(2);
  });

  it("links from the repo's stored build url with the number swapped", async () => {
    state.repoUrl = `https://ci.example.test/repos/${REPO}/pipeline/3`;
    state.connectionUrl = "https://ci.example.test/repos/77/pipeline/50";
    provider.listPipelines.mockResolvedValue([pipeline(12, "failure")]);
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    expect(r.pipelines[0]?.url).toBe(
      `https://ci.example.test/repos/${REPO}/pipeline/12`
    );
  });

  it("link falls back to another repo's stored url on the same connection", async () => {
    state.connectionUrl = "https://ci.example.test/repos/77/pipeline/50";
    provider.listPipelines.mockResolvedValue([pipeline(12, "failure")]);
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    expect(r.pipelines[0]?.url).toBe(
      `https://ci.example.test/repos/${REPO}/pipeline/12`
    );
  });

  it("link is null without stored urls", async () => {
    provider.listPipelines.mockResolvedValue([pipeline(12, "failure")]);
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    expect(r.pipelines[0]?.url).toBeNull();
  });

  it("link is null for a stored url of another shape", async () => {
    state.connectionUrl = "javascript:alert(1)//repos/77/pipeline/50";
    provider.listPipelines.mockResolvedValue([pipeline(12, "failure")]);
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    expect(r.pipelines[0]?.url).toBeNull();
  });

  it("ciUnavailable on list returns ciUnavailable flag", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    provider.listPipelines.mockRejectedValue(
      new CiProviderError(
        "Woodpecker GET /api/repos/4/pipelines unreachable",
        0
      )
    );
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    expect(r).toEqual({ pipelines: [], ciUnavailable: true });
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("answers no pipelines for a service without a repository", async () => {
    state.component = { ...state.component, ciRepoId: null };
    const r = await svc.listComponentPipelinesFor(admin, "ledger", "main");
    expect(r).toEqual({ pipelines: [], ciUnavailable: false });
    expect(provider.listPipelines).not.toHaveBeenCalled();
  });

  it("view needs deploy:view", async () => {
    provider.listPipelines.mockResolvedValue([pipeline(12, "failure")]);
    const r = await svc.listComponentPipelinesFor(viewer, "ledger", "main");
    expect(numbers(r)).toEqual([12]);

    // No role on the target's project.
    const outsider: AccessScope = {
      ...viewer,
      projectRoles: { "project-2": "engineer" },
    };
    expect(
      (await refusal(svc.listComponentPipelinesFor(outsider, "ledger", "main")))
        .status
    ).toBe(403);
    // A branch no target deploys from.
    expect(
      (
        await refusal(
          svc.listComponentPipelinesFor(viewer, "ledger", "develop")
        )
      ).status
    ).toBe(403);
    // integration:manage needs a strong sign-in.
    expect(
      (
        await refusal(
          svc.getComponentPipelineFor(
            { ...admin, strongSignIn: false },
            "ledger",
            "develop",
            12
          )
        )
      ).status
    ).toBe(403);
    expect(provider.listPipelines).toHaveBeenCalledTimes(1);
  });

  it("answers 404 for an unknown service", async () => {
    state.component = undefined;
    expect(
      (await refusal(svc.listComponentPipelinesFor(admin, "nope", "main")))
        .status
    ).toBe(404);
  });
});

describe("one pipeline", () => {
  const failed = pipeline(9, "failure");

  beforeEach(() => {
    provider.getPipelineDetail.mockResolvedValue(
      detail(failed, [
        { id: 91, name: "clone", state: "success" },
        { id: 92, name: "test", state: "failure", exitCode: 1 },
      ])
    );
  });

  it("answers the pipeline with its workflows", async () => {
    const p = await svc.getComponentPipelineFor(viewer, "ledger", "main", 9);
    expect(p).toMatchObject({
      number: 9,
      state: "failed",
      failedStep: { name: "test", exitCode: 1 },
    });
    expect(p.workflows[0]?.steps.map((s) => s.id)).toEqual([91, 92]);
    expect(provider.getPipelineDetail).toHaveBeenCalledWith(REPO, 9);
  });

  it("detail of a registered success pipeline is registered", async () => {
    provider.getPipelineDetail.mockResolvedValue(
      detail(pipeline(9, "success"))
    );
    state.builds = [
      {
        branch: "main",
        commitSha: "other",
        pipelineUrl: `https://ci.example.test/repos/${REPO}/pipeline/9`,
      },
    ];
    expect(
      (await svc.getComponentPipelineFor(viewer, "ledger", "main", 9)).state
    ).toBe("registered");
    // By commit on the same branch, too.
    state.builds = [{ branch: "main", commitSha: "sha9", pipelineUrl: null }];
    expect(
      (await svc.getComponentPipelineFor(viewer, "ledger", "main", 9)).state
    ).toBe("registered");
  });

  it("detail of an unregistered success pipeline is notRegistered", async () => {
    provider.getPipelineDetail.mockResolvedValue(
      detail(pipeline(9, "success"))
    );
    // A build of the commit on another branch does not register it.
    state.builds = [
      { branch: "release/2", commitSha: "sha9", pipelineUrl: null },
    ];
    expect(
      (await svc.getComponentPipelineFor(viewer, "ledger", "main", 9)).state
    ).toBe("notRegistered");
  });

  it("maps a body that is not JSON to ciUnavailable", async () => {
    const notJson = new SyntaxError("Unexpected token '<'");
    provider.getPipelineDetail.mockRejectedValueOnce(notJson);
    expect(
      await refusal(svc.getComponentPipelineFor(admin, "ledger", "main", 9))
    ).toMatchObject({ status: 502, code: "ciUnavailable" });
    provider.getStepLog.mockRejectedValueOnce(notJson);
    expect(
      await refusal(
        svc.getComponentPipelineLogFor(admin, "ledger", "main", 9, 92, 100)
      )
    ).toMatchObject({ status: 502, code: "ciUnavailable" });
    provider.restartPipeline.mockRejectedValueOnce(notJson);
    expect(
      await refusal(svc.restartComponentPipelineFor(admin, "ledger", "main", 9))
    ).toMatchObject({ status: 502, code: "ciUnavailable" });
  });

  it("refuses a pipeline of another branch", async () => {
    provider.getPipelineDetail.mockResolvedValue(
      detail(pipeline(9, "failure", { branch: "release/2" }), [
        { id: 92, name: "test", state: "failure", exitCode: 1 },
      ])
    );
    const read = await refusal(
      svc.getComponentPipelineFor(admin, "ledger", "main", 9)
    );
    expect(read).toMatchObject({ status: 404, code: "pipelineNotFound" });
    expect(read.message).not.toContain("release/2");
    for (const call of [
      svc.getComponentPipelineLogFor(admin, "ledger", "main", 9, 92, 100),
      svc.cancelComponentPipelineFor(admin, "ledger", "main", 9),
      svc.restartComponentPipelineFor(admin, "ledger", "main", 9),
    ]) {
      expect(await refusal(call)).toMatchObject({
        status: 404,
        code: "pipelineNotFound",
      });
    }
    expect(provider.getStepLog).not.toHaveBeenCalled();
    expect(provider.cancelPipeline).not.toHaveBeenCalled();
    expect(provider.restartPipeline).not.toHaveBeenCalled();
    expect(activity.recordActivity).not.toHaveBeenCalled();
  });

  it("refuses a pipeline Woodpecker does not answer (404 or another event)", async () => {
    provider.getPipelineDetail.mockResolvedValue(null);
    expect(
      await refusal(svc.getComponentPipelineFor(admin, "ledger", "main", 9))
    ).toMatchObject({ status: 404, code: "pipelineNotFound" });
  });

  it("reads a step's log, capped", async () => {
    provider.getStepLog.mockResolvedValue({ lines: ["ok"], truncated: false });
    const log = await svc.getComponentPipelineLogFor(
      viewer,
      "ledger",
      "main",
      9,
      92,
      svc.AGENT_LOG_LINES
    );
    expect(log).toEqual({ lines: ["ok"], truncated: false });
    expect(provider.getStepLog).toHaveBeenCalledWith(REPO, 9, 92, 300);
    await svc.getComponentPipelineLogFor(viewer, "ledger", "main", 9, 92, 1e9);
    expect(provider.getStepLog).toHaveBeenLastCalledWith(REPO, 9, 92, 5000);
  });

  it("refuses a step of another pipeline", async () => {
    expect(
      await refusal(
        svc.getComponentPipelineLogFor(admin, "ledger", "main", 9, 4242, 100)
      )
    ).toMatchObject({ status: 404, code: "pipelineNotFound" });
    expect(provider.getStepLog).not.toHaveBeenCalled();
  });

  it("Woodpecker 401 maps to ciForbidden", async () => {
    provider.getPipelineDetail.mockRejectedValue(
      new CiProviderError(
        "Woodpecker GET /api/repos/4/pipelines/9 failed with 401",
        401
      )
    );
    const r = await refusal(
      svc.getComponentPipelineFor(admin, "ledger", "main", 9)
    );
    expect(r).toMatchObject({ status: 403, code: "ciForbidden" });
    expect(r.message).not.toContain("/api/");
  });

  it("Woodpecker 5xx and network errors map to ciUnavailable", async () => {
    for (const status of [0, 500, 503]) {
      provider.getPipelineDetail.mockRejectedValueOnce(
        new CiProviderError(
          "Woodpecker GET /api/repos/4/pipelines/9 unreachable",
          status
        )
      );
      const r = await refusal(
        svc.getComponentPipelineFor(admin, "ledger", "main", 9)
      );
      expect(r).toMatchObject({ status: 502, code: "ciUnavailable" });
      expect(r.message).not.toContain("/api/");
    }
  });
});

describe("cancel and restart", () => {
  function detailOf(status: CiPipelineStatus) {
    provider.getPipelineDetail.mockResolvedValue(detail(pipeline(9, status)));
  }

  it("cancel needs deploy:run", async () => {
    detailOf("running");
    expect(
      (
        await refusal(
          svc.cancelComponentPipelineFor(viewer, "ledger", "main", 9)
        )
      ).status
    ).toBe(403);
    expect(
      (
        await refusal(
          svc.restartComponentPipelineFor(viewer, "ledger", "main", 9)
        )
      ).status
    ).toBe(403);
    expect(
      (
        await refusal(
          svc.cancelComponentPipelineFor(engineer, "ledger", "develop", 9)
        )
      ).status
    ).toBe(403);
    expect(provider.getPipelineDetail).not.toHaveBeenCalled();
    expect(provider.cancelPipeline).not.toHaveBeenCalled();

    expect(
      await svc.cancelComponentPipelineFor(engineer, "ledger", "main", 9)
    ).toEqual({ number: 9 });
    expect(provider.cancelPipeline).toHaveBeenCalledWith(REPO, 9);
  });

  it("deploy lock does not block restart", async () => {
    detailOf("failure");
    provider.restartPipeline.mockResolvedValue({ number: 13 });
    expect(
      await svc.restartComponentPipelineFor(engineer, "ledger", "main", 9)
    ).toEqual({ number: 13 });
    expect(locks.assertNotDeployLocked).not.toHaveBeenCalled();
  });

  it("cancel of a finished pipeline is 409 pipelineNotActive", async () => {
    for (const status of ["success", "failure", "killed"] as const) {
      detailOf(status);
      expect(
        await refusal(
          svc.cancelComponentPipelineFor(admin, "ledger", "main", 9)
        )
      ).toMatchObject({ status: 409, code: "pipelineNotActive" });
    }
    expect(provider.cancelPipeline).not.toHaveBeenCalled();
  });

  it("restart of a running pipeline is 409 pipelineActive", async () => {
    for (const status of [
      "pending",
      "created",
      "running",
      "blocked",
    ] as const) {
      detailOf(status);
      expect(
        await refusal(
          svc.restartComponentPipelineFor(admin, "ledger", "main", 9)
        )
      ).toMatchObject({ status: 409, code: "pipelineActive" });
    }
    expect(provider.restartPipeline).not.toHaveBeenCalled();
  });

  it("records activity for cancel and restart", async () => {
    detailOf("pending");
    await svc.cancelComponentPipelineFor(engineer, "ledger", "main", 9);
    detailOf("failure");
    provider.restartPipeline.mockResolvedValue({ number: 14 });
    await svc.restartComponentPipelineFor(engineer, "ledger", "main", 9);
    expect(activity.recordActivity.mock.calls).toEqual([
      [
        {
          actorId: "user-engineer",
          action: "app.build.cancel",
          entityType: "service",
          data: { component: "ledger", branch: "main", number: 9 },
        },
      ],
      [
        {
          actorId: "user-engineer",
          action: "app.build.restart",
          entityType: "service",
          data: {
            component: "ledger",
            branch: "main",
            number: 9,
            newNumber: 14,
          },
        },
      ],
    ]);
  });

  it("records nothing when Woodpecker refuses the cancel", async () => {
    detailOf("running");
    provider.cancelPipeline.mockRejectedValue(
      new CiProviderError("Woodpecker POST failed with 403", 403)
    );
    expect(
      await refusal(svc.cancelComponentPipelineFor(admin, "ledger", "main", 9))
    ).toMatchObject({ status: 403, code: "ciForbidden" });
    expect(activity.recordActivity).not.toHaveBeenCalled();
  });
});
