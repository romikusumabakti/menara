import { ISSUE_KEY_SOURCE, parseIssueKey } from "@/lib/issue-key";

// A remark plugin: issue keys written in text ("see ACME-12") of a known
// project become links to
// /issues/key/<KEY>, which opens the issue a Menara or Jira key names. Text
// inside links stays as written; code and inline code are their own node
// types (not `text`), so they are never touched.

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
        : null;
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
