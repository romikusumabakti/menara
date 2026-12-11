import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type {
  ActionContext,
  ActionDefinition,
  EnvironmentKind,
} from "@/lib/actions/types";
import { REDACTED_LINE } from "@/lib/assistant/secret-filter";
import type { ProjectRole } from "@/lib/permissions";

// The Databases area for agents (batch 12a Task 9): the scope-taking cores
// behind list/drop/rename/restore, backup deletes and the previous-copy
// actions enforce the same permission as the UI (role × action), the
// actions classify per the approval rule (irreversible: drop, an
// overwriting restore, backup and previous-copy deletes, undo), every
// summary names the database and the environment, and an agent call acts
// on the environment the runner checked and records its via. The SSH
// probes, the queue and the bookkeeping are stand-ins; the session routes
// keep their own suites (backup-delete-service, previous-copies-service, …).

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const PROJECT_ID = "0197f3a0-1b2c-7def-8000-0123456789f1";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const RUN_ID = "0197f3a0-1b2c-7def-8000-0123456789c1";
const FILE = "acme_2026-12-01T01-00-00-000Z.sql.gz";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};

type CopyRow = {
  id: string;
  database: string;
  mechanism: "swap" | "dump";
  copyName: string;
  copyFolder: string | null;
  createdAt: Date;
  sizeBytes: number | null;
  sourceBackup: string | null;
  restoredBy: string | null;
};

const state = vi.hoisted(() => ({
  kind: "dev" as string | null,
  /** The databases the server lists (name → bytes). */
  databases: new Map<string, number>(),
  copy: null as CopyRow | null,
  activity: [] as Record<string, unknown>[],
  commands: [] as string[],
}));

