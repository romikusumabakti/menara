import ExcelJS from "exceljs";
import { sameName, sheetList } from "./sheet-labels";
import { UPLOAD_LIMITS } from "./upload-types";
import { columnIndex, columnLetters } from "./workbook-address";
import { hiddenCells, shownCells } from "./workbook-hidden";
import {
  MAX_SHEET_COLUMNS,
  MAX_SHEET_ROWS,
  MAX_WORKBOOK_CELLS,
  problemText,
  type Recipe,
  type RecipeSheet,
} from "./workbook-recipe";
import {
  openSource,
  type SourceCell,
  type SourceSheet,
} from "./workbook-source";
import {
  askWorkbookWorker,
  type ThreadOptions,
  WorkbookTimeoutError,
} from "./workbook-thread";

/**
 * A new workbook from a recipe (workbook-recipe.ts): rows copied from the
 * chat's workbooks with their formats, and new rows. The whole recipe is
 * checked and its cells are counted before the first one is written. A copy
 * that would show what read_upload hides in its source is refused.
 */

export type BuildResult =
  | {
      ok: true;
      bytes: Uint8Array;
      sheets: {
        name: string;
        /** Every row written: the header when one was given, copied and new. */
        rows: number;
        copied: { file_id: string; rows: number }[];
        new: number;
      }[];
      /** What the copied sheets have and the new file has not. */
      leftOut: string[];
    }
  | { ok: false; error: string };

export const MAX_WORKBOOK_BYTES = UPLOAD_LIMITS.other;
/** Wall-clock bound of one build; the worker is then killed. */
export const BUILD_TIMEOUT_MS = 60_000;

const SMALLER = "copy fewer rows or columns, or make two files";
const count = (n: number) => n.toLocaleString("en-US");

/** Builds in this thread; `runWorkbookBuild` does it in a worker. */
export async function buildWorkbook(
  recipe: Recipe,
  sources: ReadonlyMap<string, Uint8Array>,
  options: { maxBytes?: number } = {}
): Promise<BuildResult> {
  const early = sizeProblems(
    recipe.sheets.map((sheet) => ({
      name: sheet.name,
      rows: rowsOf(sheet),
      width: Math.max(...widthsOf(sheet)),
    }))
  );
  if (early.length > 0) return { ok: false, error: problemText(early) };

  const opened = new Map<string, SourceSheet[] | null>();
  for (const { blocks } of recipe.sheets) {
    for (const { copy } of blocks) {
      const bytes = copy && sources.get(copy.file_id);
      if (!bytes || opened.has(copy.file_id)) continue;
      opened.set(copy.file_id, await openSource(bytes));
    }
  }
  const problems: string[] = [];
  const plans = recipe.sheets.map((sheet) => {
    const { plan, errors } = planSheet(sheet, opened);
    problems.push(...errors);
    return plan;
  });
  if (problems.length === 0) problems.push(...sizeProblems(plans));
  if (problems.length > 0) return { ok: false, error: problemText(problems) };

  const hidden = new Map<string, HiddenIn>();
  for (const fileId of opened.keys()) {
    try {
      hidden.set(fileId, await hiddenCells(knownOf(sources, fileId)));
    } catch {
      return { ok: false, error: unreadable(fileId) };
    }
  }

  const workbook = new ExcelJS.Workbook();
  const notes = { leftOut: new LeftOut(), hidden, copies: [] as HiddenCopy[] };
  plans.forEach((plan, s) => {
    writeSheet(workbook, plan, s, notes);
  });
  keepLinkTargets(workbook);
  const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
  if (bytes.byteLength > (options.maxBytes ?? MAX_WORKBOOK_BYTES)) {
    return {
      ok: false,
      error: `the file would be larger than ${MAX_WORKBOOK_BYTES / 1024 / 1024} MiB: ${SMALLER}`,
    };
  }
  const revealed = await revealedBy(bytes, sources, plans, notes.copies);
  if (revealed.length > 0) return { ok: false, error: problemText(revealed) };
  return {
    ok: true,
    bytes,
    sheets: plans.map(({ name, rows, blocks }) => {
      const copied = new Map<string, number>();
      let added = 0;
      for (const block of blocks) {
        if (block.kind === "rows") added += block.values.length;
        else {
          const { fileId, from, to } = block;
          copied.set(fileId, (copied.get(fileId) ?? 0) + to - from + 1);
        }
      }
      return {
        name,
        rows,
        copied: Array.from(copied, ([file_id, n]) => ({ file_id, rows: n })),
        new: added,
      };
    }),
    leftOut: notes.leftOut.lines(),
  };
}

