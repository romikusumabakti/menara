import { getTableName, type Table } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Activity rows for the instance backup, restore and update actions. A
// restore may replace the database, so the restore rows are written BEFORE
// the request file. No row carries the SECRETS_KEY or the typed confirmation.

const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const BACKUP_ID = "0197f3a0-1b2c-7def-8000-0123456789b1";
const KEY = Buffer.alloc(32, 7).toString("base64");
process.env.SECRETS_KEY = KEY;
process.env.COMPOSE_PROJECT_NAME = "acme-menara";

const state = vi.hoisted(() => ({
  recorded: [] as Record<string, unknown>[],
  ops: [] as string[],
  results: {} as Record<string, unknown[]>,
  fingerprint: "",
  status: null as unknown,
  available: null as null | {
    version: string;
    notesUrl: string;
    minFrom: string;
  },
}));

vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.ops.push(`activity:${String(input.action)}`);
    state.recorded.push(input);
  },
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireOrgPermission: async () => ({
    user: { id: USER_ID, role: "admin" },
    session: { signInMethod: "passkey" },
  }),
}));
// The settings, backup and acknowledge cores take the session's scope.
vi.mock("@/lib/access-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/access-scope")>()),
  accessScopeFromSession: async () => ({
    userId: USER_ID,
    orgRole: "admin",
    projectRoles: {},
    seesAllProjects: true,
    strongSignIn: true,
  }),
}));
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  scheduleInstanceBackup: async () => {},
  enqueue: async () => {},
}));
vi.mock("@/lib/instance-backup/archive", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isBackupRunning: async () => false,
}));
vi.mock("@/lib/instance-backup/restore", () => ({
  openBackupSource: async () => ({ readManifest: async () => "{}" }),
}));
vi.mock("@/lib/instance-backup/manifest", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  parseManifest: () => ({
    version: "1.1.0",
    secretsKeyFingerprint: state.fingerprint,
  }),
}));
vi.mock("@/lib/updates/files", () => ({
  updaterInstalled: async () => true,
  hasPendingRequest: async () => false,
  readUpdateStatus: async () => state.status,
  writeUpdateRequest: async (_dir: string, request: { action: string }) => {
    state.ops.push(`request:${request.action}`);
  },
}));
vi.mock("@/lib/updates/releases", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  checkForUpdate: async () => ({
    available: state.available,
    error: null,
    checkedAt: null,
  }),
}));
vi.mock("@/lib/version", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  MENARA_VERSION: "1.1.0",
}));

// Chain fake: awaiting resolves to results["<op>:<table>"].
vi.mock("@/lib/db", async () => {
  const { getTableName: name } = await import("drizzle-orm");
  function chain(op: string, table?: Table): unknown {
    let current = table;
    const proxy: unknown = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === "then") {
            const key = `${op}:${current ? name(current) : "?"}`;
            const value = state.results[key] ?? [];
            return (resolve: (v: unknown) => unknown) => resolve(value);
          }
          return (...args: unknown[]) => {
            if (prop === "from") current = args[0] as Table;
            return proxy;
          };
        },
      }
    );
    return proxy;
  }
  return {
    db: {
      select: () => chain("select"),
      update: (table: Table) => chain("update", table),
    },
  };
});

const { instanceBackups, instanceSettings } = await import("@/lib/db/schema");
const { secretsKeyFingerprint } = await import(
  "@/lib/instance-backup/manifest"
);
const backups = await import("@/server/services/instance-backups");
const updates = await import("@/server/services/instance-updates");

const T = {
  settings: getTableName(instanceSettings),
  backups: getTableName(instanceBackups),
};

const settingsRow = {
  id: 1,
  backupTime: "02:30",
  backupKeepDaily: 14,
  backupKeepWeekly: 8,
  updateChannel: "stable",
  autoUpdate: false,
  autoUpdateWindow: "03:00",
};

beforeEach(() => {
  state.recorded = [];
  state.ops = [];
  state.results = { [`select:${T.settings}`]: [settingsRow] };
  state.fingerprint = secretsKeyFingerprint(KEY);
  state.status = null;
  state.available = null;
});

