import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canPlaceEnvironment,
  type OrgPermissions,
  type OrgRole,
  type ProjectRole,
} from "@/lib/permissions";
import { isStrongSignIn } from "@/lib/sign-in-method";

// Server placement: who may put a new environment on a server. `restricted`
// keeps today's rule (project environment:create + org server:manage); `open`
// admits project maintainers without server:manage, never contributors (QA).
// There, a caller without server:manage may only bind service names that
// start with the project key lowercased plus "-" and that no other environment
// on the server uses. Changing a server's placement only affects later
// placements, never the environments already on it.

const PROJECT_ID = "0197f3a0-1b2c-7def-8000-0123456789f1";
const SERVER_OPEN = "0197f3a0-1b2c-7def-8000-0123456789c1";
const SERVER_RESTRICTED = "0197f3a0-1b2c-7def-8000-0123456789c2";
const OWNER_ID = "0197f3a0-1b2c-7def-8000-0123456789d1";
const TARGET_PROJECT_ID = "0197f3a0-1b2c-7def-8000-0123456789f3";
const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const OTHER_ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e9";

describe("canPlaceEnvironment", () => {
  // [orgRole, projectRole, restricted, open]
  const MATRIX: [string, ProjectRole, boolean, boolean][] = [
    ["admin", "viewer", false, false],
    ["admin", "qa", false, false],
    ["admin", "engineer", true, true],
    ["infra", "viewer", false, false],
    ["infra", "qa", false, false],
    ["infra", "engineer", true, true],
    ["observer", "viewer", false, false],
    ["qa", "qa", false, false],
    ["engineer", "engineer", false, true],
  ];
  for (const [org, project, restricted, open] of MATRIX) {
    it(`${org} × ${project}: restricted=${restricted}, open=${open}`, () => {
      expect(canPlaceEnvironment(org, project, "restricted", false)).toBe(
        restricted
      );
      expect(canPlaceEnvironment(org, project, "open", false)).toBe(open);
    });
  }

  it("refuses a caller without a project role on either placement", () => {
    for (const org of ["admin", "infra", "engineer", "qa"]) {
      expect(canPlaceEnvironment(org, null, "restricted", false)).toBe(false);
      expect(canPlaceEnvironment(org, null, "open", false)).toBe(false);
      expect(canPlaceEnvironment(org, null, "restricted", true)).toBe(false);
    }
  });

  it("project default server admits engineers", () => {
    expect(
      canPlaceEnvironment("engineer", "engineer", "restricted", true)
    ).toBe(true);
    expect(
      canPlaceEnvironment("engineer", "engineer", "restricted", false)
    ).toBe(false);
  });

  it("the project default server never admits QA or viewers", () => {
    expect(canPlaceEnvironment("qa", "qa", "restricted", true)).toBe(false);
    expect(canPlaceEnvironment("observer", "viewer", "restricted", true)).toBe(
      false
    );
  });
});

type Call = { op: string; table?: unknown; values?: unknown };
type Service = {
  role: string;
  serverId: string;
  serviceName: string;
  dbKind?: string | null;
  databaseHostId?: string | null;
  dbName?: string | null;
  dbRole?: string | null;
  dbUser?: string | null;
};

const state = vi.hoisted(() => ({
  orgRole: "engineer" as string,
  signInMethod: "passkey" as string,
  // Role in the environment's (or the created environment's) project.
  projectRole: "engineer" as string | null,
  // Key of the project a placement is checked for (the projects lookup).
  projectKey: "HRIS",
  // The project's default server (the projects lookup).
  defaultServerId: null as string | null,
  // deployments rows of the environment an update loads.
  deployments: [] as { id: string }[],
  // Role in the project an update moves the environment into.
  targetProjectRole: "engineer" as string | null,
  userId: "0197f3a0-1b2c-7def-8000-0123456789a9",
  placements: {} as Record<string, "restricted" | "open">,
  // Registered database hosts (the lookup returns the first).
  hosts: [] as {
    id: string;
    serverId: string;
    containerName: string;
    backupPath: string;
    label: string;
  }[],
  // environment_services rows of every environment (for the in-use check).
  used: [] as (Service & { environmentId: string })[],
  // The environment an update loads.
  stored: { id: "", projectId: "", ownerId: null, services: [] } as {
    id: string;
    projectId: string;
    ownerId: string | null;
    kind?: string | null;
    services: Service[];
  },
  // Every requireProjectPermission call: [scope, perms].
  guards: [] as [Record<string, string>, unknown][],
  calls: [] as Call[],
}));

vi.mock("@/lib/activity", () => ({ recordActivity: async () => {} }));
vi.mock("@/lib/auth-session", () => ({
  requireSession: async () => ({
    user: { id: state.userId, role: state.orgRole },
    session: { signInMethod: state.signInMethod },
  }),
  getServerSession: async () => ({
    user: { id: state.userId, role: state.orgRole },
    session: { signInMethod: state.signInMethod },
  }),
}));

