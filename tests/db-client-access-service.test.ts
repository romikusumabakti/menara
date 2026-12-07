import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { IntlMessageFormat } from "intl-messageformat";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import { locales } from "@/i18n/locales";

// DB client access per environment (spec Goal 2): who may switch it (org
// server:manage only), the order of enabling (login, the environment's
// database, preflight, then the row), a failed preflight leaving nothing
// behind, a shared binding provisioning nothing, disabling (row off first,
// then the login and its grant records), the per-database grants of both
// logins, and that no password reaches a response, an activity row or an
// error. The database server and Menara's database are faked at their
// module boundaries; the SQL itself runs in
// tests/db-client-provision-scratch.test.ts.

process.env.SECRETS_KEY ??= randomBytes(32).toString("base64");

const RW_PW = "RwSecret0123456789abcdefABCDEFgh";
const RO_PW = "RoSecret0123456789abcdefABCDEFgh";
const DW_PW = "DwSecret0123456789abcdefABCDEFgh";
const ADMIN_PW = "fictional-admin-Pw-31";
const BINDING_PW = "fictional-binding-Pw-77";
const ENV_ID = "0197f3a0-1b2c-7def-8000-00000000e0e1";
const SVC_ID = "0197f3a0-1b2c-7def-8000-00000000e0f1";

const state = vi.hoisted(() => ({
  role: "admin",
  locked: {} as Record<string, unknown>,
  sets: [] as Record<string, unknown>[],
  activity: [] as unknown[],
  granted: new Set<string>(),
  tearingDown: false,
  // What the server lists for the environment's database location.
  listed: [] as string[],
  listings: 0,
  // Other environments' databases bound to the same database location.
  others: [] as string[],
  // The final row write of an enable fails (a lost connection, say).
  failUpdate: false,
}));

vi.mock("@/lib/authz", async () => {
  const { canOrg } = await import("@/lib/permissions");
  const { ForbiddenError } = await import("@/lib/access-scope");
  return {
    requireProjectPermission: vi.fn(async () => ({
      session: {
        user: { id: "00000000-0000-7000-8000-00000000a001", role: state.role },
        session: { signInMethod: "passkey" },
      },
    })),
    requireOrgGrant: vi.fn(
      (
        session: { user: { role: string } },
        perms: Record<string, string[]>
      ) => {
        if (!canOrg(session.user.role, perms)) throw new ForbiddenError();
      }
    ),
  };
});

// A drizzle-shaped fake: selects answer the locked row, updates merge what
// they set into it.
function chain(kind: "select" | "update") {
  let set: Record<string, unknown> = {};
  const c: Record<string, unknown> = {};
  for (const m of ["from", "where", "for", "limit", "returning"]) {
    c[m] = () => c;
  }
  c.set = (values: Record<string, unknown>) => {
    set = values;
    state.sets.push(values);
    return c;
  };
  // biome-ignore lint/suspicious/noThenProperty: awaitable like a drizzle query
  c.then = (
    resolve: (v: unknown) => unknown,
    reject: (e: unknown) => unknown
  ) => {
    if (kind === "update" && state.failUpdate && "dbClientEnabled" in set) {
      return Promise.reject(new Error(`connection lost ${RW_PW}`)).then(
        resolve,
        reject
      );
    }
    if (kind === "update") Object.assign(state.locked, set);
    return Promise.resolve([{ ...state.locked, id: SVC_ID }]).then(
      resolve,
      reject
    );
  };
  return c;
}
vi.mock("@/lib/db", () => {
  const db = {
    select: () => chain("select"),
    update: () => chain("update"),
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  };
  return { db };
});

vi.mock("@/lib/db-client/grants", () => ({
  isDatabaseGranted: vi.fn(
    async (serviceId: string, database: string, kind: string) =>
      state.granted.has(`${serviceId}|${database}|${kind}`)
  ),
  recordDatabaseGrant: vi.fn(
    async (serviceId: string, database: string, kind: string) => {
      state.granted.add(`${serviceId}|${database}|${kind}`);
    }
  ),
  forgetGrants: vi.fn(async (serviceId: string, kind: string) => {
    for (const key of state.granted) {
      if (key.startsWith(`${serviceId}|`) && key.endsWith(`|${kind}`)) {
        state.granted.delete(key);
      }
    }
  }),
}));

const provision = vi.hoisted(() => ({
  enableDbClientLogin: vi.fn(),
  grantDbClientDatabase: vi.fn(),
  disableDbClientLogin: vi.fn(),
  preflightLogin: vi.fn(),
}));
vi.mock("@/lib/db-client/provision", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db-client/provision")>()),
  ...provision,
}));
const closeDbClientSessions = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/db-client/registry", () => ({ closeDbClientSessions }));
const grantRead = vi.hoisted(() => vi.fn());
vi.mock("@/lib/assistant-db/provision", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant-db/provision")>()),
  grantAssistantDbDatabase: grantRead,
}));
vi.mock("@/lib/db-client/ssh-pool", () => ({
  acquireSsh: vi.fn(async () => ({ client: {}, release: vi.fn() })),
}));

const environment = vi.hoisted(() => ({
  service: {} as Record<string, unknown>,
}));
vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: vi.fn(async () => ({
    id: ENV_ID,
    services: [environment.service],
  })),
  environmentName: vi.fn(async () => "Kestrel QA"),
}));
vi.mock("@/lib/activity", () => ({
  recordActivity: vi.fn(async (row: unknown) => {
    state.activity.push(row);
  }),
}));
vi.mock("@/lib/teardown/guard", () => ({
  tearingDownIn: vi.fn(async () => state.tearingDown),
}));
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));
vi.mock("@/lib/variables/repository", () => ({
  getVariable: vi.fn(async () => ({
    kind: "secret",
    value: "ciphertext",
  })),
}));
vi.mock("@/lib/variables/managed-env", () => ({
  decodeVariableValue: () => BINDING_PW,
}));
vi.mock("@/server/services/databases", () => ({
  probeServerDatabases: vi.fn(async () => {
    state.listings++;
    return state.listed.map((name) => ({ name }));
  }),
}));
vi.mock("@/lib/db-client/co-located", () => ({
  coLocatedDatabaseNames: vi.fn(async () => state.others),
}));
vi.mock("@/server/services/previous-copy-guards", () => ({
  // The bookkeeping records no previous copy here.
  withoutRestoreArtifacts: async (_env: unknown, entries: unknown[]) => entries,
}));

