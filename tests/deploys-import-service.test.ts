import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { locales } from "@/i18n/locales";
import { activityArea } from "@/lib/activity-areas";

// Import repository (server/services/deploys-import): who may import, how a
// repository becomes a service with the New environment defaults, and how the
// project source is added. Woodpecker, detection, the registration's own
// steps and the database are stubbed; registration itself is tested in
// apps-registration-service.

process.env.SECRETS_KEY ??= Buffer.alloc(32, 7).toString("base64");

const PROJECT_ID = "0197f3a0-1b2c-7def-8000-0123456789f1";
const ENV_ID = "0197f3a0-1b2c-7def-8000-012345678901";
const CI = "0197f3a0-1b2c-7def-8000-0123456789b1";
const OTHER_CI = "0197f3a0-1b2c-7def-8000-0123456789b2";
const TOKENLESS_CI = "0197f3a0-1b2c-7def-8000-0123456789b3";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  projectRole: "engineer" as string | null,
  orgRole: "engineer",
  calls: [] as string[],
  activity: [] as Row[],
  services: [] as { key: string }[],
  linked: [] as {
    componentKey: string;
    ciRepoId: string | null;
    repoFullName: string;
  }[],
  components: {} as Record<string, Row>,
}));

vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Row) => {
    state.activity.push(input);
  },
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => ({
    user: { id: "user-1", role: state.orgRole },
    session: { signInMethod: "passkey" },
  })),
}));
vi.mock("@/lib/authz", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/authz")>();
  const { canProject } = await import("@/lib/permissions");
  const { HTTPException } = await import("hono/http-exception");
  return {
    ...real,
    requireProjectPermission: vi.fn(
      async (_scope: unknown, perms: Parameters<typeof canProject>[1]) => {
        const role = state.projectRole;
        if (!role) throw new HTTPException(404, { message: "Not Found" });
        if (!canProject(role as "viewer", perms)) {
          throw new HTTPException(403, { message: "Forbidden" });
        }
        return {
          session: {
            user: { id: "user-1", role: state.orgRole },
            session: { signInMethod: "passkey" },
          },
          role,
          projectId: PROJECT_ID,
        };
      }
    ),
  };
});
vi.mock("@/lib/db", () => {
  const q: Record<string, unknown> = {};
  for (const m of ["from", "where", "limit", "innerJoin"]) q[m] = () => q;
  // biome-ignore lint/suspicious/noThenProperty: a drizzle query is awaited
  q.then = (resolve: (r: Row[]) => unknown) =>
    Promise.resolve([{ name: "Canary" }]).then(resolve);
  return { db: { select: () => q } };
});

const sources = vi.hoisted(() => ({ insertProjectService: vi.fn() }));
vi.mock("@/lib/project-sources", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-sources")>()),
  ...sources,
}));

vi.mock("@/lib/service-catalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/service-catalog")>()),
  listServices: vi.fn(async () => state.services),
}));

vi.mock("@/lib/apps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/apps")>()),
  linkedCiRepos: vi.fn(async () => state.linked),
  getComponent: vi.fn(async (key: string) => state.components[key]),
}));

const detection = vi.hoisted(() => ({
  composeFile: "compose.yaml" as string | null,
  composeOverrides: [] as string[],
  projectName: null,
  services: [],
  dockerfiles: ["Dockerfile"],
  pipeline: { kind: "none" } as
    | { kind: "none" }
    | { kind: "menara"; componentKey: string }
    | { kind: "custom"; notifiesMenara: boolean },
  entryService: null,
  entryContainerPort: null,
  issues: [] as string[],
}));
const detect = vi.hoisted(() => ({ detectComponentRepo: vi.fn() }));
vi.mock("@/server/services/setup-detect", () => detect);

const REPOS = [
  {
    ciRepoId: "",
    fullName: "acme/canary-a",
    forgeRemoteId: "{r1}",
    active: false,
    defaultBranch: "develop",
  },
  {
    ciRepoId: "7",
    fullName: "acme/hris",
    forgeRemoteId: "{r2}",
    active: true,
    defaultBranch: "main",
  },
  {
    ciRepoId: "8",
    fullName: "acme/no-branch",
    forgeRemoteId: "{r3}",
    active: false,
    defaultBranch: null,
  },
];

vi.mock("@/server/services/ci-connections", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/server/services/ci-connections")
  >()),
  getProviderForConnection: vi.fn(async () => ({
    listRepos: async () => REPOS,
  })),
}));

