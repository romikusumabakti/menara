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
/** A quoted attribute can hold the > that would end a tag. */
const WHOLE_TAG = /^<(?:[^"'>]|"[^"]*"|'[^']*')*>/;
const CELL_TAG = /<c\s(?:[^"'>]|"[^"]*"|'[^']*')*>/g;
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
    let room = MAX_ADDED_CELLS;
    for (const sheet of parts.worksheets) {
      const marks = parts.marks[sheet.sheetNo];
      for (const row of sheet.rows ?? []) {
        for (const cell of row?.cells ?? []) if (cell) fixValue(cell, marks);
      }
      sheet.cols = sheet.cols?.filter(({ min }) => min <= LAST_COLUMN);
      for (const col of sheet.cols ?? []) {
        col.max = Math.min(col.max, LAST_COLUMN);
      }
      room = coverMerged(sheet, parts, room);
    }
    return true;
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
  xlsx._processWorksheetRelsEntry = async (xml, parts, sheetNo) => {
    await parseRels(xml, parts, sheetNo);
    const rels = relativeRels(parts.worksheetRels[sheetNo] ?? []);
    parts.worksheetRels[sheetNo] = rels;
    for (const { Type, Target } of rels) {
      const name = /^\.\.\/(.+)\.xml$/.exec(Target)?.[1];
      if (!name || !Type.endsWith("/comments")) continue;
      // exceljs reads these itself.
      if (/^comments\d+$/.test(name) || parts.comments[Target]) continue;
      partText ??= zipTexts(bytes);
      const notes = partText(`xl/${name}.xml`);
      if (notes === null) continue;
      await xlsx._processCommentEntry([withRuns(notes)], parts, name);
    }
  };
  xlsx.reconcile = (parts, options) => {
    parts.marks = marks;
    parts.definedNames = [];
    if (clean(parts)) reconcile(parts, options);
  };
  await workbook.xlsx.load(
    // exceljs's typings predate the generic Buffer; the bytes are a plain view.
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) as never,
    { ignoreNodes: ["conditionalFormatting", "dataValidations", "extLst"] }
  );
  return workbook;
}

/**
 * A sheet's relationships with the targets exceljs knows its parts by. A
 * drawing of the notes' boxes is left out: exceljs fails on one with a name
 * it does not expect, and only the notes' text is read.
 */
function relativeRels(rels: Relationship[]): Relationship[] {
  return rels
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
    .flatMap((ref) => rangeOf(ref) ?? [])
    .sort((a, b) => a.top - b.top);
  sheet.mergeCells = undefined;
  if (ranges.length === 0) return room;
  const rows = (sheet.rows ?? []).filter(Boolean);
  sheet.rows = rows;

  const byNumber = new Map(rows.map((row) => [row.number, row]));
  const known = new Map<RawRow, Set<number>>();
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
        row.cells.push(
          r === top && c === first
            ? // Empty, but it can show the highlight of its row or column.
              {
                address,
                type: ExcelJS.ValueType.Null,
                styleId: row.styleId || columnStyle(sheet, c),
              }
            : { address, type: ExcelJS.ValueType.String, value: "" }
        );
      }
    }
  }

  const covered = new Set<string>();
  /** The last range that began in each column. */
  const owner: (Range | undefined)[] = [];
  let next = 0;
  for (const row of rows.sort((a, b) => a.number - b.number)) {
    const cells = Array.from(placed(row));
    const { number } = row;
    for (; (ranges[next]?.top ?? number + 1) <= number; next++) {
      const range = ranges[next];
      if (range && range.bottom >= number) claim(owner, range, number);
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
  for (const { Type, Target } of parts.worksheetRels[sheet.sheetNo] ?? []) {
    if (!Type.endsWith("/comments")) continue;
    for (const comment of parts.comments[Target]?.comments ?? []) {
      if (covered.has(comment.ref)) comment.ref = "";
    }
  }
  return left;
}

const columnStyle = (sheet: RawSheet, column: number) =>
  sheet.cols?.find(({ min, max }) => min <= column && column <= max)?.styleId;

/** Ranges never overlap in a valid file: the first one counts. */
function claim(owner: (Range | undefined)[], range: Range, row: number): void {
  const right = Math.min(range.right, LAST_COLUMN);
  for (let c = range.left; c <= right; c++) {
    if ((owner[c]?.bottom ?? 0) >= row) return;
  }
  for (let c = range.left; c <= right; c++) owner[c] = range;
}
