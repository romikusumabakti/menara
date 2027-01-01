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

/** Markdown as one line of plain text: links by their label, no markup. */
export function plainText(markdown: string): string {
  const inline = (text: string) => text;
  const block = (text: string) => ` ${text} `;
  const text = Bun.markdown.render(markdown, {
    heading: block,
    paragraph: block,
    blockquote: block,
    code: block,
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
    codespan: inline,
    link: inline,
    image: inline,
    text: inline,
  });
  // After the entities are read, which can stand for any character.
  return withoutBidi(text).replace(/\s+/g, " ").trim();
}
