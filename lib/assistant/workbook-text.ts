import ExcelJS from "exceljs";
import { cellText, csvField, isYellowFill } from "./attachment-text";
import {
  CONFIG_KEY_NAMES,
  closesPrivateKey,
  opensPrivateKey,
  privateKeyTail,
  REDACTED_LINE,
  redactKeepingLines,
  redactSecretLines,
  URL_CREDENTIALS,
} from "./secret-filter";
import { MAX_EXTRACTED_CHARS } from "./upload-types";

/**
 * A workbook as numbered rows. A credential hides its cell, so the row's
 * number and its other cells stay readable; the whole row is hidden when the
 * credential may go on in another cell, or when the row is part of a private
 * key that goes over several rows. Rendered rows, joined in any selection, have
 * nothing left for `redactSecretLines` to hide.
 */

export type SheetText = {
  name: string;
  /** The last row with content, also when the text was cut before it. */
  rowCount: number;
  /**
   * The rows with content. A cell with a credential is REDACTED_LINE; a row
   * that is `hidden` whole has no cells here.
   */
  rows: { number: number; cells: string[]; hidden: boolean }[];
  /** Every row with something hidden, a cell or the whole row. */
  hiddenRows: number[];
};

type RawRow = { number: number; cells: string[] };

/**
 * Every sheet of the workbook, through MAX_EXTRACTED_CHARS characters. Past
 * them `truncated` is set, and the sheets only have their name and row count.
 * The caller checks the bytes against zip-bounds.ts first.
 */
export async function workbookSheets(
  bytes: Uint8Array
): Promise<{ sheets: SheetText[]; truncated: boolean }> {
  const workbook = new ExcelJS.Workbook();
  // exceljs's typings predate the generic Buffer; the bytes are a plain view.
  await workbook.xlsx.load(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) as never
  );
  let left = MAX_EXTRACTED_CHARS;
  let truncated = false;
  const sheets = workbook.worksheets.map((sheet) => {
    const rows: RawRow[] = [];
    let rowCount = 0;
    // Only the rows that exist, and findRows makes none: a style can reach
    // down to row 1048576.
    sheet.findRows(1, sheet.rowCount)?.forEach((row) => {
      const existing = row ? existingCells(row) : [];
      // A row with only notes is read. One with only highlights is left out:
      // a filled column would be thousands of them.
      if (!existing.some((cell) => cell.type !== NO_VALUE || cell.note)) return;
      const { number } = row;
      if (truncated) {
        if (existing.some((cell) => cellText(cell) !== "")) rowCount = number;
        return;
      }
      const cells = rowCells(sheet, row);
      if (cells.length === 0) return;
      rowCount = number;
      left -= numbered(number, csvLine(cells)).length + 1;
      if (left < 0) truncated = true;
      else rows.push({ number, cells });
    });
    return { name: sheet.name, rowCount, ...hideCredentials(rows) };
  });
  return { sheets, truncated };
}

/**
 * One row as `<number>: <csv>`, all of it or the columns asked for (letters),
 * in that order. A row that is hidden, or whose asked columns show a
 * credential on their own, keeps only its number.
 */
export function renderRow(
  row: SheetText["rows"][number],
  columns: string[] | null
): string {
  const cells = columns
    ? columns.map((letters) => row.cells[columnIndex(letters)] ?? "")
    : row.cells;
  const line = csvLine(cells);
  const text = numbered(row.number, line);
  // Without its number too: the number keeps key text from being recognized.
  return row.hidden || redactSecretLines(`${line}\n${text}`).redacted > 0
    ? numbered(row.number, REDACTED_LINE)
    : text;
}

const numbered = (number: number, line: string) => `${number}: ${line}`;

/** `A` is 0, `AB` is 27. */
export function columnIndex(letters: string): number {
  let index = 0;
  for (const letter of letters.toUpperCase()) {
    index = index * 26 + letter.charCodeAt(0) - 64;
  }
  return index - 1;
}

/** The other way around, with columns counted from 1: 28 is `AB`. */
export function columnLetters(column: number): string {
  let letters = "";
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  }
  return letters;
}

/** The cells without the empty ones at the end. */
function withoutEmptyEnd(cells: string[]): string[] {
  let end = cells.length;
  while (end > 0 && cells[end - 1] === "") end--;
  return cells.slice(0, end);
}

function csvLine(cells: string[]): string {
  return withoutEmptyEnd(cells).map(csvField).join(",");
}

const NO_VALUE = ExcelJS.ValueType.Null;

function existingCells(row: ExcelJS.Row): ExcelJS.Cell[] {
  const cells: ExcelJS.Cell[] = [];
  for (let c = 1; c <= row.cellCount; c++) {
    const cell = row.findCell(c);
    if (cell) cells.push(cell);
  }
  return cells;
}