const svc = await import("@/server/services/db-client-access");
const provision_ = await import("@/lib/db-client/provision");
const { decryptSecret } = await import("@/lib/secrets");

const dbService = (over: Record<string, unknown> = {}) => ({
  id: SVC_ID,
  environmentId: ENV_ID,
  role: "db",
  serverId: "0197f3a0-1b2c-7def-8000-00000000e0b1",
  serviceType: "docker",
  serviceName: "kestrel-db",
  dbType: "postgres",
  dbName: "kestrel_qa",
  dbUser: null,
  dbPassword: null,
  dbKind: "container",
  databaseHostId: null,
  dbRole: null,
  dbPasswordVariable: null,
  assistantDbEnabled: false,
  assistantDbLogin: null,
  assistantDbPassword: null,
  dbClientEnabled: false,
  dbClientLogin: null,
  dbClientPassword: null,
  dbClientDataLogin: null,
  dbClientDataPassword: null,
  dbClientEnabledAt: null,
  dbClientTrustServerCertificate: true,
  server: {
    id: "0197f3a0-1b2c-7def-8000-00000000e0b1",
    host: "db.example.invalid",
    username: "ops",
    password: "fictional-ssh-pw",
    auth: "password",
    preflight: null,
  },
  ...over,
});

beforeEach(() => {
  state.role = "admin";
  state.sets = [];
  state.activity = [];
  state.granted = new Set();
  state.listings = 0;
  state.others = [];
  state.failUpdate = false;
  state.listed = [
    "kestrel_qa",
    "kestrel_reports",
    `odd "name']`,
    "kestrel_qa__previous",
    "kestrel_qa__restoring_20261207093000",
  ];
  state.tearingDown = false;
  environment.service = dbService();
  state.locked = {
    ...environment.service,
    enabled: false,
    login: null,
    dataLogin: null,
  };
  for (const fn of Object.values(provision)) fn.mockReset();
  grantRead.mockReset();
  provision.enableDbClientLogin.mockImplementation(
    async (_s: unknown, opts: { kind?: string }) =>
      opts.kind === "data"
        ? { login: "menara_dw_kestrel_qa", password: DW_PW }
        : { login: "menara_rw_kestrel_qa", password: RW_PW }
  );
  provision.grantDbClientDatabase.mockResolvedValue(undefined);
  provision.disableDbClientLogin.mockResolvedValue(undefined);
  provision.preflightLogin.mockResolvedValue({ ok: true, trustAuth: false });
});

const codeOf = (e: unknown) => (e as { code?: string }).code;
const noSecret = (value: unknown) => {
  const text = JSON.stringify(value);
  for (const secret of [RW_PW, DW_PW, RO_PW, ADMIN_PW, BINDING_PW]) {
    expect(text).not.toContain(secret);
  }
};

