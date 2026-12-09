import { beforeEach, describe, expect, it, vi } from "vitest";

// The scope-taking cores of mock time, deploy locks and test runs (the MCP
// tools call them directly): the project permission comes from the scope, the
// activity row carries the MCP client, and the session wrappers delegate.

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const PROJECT_ID = "0197f3a0-1b2c-7def-8000-0123456789f1";
const ISSUE_ID = "0197f3a0-1b2c-7def-8000-0123456789b1";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const OTHER_ID = "0197f3a0-1b2c-7def-8000-0123456789a8";
const RUN_ID = "0197f3a0-1b2c-7def-8000-0123456789c1";
const VIA = {
  channel: "mcp" as const,
  client: "Test Agent",
  clientId: "client-1",
};

const recorded = vi.hoisted(() => ({ calls: [] as Record<string, unknown>[] }));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    recorded.calls.push(input);
  },
}));
const jobs = vi.hoisted(() => ({ enqueue: vi.fn(async () => {}) }));
vi.mock("@/lib/queue", () => jobs);
vi.mock("@/lib/run-progress", () => ({ createRun: async () => RUN_ID }));
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));
vi.mock("@/lib/auth-session", () => ({
  requireSession: async () => ({ user: { id: USER_ID, role: "admin" } }),
}));

const dbState = vi.hoisted(() => ({
  inserted: [] as Record<string, unknown>[],
  issue: {
    environmentId: "e1",
    number: 7,
    jiraKey: null,
    project: { key: "ACME" },
  } as Record<string, unknown> | undefined,
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => {
      const query = {
        from: () => query,
        innerJoin: () => query,
        where: () => query,
        limit: () => query,
        // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
        then: (resolve: (v: unknown) => unknown) =>
          Promise.resolve([{ projectId: PROJECT_ID }]).then(resolve),
      };
      return query;
    },
    insert: () => ({
      values: async (row: Record<string, unknown>) => {
        dbState.inserted.push(row);
      },
    }),
    query: { issues: { findFirst: async () => dbState.issue } },
  },
}));

const clockApi = vi.hoisted(() => ({
  url: "https://clock.example.com/clock",
  // false: the environment has no backend service at all.
  backend: true,
}));
const server = { id: "s1", host: "10.0.0.5", username: "ops", password: "x" };
vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: async () => ({
    id: "0197f3a0-1b2c-7def-8000-0123456789e1",
    name: "Sandbox One",
    projectId: "0197f3a0-1b2c-7def-8000-0123456789f1",
    services: clockApi.backend
      ? [
          {
            role: "backend",
            serverId: "s1",
            server,
            serviceType: "docker",
            serviceName: "acme-api",
            mockTimeApiUrl: clockApi.url,
            mockTimeApiKey: "k",
          },
        ]
      : [],
  }),
}));
vi.mock("@/lib/ssh", () => ({
  executeRemoteCommand: async () => "2026-01-01T00:00:00Z",
}));

const lockStore = vi.hoisted(() => ({
  ownerId: null as string | null,
  lock: null as null | {
    environmentId: string;
    lockedBy: string | null;
    reason: string;
    expiresAt: Date;
    createdAt: Date;
    lockerName: string | null;
  },
}));
vi.mock("@/lib/deploy/repository", () => ({
  getEnvironmentForLock: async () => ({
    id: "0197f3a0-1b2c-7def-8000-0123456789e1",
    name: "Sandbox One",
    ownerId: lockStore.ownerId,
  }),
  getDeployLock: async () => lockStore.lock,
  countHeldDeployments: async () => 0,
  insertDeployLock: async (lock: NonNullable<typeof lockStore.lock>) => {
    lockStore.lock = { ...lock, lockerName: "Someone" };
    return { held: [], cancelled: [] };
  },
  updateDeployLock: async () => true,
  releaseDeployLock: async () => {
    const lock = lockStore.lock;
    lockStore.lock = null;
    return lock ? { lock, queued: [] } : null;
  },
}));

