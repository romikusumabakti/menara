import { beforeEach, describe, expect, it, vi } from "vitest";

// Activity rows for server and environment changes: the action and display
// data are recorded once the write succeeded, and never carry a password or
// the clock API key (a changed secret is only "<field>Changed").

process.env.SECRETS_KEY ??= Buffer.alloc(32, 7).toString("base64");

const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const SERVER_ID = "0197f3a0-1b2c-7def-8000-0123456789c1";
const OTHER_SERVER_ID = "0197f3a0-1b2c-7def-8000-0123456789c2";
const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const PROJECT_A = "0197f3a0-1b2c-7def-8000-0123456789f1";
const PROJECT_B = "0197f3a0-1b2c-7def-8000-0123456789f2";
const OWNER_A = "0197f3a0-1b2c-7def-8000-0123456789b1";
const OWNER_B = "0197f3a0-1b2c-7def-8000-0123456789b2";
const SSH_PASSWORD = "s3cret-ssh-password";
const NEW_SSH_PASSWORD = "s3cret-new-ssh-password";
const DB_PASSWORD = "s3cret-db-password";
const CLOCK_KEY = "s3cret-clock-key";

const state = vi.hoisted(() => ({
  recorded: [] as Record<string, unknown>[],
  // Results of the next awaited selects, in order; empty rows after that.
  selects: [] as unknown[][],
  inserted: [] as unknown[],
  returned: [] as unknown[][],
  deleteResults: [] as (unknown[] | Error)[],
  txSelects: [] as unknown[][],
  // Order of the db operations, to prove a name is read before its delete.
  ops: [] as string[],
}));

vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.recorded.push(input);
  },
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
// The cores take the session's scope (accessScopeFromSession); a strong
// sign-in, as server:manage needs.
vi.mock("@/lib/access-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/access-scope")>()),
  accessScopeFromSession: vi.fn(async () => ({
    userId: USER_ID,
    orgRole: "admin",
    projectRoles: {},
    seesAllProjects: false,
    strongSignIn: true,
  })),
}));

vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireOrgPermission: async () => ({
    user: { id: USER_ID, role: "admin" },
    session: { signInMethod: "passkey" },
  }),
  requireProjectPermission: async () => ({
    session: {
      user: { id: USER_ID, role: "admin" },
      session: { signInMethod: "passkey" },
    },
    role: "engineer",
  }),
}));
const loaded = vi.hoisted(() => ({ env: undefined as unknown }));
vi.mock("@/lib/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environments")>()),
  loadEnvironmentWithServers: async () => loaded.env,
}));
vi.mock("@/lib/ssh-keys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ssh-keys")>()),
  ensureCurrentKey: async () => ({ id: "key-1" }),
}));

// A drizzle query: every builder method returns itself and awaiting it
// yields `result()`.
function query(result: () => unknown) {
  const q: unknown = new Proxy(() => {}, {
    get: (_, prop) =>
      prop === "then"
        ? (
            resolve: (v: unknown) => unknown,
            reject: (e: unknown) => unknown
          ) => {
            try {
              return Promise.resolve(result()).then(resolve, reject);
            } catch (error) {
              return Promise.reject(error).then(resolve, reject);
            }
          }
        : () => q,
  });
  return q;
}
// A queued Error makes that select throw (a failing name lookup).
const nextSelect = (queue: unknown[][]) => () => {
  state.ops.push("select");
  const next = queue.shift() ?? [];
  if (next instanceof Error) throw next;
  return next;
};
vi.mock("@/lib/db", () => {
  const executor = {
    select: () => query(nextSelect(state.selects)),
    insert: () => ({
      values: (v: unknown) => {
        state.inserted.push(v);
        return query(() => state.returned.shift() ?? []);
      },
    }),
    update: () => query(() => state.returned.shift() ?? []),
    execute: async () => [],
    delete: () =>
      query(() => {
        state.ops.push("delete");
        const next = state.deleteResults.shift() ?? [{ id: "x" }];
        if (next instanceof Error) throw next;
        return next;
      }),
  };
  return {
    db: {
      ...executor,
      transaction: async (fn: (tx: unknown) => unknown) =>
        fn({
          ...executor,
          select: () => query(nextSelect(state.txSelects)),
        }),
    },
  };
});

const { createServer, updateServer, deleteServer, bulkDeleteServers } =
  await import("@/server/services/servers");
