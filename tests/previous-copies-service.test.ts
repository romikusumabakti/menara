import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabasePreviousCopy } from "@/lib/db/schema";
import {
  previousName,
  safetyDumpFilename,
  scratchName,
} from "@/lib/db-restore/names";

// The previous copy of one database as people reach it (server/services/
// previous-copies): the view, checked against the server; Undo (database:
// restore), Delete (database:drop for a database copy, database:backup for
// a safety dump), adopting an unrecorded copy; activity rows; confinement on
// shared hosts. And the ordinary database flows keep a restore's own
// databases out (server/services/previous-copy-guards).

const ENV = "0197f3a0-1b2c-7def-8000-0123456789e1";
const USER = "0197f3a0-1b2c-7def-8000-0123456789a9";
const RUN = "0197f3a0-1b2c-7def-8000-0123456789c1";
const SERVER = { id: "s1", host: "10.0.0.5", username: "ops", password: "pw" };

const state = vi.hoisted(() => ({
  /** The caller's project role: qa (backup, restore) or engineer. */
  projectRole: "engineer" as "qa" | "engineer",
  orgRole: "engineer" as string,
  kind: "postgres" as "postgres" | "mssql" | "mysql" | "shared",
  serverId: "s1",
  /** Databases on the server. */
  databases: [] as string[],
  /** Files present, as `<folder>/<file>`. */
  files: new Set<string>(),
  commands: [] as string[],
  sshDown: false,
  /** Template databases: the database list leaves them out, the server has them. */
  templates: new Set<string>(),
  /** The location lock is held by another run. */
  lockBusy: false,
  /** Every location lock taken. */
  lockCalls: [] as string[],
  /** SQL Server create_date of each database. */
  created: "2026-12-04T10:00:00.123",
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
const session = () => ({
  user: { id: USER, role: state.orgRole },
  session: { signInMethod: "passkey" },
});
vi.mock("@/lib/auth-session", () => ({
  requireSession: async () => session(),
  getServerSession: async () => session(),
}));
vi.mock("@/lib/access-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/access-scope")>()),
  accessScopeFromSession: async () => ({
    userId: USER,
    orgRole: state.orgRole,
    projectRoles: {},
    seesAllProjects: true,
  }),
  requireProjectPermissionIn: async () => ({
    role: "engineer",
    projectId: "p",
  }),
}));
vi.mock("@/lib/authz", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/authz")>();
  const { ForbiddenError } = await import("@/lib/access-scope");
  const has: Record<string, string[]> = {
    qa: ["backup", "restore"],
    engineer: ["backup", "restore", "create", "drop", "rename"],
  };
  const allows = (perms: { database?: string[] }) =>
    (perms.database ?? []).every((p) => has[state.projectRole]?.includes(p));
  return {
    ...real,
    requireProjectPermission: async (
      _scope: unknown,
      perms: { database?: string[] }
    ) => {
      if (!allows(perms)) throw new ForbiddenError();
      return { session: session(), role: state.projectRole, projectId: "p" };
    },
    requireAnyProjectPermission: async (
      _scope: unknown,
      alternatives: { database?: string[] }[]
    ) => {
      if (!alternatives.some(allows)) throw new ForbiddenError();
      return { session: session(), role: state.projectRole, projectId: "p" };
    },
  };
});
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));

function environment() {
  const shared = state.kind === "shared";
  const dbType = shared ? "postgres" : state.kind;
  return {
    id: ENV,
    name: "ACME Staging",
    projectId: "p",
    services: [
      {
        role: "db",
        serverId: state.serverId,
        server: { ...SERVER, id: state.serverId },
        serviceType: "docker",
        serviceName: "acme-db",
        dbType,
        dbName: "acme",
        dbUser: "sa",
        dbPassword: "pw",
        dbBackupPath: "/backups",
        dbKind: shared ? "shared" : "container",
        databaseHostId: shared ? "0197f3a0-1b2c-7def-8000-0123456789d1" : null,
      },
      {
        role: "backend",
        serverId: "s1",
        server: SERVER,
        serviceType: "docker",
        serviceName: "acme-api",
      },
    ],
  };
}
vi.mock("@/lib/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environments")>()),
  loadEnvironmentWithServers: async () => environment(),
}));

