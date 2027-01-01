/**
 * What opens lists, quotes and footnotes at the beginning of a line, and the
 * space between.
 */
const MARKS =
  /^(?:[ \t]|>|\[\^(?:\\.|[^\]\s\\])+\]:|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$))+/;
const MARK = />|\[\^(?:\\.|[^\]\s\\])+\]:|[-*+]|\d+[.)]/g;
/** A line across, maybe in a quote: no list. */
const RULE = /^([ \t>]*)([-*])(?:[ \t]*\2){2,}[ \t]*$/;
const FENCE = /^(?:`{3,}(?!.*`)|~{3,})/;

const MAX_LEVELS = 50;
/** In all of the text, without the first mark of each line. */
const MAX_INNER_MARKS = 3_000;

/**
 * Whether a Markdown text has lists, quotes and footnotes in each other so
 * deep, or so many, that a browser gives up on it or hangs. It is meant as
 * plain text then. It does not know all of Markdown: what gets past it may
 * still throw, or take seconds.
 */
export function isTooNested(markdown: string): boolean {
  let inner = 0;
  /** The columns of the lists and footnotes that a line may be in. */
  let open: number[] = [];
  let fence = "";
  for (const source of markdown.split(/\r\n?|\n/)) {
    if (fence) {
      const end = source.replace(/^[ \t>]+/, "").trimEnd();
      if (end.startsWith(fence) && !end.replaceAll(fence.charAt(0), "")) {
        fence = "";
      }
      continue;
    }
    const line = source.replace(RULE, "$1").replaceAll("\t", "    ");
    const prefix = MARKS.exec(line)?.[0] ?? "";
    fence = FENCE.exec(line.slice(prefix.length))?.[0] ?? "";
    const marks = [...prefix.matchAll(MARK)];
    const columns = marks.flatMap(({ 0: mark, index }) =>
      mark === ">" ? [] : index
    );
    const [first] = columns;
    if (first !== undefined) {
      open = [...open.filter((column) => column < first), ...columns];
    }
    const quotes = marks.length - columns.length;
    inner += Math.max(0, marks.length - 1);
    if (open.length + quotes > MAX_LEVELS || inner > MAX_INNER_MARKS) {
      return true;
    }
  }
  return false;
}
