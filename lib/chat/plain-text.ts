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

/** Markdown as one line of plain text: links by their label, no markup. */
export function plainText(markdown: string): string {
  const inline = (text: string) => text;
  const block = (text: string) => ` ${text} `;
  return Bun.markdown
    .render(markdown, {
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
    })
    .replace(/\s+/g, " ")
    .trim();
}
