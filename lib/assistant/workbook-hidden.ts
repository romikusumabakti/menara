import { REDACTED_LINE } from "./secret-filter";
import { sheetLabels } from "./sheet-labels";
import { type SheetText, workbookSheets } from "./workbook-text";

/**
 * Which cells read_upload hides, by the reader itself: a cell it hides in a
 * source must be hidden in a copy too. A copy without the label next to a
 * password, or of a part of a private key, leaves it nothing to match.
 */

const WHOLE = { maxChars: Number.POSITIVE_INFINITY };

type Row = SheetText["rows"][number];

const isHidden = (row: Row, column: number) =>
  row.hidden || row.cells[column - 1] === REDACTED_LINE;

/**
 * Tells for a source's cell whether it is hidden, by the sheet's label. Rows
 * past the reading bound are looked at too, since they can be copied. A cell
 * hidden only for a credential in its note is not one of them: notes are not
 * copied. Without `notes`, what is hidden when no cell has one.
 */
export async function hiddenCells(
  bytes: Uint8Array,
  { notes = true } = {}
): Promise<(label: string, row: number, column: number) => boolean> {
  const { sheets } = await workbookSheets(bytes, { ...WHOLE, notes });
  const labels = sheetLabels(sheets.map(({ name }) => name));
  const byLabel = new Map(
    sheets.map(({ rows, hiddenRows }, i) => {
      const some = new Set(hiddenRows);
      return [
        labels[i],
        new Map(
          rows.flatMap((row) =>
            some.has(row.number) ? [[row.number, row]] : []
          )
        ),
      ];
    })
  );
  return (label, number, column) => {
    const sheet = byLabel.get(label);
    // Never "not hidden" for what was not looked at.
    if (!sheet) throw new Error(`no hidden cells known of sheet "${label}"`);
    const row = sheet.get(number);
    return (
      row !== undefined &&
      isHidden(row, column) &&
      !row.onlyNoteHidden?.includes(column - 1)
    );
  };
}

/**
 * Tells for a new workbook's cell whether it is shown. A file past the reading
 * bound is read to the bound and whole: an END below the bound hides the key
 * text above it only in the second.
 */
export async function shownCells(
  bytes: Uint8Array
): Promise<(sheet: number, row: number, column: number) => boolean> {
  const readings = [await workbookSheets(bytes)];
  if (readings[0]?.truncated) {
    readings.push(await workbookSheets(bytes, WHOLE));
  }
  const views = readings.map(({ sheets }) =>
    sheets.map(({ rows }) => new Map(rows.map((row) => [row.number, row])))
  );
  return (sheet, number, column) =>
    views.some((view) => {
      const row = view[sheet]?.get(number);
      return row !== undefined && !isHidden(row, column);
    });
}
