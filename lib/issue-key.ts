// An issue key as people write it: a project key (Menara's or Jira's, at least
// two characters, starting with a letter), a dash and a positive number.

/** The key as a regex source, without anchors or flags. */
export const ISSUE_KEY_SOURCE = "[A-Z][A-Z0-9]+-[1-9][0-9]*";

const EXACT = new RegExp(`^${ISSUE_KEY_SOURCE}$`);

export type ParsedIssueKey = { prefix: string; number: number; key: string };

/** `raw` trimmed and upper-cased, split into prefix and number; null if not a key. */
export function parseIssueKey(raw: string): ParsedIssueKey | null {
  const key = raw.trim().toUpperCase();
  if (!EXACT.test(key)) return null;
  const dash = key.lastIndexOf("-");
  return {
    prefix: key.slice(0, dash),
    number: Number(key.slice(dash + 1)),
    key,
  };
}