// The guards themselves are covered in owner-rights.test.ts; here they answer
// from the state, with the real permission table.
vi.mock("@/lib/authz", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/authz")>();
  const { canOrg, canProject } = await import("@/lib/permissions");
  return {
    ForbiddenError: real.ForbiddenError,
    orgGrantAllows: real.orgGrantAllows,
    orgGrantRole: real.orgGrantRole,
    requireOrgGrant: real.requireOrgGrant,
    getProjectRole: async () => state.projectRole,
    projectScope: () => undefined,
    requireOrgPermission: async (perms: OrgPermissions) => {
      if (!canOrg(state.orgRole, perms)) throw new real.ForbiddenError();
      return {
        user: { id: state.userId, role: state.orgRole },
        session: { signInMethod: state.signInMethod },
      };
    },
    requireProjectPermission: async (
      scope: Record<string, string>,
      perms: Parameters<typeof canProject>[1]
    ) => {
      state.guards.push([scope, perms]);
      const role =
        scope.projectId === TARGET_PROJECT_ID
          ? state.targetProjectRole
          : state.projectRole;
      if (!role) {
        const { HTTPException } = await import("hono/http-exception");
        throw new HTTPException(404, { message: "Not Found" });
      }
      if (!canProject(role as "viewer", perms)) {
        throw new real.ForbiddenError();
      }
      return {
        session: {
          user: { id: state.userId, role: state.orgRole },
          session: { signInMethod: state.signInMethod },
        },
        role,
        projectId: scope.projectId ?? PROJECT_ID,
      };
    },
  };
});
vi.mock("@/lib/secrets", () => ({
  encryptNullable: (v: string | null | undefined) => v ?? null,
  encryptSecret: (v: string) => `enc:${v}`,
  decryptSecret: (v: string) => v,
}));
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));
vi.mock("@/lib/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environments")>()),
  loadEnvironmentWithServers: async () => state.stored,
}));

// No teardown under way (lib/teardown/guard has its own tests).
vi.mock("@/lib/teardown/guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/teardown/guard")>()),
  tearingDownIn: async () => teardown.blocks,
  holdEnvironmentExclusive: async () => {},
}));
const teardown = vi.hoisted(() => ({ blocks: false, running: false }));

// Slug availability has its own scratch suite (environment-slug-scratch).
vi.mock("@/lib/environment-slug", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environment-slug")>()),
  resolveEnvironmentBySlug: async () => null,
}));

vi.mock("@/lib/db", async () => {
  const schema = await import("@/lib/db/schema");
  const rowsFor = (table: unknown): unknown[] => {
    if (table === schema.servers) {
      return Object.entries(state.placements).map(([id, placement]) => ({
        id,
        placement,
      }));
    }
    if (table === schema.users) return [{ id: OWNER_ID }];
    if (table === schema.databaseHosts) return state.hosts;
    if (table === schema.projects) {
      return [
        { key: state.projectKey, defaultServerId: state.defaultServerId },
      ];
    }
    if (table === schema.deployments) return state.deployments;
    if (table === schema.environmentServices) return state.used;
    if (table === schema.environments) {
      return [{ id: "0197f3a0-1b2c-7def-8000-0123456789e1", slug: "taken" }];
    }
    return [];
  };
  // A query builder: awaiting it yields rows; every method returns it again.
  const query = (call: Call) => {
    // biome-ignore lint/suspicious/noExplicitAny: self-referential mock builder
    const chain: any = {
      from: (table: unknown) => {
        call.table = table;
        return chain;
      },
      values: (values: unknown) => {
        call.values = values;
        return chain;
      },
      set: (values: unknown) => {
        call.values = values;
        return chain;
      },
      where: () => chain,
      innerJoin: () => chain,
      leftJoin: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      // The row lock a slug change re-reads the environment under.
      for: () => chain,
      returning: () => chain,
      // biome-ignore lint/suspicious/noThenProperty: awaitable query builder
      then: (resolve: (rows: unknown[]) => unknown, reject: () => unknown) =>
        Promise.resolve(
          call.op === "select"
            ? rowsFor(call.table)
            : [
                {
                  id: "0197f3a0-1b2c-7def-8000-0123456789e1",
                  ...(call.values as object),
                },
              ]
        ).then(resolve, reject),
    };
    return chain;
  };
  const record = (op: string) => (table?: unknown) => {
    const call: Call = { op, table };
    state.calls.push(call);
    return query(call);
  };
  const ops = {
    select: () => record("select")(),
    insert: record("insert"),
    update: record("update"),
    delete: record("delete"),
    // The project-slug advisory lock of a move.
    execute: async () => [],
  };
  return {
    db: {
      ...ops,
      transaction: async (fn: (tx: typeof ops) => unknown) => fn(ops),
    },
  };
});

const schema = await import("@/lib/db/schema");
const { createEnvironment, updateEnvironment } = await import(
  "@/server/services/environments"
);
const { updateServer } = await import("@/server/services/servers");
const accessScope = await import("@/lib/access-scope");
const { serverInputSchema, serverUpdateSchema } = await import(
  "@/lib/validation"
);

const backend = {
  backendServerId: SERVER_OPEN,
  backendServiceType: "docker",
  backendServiceName: "hris-api",
};
const databaseOn = (serverId: string) => ({
  hasDatabase: true,
  dbServerId: serverId,
  dbServiceType: "docker",
  dbServiceName: "hris-pg",
  dbType: "postgres",
  dbName: "app",
  dbBackupPath: "/backups",
});

const insertedEnvironment = () =>
  state.calls.find((c) => c.op === "insert" && c.table === schema.environments)
    ?.values as { ownerId: string | null } | undefined;

beforeEach(() => {
  state.orgRole = "engineer";
  state.signInMethod = "passkey";
  state.projectRole = "engineer";
  state.projectKey = "HRIS";
  state.defaultServerId = null;
  state.deployments = [];
  state.placements = {
    [SERVER_OPEN]: "open",
    [SERVER_RESTRICTED]: "restricted",
  };
  state.targetProjectRole = "engineer";
  state.used = [];
  state.hosts = [];
  state.stored = {
    id: ENV_ID,
    projectId: PROJECT_ID,
    ownerId: null,
    services: [
      { role: "backend", serverId: SERVER_OPEN, serviceName: "hris-api" },
    ],
  };
  state.guards = [];
  state.calls = [];
});

