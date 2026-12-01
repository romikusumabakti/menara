import { ISSUE_KEY_SOURCE } from "@/lib/issue-key";

// A remark plugin: issue keys written in text ("see ACME-12") become links to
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

function split(value: string): MdNode[] | null {
  const parts: MdNode[] = [];
  let last = 0;
  for (const match of value.matchAll(KEY_IN_TEXT)) {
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

function walk(node: MdNode): void {
  if (!node.children || SKIP.has(node.type)) return;
  const next: MdNode[] = [];
  for (const child of node.children) {
    const replaced =
      child.type === "text" && child.value ? split(child.value) : null;
    if (replaced) next.push(...replaced);
    else {
      walk(child);
      next.push(child);
    }
  }
  node.children = next;
}

export function remarkIssueKeys() {
  return (tree: MdNode) => walk(tree);
}
