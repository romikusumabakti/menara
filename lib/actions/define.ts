import type { z } from "zod";
import type { ActionDefinition } from "@/lib/actions/types";

// Defines one action: returns it unchanged (typed), after checking what the
// type cannot: the id format, the tool-name format, and a reason for any
// channel restriction (spec Goal 2: nothing exists in one channel silently).

const ACTION_ID = /^[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*$/;
const TOOL_NAME = /^[a-z][a-z0-9_]*$/;

export function defineAction<I extends z.ZodType, O>(
  def: ActionDefinition<I, O>
): ActionDefinition<I, O> {
  if (!ACTION_ID.test(def.id)) {
    throw new Error(
      `Malformed action id "${def.id}": expected area.verb in camelCase`
    );
  }
  for (const name of [
    ...(def.mcpName ? [def.mcpName] : []),
    ...(def.aliases ?? []),
  ]) {
    if (!TOOL_NAME.test(name)) {
      throw new Error(
        `Malformed tool name "${name}" on action ${def.id}: expected snake_case`
      );
    }
  }
  if (def.channels && !def.channelReason) {
    throw new Error(
      `Action ${def.id} restricts its channels without a channelReason`
    );
  }
  // A write-only field is a top-level input key, or a path into one
  // (`variables[].value`), masked by name.
  const shape = (def.input as { shape?: Record<string, unknown> }).shape;
  for (const field of def.writeOnlyInputs ?? []) {
    const key = field.split(".")[0]?.replace(/\[\]$/, "") ?? "";
    if (!shape || !(key in shape)) {
      throw new Error(
        `Action ${def.id} declares write-only input "${field}" its input lacks`
      );
    }
  }
  return def;
}
