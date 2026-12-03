import { beforeEach, describe, expect, it, vi } from "vitest";

// createConfigEnvironment with the database faked: each select returns the
// next queued result, and the transaction records its inserts.
const mocks = vi.hoisted(() => {
  const selects: unknown[][] = [];
  const inserts: { table: unknown; values: unknown }[] = [];
  // select().from().where() is awaitable, and so is its .limit().
  const chain = () => {
    const result = Promise.resolve(selects.shift() ?? []);
    const where = () => Object.assign(result, { limit: () => result });
    return { from: () => ({ where }) };
  };
  const tx = {
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        inserts.push({ table, values });
        const done = Promise.resolve([{ id: "env-1" }]);
        return Object.assign(done, { returning: () => done });
      },
    }),
  };
  return {
    selects,
    inserts,
    transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    uniqueEnvSlug: vi.fn(async () => "acme-uat"),
    db: { select: () => chain() },
  };
});

vi.mock("@/lib/db", () => ({
  db: { select: mocks.db.select, transaction: mocks.transaction },
}));
vi.mock("@/server/services/environments", () => ({
  uniqueEnvSlug: mocks.uniqueEnvSlug,
}));

import { environmentConfigComponents, environments } from "@/lib/db/schema";
import {
  ConfigEnvironmentError,
  createConfigEnvironment,
} from "@/lib/environments/config-environment";

const STATIC_WITH_CONFIG = {
  artifact: { kind: "static", path: "dist", configFile: "config.js" },
};
const INPUT = {
  projectKey: "ACME",
  name: "ACME UAT",
  kind: "release" as const,
  url: "https://uat.example.com",
  componentKeys: ["acme-web"],
};

beforeEach(() => {
  mocks.selects.length = 0;
  mocks.inserts.length = 0;
  mocks.transaction.mockClear();
  mocks.uniqueEnvSlug.mockClear();
});

describe("createConfigEnvironment", () => {
  it("refuses an unknown project", async () => {
    mocks.selects.push([]);
    await expect(createConfigEnvironment(INPUT)).rejects.toThrow(
      new ConfigEnvironmentError("Unknown project: ACME")
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("refuses an unknown component", async () => {
    mocks.selects.push([{ id: "project-1" }], []);
    await expect(createConfigEnvironment(INPUT)).rejects.toThrow(
      new ConfigEnvironmentError("Unknown component: acme-web")
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("refuses a component without a runtime config file", async () => {
    mocks.selects.push(
      [{ id: "project-1" }],
      [
        {
          componentKey: "acme-web",
          buildSpec: { artifact: { kind: "static", path: "dist" } },
        },
      ]
    );
    await expect(createConfigEnvironment(INPUT)).rejects.toThrow(
      new ConfigEnvironmentError(
        "Component acme-web has no runtime config file (artifact.configFile)"
      )
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("refuses a URL that is not absolute http(s)", async () => {
    await expect(
      createConfigEnvironment({ ...INPUT, url: "javascript:alert(1)" })
    ).rejects.toBeInstanceOf(ConfigEnvironmentError);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("refuses an empty component list", async () => {
    await expect(
      createConfigEnvironment({ ...INPUT, componentKeys: [] })
    ).rejects.toThrow(
      new ConfigEnvironmentError("Name at least one component")
    );
  });

  it("inserts the environment and its links in one transaction", async () => {
    mocks.selects.push(
      [{ id: "project-1" }],
      [
        { componentKey: "acme-admin", buildSpec: STATIC_WITH_CONFIG },
        { componentKey: "acme-web", buildSpec: STATIC_WITH_CONFIG },
      ]
    );
    const result = await createConfigEnvironment({
      ...INPUT,
      componentKeys: ["acme-web", "acme-admin", "acme-web"],
    });

    expect(result).toEqual({ environmentId: "env-1", slug: "acme-uat" });
    expect(mocks.uniqueEnvSlug).toHaveBeenCalledWith("project-1", "ACME UAT");
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.inserts).toEqual([
      {
        table: environments,
        values: {
          projectId: "project-1",
          name: "ACME UAT",
          slug: "acme-uat",
          createdSlug: "acme-uat",
          kind: "release",
          ownerId: null,
          url: "https://uat.example.com",
          envFileManaged: false,
        },
      },
      {
        table: environmentConfigComponents,
        values: [
          { environmentId: "env-1", componentKey: "acme-admin" },
          { environmentId: "env-1", componentKey: "acme-web" },
        ],
      },
    ]);
  });
});
