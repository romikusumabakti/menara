// What a search of team chat asks for. Shared by the server (lib/chat/search)
// and the browser, which asks for nothing that would be refused and marks the
// words in what was found.

export const MAX_SEARCH_LENGTH = 200;
export const MAX_SEARCH_WORDS = 10;

/**
 * A word of a search. A `long` one has three letters or digits in a row, which
 * the trigram indexes can find. They see nothing else of a text: for "x-y" or
 * "c++" every message is read.
 */
export type SearchWord = { text: string; long: boolean };

/** What pg_trgm takes for a letter or digit: marks of a script too, no "²". */
const LONG = /[\p{Alphabetic}\p{Nd}]{3}/u;
const HAN = /\p{Script=Han}/u;

/** What is between spaces; no stored text has a null character. */
const splitWords = (query: string) =>
  query.replaceAll("\0", " ").split(/\s+/).filter(Boolean);

const characters = (text: string) =>
  [...new Intl.Segmenter().segment(text)].length;

/** With accents and the like a character is longer, but never that long. */
const isTooLong = (query: string) =>
  query.length > MAX_SEARCH_LENGTH * 20 ||
  characters(query) > MAX_SEARCH_LENGTH;

/**
 * The words of a search, or why it is refused. At least one of them has two
 * characters or is Chinese. Accents are composed, as in what is searched.
 */
export function searchWords(
  query: string
): SearchWord[] | "tooShort" | "tooLong" {
  if (isTooLong(query.trim())) return "tooLong";
  const words = splitWords(query.normalize("NFC"));
  if (words.length > MAX_SEARCH_WORDS) return "tooLong";
  if (!words.some((word) => HAN.test(word) || characters(word) > 1)) {
    return "tooShort";
  }
  return words.map((text) => ({ text, long: LONG.test(text) }));
}

/** How many messages a search without a long word covers, the newest. */
export const NEWEST_COVERED = 100_000;

/**
 * `lowered` of lib/db/schema. By itself JavaScript would make two characters
 * of the first, and another sigma at the end of a word. So every character
 * keeps its place.
 */
export const lower = (text: string) =>
  text.replaceAll("\u0130", "i").replaceAll("\u03A3", "\u03C3").toLowerCase();

/** A stretch of a text, and whether it is one of the words. */
export type TextPart = { text: string; isMatch: boolean };

/**
 * The text in parts, the words marked as the search compares them: wherever
 * they are, in any case, accents composed. One that is not in it marks nothing.
 */
export function markWords(
  text: string,
  words: readonly SearchWord[]
): TextPart[] {
  const shown = text.normalize("NFC");
  const readable = lower(shown);
  const found: { from: number; to: number }[] = [];
  for (const word of words) {
    const sought = lower(word.text);
    let at = readable.indexOf(sought);
    while (at !== -1) {
      found.push({ from: at, to: at + sought.length });
      at = readable.indexOf(sought, at + sought.length);
    }
  }
  found.sort((a, b) => a.from - b.from);
  const parts: TextPart[] = [];
  let end = 0;
  const add = (to: number, isMatch: boolean) => {
    if (to <= end) return;
    const last = parts.at(-1);
    const part = shown.slice(end, to);
    if (last?.isMatch === isMatch) last.text += part;
    else parts.push({ text: part, isMatch });
    end = to;
  };
  for (const { from, to } of found) {
    add(from, false);
    add(to, true);
  }
  add(shown.length, false);
  return parts;
}