const copies = vi.hoisted(() => {
  const rows = new Map<string, DatabasePreviousCopy>();
  const key = (loc: { serverId: string; dbLocation: string }, d: string) =>
    `${loc.serverId}|${loc.dbLocation}|${d}`;
  return { rows, key };
});
vi.mock("@/lib/db-restore/copies", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db-restore/copies")>();
  type Loc = { serverId: string; dbLocation: string };
  return {
    ...real,
    getPreviousCopy: async (loc: Loc, d: string) =>
      copies.rows.get(copies.key(loc, d)) ?? null,
    setPreviousCopy: async (loc: Loc, d: string, input: object) => {
      copies.rows.set(copies.key(loc, d), {
        id: "new",
        ...loc,
        database: d,
        createdAt: new Date("2026-12-05T12:00:00Z"),
        ...input,
      } as DatabasePreviousCopy);
      return null;
    },
    deletePreviousCopy: async (loc: Loc, d: string) => {
      copies.rows.delete(copies.key(loc, d));
    },
    deletePreviousCopyById: async (id: string) => {
      for (const [k, row] of copies.rows) {
        if (row.id === id) copies.rows.delete(k);
      }
    },
    recordedSwapCopies: async (loc: Loc) =>
      [...copies.rows.values()]
        .filter(
          (r) =>
            r.serverId === loc.serverId &&
            r.dbLocation === loc.dbLocation &&
            r.mechanism === "swap"
        )
        .map((r) => ({ database: r.database, copyName: r.copyName })),
    recordedDumpCopiesOnServer: async () => [],
    previousCopiesAt: async (loc: Loc) =>
      [...copies.rows.values()]
        .filter(
          (r) => r.serverId === loc.serverId && r.dbLocation === loc.dbLocation
        )
        .map((r) => ({
          database: r.database,
          mechanism: r.mechanism,
          copyName: r.copyName,
        })),
    // No other environment uses the old server in these tests.
    strandedPreviousCopy: async (loc: Loc, d: string, _projectId: string) =>
      [...copies.rows.values()].find(
        (r) =>
          r.serverId !== loc.serverId &&
          r.dbLocation === loc.dbLocation &&
          r.database === d
      ) ?? null,
  };
});
vi.mock("@/lib/db-restore/lock", async () => {
  const { restoreLocationBusy } = await import("@/lib/db-restore/errors");
  return {
    withDatabaseLocationLock: async (
      _loc: unknown,
      _engine: unknown,
      d: string,
      fn: (lock: { held: () => boolean; assertHeld: () => void }) => unknown
    ) => {
      state.lockCalls.push(d);
      if (state.lockBusy) throw restoreLocationBusy(d);
      return await fn({ held: () => true, assertHeld: () => {} });
    },
  };
});
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [{ id: USER, name: "Rina" }] }),
      }),
    }),
  },
}));

const jobs = vi.hoisted(() => ({ enqueue: vi.fn(), activity: vi.fn() }));
vi.mock("@/lib/queue", () => ({
  enqueue: jobs.enqueue,
  pendingJobData: async () => [],
}));
vi.mock("@/lib/activity", () => ({ recordActivity: jobs.activity }));
vi.mock("@/server/services/teardown-runs", () => ({
  createRunOrRefuse: async () => RUN,
}));
vi.mock("@/lib/backups/metadata", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backups/metadata")>()),
  listBackupRecords: async () => [],
}));