describe("enableDbClient / disableDbClient", () => {
  for (const role of ["engineer", "qa", "member"]) {
    it(`refuses ${role} before any server call`, async () => {
      state.role = role;
      await expect(svc.enableDbClient(ENV_ID)).rejects.toMatchObject({
        status: 403,
      });
      await expect(svc.disableDbClient(ENV_ID)).rejects.toMatchObject({
        status: 403,
      });
      expect(provision.enableDbClientLogin).not.toHaveBeenCalled();
      expect(provision.disableDbClientLogin).not.toHaveBeenCalled();
    });
  }

  it("admin: makes the login, grants the environment's database, proves it, then stores it", async () => {
    const access = await svc.enableDbClient(ENV_ID);
    expect(access).toEqual({
      enabled: true,
      login: "menara_rw_kestrel_qa",
      dataLogin: "menara_dw_kestrel_qa",
      enabledAt: expect.any(String),
      shared: false,
    });
    expect(provision.grantDbClientDatabase).toHaveBeenCalledWith(
      expect.objectContaining({ id: SVC_ID }),
      expect.objectContaining({
        login: "menara_rw_kestrel_qa",
        database: "kestrel_qa",
      })
    );
    const [preflightInput] = provision.preflightLogin.mock.calls[0] ?? [];
    expect(preflightInput).toMatchObject({
      database: "kestrel_qa",
      creds: { user: "menara_rw_kestrel_qa", password: RW_PW },
    });
    const stored = state.sets.find((s) => "dbClientPassword" in s);
    expect(stored?.dbClientPassword).not.toBe(RW_PW);
    expect(decryptSecret(stored?.dbClientPassword as string)).toBe(RW_PW);
    expect(state.granted.has(`${SVC_ID}|kestrel_qa|full`)).toBe(true);
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "environment.dbClientAccess",
        data: { environment: "Kestrel QA", enabled: "true" },
      }),
    ]);
    noSecret(access);
    noSecret(state.activity);
  });

  it("infra may enable too", async () => {
    state.role = "infra";
    await expect(svc.enableDbClient(ENV_ID)).resolves.toMatchObject({
      enabled: true,
    });
  });

  it("the same toggle makes the data login too: granted, proved, stored encrypted", async () => {
    await svc.enableDbClient(ENV_ID);
    expect(provision.enableDbClientLogin).toHaveBeenCalledWith(
      expect.objectContaining({ id: SVC_ID }),
      expect.objectContaining({ kind: "data", ownLogin: null })
    );
    expect(provision.grantDbClientDatabase).toHaveBeenCalledWith(
      expect.objectContaining({ id: SVC_ID }),
      expect.objectContaining({
        login: "menara_dw_kestrel_qa",
        database: "kestrel_qa",
        kind: "data",
        fullLogin: "menara_rw_kestrel_qa",
      })
    );
    expect(
      provision.preflightLogin.mock.calls.map(
        ([input]) => (input as { creds: { user: string } }).creds.user
      )
    ).toEqual(["menara_rw_kestrel_qa", "menara_dw_kestrel_qa"]);
    const stored = state.sets.find((s) => "dbClientDataPassword" in s);
    expect(stored?.dbClientDataLogin).toBe("menara_dw_kestrel_qa");
    expect(stored?.dbClientDataPassword).not.toBe(DW_PW);
    expect(decryptSecret(stored?.dbClientDataPassword as string)).toBe(DW_PW);
    expect(state.granted.has(`${SVC_ID}|kestrel_qa|data`)).toBe(true);
  });

  it("re-enabling adopts both logins with their stored passwords", async () => {
    state.locked = {
      ...state.locked,
      enabled: true,
      login: "menara_rw_kestrel_qa",
      dataLogin: "menara_dw_kestrel_qa",
    };
    environment.service = dbService({
      dbClientEnabled: true,
      dbClientLogin: "menara_rw_kestrel_qa",
      dbClientPassword: RW_PW,
      dbClientDataLogin: "menara_dw_kestrel_qa",
      dbClientDataPassword: DW_PW,
    });
    await svc.enableDbClient(ENV_ID);
    expect(provision.enableDbClientLogin.mock.calls.map(([, o]) => o)).toEqual([
      expect.objectContaining({
        kind: "full",
        ownLogin: "menara_rw_kestrel_qa",
        password: RW_PW,
      }),
      expect.objectContaining({
        kind: "data",
        ownLogin: "menara_dw_kestrel_qa",
        password: DW_PW,
      }),
    ]);
  });

  it("a failed data-login preflight drops both new logins again", async () => {
    provision.preflightLogin
      .mockResolvedValueOnce({ ok: true, trustAuth: false })
      .mockResolvedValueOnce({
        ok: false,
        code: "dbClientTrustAuth",
        params: { database: "kestrel_qa" },
      });
    const failed = await svc.enableDbClient(ENV_ID).catch((e: unknown) => e);
    expect(codeOf(failed)).toBe("dbClientTrustAuth");
    expect(
      provision.disableDbClientLogin.mock.calls
        .map(([, o]) => (o as { login: string }).login)
        .sort()
    ).toEqual(["menara_dw_kestrel_qa", "menara_rw_kestrel_qa"]);
    expect(state.sets).toEqual([]);
  });

  it("a refused data login (name taken) drops the new full login, refuses coded", async () => {
    provision.enableDbClientLogin.mockImplementation(
      async (_s: unknown, opts: { kind?: string }) => {
        if (opts.kind === "data") {
          throw new provision_.DbClientLoginRefused("menara_dw_kestrel_qa");
        }
        return { login: "menara_rw_kestrel_qa", password: RW_PW };
      }
    );
    const failed = await svc.enableDbClient(ENV_ID).catch((e: unknown) => e);
    expect(codeOf(failed)).toBe("dbClientLoginExists");
    expect(provision.disableDbClientLogin.mock.calls.map(([, o]) => o)).toEqual(
      [expect.objectContaining({ login: "menara_rw_kestrel_qa" })]
    );
    expect(state.sets).toEqual([]);
  });

  it("a failed preflight drops a new login again and refuses with its code", async () => {
    provision.preflightLogin.mockResolvedValue({
      ok: false,
      code: "dbClientTrustAuth",
      params: { database: "kestrel_qa" },
    });
    const failed = await svc.enableDbClient(ENV_ID).catch((e: unknown) => e);
    expect(codeOf(failed)).toBe("dbClientTrustAuth");
    expect(provision.disableDbClientLogin).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ login: "menara_rw_kestrel_qa" })
    );
    expect(state.sets).toEqual([]);
    expect(state.activity).toEqual([]);
  });

  it("a refused grant on the environment's database (TRUSTWORTHY) drops a new login again", async () => {
    environment.service = dbService({ dbType: "mssql", dbPassword: ADMIN_PW });
    const { dbClientTrustworthy } = await import("@/lib/db-client/provision");
    provision.grantDbClientDatabase.mockRejectedValue(
      dbClientTrustworthy("kestrel_qa")
    );
    const failed = await svc.enableDbClient(ENV_ID).catch((e: unknown) => e);
    expect(codeOf(failed)).toBe("dbClientTrustworthy");
    expect(provision.disableDbClientLogin).toHaveBeenCalledTimes(1);
    expect(provision.preflightLogin).not.toHaveBeenCalled();
    expect(state.sets).toEqual([]);
  });

  it("refuses a database the DB client can't serve, before any server call", async () => {
    environment.service = dbService({ dbType: "mssql", dbPassword: null });
    const failed = await svc.enableDbClient(ENV_ID).catch((e: unknown) => e);
    expect(codeOf(failed)).toBe("dbClientUnavailable");
    expect(provision.enableDbClientLogin).not.toHaveBeenCalled();
  });

  it("a provisioning failure is a redacted 502", async () => {
    environment.service = dbService({ dbType: "mysql", dbPassword: ADMIN_PW });
    provision.enableDbClientLogin.mockRejectedValue(
      new Error(`mysql said no to ${ADMIN_PW}`)
    );
    const failed = await svc.enableDbClient(ENV_ID).catch((e: unknown) => e);
    expect(codeOf(failed)).toBe("dbClientProvisionFailed");
    expect((failed as Error).message).not.toContain(ADMIN_PW);
  });

  it("a shared binding provisions nothing; it proves the binding's own role", async () => {
    environment.service = dbService({
      dbKind: "shared",
      dbRole: "kestrel_app",
      dbPasswordVariable: "DB_PASSWORD",
      databaseHostId: null,
    });
    state.locked = {
      ...environment.service,
      enabled: false,
      login: null,
      dataLogin: null,
    };
    const access = await svc.enableDbClient(ENV_ID);
    expect(access).toMatchObject({ enabled: true, login: null, shared: true });
    expect(provision.enableDbClientLogin).not.toHaveBeenCalled();
    expect(provision.preflightLogin.mock.calls[0]?.[0]).toMatchObject({
      creds: { user: "kestrel_app", password: BINDING_PW },
    });
    noSecret(access);
  });

  it("disable: off first, then both logins and their grant records go", async () => {
    state.locked = {
      ...dbService({
        dbClientEnabled: true,
        dbClientLogin: "menara_rw_kestrel_qa",
        dbClientDataLogin: "menara_dw_kestrel_qa",
      }),
      login: "menara_rw_kestrel_qa",
      dataLogin: "menara_dw_kestrel_qa",
    };
    state.granted.add(`${SVC_ID}|kestrel_qa|full`);
    state.granted.add(`${SVC_ID}|kestrel_reports|full`);
    state.granted.add(`${SVC_ID}|kestrel_reports|data`);
    state.granted.add(`${SVC_ID}|kestrel_qa|read`);
    closeDbClientSessions.mockClear();
    const access = await svc.disableDbClient(ENV_ID);
    expect(state.sets[0]).toEqual({ dbClientEnabled: false });
    // Open sessions close before the logins are dropped.
    expect(closeDbClientSessions).toHaveBeenCalledWith(ENV_ID, [
      "full",
      "data",
    ]);
    expect(closeDbClientSessions.mock.invocationCallOrder[0] ?? 0).toBeLessThan(
      provision.disableDbClientLogin.mock.invocationCallOrder[0] ?? 0
    );
    expect(provision.disableDbClientLogin.mock.calls.map(([, o]) => o)).toEqual(
      [
        { environmentId: ENV_ID, login: "menara_rw_kestrel_qa" },
        { environmentId: ENV_ID, login: "menara_dw_kestrel_qa" },
      ]
    );
    expect([...state.granted]).toEqual([`${SVC_ID}|kestrel_qa|read`]);
    expect(state.sets.at(-1)).toMatchObject({
      dbClientLogin: null,
      dbClientPassword: null,
      dbClientDataLogin: null,
      dbClientDataPassword: null,
    });
    expect(access).toMatchObject({
      enabled: false,
      login: null,
      dataLogin: null,
    });
    expect(state.activity).toEqual([
      expect.objectContaining({
        data: { environment: "Kestrel QA", enabled: "false" },
      }),
    ]);
  });

  it("disable: a failed drop keeps the login recorded and says why, redacted", async () => {
    state.locked = { login: "menara_rw_kestrel_qa" };
    environment.service = dbService({ dbClientPassword: RW_PW });
    provision.disableDbClientLogin.mockRejectedValue(
      new Error(`could not drop with ${RW_PW}`)
    );
    const failed = await svc.disableDbClient(ENV_ID).catch((e: unknown) => e);
    expect(codeOf(failed)).toBe("dbClientDropFailed");
    expect((failed as Error).message).not.toContain(RW_PW);
    expect(state.sets.some((s) => s.dbClientLogin === null)).toBe(false);
  });

  it("a failed row write after making both logins drops them again, logged redacted", async () => {
    state.failUpdate = true;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failed = await svc.enableDbClient(ENV_ID).catch((e: unknown) => e);
      expect(failed).toBeInstanceOf(Error);
      expect(
        provision.disableDbClientLogin.mock.calls
          .map(([, o]) => (o as { login: string }).login)
          .sort()
      ).toEqual(["menara_dw_kestrel_qa", "menara_rw_kestrel_qa"]);
      expect(JSON.stringify(logged.mock.calls)).not.toContain(RW_PW);
    } finally {
      logged.mockRestore();
    }
  });

  it("a failed row write never drops the environment's own logins", async () => {
    state.failUpdate = true;
    state.locked = {
      ...state.locked,
      enabled: true,
      login: "menara_rw_kestrel_qa",
      dataLogin: "menara_dw_kestrel_qa",
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await svc.enableDbClient(ENV_ID).catch(() => {});
      expect(provision.disableDbClientLogin).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it("refuses while a teardown runs", async () => {
    state.tearingDown = true;
    const failed = await svc.enableDbClient(ENV_ID).catch((e: unknown) => e);
    expect(codeOf(failed)).toBe("teardownRunning");
    expect(provision.enableDbClientLogin).not.toHaveBeenCalled();
  });
});

describe("ensureDatabaseGrant", () => {
  const enabled = () =>
    dbService({
      dbClientEnabled: true,
      dbClientLogin: "menara_rw_kestrel_qa",
      dbClientPassword: RW_PW,
    });

  it("grants the full login once per database, then costs no server call", async () => {
    state.locked = {
      environmentId: ENV_ID,
      enabled: true,
      login: "menara_rw_kestrel_qa",
      readEnabled: false,
      readLogin: null,
    };
    await svc.ensureDatabaseGrant(enabled() as never, `odd "name']`, "full");
    await svc.ensureDatabaseGrant(enabled() as never, `odd "name']`, "full");
    expect(provision.grantDbClientDatabase).toHaveBeenCalledTimes(1);
    expect(provision.grantDbClientDatabase.mock.calls[0]?.[1]).toMatchObject({
      database: `odd "name']`,
      login: "menara_rw_kestrel_qa",
      readLogin: null,
    });
    expect(state.granted.has(`${SVC_ID}|odd "name']|full`)).toBe(true);
  });

  for (const [label, database] of [
    ["another environment's database", "harrier_qa"],
    ["a restore's previous copy", "kestrel_qa__previous"],
    ["a restore's scratch database", "kestrel_qa__restoring_20261207093000"],
    ["a name the server doesn't list", "scratch_db"],
  ] as const) {
    for (const kind of ["full", "data", "read"] as const) {
      it(`refuses ${label} (${kind}) with dbClientDatabaseNotAllowed, no SQL run`, async () => {
        state.locked = {
          environmentId: ENV_ID,
          enabled: true,
          login: "menara_rw_kestrel_qa",
          dataLogin: "menara_dw_kestrel_qa",
          readEnabled: true,
          readLogin: "menara_ro_kestrel_qa",
          readPassword: null,
        };
        const failed = await svc
          .ensureDatabaseGrant(
            dbService({
              dbClientEnabled: true,
              dbClientLogin: "menara_rw_kestrel_qa",
              assistantDbEnabled: true,
              assistantDbLogin: "menara_ro_kestrel_qa",
            }) as never,
            database,
            kind
          )
          .catch((e: unknown) => e);
        expect(codeOf(failed)).toBe("dbClientDatabaseNotAllowed");
        expect(provision.grantDbClientDatabase).not.toHaveBeenCalled();
        expect(grantRead).not.toHaveBeenCalled();
        expect(state.granted.size).toBe(0);
      });
    }
  }

  describe("another environment's database at the same location", () => {
    const locked = () => ({
      environmentId: ENV_ID,
      enabled: true,
      login: "menara_rw_kestrel_qa",
      dataLogin: "menara_dw_kestrel_qa",
      readEnabled: true,
      readLogin: "menara_ro_kestrel_qa",
      readPassword: null,
    });
    const svcRow = (over: Record<string, unknown> = {}) =>
      dbService({
        dbClientEnabled: true,
        dbClientLogin: "menara_rw_kestrel_qa",
        dbClientDataLogin: "menara_dw_kestrel_qa",
        assistantDbEnabled: true,
        assistantDbLogin: "menara_ro_kestrel_qa",
        ...over,
      });

    for (const kind of ["full", "data", "read"] as const) {
      for (const database of [
        "harrier_qa",
        "harrier_qa__previous",
        "harrier_qa__restoring_20261207093000",
      ]) {
        it(`refuses ${database} (${kind}), even though the server lists it, no SQL run`, async () => {
          state.others = ["harrier_qa"];
          state.listed.push(database);
          state.locked = locked();
          const failed = await svc
            .ensureDatabaseGrant(svcRow() as never, database, kind)
            .catch((e: unknown) => e);
          expect(codeOf(failed)).toBe("dbClientDatabaseNotAllowed");
          expect(provision.grantDbClientDatabase).not.toHaveBeenCalled();
          expect(grantRead).not.toHaveBeenCalled();
          expect(state.granted.size).toBe(0);
        });
      }
    }

    it("compares case-insensitively on SQL Server and MySQL, exactly on Postgres", async () => {
      state.others = ["Harrier_QA"];
      state.listed.push("HARRIER_QA");
      state.locked = locked();
      for (const dbType of ["mssql", "mysql"]) {
        const failed = await svc
          .ensureDatabaseGrant(
            svcRow({ dbType, dbPassword: ADMIN_PW }) as never,
            "HARRIER_QA",
            "full"
          )
          .catch((e: unknown) => e);
        expect(codeOf(failed), dbType).toBe("dbClientDatabaseNotAllowed");
      }
      await svc.ensureDatabaseGrant(svcRow() as never, "HARRIER_QA", "full");
      expect(provision.grantDbClientDatabase).toHaveBeenCalledTimes(1);
    });

    it("the environment's own other databases stay allowed", async () => {
      state.others = ["harrier_qa"];
      state.locked = locked();
      await svc.ensureDatabaseGrant(
        svcRow() as never,
        "kestrel_reports",
        "data"
      );
      expect(provision.grantDbClientDatabase).toHaveBeenCalledTimes(1);
    });
  });

  it("a shared binding reaches only its own database, without listing the host", async () => {
    state.listed = ["kestrel_qa", "harrier_qa"];
    state.locked = {
      environmentId: ENV_ID,
      readEnabled: true,
      readLogin: "menara_ro_kestrel_qa",
      readPassword: null,
    };
    grantRead.mockResolvedValue({ password: RO_PW });
    const shared = dbService({
      dbKind: "shared",
      dbRole: "kestrel_app",
      assistantDbEnabled: true,
      assistantDbLogin: "menara_ro_kestrel_qa",
    });
    for (const kind of ["full", "read"] as const) {
      const failed = await svc
        .ensureDatabaseGrant(shared as never, "harrier_qa", kind)
        .catch((e: unknown) => e);
      expect(codeOf(failed)).toBe("dbClientDatabaseNotAllowed");
    }
    await svc.ensureDatabaseGrant(shared as never, "kestrel_qa", "read");
    expect(grantRead).toHaveBeenCalledTimes(1);
    expect(state.listings).toBe(0);
  });

  it("two first-time read opens use the password the first one stored, not a stale snapshot", async () => {
    const { encryptSecret } = await import("@/lib/secrets");
    state.locked = {
      environmentId: ENV_ID,
      readEnabled: true,
      readLogin: "menara_ro_kestrel_qa",
      readPassword: null,
    };
    // The second open's grant runs after the first one stored its password:
    // the locked row is read again.
    grantRead.mockImplementation(
      async (_s: unknown, opts: { password: string | null }) => ({
        password: opts.password ?? RO_PW,
      })
    );
    const stale = dbService({
      assistantDbEnabled: true,
      assistantDbLogin: "menara_ro_kestrel_qa",
      assistantDbPassword: null,
    });
    await svc.ensureDatabaseGrant(stale as never, "kestrel_qa", "read");
    // What the first open stored, as the locked row now holds it.
    const stored = state.sets.find((s) => "assistantDbPassword" in s)
      ?.assistantDbPassword as string;
    expect(decryptSecret(stored)).toBe(RO_PW);
    state.locked.readPassword = encryptSecret(RO_PW);
    state.sets = [];
    await svc.ensureDatabaseGrant(stale as never, "kestrel_reports", "read");
    expect(grantRead.mock.calls[1]?.[1]).toMatchObject({ password: RO_PW });
    // Same password: nothing to store again.
    expect(state.sets.some((s) => "assistantDbPassword" in s)).toBe(false);
  });

  it("data: grants the data login (DML only) once per database", async () => {
    state.locked = {
      environmentId: ENV_ID,
      enabled: true,
      login: "menara_rw_kestrel_qa",
      dataLogin: "menara_dw_kestrel_qa",
      readEnabled: false,
      readLogin: null,
    };
    await svc.ensureDatabaseGrant(
      enabled() as never,
      "kestrel_reports",
      "data"
    );
    await svc.ensureDatabaseGrant(
      enabled() as never,
      "kestrel_reports",
      "data"
    );
    expect(provision.grantDbClientDatabase).toHaveBeenCalledTimes(1);
    expect(provision.grantDbClientDatabase.mock.calls[0]?.[1]).toMatchObject({
      database: "kestrel_reports",
      login: "menara_dw_kestrel_qa",
      kind: "data",
      fullLogin: "menara_rw_kestrel_qa",
    });
    expect(state.granted.has(`${SVC_ID}|kestrel_reports|data`)).toBe(true);
    expect(state.granted.has(`${SVC_ID}|kestrel_reports|full`)).toBe(false);
  });

  it("data: refused while access is off, without a data login, and on a shared binding", async () => {
    state.locked = { environmentId: ENV_ID, enabled: false, dataLogin: null };
    expect(
      codeOf(
        await svc
          .ensureDatabaseGrant(dbService() as never, "kestrel_qa", "data")
          .catch((e: unknown) => e)
      )
    ).toBe("dbClientDisabled");
    state.locked = {
      environmentId: ENV_ID,
      enabled: true,
      login: "menara_rw_kestrel_qa",
      dataLogin: null,
    };
    expect(
      codeOf(
        await svc
          .ensureDatabaseGrant(enabled() as never, "kestrel_qa", "data")
          .catch((e: unknown) => e)
      )
    ).toBe("dbClientDataLoginMissing");
    expect(
      codeOf(
        await svc
          .ensureDatabaseGrant(
            dbService({ dbKind: "shared", dbRole: "kestrel_app" }) as never,
            "kestrel_qa",
            "data"
          )
          .catch((e: unknown) => e)
      )
    ).toBe("dbClientDataLoginMissing");
    expect(provision.grantDbClientDatabase).not.toHaveBeenCalled();
  });

  it("refuses while DB client access is off", async () => {
    state.locked = { environmentId: ENV_ID, enabled: false, login: null };
    const failed = await svc
      .ensureDatabaseGrant(dbService() as never, "kestrel_qa", "full")
      .catch((e: unknown) => e);
    expect(codeOf(failed)).toBe("dbClientDisabled");
    expect(provision.grantDbClientDatabase).not.toHaveBeenCalled();
  });

  it("a shared binding's full access needs no grant", async () => {
    await svc.ensureDatabaseGrant(
      dbService({ dbKind: "shared" }) as never,
      "kestrel_qa",
      "full"
    );
    expect(provision.grantDbClientDatabase).not.toHaveBeenCalled();
    expect(state.granted.size).toBe(0);
  });

  it("read: refused without the read-only login", async () => {
    state.locked = {
      environmentId: ENV_ID,
      readEnabled: false,
      readLogin: null,
    };
    const failed = await svc
      .ensureDatabaseGrant(dbService() as never, "kestrel_reports", "read")
      .catch((e: unknown) => e);
    expect(codeOf(failed)).toBe("dbClientReadOnlyLoginMissing");
    expect(grantRead).not.toHaveBeenCalled();
  });

  it("read: grants the read-only login and stores the password it now has, encrypted", async () => {
    state.locked = {
      environmentId: ENV_ID,
      login: "menara_rw_kestrel_qa",
      readEnabled: true,
      readLogin: "menara_ro_kestrel_qa",
    };
    grantRead.mockResolvedValue({ password: RO_PW });
    await svc.ensureDatabaseGrant(
      dbService({
        assistantDbEnabled: true,
        assistantDbLogin: "menara_ro_kestrel_qa",
        dbClientLogin: "menara_rw_kestrel_qa",
      }) as never,
      "kestrel_reports",
      "read"
    );
    expect(grantRead.mock.calls[0]?.[1]).toMatchObject({
      login: "menara_ro_kestrel_qa",
      database: "kestrel_reports",
      appRoles: ["menara_rw_kestrel_qa"],
    });
    const stored = state.sets.find((s) => "assistantDbPassword" in s);
    expect(decryptSecret(stored?.assistantDbPassword as string)).toBe(RO_PW);
    expect(state.granted.has(`${SVC_ID}|kestrel_reports|read`)).toBe(true);
  });

  it("a TRUSTWORTHY SQL Server database stays ungranted, coded", async () => {
    state.locked = {
      environmentId: ENV_ID,
      enabled: true,
      login: "menara_rw_kestrel_qa",
    };
    const { dbClientTrustworthy } = await import("@/lib/db-client/provision");
    provision.grantDbClientDatabase.mockRejectedValue(
      dbClientTrustworthy("kestrel_reports")
    );
    const failed = await svc
      .ensureDatabaseGrant(enabled() as never, "kestrel_reports", "full")
      .catch((e: unknown) => e);
    expect(codeOf(failed)).toBe("dbClientTrustworthy");
    expect(state.granted.size).toBe(0);
  });
});

describe("dbClientCredentials and preflight", () => {
  it("full: the DB client login; read: the read-only login; none while off", async () => {
    expect(await svc.dbClientCredentials(dbService() as never, "full")).toBe(
      null
    );
    expect(
      await svc.dbClientCredentials(
        dbService({
          dbClientEnabled: true,
          dbClientLogin: "menara_rw_kestrel_qa",
          dbClientPassword: RW_PW,
        }) as never,
        "full"
      )
    ).toEqual({ user: "menara_rw_kestrel_qa", password: RW_PW });
    expect(
      await svc.dbClientCredentials(
        dbService({
          assistantDbEnabled: true,
          assistantDbLogin: "menara_ro_kestrel_qa",
          assistantDbPassword: RO_PW,
        }) as never,
        "read"
      )
    ).toEqual({ user: "menara_ro_kestrel_qa", password: RO_PW });
  });

  it("data: the data login; none while off or on a shared binding", async () => {
    const on = {
      dbClientEnabled: true,
      dbClientLogin: "menara_rw_kestrel_qa",
      dbClientPassword: RW_PW,
      dbClientDataLogin: "menara_dw_kestrel_qa",
      dbClientDataPassword: DW_PW,
    };
    expect(
      await svc.dbClientCredentials(dbService(on) as never, "data")
    ).toEqual({ user: "menara_dw_kestrel_qa", password: DW_PW });
    expect(
      await svc.dbClientCredentials(
        dbService({ ...on, dbClientEnabled: false }) as never,
        "data"
      )
    ).toBe(null);
    expect(
      await svc.dbClientCredentials(
        dbService({ ...on, dbKind: "shared", dbRole: "kestrel_app" }) as never,
        "data"
      )
    ).toBe(null);
    expect(
      await svc.preflight(dbService() as never, "kestrel_qa", { kind: "data" })
    ).toEqual({ ok: false, code: "dbClientDataLoginMissing", params: {} });
  });

  it("preflight without a login answers coded, no connection", async () => {
    expect(
      await svc.preflight(dbService() as never, "kestrel_qa", { kind: "read" })
    ).toEqual({ ok: false, code: "dbClientReadOnlyLoginMissing", params: {} });
    expect(provision.preflightLogin).not.toHaveBeenCalled();
  });
});

// --- Wiring without a runtime of its own ----------------------------------------

type Messages = Record<string, Record<string, unknown>>;
const messages = (locale: string): Messages =>
  JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));

