import mssql from "mssql";
import mysql from "mysql2";
import postgres from "postgres";
import type { Client } from "ssh2";
import {
  dbClientAuthFailed,
  dbClientTimeout,
  dbClientTls,
  dbClientUnreachable,
  isCodedDbClientError,
} from "@/lib/db-client/errors";
import { type DbTarget, openTargetSocket } from "@/lib/db-client/target";

// One live connection to an environment database, held by a DB client
// session. Each engine gets its socket from the target (a direct-tcpip
// channel or the exec bridge) on the shared SSH client:
//   - Postgres: postgres.js with its `socket(options, host, port)` option
//     (scalars), one reserved connection; cancel is postgres.js' own
//     CancelRequest, which opens one more socket the same way.
//   - SQL Server: mssql (tedious) with the `connector` option and the socket
//     shim, one pooled connection kept open; statements without parameters
//     run as a batch (sp_executesql rejects an unbalanced BEGIN TRAN and
//     friends), held transactions are mssql Transactions on that connection;
//     cancel is tedious' in-band ATTENTION.
//   - MySQL/MariaDB: mysql2 with the channel as its `stream`, `dateStrings`
//     (DATETIME is not shifted into the app's time zone); cancel is
//     `KILL QUERY <thread>` sent from a second connection of the same login.
// Bun.sql is not used: no socket option, and for MySQL no working cancel.
//
// Placeholders per engine: `$1…$n` (Postgres), `@p1…@pn` (SQL Server), `?`
// (MySQL). Rows come back as arrays in column order. A statement's rows are
// read in pages and stop at `maxRows` (`truncated` says more were there), so
// a huge result never sits in memory. Query errors are the engine's own
// (callers code them); connect failures are coded (lib/db-client/errors).

export type ColumnMeta = {
  name: string;
  type: string;
  nullable?: boolean;
  table?: string;
};

export type RunResult = {
  columns: ColumnMeta[];
  rows: unknown[][];
  // Rows changed by a statement without a result set; null when it returned rows.
  rowsAffected: number | null;
  truncated: boolean;
  durationMs: number;
};

export type RunSummary = {
  columns: ColumnMeta[];
  // Rows handed to onRows.
  rowCount: number;
  rowsAffected: number | null;
  truncated: boolean;
  durationMs: number;
};

export type DbHandle = {
  run(
    sql: string,
    params?: unknown[],
    opts?: { maxRows: number }
  ): Promise<RunResult>;
  stream(
    sql: string,
    onRows: (rows: unknown[][], columns: ColumnMeta[]) => void,
    opts: { pageSize: number; maxRows: number }
  ): Promise<RunSummary>;
  cancel(): Promise<void>;
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  readonly inTransaction: boolean;
  close(): Promise<void>;
};

export type DbCredentials = { user: string; password: string };

export const DEFAULT_MAX_ROWS = 1_000;
const RUN_PAGE_SIZE = 500;
const CONNECT_TIMEOUT_MS = 15_000;

type Exec = (
  sql: string,
  params: unknown[],
  opts: {
    pageSize: number;
    maxRows: number;
    onRows: (rows: unknown[][], columns: ColumnMeta[]) => void;
    // Columns are needed complete before the first page (stream).
    describeFirst?: boolean;
  }
) => Promise<{
  columns: ColumnMeta[];
  rowCount: number;
  rowsAffected: number | null;
  truncated: boolean;
}>;

type EngineConnection = {
  exec: Exec;
  cancel(): Promise<void>;
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  inTransaction(): boolean;
  close(): Promise<void>;
};

export async function openDbHandle(
  target: DbTarget,
  creds: DbCredentials,
  ssh: Client,
  opts: { connectTimeoutMs?: number } = {}
): Promise<DbHandle> {
  const timeoutMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const open =
    target.engine === "postgres"
      ? openPostgres
      : target.engine === "mssql"
        ? openMssql
        : openMysql;
  const connection = await withTimeout(
    open(target, creds, ssh, timeoutMs),
    timeoutMs
  ).catch((error: unknown) => {
    throw connectFailure(error, target, creds.user, timeoutMs);
  });
  return wrap(connection);
}