describe("instance backup activity", () => {
  it("saveInstanceBackupSettings records before -> after", async () => {
    await backups.saveInstanceBackupSettings({
      time: "04:00",
      keepDaily: 14,
      keepWeekly: 12,
    });
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "instance.backupSettingsSaved",
        entityType: "instance",
        data: {
          changed: "time,keepWeekly",
          timeFrom: "02:30",
          timeTo: "04:00",
          keepWeeklyFrom: "8",
          keepWeeklyTo: "12",
        },
      },
    ]);
  });

  it("saveInstanceBackupSettings records nothing when nothing changed", async () => {
    await backups.saveInstanceBackupSettings({
      time: "02:30",
      keepDaily: 14,
      keepWeekly: 8,
    });
    expect(state.recorded).toEqual([]);
  });

  it("requestInstanceBackup records a manual trigger", async () => {
    await backups.requestInstanceBackup();
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "instance.backupRequested",
        entityType: "instance",
        data: { trigger: "manual" },
      },
    ]);
  });

  it("acknowledgeInstanceBackup records the backup id, date and error", async () => {
    state.results[`update:${T.backups}`] = [
      {
        id: BACKUP_ID,
        startedAt: new Date("2026-11-09T19:30:00Z"),
        errorCode: "uploadFailed",
      },
    ];
    await backups.acknowledgeInstanceBackup(BACKUP_ID);
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "instance.backupAcknowledged",
        entityType: "instanceBackup",
        entityId: BACKUP_ID,
        data: {
          backupDate: "2026-11-09T19:30:00.000Z",
          errorCode: "uploadFailed",
        },
      },
    ]);
  });

  it("acknowledgeInstanceBackup records nothing when already acknowledged", async () => {
    state.results[`select:${T.backups}`] = [{ id: BACKUP_ID }];
    await backups.acknowledgeInstanceBackup(BACKUP_ID);
    expect(state.recorded).toEqual([]);
  });

  it("requestInstanceRestore records before the request file, without the confirmation", async () => {
    state.results[`select:${T.backups}`] = [
      {
        status: "succeeded",
        location: "s3",
        objectKey:
          "menara-backups/acme-menara/2026-11-09T193000.000Z-abc123-1.1.0/",
        startedAt: new Date("2026-11-09T19:30:00Z"),
      },
    ];
    await backups.requestInstanceRestore(BACKUP_ID, "acme-menara");
    expect(state.ops).toEqual([
      "activity:instance.restoreRequested",
      "request:restore",
    ]);
    expect(state.recorded[0]).toMatchObject({
      actorId: USER_ID,
      action: "instance.restoreRequested",
      entityType: "instanceBackup",
      entityId: BACKUP_ID,
      data: {
        backupDate: "2026-11-09T19:30:00.000Z",
        location: "s3",
        version: "1.1.0",
      },
    });
    expect(JSON.stringify(state.recorded)).not.toContain('acme-menara"');
    expect(JSON.stringify(state.recorded)).not.toContain(KEY);
  });

  it("a refused restore records nothing", async () => {
    state.results[`select:${T.backups}`] = [
      {
        status: "succeeded",
        location: "s3",
        objectKey: "menara-backups/acme-menara/x/",
        startedAt: new Date(),
      },
    ];
    await expect(
      backups.requestInstanceRestore(BACKUP_ID, "wrong")
    ).rejects.toBeDefined();
    expect(state.recorded).toEqual([]);
  });

  it("verifySecretsKey records nothing and never logs the key", async () => {
    await backups.verifySecretsKey(KEY);
    expect(state.recorded).toEqual([]);
  });
});

describe("instance update activity", () => {
  it("saveInstanceUpdateSettings records before -> after", async () => {
    await updates.saveInstanceUpdateSettings({
      channel: "beta",
      autoUpdate: true,
      window: "03:00",
    });
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "instance.updateSettingsSaved",
        entityType: "instance",
        data: {
          changed: "channel,autoUpdate",
          channelFrom: "stable",
          channelTo: "beta",
          autoUpdateFrom: "false",
          autoUpdateTo: "true",
        },
      },
    ]);
  });

  it("applyInstanceUpdate records from -> to before the request file", async () => {
    state.available = {
      version: "1.2.0",
      notesUrl: "https://example.com/notes",
      minFrom: "1.0.0",
    };
    await updates.applyInstanceUpdate("1.2.0");
    expect(state.ops).toEqual([
      "activity:instance.updateApplied",
      "request:update",
    ]);
    expect(state.recorded[0]).toMatchObject({
      actorId: USER_ID,
      action: "instance.updateApplied",
      entityType: "instance",
      data: { from: "1.1.0", to: "1.2.0" },
    });
  });

  it("restoreSafetyBackup records the safety backup before the request file", async () => {
    state.status = {
      state: "failed",
      code: "restoreFailed",
      safetyBackup: {
        id: null,
        location: "local",
        objectKey: "2026-11-10T010000.000Z-def456-1.1.0",
      },
    };
    await updates.restoreSafetyBackup("acme-menara");
    expect(state.ops).toEqual([
      "activity:instance.safetyRestoreRequested",
      "request:restore",
    ]);
    expect(state.recorded[0]).toMatchObject({
      actorId: USER_ID,
      action: "instance.safetyRestoreRequested",
      entityType: "instance",
      data: {
        location: "local",
        safetyBackup: "2026-11-10T010000.000Z-def456-1.1.0",
        version: "1.1.0",
      },
    });
    expect(JSON.stringify(state.recorded)).not.toContain(KEY);
  });
});