vi.mock("@/lib/auth-session", () => ({ requireSession: vi.fn() }));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.activity.push(input);
  },
}));
const jobs = vi.hoisted(() => ({
  enqueue: vi.fn(async () => {}),
  pendingJobData: vi.fn(async () => []),
}));
vi.mock("@/lib/queue", () => jobs);
vi.mock("@/server/services/teardown-runs", () => ({
  createRunOrRefuse: async () => RUN_ID,
}));
// Every select answers one environment row: its project and kind.
vi.mock("@/lib/db", () => {
  const query = {
    from: () => query,
    innerJoin: () => query,
    leftJoin: () => query,
    where: () => query,
    orderBy: () => query,
    limit: () => query,
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => void) =>
      Promise.resolve([
        { id: ENV_ID, projectId: PROJECT_ID, kind: state.kind },
      ]).then(resolve, reject),
  };
  return { db: { select: () => query }, pgClient: vi.fn() };
});
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));
vi.mock("@/server/services/database-hosts", () => ({
  requireUnconfined: async () => {},
  requireAllowedBackup: async () => {},
  requireAllowedDatabaseNames: async () => {},
  filterAllowedBackups: <T>(_e: unknown, _r: unknown, files: T[]) => files,
  filterAllowedDatabaseNames: <T>(_e: unknown, _r: unknown, rows: T[]) => rows,
}));
vi.mock("@/server/services/previous-copy-guards", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/server/services/previous-copy-guards")
  >()),
  requireUnreservedName: async () => {},
  requireNotPreviousCopy: async () => {},
  withoutRestoreArtifacts: async (_e: unknown, rows: unknown[]) => rows,
  previousCopiesHere: async () => (state.copy ? [state.copy] : []),
}));
vi.mock("@/lib/db-restore/copies", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db-restore/copies")>()),
  getPreviousCopy: async (_loc: unknown, database: string) =>
    state.copy?.database === database ? state.copy : null,
  strandedPreviousCopy: async () => null,
  deletePreviousCopyById: vi.fn(async () => {}),
  setPreviousCopy: vi.fn(async () => {}),
  recordedDumpCopiesOnServer: async () => [],
}));
vi.mock("@/lib/db-restore/lock", () => ({
  withDatabaseLocationLock: async (
    _loc: unknown,
    _engine: unknown,
    _database: unknown,
    fn: (lock: { assertHeld(): void }) => Promise<unknown>
  ) => fn({ assertHeld: () => {} }),
}));
vi.mock("@/lib/backups/metadata", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backups/metadata")>()),
  listBackupRecords: async () => [
    {
      fileName: FILE,
      note: "before the 2026 migration",
      createdBy: { id: USER_ID, name: "Ada", image: null },
    },
  ],
  recordedDatabaseNames: async () => [],
  deleteBackupRecords: vi.fn(async () => {}),
}));
// The SSH probes, answered by what each command asks.
vi.mock("@/lib/ssh", () => ({
  executeRemoteCommand: async (_target: unknown, cmd: string) => {
    state.commands.push(cmd);
    if (cmd.includes("rm -f")) return "";
    // A safety dump's file: gone (only its record is removed).
    if (cmd.includes("[ -e ")) return "absent";
    if (cmd.includes("stat -c")) return `${FILE}\t1024\t1764550000`;
    if (cmd.includes("encode(convert_to")) {
      return [...state.databases]
        .map(([name, size]) => `${Buffer.from(name).toString("hex")}|${size}`)
        .join("\n");
    }
    if (cmd.includes("pg_database")) {
      return [...state.databases]
        .map(([name, size]) => `${name}|${size}`)
        .join("\n");
    }
    return "";
  },
}));
const dbService = {
  role: "db",
  serverId: "s1",
  server: { id: "s1", host: "10.0.0.5", username: "ops", password: "x" },
  serviceType: "docker",
  serviceName: "acme-db",
  dbType: "postgres",
  dbKind: "dedicated",
  dbName: "acme",
  dbBackupPath: "/backups",
};
vi.mock("@/lib/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environments")>()),
  loadEnvironmentWithServers: async (id: string) => ({
    id,
    name: "ACME QA",
    projectId: PROJECT_ID,
    services: [dbService],
  }),
}));
// The project and environment names an agent's input resolves.
vi.mock("@/lib/assistant/viewer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/viewer")>()),
  loadProjectEntries: vi.fn(async () => [
    {
      id: PROJECT_ID,
      key: "ACME",
      name: "Acme",
      group: null,
      description: null,
    },
  ]),
}));
vi.mock("@/lib/environment-slug", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environment-slug")>()),
  resolveEnvironmentBySlug: vi.fn(async (projectId: string, slug: string) =>
    projectId === PROJECT_ID && slug === "qa"
      ? {
          environment: { id: ENV_ID, projectId: PROJECT_ID, slug: "qa" },
          canonicalSlug: "qa",
          viaAlias: false,
        }
      : null
  ),
}));
const approvals = vi.hoisted(() => ({
  requestApproval: vi.fn(async () => ({
    id: "approval-1",
    url: "https://ops.example.com/approvals/approval-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
    reused: false,
  })),
  consumeApproval: vi.fn(async () => ({ status: "none" })),
  peekApproval: vi.fn(async () => "none"),
}));
vi.mock("@/lib/approvals/store", () => approvals);

const databases = await import("@/server/services/databases");
const backups = await import("@/server/services/backups");
const previousCopies = await import("@/server/services/previous-copies");
const { previousName } = await import("@/lib/db-restore/names");
const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");

const COPY_NAME = previousName("postgres", "acme");

function scopeOf(role: ProjectRole | null): AccessScope {
  return {
    userId: USER_ID,
    orgRole: role === "qa" ? "qa" : "engineer",
    projectRoles: role ? { [PROJECT_ID]: role } : {},
    seesAllProjects: false,
  };
}

const swapCopy = (): CopyRow => ({
  id: "copy-1",
  database: "acme",
  mechanism: "swap",
  copyName: COPY_NAME,
  copyFolder: null,
  createdAt: new Date("2026-12-01T01:00:00Z"),
  sizeBytes: 100,
  sourceBackup: FILE,
  restoredBy: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  state.kind = "dev";
  state.databases = new Map([
    ["acme", 100],
    ["acme_copy", 50],
  ]);
  state.copy = null;
  state.activity = [];
  state.commands = [];
});

// --- the scope cores: the UI's permission, role × action ---------------------

type Core = {
  /** The UI's statement(s), as the session route checks them. */
  needs: string;
  allowed: readonly ProjectRole[];
  call(scope: AccessScope): Promise<unknown>;
  /** Set up the bookkeeping the call needs. */
  arrange?: () => void;
};