const newOnOpen = {
  projectId: PROJECT_ID,
  name: "Dev",
  hasDatabase: false,
  hasFrontend: false,
  ...backend,
};

describe("createEnvironment guards", () => {
  it("asks only for project:read on the target project, then placement", async () => {
    await createEnvironment(newOnOpen);
    expect(state.guards).toEqual([
      [{ projectId: PROJECT_ID }, { project: ["read"] }],
    ]);
  });

  it("is a 404 for a project the caller cannot see", async () => {
    state.projectRole = null;
    await expect(createEnvironment(newOnOpen)).rejects.toMatchObject({
      status: 404,
    });
    expect(insertedEnvironment()).toBeUndefined();
  });
});

describe("open placement: service names in use", () => {
  it("refuses a maintainer binding a service another environment uses there", async () => {
    state.used = [
      {
        environmentId: OTHER_ENV_ID,
        role: "backend",
        serverId: SERVER_OPEN,
        serviceName: "hris-api",
      },
    ];
    await expect(createEnvironment(newOnOpen)).rejects.toMatchObject({
      status: 403,
      message: "placementServiceInUse",
    });
    expect(insertedEnvironment()).toBeUndefined();
  });

  it("counts any role's service name, and only on the same server", async () => {
    state.used = [
      {
        environmentId: OTHER_ENV_ID,
        role: "db",
        serverId: SERVER_RESTRICTED,
        serviceName: "hris-api",
      },
    ];
    expect((await createEnvironment(newOnOpen)).success).toBe(true);
    state.used = [
      {
        environmentId: OTHER_ENV_ID,
        role: "frontend",
        serverId: SERVER_OPEN,
        serviceName: "hris-api",
      },
    ];
    await expect(createEnvironment(newOnOpen)).rejects.toMatchObject({
      status: 403,
    });
  });

  it("refuses a service name without the project key prefix", async () => {
    for (const name of ["api", "hris", "hris-", "hrisapi", "other-api"]) {
      state.calls = [];
      await expect(
        createEnvironment({ ...newOnOpen, backendServiceName: name })
      ).rejects.toMatchObject({
        status: 403,
        message: "placementServiceName",
      });
      expect(insertedEnvironment()).toBeUndefined();
    }
  });

  it("checks the prefix on every binding on an open server", async () => {
    await expect(
      createEnvironment({
        ...newOnOpen,
        ...databaseOn(SERVER_OPEN),
        dbServiceName: "acme-postgres",
      })
    ).rejects.toMatchObject({ status: 403, message: "placementServiceName" });
    expect(
      (
        await createEnvironment({
          ...newOnOpen,
          ...databaseOn(SERVER_OPEN),
        })
      ).success
    ).toBe(true);
  });

  it("uses the key of the project the environment is placed in", async () => {
    state.projectKey = "KESTREL";
    await expect(createEnvironment(newOnOpen)).rejects.toMatchObject({
      status: 403,
      message: "placementServiceName",
    });
    expect(
      (
        await createEnvironment({
          ...newOnOpen,
          backendServiceName: "kestrel-api",
        })
      ).success
    ).toBe(true);
  });

  it("lets a caller with server:manage bind any name", async () => {
    state.orgRole = "infra";
    expect(
      (await createEnvironment({ ...newOnOpen, backendServiceName: "api" }))
        .success
    ).toBe(true);
  });

  it("lets a caller with server:manage share a service name", async () => {
    state.orgRole = "infra";
    state.projectRole = "engineer";
    state.used = [
      {
        environmentId: OTHER_ENV_ID,
        role: "backend",
        serverId: SERVER_OPEN,
        serviceName: "hris-api",
      },
    ];
    expect((await createEnvironment(newOnOpen)).success).toBe(true);
  });
});