/** The server: database list (name|size), file probes, file removal. */
vi.mock("@/lib/ssh", () => ({
  executeRemoteCommand: async (_target: unknown, cmd: string) => {
    state.commands.push(cmd);
    if (state.sshDown) throw new Error("ssh down");
    // The previous-copy view's listing: every database, templates too.
    if (cmd.includes("create_date")) {
      return state.databases
        .map((n) => `${n}|2048|${state.created}`)
        .join("\n");
    }
    if (cmd.includes("pg_database_size(oid)")) {
      return state.databases
        .map((n) => `${Buffer.from(n).toString("hex")}|2048`)
        .join("\n");
    }
    if (
      /pg_database_size\(datname\)|sys\.master_files mf|information_schema\.SCHEMATA s/.test(
        cmd
      )
    ) {
      return state.databases
        .filter((n) => !state.templates.has(n))
        .map((n) => `${n}|2048`)
        .join("\n");
    }
    // The commands run quoted inside the container's shell: match the
    // folder and the file name as substrings.
    const mentioned = [...state.files].filter((path) => {
      const slash = path.lastIndexOf("/");
      return (
        cmd.includes(path.slice(0, slash)) &&
        cmd.includes(path.slice(slash + 1))
      );
    });
    if (cmd.includes("rm -f --")) {
      for (const path of mentioned) state.files.delete(path);
      return "";
    }
    if (cmd.includes("[ -e"))
      return mentioned.length > 0 ? "present" : "absent";
    return "";
  },
}));

const svc = await import("@/server/services/previous-copies");
const copiesModule = await import("@/lib/db-restore/copies");
const databases = await import("@/server/services/databases");
const backups = await import("@/server/services/backups");

const LOC = { serverId: "s1", dbLocation: "service:acme-db" };
const SHARED_LOC = {
  serverId: "s1",
  dbLocation: "binding:0197f3a0-1b2c-7def-8000-0123456789d1",
};
const PREVIOUS = previousName("postgres", "acme");
const SAFETY = safetyDumpFilename(
  "acme",
  new Date("2026-12-04T10:00:00Z"),
  "sql.gz"
);

function record(
  over: Partial<DatabasePreviousCopy> = {},
  loc: { serverId: string; dbLocation: string } = LOC
) {
  const row = {
    id: "row-1",
    ...loc,
    database: "acme",
    mechanism: "swap",
    copyName: PREVIOUS,
    copyFolder: null,
    sizeBytes: 1000,
    sourceBackup: "acme_2026-12-01.sql.gz",
    runId: null,
    restoredBy: USER,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    ...over,
  } as DatabasePreviousCopy;
  copies.rows.set(copies.key(loc, row.database), row);
  return row;
}

const actions = () => jobs.activity.mock.calls.map((c) => c[0]);

beforeEach(() => {
  state.projectRole = "engineer";
  state.orgRole = "engineer";
  state.kind = "postgres";
  state.serverId = "s1";
  state.databases = ["acme", PREVIOUS];
  state.files = new Set();
  state.commands = [];
  state.sshDown = false;
  state.templates = new Set();
  state.lockBusy = false;
  state.lockCalls = [];
  copies.rows.clear();
  jobs.enqueue.mockReset();
  jobs.activity.mockReset();
});

