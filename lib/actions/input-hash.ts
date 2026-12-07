import { createHash } from "node:crypto";

// The hash an approval binds to (spec Goal 3): sha256 hex over the action id
// and a canonical JSON of the zod-parsed input, so the same call matches its
// approval whatever order an agent wrote the keys in. Object keys are
// sorted, keys holding `undefined` dropped (as JSON does), arrays keep
// their order, dates become their ISO instant (their JSON form).

function canonical(value: unknown): unknown {
  if (value instanceof Date) return value.toJSON();
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) sorted[key] = canonical(item);
    }
    return sorted;
  }
  return value;
}

export function canonicalInputHash(actionId: string, input: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify([actionId, canonical(input) ?? null]))
    .digest("hex");
}