const apps = vi.hoisted(() => ({
  listRegistrationConnections: vi.fn(),
  listRegistrableRepos: vi.fn(),
  registerSetupServices: vi.fn(),
}));
vi.mock("@/server/services/apps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/services/apps")>()),
  ...apps,
}));

const { app } = await import("@/server/app");
const { importRepository, getImportOptions } = await import(
  "@/server/services/deploys-import"
);
const { CodedHTTPException } = await import("@/server/errors");

const SPEC = {
  branches: ["main"],
  images: [{ name: "hris", dockerfile: "Dockerfile", context: "." }],
  bundleFiles: [{ from: "compose.yaml", to: "compose.yaml" }],
  checks: [],
  timeoutMinutes: 60,
};

function request(path: string, init?: { method: string; body: unknown }) {
  return app.request(
    path,
    init
      ? {
          method: init.method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(init.body),
        }
      : undefined
  );
}

/** The rejection of a promise, for status/code assertions. */
async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as { status: number; code?: string; params?: Row };
  }
  throw new Error("expected a refusal");
}

beforeEach(() => {
  state.projectRole = "engineer";
  state.orgRole = "engineer";
  state.calls = [];
  state.activity = [];
  state.services = [{ key: "hris" }];
  state.linked = [
    { componentKey: "hris", ciRepoId: "7", repoFullName: "acme/hris" },
  ];
  state.components = {
    hris: { componentKey: "hris", pipelineMode: "generated", buildSpec: SPEC },
  };
  detection.pipeline = { kind: "none" };
  detection.composeFile = "compose.yaml";
  for (const fn of [
    ...Object.values(apps),
    ...Object.values(sources),
    ...Object.values(detect),
  ]) {
    fn.mockReset();
  }
  apps.listRegistrationConnections.mockResolvedValue([
    { id: CI, name: "Woodpecker", forge: "bitbucket", hasForgeToken: true },
    {
      id: TOKENLESS_CI,
      name: "No token",
      forge: "bitbucket",
      hasForgeToken: false,
    },
  ]);
  apps.listRegistrableRepos.mockImplementation(async () =>
    REPOS.map((repo) => ({
      ...repo,
      linkedComponentKey:
        state.linked.find((l) => l.repoFullName === repo.fullName)
          ?.componentKey ?? null,
    }))
  );
  apps.registerSetupServices.mockImplementation(
    async (services: { componentKey: string; buildSpec?: unknown }[]) => {
      state.calls.push("register");
      // Registration links the repository (what a retry then finds).
      for (const s of services) {
        state.linked.push({
          componentKey: s.componentKey,
          ciRepoId: null,
          repoFullName: "acme/canary-a",
        });
        state.components[s.componentKey] = {
          componentKey: s.componentKey,
          pipelineMode: "generated",
          buildSpec: s.buildSpec,
        };
      }
      return [];
    }
  );
  detect.detectComponentRepo.mockImplementation(async () => {
    state.calls.push("detect");
    return detection;
  });
  sources.insertProjectService.mockImplementation(async () => {
    state.calls.push("source");
    return true;
  });
});

const importInput = (extra: Row = {}) => ({
  ciConnectionId: CI,
  forgeRemoteId: "{r1}",
  ...extra,
});

