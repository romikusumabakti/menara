// Builds the `data` for an "updated" activity row from a before/after pair.
// Only keys in `after` (with a value other than undefined) that differ from
// `before` count as changed; a key missing from `before` counts as null, and
// null equals undefined. Comparison is by primitive value (strings, numbers,
// booleans): pass names/ids, not Dates, arrays or JSON objects.
// Values are shown only for `show` keys; `secret` keys never expose a value,
// they just flag `<field>Changed: "true"`.

const MAX_VALUE_LENGTH = 200;

const same = (a: unknown, b: unknown) => Object.is(a ?? null, b ?? null);

function display(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = String(value);
  return text.length > MAX_VALUE_LENGTH
    ? `${text.slice(0, MAX_VALUE_LENGTH)}…`
    : text;
}

export function changedFields<T extends Record<string, unknown>>(
  before: T,
  after: Partial<T>,
  opts: { show: (keyof T)[]; secret: (keyof T)[] }
): Record<string, string> {
  const changed = Object.keys(after).filter(
    (key) => after[key] !== undefined && !same(before[key], after[key])
  );
  if (changed.length === 0) return {};
  const out: Record<string, string> = { changed: changed.join(",") };
  for (const key of changed) {
    if ((opts.show as string[]).includes(key)) {
      out[`${key}From`] = display(before[key]);
      out[`${key}To`] = display(after[key]);
    } else if ((opts.secret as string[]).includes(key)) {
      out[`${key}Changed`] = "true";
    }
  }
  return out;
}