function leaves(node: unknown, prefix = ""): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      const path = prefix ? `${prefix}.${key}` : key;
      for (const [k, v] of leaves(value, path)) out.set(k, v);
    }
  } else {
    out.set(prefix, node);
  }
  return out;
}

// Every code the toggle, the grants and the preflight can answer.
const ERROR_KEYS = [
  "dbClientNoDatabase",
  "dbClientDatabaseNotAllowed",
  "dbClientLoginExists",
  "dbClientUnavailable",
  "dbClientProvisionFailed",
  "dbClientDropFailed",
  "dbClientLoginMissing",
  "dbClientDisabled",
  "dbClientReadOnlyLoginMissing",
  "dbClientDataLoginMissing",
  "dbClientGrantFailed",
  "dbClientTrustAuth",
  "dbClientTrustworthy",
  "dbClientPreflightFailed",
  "dbClientBindingPasswordMissing",
  "dbClientAccessBlocksRebind",
  "dbClientLoginRecorded",
  "projectHasDbClientLogins",
  "dbClientForwardingDisabled",
  "dbClientUnreachable",
  "dbClientAuthFailed",
  "dbClientTls",
  "dbClientTimeout",
  "dbClientUnsupportedRuntime",
  "dbClientTooManySessions",
  "dbClientConnectionLost",
];