function wrap(connection: EngineConnection): DbHandle {
  return {
    async run(sql, params = [], opts = { maxRows: DEFAULT_MAX_ROWS }) {
      const started = performance.now();
      const rows: unknown[][] = [];
      const result = await connection.exec(sql, params, {
        pageSize: Math.min(RUN_PAGE_SIZE, Math.max(1, opts.maxRows)),
        maxRows: opts.maxRows,
        onRows: (page) => {
          for (const row of page) rows.push(row);
        },
      });
      return {
        columns: result.columns,
        rows,
        rowsAffected: result.rowsAffected,
        truncated: result.truncated,
        durationMs: Math.round(performance.now() - started),
      };
    },
    async stream(sql, onRows, opts) {
      const started = performance.now();
      const result = await connection.exec(sql, [], {
        ...opts,
        onRows,
        describeFirst: true,
      });
      return {
        ...result,
        durationMs: Math.round(performance.now() - started),
      };
    },
    cancel: () => connection.cancel(),
    begin: () => connection.begin(),
    commit: () => connection.commit(),
    rollback: () => connection.rollback(),
    get inTransaction() {
      return connection.inTransaction();
    },
    close: () => connection.close(),
  };
}

/**
 * Collects rows into pages of `pageSize`, handing each to `onRows`, up to
 * `maxRows`. `push` returns false once a row past the cap arrived.
 */
class Pager {
  private page: unknown[][] = [];
  rowCount = 0;
  truncated = false;

  constructor(
    private readonly pageSize: number,
    private readonly maxRows: number,
    private readonly onRows: (rows: unknown[][], columns: ColumnMeta[]) => void,
    private readonly columns: () => ColumnMeta[]
  ) {}

  push(row: unknown[]): boolean {
    if (this.truncated) return false;
    if (this.rowCount >= this.maxRows) {
      this.truncated = true;
      this.flush();
      return false;
    }
    this.page.push(row);
    this.rowCount += 1;
    if (this.page.length >= this.pageSize) this.flush();
    return true;
  }

  flush(): void {
    if (this.page.length === 0) return;
    const page = this.page;
    this.page = [];
    this.onRows(page, this.columns());
  }
}

// --- Postgres ------------------------------------------------------------------

// format_type() names of the built-in types; others are looked up once per
// connection.
const PG_TYPES: Record<number, string> = {
  16: "boolean",
  17: "bytea",
  18: '"char"',
  19: "name",
  20: "bigint",
  21: "smallint",
  23: "integer",
  25: "text",
  26: "oid",
  114: "json",
  142: "xml",
  199: "json[]",
  650: "cidr",
  700: "real",
  701: "double precision",
  790: "money",
  829: "macaddr",
  869: "inet",
  1000: "boolean[]",
  1001: "bytea[]",
  1005: "smallint[]",
  1007: "integer[]",
  1009: "text[]",
  1015: "character varying[]",
  1016: "bigint[]",
  1021: "real[]",
  1022: "double precision[]",
  1042: "character",
  1043: "character varying",
  1082: "date",
  1083: "time without time zone",
  1114: "timestamp without time zone",
  1115: "timestamp without time zone[]",
  1182: "date[]",
  1184: "timestamp with time zone",
  1185: "timestamp with time zone[]",
  1186: "interval",
  1231: "numeric[]",
  1266: "time with time zone",
  1560: "bit",
  1562: "bit varying",
  1700: "numeric",
  2249: "record",
  2278: "void",
  2950: "uuid",
  2951: "uuid[]",
  3614: "tsvector",
  3802: "jsonb",
  3807: "jsonb[]",
};

type PgColumn = { name: string; type: number };

