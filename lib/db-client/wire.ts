// Result cells as the DB client's routes send them (server/routes/db-client):
// JSON-safe and unambiguous. Pure and client-safe, so the SQL and Data tabs
// read the same shape.
//
// - binary (bytea, varbinary, BLOB) → `{ bytes: "<hex>" }` (a string cell
//   is always text);
// - bigint, NaN and ±Infinity → their text (JSON has no such numbers);
// - dates and times already arrive as the engine's text (postgres.js
//   parsers, tedious via lib/db-client/temporal, mysql2 dateStrings); a
//   Date that still gets here → ISO 8601 text;
// - anything structured was already made JSON text by the cores.

export type WireCell = string | number | boolean | null | { bytes: string };

function hex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function toWireCell(value: unknown): WireCell {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return { bytes: hex(value) };
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function toWireRows(rows: unknown[][]): WireCell[][] {
  return rows.map((row) => row.map(toWireCell));
}

/** Whether a wire cell is binary (shown as hex). */
export function isBytesCell(cell: WireCell): cell is { bytes: string } {
  return typeof cell === "object" && cell !== null && "bytes" in cell;
}
