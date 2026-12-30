import type { AssistantPart } from "@/lib/assistant/turn-parts";

/**
 * How the tools that only read are named. The registry's risk of an action
 * (lib/actions) is not sent to the client, so its name decides; any other name
 * counts as one that can change data. That is the safe side: a read named
 * otherwise only costs a refresh, and the tests hold every action that writes
 * against this.
 */
const READS =
  /^(?:compare|fetch|find|get|is|list|preview|propose|query|read|recent|search|suggest|verify)_/;

/**
 * Whether an answer ran a tool that can change data, by its parts: a call that
 * ended, with an error too, since it may have failed halfway. One that waits
 * for its approval, or was denied it, never ran; an approved one is part of
 * the answer that continues.
 */
export function mayHaveChangedData(
  parts: readonly AssistantPart[] | null
): boolean {
  return (parts ?? []).some(
    (part) =>
      part.type === "dynamic-tool" &&
      (part.state === "output-available" || part.state === "output-error") &&
      !READS.test(part.toolName)
  );
}