describe("updateEnvironment placement", () => {
  const updates = () => state.calls.filter((c) => c.op === "update");

  it("refuses moving an environment on a restricted server without server:manage", async () => {
    // Maintainer of both projects, org member: may update here, may create
    // environments there, but not place one on a restricted server.
    state.projectRole = "engineer";
    state.targetProjectRole = "engineer";
    state.stored.services = [
      { role: "backend", serverId: SERVER_RESTRICTED, serviceName: "hris-api" },
    ];
    await expect(
      updateEnvironment(ENV_ID, { projectId: TARGET_PROJECT_ID })
    ).rejects.toMatchObject({ status: 403 });
    expect(updates()).toEqual([]);
    expect(state.guards).toContainEqual([
      { projectId: TARGET_PROJECT_ID },
      { project: ["read"] },
    ]);
  });

  it("lets admins move it (restricted rule satisfied)", async () => {
    state.orgRole = "admin";
    state.projectRole = "engineer";
    state.targetProjectRole = "engineer";
    state.stored.services = [
      { role: "backend", serverId: SERVER_RESTRICTED, serviceName: "hris-api" },
    ];
    const result = await updateEnvironment(ENV_ID, {
      projectId: TARGET_PROJECT_ID,
    });
    expect(result.success).toBe(true);
  });

  it("judges a move by the role in the target project", async () => {
    state.projectRole = "engineer";
    state.targetProjectRole = "viewer";
    await expect(
      updateEnvironment(ENV_ID, { projectId: TARGET_PROJECT_ID })
    ).rejects.toMatchObject({ status: 403 });
    state.targetProjectRole = "qa";
    await expect(
      updateEnvironment(ENV_ID, { projectId: TARGET_PROJECT_ID })
    ).rejects.toMatchObject({ status: 403 });
    state.targetProjectRole = "engineer";
    // Open server, own service rows do not count as "in use".
    state.used = [
      {
        environmentId: ENV_ID,
        role: "backend",
        serverId: SERVER_OPEN,
        serviceName: "hris-api",
      },
    ];
    expect(
      (await updateEnvironment(ENV_ID, { projectId: TARGET_PROJECT_ID }))
        .success
    ).toBe(true);
  });

  it("refuses a move onto an open server whose service another environment shares", async () => {
    state.projectRole = "engineer";
    state.used = [
      {
        environmentId: OTHER_ENV_ID,
        role: "backend",
        serverId: SERVER_OPEN,
        serviceName: "hris-api",
      },
    ];
    await expect(
      updateEnvironment(ENV_ID, { projectId: TARGET_PROJECT_ID })
    ).rejects.toMatchObject({ status: 403, message: "placementServiceInUse" });
    expect(updates()).toEqual([]);
  });

  it("does not re-check placement when the project id is re-sent unchanged", async () => {
    state.projectRole = "engineer";
    state.stored.services = [
      { role: "backend", serverId: SERVER_RESTRICTED, serviceName: "hris-api" },
    ];
    const result = await updateEnvironment(ENV_ID, {
      projectId: PROJECT_ID,
      name: "Renamed",
    });
    expect(result.success).toBe(true);
  });

  describe("adding a backend", () => {
    beforeEach(() => {
      state.projectRole = "engineer";
      state.stored.services = [];
      state.used = [
        {
          environmentId: OTHER_ENV_ID,
          role: "backend",
          serverId: SERVER_OPEN,
          serviceName: "hris-api",
        },
      ];
    });

    // Adding a service is infrastructure: it needs server:manage before the
    // open-server clash rule is even reached (the clash rule binds callers
    // without it, so for an add it is unreachable, as for a frontend).
    it("is refused without server:manage, by the permission", async () => {
      await expect(
        updateEnvironment(ENV_ID, { ...backend })
      ).rejects.toMatchObject({ status: 403, message: "Forbidden" });
      expect(updates()).toEqual([]);
      expect(
        state.calls.some((c) => c.op === "select" && c.table === schema.servers)
      ).toBe(false);
    });

    it("lets a caller with server:manage share a service name, like create", async () => {
      state.orgRole = "infra";
      expect((await updateEnvironment(ENV_ID, { ...backend })).success).toBe(
        true
      );
    });
  });

  it("refuses a service-name change without server:manage", async () => {
    state.projectRole = "engineer";
    await expect(
      updateEnvironment(ENV_ID, { backendServiceName: "hris-api-2" })
    ).rejects.toMatchObject({ status: 403 });
    expect(updates()).toEqual([]);
  });

  it("checks placement of a binding change (restricted rule for infra)", async () => {
    state.orgRole = "infra";
    state.projectRole = "engineer";
    const result = await updateEnvironment(ENV_ID, {
      backendServerId: SERVER_RESTRICTED,
    });
    expect(result).toMatchObject({ success: true });
    // The placement lookup ran against the servers table.
    expect(
      state.calls.some((c) => c.op === "select" && c.table === schema.servers)
    ).toBe(true);
  });
});

describe("updateEnvironment kind and production", () => {
  const updates = () => state.calls.filter((c) => c.op === "update");
  // Deleting a production environment is for admins (server:manage), so is
  // marking one as production or un-marking it: else an engineer re-marks
  // it `dev` and deletes it.
  it("refuses an engineer a change to or from prod, with a code", async () => {
    state.projectRole = "engineer";
    for (const [from, to] of [
      ["prod", "dev"],
      ["prod", null],
      ["dev", "prod"],
      [null, "prod"],
    ] as const) {
      state.stored.kind = from;
      await expect(
        updateEnvironment(ENV_ID, { kind: to })
      ).rejects.toMatchObject({
        status: 403,
        code: "environmentKindProductionAdminOnly",
      });
    }
    expect(updates()).toEqual([]);
  });

  it("lets an engineer re-send prod unchanged, or change other kinds", async () => {
    state.projectRole = "engineer";
    state.stored.kind = "prod";
    expect(await updateEnvironment(ENV_ID, { kind: "prod" })).toMatchObject({
      success: true,
    });
    expect(await updateEnvironment(ENV_ID, { name: "X" })).toMatchObject({
      success: true,
    });
    state.stored.kind = "dev";
    expect(await updateEnvironment(ENV_ID, { kind: "release" })).toMatchObject({
      success: true,
    });
  });

  it("refuses a password-only admin a change to or from prod, with the project-admin code", async () => {
    state.orgRole = "admin";
    state.signInMethod = "password";
    state.stored.kind = "dev";
    await expect(
      updateEnvironment(ENV_ID, { kind: "prod" })
    ).rejects.toMatchObject({
      status: 403,
      code: "environmentKindProductionAdminOnly",
    });
    expect(updates()).toEqual([]);
  });

  it("lets a passkey admin mark an environment as production", async () => {
    state.orgRole = "admin";
    state.stored.kind = "dev";
    expect(await updateEnvironment(ENV_ID, { kind: "prod" })).toMatchObject({
      success: true,
    });
  });

  it("lets server:manage change it", async () => {
    for (const orgRole of ["admin", "infra"]) {
      state.orgRole = orgRole;
      state.stored.kind = "prod";
      expect(await updateEnvironment(ENV_ID, { kind: "dev" })).toMatchObject({
        success: true,
      });
    }
  });
});

