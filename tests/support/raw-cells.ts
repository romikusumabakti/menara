import type { DbHandle } from "@/lib/db-client/handle";

// What a DB client handle's driver handed over, before the cores cut it:
// the largest raw cell (characters for text, bytes for binary) and the
// largest batch of rows a stream page held. Wrap a real handle with
// spyRawCells in a vi.mock of @/lib/db-client/handle (the scratch suites).

export type RawCells = { maxCell: number; maxBatch: number };

export function rawCellSize(value: unknown): number {
  if (value instanceof Uint8Array) return value.byteLength;
  if (typeof value === "string") return value.length;
  if (value !== null && typeof value === "object") {
    return JSON.stringify(value)?.length ?? 0;
  }
  return 0;
}

function note(seen: RawCells, rows: unknown[][]): void {
  seen.maxBatch = Math.max(seen.maxBatch, rows.length);
  for (const row of rows) {
    for (const value of row) {
      seen.maxCell = Math.max(seen.maxCell, rawCellSize(value));
    }
  }
}

export function spyRawCells(handle: DbHandle, seen: RawCells): DbHandle {
  const run = handle.run;
  const stream = handle.stream;
  handle.run = async (sql, params, opts) => {
    const result = await run(sql, params, opts);
    // A run's rows arrive at once; only their cells are noted.
    for (const row of result.rows) {
      for (const value of row) {
        seen.maxCell = Math.max(seen.maxCell, rawCellSize(value));
      }
    }
    return result;
  };
  handle.stream = (sql, onRows, opts) =>
    stream(
      sql,
      (rows, columns) => {
        note(seen, rows);
        onRows(rows, columns);
      },
      opts
    );
  return handle;
}
