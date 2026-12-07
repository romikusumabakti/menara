import { beforeEach, describe, expect, it, vi } from "vitest";

// Activity rows for database, service and mock-time actions: the action and
// display data are recorded once the job is enqueued or the clock call
// succeeded, and never carry credentials or the clock API key.

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const SOURCE_ID = "0197f3a0-1b2c-7def-8000-0123456789e2";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const RUN_ID = "0197f3a0-1b2c-7def-8000-0123456789c1";
const DB_PASSWORD = "s3cret-db-password";
const SSH_PASSWORD = "s3cret-ssh-password";
const CLOCK_KEY = "s3cret-clock-key";

const recorded = vi.hoisted(() => ({ calls: [] as Record<string, unknown>[] }));

vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    recorded.calls.push(input);
  },
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
const session = {
  user: { id: USER_ID, role: "admin" },
  session: { signInMethod: "passkey" },
};
// The created/changed cores take the caller's access scope; the project
// guard passes (a maintainer) and the confinement rule is what is under test.
vi.mock("@/lib/access-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/access-scope")>()),
  accessScopeFromSession: async () => ({
    userId: USER_ID,
    orgRole: "admin",
    projectRoles: {},
    seesAllProjects: true,
  }),
  requireProjectPermissionIn: async () => ({
    role: "engineer",
    projectId: "p",
  }),
  requireAnyProjectPermissionIn: async () => ({
    role: "engineer",
    projectId: "p",
  }),
}));
vi.mock("@/lib/auth-session", () => ({ requireSession: async () => session }));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireProjectPermission: async () => ({ session }),
  requireAnyProjectPermission: async () => ({ session }),
}));
vi.mock("@/lib/queue", () => ({ enqueue: vi.fn(async () => {}) }));
vi.mock("@/server/services/teardown-runs", () => ({
  createRunOrRefuse: async () => RUN_ID,
}));
vi.mock("@/lib/run-progress", () => ({ createRun: async () => RUN_ID }));
// No previous copy is recorded anywhere (lib/db-restore/copies).
vi.mock("@/lib/db-restore/copies", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db-restore/copies")>()),
  recordedSwapCopies: async () => [],
  recordedDumpCopiesOnServer: async () => [],
  getPreviousCopy: async () => null,
}));
vi.mock("@/lib/db", () => ({
  db: { insert: () => ({ values: async () => {} }) },
}));
vi.mock("@/lib/ssh", () => ({
  executeRemoteCommand: async () => "2026-01-01T00:00:00Z",
}));
vi.mock("@/server/services/database-hosts", () => ({
  requireUnconfined: async () => {},
  requireAllowedBackup: async () => {},
  requireAllowedDatabaseNames: async () => {},
  requireSharedDbServiceAccess: async () => {},
  filterAllowedDatabaseNames: async (_e: unknown, _r: unknown, n: string[]) =>
    n,
}));

const server = {
  id: "s1",
  host: "10.0.0.5",
  username: "ops",
  password: SSH_PASSWORD,
};
function environment(id: string) {
  return {
    id,
    name: id === ENV_ID ? "ACME Staging" : "ACME Source",
    projectId: "p",
    services: [
      {
        role: "db",
        serverId: "s1",
        server,
        serviceType: "docker",
        serviceName: "acme-postgres",
        dbType: "postgres",
        dbName: "acme",
        dbPassword: DB_PASSWORD,
        dbBackupPath: "/backups",
      },
      {
        role: "backend",
        serverId: "s1",
        server,
        serviceType: "docker",
        serviceName: "acme-api",
        mockTimeApiUrl: "https://clock.example.com/clock",
        mockTimeApiKey: CLOCK_KEY,
      },
    ],
  };
}
vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: async (id: string) => environment(id),
}));

const { createDatabase, dropDatabase, renameDatabase } = await import(
  "@/server/services/databases"
);
const { createDatabaseBackup, restoreDatabaseBackup } = await import(
  "@/server/services/backups"
);
const { controlService } = await import("@/server/services/services");
const mockTime = await import("@/server/services/mock-time");

function expectNoSecrets() {
  const all = JSON.stringify(recorded.calls);
  for (const secret of [DB_PASSWORD, SSH_PASSWORD, CLOCK_KEY]) {
    expect(all).not.toContain(secret);
  }
}

beforeEach(() => {
  recorded.calls.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            now: "2026-01-01T00:00:00Z",
            mocked: true,
            frozen: false,
          }),
          { status: 200 }
        )
    )
  );
});