async function openPostgres(
  target: DbTarget,
  creds: DbCredentials,
  ssh: Client,
  timeoutMs: number
): Promise<EngineConnection> {
  const via = target.via;
  const sql = postgres({
    host: via.kind === "tunnel" ? via.host : "127.0.0.1",
    port: via.port,
    user: creds.user,
    password: creds.password,
    database: target.database,
    // One connection, reserved for the session: its transaction and
    // session state stay with it.
    max: 1,
    // Ad-hoc statements: no named prepared statement per text.
    prepare: false,
    connect_timeout: Math.ceil(timeoutMs / 1000),
    idle_timeout: 0,
    max_lifetime: 0,
    keep_alive: null,
    backoff: false,
    onnotice: false,
    socket: (_options: unknown, host: string, port: number) =>
      openTargetSocket(
        ssh,
        via.kind === "tunnel" ? { kind: "tunnel", host, port } : via
      ),
  } as postgres.Options<Record<string, postgres.PostgresType>>);

  let conn: postgres.ReservedSql;
  try {
    conn = await sql.reserve();
  } catch (error) {
    await sql.end({ timeout: 0 }).catch(() => {});
    throw error;
  }

  const typeNames = new Map<number, string>(
    Object.entries(PG_TYPES).map(([oid, name]) => [Number(oid), name])
  );
  let current: { cancel(): Promise<void> } | null = null;
  let inTransaction = false;

  const resolveTypes = async (columns: PgColumn[]) => {
    const unknown = [
      ...new Set(columns.map((c) => c.type).filter((t) => !typeNames.has(t))),
    ];
    if (unknown.length === 0) return;
    try {
      const rows = await conn.unsafe(
        "select oid::int8 as oid, format_type(oid, null) as name from pg_type where oid = any($1::oid[])",
        [unknown]
      );
      for (const row of rows as unknown as { oid: string; name: string }[]) {
        typeNames.set(Number(row.oid), row.name);
      }
    } catch {
      // An aborted transaction refuses every statement: keep the numbers.
    }
  };
  const meta = (columns: PgColumn[]): ColumnMeta[] =>
    columns.map((c) => ({
      name: c.name,
      type: typeNames.get(c.type) ?? `oid ${c.type}`,
    }));

  const exec: Exec = async (text, params, opts) => {
    let pgColumns: PgColumn[] = [];
    // A stream hands columns out with its first page: their type names must
    // be known before the cursor holds the connection (a lookup then would
    // wait behind the cursor).
    const streaming = opts.describeFirst === true;
    if (streaming) {
      const described = (await conn.unsafe(text).describe()) as unknown as {
        columns: PgColumn[];
      };
      await resolveTypes(described.columns ?? []);
    }
    let columns: ColumnMeta[] = [];
    const pager = new Pager(
      opts.pageSize,
      opts.maxRows,
      opts.onRows,
      () => columns
    );
    const query = conn
      .unsafe(text, params as postgres.ParameterOrJSON<never>[])
      .values();
    current = query;
    let result: { count?: number | null; columns?: PgColumn[] };
    try {
      result = (await query.cursor(
        Math.min(opts.pageSize, opts.maxRows + 1),
        (batch: unknown[][]) => {
          const batchColumns = (batch as unknown as { columns?: PgColumn[] })
            .columns;
          if (batchColumns) {
            pgColumns = batchColumns;
            columns = meta(pgColumns);
          }
          for (const row of batch) {
            if (!pager.push(row)) return sql.CLOSE;
          }
          return undefined;
        }
      )) as unknown as { count?: number | null; columns?: PgColumn[] };
    } finally {
      current = null;
    }
    pager.flush();
    if (pgColumns.length === 0 && result.columns?.length) {
      pgColumns = result.columns;
    }
    if (!streaming) await resolveTypes(pgColumns);
    columns = meta(pgColumns);
    return {
      columns,
      rowCount: pager.rowCount,
      rowsAffected: pgColumns.length > 0 ? null : (result.count ?? null),
      truncated: pager.truncated,
    };
  };

  return {
    exec,
    async cancel() {
      await current?.cancel();
    },
    async begin() {
      await conn.unsafe("begin");
      inTransaction = true;
    },
    async commit() {
      try {
        await conn.unsafe("commit");
      } finally {
        inTransaction = false;
      }
    },
    async rollback() {
      try {
        await conn.unsafe("rollback");
      } finally {
        inTransaction = false;
      }
    },
    inTransaction: () => inTransaction,
    async close() {
      conn.release();
      await sql.end({ timeout: 5 });
    },
  };
}

// --- SQL Server ----------------------------------------------------------------

type MssqlColumn = {
  name: string;
  nullable?: boolean;
  type?: { declaration?: string; name?: string };
};

