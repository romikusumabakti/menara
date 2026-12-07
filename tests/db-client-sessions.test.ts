import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DbHandle } from "@/lib/db-client/handle";
import {
  createSessionRegistry,
  type DbClientSession,
  probeTransaction,
  SessionClosedWhileOpening,
  type SessionInfo,
  type TransactionEndReason,
} from "@/lib/db-client/sessions";
import { CodedHTTPException } from "@/server/errors";

// The DB client's session registry (spec Goal 8): one session per user,
// environment and database, holding one driver connection; one running
// statement at a time (dbClientBusy for the second); an open transaction
// rolled back after the transaction idle time (reset by activity); the
// session closed after the session idle time, never while a statement runs.

const TX_IDLE = 5 * 60_000;
const SESSION_IDLE = 15 * 60_000;

type FakeHandle = DbHandle & {
  ran: string[];
  closed: number;
  tx: boolean;
  lost: boolean;
};

function fakeHandle(): FakeHandle {
  const h = {
    ran: [] as string[],
    closed: 0,
    tx: false,
    lost: false,
    async run(sql: string) {
      h.ran.push(sql);
      if (/^rollback/i.test(sql)) h.tx = false;
      return {
        columns: [],
        rows: [],
        rowsAffected: null,
        truncated: false,
        moreResultSets: false,
        durationMs: 0,
      };
    },
    async stream() {
      throw new Error("not used");
    },
    async cancel() {},
    async begin() {
      h.tx = true;
    },
    async commit() {
      h.tx = false;
    },
    async rollback() {
      h.ran.push("<handle rollback>");
      h.tx = false;
    },
    get inTransaction() {
      return h.tx;
    },
    async close() {
      h.closed += 1;
    },
  };
  return h as unknown as FakeHandle;
}

const info = (over: Partial<SessionInfo> = {}): SessionInfo => ({
  userId: "u1",
  environmentId: "e1",
  database: "acme_qa",
  environmentName: "ACME / QA",
  projectId: "p1",
  engine: "postgres",
  login: "full",
  loginUser: "menara_rw_acme_qa",
  ...over,
});

