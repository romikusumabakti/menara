import { listActions } from "@/lib/actions/registry";
import { decryptSecret, encryptSecret } from "@/lib/secrets";
import { assistantToolName } from "./action-tools";
import type { PendingTurn } from "./turn-approvals";

// The write-only inputs of the Assistant's action tools (a database
// password, the mock-time API key, a storage secret key: the action's
// `writeOnlyInputs`). The tool-call audit and the saved chat parts hold
// them masked; an answer awaiting approval keeps them encrypted under the
// instance's secrets key (its continuation replays the exact call, whose
// input hash the approval is bound to) and decrypts them when it continues.
// The same holds for an action's displayed text inputs (`inputDisplay`: a
// command, a file's content), which the audit and the parts hold filtered.

/** What the audit and the chat parts hold in place of a write-only value. */
export const WRITE_ONLY_MASK = "[write-only]";

/**
 * The write-only input fields of the action the Assistant offers as `tool`:
 * top-level keys or paths into one (`variables[].value`).
 */
export function writeOnlyInputsOf(tool: string): readonly string[] {
  const def = listActions().find(
    (action) =>
      action.writeOnlyInputs !== undefined && assistantToolName(action) === tool
  );
  return def?.writeOnlyInputs ?? [];
}

/** The displayed text inputs (and their filters) of `tool`'s action. */
function inputDisplayOf(
  tool: string
): Readonly<Record<string, (value: string) => string>> {
  const def = listActions().find(
    (action) =>
      action.inputDisplay !== undefined && assistantToolName(action) === tool
  );
  return def?.inputDisplay ?? {};
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `input` with each write-only field `tool` sets passed through `map`, and
 * (`sealed`) each displayed text field too.
 */
function mapWriteOnly(
  tool: string,
  input: unknown,
  map: (value: string) => string,
  sealed = false
): unknown {
  const fields = [
    ...writeOnlyInputsOf(tool),
    ...(sealed ? Object.keys(inputDisplayOf(tool)) : []),
  ];
  if (fields.length === 0 || !isRecord(input)) return input;
  let out: unknown = input;
  for (const field of fields) out = mapPath(out, pathOf(field), map);
  return out;
}

/**
 * A write-only field's path: `variables[].value` is
 * `["variables", "[]", "value"]` (`[]` maps an array's items).
 */
function pathOf(field: string): string[] {
  return field
    .split(".")
    .flatMap((segment) =>
      segment.endsWith("[]") ? [segment.slice(0, -2), "[]"] : [segment]
    );
}

/** `value` with `map` applied to the non-empty strings at `path`. */
function mapPath(
  value: unknown,
  path: readonly string[],
  map: (value: string) => string
): unknown {
  const [head, ...rest] = path;
  if (head === undefined) {
    return typeof value === "string" && value !== "" ? map(value) : value;
  }
  if (head === "[]") {
    return Array.isArray(value)
      ? value.map((item) => mapPath(item, rest, map))
      : value;
  }
  if (!isRecord(value) || !(head in value)) return value;
  return { ...value, [head]: mapPath(value[head], rest, map) };
}

/**
 * A tool call's input as the audit and the chat parts hold it: write-only
 * values masked, displayed text inputs through their filter.
 */
export function maskWriteOnly(tool: string, input: unknown): unknown {
  const masked = mapWriteOnly(tool, input, () => WRITE_ONLY_MASK);
  const display = inputDisplayOf(tool);
  if (!isRecord(masked) || Object.keys(display).length === 0) return masked;
  const out = { ...masked };
  for (const [field, filter] of Object.entries(display)) {
    const value = out[field];
    if (typeof value === "string") out[field] = filter(value);
  }
  return out;
}

/** The pending turn's tool calls with `map` applied to write-only values. */
function mapPendingTurn(
  turn: PendingTurn,
  map: (value: string) => string
): PendingTurn {
  return {
    ...turn,
    messages: turn.messages.map((message) => {
      if (message.role !== "assistant" || typeof message.content === "string") {
        return message;
      }
      return {
        ...message,
        content: message.content.map((part) =>
          part.type === "tool-call"
            ? {
                ...part,
                input: mapWriteOnly(part.toolName, part.input, map, true),
              }
            : part
        ),
      };
    }),
    approvals: turn.approvals.map((approval) => ({
      ...approval,
      input: mapWriteOnly(approval.toolName, approval.input, map, true),
    })),
  };
}

/** The turn as stored while it awaits approval: write-only values encrypted. */
export function sealPendingTurn(turn: PendingTurn): PendingTurn {
  return mapPendingTurn(turn, encryptSecret);
}

/** A stored pending turn with its write-only values decrypted again. */
export function unsealPendingTurn(turn: PendingTurn): PendingTurn {
  return mapPendingTurn(turn, decryptSecret);
}
