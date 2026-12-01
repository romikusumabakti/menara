import { beforeEach, describe, expect, it, vi } from "vitest";

// Activity rows for starting, resuming and cancelling a teardown: names and
// the run id once the job is queued (or the steps are gone), and `production`
// only for a production environment.

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const RUN_ID = "0197f3a0-1b2c-7def-8000-0123456789c1";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a1";

const state = vi.hoisted(() => ({
  recorded: [] as Record<string, unknown>[],
  kind: "dev" as string,
}));

vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.recorded.push(input);
  },
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireProjectPermission: async () => ({
    session: {
      user: { id: USER_ID, role: "admin" },
      session: { signInMethod: "passkey" },
    },
    role: "engineer",
  }),
}));
vi.mock("@/lib/queue", () => ({ enqueue: vi.fn(async () => {}) }));
vi.mock("@/lib/run-progress", () => ({ failRun: vi.fn(async () => {}) }));
vi.mock("@/lib/teardown/plan", () => ({
  buildTeardownPlan: async () => ({ steps: [] }),
}));
vi.mock("@/lib/teardown/repository", () => ({
  CANCELLABLE_DONE_KINDS: new Set<string>(),
  loadTeardownSubject: async () => ({
    name: "ACME Staging",
    kind: state.kind,
    hasEscrowedVariables: false,
  }),
  teardownState: async () => ({
    running: false,
    progressed: false,
    planned: true,
  }),
  environmentBusy: async () => false,
  startTeardownRun: async () => ({ runId: RUN_ID }),
  saveTeardownSteps: async () => {},
  cancelTeardownSteps: async () => ({}),
  confirmTeardownEscrowedDeletion: async () => {},
  listTeardownSteps: async () => [],
  latestTeardownRunId: async () => null,
}));

const { startTeardown, retryTeardown, cancelTeardown } = await import(
  "@/server/services/environment-teardown"
);

beforeEach(() => {
  state.recorded.length = 0;
  state.kind = "dev";
});

describe("teardown activity", () => {
  it("records a start with its run", async () => {
    await startTeardown(ENV_ID, { confirmName: "ACME Staging" });
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "environment.teardownStarted",
        entityType: "environment",
        entityId: ENV_ID,
        data: { environment: "ACME Staging", runId: RUN_ID },
      },
    ]);
  });

  it("flags a production teardown", async () => {
    state.kind = "prod";
    await startTeardown(ENV_ID, {
      confirmName: "ACME Staging",
      confirmProduction: true,
    });
    expect(state.recorded[0]?.data).toEqual({
      environment: "ACME Staging",
      production: "true",
      runId: RUN_ID,
    });
  });

  it("records no row for a refused start", async () => {
    await expect(
      startTeardown(ENV_ID, { confirmName: "wrong" })
    ).rejects.toThrow();
    expect(state.recorded).toEqual([]);
  });

  it("records a retry and a cancel", async () => {
    await retryTeardown(ENV_ID);
    await cancelTeardown(ENV_ID);
    expect(state.recorded.map((r) => [r.action, r.data])).toEqual([
      [
        "environment.teardownRetried",
        { environment: "ACME Staging", runId: RUN_ID },
      ],
      ["environment.teardownCancelled", { environment: "ACME Staging" }],
    ]);
  });
});
