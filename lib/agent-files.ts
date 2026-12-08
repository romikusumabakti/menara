import {
  isWithheldPath,
  redactSecretLines,
} from "@/lib/assistant/secret-filter";

// What an agent may take out of a server's or a storage's files (batch 12b),
// on top of the explorer's own rules: the Assistant's secret filter
// (lib/assistant/secret-filter). A path the filter withholds (.env, private
// keys, dumps, a secrets/ or .git/ folder) is never read, written, deleted,
// renamed, moved, copied or compressed (refused by the actions' input check,
// before any approval, and again by the explorer cores); a text
// read is capped tighter than the editor's (no binary, as the editor) and
// every line that holds a credential is replaced.

/** The largest text file an agent reads (the editor's cap is 512 KiB). */
export const AGENT_MAX_TEXT_BYTES = 128 * 1024;

/**
 * Whether the path is one an agent never reads, moves or writes (the secret
 * filter's path rules): the path itself, or, read as a folder, what it
 * holds (`.git/`, `node_modules`, whose own names the rules match only as a
 * parent folder).
 */
export function isAgentWithheldPath(path: string): boolean {
  const folder = path.replace(/\/+$/, "");
  return isWithheldPath(path) || isWithheldPath(`${folder}/x`);
}

/** The refusal message of a withheld path (an input check's). */
export const AGENT_WITHHELD_MESSAGE =
  "Agents may not read, write or move this path: it may hold credentials.";

/** A file's text as an agent receives it: credential lines replaced. */
export function agentFileText(content: string): {
  content: string;
  redacted: number;
} {
  const { text, redacted } = redactSecretLines(content);
  return { content: text, redacted };
}
