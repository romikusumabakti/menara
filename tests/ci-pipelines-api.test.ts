import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CiPipeline, CiPipelineStatus } from "@/lib/ci/types";
import { sessionScopeMock } from "./support/session-scope";

// The pipelines routes under /api/service-catalog/:componentKey/pipelines:
// status codes, problem codes and response shapes over a faked session,
// builds and Woodpecker (the rules themselves: ci-pipelines-service.test).

const CONN = "0197f3a0-1b2c-7def-8000-0123456789c1";

const state = vi.hoisted(() => ({
  orgRole: "admin" as string,
  projectRoles: {} as Record<string, string>,
  component: undefined as Record<string, unknown> | undefined,
  targetBranches: [] as { projectId: string; sourceBranch: string }[],
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => ({
    user: { id: "user-1", role: state.orgRole },
    session: { signInMethod: "passkey" },
  })),
  getServerSession: vi.fn(async () => ({
    user: { id: "user-1", role: state.orgRole },
    session: { signInMethod: "passkey" },
  })),
}));

const activity = vi.hoisted(() => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/activity", () => activity);

vi.mock("@/lib/access-scope", (importOriginal) =>
  sessionScopeMock(importOriginal)
);
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  getProjectAccess: vi.fn(async () => ({
    all: false,
    roles: { ...state.projectRoles },
  })),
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
  buildsOfPipelines: vi.fn(async () => []),
  newestBuildReceivedAt: vi.fn(async () => null),
  branchPipelineUrlsByNumber: vi.fn(async () => []),
  latestComponentPipelineUrl: vi.fn(async () => null),
  latestConnectionPipelineUrl: vi.fn(
    async () => "https://ci.example.test/repos/2/pipeline/1"
  ),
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
const { app } = await import("@/server/app");

const BASE = "/api/service-catalog/ledger/pipelines";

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
    createdAt: new Date("2026-12-10T07:00:00Z"),
    startedAt: null,
    finishedAt: null,
    errors: [],
    ...extra,
  };
}

function withSteps(p: CiPipeline) {
  return {
    ...p,
    workflows: [
      {
        id: 1,
        name: "build",
        state: p.status,
        steps: [
          {
            id: 31,
            pid: 2,
            name: "test",
            state: p.status,
            exitCode: p.status === "failure" ? 1 : 0,
            error: null,
            startedAt: null,
            finishedAt: null,
          },
        ],
      },
    ],
  };
}

function send(method: string, path: string, payload?: unknown) {
  return app.request(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  state.orgRole = "admin";
  state.projectRoles = {};
  state.component = {
    componentKey: "ledger",
    ciConnectionId: CONN,
    ciRepoId: "2",
  };
  state.targetBranches = [{ projectId: "project-1", sourceBranch: "main" }];
  connections.getProviderForConnection.mockResolvedValue(provider);
  provider.getPipelineDetail.mockResolvedValue(
    withSteps(pipeline(9, "failure"))
  );
});

describe("GET pipelines", () => {
  it("answers the unregistered pipelines", async () => {
    provider.listPipelines.mockResolvedValue([pipeline(9, "failure")]);
    const res = await send("GET", `${BASE}?branch=main`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      ciUnavailable: false,
      pipelines: [
        expect.objectContaining({
          number: 9,
          state: "failed",
          status: "failure",
          createdAt: "2026-12-10T07:00:00.000Z",
          failedStep: { name: "test", exitCode: 1 },
          url: "https://ci.example.test/repos/2/pipeline/9",
        }),
      ],
    });
  });

  it("answers 200 with ciUnavailable when Woodpecker fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    provider.listPipelines.mockRejectedValue(
      new CiProviderError("Woodpecker GET failed with 502", 502)
    );
    const res = await send("GET", `${BASE}?branch=main`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pipelines: [], ciUnavailable: true });
    log.mockRestore();
  });

  it("answers 400 without a branch", async () => {
    expect((await send("GET", BASE)).status).toBe(400);
  });

  it("answers 403 to someone who does not view the branch's deploys", async () => {
    state.orgRole = "engineer";
    state.projectRoles = { "project-2": "engineer" };
    expect((await send("GET", `${BASE}?branch=main`)).status).toBe(403);
  });

  it("answers 404 for an unknown service", async () => {
    state.component = undefined;
    expect((await send("GET", `${BASE}?branch=main`)).status).toBe(404);
  });
});

