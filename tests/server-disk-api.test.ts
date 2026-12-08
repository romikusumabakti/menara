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
vi.mock("@/lib/access-scope", async (importOriginal) => {
  const { isStrongSignIn } = await import("@/lib/sign-in-method");
  return {
    ...(await importOriginal<typeof import("@/lib/access-scope")>()),
    accessScopeFromSession: vi.fn(async () => ({
      userId: USER_ID,
      orgRole: state.orgRole,
      projectRoles: state.projectRoles,
      seesAllProjects: false,
      strongSignIn: isStrongSignIn(state.signInMethod),
    })),
  };
});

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
    state.infraOnly = true;
    state.projectRoles = { [PROJECT_A]: "engineer" };
    repo.projectIdsUsingServer.mockResolvedValue([]);
    expect((await check()).status).toBe(403);
    expect(monitor.checkServerDisk).not.toHaveBeenCalled();
  });

  it("does not count server:manage from a weak sign-in", async () => {
    state.signInMethod = "password";
    repo.projectIdsUsingServer.mockResolvedValue([]);
    const res = await check();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: "strong_sign_in_required",
    });
  });

  it("answers the plain 403 when the role lacks server:manage", async () => {
    state.orgRole = "qa";
    state.signInMethod = "password";
    const res = await check();
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).not.toContain(
      "strong_sign_in_required"
    );
  });

  it("shares one in-flight check between concurrent requests", async () => {
    let finish: (disk: typeof DISK) => void = () => {};
    monitor.checkServerDisk.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const first = check();
    const second = check();
    await vi.waitFor(() =>
      expect(monitor.checkServerDisk).toHaveBeenCalledTimes(1)
    );
    finish(DISK);
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await b.json()).toEqual(DISK);
    expect(monitor.checkServerDisk).toHaveBeenCalledTimes(1);

    // Once settled, the next request probes again.
    monitor.checkServerDisk.mockResolvedValue(DISK);
    expect((await check()).status).toBe(200);
    expect(monitor.checkServerDisk).toHaveBeenCalledTimes(2);
  });

  it("answers a result under a minute old without probing again", async () => {
    const fresh = {
      checkedAt: new Date(Date.now() - 30_000).toISOString(),
      status: "warning",
      mounts: [],
    };
    repo.findServerForDiskCheck.mockResolvedValue({
      id: SERVER_ID,
      infraOnly: false,
      disk: fresh,
    });
    const res = await check();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(fresh);
    expect(monitor.checkServerDisk).not.toHaveBeenCalled();

    // A result a minute old or older is probed again.
    repo.findServerForDiskCheck.mockResolvedValue({
      id: SERVER_ID,
      infraOnly: false,
      disk: {
        ...fresh,
        checkedAt: new Date(Date.now() - 61_000).toISOString(),
      },
    });
    expect((await check()).status).toBe(200);
    expect(monitor.checkServerDisk).toHaveBeenCalledTimes(1);
  });

  it("answers 404 for an unknown server", async () => {
    expect((await check(OTHER_ID)).status).toBe(404);
    expect(monitor.checkServerDisk).not.toHaveBeenCalled();
  });
});
