import mssql from "mssql";
import type { Client } from "ssh2";
import { dbClientConnectionLost } from "@/lib/db-client/errors";
import {
  type ColumnMeta,
  type DbCredentials,
  type EngineConnection,
  type Exec,
  Pager,
  watchMainSocket,
} from "@/lib/db-client/pager";
import { type DbTarget, openTargetSocket } from "@/lib/db-client/target";
import {
  MSSQL_TEMPORAL_TYPES,
  mssqlTemporalText,
} from "@/lib/db-client/temporal";

// SQL Server: mssql (tedious) with the `connector` option and the socket
// shim, one pooled connection kept open for the session. Statements without
// parameters run as a batch (sp_executesql rejects an unbalanced BEGIN TRAN
// and friends), parameterized ones as sp_executesql with `@p1…@pn`; held
// transactions are mssql Transactions on that connection. Cancel, and the
// stop at the row cap, is tedious' in-band ATTENTION, which ends the whole
// batch: statements after a truncated one in the same batch do not run.
// Only the first result set is returned (`moreResultSets` tells of others).
//
// mssql's connect() opens a probe connection to check the login and destroys
// it; the pool's own connection opens on first use. So the session's socket
// is the first one the connector opens after connect(). Once it closed, the
// pool is closed and the connector refuses to open another: mssql would
// otherwise replace the dead connection silently (a fresh session without the
// transaction or temp tables, and another channel on the SSH connection).

type MssqlColumn = {
  name: string;
  nullable?: boolean;
  scale?: number;
  type?: { declaration?: string; name?: string };
};

export async function openMssql(
  target: DbTarget,
  creds: DbCredentials,
  ssh: Client,
  timeoutMs: number,
  // 0: a statement runs until it ends or is cancelled.
  opts: { requestTimeoutMs?: number } = {}
): Promise<EngineConnection> {
  const via = target.via;
  const main = watchMainSocket();
  let probing = true;
  let sessionOpened = false;
  const connector = async () => {
    if (probing) return openTargetSocket(ssh, via);
    if (sessionOpened) throw dbClientConnectionLost();
    const socket = main.track(await openTargetSocket(ssh, via));
    sessionOpened = true;
    socket.once("close", () => {
      pool.close().catch(() => {});
    });
    return socket;
  };
  const pool = new mssql.ConnectionPool({
    // With a connector the address is only the TLS server name.
    server: via.kind === "tunnel" ? via.host : "localhost",
    port: via.port,
    user: creds.user,
    password: creds.password,
    database: target.database,
    connectionTimeout: timeoutMs,
    requestTimeout: opts.requestTimeoutMs ?? 0,
    // Check a pooled connection by its socket, not with a SELECT 1 per
    // acquire (an extra round trip over SSH per statement); a dead session
    // socket is caught by the close watch below anyway.
    validateConnection: "socket",
    // One connection for the session's whole life (temp tables, SET
    // options, the held transaction).
    pool: { max: 1, min: 1, idleTimeoutMillis: 2_147_483_647 },
    options: {
      encrypt: true,
      trustServerCertificate: target.tls?.trustServerCertificate ?? true,
      // Naive dates and times in the Date's UTC fields, whatever the
      // process's time zone (lib/db-client/temporal makes them text).
      useUTC: true,
      connector,
    },
  } as unknown as mssql.config);
  try {
    await pool.connect();
  } catch (error) {
    await pool.close().catch(() => {});
    throw error;
  }
  probing = false;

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
      // Per column: the temporal type and scale to print as engine text.
      let temporal: ([string, number | undefined] | null)[] = [];
      // Result sets seen so far; only the first one's rows are read.
      let recordsets = 0;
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
        recordsets += 1;
        if (recordsets > 1) return;
        temporal = cols.map((c) => {
          const type = c.type?.declaration ?? c.type?.name ?? "";
          return MSSQL_TEMPORAL_TYPES.has(type) ? [type, c.scale] : null;
        });
        columns = cols.map((c) => ({
          name: c.name,
          type: c.type?.declaration ?? c.type?.name ?? "unknown",
          ...(c.nullable === undefined ? {} : { nullable: c.nullable }),
        }));
      });
      request.on("row", (row: unknown[]) => {
        if (truncating || recordsets > 1) return;
        const cells = temporal.some(Boolean)
          ? row.map((value, i) => {
              const t = temporal[i];
              return t ? mssqlTemporalText(t[0], t[1], value) : value;
            })
          : row;
        if (!pager.push(cells)) {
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
          rowsAffected: recordsets > 0 ? null : sawAffected ? affected : null,
          truncated: pager.truncated,
          // After a truncation the attention ended the batch: only result
          // sets the server sent before it count.
          moreResultSets: recordsets > 1,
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
    lost: main.lost,
    async close() {
      await pool.close();
    },
  };
}
