import { isTooNested } from "@/lib/markdown-nesting";

/**
 * The beginning of a text, at most `max` letters, cut between letters. Ones
 * that take many characters count for more, so the result is never long.
 */
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = "";
  let letters = 0;
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    if (letters === max - 1 || cut.length + segment.length > max * 2) {
      return `${cut.trimEnd()}…`;
    }
    cut += segment;
    letters += 1;
  }
  return text;
}

/**
 * Without the invisible characters that turn the direction of the text around
 * them, and could make a name or a file's ending read as another. What joins
 * letters or keeps them apart (U+200C, U+200D) stays: scripts need it.
 */
export const withoutBidi = (text: string) =>
  text.replace(/\p{Bidi_Control}/gu, "");

const oneLine = (text: string) => withoutBidi(text).replace(/\s+/g, " ").trim();

// Around an HTML tag among the words of a line, which the parser gives as text
// like any other. In code it is one.
const TAG = "\u0001";
const TAG_END = "\u0002";
const markTag = (text: string) =>
  /^<[!?/a-z].*>$/is.test(text) ? TAG + text + TAG_END : unmark(text);
const unmark = (text: string) =>
  text.replaceAll(TAG, "").replaceAll(TAG_END, "");
const MARKED_TAG = new RegExp(`${TAG}[^${TAG_END}]*${TAG_END}`, "g");
const dropTags = (text: string) => text.replace(MARKED_TAG, "");

/**
 * Markdown as one line of plain text: links by their label, no markup. One that
 * is shown as plain text (lib/markdown-nesting) is that here too: rendering it
 * would take long, and could leave nothing.
 */
export function plainText(markdown: string): string {
  if (isTooNested(markdown)) return oneLine(markdown);
  const inline = (text: string) => text;
  const block = (text: string) => ` ${text} `;
  const text = Bun.markdown.render(unmark(markdown), {
    heading: block,
    paragraph: block,
    blockquote: block,
    code: (text) => block(unmark(text)),
    list: block,
    listItem: block,
    hr: () => " ",
    table: block,
    th: block,
    td: block,
    html: () => " ",
    strong: inline,
    emphasis: inline,
    strikethrough: inline,
    codespan: unmark,
    link: inline,
    image: inline,
    text: markTag,
  });
  // After the entities are read, which can stand for any character.
  return oneLine(dropTags(text));
}
