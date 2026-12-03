import { beforeEach, describe, expect, it, vi } from "vitest";

// Deleting backups: every name is validated (schema, confinement, present in
// the folder) and checked against pending restores before one rm runs, in the
// same context as the listing; only removed files lose their row.

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const OTHER_ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e2";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const FILE = "acme_2026-12-01T01-00-00-000Z.sql.gz";
const OTHER = "acme_2026-12-02T01-00-00-000Z.sql.gz";
const SHARED_OTHER = "beta_2026-12-02T01-00-00-000Z.sql.gz";

const authz = vi.hoisted(() => ({
  requireProjectPermission: vi.fn(),
  requireAnyProjectPermission: vi.fn(),
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  ...authz,
}));
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));
vi.mock("@/lib/db", () => ({ db: {} }));
const activity = vi.hoisted(() => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/activity", () => activity);

type Db = {
  dbType: string;
  serverId: string;
  serviceType: string;
  serviceName: string;
  dbBackupPath: string;
  dbKind: string | null;
};
function environment(id: string, name: string, db: Partial<Db> = {}) {
  return {
    id,
    name,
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
        ...db,
      },
    ],
  };
}
const envs = vi.hoisted(() => ({
  byId: new Map<string, unknown>(),
}));
vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: async (id: string) => envs.byId.get(id) ?? null,
}));

const jobs = vi.hoisted(() => ({
  enqueue: vi.fn(),
  pendingJobData: vi.fn(),
}));
vi.mock("@/lib/queue", () => jobs);
vi.mock("@/lib/run-progress", () => ({ createRun: vi.fn() }));
vi.mock("@/lib/teardown/guard", () => ({
  createRunUnlessTearingDown: vi.fn(),
}));

const ssh = vi.hoisted(() => ({ executeRemoteCommand: vi.fn() }));
vi.mock("@/lib/ssh", () => ssh);

const metadata = vi.hoisted(() => ({
  listBackupRecords: vi.fn(),
  deleteBackupRecords: vi.fn(),
}));
vi.mock("@/lib/backups/metadata", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backups/metadata")>()),
  ...metadata,
}));

const { deleteBackups } = await import("@/server/services/backups");

const session = {
  user: { id: USER_ID, role: "engineer" },
  session: { signInMethod: "passkey" },
};

const listing = (names: string[]) =>
  names.map((n, i) => `${n}\t${1024 * (i + 1)}\t1764550000`).join("\n");

// The probe answers with the folder; the delete answers with what is left.
function folder(before: string[], after: string[]) {
  ssh.executeRemoteCommand.mockImplementation(
    async (_target: unknown, cmd: string) =>
      listing(cmd.includes("rm -f --") ? after : before)
  );
}

const rmCalls = () =>
  ssh.executeRemoteCommand.mock.calls.filter(([, cmd]) =>
    String(cmd).includes("rm ")
  );

beforeEach(() => {
  vi.clearAllMocks();
  envs.byId.clear();
  envs.byId.set(ENV_ID, environment(ENV_ID, "sandbox"));
  authz.requireProjectPermission.mockResolvedValue({ session });
  jobs.pendingJobData.mockResolvedValue([]);
  folder([FILE, OTHER], [OTHER]);
});