async function openMssql(
  target: DbTarget,
  creds: DbCredentials,
  ssh: Client,
  timeoutMs: number
): Promise<EngineConnection> {
  const via = target.via;
  const pool = new mssql.ConnectionPool({
    // With a connector the address is only the TLS server name.
    server: via.kind === "tunnel" ? via.host : "localhost",
    port: via.port,
    user: creds.user,
    password: creds.password,
    database: target.database,
    connectionTimeout: timeoutMs,
    // No request timeout: a long statement runs until it ends or is cancelled.
    requestTimeout: 0,
    // One connection for the session's whole life (temp tables, SET
    // options, the held transaction).
    pool: { max: 1, min: 1, idleTimeoutMillis: 2_147_483_647 },
    options: {
      encrypt: true,
      trustServerCertificate: target.tls?.trustServerCertificate ?? true,
      connector: () => openTargetSocket(ssh, via),
    },
  } as unknown as mssql.config);
  try {
    await pool.connect();
  } catch (error) {
    await pool.close().catch(() => {});
    throw error;
  }

  let transaction: mssql.Transaction | null = null;
  let current: mssql.Request | null = null;

  const exec: Exec = (text, params, opts) =>
    new Promise((resolve, reject) => {
      const request = new mssql.Request(
        (transaction ?? pool) as mssql.ConnectionPool
      );
      request.stream = true;
      request.arrayRowMode = true;
      params.forEach((value, i) => {
        request.input(`p${i + 1}`, value);
      });
      let columns: ColumnMeta[] = [];
      let sawRecordset = false;
      let affected = 0;
      let sawAffected = false;
      let failure: unknown = null;
      let truncating = false;
      const pager = new Pager(
        opts.pageSize,
        opts.maxRows,
        opts.onRows,
        () => columns
      );
      request.on("recordset", (cols: MssqlColumn[]) => {
        // Only a statement's first result set is read.
        if (sawRecordset) return;
        sawRecordset = true;
        columns = cols.map((c) => ({
          name: c.name,
          type: c.type?.declaration ?? c.type?.name ?? "unknown",
          ...(c.nullable === undefined ? {} : { nullable: c.nullable }),
        }));
      });
      request.on("row", (row: unknown[]) => {
        if (truncating) return;
        if (!pager.push(row)) {
          truncating = true;
          request.cancel();
        }
      });
      request.on("rowsaffected", (count: number) => {
        affected += count;
        sawAffected = true;
      });
      request.on("error", (error: unknown) => {
        if (truncating && (error as { code?: string }).code === "ECANCEL") {
          return;
        }
        failure ??= error;
      });
      request.on("done", () => {
        current = null;
        if (failure) {
          reject(failure);
          return;
        }
        pager.flush();
        resolve({
          columns,
          rowCount: pager.rowCount,
          rowsAffected: sawRecordset ? null : sawAffected ? affected : null,
          truncated: pager.truncated,
        });
      });
      current = request;
      const noop = () => {};
      if (params.length > 0) request.query(text, noop);
      else request.batch(text, noop);
    });

  return {
    exec,
    async cancel() {
      current?.cancel();
    },
    async begin() {
      const tx = new mssql.Transaction(pool);
      // The server rolled the transaction back itself (XACT_ABORT, a
      // severe error): it is no longer open.
      tx.on("rollback", () => {
        if (transaction === tx) transaction = null;
      });
      await tx.begin();
      transaction = tx;
    },
    async commit() {
      const tx = transaction;
      transaction = null;
      await tx?.commit();
    },
    async rollback() {
      const tx = transaction;
      transaction = null;
      await tx?.rollback();
    },
    inTransaction: () => transaction !== null,
    async close() {
      await pool.close();
    },
  };
}

// --- MySQL / MariaDB -----------------------------------------------------------

