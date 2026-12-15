import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import { BranchLimitError } from "@/lib/ci/forges/bitbucket";
import { CiProviderError } from "@/lib/ci/types";
import { errorCode } from "@/server/errors";

/**
 * A repository's branch names for the branch pickers: registrants read any
 * repo of the connection; project members with environment:update or
 * deploy:configure read the repos registered services build. Forge failures
 * answer 409 branchListUnavailable with a reason, never the forge's text.
 */

const CONN = "0197f3a0-1b2c-7def-8000-0123456789c2";
const PROJECT = "0197f3a0-1b2c-7def-8000-0123456789d1";
const REPO = "acme/web";
const AUTH = { username: "bot", token: "secret" };

const mocks = vi.hoisted(() => ({
  listBranches: vi.fn(),
  getForgeCredentials: vi.fn(),
  linkedCiRepos: vi.fn(),
  requireAnyProjectPermissionIn: vi.fn(),
}));

vi.mock("@/lib/ci/forges/bitbucket", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ci/forges/bitbucket")>()),
  listBranches: mocks.listBranches,
}));
vi.mock("@/server/services/ci-connections", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/server/services/ci-connections")
  >()),
  getForgeCredentials: mocks.getForgeCredentials,
}));
vi.mock("@/lib/apps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/apps")>()),
  linkedCiRepos: mocks.linkedCiRepos,
}));
// The real project check, observed: the test asserts its alternatives.
vi.mock("@/lib/access-scope", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/access-scope")>();
  mocks.requireAnyProjectPermissionIn.mockImplementation(
    real.requireAnyProjectPermissionIn
  );
  return {
    ...real,
    requireAnyProjectPermissionIn: mocks.requireAnyProjectPermissionIn,
  };
});
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));

const { listRepoBranchesFor } = await import("@/server/services/apps");

const registrant: AccessScope = {
  userId: "user-1",
  orgRole: "admin",
  projectRoles: {},
  seesAllProjects: true,
};
const projectEngineer: AccessScope = {
  userId: "user-2",
  orgRole: "qa",
  projectRoles: { [PROJECT]: "engineer" },
  seesAllProjects: false,
};
const projectViewer: AccessScope = {
  ...projectEngineer,
  projectRoles: { [PROJECT]: "viewer" },
};

async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).not.toBeNull();
  const { status, params } = error as { status: number; params?: unknown };
  return { status, code: errorCode(error), params };
}

beforeEach(() => {
  mocks.listBranches.mockReset();
  mocks.getForgeCredentials.mockReset();
  mocks.linkedCiRepos.mockReset();
  mocks.requireAnyProjectPermissionIn.mockClear();
  mocks.getForgeCredentials.mockResolvedValue({
    forge: "bitbucket",
    auth: AUTH,
  });
  mocks.linkedCiRepos.mockResolvedValue([]);
});

