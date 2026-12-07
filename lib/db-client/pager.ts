// Shared pieces of the per-engine handles (handle-postgres.ts,
// handle-mssql.ts, handle-mysql.ts): the column shape, what an engine
// connection offers the public handle (handle.ts), and the pager that cuts a
// statement's rows into pages and stops at the row cap.

export type ColumnMeta = {
  name: string;
  type: string;
  nullable?: boolean;
  table?: string;
};

export type ExecOptions = {
  pageSize: number;
  maxRows: number;
  onRows: (rows: unknown[][], columns: ColumnMeta[]) => void;
  // Columns are needed complete before the first page (stream).
  describeFirst?: boolean;
};

export type ExecResult = {
  // The statement's FIRST result set only.
  columns: ColumnMeta[];
  rowCount: number;
  rowsAffected: number | null;
  truncated: boolean;
  // The statement produced result sets after the first (not returned).
  moreResultSets: boolean;
};

export type Exec = (
  sql: string,
  params: unknown[],
  opts: ExecOptions
) => Promise<ExecResult>;

export type EngineConnection = {
  exec: Exec;
  cancel(): Promise<void>;
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  inTransaction(): boolean;
  // The session's own socket closed (the database or the SSH link ended
  // it): the connection, its transaction and session state are gone.
  lost(): boolean;
  close(): Promise<void>;
};

/**
 * Collects rows into pages of `pageSize`, handing each to `onRows`, up to
 * `maxRows`. `push` returns false once a row past the cap arrived.
 */
export class Pager {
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

/** Marks the connection lost when its first (own) socket closes. */
export function watchMainSocket(): {
  track<T extends { once(event: "close", cb: () => void): unknown }>(
    socket: T
  ): T;
  lost(): boolean;
} {
  let watched = false;
  let lost = false;
  return {
    track(socket) {
      if (!watched) {
        watched = true;
        socket.once("close", () => {
          lost = true;
        });
      }
      return socket;
    },
    lost: () => lost,
  };
}

export type DbCredentials = { user: string; password: string };
