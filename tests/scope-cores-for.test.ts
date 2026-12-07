import { beforeEach, describe, expect, it, vi } from "vitest";

// The scope-taking cores of backups, databases and service control (the MCP
// tools call them directly): the project permission comes from the scope, the
// activity row carries the MCP client, and the session wrappers delegate.

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const PROJECT_ID = "0197f3a0-1b2c-7def-8000-0123456789f1";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const RUN_ID = "0197f3a0-1b2c-7def-8000-0123456789c1";
const FILE = "acme_2026-12-01T01-00-00-000Z.sql.gz";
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
vi.mock("@/server/services/teardown-runs", () => ({
  createRunOrRefuse: async () => RUN_ID,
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
  },
}));
vi.mock("@/lib/ssh", () => ({
  executeRemoteCommand: async () => `${FILE}\t1024\t1764550000`,
}));
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));
vi.mock("@/server/services/database-hosts", () => ({
  requireUnconfined: async () => {},
  requireAllowedBackup: async () => {},
  requireAllowedDatabaseNames: async () => {},
  requireSharedDbServiceAccess: async () => {},
}));
const metadata = vi.hoisted(() => ({ setBackupNote: vi.fn() }));
vi.mock("@/lib/backups/metadata", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backups/metadata")>()),
  ...metadata,
}));
vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: async () => ({
    id: ENV_ID,
    name: "Sandbox One",
    projectId: PROJECT_ID,
    services: [
      {
        role: "db",
        serverId: "s1",
        server: { id: "s1", host: "10.0.0.5", username: "ops", password: "x" },
        serviceType: "docker",
        serviceName: "acme-db",
        dbType: "postgres",
        dbName: "acme",
        dbBackupPath: "/backups",
      },
      {
        role: "backend",
        serverId: "s1",
        server: { id: "s1", host: "10.0.0.5", username: "ops", password: "x" },
        serviceType: "docker",
        serviceName: "acme-api",
      },
    ],
  }),
}));
const sessionScope = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@/lib/auth-session", () => ({
  requireSession: async () => ({
    user: { id: "0197f3a0-1b2c-7def-8000-0123456789a9", role: "admin" },
    session: { signInMethod: "passkey" },
  }),
}));

const access = await import("@/lib/access-scope");
vi.spyOn(access, "accessScopeFromSession").mockImplementation(async () => {
  sessionScope.calls += 1;
  return scopeOf("engineer");
});
const { createDatabaseBackupFor, createDatabaseBackup, setBackupNoteFor } =
  await import("@/server/services/backups");
const { createDatabaseFor, createDatabase } = await import(
  "@/server/services/databases"
);
const { controlServiceFor, controlService } = await import(
  "@/server/services/services"
);

function scopeOf(
  role: "engineer" | "qa" | null
): import("@/lib/access-scope").AccessScope {
  return {
    userId: USER_ID,
    orgRole: "admin",
    projectRoles: role ? { [PROJECT_ID]: role } : {},
    seesAllProjects: false,
  };
}

beforeEach(() => {
  recorded.calls.length = 0;
  sessionScope.calls = 0;
  vi.clearAllMocks();
});

describe("createDatabaseBackupFor", () => {
  it("returns the run and tags the activity row with the MCP client", async () => {
    await expect(
      createDatabaseBackupFor(scopeOf("engineer"), ENV_ID, {}, VIA)
    ).resolves.toEqual({ runId: RUN_ID });
    expect(recorded.calls[0]).toMatchObject({
      actorId: USER_ID,
      action: "database.backupRequested",
      data: { viaClient: "Test Agent", viaClientId: "client-1" },
    });
  });

  it("leaves the via fields out without a via", async () => {
    await createDatabaseBackupFor(scopeOf("engineer"), ENV_ID, {});
    expect(recorded.calls[0]?.data).not.toHaveProperty("viaClient");
  });

  it("refuses a scope without the project as not found", async () => {
    await expect(
      createDatabaseBackupFor(scopeOf(null), ENV_ID, {})
    ).rejects.toMatchObject({ status: 404 });
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("the session wrapper delegates with the session's scope", async () => {
    await expect(createDatabaseBackup(ENV_ID)).resolves.toEqual({
      runId: RUN_ID,
    });
    expect(sessionScope.calls).toBe(1);
    expect(recorded.calls[0]?.data).not.toHaveProperty("viaClient");
  });
});

describe("setBackupNoteFor", () => {
  it("stores the note for the scope's user", async () => {
    await setBackupNoteFor(scopeOf("engineer"), ENV_ID, FILE, "keep", VIA);
    expect(metadata.setBackupNote).toHaveBeenCalledWith(ENV_ID, FILE, "keep", {
      id: USER_ID,
    });
  });

  it("stores nothing for a scope without the project", async () => {
    await expect(
      setBackupNoteFor(scopeOf(null), ENV_ID, FILE, "keep")
    ).rejects.toMatchObject({ status: 404 });
    expect(metadata.setBackupNote).not.toHaveBeenCalled();
  });
});

describe("createDatabaseFor", () => {
  it("returns the run and tags the activity row with the MCP client", async () => {
    await expect(
      createDatabaseFor(
        scopeOf("engineer"),
        ENV_ID,
        { database: "acme_copy" },
        VIA
      )
    ).resolves.toEqual({ runId: RUN_ID });
    expect(recorded.calls[0]).toMatchObject({
      action: "database.created",
      data: { database: "acme_copy", viaClient: "Test Agent" },
    });
  });

  it("refuses a scope without the project as not found", async () => {
    await expect(
      createDatabaseFor(scopeOf(null), ENV_ID, { database: "acme_copy" })
    ).rejects.toMatchObject({ status: 404 });
  });

  it("the session wrapper delegates with the session's scope", async () => {
    await createDatabase(ENV_ID, { database: "acme_copy" });
    expect(sessionScope.calls).toBe(1);
  });
});

describe("controlServiceFor", () => {
  it("restarts and tags the activity row with the MCP client", async () => {
    await expect(
      controlServiceFor(scopeOf("engineer"), ENV_ID, "backend", "restart", VIA)
    ).resolves.toEqual({ runId: RUN_ID });
    expect(recorded.calls[0]).toMatchObject({
      action: "service.restarted",
      data: { viaClient: "Test Agent", viaClientId: "client-1" },
    });
  });

  it("lets QA restart", async () => {
    await expect(
      controlServiceFor(scopeOf("qa"), ENV_ID, "backend", "restart")
    ).resolves.toEqual({ runId: RUN_ID });
  });

  it.each(["stop", "start"] as const)("refuses QA %s with 403", async (a) => {
    await expect(
      controlServiceFor(scopeOf("qa"), ENV_ID, "backend", a)
    ).rejects.toMatchObject({ status: 403 });
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("the session wrapper delegates with the session's scope", async () => {
    await controlService(ENV_ID, "backend", "restart");
    expect(sessionScope.calls).toBe(1);
  });
});