const { createEnvironment, updateEnvironment, recordEnvironmentUpdate } =
  await import("@/server/services/environments");

function noSecrets() {
  const all = JSON.stringify(state.recorded);
  for (const secret of [
    SSH_PASSWORD,
    NEW_SSH_PASSWORD,
    DB_PASSWORD,
    CLOCK_KEY,
  ]) {
    expect(all).not.toContain(secret);
  }
}

beforeEach(() => {
  state.recorded.length = 0;
  state.selects.length = 0;
  state.txSelects.length = 0;
  state.inserted.length = 0;
  state.returned.length = 0;
  state.deleteResults.length = 0;
  state.ops.length = 0;
});

describe("server activity", () => {
  it("records a created server without its password", async () => {
    state.returned.push([
      {
        id: SERVER_ID,
        name: "ACME Host",
        host: "10.0.0.5",
        username: "ops",
        auth: "password",
        placement: "restricted",
        infraOnly: false,
        sshFrom: null,
        password: "ciphertext",
      },
    ]);
    const result = await createServer({
      name: "ACME Host",
      host: "10.0.0.5",
      username: "ops",
      password: SSH_PASSWORD,
    });
    expect(result.success).toBe(true);
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "server.created",
        entityType: "server",
        entityId: SERVER_ID,
        data: {
          server: "ACME Host",
          host: "10.0.0.5",
          username: "ops",
          auth: "password",
          placement: "restricted",
          infraOnly: "false",
        },
      },
    ]);
    noSecrets();
  });

  const before = {
    name: "ACME Host",
    host: "10.0.0.5",
    username: "ops",
    sftpRoot: "/",
    placement: "restricted",
    infraOnly: false,
    auth: "password",
  };

  it("records changed fields and passwordChanged, never the password", async () => {
    state.selects.push([before]);
    state.returned.push([{ id: SERVER_ID }]);
    const result = await updateServer(SERVER_ID, {
      name: "ACME Host 2",
      password: NEW_SSH_PASSWORD,
    });
    expect(result.success).toBe(true);
    expect(state.recorded).toEqual([
      expect.objectContaining({
        actorId: USER_ID,
        action: "server.updated",
        entityType: "server",
        entityId: SERVER_ID,
        data: {
          server: "ACME Host 2",
          changed: "name,password",
          nameFrom: "ACME Host",
          nameTo: "ACME Host 2",
          passwordChanged: "true",
        },
      }),
    ]);
    noSecrets();
  });

  it("flags a cleared host key pin when the host moves", async () => {
    // A key server: a password server's move needs the password again.
    state.selects.push([{ ...before, auth: "key" }]);
    state.txSelects.push([{ host: "10.0.0.5", auth: "key" }]);
    state.returned.push([{ id: SERVER_ID }]);
    await updateServer(SERVER_ID, { host: "10.0.0.6" });
    expect(state.recorded[0]?.data).toEqual({
      server: "ACME Host",
      changed: "host",
      hostFrom: "10.0.0.5",
      hostTo: "10.0.0.6",
      hostKeyCleared: "true",
    });
  });

  it("records nothing when the save changes nothing", async () => {
    state.selects.push([before]);
    state.returned.push([{ id: SERVER_ID }]);
    await updateServer(SERVER_ID, { name: "ACME Host" });
    expect(state.recorded).toEqual([]);
  });

  it("records a deleted server by name", async () => {
    state.selects.push([{ name: "ACME Host" }]);
    const result = await deleteServer(SERVER_ID);
    expect(result.success).toBe(true);
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "server.deleted",
        entityType: "server",
        entityId: SERVER_ID,
        data: { server: "ACME Host" },
      },
    ]);
  });

  it("reads the name before the delete", async () => {
    state.selects.push([{ name: "ACME Host" }]);
    await deleteServer(SERVER_ID);
    expect(state.ops).toEqual(["select", "delete"]);
  });

  it("bulk delete reads the names before the first delete", async () => {
    state.selects.push([{ id: SERVER_ID, name: "ACME One" }]);
    await bulkDeleteServers([SERVER_ID]);
    expect(state.ops).toEqual(["select", "delete"]);
  });

  it("bulk delete still deletes when the name lookup fails", async () => {
    state.selects.push(new Error("lookup down") as never);
    const result = await bulkDeleteServers([SERVER_ID]);
    expect(result).toMatchObject({ success: true, deleted: 1 });
    expect(state.recorded[0]).toMatchObject({
      action: "server.bulkDeleted",
      data: { servers: SERVER_ID, count: 1 },
    });
  });

  it("bulk delete caps a long list of names", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `id-${i}`);
    state.selects.push(
      ids.map((id) => ({ id, name: `ACME Server Number ${id}` }))
    );
    await bulkDeleteServers(ids);
    const names = String(
      (state.recorded[0]?.data as Record<string, unknown>)?.servers
    );
    expect(names.length).toBeLessThanOrEqual(201);
    expect(names.endsWith("…")).toBe(true);
  });

  it("records no row for a server still in use", async () => {
    state.selects.push([{ name: "ACME Host" }]);
    state.deleteResults.push(Object.assign(new Error("fk"), { code: "23503" }));
    const result = await deleteServer(SERVER_ID);
    expect(result.success).toBe(false);
    expect(state.recorded).toEqual([]);
  });

  it("writes one bulk row naming only the servers actually deleted", async () => {
    state.selects.push([
      { id: SERVER_ID, name: "ACME One" },
      { id: OTHER_SERVER_ID, name: "ACME Two" },
    ]);
    state.deleteResults.push(
      [{ id: SERVER_ID }],
      Object.assign(new Error("fk"), { code: "23503" })
    );
    const result = await bulkDeleteServers([SERVER_ID, OTHER_SERVER_ID]);
    expect(result).toMatchObject({ success: true, deleted: 1 });
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "server.bulkDeleted",
        entityType: "server",
        data: { servers: "ACME One", count: 1 },
      },
    ]);
  });

  it("writes no bulk row when nothing was deleted", async () => {
    state.selects.push([{ id: SERVER_ID, name: "ACME One" }]);
    state.deleteResults.push(Object.assign(new Error("fk"), { code: "23503" }));
    await bulkDeleteServers([SERVER_ID]);
    expect(state.recorded).toEqual([]);
  });
});

