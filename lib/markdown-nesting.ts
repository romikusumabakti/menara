/**
 * What opens lists, quotes and footnotes at the beginning of a line, and the
 * space between.
 */
const MARKS =
  /^(?:[ \t]|>|\[\^(?:\\.|[^\]\s\\])+\]:|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$))+/;
const MARK = />|\[\^(?:\\.|[^\]\s\\])+\]:|[-*+]|\d+[.)]/g;
/** A line across, maybe in a quote: no list. */
const RULE = /^([ \t>]*)([-*])(?:[ \t]*\2){2,}[ \t]*$/;
/** The quotes that a line begins in, without the space that may follow. */
const QUOTES = /^(?: *>)*/;
const FENCE = /^(?:`{3,}(?=[^`]*$)|~{3,})/;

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
  /** The lists and footnotes that a line may be in. */
  let open: Item[] = [];
  let fence: Fence | null = null;
  for (const source of markdown.split(/\r\n?|\n/)) {
    const line = source.replaceAll("\t", "    ");
    if (fence) {
      const place = placeIn(line, fence);
      if (place === "inside") continue;
      fence = null;
      if (place === "end") continue;
    }
    const marked = line.replace(RULE, "$1");
    const prefix = MARKS.exec(marked)?.[0] ?? "";
    const marks = [...prefix.matchAll(MARK)];
    const items = marks.flatMap(({ 0: mark, index }) =>
      mark === ">" ? [] : { at: index, text: index + mark.length + 1 }
    );
    const [first] = items;
    if (first !== undefined) {
      open = [...open.filter(({ at }) => at < first.at), ...items];
    }
    const quotes = marks.length - items.length;
    fence = fenceIn(marked, prefix.length, quotes, open);
    inner += Math.max(0, marks.length - 1);
    if (open.length + quotes > MAX_LEVELS || inner > MAX_INNER_MARKS) {
      return true;
    }
  }
  return false;
}

/** The column of a list's or footnote's mark, and of the text after it. */
type Item = { at: number; text: number };

/**
 * A code block: what ends it, the quotes and column of what it is in, the
 * column of the list around those quotes, and the last one for its mark.
 */
type Fence = {
  mark: string;
  quotes: number;
  column: number;
  outer: number;
  last: number;
};

/** The code block that begins at this column of the line, if one does. */
function fenceIn(
  line: string,
  at: number,
  quotes: number,
  open: readonly Item[]
): Fence | null {
  const mark = FENCE.exec(line.slice(at))?.[0];
  if (!mark) return null;
  const listAt = (end: number) =>
    Math.max(0, ...open.map(({ text }) => text).filter((text) => text <= end));
  const inQuotes = QUOTES.exec(line)?.[0].length ?? 0;
  const column = Math.max(inQuotes, listAt(at));
  const outer = quotes ? listAt(line.indexOf(">")) : column;
  // Further in it is code without a fence, or goes on with a paragraph.
  const last = column + (inQuotes && column === inQuotes ? 4 : 3);
  return at <= last ? { mark, quotes, column, outer, last } : null;
}

/**
 * Where a line is to a code block: one ends at its mark, or with the quote or
 * list that it is in.
 */
function placeIn(line: string, fence: Fence) {
  const { mark, quotes, column, outer, last } = fence;
  // Quote marks beyond its own are code.
  const prefix = new RegExp(`^(?: *>){${quotes}}`).exec(line)?.[0];
  if (prefix === undefined) return "outside";
  const rest = line.slice(prefix.length);
  const text = rest.trim();
  if (!text) return "inside";
  const at = prefix.length + rest.search(/\S/);
  if (at < column || line.search(/\S/) < outer) return "outside";
  const isEnd =
    at <= last && text.startsWith(mark) && !text.replaceAll(mark.charAt(0), "");
  return isEnd ? "end" : "inside";
}