// --- hidden cells -----------------------------------------------------------

type HiddenIn = Awaited<ReturnType<typeof hiddenCells>>;

/** A cell that read_upload hides in its source, and where it was copied. */
type HiddenCopy = {
  /** Of the new workbook, by index. */
  sheet: number;
  block: number;
  row: number;
  column: number;
  source: { row: number; column: number };
};

/** Notes on the copies, made while they are written. */
type CopyNotes = {
  leftOut: LeftOut;
  hidden: ReadonlyMap<string, HiddenIn>;
  copies: HiddenCopy[];
};

/** Ranges of rows named for one block. */
const MAX_NAMED_RANGES = 20;

/** The blocks whose copy would show what is hidden in the source. */
async function revealedBy(
  bytes: Uint8Array,
  sources: ReadonlyMap<string, Uint8Array>,
  plans: SheetPlan[],
  copies: HiddenCopy[]
): Promise<string[]> {
  if (copies.length === 0) return [];
  const isShown = await shownCells(bytes);
  type Revealed = { where: string; rows: Set<number>; byNote: Set<number> };
  const blocks = new Map<CopyPlan, Revealed>();
  const withoutNotes = new Map<string, HiddenIn>();
  for (const { sheet, block, row, column, source } of copies) {
    const plan = plans[sheet];
    const copy = plan?.blocks[block];
    if (copy?.kind !== "copy" || !isShown(sheet, row, column)) continue;
    const { fileId } = copy;
    const isHidden =
      withoutNotes.get(fileId) ??
      (await hiddenCells(knownOf(sources, fileId), { notes: false }));
    withoutNotes.set(fileId, isHidden);
    const known = blocks.get(copy) ?? {
      where: `sheet "${plan?.name}", block ${block + 1}`,
      rows: new Set(),
      byNote: new Set(),
    };
    blocks.set(copy, known);
    // A note is not copied: no copy of the row can hide what it hides.
    const why = isHidden(copy.source.label, source.row, source.column)
      ? known.rows
      : known.byNote;
    why.add(source.row);
  }
  return Array.from(
    blocks,
    ([{ fileId, source, highlight }, { where, rows, byNote }]) => {
      const reasons: string[] = [];
      if (rows.size > 0) {
        reasons.push(
          `in rows ${rangesOf([...rows])}, and this copy would show part of it. Copy the rows with all their columns in place and, for a private key, every hidden row from its first to its last, or leave these rows out${highlight ? "; if they are whole already, set highlight to false" : ""}`
        );
      }
      if (byNote.size > 0) {
        reasons.push(
          `in rows ${rangesOf([...byNote])} because of a note, and notes are not copied. Leave these rows out`
        );
      }
      return `${where}: in "${source.label}" of file ${fileId}, read_upload hides a credential or private key ${reasons.join(". It also hides one ")}`;
    }
  );
}

/** What was prepared for each file of the recipe. */
function knownOf<T>(files: ReadonlyMap<string, T>, fileId: string): T {
  const known = files.get(fileId);
  if (known === undefined) throw new Error("a source was not prepared");
  return known;
}

/** `3-5, 9`, the first ones when there are many. */
function rangesOf(rows: number[]): string {
  const ranges: [number, number][] = [];
  for (const row of rows.sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && last[1] === row - 1) last[1] = row;
    else ranges.push([row, row]);
  }
  const more = ranges.length - MAX_NAMED_RANGES;
  const named = ranges
    .slice(0, MAX_NAMED_RANGES)
    .map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`));
  return `${named.join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}