describe("environment.created", () => {
  it("records the legacy-form create with names, not secrets", async () => {
    // The insert returns the environment, then the (empty) service rows.
    state.returned.push([
      {
        id: ENV_ID,
        name: "ACME Staging",
        projectId: PROJECT_A,
        kind: "dev",
        ownerId: OWNER_A,
      },
    ]);
    // slug lookup, project name, owner name (validation selects come first).
    state.selects.push(
      [],
      [],
      [],
      [],
      [{ name: "ACME Alpha" }],
      [{ name: "Rina" }]
    );
    const result = await createEnvironment({
      projectId: PROJECT_A,
      name: "ACME Staging",
      kind: "dev",
      hasDatabase: false,
      hasFrontend: false,
      backendServerId: SERVER_ID,
      backendServiceType: "docker",
      backendServiceName: "acme-api",
      backendMockTimeApiUrl: "https://clock.example.com/clock",
      backendMockTimeApiKey: CLOCK_KEY,
    });
    expect(result.success).toBe(true);
    expect(state.recorded).toEqual([
      {
        actorId: USER_ID,
        action: "environment.created",
        entityType: "environment",
        entityId: ENV_ID,
        data: {
          environment: "ACME Staging",
          project: "ACME Alpha",
          kind: "dev",
          owner: "Rina",
        },
      },
    ]);
    noSecrets();
  });
});

describe("failing name lookups", () => {
  const input = {
    projectId: PROJECT_A,
    name: "ACME Staging",
    hasDatabase: false,
    hasFrontend: false,
    backendServerId: SERVER_ID,
    backendServiceType: "docker",
    backendServiceName: "acme-api",
  };

  it("never fail a create that already landed", async () => {
    state.returned.push([
      {
        id: ENV_ID,
        name: "ACME Staging",
        projectId: PROJECT_A,
        ownerId: OWNER_A,
      },
    ]);
    state.selects.push([], [], [], [], new Error("lookup down") as never);
    const result = await createEnvironment(input);
    expect(result.success).toBe(true);
    expect(state.recorded[0]).toMatchObject({ action: "environment.created" });
  });

  it("never fail an update that already landed", async () => {
    state.selects.push(new Error("lookup down") as never);
    await expect(
      recordEnvironmentUpdate({
        actorId: USER_ID,
        stored: {
          id: ENV_ID,
          name: "ACME Staging",
          projectId: PROJECT_A,
          ownerId: OWNER_A,
          services: [],
        } as never,
        input: { ownerId: OWNER_B } as never,
        updated: { id: ENV_ID, name: "ACME Staging" } as never,
        addedRoles: [],
        removedRoles: [],
      })
    ).resolves.toBeUndefined();
  });
});

