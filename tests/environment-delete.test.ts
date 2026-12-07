import { beforeEach, describe, expect, it, vi } from "vitest";

// The row-only delete ("Remove from Menara only") is for org server:manage
// (admin, infra) only. Deleting an environment cascades to its variables. Escrowed ones (e.g. the
// HRIS DATA_ENCRYPTION_KEY) exist nowhere else, so a delete is refused (409)
// while the environment has any, unless an admin with org
// integration:manage confirms it explicitly. Every delete that removes
// variables leaves an activity entry (names and count, never values).

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a1";

const state = vi.hoisted(() => ({
  orgRole: "engineer" as string,
  signInMethod: "passkey" as string,
  variables: [] as { name: string; escrow: boolean }[],
  // Rows the DELETE … RETURNING yields (empty: nothing matched).
  deleted: [] as { name: string }[],
  deletes: 0,
  activity: [] as unknown[],
  // db services that still record the Assistant's read-only login.
  assistantLogins: [] as { id: string }[],
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: async () => ({
    user: { id: USER_ID, role: state.orgRole },
    session: { signInMethod: state.signInMethod },
  }),
  getServerSession: async () => ({
    user: { id: USER_ID, role: state.orgRole },
    session: { signInMethod: state.signInMethod },
  }),
}));
vi.mock("@/lib/authz", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/authz")>();
  return {
    ForbiddenError: real.ForbiddenError,
    orgGrantAllows: real.orgGrantAllows,
    orgGrantRole: real.orgGrantRole,
    requireOrgGrant: real.requireOrgGrant,
    getProjectRole: async () => "engineer",
    projectScope: () => undefined,
    requireOrgPermission: async () => undefined,
    requireProjectPermission: async () => ({
      session: {
        user: { id: USER_ID, role: state.orgRole },
        session: { signInMethod: state.signInMethod },
      },
      role: "engineer",
      projectId: "0197f3a0-1b2c-7def-8000-0123456789f1",
    }),
  };
});
vi.mock("@/lib/activity", () => ({
  recordActivity: async (entry: unknown) => {
    state.activity.push(entry);
  },
}));
vi.mock("@/lib/secrets", () => ({
  encryptNullable: (v: string | null | undefined) => v ?? null,
}));
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));

// No teardown under way (lib/teardown/guard has its own tests).
vi.mock("@/lib/teardown/guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/teardown/guard")>()),
  tearingDownIn: async () => teardown.blocks,
  holdEnvironmentExclusive: async () => {},
}));
const teardown = vi.hoisted(() => ({ blocks: false, running: false }));

vi.mock("@/lib/teardown/repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/teardown/repository")>()),
  teardownState: async () => ({
    planned: teardown.running,
    running: teardown.running,
    progressed: teardown.running,
  }),
}));

vi.mock("@/lib/db", async () => {
  const schema = await import("@/lib/db/schema");
  const rowsFor = (table: unknown): unknown[] => {
    if (table === schema.environments) return [{ name: "HRIS Dev" }];
    if (table === schema.environmentVariables) return state.variables;
    if (table === schema.environmentServices) return state.assistantLogins;
    return [];
  };
  // biome-ignore lint/suspicious/noExplicitAny: self-referential mock builder
  const select = (): any => {
    let table: unknown;
    // biome-ignore lint/suspicious/noExplicitAny: self-referential mock builder
    const chain: any = {
      from: (t: unknown) => {
        table = t;
        return chain;
      },
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      // biome-ignore lint/suspicious/noThenProperty: awaitable query builder
      then: (resolve: (rows: unknown[]) => unknown, reject: () => unknown) =>
        Promise.resolve(rowsFor(table)).then(resolve, reject),
    };
    return chain;
  };
  const db = {
    select,
    // Counts the environment's own DELETE; the drain of its old
    // s3_connections rows before it is another table.
    delete: (table: unknown) => {
      if (table === schema.environments) state.deletes++;
      return {
        where: () => ({ returning: async () => state.deleted }),
      };
    },
    // The drain detaching the old rows an archive or the legacy backup
    // setting still names.
    update: () => ({ set: () => ({ where: async () => [] }) }),
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  };
  return { db };
});

const { deleteEnvironment } = await import("@/server/services/environments");

beforeEach(() => {
  // server:manage, but not integration:manage.
  state.orgRole = "infra";
  state.signInMethod = "passkey";
  state.variables = [];
  state.deleted = [{ name: "HRIS Dev" }];
  state.deletes = 0;
  state.activity = [];
  state.assistantLogins = [];
});

