import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";

// What each environment of a project runs: the environments come from the
// project, the read is one call for all of them, the CI connection id stays
// on the server, and a project the caller cannot see is not found.

const PROJECT_ID = "0197f3a0-1b2c-7def-8000-0123456789f1";
const mocks = vi.hoisted(() => ({
  rows: [] as { id: string }[],
  resolve: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => mocks.rows }) }),
  },
}));
vi.mock("@/lib/running-sources", () => ({
  resolveRunningTargets: vi.fn(),
  resolveRunningTargetsByEnvironment: mocks.resolve,
}));

const { getProjectRunningFor } = await import("@/server/services/environments");

const scope = (role: "viewer" | null): AccessScope => ({
  userId: "0197f3a0-1b2c-7def-8000-0123456789a9",
  orgRole: "engineer",
  projectRoles: role ? { [PROJECT_ID]: role } : {},
  seesAllProjects: false,
});

beforeEach(() => {
  mocks.rows = [{ id: "e1" }, { id: "e2" }];
  mocks.resolve.mockReset().mockResolvedValue({
    e1: [{ componentKey: "web", ciConnectionId: "ci-1", tag: "v7" }],
  });
});

describe("getProjectRunningFor", () => {
  it("reads every environment of the project in one call", async () => {
    expect(await getProjectRunningFor(scope("viewer"), PROJECT_ID)).toEqual({
      e1: [{ componentKey: "web", tag: "v7" }],
    });
    expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith(["e1", "e2"]);
  });

  it("is not found for a project the caller cannot see", async () => {
    await expect(
      getProjectRunningFor(scope(null), PROJECT_ID)
    ).rejects.toMatchObject({ status: 404 });
    expect(mocks.resolve).not.toHaveBeenCalled();
  });
});
