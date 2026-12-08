import mysql from "mysql2";
import type { Client } from "ssh2";
import {
  type ColumnMeta,
  type DbCredentials,
  type EngineConnection,
  type Exec,
  Pager,
  watchMainSocket,
} from "@/lib/db-client/pager";
import { type DbTarget, openTargetSocket } from "@/lib/db-client/target";

// MySQL/MariaDB: mysql2 with the channel as its `stream`, `dateStrings`
// (DATETIME is not shifted into the app's time zone), BIGINT/DECIMAL as
// strings. Placeholders `?` (server-side prepared via execute). Cancel, and
// the stop at the row cap, is `KILL QUERY <thread>` sent from a second
// connection of the same login. Only the first result set is returned
// (`moreResultSets` tells of others, e.g. from a CALL).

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

export async function openMysql(
  target: DbTarget,
  creds: DbCredentials,
  ssh: Client,
  timeoutMs: number
): Promise<EngineConnection> {
  const main = watchMainSocket();
  const connect = async (own: boolean): Promise<MysqlConnection> => {
    const socket = await openTargetSocket(ssh, target.via);
    const stream = own ? main.track(socket) : socket;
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
      // MySQL 8's default caching_sha2_password needs the server's RSA key
      // for a login's first full authentication without TLS. The stream is
      // always the SSH channel (a tunnel, or the exec bridge to the
      // container's loopback), so nothing between Menara and the engine can
      // swap the key: the same reasoning as SQL Server's
      // trustServerCertificate.
      allowPublicKeyRetrieval: true,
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

  const connection = await connect(true);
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
    const killer = await connect(false);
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
    // Result sets seen so far (a CALL can return several); only the first
    // one's rows are read.
    let resultSets = 0;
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
        resultSets += 1;
        if (resultSets > 1) return;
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
          if (resultSets === 0 && typeof header.affectedRows === "number") {
            affected = (affected ?? 0) + header.affectedRows;
          }
          return;
        }
        if (resultSets > 1) return;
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
      rowsAffected: resultSets > 0 ? null : affected,
      truncated: pager.truncated,
      // After a truncation the KILL ended the statement (a CALL too): only
      // result sets sent before it count.
      moreResultSets: resultSets > 1,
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
    lost: main.lost,
    async close() {
      await end(connection);
    },
  };
}
