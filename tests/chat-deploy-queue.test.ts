import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Posting when the database stops answering, which no lock limit ends: what
// waits moves on, and neither connections nor waiting posts pile up. The posts
// themselves are covered by chat-deploy-messages-scratch.

type Answer = Promise<unknown[]>;
const doubles = vi.hoisted(() => ({
  /** Looks for the result of one deployment. */
  read: vi.fn<() => Answer>(),
  /** Looks for what was missed. */
  missed: vi.fn<() => Answer>(),
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: (fields: object) => {
      const query = {
        from: () => query,
        innerJoin: () => query,
        leftJoin: () => query,
        where: () =>
          "deployment" in fields
            ? doubles.read()
            : { orderBy: () => doubles.missed() },
      };
      return query;
    },
  },
}));

const LIMIT_MS = 60_000;
const never: Answer = new Promise(() => {});
let posts: typeof import("@/lib/chat/deploy-messages");

beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  doubles.read.mockReset().mockResolvedValue([]);
  doubles.missed.mockReset().mockResolvedValue([]);
  vi.resetModules();
  posts = await import("@/lib/chat/deploy-messages");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("a post that never ends", () => {
  it("lets the next one go after a minute", async () => {
    doubles.read.mockReturnValueOnce(never);
    void posts.postDeployResult("a");
    const next = posts.postDeployResult("b");
    await pass(LIMIT_MS - 1);
    expect(doubles.read).toHaveBeenCalledTimes(1);
    await pass(1);
    await next;
    expect(doubles.read).toHaveBeenCalledTimes(2);
  });

  it("does not end the catch-up", async () => {
    doubles.missed.mockResolvedValue([{ id: "a" }, { id: "b" }]);
    doubles.read.mockReturnValueOnce(never);
    const looking = posts.postMissedDeployResults(new Date());
    await pass(LIMIT_MS);
    await looking;
    await posts.postMissedDeployResults(new Date());
    expect(doubles.missed).toHaveBeenCalledTimes(2);
    expect(doubles.read).toHaveBeenCalledTimes(4);
  });

  it("nor does a look of the catch-up that never ends", async () => {
    doubles.missed.mockReturnValueOnce(never);
    const looking = posts.postMissedDeployResults(new Date());
    await pass(LIMIT_MS);
    await looking;
    await posts.postMissedDeployResults(new Date());
    expect(doubles.missed).toHaveBeenCalledTimes(2);
  });

  it("holds three connections at most, until one of them ends", async () => {
    const stuck = Promise.withResolvers<unknown[]>();
    doubles.read.mockReturnValue(never).mockReturnValueOnce(stuck.promise);
    const all = Promise.all(
      Array.from({ length: 10 }, (_, i) => posts.postDeployResult(`${i}`))
    );
    await pass(10 * LIMIT_MS);
    await all;
    await posts.postMissedDeployResults(new Date());
    expect(doubles.read).toHaveBeenCalledTimes(3);
    expect(doubles.missed).not.toHaveBeenCalled();

    stuck.resolve([]);
    await pass(0);
    await posts.postMissedDeployResults(new Date());
    expect(doubles.missed).toHaveBeenCalledTimes(1);
  });

  it("keeps a hundred waiting, and leaves the others to the minute job", async () => {
    const stuck = Promise.withResolvers<unknown[]>();
    doubles.read.mockReturnValueOnce(stuck.promise);
    const all = Promise.all(
      Array.from({ length: 250 }, (_, i) => posts.postDeployResult(`${i}`))
    );
    await pass(0);
    stuck.resolve([]);
    await all;
    expect(doubles.read).toHaveBeenCalledTimes(100);
    await posts.postDeployResult("later");
    expect(doubles.read).toHaveBeenCalledTimes(101);
  });
});

describe("what goes wrong even while it is logged", () => {
  const failLogging = () =>
    vi.mocked(console.error).mockImplementationOnce(() => {
      throw new Error("No log");
    });

  it("does not keep the next ones from being posted", async () => {
    doubles.read.mockRejectedValueOnce(new Error("Gone"));
    failLogging();
    await posts.postDeployResult("a");
    await posts.postDeployResult("b");
    expect(doubles.read).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenLastCalledWith(
      "Chat message posting failed:",
      "Error"
    );
  });

  it("does not end the catch-up", async () => {
    doubles.missed.mockRejectedValueOnce(new Error("Gone"));
    failLogging();
    await posts.postMissedDeployResults(new Date());
    await posts.postMissedDeployResults(new Date());
    expect(doubles.missed).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenLastCalledWith(
      "Chat message catch-up failed:",
      "Error"
    );
  });
});