// The MySQL protocol's column type codes (as mysql2 names them in
// lib/constants/types.js).
const MYSQL_TYPES: Record<number, string> = {
  0: "DECIMAL",
  1: "TINY",
  2: "SHORT",
  3: "LONG",
  4: "FLOAT",
  5: "DOUBLE",
  6: "NULL",
  7: "TIMESTAMP",
  8: "LONGLONG",
  9: "INT24",
  10: "DATE",
  11: "TIME",
  12: "DATETIME",
  13: "YEAR",
  14: "NEWDATE",
  15: "VARCHAR",
  16: "BIT",
  242: "VECTOR",
  245: "JSON",
  246: "NEWDECIMAL",
  247: "ENUM",
  248: "SET",
  249: "TINY_BLOB",
  250: "MEDIUM_BLOB",
  251: "LONG_BLOB",
  252: "BLOB",
  253: "VAR_STRING",
  254: "STRING",
  255: "GEOMETRY",
};

type MysqlField = {
  name: string;
  columnType?: number;
  type?: number;
  flags?: number;
  orgTable?: string;
  table?: string;
};
const NOT_NULL_FLAG = 1;

type MysqlCommand = NodeJS.EventEmitter;
type MysqlConnection = {
  threadId: number | null;
  connect(cb: (err: unknown) => void): void;
  query(
    options: { sql: string; rowsAsArray: boolean },
    values?: unknown[]
  ): MysqlCommand;
  execute(
    options: { sql: string; rowsAsArray: boolean },
    values?: unknown[]
  ): MysqlCommand;
  end(cb?: (err?: unknown) => void): void;
  destroy(): void;
};

async function openMysql(
  target: DbTarget,
  creds: DbCredentials,
  ssh: Client,
  timeoutMs: number
): Promise<EngineConnection> {
  const connect = async (): Promise<MysqlConnection> => {
    const stream = await openTargetSocket(ssh, target.via);
    const connection = mysql.createConnection({
      user: creds.user,
      password: creds.password,
      database: target.database,
      stream,
      connectTimeout: timeoutMs,
      // DATETIME/TIMESTAMP/DATE as the server prints them, never shifted
      // into this process's time zone.
      dateStrings: true,
      // BIGINT and DECIMAL as exact strings.
      supportBigNumbers: true,
      bigNumberStrings: true,
      multipleStatements: false,
    } as mysql.ConnectionOptions) as unknown as MysqlConnection;
    try {
      await new Promise<void>((resolve, reject) =>
        connection.connect((err) => (err ? reject(err) : resolve()))
      );
    } catch (error) {
      connection.destroy();
      throw error;
    }
    return connection;
  };
  const end = (connection: MysqlConnection) =>
    new Promise<void>((resolve) => {
      try {
        connection.end(() => resolve());
      } catch {
        connection.destroy();
        resolve();
      }
    });

  const connection = await connect();
  let running: Promise<unknown> | null = null;
  let inTransaction = false;

  const command = (
    text: string,
    params: unknown[],
    onFields: (fields: MysqlField[]) => void,
    onRow: (row: unknown) => void
  ) =>
    new Promise<void>((resolve, reject) => {
      const options = { sql: text, rowsAsArray: true };
      const cmd =
        params.length > 0
          ? connection.execute(options, params)
          : connection.query(options);
      let failure: unknown = null;
      cmd.on("fields", (fields: MysqlField[] | undefined) => {
        if (fields) onFields(fields);
      });
      cmd.on("result", onRow);
      cmd.on("error", (error: unknown) => {
        failure ??= error;
      });
      cmd.on("end", () => (failure ? reject(failure) : resolve()));
    });

  const kill = async () => {
    const id = connection.threadId;
    if (id === null) return;
    const killer = await connect();
    try {
      await new Promise<void>((resolve, reject) => {
        const cmd = killer.query({
          sql: `KILL QUERY ${Number(id)}`,
          rowsAsArray: true,
        });
        cmd.on("error", reject);
        cmd.on("end", () => resolve());
      });
    } finally {
      await end(killer);
    }
  };

  const exec: Exec = async (text, params, opts) => {
    let columns: ColumnMeta[] = [];
    let sawFields = false;
    let affected: number | null = null;
    let killing: Promise<void> | null = null;
    const pager = new Pager(
      opts.pageSize,
      opts.maxRows,
      opts.onRows,
      () => columns
    );
    const done = command(
      text,
      params,
      (fields) => {
        if (sawFields) return;
        sawFields = true;
        columns = fields.map((f) => ({
          name: f.name,
          type:
            MYSQL_TYPES[f.columnType ?? f.type ?? -1] ??
            String(f.columnType ?? f.type),
          nullable: ((f.flags ?? 0) & NOT_NULL_FLAG) === 0,
          ...(f.orgTable || f.table
            ? { table: (f.orgTable || f.table) as string }
            : {}),
        }));
      },
      (row) => {
        if (!Array.isArray(row)) {
          const header = row as { affectedRows?: number };
          if (!sawFields && typeof header.affectedRows === "number") {
            affected = (affected ?? 0) + header.affectedRows;
          }
          return;
        }
        if (!pager.push(row) && !killing) {
          // Stop the server producing rows nobody reads.
          killing = kill().catch(() => {});
        }
      }
    );
    running = done;
    try {
      await done;
    } catch (error) {
      const interrupted =
        (error as { code?: string }).code === "ER_QUERY_INTERRUPTED";
      if (!(killing && interrupted)) throw error;
    } finally {
      // A KILL still on its way would hit the next statement: wait for it.
      if (killing) await killing;
      running = null;
    }
    pager.flush();
    return {
      columns,
      rowCount: pager.rowCount,
      rowsAffected: sawFields ? null : affected,
      truncated: pager.truncated,
    };
  };

  const simple = (text: string) =>
    command(
      text,
      [],
      () => {},
      () => {}
    );

  return {
    exec,
    async cancel() {
      if (running) await kill();
    },
    async begin() {
      await simple("START TRANSACTION");
      inTransaction = true;
    },
    async commit() {
      try {
        await simple("COMMIT");
      } finally {
        inTransaction = false;
      }
    },
    async rollback() {
      try {
        await simple("ROLLBACK");
      } finally {
        inTransaction = false;
      }
    },
    inTransaction: () => inTransaction,
    async close() {
      await end(connection);
    },
  };
}

