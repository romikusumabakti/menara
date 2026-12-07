import { beforeEach, describe, expect, it, vi } from "vitest";

// Safety dumps live in the backup folder but belong to the previous-copy
// bookkeeping: the backup list hides the ones it records (an unrecorded file
// with the same shape may be someone's own and keeps showing), and a plain
// backup delete refuses them.

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const BACKUP = "acme_2026-12-01T01-00-00-000Z.sql.gz";
const SAFETY = "acme_previous_20261205102030.sql.gz";
const LOOKALIKE = "acme_previous_20261101000000.sql.gz";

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
const env = vi.hoisted(() => ({
  dbKind: null as string | null,
  dbBackupPath: "/backups",
}));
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
        dbType: "mysql",
        dbName: "acme",
        dbBackupPath: env.dbBackupPath,
        dbKind: env.dbKind,
        dbRole: env.dbKind === "shared" ? "acme" : null,
        databaseHostId: null,
      },
    ],
  }),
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
vi.mock("@/lib/backups/metadata", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backups/metadata")>()),
  listBackupRecords: vi.fn(async () => []),
  deleteBackupRecords: vi.fn(async () => {}),
}));
const copies = vi.hoisted(() => ({ recordedDumpCopiesOnServer: vi.fn() }));
vi.mock("@/lib/db-restore/copies", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db-restore/copies")>()),
  ...copies,
}));

const { getBackupList, deleteBackups } = await import(
  "@/server/services/backups"
);

const session = {
  user: { id: USER_ID, role: "engineer" },
  session: { signInMethod: "passkey" },
};
const listing = (names: string[]) =>
  names.map((n, i) => `${n}\t${1024 * (i + 1)}\t${1764550000 + i}`).join("\n");

beforeEach(() => {
  vi.clearAllMocks();
  authz.requireProjectPermission.mockResolvedValue({ session });
  authz.requireAnyProjectPermission.mockResolvedValue({ session });
  jobs.pendingJobData.mockResolvedValue([]);
  env.dbKind = null;
  env.dbBackupPath = "/backups";
  copies.recordedDumpCopiesOnServer.mockResolvedValue([
    { copyName: SAFETY, copyFolder: "/backups" },
  ]);
  ssh.executeRemoteCommand.mockImplementation(
    async (_t: unknown, cmd: string) =>
      listing(
        cmd.includes("rm -f --")
          ? [BACKUP, SAFETY]
          : [BACKUP, SAFETY, LOOKALIKE]
      )
  );
});

describe("getBackupList and safety dumps", () => {
  it("hides the safety dumps the bookkeeping records for this location", async () => {
    const result = await getBackupList(ENV_ID);
    if (!result.success) throw new Error(result.error);
    expect(result.data.map((b) => b.name).sort()).toEqual(
      [BACKUP, LOOKALIKE].sort()
    );
    expect(copies.recordedDumpCopiesOnServer).toHaveBeenCalledWith("s1");
  });

  it("hides a recorded file only in the folder it was written to", async () => {
    copies.recordedDumpCopiesOnServer.mockResolvedValue([
      { copyName: SAFETY, copyFolder: "/a" },
    ]);
    const result = await getBackupList(ENV_ID);
    if (!result.success) throw new Error(result.error);
    expect(result.data.map((b) => b.name)).toContain(SAFETY);
  });

  it("matches the folder without its trailing slash", async () => {
    env.dbBackupPath = "/backups/";
    const result = await getBackupList(ENV_ID);
    if (!result.success) throw new Error(result.error);
    expect(result.data.map((b) => b.name)).not.toContain(SAFETY);
  });

  it("shows every file when the bookkeeping cannot be read", async () => {
    copies.recordedDumpCopiesOnServer.mockRejectedValue(new Error("db down"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await getBackupList(ENV_ID);
    expect(result.success && result.data).toHaveLength(3);
    error.mockRestore();
  });
});

describe("a safety dump in a folder two locations share", () => {
  // Another database location on the same server (another service, or a
  // binding of another host) writes to the same folder and recorded SAFETY:
  // this location must see it as recorded too.
  beforeEach(() => {
    copies.recordedDumpCopiesOnServer.mockResolvedValue([
      { copyName: SAFETY, copyFolder: "/backups/" },
    ]);
  });

  it("is hidden from this location's backup list", async () => {
    const result = await getBackupList(ENV_ID);
    if (!result.success) throw new Error(result.error);
    expect(result.data.map((b) => b.name)).not.toContain(SAFETY);
    expect(copies.recordedDumpCopiesOnServer).toHaveBeenCalledWith("s1");
  });

  it("cannot be deleted from this location (previousCopyUseDelete)", async () => {
    await expect(deleteBackups(ENV_ID, [SAFETY])).rejects.toMatchObject({
      status: 409,
      code: "previousCopyUseDelete",
      params: { file: SAFETY },
    });
    const rm = ssh.executeRemoteCommand.mock.calls.filter(([, c]) =>
      String(c).includes("rm -f --")
    );
    expect(rm).toHaveLength(0);
  });
});

describe("deleteBackups and safety dumps", () => {
  it("refuses a recorded safety dump with previousCopyUseDelete, removing nothing", async () => {
    await expect(deleteBackups(ENV_ID, [BACKUP, SAFETY])).rejects.toMatchObject(
      {
        status: 409,
        code: "previousCopyUseDelete",
        params: { file: SAFETY },
      }
    );
    const rm = ssh.executeRemoteCommand.mock.calls.filter(([, c]) =>
      String(c).includes("rm -f --")
    );
    expect(rm).toHaveLength(0);
  });

  it("deletes an unrecorded file shaped like a safety dump", async () => {
    await expect(deleteBackups(ENV_ID, [LOOKALIKE])).resolves.toEqual({
      deleted: [LOOKALIKE],
      failed: [],
    });
  });

  it("deletes a file recorded for another folder", async () => {
    copies.recordedDumpCopiesOnServer.mockResolvedValue([
      { copyName: SAFETY, copyFolder: "/a" },
    ]);
    await expect(deleteBackups(ENV_ID, [SAFETY])).resolves.toEqual({
      deleted: [],
      failed: [SAFETY],
    });
    const rm = ssh.executeRemoteCommand.mock.calls.filter(([, c]) =>
      String(c).includes("rm -f --")
    );
    expect(rm).toHaveLength(1);
  });

  it("refuses a recorded file for a shared binding without a host too: the folder decides", async () => {
    env.dbKind = "shared";
    await expect(deleteBackups(ENV_ID, [SAFETY])).rejects.toMatchObject({
      status: 409,
      code: "previousCopyUseDelete",
    });
  });

  it("refuses when the bookkeeping cannot be read", async () => {
    copies.recordedDumpCopiesOnServer.mockRejectedValue(new Error("db down"));
    await expect(deleteBackups(ENV_ID, [LOOKALIKE])).rejects.toThrow();
    const rm = ssh.executeRemoteCommand.mock.calls.filter(([, c]) =>
      String(c).includes("rm -f --")
    );
    expect(rm).toHaveLength(0);
  });
});
