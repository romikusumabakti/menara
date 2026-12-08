import { EventEmitter } from "node:events";
import type { Client } from "ssh2";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DbTarget } from "@/lib/db-client/target";

// The driver handles at the contract level: the three drivers are replaced by
// fakes that record the options they get and answer like the real ones (the
// shapes were taken from the drivers' own sources and a local probe). The
// SSH client is scripted too. What is checked: the socket each driver gets
// (a forwarded or bridged channel with the socket shim), the per-engine
// options (dateStrings, trustServerCertificate, connector, stream), paging
// and truncation, transactions, the cancel path of each engine, and coded
// connect failures. The real Postgres path runs in
// db-client-tunnel-scratch.test.ts.

// --- SSH ---------------------------------------------------------------------

type Opened = { kind: "forward" | "exec"; detail: string };
const ssh = vi.hoisted(() => ({
  opened: [] as Opened[],
  channels: [] as import("node:events").EventEmitter[],
}));

function fakeChannel() {
  const ch = new EventEmitter() as EventEmitter & Record<string, unknown>;
  ch.stderr = new EventEmitter();
  ch.write = () => true;
  ch.end = () => {};
  ch.destroy = () => {};
  ssh.channels.push(ch);
  return ch;
}

const client = {
  forwardOut(
    _s: string,
    _p: number,
    host: string,
    port: number,
    cb: (e: Error | undefined, ch: unknown) => void
  ) {
    ssh.opened.push({ kind: "forward", detail: `${host}:${port}` });
    queueMicrotask(() => cb(undefined, fakeChannel()));
    return client;
  },
  exec(command: string, cb: (e: Error | undefined, ch: unknown) => void) {
    ssh.opened.push({ kind: "exec", detail: command });
    queueMicrotask(() => cb(undefined, fakeChannel()));
    return client;
  },
} as unknown as Client;

// --- postgres.js fake --------------------------------------------------------

const pg = vi.hoisted(() => ({
  options: [] as Record<string, unknown>[],
  texts: [] as { text: string; params: unknown[] }[],
  queries: [] as { cancel: ReturnType<typeof vi.fn> }[],
  rows: [] as unknown[][],
  columns: [] as { name: string; type: number }[],
  failConnect: null as null | Error,
  ended: 0,
  released: 0,
}));
const PG_CLOSE = vi.hoisted(() => ({}));

vi.mock("postgres", () => {
  function makeQuery(text: string, params: unknown[]) {
    pg.texts.push({ text, params });
    let rejectHang: ((e: unknown) => void) | null = null;
    const columns = pg.columns.map((c) => ({ ...c, table: 0 }));
    const query = {
      values: () => query,
      describe: async () => ({ columns }),
      cancel: vi.fn(async () => {
        rejectHang?.(
          Object.assign(new Error("canceling statement due to user request"), {
            code: "57014",
          })
        );
      }),
      cursor(size: number, cb: (rows: unknown[][]) => unknown) {
        if (text.startsWith("select pg_sleep")) {
          return new Promise((_resolve, reject) => {
            rejectHang = reject;
          });
        }
        return (async () => {
          if (text.startsWith("format_type") || text.includes("pg_type")) {
            return Object.assign([], {
              count: 0,
              command: "SELECT",
              columns: [],
            });
          }
          if (columns.length === 0) {
            return Object.assign([], {
              count: 3,
              command: "UPDATE",
              columns: [],
            });
          }
          for (let i = 0; i < pg.rows.length; i += size) {
            const batch = Object.assign(pg.rows.slice(i, i + size), {
              columns: i === 0 ? columns : null,
            });
            if ((await cb(batch)) === PG_CLOSE) break;
          }
          return Object.assign([], { count: null, command: null, columns: [] });
        })();
      },
      // biome-ignore lint/suspicious/noThenProperty: a postgres.js query is a thenable
      then(resolve: (v: unknown) => void) {
        resolve(
          Object.assign([], { count: null, command: text.toUpperCase() })
        );
      },
    };
    pg.queries.push(query);
    return query;
  }
  const factory = (options: Record<string, unknown>) => {
    pg.options.push(options);
    return {
      CLOSE: PG_CLOSE,
      async reserve() {
        const socket = options.socket as (
          o: unknown,
          host: string,
          port: number
        ) => Promise<unknown>;
        await socket(options, options.host as string, options.port as number);
        if (pg.failConnect) throw pg.failConnect;
        return {
          unsafe: (text: string, params: unknown[] = []) =>
            makeQuery(text, params),
          release: () => {
            pg.released += 1;
          },
        };
      },
      end: async () => {
        pg.ended += 1;
      },
    };
  };
  return { default: Object.assign(factory, { CLOSE: PG_CLOSE }) };
});

