import {
  isWithheldPath,
  redactSecretLines,
} from "@/lib/assistant/secret-filter";

// What an agent may take out of a server's or a storage's files (batch 12b),
// on top of the explorer's own rules: the Assistant's secret filter
// (lib/assistant/secret-filter). A path the filter withholds (.env, private
// keys, dumps, a secrets/ or .git/ folder) is never read, nor renamed, moved,
// copied or compressed into a name the filter would let through; a text
// read is capped tighter than the editor's (no binary, as the editor) and
// every line that holds a credential is replaced.

/** The largest text file an agent reads (the editor's cap is 512 KiB). */
export const AGENT_MAX_TEXT_BYTES = 128 * 1024;

/** Whether the path is one an agent never reads (the secret filter's path rules). */
export function isAgentWithheldPath(path: string): boolean {
  return isWithheldPath(path);
}

/** A file's text as an agent receives it: credential lines replaced. */
export function agentFileText(content: string): {
  content: string;
  redacted: number;
} {
  const { text, redacted } = redactSecretLines(content);
  return { content: text, redacted };
}