describe("updateEnvironment rebinding without server:manage", () => {
  const updates = () => state.calls.filter((c) => c.op === "update");

  it("lets an engineer rebind to the project default server before any deploy", async () => {
    state.defaultServerId = SERVER_RESTRICTED;
    const result = await updateEnvironment(ENV_ID, {
      backendServerId: SERVER_RESTRICTED,
    });
    expect(result.success).toBe(true);
  });

  it("refuses the same rebind once a deploy exists", async () => {
    state.defaultServerId = SERVER_RESTRICTED;
    state.deployments = [{ id: "d1" }];
    await expect(
      updateEnvironment(ENV_ID, { backendServerId: SERVER_RESTRICTED })
    ).rejects.toMatchObject({ status: 403 });
    expect(updates()).toEqual([]);
  });

  it("refuses a rebind to a restricted server that is not the default", async () => {
    await expect(
      updateEnvironment(ENV_ID, { backendServerId: SERVER_RESTRICTED })
    ).rejects.toMatchObject({ status: 403 });
    expect(updates()).toEqual([]);
  });

  it("keeps prefix confinement on the kept names when rebinding to an open server", async () => {
    state.stored.services = [
      {
        role: "backend",
        serverId: SERVER_RESTRICTED,
        serviceName: "other-api",
      },
    ];
    await expect(
      updateEnvironment(ENV_ID, { backendServerId: SERVER_OPEN })
    ).rejects.toMatchObject({ status: 403, message: "placementServiceName" });
    expect(updates()).toEqual([]);
  });

  // The minimal payloads: only the flag and a server id, so nothing but the
  // addsService guard tells them from a server-only rebind.
  it("refuses turning on a database that does not exist yet", async () => {
    state.defaultServerId = SERVER_RESTRICTED;
    await expect(
      updateEnvironment(ENV_ID, {
        hasDatabase: true,
        dbServerId: SERVER_RESTRICTED,
      })
    ).rejects.toMatchObject({ status: 403 });
    expect(updates()).toEqual([]);
  });

  it("refuses turning on a frontend that does not exist yet", async () => {
    state.defaultServerId = SERVER_RESTRICTED;
    await expect(
      updateEnvironment(ENV_ID, {
        hasFrontend: true,
        frontendServerId: SERVER_RESTRICTED,
      })
    ).rejects.toMatchObject({ status: 403 });
    expect(updates()).toEqual([]);
  });

  it("still needs server:manage for other infra fields", async () => {
    state.defaultServerId = SERVER_RESTRICTED;
    await expect(
      updateEnvironment(ENV_ID, {
        backendServerId: SERVER_RESTRICTED,
        backendServiceName: "hris-api-2",
      })
    ).rejects.toMatchObject({ status: 403 });
    expect(updates()).toEqual([]);
  });
});

describe("createEnvironment placement", () => {
  it("refuses a contributor even on open servers", async () => {
    state.projectRole = "qa";
    await expect(createEnvironment(newOnOpen)).rejects.toMatchObject({
      status: 403,
    });
    expect(insertedEnvironment()).toBeUndefined();
  });

  it("lets a maintainer without server:manage place an environment on open servers", async () => {
    const result = await createEnvironment({
      projectId: PROJECT_ID,
      name: "Dev",
      hasDatabase: false,
      hasFrontend: false,
      ...backend,
    });
    expect(result.success).toBe(true);
    expect(insertedEnvironment()).toBeDefined();
  });

  it("refuses a maintainer without server:manage when any bound server is restricted", async () => {
    await expect(
      createEnvironment({
        projectId: PROJECT_ID,
        name: "Dev",
        hasFrontend: false,
        ...backend,
        ...databaseOn(SERVER_RESTRICTED),
      })
    ).rejects.toMatchObject({ status: 403 });
    expect(insertedEnvironment()).toBeUndefined();
  });

  it("lets an engineer place an environment on the project default server", async () => {
    state.defaultServerId = SERVER_RESTRICTED;
    const result = await createEnvironment({
      projectId: PROJECT_ID,
      name: "Dev",
      hasFrontend: false,
      ...backend,
      ...databaseOn(SERVER_RESTRICTED),
    });
    expect(result.success).toBe(true);
  });

  describe("on the restricted project default server", () => {
    beforeEach(() => {
      state.defaultServerId = SERVER_RESTRICTED;
    });
    const onDefault = (serviceName: string, extra = {}) => ({
      projectId: PROJECT_ID,
      name: "Dev",
      hasDatabase: false,
      hasFrontend: false,
      backendServerId: SERVER_RESTRICTED,
      backendServiceType: "docker",
      backendServiceName: serviceName,
      ...extra,
    });

    it("refuses a foreign-prefixed service name", async () => {
      await expect(
        createEnvironment(onDefault("other-backend"))
      ).rejects.toMatchObject({ status: 403, message: "placementServiceName" });
      expect(insertedEnvironment()).toBeUndefined();
    });

    it("refuses a registered database-host container as a plain service", async () => {
      state.hosts = [
        {
          id: "h1",
          serverId: SERVER_RESTRICTED,
          containerName: "hris-db",
          backupPath: "/b",
          label: "x",
        },
      ];
      await expect(
        createEnvironment(onDefault("hris-db"))
      ).rejects.toMatchObject({
        status: 403,
        message: "placementDatabaseHostContainer",
      });
    });

    it("refuses a name another environment uses on the server", async () => {
      state.used = [
        {
          environmentId: OTHER_ENV_ID,
          role: "backend",
          serverId: SERVER_RESTRICTED,
          serviceName: "hris-api",
        },
      ];
      await expect(
        createEnvironment(onDefault("hris-api"))
      ).rejects.toMatchObject({
        status: 403,
        message: "placementServiceInUse",
      });
    });

    it("lets a prefixed free name through", async () => {
      expect((await createEnvironment(onDefault("hris-api"))).success).toBe(
        true
      );
    });
  });

  it("refuses a viewer even on open servers", async () => {
    state.projectRole = "viewer";
    await expect(
      createEnvironment({
        projectId: PROJECT_ID,
        name: "Dev",
        hasDatabase: false,
        hasFrontend: false,
        ...backend,
      })
    ).rejects.toMatchObject({ status: 403 });
    expect(insertedEnvironment()).toBeUndefined();
  });

  it("treats a server it cannot find as restricted", async () => {
    state.placements = {};
    await expect(
      createEnvironment({
        projectId: PROJECT_ID,
        name: "Dev",
        hasDatabase: false,
        hasFrontend: false,
        ...backend,
      })
    ).rejects.toMatchObject({ status: 403 });
  });

  it("keeps today's rule on restricted servers (admin maintainer)", async () => {
    state.orgRole = "admin";
    state.projectRole = "engineer";
    const result = await createEnvironment({
      projectId: PROJECT_ID,
      name: "Dev",
      hasFrontend: false,
      ...backend,
      ...databaseOn(SERVER_RESTRICTED),
    });
    expect(result.success).toBe(true);
  });

  it("makes the creator the owner when none is given", async () => {
    await createEnvironment({
      projectId: PROJECT_ID,
      name: "Dev",
      hasDatabase: false,
      hasFrontend: false,
      ...backend,
    });
    expect(insertedEnvironment()?.ownerId).toBe(state.userId);
  });

  it("keeps an owner given in the payload", async () => {
    await createEnvironment({
      projectId: PROJECT_ID,
      name: "Dev",
      hasDatabase: false,
      hasFrontend: false,
      ownerId: OWNER_ID,
      ...backend,
    });
    expect(insertedEnvironment()?.ownerId).toBe(OWNER_ID);
  });
});