// --- checking ---------------------------------------------------------------

type CopyPlan = {
  kind: "copy";
  fileId: string;
  source: SourceSheet;
  from: number;
  to: number;
  /** The source's column for each column written. */
  columns: (number | null)[];
  highlight: boolean;
};
type RowsPlan = {
  kind: "rows";
  values: ExcelJS.CellValue[][];
  highlight: boolean;
};
type SheetPlan = {
  name: string;
  header: string[] | null;
  blocks: (CopyPlan | RowsPlan)[];
  rows: number;
  width: number;
};

const rowsOf = ({ header, blocks }: RecipeSheet) =>
  blocks.reduce(
    (sum, { copy, rows }) =>
      sum + (copy ? copy.to_row - copy.from_row + 1 : 0) + (rows?.length ?? 0),
    header ? 1 : 0
  );

/** The widths the recipe itself gives; copying all columns counts as one. */
const widthsOf = ({ header, blocks }: RecipeSheet) => [
  header?.length ?? 0,
  ...blocks.flatMap(({ copy, rows }) => [
    copy ? copy.columns?.length || 1 : 0,
    ...(rows ?? []).map((values) => values.length),
  ]),
];

function sizeProblems(
  sheets: { name: string; rows: number; width: number }[]
): string[] {
  const problems = sheets.flatMap(({ name, rows, width }) => {
    if (rows > MAX_SHEET_ROWS) {
      return `sheet "${name}": ${count(rows)} rows: at most ${count(MAX_SHEET_ROWS)} in a sheet`;
    }
    return rows * width === 0
      ? `sheet "${name}": there is nothing to write`
      : [];
  });
  const cells = sheets.reduce((sum, { rows, width }) => sum + rows * width, 0);
  return problems.length === 0 && cells > MAX_WORKBOOK_CELLS
    ? [
        `${count(cells)} cells: at most ${count(MAX_WORKBOOK_CELLS)} in a workbook`,
      ]
    : problems;
}

function planSheet(
  sheet: RecipeSheet,
  opened: ReadonlyMap<string, SourceSheet[] | null>
): { plan: SheetPlan; errors: string[] } {
  const errors: string[] = [];
  const blocks = sheet.blocks.flatMap(
    ({ copy, rows, highlight }, b): CopyPlan | RowsPlan | [] => {
      if (rows) return { kind: "rows", values: rows, highlight };
      if (!copy) return [];
      const plan = planCopy(copy, opened);
      if (typeof plan !== "string") return { ...plan, highlight };
      errors.push(`sheet "${sheet.name}", block ${b + 1}: ${plan}`);
      return [];
    }
  );
  const width = Math.max(
    ...widthsOf(sheet),
    ...blocks.map((block) => (block.kind === "copy" ? block.columns.length : 0))
  );
  const { name, header } = sheet;
  return { plan: { name, header, blocks, rows: rowsOf(sheet), width }, errors };
}