const access = await import("@/lib/access-scope");
const sessionScope = vi.hoisted(() => ({ calls: 0 }));
vi.spyOn(access, "accessScopeFromSession").mockImplementation(async () => {
  sessionScope.calls += 1;
  return scopeOf("engineer");
});
const mockTime = await import("@/server/services/mock-time");
const locks = await import("@/server/services/deploy-locks");
const testRuns = await import("@/server/services/test-runs");

type Role = "engineer" | "qa" | "viewer" | null;
function scopeOf(
  role: Role,
  userId = USER_ID
): import("@/lib/access-scope").AccessScope {
  return {
    userId,
    orgRole: "admin",
    projectRoles: role ? { [PROJECT_ID]: role } : {},
    seesAllProjects: false,
  };
}

function clockResponse(frozen = false) {
  return new Response(
    JSON.stringify({ now: "2026-03-01T00:00:00Z", mocked: true, frozen }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}
const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  recorded.calls.length = 0;
  dbState.inserted.length = 0;
  sessionScope.calls = 0;
  clockApi.url = "https://clock.example.com/clock";
  clockApi.backend = true;
  lockStore.lock = null;
  lockStore.ownerId = null;
  fetchMock.mockImplementation(async () => clockResponse());
  vi.stubGlobal("fetch", fetchMock);
});

const ACTIVITY_VIA = { viaClient: "Test Agent", viaClientId: "client-1" };

