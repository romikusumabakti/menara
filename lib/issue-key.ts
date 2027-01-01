// An issue key as people write it: a project key (Menara's or Jira's, at least
// two characters, starting with a letter), a dash and a positive number.

/** The key as a regex source, without anchors or flags. */
export const ISSUE_KEY_SOURCE = "[A-Z][A-Z0-9]+-[1-9][0-9]*";

/** One in running text: not part of a longer word, path or key. */
export const ISSUE_KEY_IN_TEXT = `(?<![A-Za-z0-9_\\-/])${ISSUE_KEY_SOURCE}(?![A-Za-z0-9_\\-])`;

const EXACT = new RegExp(`^${ISSUE_KEY_SOURCE}$`);

// issues.number is a Postgres integer: a larger number names no issue.
const MAX_ISSUE_NUMBER = 2_147_483_647;

export type ParsedIssueKey = { prefix: string; number: number; key: string };

/** `raw` trimmed and upper-cased, split into prefix and number; null if not a key. */
export function parseIssueKey(raw: string): ParsedIssueKey | null {
  const key = raw.trim().toUpperCase();
  if (!EXACT.test(key)) return null;
  const dash = key.lastIndexOf("-");
  const number = Number(key.slice(dash + 1));
  if (number > MAX_ISSUE_NUMBER) return null;
  return { prefix: key.slice(0, dash), number, key };
}

/**
 * The one key to show for an issue: its Jira key when it mirrors a Jira issue,
 * otherwise Menara's own `<project key>-<number>`.
 */
export function issueKey(issue: {
  projectKey: string;
  number: number;
  jiraKey?: string | null;
}): string {
  return issue.jiraKey ?? `${issue.projectKey}-${issue.number}`;
}