describe("GET pipeline", () => {
  it("answers the pipeline with its workflows", async () => {
    const res = await send("GET", `${BASE}/9?branch=main`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      number: number;
      state: string;
      workflows: { steps: { id: number; name: string }[] }[];
    };
    expect(body).toMatchObject({ number: 9, state: "failed" });
    expect(body.workflows[0]?.steps[0]).toMatchObject({ id: 31, name: "test" });
  });

  it("answers 404 pipelineNotFound for a pipeline of another branch", async () => {
    const res = await send("GET", `${BASE}/9?branch=develop`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("pipelineNotFound");
    expect(JSON.stringify(body)).not.toContain("Change 9");
  });

  it("answers 403 ciForbidden when Woodpecker refuses the token", async () => {
    provider.getPipelineDetail.mockRejectedValue(
      new CiProviderError(
        "Woodpecker GET /api/repos/2/pipelines/9 failed with 401",
        401
      )
    );
    const res = await send("GET", `${BASE}/9?branch=main`);
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("ciForbidden");
    expect(JSON.stringify(body)).not.toContain("/api/repos");
  });

  it("answers 502 ciUnavailable when Woodpecker is down", async () => {
    provider.getPipelineDetail.mockRejectedValue(
      new CiProviderError(
        "Woodpecker GET /api/repos/2/pipelines/9 unreachable",
        0
      )
    );
    const res = await send("GET", `${BASE}/9?branch=main`);
    expect(res.status).toBe(502);
    expect(((await res.json()) as Record<string, unknown>).code).toBe(
      "ciUnavailable"
    );
  });

  it("answers 400 for a malformed number", async () => {
    expect((await send("GET", `${BASE}/abc?branch=main`)).status).toBe(400);
    expect((await send("GET", `${BASE}/0?branch=main`)).status).toBe(400);
  });
});

describe("GET step log", () => {
  it("answers the log with the UI cap", async () => {
    provider.getStepLog.mockResolvedValue({
      lines: ["a", "b"],
      truncated: true,
    });
    const res = await send("GET", `${BASE}/9/steps/31/log?branch=main`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ lines: ["a", "b"], truncated: true });
    expect(provider.getStepLog).toHaveBeenCalledWith("2", 9, 31, 5000);
  });

  it("answers 404 pipelineNotFound for a step of another pipeline", async () => {
    const res = await send("GET", `${BASE}/9/steps/77/log?branch=main`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as Record<string, unknown>).code).toBe(
      "pipelineNotFound"
    );
  });

  it("answers 400 without a branch", async () => {
    expect((await send("GET", `${BASE}/9/steps/31/log`)).status).toBe(400);
  });
});

describe("POST cancel and restart", () => {
  it("cancels an active pipeline", async () => {
    provider.getPipelineDetail.mockResolvedValue(
      withSteps(pipeline(9, "running"))
    );
    const res = await send("POST", `${BASE}/9/cancel`, { branch: "main" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ number: 9 });
    expect(provider.cancelPipeline).toHaveBeenCalledWith("2", 9);
    expect(activity.recordActivity).toHaveBeenCalledWith(
      expect.objectContaining({ action: "app.build.cancel" })
    );
  });

  it("answers 409 pipelineNotActive to cancel a finished one", async () => {
    const res = await send("POST", `${BASE}/9/cancel`, { branch: "main" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as Record<string, unknown>).code).toBe(
      "pipelineNotActive"
    );
  });

  it("restarts a finished pipeline with its new number", async () => {
    provider.restartPipeline.mockResolvedValue({ number: 10 });
    const res = await send("POST", `${BASE}/9/restart`, { branch: "main" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ number: 10 });
  });

  it("answers 409 pipelineActive to restart a running one", async () => {
    provider.getPipelineDetail.mockResolvedValue(
      withSteps(pipeline(9, "running"))
    );
    const res = await send("POST", `${BASE}/9/restart`, { branch: "main" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as Record<string, unknown>).code).toBe(
      "pipelineActive"
    );
  });

  it("answers 403 to a viewer of the branch", async () => {
    state.orgRole = "qa";
    state.projectRoles = { "project-1": "viewer" };
    expect(
      (await send("POST", `${BASE}/9/restart`, { branch: "main" })).status
    ).toBe(403);
    expect(
      (await send("POST", `${BASE}/9/cancel`, { branch: "main" })).status
    ).toBe(403);
    expect(provider.restartPipeline).not.toHaveBeenCalled();
    expect(provider.cancelPipeline).not.toHaveBeenCalled();
  });

  it("lets an engineer of the target's project restart", async () => {
    state.orgRole = "engineer";
    state.projectRoles = { "project-1": "engineer" };
    provider.restartPipeline.mockResolvedValue({ number: 10 });
    expect(
      (await send("POST", `${BASE}/9/restart`, { branch: "main" })).status
    ).toBe(200);
  });

  it("answers 404 for a pipeline of another branch", async () => {
    const res = await send("POST", `${BASE}/9/restart`, { branch: "develop" });
    expect(res.status).toBe(404);
    expect(provider.restartPipeline).not.toHaveBeenCalled();
  });

  it("answers 400 without a branch", async () => {
    expect((await send("POST", `${BASE}/9/cancel`, {})).status).toBe(400);
  });
});
