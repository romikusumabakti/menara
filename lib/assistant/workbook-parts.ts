import ExcelJS from "exceljs";
import { cellAt, columnLetters, type Range, rangeOf } from "./workbook-address";
import { DAY_MS, EPOCH_DAY, isoDate } from "./workbook-formats";
import { zipTexts } from "./zip-bounds";

/**
 * The one way a workbook is opened. exceljs parses the file; before it makes
 * its cells, the parsed parts are cleaned here, by their internal names. On
 * its own it makes a cell for every cell of a merged range, a defined name and
 * a data validation (a file of a few KB has billions), shows a formula result
 * of 0 as nothing and an ISO date as its year. It also only finds notes and
 * tables whose parts are named the way Excel names them.
 */

export const FORMULA = ExcelJS.ValueType.Formula;
const LAST_COLUMN = 16_384;
const LAST_ROW = 1_048_576;

export type RawCell = {
  address?: string;
  type: ExcelJS.ValueType;
  styleId?: number;
  /** For a shared string its index, a number. */
  value?: unknown;
  /** A formula's last value. */
  result?: unknown;
};
export type RawRow = { number: number; cells?: RawCell[]; styleId?: number };
export type RawSheet = {
  sheetNo: string;
  rows?: RawRow[];
  cols?: { min: number; max: number; width?: number; styleId?: number }[];
  mergeCells?: string[];
  drawing?: unknown;
  background?: unknown;
  tables?: unknown[];
  hyperlinks?: {
    address: string;
    rId?: string;
    tooltip?: string;
    /** The place in the workbook, or in the file the link goes to. */
    target?: string;
  }[];
};
export type Relationship = { Id: string; Type: string; Target: string };
export type Parts = {
  /** The workbook's list of sheets, in order. */
  sheets?: { name: string; rId: string }[];
  workbookRels?: Relationship[];
  worksheets: RawSheet[];
  worksheetHash: Record<string, RawSheet | undefined>;
  worksheetRels: Record<string, Relationship[] | undefined>;
  drawingRels: Record<string, Relationship[] | undefined>;
  comments: Record<
    string,
    | { comments?: { ref: string; note?: { texts?: { text?: string }[] } }[] }
    | undefined
  >;
  themes: Record<string, string>;
  definedNames?: unknown[];
  drawings: Record<string, unknown>;
  tables: Record<string, unknown>;
  media: unknown[];
  properties?: { date1904?: boolean };
  sharedStrings?: { getString: (index: number) => unknown };
  styles?: {
    getStyleModel: (id: number) => ExcelJS.Style | null;
    model?: { styles?: ({ numFmtId?: number } | undefined)[] };
  };
  /** Added by `readParts`: the MARKS in each sheet's XML, by sheetNo. */
  marks: Record<string, Set<string>>;
};
type Internals = {
  _processWorksheetEntry: (
    xml: AsyncIterable<string>,
    parts: Parts,
    sheetNo: string,
    options: unknown,
    path: string
  ) => Promise<void>;
  _processWorksheetRelsEntry: (
    xml: AsyncIterable<string>,
    parts: Parts,
    sheetNo: string
  ) => Promise<void>;
  _processCommentEntry: (
    xml: Iterable<string>,
    parts: Parts,
    name: string
  ) => Promise<void>;
  reconcile: (parts: Parts, options: unknown) => void;
};