describe("DB client access messages", () => {
  const en = leaves(messages("en").environmentSettings?.dbClient);
  for (const locale of locales) {
    it(`${locale} words the toggle, its errors, its activity entry and teardown step`, () => {
      const m = messages(locale);
      const own = leaves(m.environmentSettings?.dbClient);
      expect([...own.keys()].sort()).toEqual([...en.keys()].sort());
      const all: [string, unknown][] = [
        ...own,
        ...ERROR_KEYS.map((k) => [k, m.actionErrors?.[k]] as [string, unknown]),
        ["activity", m.activity?.environmentDbClientAccess],
        [
          "teardown",
          (m.teardown?.steps as Record<string, unknown>)?.drop_db_client_login,
        ],
      ];
      for (const [key, value] of all) {
        expect(typeof value, key).toBe("string");
        expect(String(value).trim(), key).not.toBe("");
        expect(String(value), key).not.toMatch(/<[a-z]+>/i);
        new IntlMessageFormat(
          applyBranding(String(value), {
            appName: "Menara",
            companyName: null,
            allowedEmailDomain: "example.com",
          }),
          locale
        );
      }
      const select = String(m.actionErrors?.dbClientUnavailable);
      for (const branch of [
        "incomplete",
        "adminPasswordMissing",
        "kubernetes",
        "other",
      ]) {
        expect(select, branch).toContain(`${branch} {`);
      }
      expect(own.get("enabledAs")).toContain("{login}");
      expect(own.get("enabledAs")).toContain("{dataLogin}");
      expect(own.get("leftover")).toContain("{login}");
      for (const token of ["{actor}", "{environment}", "{enabled, select"]) {
        expect(m.activity?.environmentDbClientAccess, token).toContain(token);
      }
    });
  }

  it("the activity page renders environment.dbClientAccess", () => {
    expect(
      readFileSync(
        "web/routes/$locale/_app/-components/admin/activity-feed.tsx",
        "utf8"
      )
    ).toMatch(
      /case "environment\.dbClientAccess":\s*return t\("environmentDbClientAccess"/
    );
  });

  it("the Database tab shows the toggle next to the Assistant's, admin/infra only", () => {
    const tab = readFileSync(
      "web/routes/$locale/_app/-components/env/settings/database-tab.tsx",
      "utf8"
    );
    expect(tab.indexOf("<DbClientAccess")).toBeGreaterThan(
      tab.indexOf("<AssistantDbAccess")
    );
    const toggle = readFileSync(
      "web/routes/$locale/_app/-components/env/settings/db-client-access.tsx",
      "utf8"
    );
    expect(toggle).toContain("disabled={!canManageServers || blocked || busy}");
    expect(toggle).toContain("unavailable.$" + "{reason}");
  });
});

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("who names the db_client_* columns", () => {
  it("only the toggle, the grants, the lifecycle hooks and the secret plumbing", () => {
    const allowed = new Set([
      "lib/db/schema.ts",
      // Decrypts the password for server use, strips it for clients.
      "lib/environments.ts",
      "server/services/db-client-access.ts",
      // The teardown step that drops the login.
      "lib/teardown/db-client.ts",
      "lib/teardown/repository.ts",
      "lib/teardown/plan.ts",
      // The rebind and delete guards read them.
      "server/services/environments.ts",
      "server/services/project-catalog.ts",
      // db-markers reads which clusters hold one.
      "lib/remark/db-markers.ts",
      // A SQL Server restore drops the login's user from the previous copy
      // (the swap context carries the login).
      "lib/jobs/processor.ts",
      "lib/jobs/restore-swap.ts",
      "lib/jobs/previous-copy.ts",
    ]);
    const offenders = [...sources("lib"), ...sources("server")].filter(
      (path) =>
        !allowed.has(path) &&
        /dbClient(Enabled|Login|Password|DataLogin|DataPassword|EnabledAt|EnabledBy|TrustServerCertificate)\b/.test(
          readFileSync(path, "utf8")
        )
    );
    expect(offenders).toEqual([]);
    // The guards and db-markers only read them.
    for (const path of [
      "server/services/environments.ts",
      "server/services/project-catalog.ts",
      "lib/remark/db-markers.ts",
    ]) {
      expect(readFileSync(path, "utf8"), path).not.toMatch(
        /dbClient(Enabled|Login|Password)\w*\s*:\s*(?!\()/
      );
    }
  });
});

describe("the db_client migration", () => {
  it("is expand-only and adds drop_db_client_login to teardown_step_kind", () => {
    const sql = readFileSync(
      "drizzle/20261207000011_db_client/migration.sql",
      "utf8"
    );
    expect(sql.startsWith("SET LOCAL lock_timeout = '5s';")).toBe(true);
    expect(sql).toContain(
      `ALTER TYPE "teardown_step_kind" ADD VALUE IF NOT EXISTS 'drop_db_client_login'`
    );
    expect(sql).toContain('CREATE TABLE "db_client_grants"');
    expect(sql).toContain("ON DELETE CASCADE");
    expect(sql).toContain(
      '"db_client_trust_server_certificate" boolean DEFAULT true NOT NULL'
    );
    expect(sql).not.toMatch(/\b(DROP|RENAME)\b/);
  });
});

describe("the db_client data login migration", () => {
  it("adds the data login columns and the data grant kind, expand-only", () => {
    const sql = readFileSync(
      "drizzle/20261207000012_db_client_data_login/migration.sql",
      "utf8"
    );
    expect(sql.startsWith("SET LOCAL lock_timeout = '5s';")).toBe(true);
    expect(sql).toContain('ADD COLUMN "db_client_data_login" text');
    expect(sql).toContain('ADD COLUMN "db_client_data_password" text');
    expect(sql).toContain(`"login_kind" in ('full', 'data', 'read')`);
    expect(sql).not.toMatch(/\b(RENAME|DROP (TABLE|COLUMN))\b/);
  });
});

describe("dbClientLoginName", () => {
  it("names the login of each kind only while it is on", async () => {
    const on = dbService({
      dbClientEnabled: true,
      dbClientLogin: "menara_rw_kestrel_qa",
      dbClientDataLogin: "menara_dw_kestrel_qa",
      assistantDbEnabled: true,
      assistantDbLogin: "menara_ro_kestrel_qa",
    }) as never;
    expect(await svc.dbClientLoginName(on, "full")).toBe(
      "menara_rw_kestrel_qa"
    );
    expect(await svc.dbClientLoginName(on, "data")).toBe(
      "menara_dw_kestrel_qa"
    );
    expect(await svc.dbClientLoginName(on, "read")).toBe(
      "menara_ro_kestrel_qa"
    );
    const off = {
      ...(on as object),
      dbClientEnabled: false,
      assistantDbEnabled: false,
    } as never;
    expect(await svc.dbClientLoginName(off, "full")).toBeNull();
    expect(await svc.dbClientLoginName(off, "data")).toBeNull();
    expect(await svc.dbClientLoginName(off, "read")).toBeNull();
  });

  it("a shared binding's full access needs DB client access on (ruling 17)", async () => {
    const off = dbService({
      dbKind: "shared",
      dbClientEnabled: false,
      dbRole: "kestrel_app",
      dbPasswordVariable: "DB_PASSWORD",
    }) as never;
    expect(await svc.dbClientLoginName(off, "full")).toBeNull();
    expect(await svc.dbClientCredentials(off, "full")).toBeNull();
    const on = { ...(off as object), dbClientEnabled: true } as never;
    expect(await svc.dbClientLoginName(on, "full")).toBe("kestrel_app");
    expect(await svc.dbClientCredentials(on, "full")).toMatchObject({
      user: "kestrel_app",
    });
  });

  it("names a shared binding's role only while its password variable is a set secret, as bindingCredentials does", async () => {
    const { getVariable } = await import("@/lib/variables/repository");
    const shared = dbService({
      dbKind: "shared",
      dbClientEnabled: true,
      dbRole: "kestrel_app",
      dbPasswordVariable: "DB_PASSWORD",
    }) as never;
    expect(await svc.dbClientLoginName(shared, "full")).toBe("kestrel_app");
    expect(await svc.dbClientLoginName(shared, "data")).toBeNull();
    const missing = [
      undefined,
      { kind: "plain", value: "visible" },
      { kind: "secret", value: "" },
    ];
    for (const variable of missing) {
      vi.mocked(getVariable).mockResolvedValueOnce(variable as never);
      expect(
        await svc.dbClientLoginName(shared, "full"),
        JSON.stringify(variable)
      ).toBeNull();
      vi.mocked(getVariable).mockResolvedValueOnce(variable as never);
      expect(await svc.dbClientCredentials(shared, "full")).toBeNull();
    }
    const noVariable = {
      ...(shared as object),
      dbPasswordVariable: null,
    } as never;
    expect(await svc.dbClientLoginName(noVariable, "full")).toBeNull();
  });
});
