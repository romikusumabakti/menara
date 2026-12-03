import { ISSUE_KEY_SOURCE, parseIssueKey } from "@/lib/issue-key";

// A remark plugin: issue keys written in text ("see ACME-12") of a known
// project become links to
// /issues/key/<KEY>, which opens the issue a Menara or Jira key names. Text
// inside links stays as written; code and inline code are their own node
// types (not `text`), so they are never touched. One exception: a link whose
// text starts with an issue key but which points at a person's profile (the
// model reused an assignee's profileUrl) is re-pointed at the issue, or, for
// a key of no known project, unwrapped to its text.

type MdNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
};

// Not part of a longer word, path or key on either side.
const KEY_IN_TEXT = new RegExp(
  `(?<![A-Za-z0-9_\\-/])${ISSUE_KEY_SOURCE}(?![A-Za-z0-9_\\-])`,
  "g"
);

const SKIP = new Set(["link", "linkReference", "definition"]);

// The key at the start of a link's text: "BETA-15" or 'BETA-15 "Title"'.
const KEY_AT_START = new RegExp(`^${ISSUE_KEY_SOURCE}(?=\\s|$)`);
// A profile on this instance, absolute or relative, with or without a locale.
const PERSON_URL =
  /^(?:https?:\/\/[^/]+)?(?:\/[a-z]{2}(?:-[A-Za-z]+)?)?\/people\/[0-9a-f-]{36}\/?$/i;

const textOf = (node: MdNode): string =>
  node.type === "text"
    ? (node.value ?? "")
    : (node.children ?? []).map(textOf).join("");

/** A key link the model pointed at a person, fixed; null when it is fine. */
function mislinkedKey(
  node: MdNode,
  prefixes: ReadonlySet<string>
): MdNode[] | null {
  if (node.type !== "link" || !node.url || !PERSON_URL.test(node.url))
    return null;
  const match = KEY_AT_START.exec(textOf(node).trim());
  const key = match ? parseIssueKey(match[0]) : null;
  if (!key) return null;
  if (!prefixes.has(key.prefix)) return node.children ?? [];
  return [{ ...node, url: `/issues/key/${match?.[0]}` }];
}

function split(value: string, prefixes: ReadonlySet<string>): MdNode[] | null {
  const parts: MdNode[] = [];
  let last = 0;
  for (const match of value.matchAll(KEY_IN_TEXT)) {
    const key = parseIssueKey(match[0]);
    if (!key || !prefixes.has(key.prefix)) continue;
    const start = match.index ?? 0;
    if (start > last)
      parts.push({ type: "text", value: value.slice(last, start) });
    parts.push({
      type: "link",
      url: `/issues/key/${match[0]}`,
      children: [{ type: "text", value: match[0] }],
    });
    last = start + match[0].length;
  }
  if (parts.length === 0) return null;
  if (last < value.length)
    parts.push({ type: "text", value: value.slice(last) });
  return parts;
}

function walk(node: MdNode, prefixes: ReadonlySet<string>): void {
  if (!node.children || SKIP.has(node.type)) return;
  const next: MdNode[] = [];
  for (const child of node.children) {
    const replaced =
      child.type === "text" && child.value
        ? split(child.value, prefixes)
        : mislinkedKey(child, prefixes);
    if (replaced) next.push(...replaced);
    else {
      walk(child, prefixes);
      next.push(child);
    }
  }
  node.children = next;
}

/** Links only keys whose prefix is in `prefixes` (known project keys). */
export function remarkIssueKeys(options: { prefixes: ReadonlySet<string> }) {
  return (tree: MdNode) => walk(tree, options.prefixes);
}
