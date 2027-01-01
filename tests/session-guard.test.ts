import { beforeEach, describe, expect, it, vi } from "vitest";
import { guardSessions } from "@/lib/session-guard";

// The rules of the guarded database adapter, without a database. The same
// rules through better-auth and the services:
// impersonation-sessions-scratch.test.ts.

const ACTIVE = { role: "staff", banned: false, banExpires: null };
const ADMIN = { role: "admin", banned: false, banExpires: null };
const PAST = new Date(Date.now() - 60_000);
const FUTURE = new Date(Date.now() + 60_000);

const findOne = vi.fn();
const update = vi.fn();
const deleteMany = vi.fn(async () => 1);
const adapter = guardSessions((() => ({
  findOne,
  update,
  deleteMany,
})) as never)({});

const lookup = () =>
  adapter.findOne({
    model: "session",
    where: [{ field: "token", value: "t" }],
    join: { user: true },
  });

function stored(row: object, holder: object | null = null) {
  const session = { createdAt: new Date(), ...row };
  findOne.mockImplementation(async ({ model }: { model: string }) =>
    model === "session" ? session : holder
  );
  return session;
}

beforeEach(() => {
  findOne.mockReset();
  update.mockReset();
  deleteMany.mockClear();
});

describe("resolving a session", () => {
  it("costs an ordinary session no extra read", async () => {
    const session = stored({ id: "s", impersonatedBy: null, user: ACTIVE });
    expect(await lookup()).toBe(session);
    expect(findOne).toHaveBeenCalledTimes(1);
  });

  it("is absent while its user is banned", async () => {
    for (const [banExpires, live] of [
      [null, false],
      [FUTURE, false],
      [PAST, true],
    ] as const) {
      stored({ user: { ...ACTIVE, banned: true, banExpires } });
      expect((await lookup()) !== null).toBe(live);
    }
  });

  it("follows the administrator behind an impersonation", async () => {
    for (const [holder, live] of [
      [ADMIN, true],
      [{ ...ADMIN, banned: true }, false],
      [{ ...ADMIN, banned: true, banExpires: FUTURE }, false],
      [{ ...ADMIN, banned: true, banExpires: PAST }, true],
      [{ ...ADMIN, role: "infra" }, false],
      [{ ...ADMIN, role: "toString" }, false],
      [null, false],
    ] as const) {
      stored({ impersonatedBy: "a", user: ACTIVE }, holder);
      expect((await lookup()) !== null, JSON.stringify(holder)).toBe(live);
    }
  });

  it("refuses an impersonation whose administrator was cleared", async () => {
    stored({
      impersonatedBy: null,
      signInMethod: "impersonation",
      user: ACTIVE,
    });
    expect(await lookup()).toBeNull();
  });

  it("does not turn a failed read of the administrator into a session", async () => {
    findOne
      .mockResolvedValueOnce({
        createdAt: new Date(),
        impersonatedBy: "a",
        user: ACTIVE,
      })
      .mockRejectedValueOnce(new Error("connection lost"));
    await expect(lookup()).rejects.toThrow("connection lost");
  });
});

describe("the length of an impersonation", () => {
  it("is an hour from its start, whatever the row says", async () => {
    for (const [minutes, live] of [
      [59, true],
      [61, false],
    ] as const) {
      stored(
        {
          createdAt: new Date(Date.now() - minutes * 60_000),
          expiresAt: FUTURE,
          impersonatedBy: "a",
          user: ACTIVE,
        },
        ADMIN
      );
      expect((await lookup()) !== null).toBe(live);
    }
  });

  const where = [{ field: "token", value: "t" }];
  const extend = { expiresAt: FUTURE, updatedAt: PAST };

  it("is not extended: only the other fields are written", async () => {
    const row = { id: "s" };
    update.mockResolvedValueOnce(null).mockResolvedValueOnce(row);
    expect(
      await adapter.update({ model: "session", where, update: extend })
    ).toBe(row);
    expect(update.mock.calls).toEqual([
      [
        {
          model: "session",
          where: [...where, { field: "impersonatedBy", value: null }],
          update: extend,
        },
      ],
      [{ model: "session", where, update: { updatedAt: PAST } }],
    ]);
  });

  it("costs an ordinary session no extra write", async () => {
    update.mockResolvedValue({ id: "s" });
    await adapter.update({ model: "session", where, update: extend });
    await adapter.update({ model: "user", where, update: { name: "n" } });
    expect(update).toHaveBeenCalledTimes(2);
  });
});

describe("ending sessions", () => {
  it("includes the impersonations when all of a user's sessions end", async () => {
    await adapter.deleteMany({
      model: "session",
      where: [{ field: "userId", value: "a" }],
    });
    expect(deleteMany).toHaveBeenCalledWith({
      model: "session",
      where: [
        { field: "userId", value: "a", connector: "OR" },
        { field: "impersonatedBy", value: "a", connector: "OR" },
      ],
    });
  });

  it("leaves every other delete as it was asked for", async () => {
    for (const query of [
      { model: "account", where: [{ field: "userId", value: "a" }] },
      { model: "session", where: [{ field: "token", value: "t" }] },
      {
        model: "session",
        where: [
          { field: "userId", value: "a" },
          { field: "token", value: "t" },
        ],
      },
    ]) {
      await adapter.deleteMany(query);
      expect(deleteMany).toHaveBeenLastCalledWith(query);
    }
  });
});
