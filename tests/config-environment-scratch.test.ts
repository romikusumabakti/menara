import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Config environments against a real Menara database: the local scratch copy
// named by CONFIGENV_SCRATCH_DB (a database in the menara-postgres container
// created with `menara migrate`), reached through its published port with the
// container's own superuser password, read from the container and never
// printed. Only the session and the project permission check are faked.
// Every fixture is named cfg-it/CFGIT and removed.
//
//   CONFIGENV_SCRATCH_DB=configenv_scratch env -u SECRETS_KEY bun --bun vitest run tests/config-environment-scratch.test.ts
const scratchDb = process.env.CONFIGENV_SCRATCH_DB;
if (scratchDb) {
  const password = encodeURIComponent(
    execFileSync("podman", [
      "exec",
      "menara-postgres",
      "printenv",
      "POSTGRES_PASSWORD",
    ])
      .toString()
      .trim()
  );
  process.env.DATABASE_URL = `postgres://postgres:${password}@127.0.0.1:5432/${scratchDb}`;
  process.env.SECRETS_KEY = Buffer.alloc(32, 9).toString("base64");
}

const session = vi.hoisted(() => ({
  user: {
    id: "019a0000-0000-7000-8000-00000000cf01",
    role: "admin",
    name: "Config Tester",
  },
  session: { signInMethod: "passkey" },
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => session),
  getServerSession: vi.fn(async () => session),
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireProjectPermission: vi.fn(async () => ({
    session,
    role: "engineer",
    projectId: null,
  })),
}));

describe.skipIf(!scratchDb)("config environments on scratch", async () => {
  const { eq, inArray } = await import("drizzle-orm");
  const { db, pgClient } = await import("@/lib/db");
  const s = await import("@/lib/db/schema");
  const { encryptSecret } = await import("@/lib/secrets");
  const { createConfigEnvironment, listConfigComponentKeys } = await import(
    "@/lib/environments/config-environment"
  );
  const { listEnvironmentServiceKeys } = await import(
    "@/lib/variables/repository"
  );
  const { applyTemplateFor } = await import("@/server/services/variables");
  const { accessScopeFromSession } = await import("@/lib/access-scope");
  const applyTemplate = async (environmentId: string) =>
    applyTemplateFor(await accessScopeFromSession(), environmentId);

  const COMPONENT = "cfg-it-web";
  let projectId = "";
  let configEnvId = "";

  async function cleanup() {
    const projectRows = await db
      .select({ id: s.projects.id })
      .from(s.projects)
      .where(eq(s.projects.key, "CFGIT"));
    const projectIds = projectRows.map((p) => p.id);
    if (projectIds.length > 0) {
      await db
        .delete(s.environments)
        .where(inArray(s.environments.projectId, projectIds));
      await db.delete(s.projects).where(inArray(s.projects.id, projectIds));
    }
    await db
      .delete(s.appComponents)
      .where(eq(s.appComponents.componentKey, COMPONENT));
    await db.delete(s.ciConnections).where(eq(s.ciConnections.name, "cfg-it"));
    await db.delete(s.users).where(eq(s.users.id, session.user.id));
  }

  beforeAll(async () => {
    await cleanup();
    await db.insert(s.users).values({
      id: session.user.id,
      name: session.user.name,
      email: "cfg-it@example.test",
    });
    const [project] = await db
      .insert(s.projects)
      .values({ key: "CFGIT", name: "Config IT" })
      .returning({ id: s.projects.id });
    if (!project) throw new Error("project insert returned no row");
    projectId = project.id;
    const [ci] = await db
      .insert(s.ciConnections)
      .values({
        name: "cfg-it",
        provider: "woodpecker",
        forge: "bitbucket",
        baseUrl: "https://ci.example.test",
      })
      .returning({ id: s.ciConnections.id });
    if (!ci) throw new Error("ci insert returned no row");
    await db.insert(s.appComponents).values({
      componentKey: COMPONENT,
      ciConnectionId: ci.id,
      repoFullName: `example/${COMPONENT}`,
      bundleImage: `${COMPONENT}-deploy`,
      notifySecret: encryptSecret("notify"),
      pipelineMode: "generated",
      buildSpec: {
        branches: [],
        artifact: { kind: "static", path: "dist", configFile: "config.js" },
        checks: [],
        tagShaLength: 7,
        timeoutMinutes: 60,
      } as unknown as typeof s.appComponents.$inferInsert.buildSpec,
    });
    await db.insert(s.serviceVariableTemplates).values({
      componentKey: COMPONENT,
      name: "API_BASE_URL",
      kind: "plain",
      required: true,
      defaultValue: "{url}/api",
    });
  });

  afterAll(async () => {
    await cleanup();
    await pgClient().end();
  });

  it("refuses Fill from template for an environment with no services", async () => {
    const [bare] = await db
      .insert(s.environments)
      .values({ projectId, name: "CFG Bare", slug: "cfg-bare" })
      .returning({ id: s.environments.id });
    if (!bare) throw new Error("environment insert returned no row");
    expect(await listEnvironmentServiceKeys(bare.id)).toEqual([]);
    await expect(applyTemplate(bare.id)).rejects.toMatchObject({
      status: 409,
    });
  });

  it("gives a config environment its component as its only service", async () => {
    const created = await createConfigEnvironment({
      projectKey: "CFGIT",
      name: "ACME UAT",
      kind: "release",
      url: "https://uat.example.com",
      componentKeys: [COMPONENT],
    });
    expect(created.slug).toBe("acme-uat");
    configEnvId = created.environmentId;

    const [env] = await db
      .select()
      .from(s.environments)
      .where(eq(s.environments.id, created.environmentId));
    expect(env).toMatchObject({
      projectId,
      name: "ACME UAT",
      slug: "acme-uat",
      createdSlug: "acme-uat",
      kind: "release",
      ownerId: null,
      envFileManaged: false,
    });
    expect(await listConfigComponentKeys(created.environmentId)).toEqual([
      COMPONENT,
    ]);
    expect(await listEnvironmentServiceKeys(created.environmentId)).toEqual([
      COMPONENT,
    ]);

    // A name whose slug is taken gets the next free one (uniqueEnvSlug).
    const second = await createConfigEnvironment({
      projectKey: "CFGIT",
      name: "ACME-UAT",
      kind: "prod",
      url: null,
      componentKeys: [COMPONENT],
    });
    expect(second.slug).toBe("acme-uat-2");
  });

  it("fills the config component's template defaults", async () => {
    const env = { id: configEnvId };
    expect(await applyTemplate(env.id)).toEqual({
      added: ["API_BASE_URL"],
      missing: [],
      conflicts: [],
    });
    const [row] = await db
      .select({ value: s.environmentVariables.value })
      .from(s.environmentVariables)
      .where(eq(s.environmentVariables.environmentId, env.id));
    expect(row?.value).toBe("https://uat.example.com/api");
  });

  it("keeps a linked component from being deleted", async () => {
    await expect(
      db
        .delete(s.appComponents)
        .where(eq(s.appComponents.componentKey, COMPONENT))
    ).rejects.toThrow();
  });

  it("cascades an environment delete to its links", async () => {
    const env = { id: configEnvId };
    await db.delete(s.environments).where(eq(s.environments.id, env.id));
    const links = await db
      .select()
      .from(s.environmentConfigComponents)
      .where(eq(s.environmentConfigComponents.environmentId, env.id));
    expect(links).toEqual([]);
  });
});