/** The copy with its source, or what is wrong with it. */
function planCopy(
  copy: NonNullable<RecipeSheet["blocks"][number]["copy"]>,
  opened: ReadonlyMap<string, SourceSheet[] | null>
): Omit<CopyPlan, "highlight"> | string {
  const { file_id: fileId, from_row: from, to_row: to } = copy;
  const sheets = opened.get(fileId);
  const file = fileId.slice(0, 100);
  if (sheets === undefined) return `there is no file "${file}" to copy from`;
  if (sheets === null) return unreadable(file);
  const source = sheets.find(
    ({ label }) => sameName(label) === sameName(copy.sheet)
  );
  if (!source) {
    return `file ${file} has no sheet "${copy.sheet.slice(0, 100)}". ${sheetList(sheets)}`;
  }
  const { label, rowCount, columnCount } = source;
  if (to > source.lastRow) {
    return `rows ${from} to ${to} are outside "${label}" (${rowCount} ${rowCount === 1 ? "row" : "rows"})`;
  }
  const base = { kind: "copy" as const, fileId, source, from, to };
  const checked = (columns: (number | null)[]) => {
    const plan = { ...base, columns };
    const bad = badDateIn(plan);
    return bad
      ? `the date in cell ${bad} of "${label}" cannot be copied exactly: leave out its row or its column`
      : plan;
  };
  if (!copy.columns?.length) {
    if (columnCount > MAX_SHEET_COLUMNS) {
      return `"${label}" has ${count(columnCount)} columns: name at most ${MAX_SHEET_COLUMNS} of them in columns`;
    }
    const columns = Array.from({ length: columnCount }, (_, c) => c + 1);
    return checked(columns);
  }
  const columns = copy.columns.map((letters) =>
    letters === null ? null : columnIndex(letters.trim()) + 1
  );
  const past = columns.findIndex((column) => (column ?? 0) > columnCount);
  if (past >= 0) {
    return `"${label}" has nothing in column ${copy.columns[past]?.trim().toUpperCase()} (it has ${columnCount} ${columnCount === 1 ? "column" : "columns"}); give null for an empty column`;
  }
  return checked(columns);
}

const unreadable = (file: string) =>
  `file ${file} cannot be read as a workbook (.xlsx), or is too large to copy from`;

/** The first cell of the copy with a date that cannot be read exactly. */
function badDateIn({
  source,
  from,
  to,
  columns,
}: Omit<CopyPlan, "highlight">): string | null {
  if (source.badDates.length === 0) return null;
  const { instead } = mergesOf(source, from, to, columns);
  const read = new Set(
    Array.from(instead.values(), (cell) => cell && `${cell.top}:${cell.left}`)
  );
  const bad = source.badDates.find(
    ({ row, column }) =>
      read.has(`${row}:${column}`) ||
      (row >= from &&
        row <= to &&
        columns.some((own, c) => own === column && !instead.has(keyOf(row, c))))
  );
  return bad ? `${columnLetters(bad.column)}${bad.row}` : null;
}

// --- writing ----------------------------------------------------------------

const YELLOW: ExcelJS.Fill = {
  type: "pattern",
  pattern: "solid",
  fgColor: { argb: "FFFFFF00" },
};
const ONLY_YELLOW = { fill: YELLOW };
/** exceljs's own; a bold font has to name it again. */
const DEFAULT_FONT = { name: "Calibri", size: 11 };
/** Bounds of a column's width that comes from its content. */
const MIN_WIDTH = 10;
const MAX_WIDTH = 60;
/** Room for the filter's button, and the most a number is taken to need. */
const WIDTH_MARGIN = 2;
const MAX_NUMBER_WIDTH = 20;

function writeSheet(
  workbook: ExcelJS.Workbook,
  { name, header, blocks, rows, width }: SheetPlan,
  index: number,
  notes: CopyNotes
): void {
  const sheet = workbook.addWorksheet(name, {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  const longest = new Array<number>(width).fill(0);
  const write = (
    row: number,
    column: number,
    value: ExcelJS.CellValue,
    style: Partial<ExcelJS.Style>
  ) => {
    const cell = sheet.getRow(row).getCell(column);
    cell.value = escaped(value);
    // Always a whole style: cells share the objects in it.
    cell.style =
      row === 1
        ? { ...style, font: { ...DEFAULT_FONT, ...style.font, bold: true } }
        : style;
    longest[column - 1] = Math.max(
      longest[column - 1] ?? 0,
      lengthOf(value, style)
    );
  };

  let next = 1;
  const writeNew = (values: ExcelJS.CellValue[], fill?: ExcelJS.Fill) => {
    // Excel's own line break in a cell is \n alone.
    const texts = values.map((value) =>
      typeof value === "string" ? value.replaceAll("\r\n", "\n") : value
    );
    const style = { alignment: { wrapText: true }, ...(fill && { fill }) };
    const cells = fill ? width : values.length;
    for (let c = 1; c <= cells; c++) {
      write(
        next,
        c,
        texts[c - 1] === "" ? null : (texts[c - 1] ?? null),
        style
      );
    }
    next++;
  };
  if (header) writeNew(header);
  blocks.forEach((block, b) => {
    if (block.kind === "rows") {
      for (const values of block.values) {
        writeNew(values, block.highlight ? YELLOW : undefined);
      }
      return;
    }
    const place = { sheet: index, block: b, top: next, width };
    writeCopy(sheet, block, place, write, notes);
    next += block.to - block.from + 1;
  });

  const first = blocks.find((block) => block.kind === "copy");
  longest.forEach((length, c) => {
    const from = first?.columns[c];
    sheet.getColumn(c + 1).width =
      (from ? first?.source.width(from) : undefined) ??
      Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, length + WIDTH_MARGIN));
  });
  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: rows, column: width },
  };
}