function rowCells(sheet: ExcelJS.Worksheet, row: ExcelJS.Row): string[] {
  const cells: string[] = [];
  for (let c = 1; c <= row.cellCount; c++) {
    // getCell makes a missing cell, with the fill of its row or column. Only
    // a highlight is worth that: a row can be 16384 columns wide.
    const exists =
      row.findCell(c) ||
      isYellowFill(row.fill) ||
      isYellowFill(sheet.getColumn(c).fill);
    // A link's text can be an object in exceljs, whatever its types say.
    cells.push(exists ? String(cellText(row.getCell(c))) : "");
  }
  return withoutEmptyEnd(cells);
}

/** What `cellText` puts before a highlighted cell, and empty cells. */
const BEFORE_TEXT = /^(?:,|\[highlight\] )+/;

/** One sheet's rows with the cells and rows that hold a credential hidden. */
function hideCredentials(
  rows: RawRow[]
): Pick<SheetText, "rows" | "hiddenRows"> {
  // Checked as one text first: most rows have no credential in any cell.
  const suspect = rows.map(
    ({ cells }) => redactSecretLines(cells.join("\n")).redacted > 0
  );
  const shown = rows.map(({ cells }, i) =>
    suspect[i]
      ? cells.map((cell) =>
          redactSecretLines(cell).redacted > 0 ? REDACTED_LINE : cell
        )
      : cells
  );
  const hidden = keyRows(rows, suspect);
  rows.forEach(({ cells }, i) => {
    if (suspect[i] && mayGoOn(cells, shown[i] ?? [])) hidden.add(i);
  });

  // The joined rows, as one text: a credential over two cells, and an END
  // without its BEGIN, which hides the key text above it.
  const lines: string[] = [];
  const rowOfLine: number[] = [];
  rows.forEach(({ cells }, i) => {
    const checked = suspect[i]
      ? cells.map((cell, c) => privateKeyTail(cell) ?? shown[i]?.[c] ?? "")
      : cells;
    const text = hidden.has(i)
      ? REDACTED_LINE
      : csvLine(checked).replace(BEFORE_TEXT, "");
    for (const line of text.split("\n")) {
      lines.push(line);
      rowOfLine.push(i);
    }
  });
  const kept = redactKeepingLines(lines.join("\n")).text.split("\n");
  rowOfLine.forEach((row, at) => {
    if (kept[at] !== lines[at]) hidden.add(row);
  });

  return {
    rows: rows.map(({ number }, i) => ({
      number,
      cells: hidden.has(i) ? [] : (shown[i] ?? []),
      hidden: hidden.has(i),
    })),
    hiddenRows: rows.flatMap(({ number }, i) =>
      hidden.has(i) || suspect[i] ? [number] : []
    ),
  };
}

/** Words, hints and signs that can stand between a key and its value. */
const FILLER_PART =
  "(?:\\([^()\\n]{0,60}\\)|\\[[^[\\]\\n]{0,60}\\]|[^\\p{L}\\p{N}]|(?:bearer|basic|digest|token|key|value|new|old|current|is|adalah|yaitu|baru|lama)(?![\\p{L}\\p{N}]))";
