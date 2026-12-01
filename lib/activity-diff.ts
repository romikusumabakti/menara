// Builds the `data` for an "updated" activity row from a before/after pair.
// Only keys present in `after` and different from `before` count as changed.
// Values are shown only for `show` keys; `secret` keys never expose a value,
// they just flag `<field>Changed: "true"`.

const MAX_VALUE_LENGTH = 200;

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
    (key) => key in before && !Object.is(before[key], after[key])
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