describe("setMockTimeFor on a native environment", () => {
  it("travels and tags the activity row with the MCP client", async () => {
    const out = await mockTime.setMockTimeFor(
      scopeOf("engineer"),
      ENV_ID,
      { action: "travel", to: "2026-03-01T00:00:00Z" },
      VIA
    );
    expect(out).toMatchObject({ mode: "native", clock: { mocked: true } });
    expect(recorded.calls[0]).toMatchObject({
      action: "mockTime.travelled",
      data: ACTIVITY_VIA,
    });
  });

  it("freezes at the current time", async () => {
    fetchMock.mockImplementation(async () => clockResponse(true));
    const out = await mockTime.setMockTimeFor(
      scopeOf("engineer"),
      ENV_ID,
      { action: "freeze" },
      VIA
    );
    expect(out).toMatchObject({ mode: "native", clock: { frozen: true } });
    expect(recorded.calls[0]).toMatchObject({
      action: "mockTime.frozen",
      data: ACTIVITY_VIA,
    });
  });

  it("advances by an ISO duration, passed to the clock API as is", async () => {
    await mockTime.setMockTimeFor(
      scopeOf("engineer"),
      ENV_ID,
      { action: "advance", by: "PT90M" },
      VIA
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({ duration: "PT90M" });
    expect(recorded.calls[0]).toMatchObject({
      action: "mockTime.advanced",
      data: ACTIVITY_VIA,
    });
  });

  it("resets to real time", async () => {
    fetchMock.mockImplementation(
      async () => new Response(null, { status: 204 })
    );
    const out = await mockTime.setMockTimeFor(
      scopeOf("engineer"),
      ENV_ID,
      { action: "reset" },
      VIA
    );
    expect(out).toMatchObject({
      mode: "native",
      clock: { mocked: false, frozen: false },
    });
    expect(recorded.calls[0]).toMatchObject({
      action: "mockTime.reset",
      data: ACTIVITY_VIA,
    });
  });

  it("answers a clock API error as mockTimeClockFailed (rejected)", async () => {
    fetchMock.mockImplementation(
      async () => new Response("{}", { status: 500, statusText: "Boom" })
    );
    await expect(
      mockTime.setMockTimeFor(scopeOf("engineer"), ENV_ID, { action: "reset" })
    ).rejects.toMatchObject({
      status: 502,
      code: "mockTimeClockFailed",
      params: { reason: "rejected" },
    });
  });

  it("answers an unreachable clock API as mockTimeClockFailed (unreachable)", async () => {
    fetchMock.mockImplementation(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(
      mockTime.setMockTimeFor(scopeOf("engineer"), ENV_ID, {
        action: "travel",
        to: "2026-03-01T00:00:00Z",
      })
    ).rejects.toMatchObject({
      status: 502,
      code: "mockTimeClockFailed",
      params: { reason: "unreachable" },
    });
  });

  it.each([
    [{ action: "advance", by: "soon" } as const, "by"],
    [{ action: "travel", to: "yesterday" } as const, "to"],
  ])(
    "answers invalid input %o as mockTimeInvalidInput",
    async (change, field) => {
      await expect(
        mockTime.setMockTimeFor(scopeOf("engineer"), ENV_ID, change)
      ).rejects.toMatchObject({
        status: 400,
        code: "mockTimeInvalidInput",
        params: { field },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it("refuses a viewer with 403", async () => {
    await expect(
      mockTime.setMockTimeFor(scopeOf("viewer"), ENV_ID, { action: "reset" })
    ).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lets QA control the clock, as in the UI", async () => {
    await expect(
      mockTime.setMockTimeFor(scopeOf("qa"), ENV_ID, { action: "freeze" })
    ).resolves.toMatchObject({ mode: "native" });
  });

  it("refuses a scope without the project as not found", async () => {
    await expect(
      mockTime.setMockTimeFor(scopeOf(null), ENV_ID, { action: "reset" })
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("setMockTimeFor on a legacy environment", () => {
  beforeEach(() => {
    clockApi.url = "  ";
  });

  it.each([
    [
      { action: "travel", to: "2026-03-01T00:00:00Z" } as const,
      "mockTime.travelled",
    ],
    [{ action: "advance", by: "PT90M" } as const, "mockTime.advanced"],
    [{ action: "reset" } as const, "mockTime.reset"],
  ])("queues a run for %o", async (change, action) => {
    await expect(
      mockTime.setMockTimeFor(scopeOf("engineer"), ENV_ID, change, VIA)
    ).resolves.toEqual({ mode: "legacy", runId: RUN_ID });
    expect(jobs.enqueue).toHaveBeenCalledTimes(1);
    expect(recorded.calls[0]).toMatchObject({
      action,
      data: { legacy: "true", runId: RUN_ID, ...ACTIVITY_VIA },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("advances the server clock by 90 minutes", async () => {
    await mockTime.setMockTimeFor(scopeOf("engineer"), ENV_ID, {
      action: "advance",
      by: "PT90M",
    });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      "environment/mock-time.legacy",
      expect.objectContaining({ mockedAt: "2026-01-01T01:30:00.000Z" })
    );
  });

  it.each([
    [{ action: "advance", by: "soon" } as const, "by"],
    [{ action: "travel", to: "yesterday" } as const, "to"],
  ])(
    "answers invalid input %o as mockTimeInvalidInput",
    async (change, field) => {
      await expect(
        mockTime.setMockTimeFor(scopeOf("engineer"), ENV_ID, change)
      ).rejects.toMatchObject({
        status: 400,
        code: "mockTimeInvalidInput",
        params: { field },
      });
      expect(jobs.enqueue).not.toHaveBeenCalled();
    }
  );

  it("lets an enqueue failure propagate rather than answer 502", async () => {
    jobs.enqueue.mockRejectedValueOnce(new Error("queue down"));
    const error = await mockTime
      .setMockTimeFor(scopeOf("engineer"), ENV_ID, { action: "reset" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as { status?: number }).status).toBeUndefined();
    expect((error as Error).message).toBe("queue down");
  });

  it("keeps the session wrapper's error text and JSON shape", async () => {
    const result = await mockTime.advanceClockLegacy(ENV_ID, "soon");
    expect(JSON.parse(JSON.stringify(result))).toEqual({
      success: false,
      mode: "legacy",
      error: "Invalid duration: soon",
    });
  });

  it("refuses freeze with mockTimeFreezeUnsupported and changes nothing", async () => {
    await expect(
      mockTime.setMockTimeFor(scopeOf("engineer"), ENV_ID, { action: "freeze" })
    ).rejects.toMatchObject({ status: 409, code: "mockTimeFreezeUnsupported" });
    expect(jobs.enqueue).not.toHaveBeenCalled();
    expect(recorded.calls).toHaveLength(0);
  });
});

describe("mock time on an environment without a backend service", () => {
  beforeEach(() => {
    clockApi.backend = false;
  });

  const noBackend = { status: 409, code: "noBackendService" };

  it.each([
    { action: "travel", to: "2026-03-01T00:00:00Z" } as const,
    { action: "reset" } as const,
  ])("refuses setMockTimeFor %o with noBackendService", async (change) => {
    await expect(
      mockTime.setMockTimeFor(scopeOf("engineer"), ENV_ID, change, VIA)
    ).rejects.toMatchObject(noBackend);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
    expect(recorded.calls).toHaveLength(0);
  });

  it("refuses getMockTimeFor with noBackendService", async () => {
    await expect(
      mockTime.getMockTimeFor(scopeOf("engineer"), ENV_ID)
    ).rejects.toMatchObject(noBackend);
  });

  it.each([
    ["travelClock", () => mockTime.travelClock(ENV_ID, "2026-03-01T00:00:00Z")],
    ["resetClock", () => mockTime.resetClock(ENV_ID)],
    ["getClockState", () => mockTime.getClockState(ENV_ID)],
    [
      "mockProjectTimeLegacy",
      () => mockTime.mockProjectTimeLegacy(ENV_ID, "2026-03-01T00:00:00Z"),
    ],
    ["resetClockLegacy", () => mockTime.resetClockLegacy(ENV_ID)],
    ["getClockStateLegacy", () => mockTime.getClockStateLegacy(ENV_ID)],
  ])("refuses the session route %s with noBackendService", async (_, call) => {
    await expect(call()).rejects.toMatchObject(noBackend);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });
});

describe("mock-time session wrappers", () => {
  it("delegate with the session's scope and leave via out", async () => {
    await mockTime.travelClock(ENV_ID, "2026-03-01T00:00:00Z");
    expect(sessionScope.calls).toBe(1);
    expect(recorded.calls[0]?.data).not.toHaveProperty("viaClient");
  });
});

describe("lockEnvironmentFor / unlockEnvironmentFor", () => {
  it("locks and tags the activity row with the MCP client", async () => {
    const state = await locks.lockEnvironmentFor(
      scopeOf("engineer"),
      ENV_ID,
      { reason: "Release freeze" },
      VIA
    );
    expect(state.lock).toMatchObject({ reason: "Release freeze" });
    expect(recorded.calls[0]).toMatchObject({
      actorId: USER_ID,
      action: "deployLock.locked",
      data: ACTIVITY_VIA,
    });
  });

  it("refuses a QA member (not owner) with 403", async () => {
    await expect(
      locks.lockEnvironmentFor(scopeOf("qa"), ENV_ID, { reason: "x" })
    ).rejects.toMatchObject({ status: 403 });
  });

  it("unlocks the caller's own lock and tags the activity row", async () => {
    await locks.lockEnvironmentFor(scopeOf("engineer"), ENV_ID, {
      reason: "Release freeze",
    });
    recorded.calls.length = 0;
    await expect(
      locks.unlockEnvironmentFor(scopeOf("engineer"), ENV_ID, VIA)
    ).resolves.toEqual({ queued: [] });
    expect(recorded.calls[0]).toMatchObject({
      action: "deployLock.unlocked",
      data: ACTIVITY_VIA,
    });
  });

  it("refuses a non-owner who did not set the lock with 403", async () => {
    lockStore.lock = {
      environmentId: ENV_ID,
      lockedBy: OTHER_ID,
      reason: "Held",
      expiresAt: new Date(Date.now() + 3_600_000),
      createdAt: new Date(),
      lockerName: "Other",
    };
    await expect(
      locks.unlockEnvironmentFor(scopeOf("engineer"), ENV_ID, VIA)
    ).rejects.toMatchObject({ status: 403 });
    expect(lockStore.lock).not.toBeNull();
  });

  it("lets the environment's owner unlock someone else's lock", async () => {
    lockStore.ownerId = USER_ID;
    lockStore.lock = {
      environmentId: ENV_ID,
      lockedBy: OTHER_ID,
      reason: "Held",
      expiresAt: new Date(Date.now() + 3_600_000),
      createdAt: new Date(),
      lockerName: "Other",
    };
    await expect(
      locks.unlockEnvironmentFor(scopeOf("viewer"), ENV_ID)
    ).resolves.toEqual({ queued: [] });
  });

  it("the session wrappers delegate with the session's scope", async () => {
    await locks.lockEnvironment(ENV_ID, { reason: "x" });
    await locks.unlockEnvironment(ENV_ID);
    expect(sessionScope.calls).toBe(2);
  });
});

describe("recordTestRunFor", () => {
  it("records the run and tags the activity row with the MCP client", async () => {
    await expect(
      testRuns.recordTestRunFor(
        scopeOf("qa"),
        { issueId: ISSUE_ID, passed: true, note: "ok" },
        VIA
      )
    ).resolves.toEqual({ success: true });
    expect(dbState.inserted[0]).toMatchObject({
      userId: USER_ID,
      kind: "test",
      status: "success",
    });
    expect(recorded.calls[0]).toMatchObject({
      action: "test.recorded",
      data: { key: "ACME-7", result: "pass", ...ACTIVITY_VIA },
    });
    expect(recorded.calls[0]?.data).toEqual({
      key: "ACME-7",
      result: "pass",
      viaChannel: "mcp",
      viaClient: "Test Agent",
      viaClientId: "client-1",
    });
  });

  it("tags a run recorded through the Assistant with its conversation", async () => {
    await testRuns.recordTestRunFor(
      scopeOf("qa"),
      { issueId: ISSUE_ID, passed: false },
      {
        channel: "assistant",
        client: "Assistant",
        conversationId: "conv-1",
        approvalId: "approval-1",
      }
    );
    expect(recorded.calls.at(-1)?.data).toEqual({
      key: "ACME-7",
      result: "fail",
      viaChannel: "assistant",
      viaClient: "Assistant",
      viaConversationId: "conv-1",
      approvalId: "approval-1",
    });
  });

  it("answers no_environment for an issue without one", async () => {
    dbState.issue = { environmentId: null, number: 1, project: { key: "A" } };
    await expect(
      testRuns.recordTestRunFor(scopeOf("qa"), {
        issueId: ISSUE_ID,
        passed: false,
      })
    ).resolves.toEqual({ success: false, message: "no_environment" });
    dbState.issue = {
      environmentId: "e1",
      number: 7,
      jiraKey: null,
      project: { key: "ACME" },
    };
  });

  it("rejects invalid data", async () => {
    await expect(
      testRuns.recordTestRunFor(scopeOf("qa"), { passed: true })
    ).resolves.toEqual({ success: false, message: "Invalid test data" });
  });

  it("refuses a viewer with 403", async () => {
    await expect(
      testRuns.recordTestRunFor(scopeOf("viewer"), {
        issueId: ISSUE_ID,
        passed: true,
      })
    ).rejects.toMatchObject({ status: 403 });
    expect(dbState.inserted).toHaveLength(0);
  });

  it("the session wrapper delegates with the session's scope", async () => {
    await testRuns.recordTestRun({ issueId: ISSUE_ID, passed: true });
    expect(sessionScope.calls).toBe(1);
  });
});