describe("importRepository: an unregistered repository", () => {
  it("registers it with the New environment defaults and adds the source", async () => {
    const result = await importRepository(ENV_ID, importInput());

    expect(detect.detectComponentRepo).toHaveBeenCalledWith(
      CI,
      "acme/canary-a",
      "develop",
      // The importer's job role, checked again for the detection.
      { orgRole: state.orgRole }
    );
    expect(apps.registerSetupServices).toHaveBeenCalledTimes(1);
    expect(apps.registerSetupServices.mock.calls[0]?.[0]).toEqual([
      {
        componentKey: "canary-a",
        ciConnectionId: CI,
        forgeRemoteId: "{r1}",
        bundleImage: "canary-a-deploy",
        pipelineMode: "generated",
        buildSpec: {
          branches: ["develop"],
          images: [
            { name: "canary-a", dockerfile: "Dockerfile", context: "." },
          ],
          bundleFiles: [{ from: "compose.yaml", to: "compose.yaml" }],
          checks: [],
          tagShaLength: 7,
          timeoutMinutes: 60,
        },
      },
    ]);
    // The environment's branch builds; others would skip CI.
    expect(apps.registerSetupServices.mock.calls[0]?.[1]).toEqual({
      "canary-a": ["develop"],
    });
    expect(sources.insertProjectService).toHaveBeenCalledWith(
      PROJECT_ID,
      "canary-a"
    );
    expect(state.calls).toEqual(["detect", "register", "source"]);
    expect(result).toMatchObject({
      componentKey: "canary-a",
      defaultBranch: "develop",
      kindHint: "compose",
      registered: true,
      pipelineFileFailures: [],
    });
    expect(result.buildSpec?.branches).toEqual(["develop"]);
    // The registration is recorded first, then the source.
    expect(state.activity).toEqual([
      {
        actorId: "user-1",
        action: "serviceCatalog.registered",
        entityType: "service",
        entityId: "canary-a",
        data: {
          componentKey: "canary-a",
          repo: "acme/canary-a",
          connection: "Woodpecker",
          pipelineMode: "generated",
          project: "Canary",
        },
      },
      {
        actorId: "user-1",
        action: "project.sourceAdded",
        entityType: "project",
        entityId: PROJECT_ID,
        data: { project: "Canary", service: "canary-a" },
      },
    ]);
  });

  it("de-duplicates the key a repository name gives", async () => {
    state.services = [{ key: "canary-a" }, { key: "canary-a-2" }];
    const result = await importRepository(ENV_ID, importInput());
    expect(result.componentKey).toBe("canary-a-3");
  });

  it("keeps the key a Menara-generated pipeline file names", async () => {
    detection.pipeline = { kind: "menara", componentKey: "canary" };
    const result = await importRepository(ENV_ID, importInput());
    expect(result.componentKey).toBe("canary");
  });

  it("uses main when the CI server knows no default branch", async () => {
    const result = await importRepository(
      ENV_ID,
      importInput({ forgeRemoteId: "{r3}" })
    );
    expect(detect.detectComponentRepo).toHaveBeenCalledWith(
      CI,
      "acme/no-branch",
      "main",
      { orgRole: state.orgRole }
    );
    expect(result.defaultBranch).toBe("main");
  });

  it("refuses a repository with its own pipeline file (pipelineFileExists)", async () => {
    detection.pipeline = { kind: "custom", notifiesMenara: true };
    const error = await refusal(importRepository(ENV_ID, importInput()));
    expect(error).toBeInstanceOf(CodedHTTPException);
    expect(error).toMatchObject({ status: 409, code: "pipelineFileExists" });
    expect(apps.registerSetupServices).not.toHaveBeenCalled();
    expect(sources.insertProjectService).not.toHaveBeenCalled();
  });

  it("refuses a repository nothing can be built from (repoNotBuildable)", async () => {
    detection.composeFile = null;
    const error = await refusal(importRepository(ENV_ID, importInput()));
    expect(error).toMatchObject({ status: 400, code: "repoNotBuildable" });
    expect(apps.registerSetupServices).not.toHaveBeenCalled();
  });

  it("passes the registration's refusals on (componentKeyTaken, repoLinked, registrationRace)", async () => {
    for (const code of [
      "componentKeyTaken",
      "repoLinked",
      "registrationRace",
    ]) {
      apps.registerSetupServices.mockRejectedValueOnce(
        new CodedHTTPException(409, code, "refused")
      );
      const error = await refusal(importRepository(ENV_ID, importInput()));
      expect(error).toMatchObject({ status: 409, code });
    }
    expect(sources.insertProjectService).not.toHaveBeenCalled();
  });

  it("returns the pipeline file failures as a warning", async () => {
    const failure = {
      componentKey: "canary-a",
      branch: "develop",
      code: null,
      error: "Branch develop does not exist",
    };
    apps.registerSetupServices.mockResolvedValueOnce([failure]);
    const result = await importRepository(ENV_ID, importInput());
    expect(result.pipelineFileFailures).toEqual([failure]);
    expect(sources.insertProjectService).toHaveBeenCalled();
  });

  it("when the source cannot be added after registration, says so; a retry adds only the source", async () => {
    sources.insertProjectService.mockRejectedValueOnce(new Error("db down"));
    const error = await refusal(importRepository(ENV_ID, importInput()));
    expect(error).toBeInstanceOf(CodedHTTPException);
    expect(error).toMatchObject({
      status: 500,
      code: "importSourceFailed",
      params: { componentKey: "canary-a" },
    });
    expect(apps.registerSetupServices).toHaveBeenCalledTimes(1);
    // The registration happened, so it is in the feed.
    expect(state.activity.map((a) => a.action)).toEqual([
      "serviceCatalog.registered",
    ]);

    state.calls = [];
    const retry = await importRepository(ENV_ID, importInput());
    expect(apps.registerSetupServices).toHaveBeenCalledTimes(1);
    expect(state.calls).toEqual(["source"]);
    expect(retry).toMatchObject({
      componentKey: "canary-a",
      registered: false,
    });
  });
});

