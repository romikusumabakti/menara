import { beforeEach, describe, expect, it, vi } from "vitest";

// Backup notes: the list joins stored rows by file name, the note route needs
// database:backup, and the requested note travels with the backup job.

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const FILE = "acme_2026-12-01T01-00-00-000Z.sql.gz";
const OTHER = "acme_2026-12-02T01-00-00-000Z.sql.gz";

const authz = vi.hoisted(() => ({
  requireProjectPermission: vi.fn(),
  requireAnyProjectPermission: vi.fn(),
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  ...authz,
}));
const scopeGuard = vi.hoisted(() => ({ requireProjectPermissionIn: vi.fn() }));
vi.mock("@/lib/access-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/access-scope")>()),
  accessScopeFromSession: async () => ({
    userId: USER_ID,
    orgRole: "engineer",
    projectRoles: {},
    seesAllProjects: true,
  }),
  ...scopeGuard,
}));
vi.mock("@/lib/auth-session", () => ({
  requireSession: async () => ({
    user: { id: USER_ID, role: "engineer" },
    session: { signInMethod: "passkey" },
  }),
}));
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));
vi.mock("@/lib/db", () => ({ db: {} }));
// No previous copy is recorded anywhere (lib/db-restore/copies).
vi.mock("@/lib/db-restore/copies", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db-restore/copies")>()),
  recordedSwapCopies: async () => [],
  recordedDumpCopiesOnServer: async () => [],
  getPreviousCopy: async () => null,
}));
vi.mock("@/lib/activity", () => ({ recordActivity: vi.fn() }));

vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: async () => ({
    id: ENV_ID,
    name: "sandbox",
    services: [
      {
        role: "db",
        serverId: "s1",
        server: {
          id: "s1",
          host: "192.0.2.10",
          username: "ops",
          password: "x",
        },
        serviceType: "docker",
        serviceName: "acme-db",
        dbType: "postgres",
        dbName: "acme",
        dbBackupPath: "/backups",
        dbKind: null,
      },
    ],
  }),
}));

const jobs = vi.hoisted(() => ({ enqueue: vi.fn(), guardedRun: vi.fn() }));
vi.mock("@/lib/queue", () => ({ enqueue: jobs.enqueue }));
vi.mock("@/lib/run-progress", () => ({ createRun: vi.fn() }));
vi.mock("@/lib/teardown/guard", () => ({
  createRunUnlessTearingDown: jobs.guardedRun,
}));

const ssh = vi.hoisted(() => ({ executeRemoteCommand: vi.fn() }));
vi.mock("@/lib/ssh", () => ssh);

const metadata = vi.hoisted(() => ({
  listBackupRecords: vi.fn(),
  recordedDatabaseNames: vi.fn(async () => []),
  setBackupNote: vi.fn(),
}));
vi.mock("@/lib/backups/metadata", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backups/metadata")>()),
  ...metadata,
}));

const { getBackupList, createDatabaseBackup, setBackupNote } = await import(
  "@/server/services/backups"
);

const session = {
  user: { id: USER_ID, role: "engineer" },
  session: { signInMethod: "passkey" },
};

beforeEach(() => {
  vi.clearAllMocks();
  authz.requireProjectPermission.mockResolvedValue({ session });
  authz.requireAnyProjectPermission.mockResolvedValue({ session });
  scopeGuard.requireProjectPermissionIn.mockResolvedValue({
    role: "engineer",
    projectId: "p",
  });
  jobs.guardedRun.mockResolvedValue("run-1");
  ssh.executeRemoteCommand.mockResolvedValue(
    `${FILE}\t1024\t1764550000\n${OTHER}\t2048\t1764636400`
  );
});

describe("getBackupList join", () => {
  it("marks files with a stored row and leaves the others unrecorded", async () => {
    metadata.listBackupRecords.mockResolvedValue([
      {
        fileName: FILE,
        note: "before the ACME migration",
        databaseName: "acme",
        runDescription: null,
        createdBy: { id: USER_ID, name: "QA One", image: null },
      },
    ]);
    const result = await getBackupList(ENV_ID);
    if (!result.success) throw new Error(result.error);
    const byName = Object.fromEntries(result.data.map((b) => [b.name, b]));
    expect(byName[FILE]).toMatchObject({
      note: "before the ACME migration",
      createdBy: { name: "QA One" },
      recorded: true,
      database: "acme",
      source: "user",
    });
    expect(byName[OTHER]).toMatchObject({
      note: null,
      createdBy: null,
      recorded: false,
    });
  });

  it("still lists the files when the metadata lookup fails", async () => {
    metadata.listBackupRecords.mockRejectedValue(new Error("db down"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await getBackupList(ENV_ID);
    expect(result.success && result.data).toHaveLength(2);
    error.mockRestore();
  });
});

describe("setBackupNote", () => {
  it("requires database:backup and stores the note for the caller", async () => {
    await setBackupNote(ENV_ID, FILE, "keep until sign-off");
    expect(scopeGuard.requireProjectPermissionIn).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID }),
      { environmentId: ENV_ID },
      { database: ["backup"] }
    );
    expect(metadata.setBackupNote).toHaveBeenCalledWith(
      ENV_ID,
      FILE,
      "keep until sign-off",
      { id: USER_ID }
    );
  });

  it("stores nothing when the permission check refuses", async () => {
    scopeGuard.requireProjectPermissionIn.mockRejectedValue(
      new Error("Forbidden")
    );
    await expect(setBackupNote(ENV_ID, FILE, "x")).rejects.toThrow("Forbidden");
    expect(metadata.setBackupNote).not.toHaveBeenCalled();
  });

  it("stores a note for a listed file that has no row yet", async () => {
    metadata.listBackupRecords.mockResolvedValue([]);
    await setBackupNote(ENV_ID, OTHER, "first note");
    expect(metadata.setBackupNote).toHaveBeenCalledWith(
      ENV_ID,
      OTHER,
      "first note",
      { id: USER_ID }
    );
  });

  it("refuses a file that is not in the backup folder and stores nothing", async () => {
    await expect(
      setBackupNote(ENV_ID, "ghost_2026-12-09T01-00-00-000Z.sql.gz", "x")
    ).rejects.toMatchObject({ status: 404, code: "backupNotFound" });
    expect(metadata.setBackupNote).not.toHaveBeenCalled();
  });

  it("rejects a bad file name and an over-long note", async () => {
    await expect(setBackupNote(ENV_ID, "../etc/passwd", "x")).rejects.toThrow();
    await expect(
      setBackupNote(ENV_ID, FILE, "x".repeat(2001))
    ).rejects.toThrow();
    expect(metadata.setBackupNote).not.toHaveBeenCalled();
  });
});

describe("create-database-backup note", () => {
  it("forwards the note to the job", async () => {
    await createDatabaseBackup(ENV_ID, { note: "pre-release" });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      "db/backup.requested",
      expect.objectContaining({ note: "pre-release" })
    );
  });

  it("rejects an over-long note before queuing", async () => {
    await expect(
      createDatabaseBackup(ENV_ID, { note: "x".repeat(2001) })
    ).rejects.toThrow();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });
});
