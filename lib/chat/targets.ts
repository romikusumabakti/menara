import { ISSUE_KEY_IN_TEXT, parseIssueKey } from "@/lib/issue-key";
import { classifyLink } from "@/lib/markdown-links";

/**
 * Something of Menara that a message links to. `key` is an issue key as
 * people write it, Menara's or Jira's, upper-cased: whether an issue has it,
 * and whether the reader may see that, is not known here.
 */
export type ChatTarget =
  { kind: "issue"; key: string } | { kind: "run"; runId: string };

const ISSUE_PATH = /^\/([a-z][a-z0-9]+)\/issues\/([0-9]+)\/?$/i;
const ISSUE_KEY_PATH = /^\/issues\/key\/([^/]+)\/?$/;
const RUN_PATH =
  /^\/[a-z0-9]+\/[a-z0-9-]+\/history\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i;

const issueOf = (raw: string): ChatTarget | null => {
  const key = parseIssueKey(raw)?.key;
  return key ? { kind: "issue", key } : null;
};

/** What a link leads to; `origin` is this instance's own. */
function targetOfLink(href: string, origin: string): ChatTarget | null {
  const link = classifyLink(href, origin);
  if (link.kind !== "app") return null;
  const path = link.path.replace(/[?#].*$/s, "");
  const issue = ISSUE_PATH.exec(path);
  if (issue) return issueOf(`${issue[1]}-${issue[2]}`);
  // A key has nothing to escape.
  const key = ISSUE_KEY_PATH.exec(path)?.[1];
  if (key) return issueOf(key);
  const runId = RUN_PATH.exec(path)?.[1];
  return runId ? { kind: "run", runId: runId.toLowerCase() } : null;
}

// In the text below: a break between two parts of the text, and around the
// number of a link.
const BREAK = "\u0001";
const LINK = "\u0002";
const PART = new RegExp(
  // A link, the address of one as plain text, a key.
  `${LINK}(\\d+)${LINK}|(?<![A-Za-z])(https?://[^\\s<${BREAK}${LINK}]+)|(${ISSUE_KEY_IN_TEXT})`,
  "g"
);
/** What ends a sentence around an address is not part of it. */
const AFTER_ADDRESS = new Set("?!.,:;*_~'\")]");

function trimAddress(address: string): string {
  let end = address.length;
  while (end > 0 && AFTER_ADDRESS.has(address.charAt(end - 1))) end--;
  return address.slice(0, end);
}

/**
 * The issues and runs a message names, each once, in the order of the text:
 * issue keys, and links to them on this instance (`origin`). As in the
 * rendered message nothing in code counts, and no key in the text of a link,
 * in an address or in a longer word.
 */
export function findTargets(body: string, origin: string): ChatTarget[] {
  const hrefs: string[] = [];
  const inline = (text: string) => BREAK + text + BREAK;
  const nothing = () => BREAK;
  const text = Bun.markdown.render(body, {
    heading: inline,
    paragraph: inline,
    blockquote: inline,
    list: inline,
    listItem: inline,
    table: inline,
    th: inline,
    td: inline,
    strong: inline,
    emphasis: inline,
    strikethrough: inline,
    hr: nothing,
    code: nothing,
    codespan: nothing,
    html: nothing,
    image: nothing,
    link: (_text, { href }) => LINK + (hrefs.push(href) - 1) + LINK,
    text: (part) => part,
  });
  const targets = new Map<string, ChatTarget>();
  // HTML between the words of a line arrives as its source.
  for (const [, link, address, key] of text
    .replace(/<[!/a-z][^<>]*>/gi, BREAK)
    .matchAll(PART)) {
    const href = link ? hrefs[Number(link)] : address && trimAddress(address);
    const target = href
      ? targetOfLink(href, origin)
      : key
        ? issueOf(key)
        : null;
    if (!target) continue;
    const id = target.kind === "issue" ? target.key : target.runId;
    if (!targets.has(id)) targets.set(id, target);
  }
  return [...targets.values()];
}