describe("DB client sessions", () => {
  let ended: [string, TransactionEndReason][];
  let released: number;
  let handles: FakeHandle[];

  const connect = () => async () => {
    const handle = fakeHandle();
    handles.push(handle);
    return {
      handle,
      release: () => {
        released += 1;
      },
    };
  };

  const registry = () =>
    createSessionRegistry({
      timings: { txIdleMs: TX_IDLE, sessionIdleMs: SESSION_IDLE },
      onTransactionEnded: (session, reason) => {
        ended.push([session.info.database, reason]);
      },
    });

  beforeEach(() => {
    vi.useFakeTimers();
    ended = [];
    released = 0;
    handles = [];
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps one session per user, environment and database", async () => {
    const r = registry();
    const [a, b] = await Promise.all([
      r.open(info(), connect()),
      r.open(info(), connect()),
    ]);
    expect(a).toBe(b);
    expect(handles).toHaveLength(1);
    const other = await r.open(info({ database: "acme_other" }), connect());
    expect(other).not.toBe(a);
    const otherUser = await r.open(info({ userId: "u2" }), connect());
    expect(otherUser).not.toBe(a);
    expect(r.get(info())).toBe(a);
    await r.closeAll();
  });

  it("replaces a session whose login changed (access changed)", async () => {
    const r = registry();
    const full = await r.open(info(), connect());
    const read = await r.open(info({ login: "read" }), connect());
    expect(read).not.toBe(full);
    expect(handles[0]?.closed).toBe(1);
    expect(released).toBe(1);
    expect(read.info.login).toBe("read");
    await r.closeAll();
  });

  it("replaces a session whose login user changed, and lists open sessions", async () => {
    const r = registry();
    const a = await r.open(info(), connect());
    const b = await r.open(
      info({ loginUser: "menara_rw_acme_qa_2" }),
      connect()
    );
    expect(b).not.toBe(a);
    expect(a.closed).toBe(true);
    const other = await r.open(info({ database: "acme_other" }), connect());
    expect(r.list()).toEqual([b, other]);
    await r.closeAll();
    expect(r.list()).toEqual([]);
  });

  it("runs one statement at a time: a second gets dbClientBusy", async () => {
    const r = registry();
    const session = await r.open(info(), connect());
    let finish = () => {};
    const first = r.exclusive(
      session,
      () =>
        new Promise<string>((resolve) => {
          finish = () => resolve("done");
        })
    );
    await expect(r.exclusive(session, async () => "second")).rejects.toThrow(
      expect.objectContaining({ code: "dbClientBusy", status: 409 })
    );
    // A second tab of the same user gets the same, busy session.
    const again = await r.open(info(), connect());
    expect(again).toBe(session);
    expect(again.busy).toBe(true);
    finish();
    await expect(first).resolves.toBe("done");
    expect(session.busy).toBe(false);
    await expect(r.exclusive(session, async () => "third")).resolves.toBe(
      "third"
    );
    await r.closeAll();
  });

  it("refuses to replace a busy session", async () => {
    const r = registry();
    const session = await r.open(info(), connect());
    let finish = () => {};
    const running = r.exclusive(
      session,
      () => new Promise<void>((resolve) => (finish = resolve))
    );
    await expect(r.open(info({ login: "read" }), connect())).rejects.toThrow(
      expect.objectContaining({ code: "dbClientBusy" })
    );
    finish();
    await running;
    await r.closeAll();
  });

  it("rolls an idle transaction back after the transaction idle time, reset by activity", async () => {
    const r = registry();
    const session = await r.open(info(), connect());
    const handle = handles[0] as FakeHandle;
    await r.exclusive(session, () => handle.begin());
    await vi.advanceTimersByTimeAsync(TX_IDLE - 60_000);
    // Activity resets the clock.
    await r.exclusive(session, async () => {});
    await vi.advanceTimersByTimeAsync(TX_IDLE - 60_000);
    expect(handle.tx).toBe(true);
    expect(ended).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(handle.tx).toBe(false);
    expect(handle.ran).toContain("<handle rollback>");
    expect(ended).toEqual([["acme_qa", "idle"]]);
    // The session stays open.
    expect(r.get(info())).toBe(session);
    await r.closeAll();
  });

  it("rolls back a transaction the user opened in SQL (engine-level) with the engine's statement", async () => {
    const r = registry();
    const session = await r.open(info({ engine: "mssql" }), connect());
    const handle = handles[0] as FakeHandle;
    await r.exclusive(session, async () => {
      session.engineTx = true;
    });
    await vi.advanceTimersByTimeAsync(TX_IDLE);
    expect(handle.ran).toEqual(["WHILE @@TRANCOUNT > 0 ROLLBACK TRANSACTION"]);
    expect(session.engineTx).toBe(false);
    expect(ended).toEqual([["acme_qa", "idle"]]);
    await r.closeAll();
  });

  it("closes an idle session after the session idle time, rolling back first", async () => {
    const r = registry();
    const session = await r.open(info(), connect());
    const handle = handles[0] as FakeHandle;
    await r.exclusive(session, () => handle.begin());
    // The transaction timer fires first.
    await vi.advanceTimersByTimeAsync(TX_IDLE);
    expect(ended).toEqual([["acme_qa", "idle"]]);
    await vi.advanceTimersByTimeAsync(SESSION_IDLE - TX_IDLE);
    expect(handle.closed).toBe(1);
    expect(released).toBe(1);
    expect(r.get(info())).toBeUndefined();
    expect(session.closed).toBe(true);
  });

  it("records the rollback when a session closes with a transaction open", async () => {
    const r = createSessionRegistry({
      timings: { txIdleMs: SESSION_IDLE * 2, sessionIdleMs: SESSION_IDLE },
      onTransactionEnded: (s, reason) => {
        ended.push([s.info.database, reason]);
      },
    });
    const session = await r.open(info(), connect());
    const handle = handles[0] as FakeHandle;
    await r.exclusive(session, () => handle.begin());
    await vi.advanceTimersByTimeAsync(SESSION_IDLE);
    expect(ended).toEqual([["acme_qa", "sessionClosed"]]);
    expect(handle.ran).toContain("<handle rollback>");
    expect(handle.closed).toBe(1);
  });

  it("never closes a session while a statement runs", async () => {
    const r = registry();
    const session = await r.open(info(), connect());
    const handle = handles[0] as FakeHandle;
    let finish = () => {};
    const running = r.exclusive(
      session,
      () => new Promise<void>((resolve) => (finish = resolve))
    );
    await vi.advanceTimersByTimeAsync(SESSION_IDLE * 2);
    expect(handle.closed).toBe(0);
    finish();
    await running;
    await vi.advanceTimersByTimeAsync(SESSION_IDLE);
    expect(handle.closed).toBe(1);
  });

  it("drops a session whose connection was lost, recording the lost transaction", async () => {
    const r = registry();
    const session = await r.open(info(), connect());
    const handle = handles[0] as FakeHandle;
    await r.exclusive(session, () => handle.begin());
    await expect(
      r.exclusive(session, async () => {
        throw new CodedHTTPException(502, "dbClientConnectionLost", "lost");
      })
    ).rejects.toThrow(
      expect.objectContaining({ code: "dbClientConnectionLost" })
    );
    expect(r.get(info())).toBeUndefined();
    expect(ended).toEqual([["acme_qa", "connectionLost"]]);
    expect(handle.closed).toBe(1);
    expect(released).toBe(1);
    // The next open makes a fresh connection.
    const fresh = await r.open(info(), connect());
    expect(fresh).not.toBe(session);
    await r.closeAll();
  });

  it("forgets a session whose open failed", async () => {
    const r = registry();
    await expect(
      r.open(info(), async () => {
        throw new Error("refused");
      })
    ).rejects.toThrow("refused");
    expect(r.get(info())).toBeUndefined();
    await expect(r.open(info(), connect())).resolves.toBeDefined();
    await r.closeAll();
  });

  it("closing a busy session waits for its call, then closes the connection under one that hangs", async () => {
    const r = createSessionRegistry({
      timings: { closeWaitMs: 1_000 },
      onTransactionEnded: (session, reason) => {
        ended.push([session.info.database, reason]);
      },
    });
    const session = await r.open(info(), connect());
    const handle = handles[0] as FakeHandle;
    await session.handle.begin();
    let finish!: () => void;
    const call = r.exclusive(
      session,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    let closed = false;
    const closing = r.close(session, "sessionClosed").then(() => {
      closed = true;
    });
    await vi.advanceTimersByTimeAsync(500);
    // Still waiting: nothing rolled back or recorded under the call.
    expect(closed).toBe(false);
    expect(handle.ran).toEqual([]);
    expect(handle.closed).toBe(0);
    // It hangs past the wait: the connection is closed under it.
    await vi.advanceTimersByTimeAsync(600);
    expect(handle.closed).toBe(1);
    finish();
    await call;
    await closing;
    expect(closed).toBe(true);
    expect(ended).toEqual([["acme_qa", "sessionClosed"]]);
    expect(released).toBe(1);
  });

  it("closes a session whose caller went stale while it opened", async () => {
    const r = registry();
    let stale = false;
    let opened!: () => void;
    const gate = new Promise<void>((resolve) => {
      opened = resolve;
    });
    const opening = r.open(
      info(),
      async () => {
        await gate;
        return connect()();
      },
      () => stale
    );
    stale = true;
    opened();
    await expect(opening).rejects.toBeInstanceOf(SessionClosedWhileOpening);
    expect(handles[0]?.closed).toBe(1);
    expect(released).toBe(1);
    expect(r.list()).toEqual([]);
    // A fresh caller opens a new one.
    stale = false;
    await r.open(info(), connect(), () => stale);
    expect(handles).toHaveLength(2);
    await r.closeAll();
  });
});

describe("probeTransaction", () => {
  const withRows = (rows: unknown[][], fail?: { code: string }) =>
    ({
      run: vi.fn(async () => {
        if (fail) throw Object.assign(new Error("aborted"), fail);
        return {
          columns: [],
          rows,
          rowsAffected: null,
          truncated: false,
          moreResultSets: false,
          durationMs: 0,
        };
      }),
    }) as unknown as DbHandle;

  const session = (engine: SessionInfo["engine"], handle: DbHandle) =>
    ({ info: info({ engine }), handle }) as unknown as DbClientSession;

  it("asks each engine whether a transaction is open", async () => {
    // Postgres: a savepoint succeeds only in a transaction block.
    const pg = withRows([]);
    expect(await probeTransaction(session("postgres", pg))).toBe(true);
    expect(pg.run).toHaveBeenNthCalledWith(
      1,
      "savepoint menara_db_client_probe"
    );
    expect(pg.run).toHaveBeenNthCalledWith(
      2,
      "release savepoint menara_db_client_probe"
    );
    const outside = withRows([], { code: "25P01" });
    expect(await probeTransaction(session("postgres", outside))).toBe(false);
    const ms = withRows([[0]]);
    expect(await probeTransaction(session("mssql", ms))).toBe(false);
    expect(ms.run).toHaveBeenCalledWith("SELECT @@TRANCOUNT", [], {
      maxRows: 1,
    });
    const my = withRows([["1"]]);
    expect(await probeTransaction(session("mysql", my))).toBe(true);
    expect(my.run).toHaveBeenCalledWith("SELECT @@in_transaction", [], {
      maxRows: 1,
    });
  });

  it("counts a Postgres transaction in the failed state as open", async () => {
    const pg = withRows([], { code: "25P02" });
    expect(await probeTransaction(session("postgres", pg))).toBe(true);
  });
});
