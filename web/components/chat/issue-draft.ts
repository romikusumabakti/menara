import { mentionLinkPattern } from "@/lib/mentions";

/** The form's limits (issueInputSchema). */
const MAX_TITLE = 300;
const MAX_DESCRIPTION = 20_000;

/** At most `max` characters, never cut inside a letter or an emoji. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const at = new Intl.Segmenter().segment(text).containing(max - 1)?.index;
  return `${text.slice(0, at || max - 1).trimEnd()}…`;
}

/** A plain text as Markdown that reads the same. */
export const escapeText = (text: string) =>
  text.replace(/[\\`*_[\]<>&~#|]/g, "\\$&");

const ENTITIES: Record<string, string> = {
  "&nbsp;": " ",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&amp;": "&",
};

// An escaped character, code, a link or image, an address, marked text.
const INLINE =
  /\\([!-/:-@[-`{-~])|(`+)(.+?)\2(?!`)|(!?)\[((?:\\.|[^\]\\])*)\]\((?:[^()]|\([^()]*\))*\)|<(https?:\/\/[^\s>]+)>|(\*{1,3}|~~|(?<![\p{L}\p{N}])_{1,3})(?=\S)(.+?)(?<=\S)\7|&(?:nbsp|lt|gt|quot|amp);/gu;

/** What is read of a line of Markdown, links by their text. */
const words = (line: string): string =>
  line.replace(
    INLINE,
    (all, escaped, _ticks, code, image, label, address, _mark, marked) =>
      escaped ??
      code ??
      address ??
      ENTITIES[all] ??
      (image ? "" : words(label ?? marked ?? ""))
  );

/** Around a line: headings, quotes, lists and boxes; a break at its end. */
const BLOCK_MARKS =
  /^\s*(?:(?:#{1,6}|>|[-*+](?: \[[ x]\])?|\d{1,9}[.)])(?:\s+|$))+|\\$/gi;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** The beginning of a code block, or a line across. */
const NO_TEXT = /^\s*(?:`{3,}[^`]*|~{3,}.*|([-*_])(?:\s*\1){2,}\s*)$/;
/** Far more than a title holds: a long line takes no longer to read. */
const MAX_LINE = 2_000;

/** The first line with words in it, as plain text. */
function firstLine(markdown: string): string {
  for (const line of markdown.split("\n")) {
    if (NO_TEXT.test(line)) continue;
    const text = words(line.slice(0, MAX_LINE).replace(BLOCK_MARKS, ""));
    const title = text.replace(/\s+/g, " ").trim();
    if (title) return title;
  }
  return "";
}

/** Ends a code block that is open at the end, or was cut. */
function closeFence(markdown: string): string {
  let open = "";
  for (const line of markdown.split("\n")) {
    const fence = FENCE.exec(line)?.[1];
    if (!fence) continue;
    if (!open) open = fence;
    else if (fence.startsWith(open)) open = "";
  }
  return open ? `${markdown}\n${open}` : markdown;
}

/**
 * What the issue form starts with for a text from chat: its first line, or
 * `name` when it has no words, then all of it with the links below. People in
 * it are named, not mentioned: they were when it was sent.
 */
export function issueDraft({
  text,
  name,
  links,
}: {
  /** Markdown; empty for a message with files alone. */
  text: string;
  name: string;
  links: readonly { label: string; url: string }[];
}): { title: string; description: string } {
  const body = text.replace(mentionLinkPattern(), "$1").trim();
  const below = links.map(({ label, url }) => `[${label}](${url})`);
  // What ends a code block and the empty lines between count too.
  const room = MAX_DESCRIPTION - below.join("\n\n").length - 100;
  return {
    title: cut(firstLine(body) || name, MAX_TITLE),
    description: [closeFence(cut(body, room)), ...below]
      .filter(Boolean)
      .join("\n\n"),
  };
}