/** Characters XML has no place for, and the return it takes for a new line. */
const UNSAFE = "[^\\P{Cc}\\t\\n]|\\p{Cs}|[\\uFFFE\\uFFFF]";
const TO_ESCAPE = new RegExp(
  `_(?=x[\\dA-Fa-f]{4}(?:_|${UNSAFE}))|${UNSAFE}`,
  "gu"
);

/**
 * The value with its texts as a workbook's XML has them: `_x0007_` is a
 * character by its code there, so a text that looks like one is escaped too.
 */
function escaped(value: ExcelJS.CellValue): ExcelJS.CellValue {
  if (typeof value === "string") {
    return value.replace(
      TO_ESCAPE,
      (char) =>
        `_x${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}_`
    );
  }
  if (typeof value !== "object" || value === null) return value;
  if ("richText" in value) {
    return {
      richText: value.richText.map((run) => ({
        ...run,
        text: escaped(run.text) as string,
      })),
    };
  }
  return "hyperlink" in value
    ? { ...value, text: escaped(value.text) as string }
    : value;
}

/**
 * exceljs takes a link that ends like `Login!B7` for a place in the new
 * workbook, and writes the whole address as that place too. Every link here
 * goes out of the workbook, so none has one.
 */
function keepLinkTargets(workbook: ExcelJS.Workbook): void {
  type Zip = { append: (data: unknown, options: { name: string }) => void };
  const xlsx = workbook.xlsx as unknown as {
    addWorksheets: (zip: Zip, model: unknown) => Promise<void>;
  };
  const addWorksheets = xlsx.addWorksheets.bind(xlsx);
  xlsx.addWorksheets = (zip, model) =>
    addWorksheets(
      {
        append: (data, options) =>
          zip.append(
            typeof data === "string"
              ? data.replace(/(<hyperlink (?:[^>]* )?)location="[^"]*"/g, "$1")
              : data,
            options
          ),
      },
      model
    );
}

/** The characters of the value's longest line. */
function lengthOf(
  value: ExcelJS.CellValue,
  { numFmt }: Partial<ExcelJS.Style>
): number {
  if (typeof value === "number") {
    const length = Math.max(String(value).length, numFmt?.length ?? 0);
    return Math.min(MAX_NUMBER_WIDTH, length);
  }
  const text = textOf(value);
  return text.length <= MIN_WIDTH
    ? text.length
    : Math.max(...text.split("\n", 1000).map((line) => line.length));
}

function textOf(value: unknown): string {
  if (typeof value !== "object" || value === null) return String(value ?? "");
  if ("richText" in value) {
    return (value as ExcelJS.CellRichTextValue).richText
      .map(({ text }) => text)
      .join("");
  }
  return "text" in value ? textOf(value.text) : "";
}