describe("database activity", () => {
  it("records a backup request with its run", async () => {
    await createDatabaseBackup(ENV_ID, { compress: false });
    expect(recorded.calls).toEqual([
      expect.objectContaining({
        actorId: USER_ID,
        action: "database.backupRequested",
        entityType: "environment",
        entityId: ENV_ID,
        data: {
          environment: "ACME Staging",
          database: "acme",
          compress: "false",
          runId: RUN_ID,
        },
      }),
    ]);
    expectNoSecrets();
  });

  it("records a restore with the source environment name", async () => {
    await restoreDatabaseBackup(ENV_ID, {
      filename: "acme_20260101.sql.gz",
      restartBackend: true,
      sourceEnvironmentId: SOURCE_ID,
    });
    expect(recorded.calls[0]).toMatchObject({
      action: "database.restoreRequested",
      data: {
        environment: "ACME Staging",
        database: "acme",
        filename: "acme_20260101.sql.gz",
        restartBackend: "true",
        sourceEnvironment: "ACME Source",
        runId: RUN_ID,
      },
    });
    expectNoSecrets();
  });

  it("omits the source for a same-environment restore", async () => {
    await restoreDatabaseBackup(ENV_ID, { filename: "acme_20260101.sql.gz" });
    expect(recorded.calls[0]?.data).not.toHaveProperty("sourceEnvironment");
  });

  it("records create, drop and rename", async () => {
    await createDatabase(ENV_ID, { database: "acme_copy" });
    await dropDatabase(ENV_ID, { database: "acme_copy" });
    await renameDatabase(ENV_ID, { from: "acme_a", to: "acme_b" });
    expect(recorded.calls.map((c) => [c.action, c.data])).toEqual([
      [
        "database.created",
        { environment: "ACME Staging", database: "acme_copy", runId: RUN_ID },
      ],
      [
        "database.dropped",
        { environment: "ACME Staging", database: "acme_copy", runId: RUN_ID },
      ],
      [
        "database.renamed",
        {
          environment: "ACME Staging",
          from: "acme_a",
          to: "acme_b",
          runId: RUN_ID,
        },
      ],
    ]);
    expectNoSecrets();
  });
});

describe("service activity", () => {
  it.each([
    ["start", "service.started"],
    ["stop", "service.stopped"],
    ["restart", "service.restarted"],
  ] as const)("records %s", async (action, recordedAction) => {
    await controlService(ENV_ID, "backend", action);
    expect(recorded.calls).toEqual([
      expect.objectContaining({
        action: recordedAction,
        entityId: ENV_ID,
        data: {
          environment: "ACME Staging",
          role: "backend",
          serviceName: "acme-api",
          runId: RUN_ID,
        },
      }),
    ]);
    expectNoSecrets();
  });
});

describe("mock-time activity", () => {
  it("records the clock API actions without the key", async () => {
    await mockTime.travelClock(ENV_ID, "2026-03-01T00:00:00Z");
    await mockTime.freezeClock(ENV_ID, null);
    await mockTime.freezeClock(ENV_ID, "2026-03-02T00:00:00Z");
    await mockTime.advanceClock(ENV_ID, "P1D");
    await mockTime.resetClock(ENV_ID);
    expect(recorded.calls.map((c) => [c.action, c.data])).toEqual([
      [
        "mockTime.travelled",
        { environment: "ACME Staging", target: "2026-03-01T00:00:00Z" },
      ],
      ["mockTime.frozen", { environment: "ACME Staging", at: "now" }],
      [
        "mockTime.frozen",
        { environment: "ACME Staging", at: "2026-03-02T00:00:00Z" },
      ],
      ["mockTime.advanced", { environment: "ACME Staging", duration: "P1D" }],
      ["mockTime.reset", { environment: "ACME Staging" }],
    ]);
    expectNoSecrets();
  });

  it("records nothing when the clock API fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 500 }))
    );
    await mockTime.resetClock(ENV_ID);
    expect(recorded.calls).toEqual([]);
  });

  it("records legacy variants with legacy and the run", async () => {
    await mockTime.mockProjectTimeLegacy(ENV_ID, "2026-03-01T00:00:00Z");
    await mockTime.advanceClockLegacy(ENV_ID, "PT1H");
    await mockTime.resetClockLegacy(ENV_ID);
    expect(recorded.calls.map((c) => c.action)).toEqual([
      "mockTime.travelled",
      "mockTime.advanced",
      "mockTime.reset",
    ]);
    for (const call of recorded.calls) {
      expect(call.data).toMatchObject({
        environment: "ACME Staging",
        legacy: "true",
        runId: RUN_ID,
      });
    }
    expect(recorded.calls[1]?.data).toMatchObject({
      duration: "PT1H",
      target: "2026-01-01T01:00:00.000Z",
    });
    expectNoSecrets();
  });
});