describe("server placement field", () => {
  // updateServer acts on the session's scope; its project access is not
  // what this table checks, so the scope comes from the state alone.
  let sessionScope: { mockRestore(): void } | undefined;
  beforeEach(() => {
    sessionScope = vi
      .spyOn(accessScope, "accessScopeFromSession")
      .mockImplementation(async () => ({
        userId: state.userId,
        orgRole: state.orgRole as OrgRole,
        projectRoles: {},
        seesAllProjects: false,
        strongSignIn: isStrongSignIn(state.signInMethod),
      }));
  });
  afterEach(() => sessionScope?.mockRestore());

  it("is accepted by the server schemas with the two values only", () => {
    expect(serverUpdateSchema.parse({ placement: "open" })).toEqual({
      placement: "open",
    });
    expect(serverUpdateSchema.safeParse({ placement: "public" }).success).toBe(
      false
    );
    expect(
      serverInputSchema.safeParse({
        name: "s",
        host: "h",
        username: "u",
        password: "p",
        placement: "restricted",
      }).success
    ).toBe(true);
  });

  it("can only be changed with org server:manage", async () => {
    for (const role of ["engineer", "qa", "observer"]) {
      state.orgRole = role;
      await expect(
        updateServer(SERVER_OPEN, { placement: "open" })
      ).rejects.toMatchObject({ status: 403 });
    }
    expect(state.calls).toEqual([]);
    for (const role of ["admin", "infra"]) {
      state.orgRole = role;
      const result = await updateServer(SERVER_OPEN, { placement: "open" });
      expect(result.success).toBe(true);
    }
  });

  it("changing placement reads and writes no environment rows", async () => {
    state.orgRole = "admin";
    const result = await updateServer(SERVER_OPEN, {
      placement: "restricted",
    });
    expect(result.success).toBe(true);
    // The server is read once first (for its activity row), then updated.
    expect(state.calls.map((c) => c.op)).toEqual(["select", "update"]);
    expect(state.calls[1]?.table).toBe(schema.servers);
    expect(state.calls[1]?.values).toMatchObject({ placement: "restricted" });
    const touched = state.calls.map((c) => c.table);
    expect(touched).not.toContain(schema.environments);
    expect(touched).not.toContain(schema.environmentServices);
  });
});