describe("importRepository: a registered repository", () => {
  it("adds its single service to the project's sources only", async () => {
    const result = await importRepository(
      ENV_ID,
      importInput({ forgeRemoteId: "{r2}" })
    );
    expect(detect.detectComponentRepo).not.toHaveBeenCalled();
    expect(apps.registerSetupServices).not.toHaveBeenCalled();
    expect(state.activity.map((a) => a.action)).toEqual([
      "project.sourceAdded",
    ]);
    expect(sources.insertProjectService).toHaveBeenCalledWith(
      PROJECT_ID,
      "hris"
    );
    expect(result).toEqual({
      componentKey: "hris",
      buildSpec: SPEC,
      defaultBranch: "main",
      kindHint: "compose",
      registered: false,
      pipelineFileFailures: [],
    });
  });

  it("is idempotent: an existing source is kept and not logged again", async () => {
    sources.insertProjectService.mockResolvedValueOnce(false);
    const result = await importRepository(
      ENV_ID,
      importInput({ forgeRemoteId: "{r2}" })
    );
    expect(result.componentKey).toBe("hris");
    expect(state.activity).toEqual([]);
  });

  it("hints the kind from the build spec's artifact", async () => {
    state.components.hris = {
      componentKey: "hris",
      pipelineMode: "generated",
      buildSpec: { ...SPEC, artifact: { kind: "jar" } },
    };
    const result = await importRepository(
      ENV_ID,
      importInput({ forgeRemoteId: "{r2}" })
    );
    expect(result.kindHint).toBe("jar");
  });

  it("asks for a choice when the repository builds several services", async () => {
    state.linked.push({
      componentKey: "hris-docs",
      ciRepoId: "7",
      repoFullName: "acme/hris",
    });
    state.components["hris-docs"] = {
      componentKey: "hris-docs",
      pipelineMode: "custom",
      buildSpec: null,
    };
    const error = await refusal(
      importRepository(ENV_ID, importInput({ forgeRemoteId: "{r2}" }))
    );
    expect(error).toMatchObject({
      status: 400,
      code: "componentChoiceRequired",
      params: { componentKeys: "hris,hris-docs" },
    });
    expect(sources.insertProjectService).not.toHaveBeenCalled();

    const chosen = await importRepository(
      ENV_ID,
      importInput({ forgeRemoteId: "{r2}", componentKey: "hris-docs" })
    );
    expect(chosen).toMatchObject({
      componentKey: "hris-docs",
      buildSpec: null,
    });
    expect(sources.insertProjectService).toHaveBeenCalledWith(
      PROJECT_ID,
      "hris-docs"
    );

    // A key the repository does not build is not a choice.
    const wrong = await refusal(
      importRepository(
        ENV_ID,
        importInput({ forgeRemoteId: "{r2}", componentKey: "other" })
      )
    );
    expect(wrong).toMatchObject({
      status: 400,
      code: "componentChoiceRequired",
    });
  });
});