// --- Failures --------------------------------------------------------------------

class ConnectTimeout extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ConnectTimeout()), ms);
  });
  // A connection that opens after the timeout is closed again.
  promise.then(
    (connection) => {
      if (timedOut) (connection as EngineConnection).close?.().catch(() => {});
    },
    () => {}
  );
  return Promise.race([promise, timeout]).then(
    (value) => {
      clearTimeout(timer);
      return value;
    },
    (error: unknown) => {
      clearTimeout(timer);
      if (error instanceof ConnectTimeout) timedOut = true;
      throw error;
    }
  );
}

const AUTH_CODES = new Set([
  // Postgres: invalid_password, invalid_authorization_specification.
  "28P01",
  "28000",
  // SQL Server.
  "ELOGIN",
  // MySQL/MariaDB: access denied (user, database).
  "ER_ACCESS_DENIED_ERROR",
  "ER_DBACCESS_DENIED_ERROR",
  "ER_ACCESS_DENIED_NO_PASSWORD_ERROR",
]);
const TIMEOUT_CODES = new Set([
  "CONNECT_TIMEOUT",
  "ETIMEOUT",
  "ETIMEDOUT",
  "PROTOCOL_SEQUENCE_TIMEOUT",
]);

/**
 * The coded error for a connection that did not open. The driver's own
 * message is never passed on: it can echo connection settings.
 */
function connectFailure(
  error: unknown,
  target: DbTarget,
  user: string,
  timeoutMs: number
): Error {
  if (isCodedDbClientError(error)) return error;
  const seconds = Math.round(timeoutMs / 1000);
  if (error instanceof ConnectTimeout) return dbClientTimeout(seconds);
  const code = String((error as { code?: unknown } | null)?.code ?? "");
  const message = String(
    (error as { message?: unknown } | null)?.message ?? ""
  );
  if (AUTH_CODES.has(code)) return dbClientAuthFailed(user);
  if (TIMEOUT_CODES.has(code)) return dbClientTimeout(seconds);
  if (
    code === "HANDSHAKE_SSL_ERROR" ||
    /certificate|\bssl\b|\btls\b|handshake/i.test(message)
  ) {
    return dbClientTls();
  }
  const via = target.via;
  return via.kind === "tunnel"
    ? dbClientUnreachable(via.host, via.port)
    : dbClientUnreachable(via.container, via.port);
}
