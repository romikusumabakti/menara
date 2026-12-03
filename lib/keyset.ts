import { type AnyColumn, type SQL, sql } from "drizzle-orm";

// Keyset ("seek") paging: instead of OFFSET, a page starts strictly after the
// last row of the previous one, compared on the sort keys plus a unique
// tiebreaker (usually `id`). The cursor carries that row's key values as text.

export type KeysetKey = {
  expr: SQL | AnyColumn;
  /** SQL type the cursor's text value is cast back to (enum type names allowed). */
  cast: "timestamp" | "timestamptz" | "text" | "int" | "uuid" | (string & {});
  /** NULLs sort after every value in both directions. */
  nullsLast?: boolean;
  /** For enum keys: the allowed values, checked when a cursor is decoded. */
  values?: readonly string[];
};

/** A cursor that is malformed or does not fit the keys; consumers answer 400 `invalid_cursor`. */
export class InvalidCursorError extends Error {
  constructor(message = "Invalid cursor") {
    super(message);
    this.name = "InvalidCursorError";
  }
}

const CAST_PATTERN = /^[a-z_][a-z0-9_]*$/i;

function castSql(cast: string): SQL {
  if (!CAST_PATTERN.test(cast)) {
    throw new Error(`Invalid keyset cast: ${cast}`);
  }
  return sql.raw(cast);
}

// Microsecond precision survives only as text: a JS Date truncates to ms and
// would skip or repeat rows that tie within the same millisecond. timestamptz
// is printed with its offset so the round trip does not depend on the session
// time zone.
function positionOf(key: KeysetKey): SQL {
  if (key.cast === "timestamp") {
    return sql`to_char(${key.expr}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`;
  }
  if (key.cast === "timestamptz") {
    return sql`to_char(${key.expr}, 'YYYY-MM-DD"T"HH24:MI:SS.USOF')`;
  }
  return sql`${key.expr}::text`;
}

/** The row's key values as `text[]`, ready for `encodeCursor`. */
export function keysetPosition(keys: KeysetKey[]): SQL<string[]> {
  return sql`array[${sql.join(keys.map(positionOf), sql`, `)}]::text[]` as SQL<
    string[]
  >;
}

function bound(key: KeysetKey, value: string): SQL {
  return sql`${value}::${castSql(key.cast)}`;
}

/** `ORDER BY` terms matching `keysetAfter`'s ordering. */
export function keysetOrderBy(keys: KeysetKey[], dir: "asc" | "desc"): SQL[] {
  return keys.map((key) => {
    const direction = dir === "asc" ? sql`asc` : sql`desc`;
    const nulls = key.nullsLast ? sql` nulls last` : sql``;
    return sql`${key.expr} ${direction}${nulls}`;
  });
}

/**
 * "Strictly after this position" as an OR-chain:
 * `k1 > v1 OR (k1 = v1 AND k2 > v2) OR …` (`<` for desc). For a `nullsLast`
 * key a NULL position is after every non-null value in both directions.
 */
export function keysetAfter(
  keys: KeysetKey[],
  dir: "asc" | "desc",
  values: (string | null)[]
): SQL {
  if (values.length !== keys.length) {
    throw new Error("Keyset cursor arity does not match the keys");
  }
  const branches: SQL[] = [];
  keys.forEach((key, i) => {
    const value = values[i] ?? null;
    // Nothing sorts after NULL (nullsLast key), and other keys are NOT NULL.
    if (value === null) return;
    const cmp = dir === "asc" ? sql`>` : sql`<`;
    const after = key.nullsLast
      ? sql`(${key.expr} ${cmp} ${bound(key, value)} or ${key.expr} is null)`
      : sql`${key.expr} ${cmp} ${bound(key, value)}`;
    const equal = keys.slice(0, i).map((prev, j) => {
      const pv = values[j] ?? null;
      return pv === null
        ? sql`${prev.expr} is null`
        : sql`${prev.expr} = ${bound(prev, pv)}`;
    });
    branches.push(sql`(${sql.join([...equal, after], sql` and `)})`);
  });
  if (branches.length === 0) return sql`false`;
  return sql`(${sql.join(branches, sql` or `)})`;
}

export function encodeCursor(values: (string | null)[]): string {
  return Buffer.from(JSON.stringify(values), "utf8").toString("base64url");
}

/** Null when the cursor is not a JSON array of `arity` strings/nulls. */
export function decodeCursor(
  cursor: string,
  arity: number
): (string | null)[] | null {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8")
    );
    if (
      Array.isArray(parsed) &&
      parsed.length === arity &&
      parsed.every((v) => v === null || typeof v === "string")
    ) {
      return parsed as (string | null)[];
    }
  } catch {
    // fall through
  }
  return null;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}(?<offset>[+-]\d{2}(?::\d{2})?)?$/;

function validTimestamp(value: string, withOffset: boolean): boolean {
  const m = TIMESTAMP_RE.exec(value);
  if (!m || Boolean(m.groups?.offset) !== withOffset) return false;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === mo - 1 &&
    date.getUTCDate() === d &&
    h < 24 &&
    mi < 60 &&
    s < 60
  );
}

function validValue(key: KeysetKey, value: string): boolean {
  switch (key.cast) {
    case "uuid":
      return UUID_RE.test(value);
    case "timestamp":
      return validTimestamp(value, false);
    case "timestamptz":
      return validTimestamp(value, true);
    case "int":
      return (
        /^-?\d{1,10}$/.test(value) &&
        Math.abs(Number(value)) <= 2_147_483_648 &&
        Number(value) <= 2_147_483_647
      );
    case "text":
      return true;
    default:
      return key.values ? key.values.includes(value) : value.length > 0;
  }
}

/**
 * Decodes a cursor and checks every member against its key: shape and range
 * per cast, enum membership, and no null on a key that is not `nullsLast`.
 * Anything else would reach Postgres as a failing cast (a 500) or silently
 * drop a branch of the predicate.
 */
export function decodeKeysetCursor(
  cursor: string,
  keys: KeysetKey[]
): (string | null)[] {
  const values = decodeCursor(cursor, keys.length);
  if (!values) throw new InvalidCursorError();
  keys.forEach((key, i) => {
    const value = values[i] ?? null;
    if (value === null ? !key.nullsLast : !validValue(key, value)) {
      throw new InvalidCursorError();
    }
  });
  return values;
}
