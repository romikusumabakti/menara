import { afterEach, describe, expect, it, vi } from "vitest";

// withDatabaseLocationLock over a fake lock connection: a session that
// closes mid-run makes the next destructive step refuse, and a release whose
// unlock hangs still ends within its bound.

type FakeConn = ((
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<unknown>) & {
  end: () => Promise<void>;
  onclose: () => void;
  queries: string[];
  ended: boolean;
  hangUnlock: boolean;
};

const state = vi.hoisted(() => ({
  conns: [] as unknown[],
  held: new Set<string>(),
  hangUnlock: false,
}));

vi.mock("@/lib/db", () => ({
  lockConnection: (onclose: () => void) => {
    const mine = new Set<string>();
    const conn = (async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      const text = strings.join("?");
      conn.queries.push(text);
      const key = String(values[0]);
      if (text.includes("pg_try_advisory_lock")) {
        if (state.held.has(key)) return [{ locked: false }];
        state.held.add(key);
        mine.add(key);
        return [{ locked: true }];
      }
      if (text.includes("pg_advisory_unlock")) {
        if (state.hangUnlock) return await new Promise(() => {});
        state.held.delete(key);
        mine.delete(key);
        return [{}];
      }
      throw new Error(`unexpected ${text}`);
    }) as FakeConn;
    conn.queries = [];
    conn.ended = false;
    conn.onclose = onclose;
    conn.end = async () => {
      conn.ended = true;
      for (const key of mine) state.held.delete(key);
    };
    state.conns.push(conn);
    return conn;
  },
}));

const { withDatabaseLocationLock } = await import("@/lib/db-restore/lock");
const LOC = { serverId: "s1", dbLocation: "service:acme-db" };
const last = () => state.conns.at(-1) as FakeConn;

afterEach(() => {
  vi.useRealTimers();
  state.conns.length = 0;
  state.held.clear();
  state.hangUnlock = false;
});

describe("withDatabaseLocationLock", () => {
  it("refuses the next destructive step once the session is gone", async () => {
    const steps: string[] = [];
    await expect(
      withDatabaseLocationLock(LOC, "postgres", "acme", async (lock) => {
        lock.assertHeld();
        steps.push("drop leftover");
        // Menara's connection drops: the lock went with the session.
        last().onclose();
        expect(lock.held()).toBe(false);
        lock.assertHeld();
        steps.push("swap");
      })
    ).rejects.toMatchObject({
      code: "restoreLocationLockLost",
      params: { database: "acme" },
    });
    expect(steps).toEqual(["drop leftover"]);
    // A closed session is ended without asking it anything more.
    expect(last().queries.some((q) => q.includes("pg_advisory_unlock"))).toBe(
      false
    );
    expect(last().ended).toBe(true);
  });

  it("bounds a release whose unlock never answers", async () => {
    vi.useFakeTimers();
    state.hangUnlock = true;
    let settled = false;
    const run = withDatabaseLocationLock(
      LOC,
      "postgres",
      "acme",
      async () => "ok"
    )
      .catch(() => "released with error")
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(4_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toBe(true);
    await run;
    // The session was ended, which drops the lock.
    expect(last().ended).toBe(true);
    expect(state.held.size).toBe(0);
  });

  it("refuses a busy location and frees the lock after success and failure", async () => {
    await withDatabaseLocationLock(LOC, "mssql", "ACME", async () => {
      await expect(
        withDatabaseLocationLock(LOC, "mssql", "acme", async () => "x")
      ).rejects.toMatchObject({ code: "restoreLocationBusy" });
    });
    expect(state.held.size).toBe(0);
    await expect(
      withDatabaseLocationLock(LOC, "postgres", "acme", async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    expect(state.held.size).toBe(0);
  });
});