describe("updateEnvironment records its change", () => {
  const stored = {
    id: ENV_ID,
    name: "ACME Staging",
    slug: "acme",
    kind: "dev",
    url: null,
    projectId: PROJECT_A,
    ownerId: OWNER_A,
    services: [{ role: "backend", serverId: SERVER_ID }],
  };

  it("writes exactly one environment.updated row for a rename", async () => {
    loaded.env = stored;
    state.returned.push([{ id: ENV_ID, name: "ACME QA", slug: "acme" }]);
    const result = await updateEnvironment(ENV_ID, { name: "ACME QA" });
    expect(result.success).toBe(true);
    expect(state.recorded).toHaveLength(1);
    expect(state.recorded[0]).toMatchObject({
      action: "environment.updated",
      entityId: ENV_ID,
      data: { nameFrom: "ACME Staging", nameTo: "ACME QA" },
    });
  });

  it("records a backend added on update as servicesAdded", async () => {
    loaded.env = { ...stored, services: [] };
    state.returned.push([{ id: ENV_ID, name: "ACME QA", slug: "acme" }]);
    const result = await updateEnvironment(ENV_ID, {
      name: "ACME QA",
      backendServerId: SERVER_ID,
      backendServiceType: "docker",
      backendServiceName: "api",
    });
    expect(result.success).toBe(true);
    expect(state.recorded[0]).toMatchObject({
      action: "environment.updated",
      data: { servicesAdded: "backend" },
    });
  });

  it("writes nothing when the environment is not found", async () => {
    loaded.env = undefined;
    const result = await updateEnvironment(ENV_ID, { name: "ACME QA" });
    expect(result.success).toBe(false);
    expect(state.recorded).toEqual([]);
  });
});