describe("deleteEnvironment and escrowed variables", () => {
  it("refuses (403) a caller without org server:manage", async () => {
    for (const role of ["engineer", "qa", "observer"]) {
      state.orgRole = role;
      await expect(deleteEnvironment(ENV_ID)).rejects.toMatchObject({
        status: 403,
      });
    }
    expect(state.deletes).toBe(0);
  });

  it("refuses a password-only admin with the strong sign-in code, deleting nothing", async () => {
    state.orgRole = "admin";
    state.signInMethod = "password";
    await expect(deleteEnvironment(ENV_ID)).rejects.toMatchObject({
      status: 403,
      code: "strong_sign_in_required",
    });
    expect(state.deletes).toBe(0);
  });

  it("lets a passkey admin delete it", async () => {
    state.orgRole = "admin";
    expect(await deleteEnvironment(ENV_ID)).toMatchObject({ success: true });
    expect(state.deletes).toBe(1);
  });

  it("does not take the escrow confirmation from a password-only admin", async () => {
    state.orgRole = "admin";
    state.signInMethod = "password";
    state.variables = [{ name: "DATA_ENCRYPTION_KEY", escrow: true }];
    await expect(
      deleteEnvironment(ENV_ID, { confirmEscrowedDeletion: true })
    ).rejects.toMatchObject({ status: 403 });
    expect(state.deletes).toBe(0);
  });

  it("deletes an environment without variables and records the delete", async () => {
    expect(await deleteEnvironment(ENV_ID)).toMatchObject({ success: true });
    expect(state.deletes).toBe(1);
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "environment.deleted",
        entityId: ENV_ID,
      }),
    ]);
  });

  it("refuses (409) while the environment has escrowed variables", async () => {
    state.variables = [
      { name: "APP_NAME", escrow: false },
      { name: "DATA_ENCRYPTION_KEY", escrow: true },
    ];
    for (const options of [{}, { confirmEscrowedDeletion: false }]) {
      await expect(deleteEnvironment(ENV_ID, options)).rejects.toMatchObject({
        status: 409,
        message: "environmentHasEscrowedVariables",
      });
    }
    expect(state.deletes).toBe(0);
    expect(state.activity).toEqual([]);
  });

  it("refuses the confirmation from a caller without integration:manage", async () => {
    state.variables = [{ name: "DATA_ENCRYPTION_KEY", escrow: true }];
    await expect(
      deleteEnvironment(ENV_ID, { confirmEscrowedDeletion: true })
    ).rejects.toMatchObject({
      status: 409,
      code: "environmentHasEscrowedVariables",
    });
    expect(state.deletes).toBe(0);
  });

  it("lets an admin delete it with the explicit confirmation, and records it", async () => {
    state.orgRole = "admin";
    state.variables = [
      { name: "APP_NAME", escrow: false },
      { name: "DATA_ENCRYPTION_KEY", escrow: true },
    ];
    await expect(deleteEnvironment(ENV_ID)).rejects.toMatchObject({
      status: 409,
    });
    expect(
      await deleteEnvironment(ENV_ID, { confirmEscrowedDeletion: true })
    ).toMatchObject({ success: true });
    expect(state.deletes).toBe(1);
    expect(state.activity).toEqual([
      {
        actorId: USER_ID,
        action: "environment.deletedWithVariables",
        entityType: "environment",
        entityId: ENV_ID,
        data: {
          environment: "HRIS Dev",
          count: 2,
          names: "APP_NAME, DATA_ENCRYPTION_KEY",
        },
      },
    ]);
  });

  it("records a delete that removes plain variables only", async () => {
    state.variables = [{ name: "APP_NAME", escrow: false }];
    expect(await deleteEnvironment(ENV_ID)).toMatchObject({ success: true });
    expect(state.activity).toHaveLength(1);
    expect(JSON.stringify(state.activity)).toContain('"count":1');
  });

  it("answers 409 when a variable was escrowed between the check and the delete", async () => {
    state.variables = [{ name: "APP_NAME", escrow: false }];
    // The conditional DELETE matched nothing although the row exists.
    state.deleted = [];
    await expect(deleteEnvironment(ENV_ID)).rejects.toMatchObject({
      status: 409,
    });
    expect(state.activity).toEqual([]);
  });

  it("refuses (409) while a db service records the Assistant's read-only login, deleting nothing", async () => {
    state.assistantLogins = [{ id: "svc-db" }];
    for (const confirm of [false, true]) {
      state.orgRole = confirm ? "admin" : "infra";
      await expect(
        deleteEnvironment(ENV_ID, { confirmEscrowedDeletion: confirm })
      ).rejects.toMatchObject({
        status: 409,
        code: "assistantDbLoginRecorded",
      });
    }
    expect(state.deletes).toBe(0);
    expect(state.activity).toEqual([]);
  });

  it("refuses (409 teardownRunning) while a teardown runs, deleting nothing", async () => {
    teardown.running = true;
    try {
      await expect(deleteEnvironment(ENV_ID)).rejects.toMatchObject({
        status: 409,
        code: "teardownRunning",
      });
      expect(state.deletes).toBe(0);
    } finally {
      teardown.running = false;
    }
  });
});