/** The block's rows, from row `top` of the new sheet down. */
function writeCopy(
  sheet: ExcelJS.Worksheet,
  { fileId, source, from, to, columns, highlight }: CopyPlan,
  {
    top,
    width,
    ...place
  }: { sheet: number; block: number; top: number; width: number },
  write: (
    row: number,
    column: number,
    value: ExcelJS.CellValue,
    style: Partial<ExcelJS.Style>
  ) => void,
  { leftOut, hidden, copies }: CopyNotes
): void {
  const { merges, instead, cutBelow } = mergesOf(source, from, to, columns);
  const isHidden = knownOf(hidden, fileId);
  /** Cells with the same format go on sharing it. */
  const yellow = new Map<unknown, Partial<ExcelJS.Style>>();
  const styleOf = (style: Partial<ExcelJS.Style>) => {
    if (!highlight) return style;
    const known = yellow.get(style) ?? { ...style, fill: YELLOW };
    yellow.set(style, known);
    return known;
  };
  for (let r = from; r <= to; r++) {
    const row = source.row(r);
    if (highlight) {
      for (let c = 1; c <= width; c++)
        write(top + r - from, c, null, ONLY_YELLOW);
    }
    columns.forEach((column, c) => {
      if (column === null) return;
      const master = instead.get(keyOf(r, c));
      const cell: SourceCell | undefined = master
        ? source.row(master.top)(master.left)
        : row(column);
      if (!cell) return;
      const covered = master === null;
      const at = { row: top + r - from, column: c + 1 };
      const value = covered ? null : cell.value;
      write(at.row, at.column, value, styleOf(cell.style));
      if (covered) return;
      leftOut.add(fileId, source.label, cell.lost);
      const origin = { row: master?.top ?? r, column: master?.left ?? column };
      if (value !== null && isHidden(source.label, origin.row, origin.column)) {
        copies.push({ ...place, ...at, source: origin });
      }
    });
  }
  for (const { row, column, bottom, right } of merges) {
    const first = sheet.getRow(top + row - from).getCell(column + 1);
    for (let r = row; r <= bottom; r++) {
      for (let c = column; c <= right; c++) {
        if (r === row && c === column) continue;
        // Not sheet.mergeCells: it compares each range with all others.
        sheet
          .getRow(top + r - from)
          .getCell(c + 1)
          .merge(first, true);
      }
    }
  }
  leftOut.addSheet(fileId, source, cutBelow);
}

const keyOf = (row: number, c: number) => row * MAX_SHEET_COLUMNS + c;

/**
 * The merged ranges that are copied whole, and what stands in a range's cells
 * `instead` of their own content, by `keyOf` the source's row and the new
 * column: nothing (null), or the range's value, in the first copied cell.
 * `cutBelow` has the last rows of ranges that are only cut below the sheet's
 * last row with content, where nobody sees that they go on.
 */
function mergesOf(
  source: SourceSheet,
  from: number,
  to: number,
  columns: (number | null)[]
) {
  const merges: {
    row: number;
    column: number;
    bottom: number;
    right: number;
  }[] = [];
  const instead = new Map<number, { top: number; left: number } | null>();
  const cutBelow: number[] = [];
  for (const range of source.merges) {
    const top = Math.max(range.top, from);
    const bottom = Math.min(range.bottom, to);
    const inside = columns.flatMap((column, c) =>
      column !== null && column >= range.left && column <= range.right ? c : []
    );
    const [first] = inside;
    if (top > bottom || first === undefined) continue;
    // Ranges never overlap in a valid file: the first one counts.
    if (inside.some((c) => overlaps(instead, top, bottom, c))) continue;

    const width = range.right - range.left + 1;
    const wide =
      top === range.top
        ? inside.filter((c) =>
            Array.from({ length: width }).every(
              (_, i) => columns[c + i] === range.left + i
            )
          )
        : [];
    const whole = bottom === range.bottom ? wide : [];
    if (wide.length > whole.length && bottom >= source.rowCount) {
      cutBelow.push(range.bottom);
    }
    for (let r = top; r <= bottom; r++) {
      for (const c of inside) instead.set(keyOf(r, c), null);
    }
    for (const c of whole.length > 0 ? whole : [first]) {
      instead.set(keyOf(top, c), range);
    }
    for (const c of whole) {
      merges.push({ row: top, column: c, bottom, right: c + width - 1 });
    }
  }
  return { merges, instead, cutBelow };
}