const KEY = new RegExp(CONFIG_KEY_NAMES, "gi");
/** From the end of a key's name to its separator. */
const SEPARATOR = /[\w-]{0,40}["'`\])]*\s*(?:\([^()\n]{0,60}\)\s*)?[:=>]/y;
const TO_VALUE = new RegExp(`${FILLER_PART}*`, "iuy");
const CLOSED_HINT = /\([^()\n]{0,60}\)|\[[^[\]\n]{0,60}\]/g;
/** Words that point to another cell. */
const POINTER =
  /(?<!\p{L})(?:below|above|next|see|columns?|cell|left|right|berikut|lihat|kolom|sel|bawah|atas|sebelah|samping|kiri|kanan)(?!\p{L})/iu;
const VALUE = /[^\s,;]+/y;
/** Another word on the same line. */
const NEXT_WORD = /[^\p{L}\p{N}\n]+[\p{L}\p{N}]/uy;
/** Goes to the end of a cell that is only the label of a value. */
const LABEL = new RegExp(`(?:${CONFIG_KEY_NAMES}|${FILLER_PART})*`, "iuy");
/** The cell stops where a value or another part follows. */
const UNFINISHED =
  /(?:[:=>\u2192,]|\s[&+\\|/-]|\b(?:or|and|then|atau|dan|lalu))$/i;

/** The end of a sticky match at `at`, or -1. */
function matchEnd(re: RegExp, text: string, at: number): number {
  re.lastIndex = at;
  return re.test(text) ? re.lastIndex : -1;
}

/**
 * The credential in one of the row's cells may go on in another cell. Only a
 * credential that is whole in its own cell lets the other cells be shown, and
 * what cannot be told counts as open. `shown` has the credential cells
 * replaced.
 */
function mayGoOn(cells: string[], shown: string[]): boolean {
  // Terminal codes can join text over cells.
  if (cells.some((cell) => cell.includes("\u001b"))) return true;
  const texts = cells.map(withoutMarks);
  return (
    cells.some((cell, c) => {
      const [text, note] = texts[c] ?? ["", ""];
      const holds = shown[c] !== cell;
      return leavesKeyOpen(text, holds) || leavesKeyOpen(note, false);
    }) ||
    [",", ""].some((by) =>
      urlCrosses(
        texts.map(([text]) => text),
        by
      )
    )
  );
}

/**
 * A key in the text has no value there that is clearly whole. `holds`: the
 * text holds a credential, so its end is read strictly.
 */
function leavesKeyOpen(raw: string, holds: boolean): boolean {
  const text = raw.trim();
  KEY.lastIndex = 0;
  if (KEY.test(text) && matchEnd(LABEL, text, 0) === text.length) return true;
  const points = POINTER.test(text);
  let at = 0;
  /** The next text that is no filler: keys before it need not look again. */
  let from = 0;
  while (true) {
    KEY.lastIndex = at;
    if (!KEY.test(text)) break;
    at = KEY.lastIndex;
    const separator = matchEnd(SEPARATOR, text, at);
    const start = Math.max(at, separator);
    if (start >= from) {
      from = matchEnd(TO_VALUE, text, start);
      // A hint that is too long or not closed.
      const between = text.slice(start, from).replace(CLOSED_HINT, "");
      if (/[([]/.test(between)) return true;
    }
    if (separator < 0) {
      // A mention of the key, unless the cell ends with it.
      if (holds && from >= text.length) return true;
      continue;
    }
    const end = matchEnd(VALUE, text, from);
    if (end < 0 || !isWholeValue(text, from, end, points)) return true;
    at = end;
  }
  if (!holds) return false;
  return UNFINISHED.test(text.replace(/\([^()\n]{0,60}\)$/, "").trimEnd());
}

/**
 * Hints such as `see next column` are not taken for a value. `points`: the
 * text has a word that points to another cell.
 */
function isWholeValue(
  text: string,
  from: number,
  end: number,
  points: boolean
): boolean {
  const value = text.slice(from, end);
  if (value.length < (points ? 6 : 3) || POINTER.test(value)) return false;
  if (/\p{N}/u.test(value) || /^\p{L}+[^\p{L}]+\p{L}/u.test(value)) return true;
  // Letters alone: long enough, and not the first word of a sentence.
  return !points && value.length > 4 && matchEnd(NEXT_WORD, text, end) < 0;
}

/** The cells joined `by` hold a URL with a password that crosses cells. */
function urlCrosses(cells: string[], by: string): boolean {
  const starts: number[] = [];
  let length = 0;
  for (const cell of cells) {
    starts.push(length);
    length += cell.length + by.length;
  }
  let next = 0;
  for (const match of cells.join(by).matchAll(URL_CREDENTIALS)) {
    while ((starts[next] ?? length) <= match.index) next++;
    if ((starts[next] ?? length) < match.index + match[0].length) return true;
  }
  return false;
}

/** A cell's own text and its note, without what `cellText` adds. */
function withoutMarks(cell: string): [text: string, note: string] {
  const text = cell.replace(/^\[highlight\] /, "");
  const note = text.endsWith("]") ? text.indexOf(" [note: ") : -1;
  return note < 0
    ? [text, ""]
    : [text.slice(0, note), text.slice(note + " [note: ".length, -1)];
}

/**
 * The rows (by index) of private keys that begin in one cell and go on after
 * it: through the row that holds the END, or all rows of the sheet without
 * one. The row of the BEGIN is one of them when cells follow in it.
 */
function keyRows(rows: RawRow[], suspect: boolean[]): Set<number> {
  const hidden = new Set<number>();
  const ends = rows.map(
    ({ cells }, i) => suspect[i] === true && cells.some(closesPrivateKey)
  );
  /** Whether a key is open before the row. */
  let open = false;
  rows.forEach(({ cells }, i) => {
    if (open) hidden.add(i);
    if (open && !ends[i]) return;
    open = false;
    if (!suspect[i]) return;
    if (cells.slice(0, -1).some(opensPrivateKey)) hidden.add(i);
    open = opensPrivateKey(cells.join("\n"));
  });
  return hidden;
}
