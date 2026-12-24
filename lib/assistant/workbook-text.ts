import ExcelJS from "exceljs";
import { cellText, csvField, isYellowFill } from "./attachment-text";
import {
  closesPrivateKey,
  isKeyBody,
  opensPrivateKey,
  privateKeyTail,
  REDACTED_LINE,
  redactKeepingLines,
  redactSecretLines,
} from "./secret-filter";

/**
 * A workbook as numbered rows. A credential hides its cell, so the row's
 * number and its other cells stay readable; the whole row is hidden only when
 * the credential shows across cells, or when the row is part of a private key
 * that goes over several rows. Rendered rows, joined in any selection, have
 * nothing left for `redactSecretLines` to hide.
 */

/** Characters read from one workbook at most. */
export const MAX_EXTRACTED_CHARS = 5_000_000;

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
    // Only the rows that exist: a style can reach down to row 1048576.
    sheet.eachRow((row, number) => {
      if (truncated) {
        row.eachCell((cell) => {
          if (cellText(cell) !== "") rowCount = number;
        });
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
function columnIndex(letters: string): number {
  let index = 0;
  for (const letter of letters.toUpperCase()) {
    index = index * 26 + letter.charCodeAt(0) - 64;
  }
  return index - 1;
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

/**
 * The rows (by index) of private keys that begin in one cell and go on after
 * it: through the row that holds the END, or without one while the rows are
 * key text. The row of the BEGIN is one of them when cells follow in it.
 */
function keyRows(rows: RawRow[], suspect: boolean[]): Set<number> {
  const hidden = new Set<number>();
  /** Per row, the first row after it that holds an END. */
  const nextEnd: (number | undefined)[] = [];
  let end: number | undefined;
  for (let i = rows.length - 1; i >= 0; i--) {
    nextEnd[i] = end;
    if (suspect[i] && rows[i]?.cells.some(closesPrivateKey)) end = i;
  }
  for (let i = 0; i < rows.length; i++) {
    const cells = rows[i]?.cells ?? [];
    if (!suspect[i]) continue;
    if (cells.slice(0, -1).some(opensPrivateKey)) hidden.add(i);
    if (!opensPrivateKey(cells.join("\n"))) continue;
    const last = nextEnd[i];
    let next = i + 1;
    while (
      next < rows.length &&
      (last === undefined ? isKeyRow(rows[next]) : next <= last)
    ) {
      hidden.add(next++);
    }
    // The row of the END may begin the next key.
    if (last !== undefined) i = last - 1;
  }
  return hidden;
}

function isKeyRow(row: RawRow | undefined): boolean {
  return (row?.cells ?? []).every((cell) =>
    cell
      .replace(BEFORE_TEXT, "")
      .split("\n")
      // An unwrapped key is longer than the lines isKeyBody takes.
      .every((line) => line.trim() === "" || isKeyBody(line.slice(0, 1999)))
  );
}
