import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";

// A saved query's create, change and delete leave an activity row, the UI's
// and an agent's alike (one core); an agent's carries its channel and the
// approval the delete consumed.

const USER = "0197f3a0-1b2c-7def-8000-0000000000b1";
const ENV = "0197f3a0-1b2c-7def-8000-00000000e0e1";
const ID = "0197f3a0-1b2c-7def-8000-0000000000d1";
const PROJECT = "0197f3a0-1b2c-7def-8000-0000000000a1";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
  approvalId: "approval-7",
};

const state = vi.hoisted(() => ({ activity: [] as Record<string, unknown>[] }));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.activity.push(input);
  },
}));
vi.mock("@/lib/access-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/access-scope")>()),
  requireProjectPermissionIn: vi.fn(async () => ({
    role: "engineer",
    projectId: PROJECT,
  })),
}));
vi.mock("@/lib/db", () => {
  const row = {
    id: ID,
    userId: USER,
    projectId: PROJECT,
    environmentId: ENV,
    database: null,
    name: "Open orders",
    text: "select 1",
    shared: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const chain = (rows: unknown[]) => {
    const q: Record<string, unknown> = {};
    for (const m of ["from", "where", "limit", "orderBy", "leftJoin"]) {
      q[m] = () => q;
    }
    q.returning = async () => rows;
    // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
    q.then = (r: (v: unknown) => unknown) => Promise.resolve(rows).then(r);
    return q;
  };
  const handle: Record<string, unknown> = {
    select: () => chain([row]),
    insert: () => ({ values: () => chain([row]) }),
    update: () => ({ set: () => chain([row]) }),
    delete: () => chain([]),
    execute: async () => [],
    transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        ...handle,
        select: () => chain([{ n: 0 }]),
        insert: () => ({ values: () => chain([row]) }),
      }),
  };
  return { db: handle, pgClient: vi.fn() };
});

const { createSavedQueryFor, updateSavedQueryFor, deleteSavedQueryFor } =
  await import("@/server/services/db-client-queries");

const scope: AccessScope = {
  userId: USER,
  orgRole: "engineer",
  projectRoles: { [PROJECT]: "engineer" },
  seesAllProjects: false,
};

beforeEach(() => {
  state.activity = [];
});

describe("saved query activity", () => {
  it("records a UI create without a channel", async () => {
    await createSavedQueryFor(scope, {
      environmentId: ENV,
      database: null,
      name: "Open orders",
      text: "select 1",
      shared: false,
    });
    expect(state.activity).toEqual([
      expect.objectContaining({
        actorId: USER,
        action: "dbClient.savedQueryCreated",
        entityId: ID,
        data: { name: "Open orders" },
      }),
    ]);
  });

  it("records an agent's change with its channel", async () => {
    await updateSavedQueryFor(scope, ID, { shared: true }, VIA);
    expect(state.activity[0]).toMatchObject({
      action: "dbClient.savedQueryUpdated",
      data: { name: "Open orders", viaChannel: "mcp", viaClient: "ACME Agent" },
    });
  });

  it("records an approved delete with the approval", async () => {
    await deleteSavedQueryFor(scope, ID, VIA);
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "dbClient.savedQueryDeleted",
        data: expect.objectContaining({
          name: "Open orders",
          approvalId: "approval-7",
          viaChannel: "mcp",
        }),
      }),
    ]);
  });
});