function overlaps(
  taken: ReadonlyMap<number, unknown>,
  top: number,
  bottom: number,
  c: number
): boolean {
  for (let r = top; r <= bottom; r++) if (taken.has(keyOf(r, c))) return true;
  return false;
}

/** What is not copied, once per source sheet. */
class LeftOut {
  private readonly sheets = new Map<
    string,
    {
      kinds: string[];
      values: number;
      links: number;
      formats: number[];
      cutBelow: number[];
    }
  >();

  private of(fileId: string, label: string) {
    const place = `"${label}" of file ${fileId}`;
    const known = this.sheets.get(place) ?? {
      kinds: [],
      values: 0,
      links: 0,
      formats: [],
      cutBelow: [],
    };
    this.sheets.set(place, known);
    return known;
  }

  add(fileId: string, label: string, lost: SourceCell["lost"]): void {
    if (!lost.value && !lost.link && lost.format === null) return;
    const sheet = this.of(fileId, label);
    if (lost.value) sheet.values++;
    if (lost.link) sheet.links++;
    if (lost.format !== null) sheet.formats.push(lost.format);
  }

  addSheet(fileId: string, source: SourceSheet, cutBelow: number[]): void {
    const sheet = this.of(fileId, source.label);
    sheet.kinds = source.notCopied;
    sheet.cutBelow = sheet.cutBelow.concat(cutBelow);
  }

  lines(): string[] {
    return Array.from(this.sheets, ([place, sheet]) => {
      const { kinds, values, links, formats, cutBelow } = sheet;
      const lines: string[] = [];
      if (kinds.length > 0) lines.push(`${kinds.join(", ")} in ${place}`);
      if (values > 0) {
        lines.push(
          `the value of ${counted(values, "formula cell")} in ${place}: the file holds none, so ${values === 1 ? "it is" : "they are"} empty`
        );
      }
      if (links > 0) {
        lines.push(
          `${counted(links, "link")} in ${place}: only a link from text to an address outside the workbook is copied`
        );
      }
      if (formats.length > 0) {
        const ids = [...new Set(formats)].join(", ");
        lines.push(
          `the number format of ${counted(formats.length, "cell")} in ${place}: the file only gives its number (${ids}), whose meaning depends on the language`
        );
      }
      if (cutBelow.length > 0) {
        const one = cutBelow.length === 1;
        const end = cutBelow.reduce((a, b) => Math.max(a, b));
        const hint =
          end > MAX_SHEET_ROWS
            ? ""
            : `: copy to row ${end} to keep ${one ? "it" : "them"}`;
        lines.push(
          `${counted(cutBelow.length, "merged range")} in ${place}, which ${one ? "goes" : "go"} on below the last row with content${hint}`
        );
      }
      return lines;
    }).flat();
  }
}

const counted = (n: number, what: string) =>
  `${count(n)} ${what}${n === 1 ? "" : "s"}`;

// --- in a worker ------------------------------------------------------------

/**
 * `buildWorkbook` in a worker thread (workbook-thread.ts) that is terminated
 * after `timeoutMs` or on `signal`. The sources' bytes are copied, and stay
 * usable. Rejects when aborted, with the signal's reason, and when the build
 * fails unexpectedly.
 */
export async function runWorkbookBuild(
  recipe: Recipe,
  sources: ReadonlyMap<string, Uint8Array>,
  options: Partial<ThreadOptions> = {}
): Promise<BuildResult> {
  const prepare = () => {
    const copies = Array.from(
      sources,
      ([id, bytes]) => [id, new Uint8Array(bytes)] as const
    );
    return {
      request: { kind: "build" as const, recipe, sources: copies },
      moved: copies.map(([, bytes]) => bytes.buffer),
    };
  };
  try {
    return await askWorkbookWorker("build", prepare, {
      timeoutMs: BUILD_TIMEOUT_MS,
      ...options,
    });
  } catch (error) {
    if (!(error instanceof WorkbookTimeoutError)) throw error;
    return {
      ok: false,
      error: `the workbook was not finished in time: ${SMALLER}`,
    };
  }
}