describe("importRepository: who and what", () => {
  it("refuses a user without canRegisterApp even with deploy:configure", async () => {
    state.orgRole = "pm";
    state.projectRole = "engineer";
    const error = await refusal(importRepository(ENV_ID, importInput()));
    expect(error.status).toBe(403);
    expect(apps.listRegistrableRepos).not.toHaveBeenCalled();
    expect(apps.registerSetupServices).not.toHaveBeenCalled();
    expect(sources.insertProjectService).not.toHaveBeenCalled();
  });

  it("refuses QA (no deploy:configure) and a viewer", async () => {
    for (const role of ["qa", "viewer"]) {
      state.projectRole = role;
      const error = await refusal(importRepository(ENV_ID, importInput()));
      expect(error.status).toBe(403);
    }
    expect(apps.listRegistrationConnections).not.toHaveBeenCalled();
  });

  it("is a 404 for an environment the user cannot see", async () => {
    state.projectRole = null;
    const error = await refusal(importRepository(ENV_ID, importInput()));
    expect(error.status).toBe(404);
  });

  it("refuses a connection the user may not import from (noRegistrationConnection)", async () => {
    for (const ciConnectionId of [OTHER_CI, TOKENLESS_CI]) {
      const error = await refusal(
        importRepository(ENV_ID, importInput({ ciConnectionId }))
      );
      expect(error).toMatchObject({
        status: 400,
        code: "noRegistrationConnection",
      });
    }
    expect(apps.listRegistrableRepos).not.toHaveBeenCalled();
  });

  it("is a 404 repoNotFound for a repository the CI server does not list", async () => {
    const error = await refusal(
      importRepository(ENV_ID, importInput({ forgeRemoteId: "{nope}" }))
    );
    expect(error).toMatchObject({ status: 404, code: "repoNotFound" });
  });
});

describe("getImportOptions", () => {
  it("offers the connections an engineer may import from", async () => {
    expect(await getImportOptions(ENV_ID)).toEqual({
      canImport: true,
      connections: [{ id: CI, name: "Woodpecker" }],
    });
  });

  it("no import without canRegisterApp, or for QA", async () => {
    state.orgRole = "pm";
    expect(await getImportOptions(ENV_ID)).toEqual({
      canImport: false,
      connections: [],
    });
    state.orgRole = "engineer";
    state.projectRole = "qa";
    expect(await getImportOptions(ENV_ID)).toEqual({
      canImport: false,
      connections: [],
    });
    expect(apps.listRegistrationConnections).not.toHaveBeenCalled();
  });
});

describe("routes", () => {
  it("POST /api/deploys/import-repository imports", async () => {
    const res = await request("/api/deploys/import-repository", {
      method: "POST",
      body: {
        environmentId: ENV_ID,
        ...importInput({ forgeRemoteId: "{r2}" }),
      },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ componentKey: "hris" });
  });

  it("POST /api/deploys/import-repository validates its body", async () => {
    for (const body of [
      { environmentId: "nope", ...importInput() },
      { environmentId: ENV_ID, forgeRemoteId: "{r1}" },
      { environmentId: ENV_ID, ...importInput({ forgeRemoteId: "" }) },
      { environmentId: ENV_ID, ...importInput({ componentKey: "Bad Key!" }) },
      { environmentId: ENV_ID, ...importInput({ extra: true }) },
    ]) {
      const res = await request("/api/deploys/import-repository", {
        method: "POST",
        body,
      });
      expect(res.status).toBe(400);
    }
    expect(apps.registerSetupServices).not.toHaveBeenCalled();
    expect(sources.insertProjectService).not.toHaveBeenCalled();
  });

  it("POST answers a coded refusal with its code and params", async () => {
    state.linked.push({
      componentKey: "hris-docs",
      ciRepoId: "7",
      repoFullName: "acme/hris",
    });
    const res = await request("/api/deploys/import-repository", {
      method: "POST",
      body: {
        environmentId: ENV_ID,
        ...importInput({ forgeRemoteId: "{r2}" }),
      },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "componentChoiceRequired",
      params: { componentKeys: "hris,hris-docs" },
    });
  });

  it("GET /api/deploys/import-options answers and validates", async () => {
    const res = await request(
      `/api/deploys/import-options?environmentId=${ENV_ID}`
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      canImport: true,
      connections: [{ id: CI, name: "Woodpecker" }],
    });
    const bad = await request("/api/deploys/import-options?environmentId=x");
    expect(bad.status).toBe(400);
  });
});

describe("the registration in the activity feed", () => {
  it("is in the integrations area and rendered by the feed", () => {
    expect(activityArea("serviceCatalog.registered")).toBe("integrations");
    const feed = readFileSync(
      "web/routes/$locale/_app/-components/admin/activity-feed.tsx",
      "utf8"
    );
    expect(feed).toContain('case "serviceCatalog.registered":');
  });

  for (const locale of locales) {
    it(`${locale} has the sentence`, () => {
      const { activity } = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as { activity: Record<string, string> };
      for (const name of ["actor", "service", "repo", "project"]) {
        expect(activity.serviceRegistered).toContain(`{${name}}`);
      }
    });
  }
});
