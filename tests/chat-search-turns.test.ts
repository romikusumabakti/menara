import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { searchInTurn } from "@/lib/chat/search-turns";

// Who may search now, and who waits how long.

describe("the turns of searches", () => {
  let started: string[] = [];
  beforeEach(() => {
    started = [];
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A search that runs until it is ended. */
  const search = (user: string, name = user, signal?: AbortSignal) => {
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const result = searchInTurn(
      user,
      () => {
        started.push(name);
        return promise;
      },
      signal
    );
    return { result, end: () => resolve(name), fail: reject };
  };
  const settle = () => vi.advanceTimersByTimeAsync(0);

  it("run one for a person and three in all, first come first served", async () => {
    const a1 = search("a", "a1");
    const a2 = search("a", "a2");
    const b = search("b");
    const c = search("c");
    const d = search("d");
    await settle();
    expect(started).toEqual(["a1", "b", "c"]);
    c.end();
    await settle();
    // Not a2, which was here before but has one running.
    expect(started).toEqual(["a1", "b", "c", "d"]);
    a1.end();
    await settle();
    expect(started.at(-1)).toBe("a2");
    for (const one of [a2, b, d]) one.end();
    const all = [a1, a2, b, c, d].map((one) => one.result);
    expect(await Promise.all(all)).toEqual(["a1", "a2", "b", "c", "d"]);
  });

  it("go on after one that failed", async () => {
    const first = search("a", "first");
    const second = search("a", "second");
    first.fail(new Error("over"));
    await expect(first.result).rejects.toThrow("over");
    second.end();
    expect(await second.result).toBe("second");
  });

  it("do not come after two seconds", async () => {
    const first = search("a", "first");
    const second = search("a", "second");
    await vi.advanceTimersByTimeAsync(1_990);
    expect(started).toEqual(["first"]);
    await vi.advanceTimersByTimeAsync(10);
    expect(await second.result).toBeNull();
    first.end();
    await first.result;
    expect(started).toEqual(["first"]);
    const third = search("a", "third");
    third.end();
    expect(await third.result).toBe("third");
  });

  it("do not come for who gave up", async () => {
    const first = search("a", "first");
    const gone = new AbortController();
    const second = search("a", "second", gone.signal);
    gone.abort();
    expect(await second.result).toBeNull();
    expect(await search("b", "b", gone.signal).result).toBeNull();
    first.end();
    await first.result;
    await settle();
    expect(started).toEqual(["first"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("are refused at once when fifty wait already", async () => {
    const first = search("a", "first");
    const waiting = Array.from({ length: 50 }, (_, n) => search("a", `a${n}`));
    expect(await search("a", "one more").result).toBeNull();
    // Whoever has none running and finds a place does not wait at all.
    const b = search("b");
    await settle();
    expect(started).toEqual(["first", "b"]);
    for (const one of [first, b, ...waiting]) one.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(await waiting.at(-1)?.result).toBe("a49");
    expect(vi.getTimerCount()).toBe(0);
  });
});
