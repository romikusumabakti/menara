// SQL Server dates and times as the engine prints them (CONVERT style 121
// with the column's scale), from what tedious returns with `useUTC: true`:
// a Date whose UTC fields hold the stored wall clock (for datetimeoffset,
// the instant in UTC; tedious drops the stored offset) and, for time,
// datetime2 and datetimeoffset, `nanosecondsDelta` with the digits past
// the millisecond (in seconds). The grid sends key values back as this
// text; SQL Server converts it to the column's type exactly.

export const MSSQL_TEMPORAL_TYPES = new Set([
  "date",
  "time",
  "datetime",
  "datetime2",
  "datetimeoffset",
  "smalldatetime",
]);

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

function datePart(d: Date): string {
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function clock(d: Date): string {
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** The fraction of a second in 100 ns units (7 digits), cut to `scale`. */
function fraction(d: Date, scale: number): string {
  if (scale <= 0) return "";
  const delta = (d as Date & { nanosecondsDelta?: number }).nanosecondsDelta;
  const units =
    d.getUTCMilliseconds() * 10_000 + Math.round((delta ?? 0) * 1e7);
  return `.${pad(units, 7).slice(0, Math.min(scale, 7))}`;
}

/** The engine's text of a SQL Server temporal value, or the value as it is. */
export function mssqlTemporalText(
  type: string,
  scale: number | undefined,
  value: unknown
): unknown {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return value;
  const s = scale ?? 7;
  switch (type) {
    case "date":
      return datePart(value);
    case "time":
      return `${clock(value)}${fraction(value, s)}`;
    case "datetime":
      return `${datePart(value)} ${clock(value)}${fraction(value, 3)}`;
    case "smalldatetime":
      return `${datePart(value)} ${clock(value)}`;
    case "datetime2":
      return `${datePart(value)} ${clock(value)}${fraction(value, s)}`;
    case "datetimeoffset":
      return `${datePart(value)} ${clock(value)}${fraction(value, s)} +00:00`;
    default:
      return value;
  }
}