describe("the previous copy's view", () => {
  it("shows a recorded copy that is on the server, with who restored", async () => {
    record();
    await expect(svc.getPreviousCopyFor(ENV, "acme")).resolves.toEqual({
      database: "acme",
      mechanism: "swap",
      copyName: PREVIOUS,
      createdAt: "2026-12-01T00:00:00.000Z",
      sizeBytes: 1000,
      sourceBackup: "acme_2026-12-01.sql.gz",
      restoredBy: { id: USER, name: "Rina" },
      liveExists: true,
      adoptable: false,
      serverMismatch: false,
      verified: true,
      state: "ok",
      artifacts: [],
    });
  });

  it("says when D itself is gone (restore as D)", async () => {
    record();
    state.databases = [PREVIOUS];
    expect((await svc.getPreviousCopyFor(ENV, "acme"))?.liveExists).toBe(false);
  });

  it("removes the record of a copy dropped outside Menara, with no error", async () => {
    record();
    state.databases = ["acme"];
    await expect(svc.getPreviousCopyFor(ENV, "acme")).resolves.toBeNull();
    expect(copies.rows.size).toBe(0);
  });

  it("offers an unrecorded D__previous for adopting, and never adopts it", async () => {
    await expect(svc.getPreviousCopyFor(ENV, "acme")).resolves.toMatchObject({
      copyName: PREVIOUS,
      adoptable: true,
      sizeBytes: 2048,
      liveExists: true,
    });
    expect(copies.rows.size).toBe(0);
  });

  it("shows a copy stranded on the server the database moved from", async () => {
    record({}, { serverId: "s-old", dbLocation: "service:acme-db" });
    await expect(svc.getPreviousCopyFor(ENV, "acme")).resolves.toMatchObject({
      serverMismatch: true,
      adoptable: false,
    });
  });

  it("removes the record of a safety dump whose file is gone", async () => {
    state.kind = "mysql";
    record({ mechanism: "dump", copyName: SAFETY, copyFolder: "/backups" });
    await expect(svc.getPreviousCopyFor(ENV, "acme")).resolves.toBeNull();
    expect(copies.rows.size).toBe(0);
  });

  it("checks without the lock when there is nothing to remove (Ruling 24)", async () => {
    record();
    await svc.getPreviousCopyFor(ENV, "acme");
    state.databases = ["acme", "acme__retiring"];
    await svc.getPreviousCopyFor(ENV, "acme");
    expect(state.lockCalls).toEqual([]);
  });

  it("removes a gone copy's record under the lock, after checking again", async () => {
    record();
    state.databases = ["acme"];
    await expect(svc.getPreviousCopyFor(ENV, "acme")).resolves.toBeNull();
    expect(state.lockCalls).toEqual(["acme"]);
    // Listed once without the lock, once under it.
    expect(
      state.commands.filter((c) => c.includes("pg_database_size(oid)"))
    ).toHaveLength(2);
    expect(copies.rows.size).toBe(0);
  });

  it("changes nothing while another run holds the database's lock", async () => {
    record();
    state.databases = ["acme"];
    state.lockBusy = true;
    await expect(svc.getPreviousCopyFor(ENV, "acme")).resolves.toMatchObject({
      copyName: PREVIOUS,
      verified: false,
    });
    expect(copies.rows.size).toBe(1);
  });

  it("keeps the record and says needsReview while a half-finished swap left D__retiring", async () => {
    record();
    state.databases = ["acme", "acme__retiring"];
    await expect(svc.getPreviousCopyFor(ENV, "acme")).resolves.toMatchObject({
      state: "needsReview",
      artifacts: ["acme__retiring"],
    });
    expect(copies.rows.size).toBe(1);
  });

  it("removes a stale record by its id only", async () => {
    record({ id: "row-1" });
    state.databases = ["acme"];
    const byKey = vi.spyOn(copiesModule, "deletePreviousCopy");
    const byId = vi.spyOn(copiesModule, "deletePreviousCopyById");
    await svc.getPreviousCopyFor(ENV, "acme");
    expect(byId).toHaveBeenCalledWith("row-1");
    expect(byKey).not.toHaveBeenCalled();
  });

  it("keeps a copy that is a template database (the list leaves templates out)", async () => {
    record();
    state.templates.add(PREVIOUS);
    await expect(svc.getPreviousCopyFor(ENV, "acme")).resolves.toMatchObject({
      copyName: PREVIOUS,
      verified: true,
    });
    expect(copies.rows.size).toBe(1);
  });

  it("gives an adoptable SQL Server copy its size and age; PostgreSQL's age is unknown", async () => {
    state.kind = "mssql";
    await expect(svc.getPreviousCopyFor(ENV, "acme")).resolves.toMatchObject({
      adoptable: true,
      sizeBytes: 2048,
      createdAt: "2026-12-04T10:00:00.123",
    });
    state.kind = "postgres";
    await expect(svc.getPreviousCopyFor(ENV, "acme")).resolves.toMatchObject({
      adoptable: true,
      sizeBytes: 2048,
      createdAt: null,
    });
  });

  it("shows the record unverified when the server cannot be asked", async () => {
    record();
    state.sshDown = true;
    await expect(svc.getPreviousCopyFor(ENV, "acme")).resolves.toMatchObject({
      verified: false,
    });
    expect(copies.rows.size).toBe(1);
  });
});