describe("open placement: shared database hosts", () => {
  const HOST_ID = "0197f3a0-1b2c-7def-8000-0123456789b7";
  const host = {
    id: HOST_ID,
    serverId: SERVER_OPEN,
    containerName: "acme-postgres",
    backupPath: "/var/lib/postgresql/backups",
    label: "DPLK Postgres",
  };
  const sandbox = {
    projectId: PROJECT_ID,
    name: "Sandbox 1",
    hasFrontend: false,
    backendServerId: SERVER_OPEN,
    backendServiceType: "docker",
    backendServiceName: "cnry-sandbox1-api",
    hasDatabase: true,
    dbKind: "shared",
    databaseHostId: HOST_ID,
    dbName: "cnry_sandbox1",
    dbRole: "cnry_sandbox1",
    dbPasswordVariable: "DB_PASSWORD",
  };
  const insertedDbService = () =>
    (
      state.calls.find(
        (c) => c.op === "insert" && c.table === schema.environmentServices
      )?.values as Record<string, unknown>[] | undefined
    )?.find((v) => v.role === "db");

  beforeEach(() => {
    state.projectKey = "CNRY";
    state.hosts = [host];
  });

  it("lets a maintainer without server:manage bind a <key>_ database on a registered host", async () => {
    const result = await createEnvironment({
      ...sandbox,
      // Client values for the host-derived fields are ignored.
      dbServerId: SERVER_RESTRICTED,
      dbServiceType: "systemd",
      dbServiceName: "evil",
      dbType: "mysql",
      dbBackupPath: "/etc",
    });
    expect(result.success).toBe(true);
    expect(insertedDbService()).toMatchObject({
      serverId: SERVER_OPEN,
      serviceType: "docker",
      serviceName: "acme-postgres",
      dbType: "postgres",
      dbBackupPath: "/var/lib/postgresql/backups",
      dbKind: "shared",
      databaseHostId: HOST_ID,
      dbName: "cnry_sandbox1",
      dbRole: "cnry_sandbox1",
      dbPasswordVariable: "DB_PASSWORD",
    });
  });

  it("finds the host by server and container name too", async () => {
    const { databaseHostId: _, ...byName } = sandbox;
    const result = await createEnvironment({
      ...byName,
      dbServerId: SERVER_OPEN,
      dbServiceName: "acme-postgres",
    });
    expect(result.success).toBe(true);
    expect(insertedDbService()).toMatchObject({ databaseHostId: HOST_ID });
  });

  it("refuses a database or role without the <key>_ prefix", async () => {
    for (const names of [
      { dbName: "other_db" },
      { dbRole: "hris_app" },
      { dbName: "cnry_" },
    ]) {
      state.calls = [];
      await expect(
        createEnvironment({ ...sandbox, ...names })
      ).rejects.toMatchObject({
        status: 403,
        message: "placementDatabaseName",
      });
      expect(insertedEnvironment()).toBeUndefined();
    }
  });

  it("refuses a database or role another environment on the host uses", async () => {
    const others: (Service & { environmentId: string })[][] = [
      // Bound to the host.
      [
        {
          environmentId: OTHER_ENV_ID,
          role: "db",
          serverId: SERVER_OPEN,
          serviceName: "acme-postgres",
          databaseHostId: HOST_ID,
          dbName: "cnry_sandbox1",
          dbRole: "cnry_other",
        },
      ],
      // Bound to the same container before the host was registered.
      [
        {
          environmentId: OTHER_ENV_ID,
          role: "db",
          serverId: SERVER_OPEN,
          serviceName: "acme-postgres",
          databaseHostId: null,
          dbName: "cnry_sandbox1",
        },
      ],
      // Same role name.
      [
        {
          environmentId: OTHER_ENV_ID,
          role: "db",
          serverId: SERVER_OPEN,
          serviceName: "acme-postgres",
          databaseHostId: HOST_ID,
          dbName: "cnry_other",
          dbRole: "cnry_sandbox1",
        },
      ],
      // This role is another environment's database, or its legacy login.
      [
        {
          environmentId: OTHER_ENV_ID,
          role: "db",
          serverId: SERVER_OPEN,
          serviceName: "acme-postgres",
          databaseHostId: null,
          dbName: "cnry_legacy",
          dbUser: "cnry_sandbox1",
        },
      ],
      // A database inside this one's confinement, and the other way round.
      ...["cnry_sandbox1_copy", "cnry"].map((dbName) => [
        {
          environmentId: OTHER_ENV_ID,
          role: "db",
          serverId: SERVER_OPEN,
          serviceName: "acme-postgres",
          databaseHostId: HOST_ID,
          dbName,
        },
      ]),
    ];
    for (const used of others) {
      state.used = used;
      state.calls = [];
      await expect(createEnvironment(sandbox)).rejects.toMatchObject({
        status: 403,
        message: "placementDatabaseInUse",
      });
      expect(insertedEnvironment()).toBeUndefined();
    }
    // Its own row (an update) and another database on the host don't clash.
    state.used = [
      {
        environmentId: OTHER_ENV_ID,
        role: "db",
        serverId: SERVER_OPEN,
        serviceName: "acme-postgres",
        databaseHostId: HOST_ID,
        dbName: "cnry_sandbox2",
        dbRole: "cnry_sandbox2",
      },
    ];
    expect((await createEnvironment(sandbox)).success).toBe(true);
  });

  it("refuses a role that is another environment's database name", async () => {
    state.used = [
      {
        environmentId: OTHER_ENV_ID,
        role: "db",
        serverId: SERVER_OPEN,
        serviceName: "acme-postgres",
        databaseHostId: HOST_ID,
        dbName: "cnry_app",
        dbRole: "cnry_other",
      },
    ];
    await expect(
      createEnvironment({ ...sandbox, dbRole: "cnry_app" })
    ).rejects.toMatchObject({ status: 403, message: "placementDatabaseInUse" });
  });

  it("keeps refusing an unprefixed container that is not bound as shared", async () => {
    // Registered, but a legacy binding gets no confinement, so no exception.
    await expect(
      createEnvironment({
        ...sandbox,
        dbKind: undefined,
        databaseHostId: undefined,
        dbServerId: SERVER_OPEN,
        dbServiceType: "docker",
        dbServiceName: "acme-postgres",
        dbType: "postgres",
        dbBackupPath: "/backups",
      })
    ).rejects.toMatchObject({ status: 403, message: "placementServiceName" });
    // Not registered at all.
    state.hosts = [];
    await expect(
      createEnvironment({
        ...sandbox,
        dbKind: undefined,
        databaseHostId: undefined,
        dbServerId: SERVER_OPEN,
        dbServiceType: "docker",
        dbServiceName: "zitadel-db",
        dbType: "postgres",
        dbBackupPath: "/backups",
      })
    ).rejects.toMatchObject({ status: 403, message: "placementServiceName" });
    expect(insertedEnvironment()).toBeUndefined();
  });

  it("is a 400 for a shared binding to an unregistered host", async () => {
    state.hosts = [];
    await expect(createEnvironment(sandbox)).rejects.toMatchObject({
      status: 400,
      message: "databaseHostNotFound",
    });
  });

  it("still refuses a contributor, and a host on a restricted server", async () => {
    state.projectRole = "qa";
    await expect(createEnvironment(sandbox)).rejects.toMatchObject({
      status: 403,
    });
    state.projectRole = "engineer";
    state.hosts = [{ ...host, serverId: SERVER_RESTRICTED }];
    await expect(createEnvironment(sandbox)).rejects.toMatchObject({
      status: 403,
    });
    expect(insertedEnvironment()).toBeUndefined();
  });

  it("holds callers with server:manage to the naming rule (400)", async () => {
    state.orgRole = "infra";
    await expect(
      createEnvironment({ ...sandbox, dbName: "other_db" })
    ).rejects.toMatchObject({
      status: 400,
      message: "sharedDatabaseNamePrefix",
    });
    expect((await createEnvironment(sandbox)).success).toBe(true);
  });

  it("rejects a shared binding without its role or password variable", async () => {
    for (const field of ["dbRole", "dbPasswordVariable", "dbName"] as const) {
      const { [field]: _, ...partial } = sandbox;
      expect(await createEnvironment(partial)).toMatchObject({
        success: false,
      });
    }
    expect(
      await createEnvironment({ ...sandbox, dbPasswordVariable: "db pw" })
    ).toMatchObject({ success: false });
  });

  it("needs server:manage to change a stored shared binding", async () => {
    state.stored.services = [
      ...state.stored.services,
      {
        role: "db",
        serverId: SERVER_OPEN,
        serviceName: "acme-postgres",
        serviceType: "docker",
        dbType: "postgres",
        dbBackupPath: "/var/lib/postgresql/backups",
        dbKind: "shared",
        databaseHostId: HOST_ID,
        dbName: "cnry_sandbox1",
        dbRole: "cnry_sandbox1",
      } as Service,
    ];
    await expect(
      updateEnvironment(ENV_ID, { dbName: "cnry_sandbox2" })
    ).rejects.toMatchObject({ status: 403 });
    // Re-saving the unchanged binding is fine.
    expect(
      (
        await updateEnvironment(ENV_ID, {
          dbKind: "shared",
          databaseHostId: HOST_ID,
          dbName: "cnry_sandbox1",
          dbRole: "cnry_sandbox1",
        })
      ).success
    ).toBe(true);
  });

  it("refuses binding a registered host's container other than as shared, even when prefixed", async () => {
    // A host whose container happens to carry the project prefix.
    state.hosts = [{ ...host, containerName: "cnry-db" }];
    const legacy = {
      ...sandbox,
      dbKind: undefined,
      databaseHostId: undefined,
      dbRole: undefined,
      dbPasswordVariable: undefined,
      dbServerId: SERVER_OPEN,
      dbServiceType: "docker",
      dbServiceName: "cnry-db",
      dbType: "postgres",
      dbName: "cnry_sandbox1",
      dbBackupPath: "/backups",
    };
    for (const dbKind of [undefined, "container", "external"]) {
      state.calls = [];
      await expect(
        createEnvironment({ ...legacy, dbKind })
      ).rejects.toMatchObject({
        status: 403,
        message: "placementDatabaseHostContainer",
      });
      expect(insertedEnvironment()).toBeUndefined();
    }
    // Another prefixed container on the server is still fine.
    expect(
      (await createEnvironment({ ...legacy, dbServiceName: "cnry-pg" })).success
    ).toBe(true);
    // As are callers with server:manage.
    state.orgRole = "infra";
    expect((await createEnvironment(legacy)).success).toBe(true);
  });

  it("refuses an overlapping shared database name for admins too", async () => {
    state.used = [
      {
        environmentId: OTHER_ENV_ID,
        role: "db",
        serverId: SERVER_OPEN,
        serviceName: "acme-postgres",
        databaseHostId: HOST_ID,
        dbName: "cnry_sandbox1_copy",
        dbRole: "cnry_copy",
      },
    ];
    for (const orgRole of ["admin", "infra"]) {
      state.orgRole = orgRole;
      state.calls = [];
      await expect(createEnvironment(sandbox)).rejects.toMatchObject({
        status: 403,
        message: "placementDatabaseInUse",
      });
      expect(insertedEnvironment()).toBeUndefined();
    }
    // An admin renaming a stored shared binding into the overlap is refused.
    state.stored.services = [
      ...state.stored.services,
      {
        role: "db",
        serverId: SERVER_OPEN,
        serviceName: "acme-postgres",
        serviceType: "docker",
        dbType: "postgres",
        dbBackupPath: "/var/lib/postgresql/backups",
        dbKind: "shared",
        databaseHostId: HOST_ID,
        dbName: "cnry_sandbox2",
        dbRole: "cnry_sandbox2",
      } as Service,
    ];
    await expect(
      updateEnvironment(ENV_ID, { dbName: "cnry_sandbox1" })
    ).rejects.toMatchObject({ status: 403, message: "placementDatabaseInUse" });
    // A non-overlapping rename passes.
    expect(
      (await updateEnvironment(ENV_ID, { dbName: "cnry_sandbox3" })).success
    ).toBe(true);
  });
});
