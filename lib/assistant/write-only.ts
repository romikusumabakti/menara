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

/** What the audit and the chat parts hold in place of a write-only value. */
export const WRITE_ONLY_MASK = "[write-only]";

/** The write-only input fields of the action the Assistant offers as `tool`. */
export function writeOnlyInputsOf(tool: string): readonly string[] {
  const def = listActions().find(
    (action) =>
      action.writeOnlyInputs !== undefined && assistantToolName(action) === tool
  );
  return def?.writeOnlyInputs ?? [];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `input` with each write-only field `tool` sets passed through `map`. */
function mapWriteOnly(
  tool: string,
  input: unknown,
  map: (value: string) => string
): unknown {
  const fields = writeOnlyInputsOf(tool);
  if (fields.length === 0 || !isRecord(input)) return input;
  const out = { ...input };
  for (const field of fields) {
    const value = out[field];
    if (typeof value === "string" && value !== "") out[field] = map(value);
  }
  return out;
}

/** A tool call's input with its write-only values masked (audit, parts). */
export function maskWriteOnly(tool: string, input: unknown): unknown {
  return mapWriteOnly(tool, input, () => WRITE_ONLY_MASK);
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
            ? { ...part, input: mapWriteOnly(part.toolName, part.input, map) }
            : part
        ),
      };
    }),
    approvals: turn.approvals.map((approval) => ({
      ...approval,
      input: mapWriteOnly(approval.toolName, approval.input, map),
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
