import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Turning a login off closes the DB client sessions that use it (fix round
// 1 of Task 4): dropping a role doesn't end its open connections, so the
// Assistant's read-only login being turned off closes the read sessions,
// and the teardown steps that drop the DB client's and the read-only
// logins close theirs (DB client access off and a teardown start are
// covered in db-client-access-service and environment-teardown-api). The
// sessions are closed after the access is off and before the drop.

process.env.SECRETS_KEY ??= randomBytes(32).toString("base64");

const ENV_ID = "0197f3a0-1b2c-7def-8000-00000000e0e1";
const SVC_ID = "0197f3a0-1b2c-7def-8000-00000000e0f1";

const order = vi.hoisted(() => [] as string[]);
const closeDbClientSessions = vi.hoisted(() =>
  vi.fn(async (_env: string, logins?: string[]) => {
    order.push(`close ${(logins ?? ["all"]).join(",")}`);
  })
);
vi.mock("@/lib/db-client/registry", () => ({ closeDbClientSessions }));

const service = {
  id: SVC_ID,
  role: "db",
  environmentId: ENV_ID,
  serviceType: "docker",
  serviceName: "kestrel-db",
  dbType: "postgres",
  dbName: "kestrel_qa",
  dbKind: "dedicated",
  dbPassword: null,
  dbClientPassword: null,
  dbClientDataPassword: null,
  assistantDbPassword: null,
  server: { password: null },
};

vi.mock("@/lib/environments", () => ({
  loadEnvironmentWithServers: vi.fn(async () => ({
    id: ENV_ID,
    services: [service],
  })),
  environmentName: vi.fn(async () => "Kestrel QA"),
}));

// lib/teardown/assistant-db
vi.mock("@/lib/assistant-db/login", () => ({
  turnOffAssistantDbAccess: vi.fn(async () => {
    order.push("read off");
    return "menara_ro_kestrel_qa";
  }),
  forgetAssistantDbLogin: vi.fn(async () => {}),
}));
vi.mock("@/lib/assistant-db/provision", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  disableAssistantDbLogin: vi.fn(async () => {
    order.push("drop read");
  }),
}));

// lib/teardown/db-client and the Assistant's toggle: a drizzle-shaped fake.
function chain(result: unknown[]) {
  const c: Record<string, unknown> = {};
  for (const m of ["from", "where", "for", "limit", "set", "returning"]) {
    c[m] = () => c;
  }
  // biome-ignore lint/suspicious/noThenProperty: awaitable like a drizzle query
  c.then = (resolve: (v: unknown) => unknown) =>
    Promise.resolve(result).then(resolve);
  return c;
}
vi.mock("@/lib/db", () => {
  const db = {
    select: () => chain([{ enabled: false, login: null }]),
    update: () => {
      order.push("update");
      return chain([{ id: SVC_ID, login: null, dataLogin: null }]);
    },
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  };
  return { db };
});
vi.mock("@/lib/db-client/grants", () => ({
  forgetGrants: vi.fn(async () => {}),
}));
vi.mock("@/lib/activity", () => ({ recordActivity: vi.fn(async () => {}) }));
vi.mock("@/lib/authz", () => ({
  requireProjectPermission: vi.fn(async () => ({
    session: { user: { id: "u1", role: "admin" } },
  })),
  requireOrgGrant: vi.fn(),
}));
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));

beforeEach(() => {
  order.length = 0;
  closeDbClientSessions.mockClear();
});

describe("closing DB client sessions when their login goes", () => {
  it("the teardown step for the read-only login closes the read sessions after turning access off", async () => {
    const { dropAssistantDbLogin } = await import(
      "@/lib/teardown/assistant-db"
    );
    await dropAssistantDbLogin({ environmentId: ENV_ID, secrets: [] }, {
      serviceId: SVC_ID,
    } as never);
    expect(closeDbClientSessions).toHaveBeenCalledWith(ENV_ID, ["read"]);
    expect(order).toEqual(["read off", "close read", "drop read"]);
  });

  it("the teardown step for the DB client logins closes the full and data sessions after turning access off", async () => {
    const { dropDbClientLogin } = await import("@/lib/teardown/db-client");
    await dropDbClientLogin({ environmentId: ENV_ID, secrets: [] }, {
      serviceId: SVC_ID,
    } as never);
    expect(closeDbClientSessions).toHaveBeenCalledWith(ENV_ID, [
      "full",
      "data",
    ]);
    expect(order).toEqual(["update", "close full,data"]);
  });

  it("turning the Assistant's read-only login off closes the read sessions", async () => {
    const { setAssistantDbAccess } = await import(
      "@/server/services/environment-assistant-db"
    );
    await setAssistantDbAccess(ENV_ID, false).catch(() => {});
    expect(closeDbClientSessions).toHaveBeenCalledWith(ENV_ID, ["read"]);
    // After the row is off.
    expect(order.indexOf("update")).toBeLessThan(order.indexOf("close read"));
  });
});