// --- mssql fake --------------------------------------------------------------

const ms = vi.hoisted(() => ({
  config: [] as Record<string, unknown>[],
  requests: [] as {
    parent: unknown;
    method: "batch" | "query";
    text: string;
    inputs: [string, unknown][];
    cancel: ReturnType<typeof vi.fn>;
  }[],
  transactions: [] as {
    began: number;
    committed: number;
    rolledBack: number;
  }[],
  rows: [] as unknown[][],
  failConnect: null as null | Error,
  closed: 0,
  pools: [] as { acquire(): Promise<unknown> }[],
}));

vi.mock("mssql", async () => {
  const { EventEmitter } = await import("node:events");
  // Like mssql 12 on tarn: connect() opens a probe connection to check the
  // login and destroys it; the pool's own connection opens on first use and
  // is replaced by a new one (through the connector) once it died.
  type Conn = { dead: boolean };
  class ConnectionPool {
    conn: Conn | null = null;
    closed = false;
    constructor(readonly config: Record<string, unknown>) {
      ms.config.push(config);
      ms.pools.push(this);
    }
    private connector() {
      const options = this.config.options as {
        connector: () => Promise<InstanceType<typeof EventEmitter>>;
      };
      return options.connector();
    }
    async connect() {
      const probe = await this.connector();
      if (ms.failConnect) throw ms.failConnect;
      probe.emit("close");
      return this;
    }
    async acquire() {
      if (this.closed) {
        throw Object.assign(new Error("Connection is closing"), {
          code: "ENOTOPEN",
        });
      }
      if (!this.conn || this.conn.dead) {
        const socket = await this.connector();
        const conn: Conn = { dead: false };
        socket.once("close", () => {
          conn.dead = true;
        });
        this.conn = conn;
      }
      return this.conn;
    }
    async close() {
      ms.closed += 1;
      this.closed = true;
    }
  }
  class Transaction extends EventEmitter {
    state = { began: 0, committed: 0, rolledBack: 0 };
    constructor(readonly pool: unknown) {
      super();
      ms.transactions.push(this.state);
    }
    async begin() {
      await (this.pool as ConnectionPool).acquire();
      this.state.began += 1;
      return this;
    }
    async commit() {
      this.state.committed += 1;
    }
    async rollback() {
      this.state.rolledBack += 1;
    }
  }
  class Request extends EventEmitter {
    stream = false;
    arrayRowMode = false;
    inputs: [string, unknown][] = [];
    cancelled = false;
    record: (typeof ms.requests)[number] | null = null;
    constructor(readonly parent: unknown) {
      super();
    }
    input(name: string, value: unknown) {
      this.inputs.push([name, value]);
      return this;
    }
    cancel = vi.fn(() => {
      this.cancelled = true;
      queueMicrotask(() => {
        this.emit(
          "error",
          Object.assign(new Error("Canceled."), { code: "ECANCEL" })
        );
        this.emit("done", { rowsAffected: [] });
      });
    });
    private start(method: "batch" | "query", text: string) {
      this.record = {
        parent: this.parent,
        method,
        text,
        inputs: this.inputs,
        cancel: this.cancel,
      };
      ms.requests.push(this.record);
      const pool = (
        this.parent instanceof Transaction ? this.parent.pool : this.parent
      ) as ConnectionPool;
      pool.acquire().then(
        () => this.respond(text),
        (error: unknown) => {
          this.emit("error", error);
          this.emit("done", { rowsAffected: [] });
        }
      );
    }
    private respond(text: string) {
      if (text.startsWith("waitfor")) return;
      queueMicrotask(() => {
        if (text.startsWith("update")) {
          this.emit("rowsaffected", 4);
          this.emit("done", { rowsAffected: [4] });
          return;
        }
        if (text.startsWith("select dates")) {
          // As tedious with useUTC: the wall clock in the UTC fields, the
          // digits past the millisecond in nanosecondsDelta (seconds).
          const at = (iso: string, delta = 0) =>
            Object.defineProperty(new Date(iso), "nanosecondsDelta", {
              value: delta,
              enumerable: false,
            });
          this.emit("recordset", [
            {
              index: 0,
              name: "d2",
              scale: 7,
              type: { declaration: "datetime2" },
            },
            { index: 1, name: "d", type: { declaration: "date" } },
            { index: 2, name: "t", scale: 3, type: { declaration: "time" } },
            {
              index: 3,
              name: "dt",
              scale: 3,
              type: { declaration: "datetime" },
            },
            { index: 4, name: "sdt", type: { declaration: "smalldatetime" } },
            {
              index: 5,
              name: "dto",
              scale: 7,
              type: { declaration: "datetimeoffset" },
            },
            { index: 6, name: "n", type: { declaration: "int" } },
          ]);
          this.emit("row", [
            at("2026-01-02T03:04:05.123Z", 0.0000456),
            at("2026-01-02T00:00:00.000Z"),
            at("1970-01-01T13:14:15.678Z"),
            at("2026-01-02T03:04:05.127Z"),
            at("2026-01-02T03:04:00.000Z"),
            at("2026-01-01T20:04:05.100Z", 0.0000002),
            7,
          ]);
          this.emit("done", { rowsAffected: [1] });
          return;
        }
        const second = () => {
          this.emit("recordset", [
            { index: 0, name: "total", type: { declaration: "int" } },
          ]);
          this.emit("row", [99]);
        };
        this.emit("recordset", [
          {
            index: 0,
            name: "id",
            nullable: false,
            type: { declaration: "int" },
          },
          {
            index: 1,
            name: "label",
            nullable: true,
            type: { declaration: "nvarchar" },
          },
        ]);
        for (const row of ms.rows) {
          if (this.cancelled) return;
          this.emit("row", row);
        }
        if (text.startsWith("select two")) second();
        this.emit("rowsaffected", ms.rows.length);
        this.emit("done", { rowsAffected: [ms.rows.length] });
      });
    }
    batch(text: string) {
      this.start("batch", text);
    }
    query(text: string) {
      this.start("query", text);
    }
  }
  const mod = { ConnectionPool, Transaction, Request };
  return { default: mod, ...mod };
});

