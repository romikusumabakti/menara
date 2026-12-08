process.env.SECRETS_KEY ??= Buffer.alloc(32, 7).toString("base64");

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  signInMethod: "password" as string | null,
}));

vi.mock("@/lib/access-scope", async (importOriginal) => {
  // The session's scope with the real sign-in strength; only the project
  // lookup is replaced.
  const real = await importOriginal<typeof import("@/lib/access-scope")>();
  const { isStrongSignIn } = await import("@/lib/sign-in-method");
  return {
    ...real,
    accessScopeFromSession: vi.fn(async () => ({
      userId: "u1",
      orgRole: "engineer",
      projectRoles: { p1: "engineer" },
      seesAllProjects: false,
      strongSignIn: isStrongSignIn(state.signInMethod),
    })),
    requireProjectPermissionIn: vi.fn(async () => ({
      role: "engineer",
      projectId: "p1",
    })),
  };
});

const activity = vi.hoisted(() => ({ recordActivity: vi.fn() }));
vi.mock("@/lib/activity", () => activity);

vi.mock("@/lib/variables/repository", () => ({
  getEnvironmentContext: vi.fn(async () => ({
    id: "e1",
    name: "prod",
    envFileManaged: true,
  })),
  listEnvironmentServiceKeys: vi.fn(async () => []),
  listVariables: vi.fn(async () => [
    {
      id: "v1",
      name: "TOKEN",
      kind: "secret",
      value: encryptSecret("hunter2"),
      escrow: false,
      updatedBy: null,
      updatedByName: null,
    },
  ]),
}));

const { encryptSecret } = await import("@/lib/secrets");
const { accessScopeFromSession } = await import("@/lib/access-scope");
const { listVariablesFor } = await import("@/server/services/variables");

const listVariables = async (
  environmentId: string,
  opts: { reveal: boolean }
) => listVariablesFor(await accessScopeFromSession(), environmentId, opts);

describe("listVariables reveal needs a strong sign-in", () => {
  beforeEach(() => {
    state.signInMethod = "password";
    activity.recordActivity.mockClear();
  });

  it("refuses a password session with the coded 403 and records nothing", async () => {
    const error = await listVariables("e1", { reveal: true }).catch(
      (e: unknown) => e
    );
    expect(error).toMatchObject({
      status: 403,
      code: "strong_sign_in_required",
    });
    expect(activity.recordActivity).not.toHaveBeenCalled();
  });

  it("still lists the masked values for a password session", async () => {
    const result = await listVariables("e1", { reveal: false });
    expect(result.variables).toHaveLength(1);
    expect(result.variables[0]?.value).toBeNull();
  });

  it("lets a passkey session reveal and records it", async () => {
    state.signInMethod = "passkey";
    const result = await listVariables("e1", { reveal: true });
    expect(result.variables[0]?.value).toBe("hunter2");
    expect(activity.recordActivity).toHaveBeenCalledTimes(1);
  });
});