describe("undo", () => {
  it("queues the swap back and writes database.restoreUndone", async () => {
    record();
    await expect(svc.undoRestore(ENV, "acme")).resolves.toEqual({ runId: RUN });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      "db/previous-copy.undo.requested",
      {
        environmentId: ENV,
        database: "acme",
        runId: RUN,
      }
    );
    expect(actions()).toEqual([
      expect.objectContaining({
        action: "database.restoreUndone",
        data: expect.objectContaining({
          database: "acme",
          mechanism: "swap",
          runId: RUN,
        }),
      }),
    ]);
  });

  it("restores a safety dump from its recorded folder through the restore job", async () => {
    state.kind = "mysql";
    record({
      mechanism: "dump",
      copyName: SAFETY,
      copyFolder: "/srv/old-backups",
    });
    await svc.undoRestore(ENV, "acme");
    expect(jobs.enqueue).toHaveBeenCalledWith("db/restore.requested", {
      environmentId: ENV,
      filename: SAFETY,
      database: undefined,
      restartBackend: false,
      sourceFolder: "/srv/old-backups",
      runId: RUN,
    });
  });

  it("refuses with 404 previousCopyNotFound without a record", async () => {
    await expect(svc.undoRestore(ENV, "acme")).rejects.toMatchObject({
      status: 404,
      code: "previousCopyNotFound",
    });
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("is open to QA (database:restore)", async () => {
    state.projectRole = "qa";
    record();
    await expect(svc.undoRestore(ENV, "acme")).resolves.toEqual({ runId: RUN });
  });
});

describe("delete", () => {
  it("refuses QA for a database copy (database:drop) and queues nothing", async () => {
    state.projectRole = "qa";
    record();
    await expect(svc.deletePreviousCopy(ENV, "acme")).rejects.toMatchObject({
      status: 403,
    });
    expect(jobs.enqueue).not.toHaveBeenCalled();
    expect(copies.rows.size).toBe(1);
  });

  it("queues the drop for an engineer and writes database.previousCopyDeleted", async () => {
    record();
    await expect(svc.deletePreviousCopy(ENV, "acme")).resolves.toEqual({
      runId: RUN,
    });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      "db/previous-copy.delete.requested",
      { environmentId: ENV, database: "acme", runId: RUN }
    );
    expect(actions()[0]).toMatchObject({
      action: "database.previousCopyDeleted",
      data: { database: "acme", mechanism: "swap", copy: PREVIOUS },
    });
  });

  it("lets QA delete a safety dump (database:backup): the file in its recorded folder, then the record", async () => {
    state.kind = "mysql";
    state.projectRole = "qa";
    state.files.add(`/srv/old-backups/${SAFETY}`);
    record({
      mechanism: "dump",
      copyName: SAFETY,
      copyFolder: "/srv/old-backups",
    });
    await expect(svc.deletePreviousCopy(ENV, "acme")).resolves.toEqual({
      runId: null,
    });
    expect(state.files.size).toBe(0);
    expect(copies.rows.size).toBe(0);
    expect(state.commands.some((c) => c.includes("/srv/old-backups"))).toBe(
      true
    );
    expect(state.commands.some((c) => c.includes("'/backups'"))).toBe(false);
  });

  it("only removes the record of a safety dump whose file is gone", async () => {
    state.kind = "mysql";
    record({ mechanism: "dump", copyName: SAFETY, copyFolder: "/backups" });
    await svc.deletePreviousCopy(ENV, "acme");
    expect(copies.rows.size).toBe(0);
    expect(state.commands.some((c) => c.includes("rm -f"))).toBe(false);
    expect(actions()[0]?.data).toMatchObject({ forgotten: "true" });
  });

  it("only forgets a copy stranded on another server", async () => {
    record({}, { serverId: "s-old", dbLocation: "service:acme-db" });
    await expect(svc.deletePreviousCopy(ENV, "acme")).resolves.toEqual({
      runId: null,
    });
    expect(copies.rows.size).toBe(0);
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });
});