// --- mysql2 fake -------------------------------------------------------------

const my = vi.hoisted(() => ({
  options: [] as Record<string, unknown>[],
  statements: [] as {
    conn: number;
    method: string;
    text: string;
    values?: unknown[];
  }[],
  rows: [] as unknown[][],
  failConnect: null as null | Error,
  ended: [] as number[],
}));

vi.mock("mysql2", async () => {
  const { EventEmitter } = await import("node:events");
  let nextThread = 41;
  class Connection extends EventEmitter {
    threadId = nextThread++;
    constructor(readonly options: Record<string, unknown>) {
      super();
      my.options.push(options);
    }
    connect(cb: (err: unknown) => void) {
      queueMicrotask(() => cb(my.failConnect));
    }
    private command(
      method: string,
      opts: { sql: string } | string,
      values?: unknown[]
    ) {
      const text = typeof opts === "string" ? opts : opts.sql;
      my.statements.push({
        conn: this.threadId,
        method,
        text,
        ...(values ? { values } : {}),
      });
      const q = new EventEmitter();
      if (text.startsWith("select sleep")) {
        const onKill = () => {
          q.emit(
            "error",
            Object.assign(new Error("Query execution was interrupted"), {
              code: "ER_QUERY_INTERRUPTED",
              errno: 1317,
            })
          );
          q.emit("end");
        };
        killers.set(this.threadId, onKill);
        return q;
      }
      queueMicrotask(() => {
        if (text.startsWith("KILL QUERY")) {
          const id = Number(text.split(" ")[2]);
          killers.get(id)?.();
          q.emit("result", { affectedRows: 0 });
          q.emit("end");
          return;
        }
        if (/^(update|START|COMMIT|ROLLBACK)/.test(text)) {
          q.emit("result", { affectedRows: text.startsWith("update") ? 2 : 0 });
          q.emit("end");
          return;
        }
        q.emit("fields", [
          {
            name: "id",
            columnType: 3,
            flags: 1,
            orgTable: "items",
            table: "i",
          },
          {
            name: "made",
            columnType: 12,
            flags: 0,
            orgTable: "items",
            table: "i",
          },
        ]);
        for (const row of my.rows) q.emit("result", row);
        if (text.startsWith("CALL")) {
          q.emit("fields", [{ name: "total", columnType: 3, flags: 0 }]);
          q.emit("result", [99]);
          q.emit("result", { affectedRows: 0 });
        }
        q.emit("end");
      });
      return q;
    }
    query(opts: { sql: string } | string, values?: unknown[]) {
      return this.command("query", opts, values);
    }
    execute(opts: { sql: string } | string, values?: unknown[]) {
      return this.command("execute", opts, values);
    }
    end(cb?: () => void) {
      my.ended.push(this.threadId);
      cb?.();
    }
    destroy() {}
  }
  const killers = new Map<number, () => void>();
  const mod = {
    createConnection: (options: Record<string, unknown>) =>
      new Connection(options),
  };
  return { default: mod, ...mod };
});