describe("environment.updated", () => {
  const stored = {
    id: ENV_ID,
    name: "ACME Staging",
    kind: "dev",
    url: "https://staging.example.com",
    projectId: PROJECT_A,
    ownerId: OWNER_A,
    services: [
      { role: "db", dbPassword: DB_PASSWORD },
      { role: "backend", mockTimeApiKey: CLOCK_KEY },
    ],
  };
  const run = (
    input: Record<string, unknown>,
    extra: { addedRoles?: string[]; removedRoles?: string[] } = {}
  ) =>
    recordEnvironmentUpdate({
      actorId: USER_ID,
      stored: stored as never,
      input: input as never,
      updated: { id: ENV_ID, name: "ACME Staging" } as never,
      addedRoles: (extra.addedRoles ?? []) as never,
      removedRoles: (extra.removedRoles ?? []) as never,
    });

  it("records name, kind and url as from/to", async () => {
    await run({ name: "ACME QA", kind: "prod", url: null });
    expect(state.recorded[0]).toMatchObject({
      actorId: USER_ID,
      action: "environment.updated",
      entityType: "environment",
      entityId: ENV_ID,
      data: {
        environment: "ACME Staging",
        changed: "name,kind,url",
        nameFrom: "ACME Staging",
        nameTo: "ACME QA",
        kindFrom: "dev",
        kindTo: "prod",
        urlFrom: "https://staging.example.com",
        urlTo: "",
      },
    });
  });

  it("names the project move and the new owner, not ids", async () => {
    // Order: project from, project to, owner from, owner to.
    state.selects.push(
      [{ name: "ACME Alpha" }],
      [{ name: "ACME Beta" }],
      [{ name: "Rina" }],
      [{ name: "Budi" }]
    );
    await run({ projectId: PROJECT_B, ownerId: OWNER_B });
    expect(state.recorded[0]?.data).toMatchObject({
      changed: "owner,project",
      projectFrom: "ACME Alpha",
      projectTo: "ACME Beta",
      ownerFrom: "Rina",
      ownerTo: "Budi",
    });
    expect(JSON.stringify(state.recorded)).not.toContain(PROJECT_B);
    expect(JSON.stringify(state.recorded)).not.toContain(OWNER_B);
  });

  it("flags changed secrets without a value", async () => {
    await run({
      dbPassword: "s3cret-db-password-2",
      backendMockTimeApiKey: "s3cret-clock-key-2",
    });
    expect(state.recorded[0]?.data).toEqual({
      environment: "ACME Staging",
      changed: "dbPassword,backendMockTimeApiKey",
      dbPasswordChanged: "true",
      backendMockTimeApiKeyChanged: "true",
    });
    noSecrets();
    expect(JSON.stringify(state.recorded)).not.toContain("-2");
  });

  it("lists the roles of added and removed services", async () => {
    await run({}, { addedRoles: ["frontend"], removedRoles: ["db"] });
    expect(state.recorded[0]?.data).toEqual({
      environment: "ACME Staging",
      servicesAdded: "frontend",
      servicesRemoved: "db",
    });
  });

  it("records a database server move alone, naming both servers", async () => {
    const withDb = {
      ...stored,
      services: [
        {
          role: "db",
          serverId: SERVER_ID,
          serviceName: "acme-db",
          dbName: "acme",
          dbUser: null,
          dbPasswordVariable: null,
          databaseHostId: null,
        },
        { role: "backend", serverId: SERVER_ID, serviceName: "acme-api" },
      ],
    };
    state.selects.push([{ name: "ACME Host" }], [{ name: "ACME Host 2" }]);
    await recordEnvironmentUpdate({
      actorId: USER_ID,
      stored: withDb as never,
      input: { dbServerId: OTHER_SERVER_ID } as never,
      updated: { id: ENV_ID, name: "ACME Staging" } as never,
      addedRoles: [],
      removedRoles: [],
    });
    expect(state.recorded).toHaveLength(1);
    expect(state.recorded[0]?.data).toEqual({
      environment: "ACME Staging",
      changed: "dbServer",
      dbServerFrom: "ACME Host",
      dbServerTo: "ACME Host 2",
    });
    expect(JSON.stringify(state.recorded)).not.toContain(OTHER_SERVER_ID);
  });

  it("records other service fields, never a password or key", async () => {
    const withServices = {
      ...stored,
      services: [
        {
          role: "db",
          serverId: SERVER_ID,
          serviceName: "acme-db",
          dbName: "acme",
          dbUser: "ops",
          dbPassword: DB_PASSWORD,
          dbPasswordVariable: "ACME_DB_PASSWORD",
        },
        {
          role: "backend",
          serverId: SERVER_ID,
          serviceName: "acme-api",
          mockTimeApiUrl: "https://clock.example.com/a",
          mockTimeApiKey: CLOCK_KEY,
        },
      ],
    };
    await recordEnvironmentUpdate({
      actorId: USER_ID,
      stored: withServices as never,
      input: {
        dbName: "acme2",
        dbUser: "root",
        dbPasswordVariable: "ACME_DB_PW",
        backendServiceName: "acme-api-2",
        backendMockTimeApiUrl: "https://clock.example.com/b",
      } as never,
      updated: { id: ENV_ID, name: "ACME Staging" } as never,
      addedRoles: [],
      removedRoles: [],
    });
    expect(state.recorded[0]?.data).toMatchObject({
      changed:
        "dbName,dbUser,dbPasswordVariable,backendServiceName,backendMockTimeApiUrl",
      dbNameFrom: "acme",
      dbNameTo: "acme2",
      dbUserFrom: "ops",
      dbUserTo: "root",
      backendServiceNameFrom: "acme-api",
      backendServiceNameTo: "acme-api-2",
    });
    const data = state.recorded[0]?.data as Record<string, string>;
    expect(data).not.toHaveProperty("dbPasswordVariableTo");
    expect(data).not.toHaveProperty("backendMockTimeApiUrlTo");
    noSecrets();
  });

  it("keeps credentials out of the logged url", async () => {
    await recordEnvironmentUpdate({
      actorId: USER_ID,
      stored: {
        ...stored,
        url: "https://user:hunter2@staging.example.com",
      } as never,
      input: { url: "https://user:hunter3@staging.example.com/x" } as never,
      updated: { id: ENV_ID, name: "ACME Staging" } as never,
      addedRoles: [],
      removedRoles: [],
    });
    const all = JSON.stringify(state.recorded);
    expect(all).not.toContain("hunter");
    expect(state.recorded[0]?.data).toMatchObject({
      urlFrom: "https://staging.example.com",
      urlTo: "https://staging.example.com/x",
    });
  });

  it("records nothing for an unchanged save or a slug-only edit", async () => {
    await run({
      name: "ACME Staging",
      slug: "renamed",
      dbPassword: DB_PASSWORD,
    });
    expect(state.recorded).toEqual([]);
  });
});