/** Content that is only looked for: exceljs would expand or keep it. */
export const MARKS = {
  "conditional formats": /<(?:\w+:)?conditionalFormatting\b/,
  "data validation": /<(?:\w+:)?dataValidation\b/,
};
/** exceljs reads an ISO date as a number, its year. */
const ISO_DATES = "ISO dates";
/** A quoted attribute can hold the > that would end a tag, but never a <. */
const WHOLE_TAG = /^<(?:[^"'>]|"[^"]*"|'[^']*')*>/;
const CELL_TAG = /<c\s(?:[^"'<>]|"[^"<]*"|'[^'<]*')*>/g;
/** A tag is read again with every chunk until it is whole. */
const MAX_TAG_CHARS = 1024 * 1024;
const ISO_TYPE = /(\st\s*=\s*)(["'])d\2/;

/** The parsed parts, without exceljs's own workbook. */
export async function readParts(bytes: Uint8Array): Promise<Parts> {
  let kept: Parts | undefined;
  await load(bytes, (parts) => {
    kept = { ...parts };
    parts.worksheets = [];
    return false;
  });
  if (!kept) throw new Error("exceljs did not hand over the parsed parts");
  return kept;
}

/**
 * exceljs's workbook, to read its cells' text. The caller checks the bytes
 * against zip-bounds.ts first.
 */
export function openWorkbook(bytes: Uint8Array): Promise<ExcelJS.Workbook> {
  return load(bytes, (parts) => {
    // Only cells are read.
    parts.drawings = {};
    parts.tables = {};
    parts.media = [];
    let room = MAX_ADDED_CELLS;
    let columns = 0;
    for (const sheet of parts.worksheets) {
      sheet.drawing = undefined;
      sheet.background = undefined;
      sheet.tables = undefined;
      const marks = parts.marks[sheet.sheetNo];
      for (const row of sheet.rows ?? []) {
        for (const cell of row?.cells ?? []) if (cell) fixValue(cell, marks);
      }
      room = coverMerged(sheet, parts, room);
      // exceljs makes an object for every column up to the last one.
      const last = usedColumns(sheet).reduce((a, b) => Math.max(a, b), 0);
      columns += last;
      if (columns > MAX_COLUMNS) throw new Error("too many columns");
      sheet.cols = sheet.cols?.filter(({ min }) => min <= last);
      for (const col of sheet.cols ?? []) col.max = Math.min(col.max, last);
    }
    return true;
  });
}

/** Columns of all sheets together, each sheet up to its last cell. */
const MAX_COLUMNS = 500_000;

/**
 * The rows or cells that exceljs has made, in order. Its own ways to walk them
 * go over the missing ones too, and a cell can be alone in row 1048576.
 */
export const rowsOf = (sheet: ExcelJS.Worksheet) =>
  existing((sheet as unknown as { _rows: ExcelJS.Row[] })._rows);
export const cellsOf = (row: ExcelJS.Row) =>
  existing((row as unknown as { _cells: ExcelJS.Cell[] })._cells);

function existing<T>(sparse: T[]): T[] {
  return Object.keys(sparse).flatMap((key) => {
    const item = sparse[Number(key)];
    return Number(key) >= 0 && item ? [item] : [];
  });
}

/**
 * `clean` gets the parsed parts before exceljs makes its cells from them, and
 * says whether it should.
 */
async function load(
  bytes: Uint8Array,
  clean: (parts: Parts) => boolean
): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  const xlsx = workbook.xlsx as unknown as Internals;
  const parseSheet = xlsx._processWorksheetEntry.bind(xlsx);
  const parseRels = xlsx._processWorksheetRelsEntry.bind(xlsx);
  const reconcile = xlsx.reconcile.bind(xlsx);
  const marks: Parts["marks"] = {};
  xlsx._processWorksheetEntry = (xml, parts, sheetNo, options, path) => {
    const found = new Set<string>();
    marks[sheetNo] = found;
    return parseSheet(marked(xml, found), parts, sheetNo, options, path);
  };
  let partText: ReturnType<typeof zipTexts> | undefined;
  /** The sheet of each part with notes: a part never has more than one. */
  const notesOf = new Map<string, string>();
  xlsx._processWorksheetRelsEntry = async (xml, parts, sheetNo) => {
    await parseRels(xml, parts, sheetNo);
    const rels = relativeRels(parts.worksheetRels[sheetNo] ?? []);
    parts.worksheetRels[sheetNo] = rels;
    const target = rels.find(isNotes)?.Target;
    if (target === undefined) return;
    if ((notesOf.get(target) ?? sheetNo) !== sheetNo) {
      throw new Error("two sheets have the same notes");
    }
    notesOf.set(target, sheetNo);
    const name = /^\.\.\/(.+)\.xml$/.exec(target)?.[1];
    // exceljs reads the notes in such a part itself.
    if (!name || /^comments\d+$/.test(name)) return;
    partText ??= zipTexts(bytes);
    const notes = partText(`xl/${name}.xml`);
    if (notes === null) return;
    await xlsx._processCommentEntry([withRuns(notes)], parts, name);
  };
  xlsx.reconcile = (parts, options) => {
    parts.marks = marks;
    parts.definedNames = [];
    for (const sheet of parts.worksheets) checkPlaces(sheet);
    if (clean(parts)) reconcile(parts, options);
  };
  await workbook.xlsx.load(
    // exceljs's typings predate the generic Buffer; the bytes are a plain view.
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) as never,
    { ignoreNodes: ["conditionalFormatting", "dataValidations", "extLst"] }
  );
  return workbook;
}

/** No row or cell is outside the sheet. */
function checkPlaces(sheet: RawSheet): void {
  for (const row of sheet.rows ?? []) {
    if (!row) continue;
    if (row.number > LAST_ROW) throw new Error("a row is outside the sheet");
    for (const [column] of placed(row)) {
      if (column > LAST_COLUMN) throw new Error("a cell is outside the sheet");
    }
  }
}

const isNotes = ({ Type }: Relationship) => Type.endsWith("/comments");

/**
 * A sheet's relationships with the targets exceljs knows its parts by, and
 * only the last one to notes, which is the one exceljs takes. A drawing of the
 * notes' boxes is left out: exceljs fails on one with a name it does not
 * expect, and only the notes' text is read.
 */
function relativeRels(rels: Relationship[]): Relationship[] {
  const notes = rels.findLast(isNotes);
  return rels
    .filter((rel) => !isNotes(rel) || rel === notes)
    .filter(({ Type }) => !Type.endsWith("/vmlDrawing"))
    .map((rel) =>
      rel.Type.endsWith("/hyperlink")
        ? rel
        : { ...rel, Target: rel.Target.replace(/^\/xl\//, "../") }
    );
}

/** The notes with their plain texts as text runs, which exceljs reads. */
const withRuns = (notes: string) =>
  notes.replace(
    /<text>(\s*<t(?:\s[^<>]*)?>[^<]*<\/t>\s*)<\/text>/g,
    "<text><r>$1</r></text>"
  );

/**
 * The XML with the MARKS in it added to `found`, and its ISO dates given the
 * type of errors, whose text exceljs keeps as it is. Tags are never cut
 * between two chunks.
 */
async function* marked(xml: AsyncIterable<string>, found: Set<string>) {
  let rest = "";
  for await (const chunk of xml) {
    let text = rest + chunk;
    const last = text.lastIndexOf("<");
    const cut =
      last < 0 || WHOLE_TAG.test(text.slice(last)) ? text.length : last;
    rest = text.slice(cut);
    if (rest.length > MAX_TAG_CHARS) throw new Error("a tag is too long");
    text = text.slice(0, cut);
    for (const [kind, mark] of Object.entries(MARKS)) {
      if (mark.test(text)) found.add(kind);
    }
    if (ISO_TYPE.test(text)) {
      text = text.replace(CELL_TAG, (cell) => {
        if (!ISO_TYPE.test(cell)) return cell;
        found.add(ISO_DATES);
        return cell.replace(ISO_TYPE, '$1"e"');
      });
    }
    yield text;
  }
  yield rest;
}

/** The text of a cell whose value is an ISO date, not an error. */
export function isoTextOf(
  cell: RawCell,
  marks: ReadonlySet<string> | undefined
): string | null {
  if (!marks?.has(ISO_DATES)) return null;
  const value = cell.type === FORMULA ? cell.result : cell.value;
  if (typeof value !== "object" || value === null) return null;
  const text = "error" in value ? String(value.error) : "#";
  return text.startsWith("#") ? null : text;
}

/** The row's cells with their columns. One without an address is the next. */
export function* placed(row: RawRow): Generator<[number, RawCell]> {
  let column = 0;
  for (const cell of row.cells ?? []) {
    column = cell.address ? (cellAt(cell.address)?.column ?? 0) : column + 1;
    if (column > 0) yield [column, cell];
  }
}

// --- for exceljs's own cells --------------------------------------------------

/** Values exceljs would show as nothing or as another date. */
function fixValue(cell: RawCell, marks: ReadonlySet<string> | undefined): void {
  const iso = isoTextOf(cell, marks);
  if (iso !== null) {
    const date = isoDate(iso);
    cell.type = date ? ExcelJS.ValueType.Date : ExcelJS.ValueType.String;
    cell.value = date
      ? new Date(Math.round((date.serial - EPOCH_DAY) * DAY_MS))
      : iso;
  } else if (cell.type === FORMULA && cell.result === 0) {
    cell.type = ExcelJS.ValueType.Number;
    cell.value = 0;
  } else if (cell.type === FORMULA && cell.result === false) {
    cell.type = ExcelJS.ValueType.Boolean;
    cell.value = false;
  } else if (cell.type === FORMULA && isError(cell.result)) {
    cell.type = ExcelJS.ValueType.String;
    cell.value = String(cell.result.error);
  }
}

const isError = (value: unknown): value is { error: unknown } =>
  typeof value === "object" && value !== null && "error" in value;

/** Covered cells that are added to a workbook at most. */
const MAX_ADDED_CELLS = 50_000;

/**
 * Leaves an empty text in the cells that a merged range covers, so exceljs has
 * nothing to merge. A range gets the cells it lacks too, as exceljs does it,
 * while there is `room` for all of them; of a larger one only the cells the
 * file has are looked at. Returns the room that is left.
 */
function coverMerged(sheet: RawSheet, parts: Parts, room: number): number {
  const ranges = (sheet.mergeCells ?? [])
    // One cell is a range too: it is there for exceljs, and so its row.
    .flatMap((ref) => rangeOf(ref.includes(":") ? ref : `${ref}:${ref}`) ?? [])
    .filter(({ right, bottom }) => right <= LAST_COLUMN && bottom <= LAST_ROW)
    .sort((a, b) => a.top - b.top);
  sheet.mergeCells = undefined;
  if (ranges.length === 0) return room;
  const rows = (sheet.rows ?? []).filter(Boolean);
  sheet.rows = rows;

  const byNumber = new Map(rows.map((row) => [row.number, row]));
  const known = new Map<RawRow, Set<number>>();
  const columnStyle = columnStyles(sheet);
  const used = usedColumns(sheet);
  const covered = new Set<string>();
  let left = room;
  for (const { top, right, bottom, left: first } of ranges) {
    const size = (bottom - top + 1) * (right - first + 1);
    if (size > left) continue;
    left -= size;
    for (let r = top; r <= bottom; r++) {
      const row = byNumber.get(r) ?? { number: r, cells: [] };
      if (!byNumber.has(r)) {
        byNumber.set(r, row);
        rows.push(row);
      }
      const columns =
        known.get(row) ??
        new Set(Array.from(placed(row), ([column]) => column));
      known.set(row, columns);
      for (let c = first; c <= right; c++) {
        if (columns.has(c)) continue;
        columns.add(c);
        const address = `${columnLetters(c)}${r}`;
        row.cells = row.cells ?? [];
        const isFirst = r === top && c === first;
        if (!isFirst) covered.add(address);
        row.cells.push(
          isFirst
            ? // Empty, but it can show the highlight of its row or column.
              {
                address,
                type: ExcelJS.ValueType.Null,
                styleId: row.styleId || columnStyle[c],
              }
            : { address, type: ExcelJS.ValueType.String, value: "" }
        );
      }
    }
  }

  /** The last range that began in each column. */
  const owner: (Range | undefined)[] = [];
  let next = 0;
  for (const row of rows.sort((a, b) => a.number - b.number)) {
    const cells = Array.from(placed(row));
    const { number } = row;
    for (; (ranges[next]?.top ?? number + 1) <= number; next++) {
      const range = ranges[next];
      if (range && range.bottom >= number) claim(owner, range, number, used);
    }
    for (const [column, cell] of cells) {
      const range = owner[column];
      if (!range || range.bottom < number) continue;
      if (number === range.top && column === range.left) continue;
      cell.type = ExcelJS.ValueType.String;
      cell.value = "";
      cell.styleId = undefined;
      covered.add(`${columnLetters(column)}${number}`);
    }
  }
  // A note on a covered cell is not shown either.
  const notes = parts.worksheetRels[sheet.sheetNo]?.find(isNotes)?.Target;
  for (const comment of parts.comments[notes ?? ""]?.comments ?? []) {
    if (covered.has(comment.ref)) comment.ref = "";
  }
  return left;
}

/** Each column's style. Of definitions that overlap the first one counts. */
function columnStyles(sheet: RawSheet): (number | undefined)[] {
  const styles: (number | undefined)[] = [];
  let next = 1;
  for (const { min, max, styleId } of (sheet.cols ?? []).toSorted(
    (a, b) => a.min - b.min
  )) {
    next = Math.max(next, min);
    for (; next <= Math.min(max, LAST_COLUMN); next++) styles[next] = styleId;
  }
  return styles;
}

/** The columns with a cell in any row. */
function usedColumns(sheet: RawSheet): number[] {
  const used = new Set<number>();
  for (const row of sheet.rows ?? []) {
    if (row) for (const [column] of placed(row)) used.add(column);
  }
  return [...used];
}

/** Ranges never overlap in a valid file: the first one counts. */
function claim(
  owner: (Range | undefined)[],
  range: Range,
  row: number,
  used: number[]
): void {
  const columns = used.filter((c) => range.left <= c && c <= range.right);
  if (columns.some((c) => (owner[c]?.bottom ?? 0) >= row)) return;
  for (const c of columns) owner[c] = range;
}