const { openDbHandle } = await import("@/lib/db-client/handle");
const { bridgeCommand } = await import("@/lib/db-client/target");

const creds = { user: "menara_rw_acme", password: "s3cret-pw" };

function target(engine: DbTarget["engine"], via?: DbTarget["via"]): DbTarget {
  const port = { postgres: 5432, mssql: 1433, mysql: 3306 }[engine];
  return {
    engine,
    database: "acme",
    via: via ?? { kind: "tunnel", host: "10.0.4.2", port },
    ...(engine === "mssql" ? { tls: { trustServerCertificate: true } } : {}),
  };
}

beforeEach(() => {
  ssh.opened.length = 0;
  ssh.channels.length = 0;
  for (const list of [pg.options, pg.texts, pg.queries, pg.rows, pg.columns])
    list.length = 0;
  pg.failConnect = null;
  pg.ended = 0;
  pg.released = 0;
  for (const list of [
    ms.config,
    ms.requests,
    ms.transactions,
    ms.rows,
    ms.pools,
  ])
    list.length = 0;
  ms.failConnect = null;
  ms.closed = 0;
  for (const list of [my.options, my.statements, my.rows, my.ended])
    list.length = 0;
  my.failConnect = null;
});

describe("postgres handle", () => {
  it("gives postgres.js a socket function that forwards to the host and port it is called with", async () => {
    const handle = await openDbHandle(target("postgres"), creds, client);
    const options = pg.options[0] as Record<string, unknown>;
    expect(options).toMatchObject({
      host: "10.0.4.2",
      port: 5432,
      user: "menara_rw_acme",
      password: "s3cret-pw",
      database: "acme",
      max: 1,
      prepare: false,
    });
    expect(ssh.opened).toEqual([{ kind: "forward", detail: "10.0.4.2:5432" }]);
    // The cancel request postgres.js sends opens another socket the same way.
    const socket = options.socket as (
      o: unknown,
      h: string,
      p: number
    ) => Promise<{
      setNoDelay(): unknown;
    }>;
    const extra = await socket(options, "10.0.4.2", 5432);
    expect(extra.setNoDelay()).toBe(extra);
    expect(ssh.opened).toHaveLength(2);
    await handle.close();
    expect(pg.released).toBe(1);
    expect(pg.ended).toBe(1);
  });

  it("uses the exec bridge as the socket when the target is bridged", async () => {
    await openDbHandle(
      target("postgres", {
        kind: "bridge",
        container: "acme-db",
        runtime: "podman",
        port: 5432,
      }),
      creds,
      client
    );
    expect(ssh.opened).toEqual([
      {
        kind: "exec",
        // The exact string is pinned in db-client-target.test.ts.
        detail: bridgeCommand({
          kind: "bridge",
          container: "acme-db",
          runtime: "podman",
          port: 5432,
        }),
      },
    ]);
  });

  it("returns rows as arrays with named column types, truncated at maxRows", async () => {
    pg.columns.push({ name: "id", type: 23 }, { name: "made", type: 1184 });
    pg.rows.push([1, "a"], [2, "b"], [3, "c"]);
    const handle = await openDbHandle(target("postgres"), creds, client);
    const result = await handle.run(
      "select id, made from items where id > $1",
      [0],
      {
        maxRows: 2,
      }
    );
    expect(pg.texts.at(-1)).toEqual({
      text: "select id, made from items where id > $1",
      params: [0],
    });
    expect(result).toMatchObject({
      columns: [
        { name: "id", type: "integer" },
        { name: "made", type: "timestamp with time zone" },
      ],
      rows: [
        [1, "a"],
        [2, "b"],
      ],
      rowsAffected: null,
      truncated: true,
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("reports rows affected for a statement without a result set", async () => {
    const handle = await openDbHandle(target("postgres"), creds, client);
    const result = await handle.run("update items set x = 1");
    expect(result).toMatchObject({
      rows: [],
      columns: [],
      rowsAffected: 3,
      truncated: false,
    });
  });

  it("streams pages up to maxRows", async () => {
    pg.columns.push({ name: "id", type: 23 });
    for (let i = 1; i <= 7; i += 1) pg.rows.push([i]);
    const handle = await openDbHandle(target("postgres"), creds, client);
    const pages: number[] = [];
    const summary = await handle.stream(
      "select id from items",
      (rows, columns) => {
        pages.push(rows.length);
        expect(columns).toEqual([{ name: "id", type: "integer" }]);
      },
      { pageSize: 3, maxRows: 5 }
    );
    expect(pages).toEqual([3, 2]);
    expect(summary).toMatchObject({ rowCount: 5, truncated: true });
  });

  it("cancels the running query with postgres.js' cancel request", async () => {
    const handle = await openDbHandle(target("postgres"), creds, client);
    // Settled at once: the rejection may land before cancel() resolves.
    const running = handle.run("select pg_sleep(30)").then(
      () => null,
      (error: unknown) => error
    );
    await vi.waitFor(() => expect(pg.queries.length).toBeGreaterThan(0));
    await handle.cancel();
    expect(pg.queries.at(-1)?.cancel).toHaveBeenCalledTimes(1);
    expect(await running).toMatchObject({ code: "57014" });
  });

  it("holds a transaction on its reserved connection", async () => {
    const handle = await openDbHandle(target("postgres"), creds, client);
    expect(handle.inTransaction).toBe(false);
    await handle.begin();
    expect(handle.inTransaction).toBe(true);
    await handle.rollback();
    expect(handle.inTransaction).toBe(false);
    await handle.begin();
    await handle.commit();
    expect(pg.texts.map((t) => t.text)).toEqual([
      "begin",
      "rollback",
      "begin",
      "commit",
    ]);
  });

  it("maps a refused password to dbClientAuthFailed", async () => {
    pg.failConnect = Object.assign(
      new Error("password authentication failed"),
      {
        code: "28P01",
      }
    );
    await expect(
      openDbHandle(target("postgres"), creds, client)
    ).rejects.toMatchObject({
      code: "dbClientAuthFailed",
      params: { user: "menara_rw_acme" },
    });
    expect(pg.ended).toBe(1);
  });

  it("maps a connect timeout to dbClientTimeout", async () => {
    pg.failConnect = Object.assign(new Error("write CONNECT_TIMEOUT"), {
      code: "CONNECT_TIMEOUT",
    });
    await expect(
      openDbHandle(target("postgres"), creds, client)
    ).rejects.toMatchObject({
      code: "dbClientTimeout",
    });
  });
});

describe("mssql handle", () => {
  it("connects through the connector with encryption and the target's trustServerCertificate", async () => {
    const handle = await openDbHandle(
      { ...target("mssql"), tls: { trustServerCertificate: false } },
      creds,
      client
    );
    const config = ms.config[0] as Record<string, unknown> & {
      options: Record<string, unknown>;
      pool: Record<string, unknown>;
    };
    expect(config).toMatchObject({
      server: "10.0.4.2",
      port: 1433,
      user: "menara_rw_acme",
      password: "s3cret-pw",
      database: "acme",
      pool: { max: 1, min: 1 },
      options: { encrypt: true, trustServerCertificate: false },
    });
    expect(typeof config.options.connector).toBe("function");
    // mssql's connect probe; the session's own connection opens on first use.
    expect(ssh.opened).toEqual([{ kind: "forward", detail: "10.0.4.2:1433" }]);
    await handle.run("update items set label = 'x'");
    expect(ssh.opened).toEqual([
      { kind: "forward", detail: "10.0.4.2:1433" },
      { kind: "forward", detail: "10.0.4.2:1433" },
    ]);
    await handle.close();
    expect(ms.closed).toBe(1);
  });

  it("validates pooled connections by socket and takes the statement timeout as the request timeout", async () => {
    const plain = await openDbHandle(target("mssql"), creds, client);
    const timed = await openDbHandle(target("mssql"), creds, client, {
      statementTimeoutMs: 300_000,
    });
    expect(ms.config[0]).toMatchObject({
      validateConnection: "socket",
      requestTimeout: 0,
    });
    expect(ms.config[1]).toMatchObject({
      validateConnection: "socket",
      requestTimeout: 300_000,
    });
    await plain.close();
    await timed.close();
  });

  it("keeps the session usable after mssql's connect probe closed", async () => {
    const handle = await openDbHandle(target("mssql"), creds, client);
    // The probe channel closed during connect; that is not the session.
    expect(ssh.channels).toHaveLength(1);
    const result = await handle.run("update items set label = 'x'");
    expect(result.rowsAffected).toBe(4);
    await handle.begin();
    expect(handle.inTransaction).toBe(true);
  });

  it("closes the pool and opens no replacement connection once the session's socket closed", async () => {
    const handle = await openDbHandle(target("mssql"), creds, client);
    await handle.run("update items set label = 'x'");
    expect(ssh.opened).toHaveLength(2);
    ssh.channels[1]?.emit("close");
    await expect(handle.run("select 1")).rejects.toMatchObject({
      code: "dbClientConnectionLost",
    });
    expect(ms.closed).toBe(1);
    // Whatever makes mssql reach for a new connection: no channel opens.
    await expect(ms.pools[0]?.acquire()).rejects.toBeDefined();
    expect(ssh.opened).toHaveLength(2);
  });

  it("runs unparameterized statements as a batch and parameters as @p1..@pn", async () => {
    ms.rows.push([1, "a"], [2, "b"], [3, "c"]);
    const handle = await openDbHandle(target("mssql"), creds, client);
    const plain = await handle.run("select id, label from items", undefined, {
      maxRows: 2,
    });
    expect(plain).toMatchObject({
      columns: [
        { name: "id", type: "int", nullable: false },
        { name: "label", type: "nvarchar", nullable: true },
      ],
      rows: [
        [1, "a"],
        [2, "b"],
      ],
      truncated: true,
      rowsAffected: null,
    });
    const withParams = await handle.run(
      "select id from items where id = @p1 and label = @p2",
      [1, "a"]
    );
    expect(withParams.truncated).toBe(false);
    expect(ms.requests.map((r) => [r.method, r.inputs])).toEqual([
      ["batch", []],
      [
        "query",
        [
          ["p1", 1],
          ["p2", "a"],
        ],
      ],
    ]);
    const updated = await handle.run("update items set label = 'x'");
    expect(updated).toMatchObject({ rowsAffected: 4, columns: [], rows: [] });
  });

  it("cancels with an in-band attention on the running request", async () => {
    const handle = await openDbHandle(target("mssql"), creds, client);
    // Settled at once: the rejection may land before cancel() resolves.
    const running = handle.run("waitfor delay '00:00:30'").then(
      () => null,
      (error: unknown) => error
    );
    await vi.waitFor(() => expect(ms.requests.length).toBe(1));
    await handle.cancel();
    expect(ms.requests[0]?.cancel).toHaveBeenCalledTimes(1);
    expect(await running).toMatchObject({ code: "ECANCEL" });
  });

  it("runs statements inside a held transaction on the transaction", async () => {
    const handle = await openDbHandle(target("mssql"), creds, client);
    await handle.begin();
    expect(handle.inTransaction).toBe(true);
    await handle.run("update items set label = 'x'");
    await handle.rollback();
    expect(handle.inTransaction).toBe(false);
    expect(ms.transactions).toEqual([
      { began: 1, committed: 0, rolledBack: 1 },
    ]);
    expect(
      (ms.requests[0]?.parent as object | undefined)?.constructor.name
    ).toBe("Transaction");
  });

  it("maps a TLS failure to dbClientTls and a login failure to dbClientAuthFailed", async () => {
    ms.failConnect = Object.assign(
      new Error("Failed to connect to 10.0.4.2:1433 - self-signed certificate"),
      { code: "ESOCKET" }
    );
    await expect(
      openDbHandle(target("mssql"), creds, client)
    ).rejects.toMatchObject({
      code: "dbClientTls",
    });
    ms.failConnect = Object.assign(
      new Error("Login failed for user 'menara_rw_acme'."),
      {
        code: "ELOGIN",
      }
    );
    await expect(
      openDbHandle(target("mssql"), creds, client)
    ).rejects.toMatchObject({
      code: "dbClientAuthFailed",
    });
  });
});

describe("engine text for dates and times", () => {
  it("postgres.js returns date, time, timetz, timestamp and timestamptz as the engine's text", async () => {
    await openDbHandle(target("postgres"), creds, client);
    const options = pg.options[0] as {
      types?: Record<
        string,
        { from?: number[]; parse?: (x: string) => unknown }
      >;
    };
    const types = Object.values(options.types ?? {});
    for (const oid of [1082, 1083, 1114, 1184, 1266]) {
      const type = types.find((t) => t.from?.includes(oid));
      expect(type, String(oid)).toBeDefined();
      expect(type?.parse?.("2026-01-02 03:04:05.123456")).toBe(
        "2026-01-02 03:04:05.123456"
      );
    }
  });

  it("SQL Server dates and times come back as the engine's text, to the column's scale", async () => {
    const handle = await openDbHandle(target("mssql"), creds, client);
    expect(
      (ms.config.at(-1) as { options: Record<string, unknown> }).options
    ).toMatchObject({ useUTC: true });
    const result = await handle.run("select dates");
    expect(result.rows[0]).toEqual([
      "2026-01-02 03:04:05.1230456",
      "2026-01-02",
      "13:14:15.678",
      "2026-01-02 03:04:05.127",
      "2026-01-02 03:04:00",
      "2026-01-01 20:04:05.1000002 +00:00",
      7,
    ]);
    expect(result.columns.map((c) => c.type)).toEqual([
      "datetime2",
      "date",
      "time",
      "datetime",
      "smalldatetime",
      "datetimeoffset",
      "int",
    ]);
    await handle.close();
  });
});

describe("mysql handle", () => {
  it("gives mysql2 the channel as its stream, with dateStrings", async () => {
    const handle = await openDbHandle(target("mysql"), creds, client);
    expect(my.options[0]).toMatchObject({
      user: "menara_rw_acme",
      password: "s3cret-pw",
      database: "acme",
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      // A fresh caching_sha2_password login (MySQL 8) authenticates over the
      // SSH channel without TLS.
      allowPublicKeyRetrieval: true,
    });
    const stream = my.options[0]?.stream as { setNoDelay(): unknown };
    expect(stream.setNoDelay()).toBe(stream);
    expect(ssh.opened).toEqual([{ kind: "forward", detail: "10.0.4.2:3306" }]);
    await handle.close();
    expect(my.ended).toHaveLength(1);
  });

  it("returns rows as arrays with column metadata; parameters go through execute", async () => {
    my.rows.push([1, "2026-01-01 10:00:00"], [2, "2026-01-02 10:00:00"]);
    const handle = await openDbHandle(target("mysql"), creds, client);
    const result = await handle.run(
      "select id, made from items where id > ?",
      [0],
      {
        maxRows: 5,
      }
    );
    expect(result).toMatchObject({
      columns: [
        { name: "id", type: "LONG", nullable: false, table: "items" },
        { name: "made", type: "DATETIME", nullable: true, table: "items" },
      ],
      rows: [
        [1, "2026-01-01 10:00:00"],
        [2, "2026-01-02 10:00:00"],
      ],
      truncated: false,
      rowsAffected: null,
    });
    expect(my.statements.at(-1)).toMatchObject({
      method: "execute",
      values: [0],
    });
    const updated = await handle.run("update items set x = 1");
    expect(updated).toMatchObject({ rowsAffected: 2, columns: [] });
    expect(my.statements.at(-1)).toMatchObject({ method: "query" });
  });

  it("cancels with KILL QUERY from a second connection of the same login", async () => {
    const handle = await openDbHandle(target("mysql"), creds, client);
    // Settled at once: the rejection may land before cancel() resolves.
    const running = handle.run("select sleep(30)").then(
      () => null,
      (error: unknown) => error
    );
    await vi.waitFor(() => expect(my.statements.length).toBe(1));
    await handle.cancel();
    const main = my.statements[0]?.conn as number;
    const kill = my.statements.find((s) => s.text.startsWith("KILL QUERY"));
    expect(kill?.text).toBe(`KILL QUERY ${main}`);
    expect(kill?.conn).not.toBe(main);
    // The second connection logs in as the same user over its own channel and is closed.
    expect(my.options[1]).toMatchObject({
      user: "menara_rw_acme",
      dateStrings: true,
    });
    expect(ssh.opened).toHaveLength(2);
    expect(my.ended).toContain(kill?.conn);
    expect(await running).toMatchObject({ code: "ER_QUERY_INTERRUPTED" });
  });

  it("holds a transaction with START TRANSACTION / ROLLBACK", async () => {
    const handle = await openDbHandle(target("mysql"), creds, client);
    await handle.begin();
    expect(handle.inTransaction).toBe(true);
    await handle.rollback();
    expect(handle.inTransaction).toBe(false);
    expect(my.statements.map((s) => s.text)).toEqual([
      "START TRANSACTION",
      "ROLLBACK",
    ]);
  });

  it("maps access denied to dbClientAuthFailed", async () => {
    my.failConnect = Object.assign(new Error("Access denied for user"), {
      code: "ER_ACCESS_DENIED_ERROR",
      errno: 1045,
    });
    await expect(
      openDbHandle(target("mysql"), creds, client)
    ).rejects.toMatchObject({
      code: "dbClientAuthFailed",
    });
  });
});

describe("secrets", () => {
  it("never puts the password in a coded connect error", async () => {
    pg.failConnect = Object.assign(new Error(`bad password s3cret-pw`), {
      code: "28P01",
    });
    const error = await openDbHandle(target("postgres"), creds, client).catch(
      (e) => e
    );
    expect(String(error.message)).not.toContain("s3cret-pw");
    expect(JSON.stringify(error.params ?? {})).not.toContain("s3cret-pw");
  });
});

describe("result sets", () => {
  it("returns only the first SQL Server result set and says more were produced", async () => {
    ms.rows.push([1, "a"], [2, "b"]);
    const handle = await openDbHandle(target("mssql"), creds, client);
    const result = await handle.run("select two result sets");
    expect(result).toMatchObject({
      columns: [{ name: "id" }, { name: "label" }],
      rows: [
        [1, "a"],
        [2, "b"],
      ],
      truncated: false,
      moreResultSets: true,
    });
  });

  it("reports a truncation that stopped a SQL Server batch honestly", async () => {
    ms.rows.push([1, "a"], [2, "b"], [3, "c"]);
    const handle = await openDbHandle(target("mssql"), creds, client);
    const result = await handle.run("select two result sets", [], {
      maxRows: 1,
    });
    expect(result).toMatchObject({
      rows: [[1, "a"]],
      truncated: true,
      // The attention ended the batch before the second set was sent.
      moreResultSets: false,
    });
    expect(ms.requests[0]?.cancel).toHaveBeenCalledTimes(1);
  });

  it("returns only the first result set of a MySQL CALL", async () => {
    my.rows.push([1, "2026-01-01 10:00:00"]);
    const handle = await openDbHandle(target("mysql"), creds, client);
    const result = await handle.run("CALL report_items()");
    expect(result).toMatchObject({
      columns: [{ name: "id" }, { name: "made" }],
      rows: [[1, "2026-01-01 10:00:00"]],
      rowsAffected: null,
      truncated: false,
      moreResultSets: true,
    });
  });

  it("reports no further result sets for a single statement", async () => {
    pg.columns.push({ name: "id", type: 23 });
    pg.rows.push([1]);
    const handle = await openDbHandle(target("postgres"), creds, client);
    expect((await handle.run("select id from items")).moreResultSets).toBe(
      false
    );
    my.rows.push([1, "2026-01-01 10:00:00"]);
    const mysqlHandle = await openDbHandle(target("mysql"), creds, client);
    expect(
      (await mysqlHandle.run("select id, made from items")).moreResultSets
    ).toBe(false);
  });
});

describe("a connection that ended", () => {
  it("refuses every later call with dbClientConnectionLost", async () => {
    for (const engine of ["postgres", "mssql", "mysql"] as const) {
      ssh.channels.length = 0;
      const handle = await openDbHandle(target(engine), creds, client);
      await handle.begin();
      // The session's own socket closes (backend terminated, SSH link gone);
      // for mssql the first channel was its connect probe.
      ssh.channels.at(-1)?.emit("close");
      await expect(handle.run("select 1")).rejects.toMatchObject({
        code: "dbClientConnectionLost",
      });
      await expect(handle.commit()).rejects.toMatchObject({
        code: "dbClientConnectionLost",
      });
      expect(handle.inTransaction).toBe(false);
    }
  });
});
