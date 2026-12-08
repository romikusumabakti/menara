import { createHmac } from "node:crypto";
import { derivedKey } from "@/lib/secrets";

// The hash an approval binds to (spec Goal 3): HMAC-SHA256 hex over the
// action id and a canonical JSON of the zod-parsed input, so the same call
// matches its approval whatever order an agent wrote the keys in. The input
// holds write-only secrets (passwords, tokens, variable values), so the MAC
// is keyed (a key derived from SECRETS_KEY, its own HKDF label): a database
// or backup reader without the secrets key cannot test guesses against the
// stored hash (Ruling 28). Object keys are
// sorted (an own `__proto__` key included), keys holding `undefined`
// dropped (as JSON does), arrays keep their order, dates become their ISO
// instant (their JSON form). Anything JSON would lose or misrender (Map,
// Set, class instances, bigint, functions, symbols) is refused: a parsed
// input never holds one, and two different inputs must never share a hash.

function refuse(what: string): never {
  throw new TypeError(`Cannot hash an action input holding ${what}`);
}

function canonical(value: unknown): unknown {
  if (value instanceof Date) return value.toJSON();
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      refuse(`a ${proto?.constructor?.name ?? "non-plain"} object`);
    }
    // Entries, not assignment: `sorted.__proto__ = …` would set the
    // prototype and drop the key.
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .flatMap((key) => {
          const item = (value as Record<string, unknown>)[key];
          return item === undefined ? [] : [[key, canonical(item)]];
        })
    );
  }
  if (
    typeof value === "bigint" ||
    typeof value === "function" ||
    typeof value === "symbol"
  ) {
    refuse(`a ${typeof value}`);
  }
  return value;
}

/** The HKDF label of the input hash's key: never reused for another purpose. */
const INPUT_HASH_INFO = "agent-approval-input-hash-v1";

export function canonicalInputHash(actionId: string, input: unknown): string {
  return createHmac("sha256", derivedKey(INPUT_HASH_INFO))
    .update(JSON.stringify([actionId, canonical(input) ?? null]))
    .digest("hex");
}
