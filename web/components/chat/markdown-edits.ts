import { fromMarkdown } from "mdast-util-from-markdown";
import { classifyLink } from "@/lib/markdown-links";
import { mentionLinkPattern } from "@/lib/mentions";

// Changes to a Markdown text at the places its parser names, so that the rest
// of it, code above all, stays as it was written.

type Root = ReturnType<typeof fromMarkdown>;
type Node = Root | Root["children"][number];

/** A plain text as Markdown that reads the same. */
export const escapeText = (text: string) =>
  text.replace(/[\\`*_[\]<>&~#|]/g, "\\$&");

/** A text of several lines, with all of its marks, as Markdown. */
export const escapeMarks = (text: string) =>
  text.replace(/^[ \t]+/gm, "").replace(/[!-/:-@[-`{-~]/g, "\\$&");

const isPerson = (href: string) =>
  classifyLink(href.replace(/[?#].*$/s, ""), window.location.origin).kind ===
  "person";

const placeOf = ({ position }: Node) => ({
  start: position?.start.offset ?? 0,
  end: position?.end.offset ?? 0,
});

/** The `@` before the name in a mention, however it is written. */
const AT = /^\s*(?:\\?@|&#0*64;|&#x0*40;|&commat;)+/i;
const withoutAt = (label: string) => label.replace(AT, "");

/** An address as plain text, which is a link too. */
const ADDRESS = /https?:\/\/[^\s<>()|`]+/gi;
const AFTER_ADDRESS = /[?!.,:;*_~'"\]]+$/;

const hasPersonLink = (html: string) =>
  [
    ...new DOMParser()
      .parseFromString(html, "text/html")
      .querySelectorAll("a[href]"),
  ].some((link) => isPerson(link.getAttribute("href") ?? ""));

/**
 * The text with the names of people in place of links to them, and without the
 * `@` that makes one a mention. The bare address of a person becomes code, and
 * an HTML link to one is shown as it is written.
 */
export function unlinkPeople(markdown: string): string {
  // Spares parsing: no other way to write the path.
  if (!/people|&#/i.test(markdown)) return markdown;
  const root = fromMarkdown(markdown);
  const edits: { start: number; end: number; text: string }[] = [];
  const replace = (start: number, end: number, text = "") =>
    void (end > start && edits.push({ start, end, text }));
  /** `]` as text: with a link gone it could be the end of another. */
  const brackets: number[] = [];

  // Of several definitions with one name the first counts.
  const definitions = new Map<string, string>();
  const define = (node: Node) => {
    if (node.type === "definition" && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
    if ("children" in node) for (const child of node.children) define(child);
  };
  define(root);
  const hrefOf = (node: Node) =>
    "url" in node
      ? node.url
      : "referenceType" in node
        ? definitions.get(node.identifier)
        : undefined;

  const visitText = (start: number, source: string) => {
    for (const match of source.matchAll(ADDRESS)) {
      const address = match[0].replace(AFTER_ADDRESS, "");
      const from = start + match.index;
      if (isPerson(address)) {
        replace(from, from + address.length, `\`${address}\``);
      }
    }
    for (const { 0: found, index } of source.matchAll(/\\.|\]/gs)) {
      if (found !== "]") continue;
      const next = markdown.charAt(start + index + 1);
      const isFootnote = /\[\^[^[\]]*$/.test(source.slice(0, index));
      if (/[([\]!]/.test(next) || (next === ":" && !isFootnote)) {
        brackets.push(start + index);
      }
    }
  };

  /** Inside an HTML link to a person that is now a text. */
  let inPersonLink = false;
  const visitHtml = (start: number, end: number, html: string) => {
    const isClosing = inPersonLink && /^<\/a\b/i.test(html);
    const isLink = hasPersonLink(html);
    let text = html.replace(/\[(?=[^\]]*\][([])/g, "&#91;");
    if (isLink || isClosing) text = text.replaceAll("<", "&lt;");
    if (isLink) inPersonLink = true;
    else if (isClosing) inPersonLink = false;
    if (text !== html) replace(start, end, text);
  };

  const visit = (node: Node) => {
    const { start, end } = placeOf(node);
    const source = markdown.slice(start, end);
    if (node.type === "text") return visitText(start, source);
    if (node.type === "html") return visitHtml(start, end, source);
    const href = hrefOf(node);
    const children: Node[] = "children" in node ? node.children : [];
    if (href !== undefined && isPerson(href)) {
      if (source.startsWith("<")) return replace(start, end, `\`${href}\``);
      const first = children.at(0);
      const last = children.at(-1);
      if (!(first && last)) {
        // A picture, a definition, or a link without a word.
        const alt = "alt" in node ? (node.alt ?? "") : "";
        return replace(start, end, escapeText(withoutAt(alt)));
      }
      const label = placeOf(first).start;
      const labelEnd = placeOf(last).end;
      // The `@` may be in bold.
      const mark = /^[*_~]*/.exec(markdown.slice(label, labelEnd))?.[0] ?? "";
      const at = label + mark.length;
      const name = withoutAt(markdown.slice(at, labelEnd));
      replace(start, label);
      replace(at, labelEnd - name.length);
      replace(labelEnd, end);
    }
    for (const child of children) visit(child);
  };
  visit(root);

  if (edits.length === 0) return markdown;
  for (const at of brackets) replace(at, at + 1, "\\]");
  let edited = "";
  let from = 0;
  for (const { start, end, text } of edits.sort((a, b) => a.start - b.start)) {
    if (start < from) continue;
    edited += markdown.slice(from, start) + text;
    from = end;
  }
  return edited + markdown.slice(from);
}

/**
 * The text with names in place of whatever the editor and Jira would read as
 * mentions, in code too: neither knows all of Markdown.
 */
export function withoutMentions(text: string): string {
  // Jira's converter joins lines, so an escaped line break counts as well.
  const mention = mentionLinkPattern("gs");
  const named = text.replace(mention, (_, label: string) => withoutAt(label));
  // What is left may be one with what was around it.
  return named === text ? text : withoutMentions(named);
}

/**
 * The text so that a paragraph below it is one: a code block that is open at
 * the end gets its end, and HTML that is open is shown as it is written.
 */
export function endLastBlock(markdown: string): string {
  const last = fromMarkdown(`${markdown}\n\nx`).children.at(-1);
  if (last?.type !== "code" && last?.type !== "html") return markdown;
  const { start } = placeOf(last);
  const source = markdown.slice(start);
  if (last.type === "code") {
    return `${markdown}\n${/^(?:`{3,}|~{3,})/.exec(source)?.[0] ?? ""}`;
  }
  return endLastBlock(
    markdown.slice(0, start) + source.replaceAll("<", "&lt;")
  );
}
