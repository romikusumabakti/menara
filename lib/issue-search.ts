/**
 * The issue search in the browser, for lists held whole on the client (the
 * project board). It matches what the server's `q` matches in
 * `listAllIssuesFor` — title, description, the key as one string (`ACME-42`)
 * and the Jira key, case-insensitively — so the board and the table agree on
 * the same search.
 */
export function matchesIssueSearch(
  issue: {
    number: number;
    title: string;
    description?: string | null;
    jiraKey?: string | null;
  },
  q: string,
  projectKey: string
): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return [
    issue.title,
    issue.description,
    `${projectKey}-${issue.number}`,
    issue.jiraKey,
  ].some((field) => field?.toLowerCase().includes(needle) ?? false);
}
