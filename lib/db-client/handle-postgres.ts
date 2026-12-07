import postgres from "postgres";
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

// Postgres: postgres.js with its `socket(options, host, port)` option
// (scalars), one reserved connection; cancel is postgres.js' own
// CancelRequest, which opens one more socket the same way. Placeholders
// `$1…$n`. Each statement runs on the extended protocol through a cursor, so
// rows arrive in pages and the cursor is closed at the cap.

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

// Dates and times as the engine's own text: postgres.js would parse date,
// timestamp and timestamptz into a JS Date, which reads a naive timestamp
// in the process's time zone and drops the microseconds; the grid sends key
// values back, so they must stay exact. date, time, timetz, timestamp,
// timestamptz (their arrays parse element by element through these).
const ENGINE_TEXT_TYPES = {
  engineTextTemporal: {
    to: 1114,
    from: [1082, 1083, 1114, 1184, 1266],
    parse: (text: string) => text,
    serialize: (value: unknown) =>
      value instanceof Date ? value.toISOString() : String(value),
  },
};

export async function openPostgres(
  target: DbTarget,
  creds: DbCredentials,
  ssh: Client,
  timeoutMs: number
): Promise<EngineConnection> {
  const via = target.via;
  const main = watchMainSocket();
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
    types: ENGINE_TEXT_TYPES,
    // The first socket is the session's own; later ones carry cancel
    // requests.
    socket: async (_options: unknown, host: string, port: number) =>
      main.track(
        await openTargetSocket(
          ssh,
          via.kind === "tunnel" ? { kind: "tunnel", host, port } : via
        )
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
      // The extended protocol runs one statement: one result.
      moreResultSets: false,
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
    lost: main.lost,
    async close() {
      conn.release();
      await sql.end({ timeout: 5 });
    },
  };
}