const CORES: Record<string, Core> = {
  getDatabaseListFor: {
    needs: "project:read",
    allowed: ["engineer", "qa", "viewer"],
    call: (s) => databases.getDatabaseListFor(s, ENV_ID),
  },
  dropDatabaseFor: {
    needs: "database:drop",
    allowed: ["engineer"],
    call: (s) =>
      databases.dropDatabaseFor(s, ENV_ID, { database: "acme_copy" }, VIA),
  },
  renameDatabaseFor: {
    needs: "database:rename",
    allowed: ["engineer"],
    call: (s) =>
      databases.renameDatabaseFor(
        s,
        ENV_ID,
        { from: "acme_copy", to: "acme_old" },
        VIA
      ),
  },
  getBackupListFor: {
    needs: "database:backup or database:restore",
    allowed: ["engineer", "qa"],
    call: (s) => backups.getBackupListFor(s, ENV_ID),
  },
  deleteBackupsFor: {
    needs: "database:backup",
    allowed: ["engineer", "qa"],
    call: (s) => backups.deleteBackupsFor(s, ENV_ID, [FILE], VIA),
  },
  restoreDatabaseBackupFor: {
    needs: "database:restore",
    allowed: ["engineer", "qa"],
    call: (s) =>
      backups.restoreDatabaseBackupFor(s, ENV_ID, { filename: FILE }, VIA),
  },
  previousCopyViewFor: {
    needs: "database:restore, backup or drop",
    allowed: ["engineer", "qa"],
    call: (s) => previousCopies.previousCopyViewFor(s, ENV_ID, "acme"),
    arrange: () => {
      state.copy = swapCopy();
      state.databases.set(COPY_NAME, 100);
    },
  },
  undoRestoreFor: {
    needs: "database:restore",
    allowed: ["engineer", "qa"],
    call: (s) => previousCopies.undoRestoreFor(s, ENV_ID, "acme", VIA),
    arrange: () => {
      state.copy = swapCopy();
    },
  },
  adoptPreviousCopyFor: {
    needs: "database:drop",
    allowed: ["engineer"],
    call: (s) => previousCopies.adoptPreviousCopyFor(s, ENV_ID, "acme", VIA),
    arrange: () => {
      state.databases.set(COPY_NAME, 100);
    },
  },
  deletePreviousCopyFor: {
    needs: "database:drop (a swap copy)",
    allowed: ["engineer"],
    call: (s) => previousCopies.deletePreviousCopyFor(s, ENV_ID, "acme", VIA),
    arrange: () => {
      state.copy = swapCopy();
    },
  },
};

const ROLES: readonly ProjectRole[] = ["engineer", "qa", "viewer"];

describe("the scope cores enforce the UI's permission", () => {
  const cases = Object.entries(CORES).flatMap(([name, core]) =>
    ROLES.map((role) => ({ name, role, core }))
  );

  it.each(cases)("$name as $role", async ({ core, role }) => {
    core.arrange?.();
    const result = core.call(scopeOf(role));
    if (core.allowed.includes(role)) {
      await expect(result).resolves.toBeDefined();
    } else {
      await expect(result).rejects.toMatchObject({ status: 403 });
      expect(jobs.enqueue).not.toHaveBeenCalled();
      expect(state.activity).toEqual([]);
    }
  });

  it.each(Object.keys(CORES))(
    "%s refuses a scope without the project as not found",
    async (name) => {
      CORES[name]?.arrange?.();
      await expect(CORES[name]?.call(scopeOf(null))).rejects.toMatchObject({
        status: 404,
      });
    }
  );

  it("lets QA delete a safety dump (database:backup), not a swap copy", async () => {
    state.copy = {
      ...swapCopy(),
      mechanism: "dump",
      copyName: "acme_previous_20261201T010000Z.sql.gz",
      copyFolder: "/backups",
    };
    await expect(
      previousCopies.deletePreviousCopyFor(scopeOf("qa"), ENV_ID, "acme")
    ).resolves.toEqual({ runId: null });
  });
});