describe("adopt", () => {
  it("records an unrecorded D__previous so restores can go ahead", async () => {
    await expect(svc.adoptPreviousCopy(ENV, "acme")).resolves.toEqual({
      copyName: PREVIOUS,
    });
    expect(copies.rows.get(copies.key(LOC, "acme"))).toMatchObject({
      mechanism: "swap",
      copyName: PREVIOUS,
      sourceBackup: "adopted",
      restoredBy: USER,
      sizeBytes: 2048,
    });
  });

  it("refuses when a copy is already recorded, and when there is none on the server", async () => {
    record();
    await expect(svc.adoptPreviousCopy(ENV, "acme")).rejects.toMatchObject({
      code: "previousCopyExists",
    });
    copies.rows.clear();
    state.databases = ["acme"];
    await expect(svc.adoptPreviousCopy(ENV, "acme")).rejects.toMatchObject({
      code: "previousCopyNotFound",
    });
  });

  it("is refused for QA: adopting arms a later drop (database:drop)", async () => {
    state.projectRole = "qa";
    await expect(svc.adoptPreviousCopy(ENV, "acme")).rejects.toMatchObject({
      status: 403,
    });
    expect(copies.rows.size).toBe(0);
  });
});

describe("confinement on a shared host", () => {
  it("refuses a confined caller for another binding's database", async () => {
    state.kind = "shared";
    state.orgRole = "engineer";
    record(
      {
        mechanism: "dump",
        copyName: SAFETY,
        copyFolder: "/backups",
        database: "other",
      },
      SHARED_LOC
    );
    for (const call of [
      () => svc.getPreviousCopyFor(ENV, "other"),
      () => svc.undoRestore(ENV, "other"),
      () => svc.deletePreviousCopy(ENV, "other"),
    ]) {
      await expect(call()).rejects.toMatchObject({ status: 403 });
    }
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("lets a confined caller undo their own binding's database", async () => {
    state.kind = "shared";
    record(
      { mechanism: "dump", copyName: SAFETY, copyFolder: "/backups" },
      SHARED_LOC
    );
    await expect(svc.undoRestore(ENV, "acme")).resolves.toEqual({ runId: RUN });
  });
});

describe("a restore's own databases stay out of the ordinary flows", () => {
  const scratch = scratchName(
    "postgres",
    "acme",
    new Date("2026-12-05T00:00:00Z")
  );

  it("lists neither the recorded copy nor a leftover whose base exists; a look-alike stays", async () => {
    record();
    state.databases = [
      "acme",
      PREVIOUS,
      scratch,
      "sales__previous",
      "orphan__restoring_20261205000000",
    ];
    const result = await databases.getDatabaseList(ENV);
    expect(result.success && result.data.map((e) => e.name)).toEqual([
      "acme",
      "sales__previous",
      "orphan__restoring_20261205000000",
    ]);
  });

  it("keeps an unrecorded D__previous and D__retiring visible (Ruling 22)", async () => {
    state.databases = ["acme", PREVIOUS, "acme__retiring"];
    const result = await databases.getDatabaseList(ENV);
    expect(result.success && result.data.map((e) => e.name)).toEqual([
      "acme",
      PREVIOUS,
      "acme__retiring",
    ]);
  });

  it("marks the databases that have a previous copy, from the bookkeeping alone", async () => {
    record();
    state.databases = ["acme", PREVIOUS, "sales"];
    const result = await databases.getDatabaseList(ENV);
    expect(
      result.success &&
        result.data.map((e) => [e.name, e.hasPreviousCopy] as const)
    ).toEqual([
      ["acme", true],
      ["sales", false],
    ]);
    // One server call: the list itself.
    expect(state.commands).toHaveLength(1);
  });

  it("flags a database whose D__previous is on the server but unrecorded, so Adopt is reachable", async () => {
    state.databases = ["acme", PREVIOUS, "sales"];
    const result = await databases.getDatabaseList(ENV);
    expect(
      result.success &&
        result.data.map(
          (e) =>
            [e.name, e.hasPreviousCopy, e.hasUnrecordedPreviousCopy] as const
        )
    ).toEqual([
      ["acme", false, true],
      [PREVIOUS, false, false],
      ["sales", false, false],
    ]);
    // No extra server call: the flag comes from the listing it already has.
    expect(state.commands).toHaveLength(1);
  });

  it("does not flag a recorded D__previous, nor anything where the copy is a safety dump", async () => {
    record();
    state.databases = ["acme", PREVIOUS];
    let result = await databases.getDatabaseList(ENV);
    expect(
      result.success &&
        result.data.map((e) => [e.name, e.hasUnrecordedPreviousCopy] as const)
    ).toEqual([["acme", false]]);
    copies.rows.clear();
    state.kind = "mysql";
    state.databases = ["acme", PREVIOUS];
    result = await databases.getDatabaseList(ENV);
    expect(
      result.success && result.data.some((e) => e.hasUnrecordedPreviousCopy)
    ).toBe(false);
  });

  it("lists the copies whose database was dropped, only those the caller may see", async () => {
    record({ database: "gone", copyName: "gone__previous" });
    record({ database: "acme" });
    state.databases = ["acme", PREVIOUS, "gone__previous"];
    const result = await databases.getDatabaseList(ENV);
    expect(result.success && result.orphanedCopies).toEqual([
      { database: "gone", mechanism: "swap" },
    ]);
    expect(state.commands).toHaveLength(1);
    // A confined caller on a shared host sees only their binding's.
    state.kind = "shared";
    copies.rows.clear();
    record(
      { database: "other", mechanism: "dump", copyName: "x.sql.gz" },
      SHARED_LOC
    );
    record(
      { database: "acme", mechanism: "dump", copyName: "y.sql.gz" },
      SHARED_LOC
    );
    state.databases = [];
    const confined = await databases.getDatabaseList(ENV);
    expect(confined.success && confined.orphanedCopies).toEqual([]);
    state.orgRole = "admin";
    const admin = await databases.getDatabaseList(ENV);
    expect(admin.success && admin.orphanedCopies).toEqual([
      { database: "other", mechanism: "dump" },
    ]);
  });

  it("refuses to create or rename to a restore's name (restoreNameReserved)", async () => {
    await expect(
      databases.createDatabase(ENV, { database: "acme_copy__previous" })
    ).rejects.toMatchObject({ status: 409, code: "restoreNameReserved" });
    await expect(
      databases.renameDatabase(ENV, { from: "sales", to: "sales__swapping" })
    ).rejects.toMatchObject({ status: 409, code: "restoreNameReserved" });
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("refuses to drop, rename, back up or restore into a recorded copy", async () => {
    record({ database: "sales", copyName: "sales__previous" });
    for (const call of [
      () => databases.dropDatabase(ENV, { database: "sales__previous" }),
      () => databases.renameDatabase(ENV, { from: "sales__previous", to: "x" }),
      () => backups.createDatabaseBackup(ENV, { database: "sales__previous" }),
      () =>
        backups.restoreDatabaseBackup(ENV, {
          filename: "acme_2026-12-01.sql.gz",
          database: "sales__previous",
        }),
    ]) {
      await expect(call()).rejects.toMatchObject({
        status: 409,
        code: "databaseIsPreviousCopy",
      });
    }
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it("refuses a rename onto a name that has a previous copy recorded", async () => {
    record({ database: "sales", copyName: "sales__previous" });
    await expect(
      databases.renameDatabase(ENV, { from: "crm", to: "sales" })
    ).rejects.toMatchObject({ status: 409, code: "previousCopyExists" });
  });

  it("drops D and keeps its copy recorded", async () => {
    record({ database: "sales", copyName: "sales__previous" });
    await databases.dropDatabase(ENV, { database: "sales" });
    expect(jobs.enqueue).toHaveBeenCalledWith(
      "db/database.drop.requested",
      expect.objectContaining({ database: "sales" })
    );
    expect(copies.rows.size).toBe(1);
  });
});