describe("listRepoBranchesFor", () => {
  it("lists branches for a registrant", async () => {
    mocks.listBranches.mockResolvedValue([
      "zeta",
      "development",
      "main",
      "feature/a",
    ]);
    await expect(
      listRepoBranchesFor(registrant, {
        connectionId: CONN,
        repoFullName: REPO,
      })
    ).resolves.toEqual({
      branches: ["main", "development", "feature/a", "zeta"],
    });
    expect(mocks.getForgeCredentials).toHaveBeenCalledWith(CONN);
    expect(mocks.listBranches).toHaveBeenCalledWith(AUTH, REPO);
  });

  it("drops names the server would reject", async () => {
    mocks.listBranches.mockResolvedValue(["main", "bad..name", "-x"]);
    await expect(
      listRepoBranchesFor(registrant, {
        connectionId: CONN,
        repoFullName: REPO,
      })
    ).resolves.toEqual({ branches: ["main"] });
  });

  it("lets a registrant with projectId read an unregistered repo, without the project check", async () => {
    mocks.listBranches.mockResolvedValue(["main"]);
    await expect(
      listRepoBranchesFor(registrant, {
        connectionId: CONN,
        repoFullName: REPO,
        projectId: PROJECT,
      })
    ).resolves.toEqual({ branches: ["main"] });
    expect(mocks.requireAnyProjectPermissionIn).not.toHaveBeenCalled();
    expect(mocks.linkedCiRepos).not.toHaveBeenCalled();
  });

  it("allows a project engineer for a registered repo of any service", async () => {
    mocks.linkedCiRepos.mockResolvedValue([
      { componentKey: "other-web", ciRepoId: "7", repoFullName: REPO },
    ]);
    mocks.listBranches.mockResolvedValue(["master", "main"]);
    await expect(
      listRepoBranchesFor(projectEngineer, {
        connectionId: CONN,
        repoFullName: REPO,
        projectId: PROJECT,
      })
    ).resolves.toEqual({ branches: ["main", "master"] });
    expect(mocks.requireAnyProjectPermissionIn).toHaveBeenCalledWith(
      projectEngineer,
      { projectId: PROJECT },
      [{ environment: ["update"] }, { deploy: ["configure"] }]
    );
    expect(mocks.linkedCiRepos).toHaveBeenCalledWith(CONN);
  });

  it("refuses an unregistered repo to a non-registrant", async () => {
    mocks.linkedCiRepos.mockResolvedValue([
      { componentKey: "api", ciRepoId: "8", repoFullName: "acme/api" },
    ]);
    expect(
      await refusal(
        listRepoBranchesFor(projectEngineer, {
          connectionId: CONN,
          repoFullName: REPO,
          projectId: PROJECT,
        })
      )
    ).toMatchObject({ status: 403 });
    expect(mocks.listBranches).not.toHaveBeenCalled();
  });

  it("refuses a non-registrant without projectId", async () => {
    mocks.linkedCiRepos.mockResolvedValue([
      { componentKey: "web", ciRepoId: "7", repoFullName: REPO },
    ]);
    expect(
      await refusal(
        listRepoBranchesFor(projectEngineer, {
          connectionId: CONN,
          repoFullName: REPO,
        })
      )
    ).toMatchObject({ status: 403 });
    expect(mocks.getForgeCredentials).not.toHaveBeenCalled();
    expect(mocks.listBranches).not.toHaveBeenCalled();
  });

  it("refuses a non-registrant without the project permission", async () => {
    mocks.linkedCiRepos.mockResolvedValue([
      { componentKey: "web", ciRepoId: "7", repoFullName: REPO },
    ]);
    expect(
      await refusal(
        listRepoBranchesFor(projectViewer, {
          connectionId: CONN,
          repoFullName: REPO,
          projectId: PROJECT,
        })
      )
    ).toMatchObject({ status: 403 });
    expect(mocks.listBranches).not.toHaveBeenCalled();
  });

  it.each([
    [
      "an unsupported forge",
      () =>
        mocks.getForgeCredentials.mockResolvedValue({
          forge: "github",
          auth: AUTH,
        }),
      "unsupported-forge",
    ],
    [
      "no forge credentials",
      () =>
        mocks.getForgeCredentials.mockResolvedValue({
          forge: "bitbucket",
          auth: null,
        }),
      "no-credentials",
    ],
    [
      "too many branches",
      () =>
        mocks.listBranches.mockRejectedValue(
          new BranchLimitError("More than 5000 branches", 0)
        ),
      "too-many-branches",
    ],
    [
      "a forge refusal",
      () =>
        mocks.listBranches.mockRejectedValue(
          new CiProviderError("Bitbucket said no", 403)
        ),
      "forge-refused",
    ],
    [
      "a forge auth failure",
      () =>
        mocks.listBranches.mockRejectedValue(
          new CiProviderError("Bitbucket said who", 401)
        ),
      "forge-refused",
    ],
    [
      "a repository the forge does not show",
      () =>
        mocks.listBranches.mockRejectedValue(
          new CiProviderError("Bitbucket said not found", 404)
        ),
      "forge-refused",
    ],
    [
      "an unreachable forge",
      () =>
        mocks.listBranches.mockRejectedValue(
          new CiProviderError("fetch failed", 0)
        ),
      "forge-unreachable",
    ],
    [
      "a forge server error",
      () =>
        mocks.listBranches.mockRejectedValue(
          new CiProviderError("Bad gateway", 502)
        ),
      "forge-unreachable",
    ],
  ])(
    "maps forge failures to branchListUnavailable reasons: %s",
    async (_label, arrange, reason) => {
      arrange();
      const error = await listRepoBranchesFor(registrant, {
        connectionId: CONN,
        repoFullName: REPO,
      }).then(
        () => null,
        (e: unknown) => e
      );
      expect(error).toMatchObject({
        status: 409,
        code: "branchListUnavailable",
        params: { reason },
      });
      // Never the forge's own text.
      expect((error as Error).message).toBe("branchListUnavailable");
    }
  );
});
