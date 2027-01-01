/** The marks at the beginning of a line that open lists and quotes. */
const MARKS = /^(?:[ \t]|>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$))+/gm;

const MARK = />|[-*+]|\d+[.)]/g;

/** On one line, with what the lines above it opened. */
const MAX_LEVELS = 50;
/** In all of the text, without the first mark of each line. */
const MAX_INNER_MARKS = 800;

/**
 * Whether a Markdown text has lists and quotes in each other so deep, or so
 * many, that a browser takes seconds for it or never ends. It is meant as
 * plain text then.
 */
export function isTooNested(markdown: string): boolean {
  let inner = 0;
  for (const [found] of markdown.matchAll(MARKS)) {
    // The space before plain words opens nothing.
    const marks = found.trimEnd();
    inner += Math.max(0, (marks.match(MARK)?.length ?? 0) - 1);
    // A level takes at least two columns, `>` also only one.
    const columns = marks.replaceAll("\t", "    ").replaceAll(">", "> ");
    if (columns.length > MAX_LEVELS * 2 || inner > MAX_INNER_MARKS) return true;
  }
  return false;
}
