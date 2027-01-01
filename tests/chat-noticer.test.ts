import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import { createNoticer, type NoticeInput } from "@/lib/chat/notices";

// What becomes of a stored message on its way into the bells when the
// database or Valkey fails. What is written and for whom is in
// chat-notices-scratch.test.ts.

const input = (id: string, push = true): NoticeInput => ({
  conversation: { id: "c1", kind: "general", projectId: null, memberIds: [] },
  message: { id, rootId: "r1", authorId: "ua" },
  push,
});

function setup() {
  const scopes = ["ua", "ub", "uc"].map((userId): [string, AccessScope] => [
    userId,
    { userId } as AccessScope,
  ]);
  const deps = {
    scopes: vi.fn(async () => new Map(scopes)),
    write: vi.fn(async (_message: unknown, userIds: readonly string[]) =>
      userIds
        .filter((userId) => userId !== "ua")
        .map((userId) => ({ userId, hasDevice: userId === "ub" }))
    ),
    tell: vi.fn(async (_userIds: string[]) => {}),
    enqueue: vi.fn(async (_jobs: { data: { messageId: string } }[]) => {}),
  };
  const queued = () =>
    deps.enqueue.mock.calls.map(([jobs]) =>
      jobs.map((job) => job.data.messageId)
    );
  return { ...deps, queued, notice: createNoticer(deps) };
}

describe("the noticer", () => {
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers();
    error = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    error.mockRestore();
  });
  const wait = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

  it("reads who is there once for all that waits, and queues in one go", async () => {
    const t = setup();
    t.notice(input("m0"));
    for (const id of ["m1", "m2", "m3"]) t.notice(input(id));
    await wait();
    expect(t.scopes).toHaveBeenCalledTimes(2);
    expect(t.tell.mock.calls.map(([ids]) => ids)).toEqual(
      Array.from({ length: 4 }, () => ["ub", "uc"])
    );
    // Only for who has a device.
    expect(t.queued()).toEqual([["m0"], ["m1", "m2", "m3"]]);
  });

  it("loses only the message whose rows fail, and logs no value of it", async () => {
    const t = setup();
    t.write.mockRejectedValueOnce(
      Object.assign(new Error("insert ... params: Secret"), { code: "40P01" })
    );
    t.notice(input("m0"));
    t.notice(input("m1"));
    await wait();
    expect(t.queued()).toEqual([["m1"]]);
    // better-auth may log in between that it finds no database at startup.
    const ours = error.mock.calls.filter((call: unknown[]) =>
      String(call[0]).startsWith("Chat")
    );
    expect(ours).toEqual([["Chat notice row failed:", "40P01"]]);
    expect(error.mock.calls.flat().map(String).join()).not.toContain("Secret");
  });

  it("goes on writing rows while the queue does not answer, and piles nothing up", async () => {
    const t = setup();
    const answer = Promise.withResolvers<void>();
    t.enqueue.mockReturnValueOnce(answer.promise);
    t.notice(input("m0"));
    await wait(5_000);
    for (const id of ["m1", "m2"]) {
      t.notice(input(id));
      await wait();
    }
    expect(t.tell).toHaveBeenCalledTimes(3);
    expect(t.queued()).toEqual([["m0"]]);
    answer.resolve();
    await wait();
    t.notice(input("m3"));
    await wait();
    expect(t.queued()).toEqual([["m0"], ["m3"]]);
  });

  it("survives a failed audience and a queue that throws", async () => {
    const t = setup();
    t.scopes.mockRejectedValueOnce(new Error("no database"));
    t.notice(input("m0"));
    await wait();
    t.enqueue.mockImplementationOnce(() => {
      throw new Error("REDIS_URL is not set");
    });
    t.notice(input("m1"));
    await wait();
    t.notice(input("m2"));
    await wait();
    expect(t.queued()).toEqual([["m1"], ["m2"]]);
  });

  it("queues what it wrote when a round takes too long, and what came after", async () => {
    const t = setup();
    const answer =
      Promise.withResolvers<{ userId: string; hasDevice: boolean }[]>();
    t.notice(input("m0"));
    for (const id of ["m1", "m2", "m3"]) t.notice(input(id));
    t.write
      .mockResolvedValueOnce([{ userId: "ub", hasDevice: true }])
      .mockResolvedValueOnce([{ userId: "ub", hasDevice: true }])
      .mockReturnValueOnce(answer.promise);
    await wait();
    expect(t.queued()).toEqual([["m0"]]);
    await wait(10_000);
    expect(t.queued()).toEqual([["m0"], ["m1"]]);
    // The database had the row all along.
    answer.resolve([{ userId: "ub", hasDevice: true }]);
    await wait();
    expect(t.queued()).toEqual([["m0"], ["m1"], ["m2"]]);
    // The round was given up, so the rest of it is lost.
    expect(t.write).toHaveBeenCalledTimes(3);
  });
});