describe("deleteBackups", () => {
  it("requires database:backup on the environment", async () => {
    await deleteBackups(ENV_ID, [FILE]);
    expect(authz.requireProjectPermission).toHaveBeenCalledWith(
      { environmentId: ENV_ID },
      { database: ["backup"] }
    );
  });

  it("runs nothing when the permission check refuses", async () => {
    authz.requireProjectPermission.mockRejectedValue(new Error("Forbidden"));
    await expect(deleteBackups(ENV_ID, [FILE])).rejects.toThrow("Forbidden");
    expect(ssh.executeRemoteCommand).not.toHaveBeenCalled();
  });

  it.each([
    ["traversal", "../etc/passwd.sql"],
    ["a path", "/backups/acme.sql"],
    ["a sub-folder", "sub/acme.sql"],
    ["a glob", "*.sql"],
    ["a non-backup extension", "acme.txt"],
    ["an empty name", ""],
  ])("refuses %s and runs nothing", async (_label, bad) => {
    await expect(deleteBackups(ENV_ID, [FILE, bad])).rejects.toMatchObject({
      status: 400,
      code: "invalidBackupFilename",
    });
    expect(ssh.executeRemoteCommand).not.toHaveBeenCalled();
    expect(metadata.deleteBackupRecords).not.toHaveBeenCalled();
  });

  it("refuses an empty request and more than 200 names", async () => {
    await expect(deleteBackups(ENV_ID, [])).rejects.toMatchObject({
      status: 400,
      code: "noBackupsSelected",
    });
    const many = Array.from(
      { length: 201 },
      (_, i) => `acme_${String(i).padStart(3, "0")}.sql`
    );
    await expect(deleteBackups(ENV_ID, many)).rejects.toMatchObject({
      status: 400,
      code: "tooManyBackups",
    });
    expect(ssh.executeRemoteCommand).not.toHaveBeenCalled();
  });

  it("refuses a name that is not in the folder and removes nothing", async () => {
    await expect(
      deleteBackups(ENV_ID, [FILE, "ghost_2026-12-09T01-00-00-000Z.sql.gz"])
    ).rejects.toMatchObject({ status: 404, code: "backupNotFound" });
    expect(rmCalls()).toHaveLength(0);
    expect(metadata.deleteBackupRecords).not.toHaveBeenCalled();
  });

  it("refuses another environment's file on a shared host for a confined caller", async () => {
    envs.byId.set(
      ENV_ID,
      environment(ENV_ID, "sandbox", { dbKind: "shared", dbBackupPath: "/b" })
    );
    folder([FILE, SHARED_OTHER], [SHARED_OTHER]);
    await expect(
      deleteBackups(ENV_ID, [FILE, SHARED_OTHER])
    ).rejects.toMatchObject({ status: 403 });
    expect(ssh.executeRemoteCommand).not.toHaveBeenCalled();
  });

  it("refuses a file a waiting restore of this environment reads", async () => {
    jobs.pendingJobData.mockResolvedValue([
      { environmentId: ENV_ID, filename: FILE, runId: "r1" },
    ]);
    await expect(deleteBackups(ENV_ID, [OTHER, FILE])).rejects.toMatchObject({
      status: 409,
      code: "backupInUse",
    });
    expect(jobs.pendingJobData).toHaveBeenCalledWith("db/restore.requested");
    expect(rmCalls()).toHaveLength(0);
    expect(metadata.deleteBackupRecords).not.toHaveBeenCalled();
  });

  it("refuses a file another environment is restoring from this one", async () => {
    envs.byId.set(
      OTHER_ENV_ID,
      environment(OTHER_ENV_ID, "staging", {
        serverId: "s2",
        dbBackupPath: "/other",
      })
    );
    jobs.pendingJobData.mockResolvedValue([
      {
        environmentId: OTHER_ENV_ID,
        sourceEnvironmentId: ENV_ID,
        filename: FILE,
        runId: "r1",
      },
    ]);
    await expect(deleteBackups(ENV_ID, [FILE])).rejects.toMatchObject({
      status: 409,
      code: "backupInUse",
    });
    expect(rmCalls()).toHaveLength(0);
  });

  it("refuses a file a restore in another environment reads from the same shared folder", async () => {
    envs.byId.set(OTHER_ENV_ID, environment(OTHER_ENV_ID, "staging"));
    jobs.pendingJobData.mockResolvedValue([
      { environmentId: OTHER_ENV_ID, filename: FILE, runId: "r1" },
    ]);
    await expect(deleteBackups(ENV_ID, [FILE])).rejects.toMatchObject({
      status: 409,
      code: "backupInUse",
    });
    expect(rmCalls()).toHaveLength(0);
  });

  it("ignores restores of other files and of other folders", async () => {
    envs.byId.set(
      OTHER_ENV_ID,
      environment(OTHER_ENV_ID, "staging", {
        serverId: "s2",
        dbBackupPath: "/other",
      })
    );
    jobs.pendingJobData.mockResolvedValue([
      { environmentId: ENV_ID, filename: OTHER, runId: "r1" },
      { environmentId: OTHER_ENV_ID, filename: FILE, runId: "r2" },
    ]);
    await expect(deleteBackups(ENV_ID, [FILE])).resolves.toEqual({
      deleted: [FILE],
      failed: [],
    });
  });

  it("runs one rm inside the container that quotes each path under the backup folder", async () => {
    await deleteBackups(ENV_ID, [FILE]);
    const calls = rmCalls();
    expect(calls).toHaveLength(1);
    const cmd = String(calls[0]?.[1]);
    // Same context as the listing: inside the container.
    expect(cmd.startsWith("docker exec 'acme-db' bash -c ")).toBe(true);
    // The folder is quoted into a variable once, each name on its own, and
    // the whole inner script once more for bash -c ('…' → '\''…'\'').
    expect(cmd).toContain(
      `d='\\''/backups'\\''; rm -f -- "$d"/'\\''${FILE}'\\'';`
    );
    expect(cmd).not.toMatch(/\brm\b[^;]*-r/);
    expect(cmd).not.toContain("*.");
  });

  it("runs the rm as the database OS user on a systemd host", async () => {
    envs.byId.set(
      ENV_ID,
      environment(ENV_ID, "sandbox", {
        serviceType: "systemd",
        serviceName: "postgresql",
      })
    );
    await deleteBackups(ENV_ID, [FILE]);
    const cmd = String(rmCalls()[0]?.[1]);
    expect(cmd).toContain("postgres");
    expect(cmd).toMatch(/sudo|runuser/);
    expect(cmd).toContain("/backups");
    expect(cmd).toContain(`rm -f -- "$d"/'\\''${FILE}'\\''`);
  });

  it("removes the rows of the deleted files and records one activity row", async () => {
    folder([FILE, OTHER], []);
    const result = await deleteBackups(ENV_ID, [FILE, OTHER, FILE]);
    expect(result).toEqual({ deleted: [FILE, OTHER], failed: [] });
    expect(rmCalls()).toHaveLength(1);
    expect(metadata.deleteBackupRecords).toHaveBeenCalledWith(ENV_ID, [
      FILE,
      OTHER,
    ]);
    expect(activity.recordActivity).toHaveBeenCalledTimes(1);
    expect(activity.recordActivity).toHaveBeenCalledWith({
      actorId: USER_ID,
      action: "database.backupDeleted",
      entityType: "environment",
      entityId: ENV_ID,
      data: {
        environment: "sandbox",
        database: "acme",
        files: `${FILE}, ${OTHER}`,
        count: 2,
      },
    });
  });

  it("keeps the rows of files that are still there and reports them", async () => {
    folder([FILE, OTHER], [OTHER]);
    const result = await deleteBackups(ENV_ID, [FILE, OTHER]);
    expect(result).toEqual({ deleted: [FILE], failed: [OTHER] });
    expect(metadata.deleteBackupRecords).toHaveBeenCalledWith(ENV_ID, [FILE]);
    expect(activity.recordActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ files: FILE, count: 1 }),
      })
    );
  });

  it("lists at most 20 names in the activity row and omits a mixed database", async () => {
    const names = Array.from(
      { length: 25 },
      (_, i) =>
        `${i % 2 ? "acme" : "beta"}_2026-11-${String(i + 1).padStart(2, "0")}T00-00-00-000Z.sql`
    );
    folder(names, []);
    await deleteBackups(ENV_ID, names);
    const data = activity.recordActivity.mock.calls[0]?.[0].data;
    expect(data.count).toBe(25);
    expect(data.files.split(", ")).toHaveLength(20);
    expect(data).not.toHaveProperty("database");
  });

  it("records nothing and keeps the rows when the delete command fails", async () => {
    ssh.executeRemoteCommand.mockImplementation(
      async (_target: unknown, cmd: string) => {
        if (cmd.includes("rm -f --")) throw new Error("ssh down");
        return listing([FILE]);
      }
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(deleteBackups(ENV_ID, [FILE])).rejects.toMatchObject({
      status: 502,
      code: "backupDeleteFailed",
    });
    expect(metadata.deleteBackupRecords).not.toHaveBeenCalled();
    expect(activity.recordActivity).not.toHaveBeenCalled();
    error.mockRestore();
  });
  it.each([
    ["the root", "/"],
    ["the root with slashes", "//"],
    ["a relative path", "backups"],
    ["a parent segment", "/a/../b"],
    ["a trailing parent segment", "/a/.."],
  ])("refuses a backup folder that is %s before any SSH", async (_l, path) => {
    envs.byId.set(
      ENV_ID,
      environment(ENV_ID, "sandbox", { dbBackupPath: path })
    );
    await expect(deleteBackups(ENV_ID, [FILE])).rejects.toMatchObject({
      status: 400,
      code: "unsafeBackupFolder",
    });
    expect(ssh.executeRemoteCommand).not.toHaveBeenCalled();
  });

  it("accepts a folder with a trailing slash", async () => {
    envs.byId.set(
      ENV_ID,
      environment(ENV_ID, "sandbox", { dbBackupPath: "/backups/" })
    );
    await expect(deleteBackups(ENV_ID, [FILE])).resolves.toEqual({
      deleted: [FILE],
      failed: [],
    });
  });

  describe("a SQL Server backup still being written", () => {
    // BACKUP DATABASE writes straight to its final `<db>_<timestamp>.bak`
    // name, chosen when the job starts.
    const BAK = "acme_2026-12-04T01-00-00-000Z.bak";
    const OLD_BAK = "acme_2026-12-01T01-00-00-000Z.bak";
    const OTHER_DB_BAK = "beta_2026-12-04T01-00-00-000Z.bak";
    const pending = (backups: unknown[]) =>
      jobs.pendingJobData.mockImplementation(async (name: string) =>
        name === "db/backup.requested" ? backups : []
      );
    beforeEach(() => {
      envs.byId.set(
        ENV_ID,
        environment(ENV_ID, "sandbox", {
          dbType: "mssql",
          serviceName: "acme-mssql",
          dbBackupPath: "/var/opt/mssql/backups",
        })
      );
      folder([BAK, OLD_BAK, OTHER_DB_BAK], []);
    });

    it("refuses every .bak of the database a pending backup of this folder writes", async () => {
      pending([{ environmentId: ENV_ID, runId: "r1" }]);
      await expect(deleteBackups(ENV_ID, [BAK, OLD_BAK])).rejects.toMatchObject(
        {
          status: 409,
          code: "backupInUse",
          params: { files: `${BAK}, ${OLD_BAK}`, count: 2 },
        }
      );
      expect(jobs.pendingJobData).toHaveBeenCalledWith("db/backup.requested");
      expect(rmCalls()).toHaveLength(0);
    });

    it("uses the backup's explicit database, and also refuses through a shared folder", async () => {
      envs.byId.set(
        OTHER_ENV_ID,
        environment(OTHER_ENV_ID, "staging", {
          dbType: "mssql",
          serviceName: "acme-mssql",
          dbBackupPath: "/var/opt/mssql/backups/",
        })
      );
      pending([{ environmentId: OTHER_ENV_ID, database: "beta", runId: "r1" }]);
      await expect(deleteBackups(ENV_ID, [OTHER_DB_BAK])).rejects.toMatchObject(
        { status: 409, code: "backupInUse" }
      );
      await expect(deleteBackups(ENV_ID, [BAK])).resolves.toMatchObject({
        deleted: [BAK],
      });
    });

    it("ignores a backup writing to another server's folder", async () => {
      envs.byId.set(
        OTHER_ENV_ID,
        environment(OTHER_ENV_ID, "staging", {
          serverId: "s2",
          dbType: "mssql",
          serviceName: "acme-mssql",
          dbBackupPath: "/var/opt/mssql/backups",
        })
      );
      pending([{ environmentId: OTHER_ENV_ID, runId: "r1" }]);
      await expect(deleteBackups(ENV_ID, [BAK])).resolves.toMatchObject({
        deleted: [BAK],
      });
    });
  });

  it("treats a folder spelled with a trailing slash as the same folder", async () => {
    envs.byId.set(
      OTHER_ENV_ID,
      environment(OTHER_ENV_ID, "staging", { dbBackupPath: "/backups/" })
    );
    jobs.pendingJobData.mockResolvedValue([
      { environmentId: OTHER_ENV_ID, filename: FILE, runId: "r1" },
    ]);
    await expect(deleteBackups(ENV_ID, [FILE])).rejects.toMatchObject({
      status: 409,
      code: "backupInUse",
    });
    expect(rmCalls()).toHaveLength(0);
  });

  it("still records the activity when removing the rows fails", async () => {
    metadata.deleteBackupRecords.mockRejectedValue(new Error("db down"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(deleteBackups(ENV_ID, [FILE])).resolves.toEqual({
      deleted: [FILE],
      failed: [],
    });
    expect(activity.recordActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "database.backupDeleted",
        data: expect.objectContaining({ files: FILE, count: 1 }),
      })
    );
    error.mockRestore();
  });
});
