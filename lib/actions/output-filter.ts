import type { AgentOutputFilter } from "@/lib/actions/types";
import { redactPii } from "@/lib/assistant/pii-filter";
import { redactSecretLines } from "@/lib/assistant/secret-filter";

// What an agent call's output passes before the agent reads it (spec Goal 1
// `secrets`, Goal 5b): the free-text fields the action declares — logs,
// file contents, texts people wrote — go through the same filters today's
// Assistant tools apply there, secret lines first (whole lines, key blocks),
// then personal identifiers. Everything else (ids, statuses, counts) comes
// back exactly as the core returned it. Pure; the input is never mutated.

type Filters = { secretLines: boolean; pii: boolean };

function filterText(text: string, filters: Filters): string {
  const secretsOut = filters.secretLines ? redactSecretLines(text).text : text;
  return filters.pii ? redactPii(secretsOut).text : secretsOut;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function walk(
  value: unknown,
  declared: AgentOutputFilter,
  active: Filters
): unknown {
  if (typeof value === "string") {
    return active.secretLines || active.pii ? filterText(value, active) : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => walk(item, declared, active));
  }
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      walk(item, declared, {
        // A declared key filters every string beneath it.
        secretLines:
          active.secretLines || (declared.secretLines?.includes(key) ?? false),
        pii: active.pii || (declared.pii?.includes(key) ?? false),
      }),
    ])
  );
}

/** The output with its declared free-text fields filtered; as is without any. */
export function filterAgentOutput(
  output: unknown,
  declared: AgentOutputFilter | undefined
): unknown {
  if (!declared?.secretLines?.length && !declared?.pii?.length) return output;
  return walk(output, declared, { secretLines: false, pii: false });
}
