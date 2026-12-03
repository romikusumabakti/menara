import { beforeEach, describe, expect, it, vi } from "vitest";

// POST /api/servers/:id/check-disk: org server:manage, or any project role on
// an environment whose services run on the server; everyone else gets a 403.

const SERVER_ID = "0197f3a0-1b2c-7def-8000-0123456789a1";
const OTHER_ID = "0197f3a0-1b2c-7def-8000-0123456789a2";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789b1";
const PROJECT_A = "0197f3a0-1b2c-7def-8000-0123456789c1";
const PROJECT_B = "0197f3a0-1b2c-7def-8000-0123456789c2";

const state = vi.hoisted(() => ({
  orgRole: "admin" as string,
  signInMethod: "passkey" as string | null,
  projectRoles: {} as Record<string, string>,
  infraOnly: false,
}));

const session = () => ({
  user: { id: USER_ID, role: state.orgRole },
  session: { signInMethod: state.signInMethod },
});

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => session()),
  getServerSession: vi.fn(async () => session()),
}));
vi.mock("@/lib/access-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/access-scope")>()),
  accessScopeFromSession: vi.fn(async () => ({
    userId: USER_ID,
    orgRole: state.orgRole,
    projectRoles: state.projectRoles,
    seesAllProjects: false,
  })),
}));

const repo = vi.hoisted(() => ({
  findServerForDiskCheck: vi.fn(),
  projectIdsUsingServer: vi.fn(),
}));
vi.mock("@/server/services/server-disk-repository", () => repo);

const DISK = {
  checkedAt: "2026-12-03T00:00:00.000Z",
  status: "ok",
  mounts: [],
};
const monitor = vi.hoisted(() => ({ checkServerDisk: vi.fn() }));
vi.mock("@/lib/disk/monitor", () => monitor);

const { app } = await import("@/server/app");

beforeEach(() => {
  vi.clearAllMocks();
  state.orgRole = "admin";
  state.signInMethod = "passkey";
  state.projectRoles = {};
  state.infraOnly = false;
  repo.findServerForDiskCheck.mockImplementation(async (id: string) =>
    id === SERVER_ID ? { id, infraOnly: state.infraOnly } : null
  );
  repo.projectIdsUsingServer.mockResolvedValue([PROJECT_A]);
  monitor.checkServerDisk.mockResolvedValue(DISK);
});

const check = (id = SERVER_ID) =>
  app.request(`/api/servers/${id}/check-disk`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });

describe("check server disk API", () => {
  it("lets server:manage check and returns the new disk status", async () => {
    repo.projectIdsUsingServer.mockResolvedValue([]);
    const res = await check();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(DISK);
    expect(monitor.checkServerDisk).toHaveBeenCalledWith(SERVER_ID);
  });

  it("lets a project member of an environment using the server check", async () => {
    state.orgRole = "qa";
    state.signInMethod = "password";
    state.projectRoles = { [PROJECT_A]: "qa" };
    const res = await check();
    expect(res.status).toBe(200);
    expect(monitor.checkServerDisk).toHaveBeenCalledWith(SERVER_ID);
  });

  it("refuses a member of other projects only", async () => {
    state.orgRole = "qa";
    state.projectRoles = { [PROJECT_B]: "qa" };
    expect((await check()).status).toBe(403);
    expect(monitor.checkServerDisk).not.toHaveBeenCalled();
  });

  it("refuses a server nobody's environment uses to non-managers", async () => {
    state.orgRole = "engineer";
    state.projectRoles = { [PROJECT_A]: "engineer" };
    repo.projectIdsUsingServer.mockResolvedValue([]);
    expect((await check()).status).toBe(403);
    expect(monitor.checkServerDisk).not.toHaveBeenCalled();
  });

  it("does not count server:manage from a weak sign-in", async () => {
    state.signInMethod = "password";
    repo.projectIdsUsingServer.mockResolvedValue([]);
    expect((await check()).status).toBe(403);
  });

  it("answers 404 for an unknown server", async () => {
    expect((await check(OTHER_ID)).status).toBe(404);
    expect(monitor.checkServerDisk).not.toHaveBeenCalled();
  });
});