describe("the scope cores record the agent's via", () => {
  const writes: [string, string][] = [
    ["dropDatabaseFor", "database.dropped"],
    ["renameDatabaseFor", "database.renamed"],
    ["deleteBackupsFor", "database.backupDeleted"],
    ["restoreDatabaseBackupFor", "database.restoreRequested"],
    ["undoRestoreFor", "database.restoreUndone"],
    ["adoptPreviousCopyFor", "database.previousCopyAdopted"],
    ["deletePreviousCopyFor", "database.previousCopyDeleted"],
  ];
  it.each(writes)("%s writes %s with the via", async (name, action) => {
    CORES[name]?.arrange?.();
    await CORES[name]?.call(scopeOf("engineer"));
    expect(state.activity).toEqual([
      expect.objectContaining({
        actorId: USER_ID,
        action,
        data: expect.objectContaining({
          viaChannel: "mcp",
          viaClient: "ACME Agent",
          viaClientId: "client-1",
        }),
      }),
    ]);
  });
});

describe("the coded refusals an agent can meet", () => {
  it("refuses dropping the configured database, coded", async () => {
    await expect(
      databases.dropDatabaseFor(scopeOf("engineer"), ENV_ID, {
        database: "acme",
      })
    ).rejects.toMatchObject({
      status: 409,
      code: "databaseIsConfigured",
      params: { database: "acme" },
    });
  });

  it("refuses renaming to the same name, coded", async () => {
    await expect(
      databases.renameDatabaseFor(scopeOf("engineer"), ENV_ID, {
        from: "acme_copy",
        to: "acme_copy",
      })
    ).rejects.toMatchObject({ status: 400, code: "databaseRenameSameName" });
  });

  it("restores into a new database only when it is not on the server", async () => {
    await expect(
      backups.restoreDatabaseBackupFor(scopeOf("engineer"), ENV_ID, {
        filename: FILE,
        database: "acme_new",
        newDatabase: true,
      })
    ).resolves.toEqual({ runId: RUN_ID });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      "db/restore.requested",
      expect.objectContaining({ database: "acme_new", expectAbsent: true })
    );

    jobs.enqueue.mockClear();
    await expect(
      backups.restoreDatabaseBackupFor(scopeOf("engineer"), ENV_ID, {
        filename: FILE,
        database: "acme_copy",
        newDatabase: true,
      })
    ).rejects.toMatchObject({
      status: 409,
      code: "restoreTargetExists",
      params: { database: "acme_copy" },
    });
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("tells the worker only a restore into a new database expects it absent", async () => {
    await backups.restoreDatabaseBackupFor(scopeOf("engineer"), ENV_ID, {
      filename: FILE,
      database: "acme_copy",
    });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      "db/restore.requested",
      expect.not.objectContaining({ expectAbsent: expect.anything() })
    );
  });

  it("refuses a new database whose name still has a previous version (a dropped database's rescue)", async () => {
    state.copy = { ...swapCopy(), database: "acme_gone" };
    await expect(
      backups.restoreDatabaseBackupFor(scopeOf("engineer"), ENV_ID, {
        filename: FILE,
        database: "acme_gone",
        newDatabase: true,
      })
    ).rejects.toMatchObject({
      status: 409,
      code: "previousCopyExists",
      params: { database: "acme_gone" },
    });
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("restore with restartBackend on a db-only environment is refused", async () => {
    await expect(
      backups.restoreDatabaseBackupFor(scopeOf("engineer"), ENV_ID, {
        filename: FILE,
        restartBackend: true,
      })
    ).rejects.toMatchObject({ status: 409, code: "noBackendService" });
    expect(jobs.enqueue).not.toHaveBeenCalled();
    // Without the restart, the same restore is queued.
    await expect(
      backups.restoreDatabaseBackupFor(scopeOf("engineer"), ENV_ID, {
        filename: FILE,
      })
    ).resolves.toEqual({ runId: RUN_ID });
  });

  it("never restores the configured database as a new one", async () => {
    await expect(
      backups.restoreDatabaseBackupFor(scopeOf("engineer"), ENV_ID, {
        filename: FILE,
        newDatabase: true,
      })
    ).rejects.toMatchObject({ code: "restoreTargetExists" });
  });
});

// --- the actions -----------------------------------------------------------

function action(id: string): ActionDefinition {
  const def = getAction(id);
  if (!def) throw new Error(`no action ${id}`);
  return def;
}

const where = { project: "ACME", environment: "qa" };

/** Per action: its tool name, risk, an input and its summary params. */
const ACTIONS: Record<
  string,
  {
    tool: string;
    risk: "read" | "write" | "destructive";
    input: Record<string, unknown>;
    params: Record<string, unknown>;
  }
> = {
  "databases.list": {
    tool: "list_databases",
    risk: "read",
    input: where,
    params: where,
  },
  "databases.listBackups": {
    tool: "list_backups",
    risk: "read",
    input: where,
    params: where,
  },
  "databases.listPreviousCopies": {
    tool: "list_previous_copies",
    risk: "read",
    input: { ...where, database: "acme" },
    params: { ...where, database: "acme" },
  },
  "databases.drop": {
    tool: "drop_database",
    risk: "destructive",
    input: { ...where, database: "acme_copy" },
    params: { ...where, database: "acme_copy" },
  },
  "databases.rename": {
    tool: "rename_database",
    risk: "write",
    input: { ...where, from: "acme_copy", to: "acme_old" },
    params: { ...where, database: "acme_copy", to: "acme_old" },
  },
  "databases.restore": {
    tool: "restore_database",
    risk: "destructive",
    input: { ...where, backup: FILE, database: "acme" },
    params: { ...where, database: "acme", backup: FILE },
  },
  "backups.delete": {
    tool: "delete_backups",
    risk: "destructive",
    input: { ...where, backups: [FILE] },
    params: { ...where, database: "acme", backups: FILE, count: 1 },
  },
  "previousCopies.undo": {
    tool: "undo_restore",
    risk: "destructive",
    input: { ...where, database: "acme" },
    params: { ...where, database: "acme" },
  },
  "previousCopies.adopt": {
    tool: "adopt_previous_copy",
    risk: "write",
    input: { ...where, database: "acme" },
    params: { ...where, database: "acme" },
  },
  "previousCopies.delete": {
    tool: "delete_previous_copy",
    risk: "destructive",
    input: { ...where, database: "acme" },
    params: { ...where, database: "acme" },
  },
};

const engineer = scopeOf("engineer");

describe("the database actions", () => {
  it.each(Object.entries(ACTIONS))(
    "%s: tool name, scope and classification",
    (id, expected) => {
      const def = action(id);
      expect(def.mcpName).toBe(expected.tool);
      expect(def.area).toBe("databases");
      expect(def.environment).toBe("agentRule");
      expect(def.environmentOf).toBeTypeOf("function");
      expect(def.strong).toBe(false);
      expect(def.titleKey).toBe(`actions.${id}`);
      const input = def.input.parse(expected.input);
      const risk = typeof def.risk === "function" ? def.risk(input) : def.risk;
      expect(risk).toBe(expected.risk);
      expect(actionScope(def)).toBe(
        expected.risk === "read" ? "read" : "databases:write"
      );
      const onDev = needsApproval(def, input, { kind: "dev" }, engineer);
      expect(onDev).toEqual(
        expected.risk === "destructive"
          ? { needed: true, reasons: ["irreversible"] }
          : { needed: false, reasons: [] }
      );
    }
  );

  it.each(Object.entries(ACTIONS))(
    "%s: the summary names the database and the environment",
    (id, expected) => {
      const def = action(id);
      const summary = def.summary(def.input.parse(expected.input));
      expect(summary).toEqual({
        titleKey: `actions.${id}`,
        params: expected.params,
        target: expect.stringContaining("ACME/qa"),
        environment: "qa",
      });
    }
  );

  it("titles every action and words every new refusal in 5 locales", () => {
    for (const locale of ["ar", "en", "es", "id", "zh"]) {
      const messages = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as Record<string, Record<string, Record<string, string>>>;
      for (const id of Object.keys(ACTIONS)) {
        const [area = "", verb = ""] = id.split(".");
        expect(messages.actions?.[area]?.[verb], `${locale} ${id}`).toMatch(
          /\S/
        );
      }
      for (const code of [
        "databaseIsConfigured",
        "databaseRenameSameName",
        "restoreTargetExists",
        "restoreSourceEngineMismatch",
        "noBackendService",
      ]) {
        expect(messages.actionErrors?.[code], `${locale} ${code}`).toBeTypeOf(
          "string"
        );
      }
    }
  });

  it("keeps a restore into a new database a write (no approval on qa)", () => {
    const def = action("databases.restore");
    const input = def.input.parse({
      ...where,
      backup: FILE,
      database: "acme_new",
      newDatabase: true,
    });
    expect(needsApproval(def, input, { kind: "dev" }, engineer)).toEqual({
      needed: false,
      reasons: [],
    });
    expect(def.summary(input).params).toMatchObject({ newDatabase: "true" });
  });

  it("refuses a new-database restore without its name", () => {
    const def = action("databases.restore");
    expect(
      def.input.safeParse({ ...where, backup: FILE, newDatabase: true }).success
    ).toBe(false);
  });

  it("asks on demo and refuses an engineer's write on prod", () => {
    const rename = action("databases.rename");
    const input = rename.input.parse(ACTIONS["databases.rename"]?.input);
    expect(needsApproval(rename, input, { kind: "demo" }, engineer)).toEqual({
      needed: true,
      reasons: ["demo"],
    });
    expect(() =>
      needsApproval(rename, input, { kind: "prod" }, engineer)
    ).toThrow(expect.objectContaining({ code: "agentEnvironmentReadOnly" }));
    // Reads are open everywhere.
    const list = action("databases.list");
    expect(needsApproval(list, where, { kind: "prod" }, engineer).needed).toBe(
      false
    );
  });

  it("keeps the existing backup and create tools, each naming its database", () => {
    expect(
      action("backup.create").summary({ ...where, database: "acme" })
    ).toMatchObject({ params: { database: "acme" }, environment: "qa" });
    expect(
      action("backupNote.set").summary({
        ...where,
        backup: FILE,
        note: "before the hotfix\npassword=hunter2",
      })
    ).toMatchObject({
      // The new note shows, its credential lines redacted.
      params: {
        database: "acme",
        backup: FILE,
        note: `before the hotfix\n${REDACTED_LINE}`,
      },
      environment: "qa",
    });
    expect(
      action("database.create").summary({ ...where, database: "acme_new" })
    ).toMatchObject({ params: { database: "acme_new" }, environment: "qa" });
  });

  it("resolves the target environment and its kind", async () => {
    await expect(
      action("databases.drop").environmentOf?.(
        { ...where, database: "acme_copy" },
        engineer
      )
    ).resolves.toEqual({ id: ENV_ID, kind: "dev" });
  });
});

describe("running the database actions", () => {
  const ctx = (extra: Partial<ActionContext> = {}): ActionContext => ({
    via: VIA,
    environment: { id: ENV_ID, kind: "dev" as EnvironmentKind },
    ...extra,
  });

  it("drops on the checked environment and records the approval", async () => {
    const def = action("databases.drop");
    await expect(
      def.run(
        engineer,
        def.input.parse({ ...where, database: "acme_copy" }),
        ctx({ approvalId: "approval-9" })
      )
    ).resolves.toMatchObject({ runId: RUN_ID });
    expect(state.activity[0]).toMatchObject({
      action: "database.dropped",
      entityId: ENV_ID,
      data: {
        database: "acme_copy",
        viaClient: "ACME Agent",
        approvalId: "approval-9",
      },
    });
  });

  it("lists databases with their previous-copy flags", async () => {
    state.copy = swapCopy();
    const def = action("databases.list");
    const output = (await def.run(engineer, where, ctx())) as {
      databases: {
        name: string;
        isDefault: boolean;
        hasPreviousCopy: boolean;
      }[];
    };
    expect(output.databases).toEqual([
      expect.objectContaining({
        name: "acme",
        isDefault: true,
        hasPreviousCopy: true,
      }),
      expect.objectContaining({ name: "acme_copy", hasPreviousCopy: false }),
    ]);
  });

  it("lists backups; notes pass the secret-line filter", async () => {
    const def = action("databases.listBackups");
    expect(def.outputFilter?.secretLines).toContain("note");
    const output = (await def.run(engineer, where, ctx())) as {
      backups: {
        name: string;
        note: string | null;
        createdBy: string | null;
      }[];
    };
    expect(output.backups).toEqual([
      expect.objectContaining({
        name: FILE,
        note: "before the 2026 migration",
        createdBy: "Ada",
      }),
    ]);
  });

  it("lists every previous copy when no database is named", async () => {
    state.copy = swapCopy();
    state.databases.set(COPY_NAME, 100);
    const def = action("databases.listPreviousCopies");
    const output = (await def.run(engineer, where, ctx())) as {
      previousCopies: { database: string; copyName: string }[];
    };
    expect(output.previousCopies).toEqual([
      expect.objectContaining({ database: "acme", copyName: COPY_NAME }),
    ]);
  });

  it("restores from another project's environment named by key and slug", async () => {
    const def = action("databases.restore");
    await def.run(
      engineer,
      def.input.parse({
        ...where,
        backup: FILE,
        database: "acme",
        source: { project: "ACME", environment: "qa" },
      }),
      ctx({
        environment: {
          id: "0197f3a0-1b2c-7def-8000-0123456789e2",
          kind: "dev",
        },
      })
    );
    // The target is another environment: the source's backup folder is read.
    expect(jobs.enqueue).toHaveBeenCalledWith(
      "db/restore.requested",
      expect.objectContaining({ sourceEnvironmentId: ENV_ID })
    );
  });

  it("asks before a drop through the runner, and runs a rename at once", async () => {
    const caller = { scope: engineer, via: VIA, bindingKey: "client-1" };
    await expect(
      runAgentAction(caller, "databases.drop", {
        ...where,
        database: "acme_copy",
      })
    ).resolves.toMatchObject({ status: "approvalRequired" });
    expect(jobs.enqueue).not.toHaveBeenCalled();
    await expect(
      runAgentAction(caller, "databases.rename", {
        ...where,
        from: "acme_copy",
        to: "acme_old",
      })
    ).resolves.toMatchObject({ status: "ok" });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      "db/database.rename.requested",
      expect.objectContaining({ from: "acme_copy", to: "acme_old" })
    );
  });

  it("refuses QA a swap copy's delete before asking anyone (database:drop)", async () => {
    state.copy = swapCopy();
    const caller = { scope: scopeOf("qa"), via: VIA, bindingKey: "client-1" };
    await expect(
      runAgentAction(caller, "previousCopies.delete", {
        ...where,
        database: "acme",
      })
    ).resolves.toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("asks before QA deletes a safety dump (database:backup)", async () => {
    state.copy = {
      ...swapCopy(),
      mechanism: "dump",
      copyName: "acme_previous_20261201T010000Z.sql.gz",
      copyFolder: "/backups",
    };
    const caller = { scope: scopeOf("qa"), via: VIA, bindingKey: "client-1" };
    await expect(
      runAgentAction(caller, "previousCopies.delete", {
        ...where,
        database: "acme",
      })
    ).resolves.toMatchObject({ status: "approvalRequired" });
  });

  it("answers a delete of a missing previous copy without asking", async () => {
    const caller = { scope: engineer, via: VIA, bindingKey: "client-1" };
    await expect(
      runAgentAction(caller, "previousCopies.delete", {
        ...where,
        database: "acme",
      })
    ).resolves.toMatchObject({
      status: "refused",
      code: "previousCopyNotFound",
    });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("records the agent's via when it adopts a found copy", async () => {
    state.databases.set(COPY_NAME, 100);
    const def = action("previousCopies.adopt");
    await def.run(
      engineer,
      def.input.parse({ ...where, database: "acme" }),
      ctx()
    );
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "database.previousCopyAdopted",
        data: expect.objectContaining({
          database: "acme",
          copy: COPY_NAME,
          viaClient: "ACME Agent",
        }),
      }),
    ]);
  });

  it("refuses QA a drop before asking anyone (Ruling 2)", async () => {
    const caller = { scope: scopeOf("qa"), via: VIA, bindingKey: "client-1" };
    await expect(
      runAgentAction(caller, "databases.drop", {
        ...where,
        database: "acme_copy",
      })
    ).resolves.toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });
});
