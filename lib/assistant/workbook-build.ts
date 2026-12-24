import ExcelJS from "exceljs";
import { sameName, sheetList } from "./sheet-labels";
import { UPLOAD_LIMITS } from "./upload-types";
import { columnIndex, columnLetters } from "./workbook-address";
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
import type { WorkbookRequest, WorkbookResponse } from "./workbook-worker";

/**
 * A new workbook from a recipe (workbook-recipe.ts): rows copied from the
 * chat's workbooks with their formats, and new rows. The whole recipe is
 * checked and its cells are counted before the first one is written.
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

  const workbook = new ExcelJS.Workbook();
  const leftOut = new LeftOut();
  for (const plan of plans) writeSheet(workbook, plan, leftOut);
  keepLinkTargets(workbook);
  const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
  if (bytes.byteLength > (options.maxBytes ?? MAX_WORKBOOK_BYTES)) {
    return {
      ok: false,
      error: `the file would be larger than ${MAX_WORKBOOK_BYTES / 1024 / 1024} MiB: ${SMALLER}`,
    };
  }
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
    leftOut: leftOut.lines(),
  };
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
      sum +
      (copy ? copy.to_row - copy.from_row + 1 : 0) +
      (rows?.values.length ?? 0),
    header ? 1 : 0
  );

/** The widths the recipe itself gives; copying all columns counts as one. */
const widthsOf = ({ header, blocks }: RecipeSheet) => [
  header?.length ?? 0,
  ...blocks.flatMap(({ copy, rows }) => [
    copy ? copy.columns?.length || 1 : 0,
    ...(rows?.values ?? []).map((values) => values.length),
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
    ({ copy, rows }, b): CopyPlan | RowsPlan | [] => {
      if (rows) return { kind: "rows", ...rows };
      if (!copy) return [];
      const plan = planCopy(copy, opened);
      if (typeof plan !== "string") return plan;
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
): CopyPlan | string {
  const { file_id: fileId, from_row: from, to_row: to } = copy;
  const sheets = opened.get(fileId);
  const file = fileId.slice(0, 100);
  if (sheets === undefined) return `there is no file "${file}" to copy from`;
  if (sheets === null) {
    return `file ${file} cannot be read as a workbook (.xlsx), or is too large to copy from`;
  }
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
  const checked = (columns: (number | null)[]): CopyPlan | string => {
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

/** The first cell of the copy with a date that cannot be read exactly. */
function badDateIn({ source, from, to, columns }: CopyPlan): string | null {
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
  leftOut: LeftOut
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
  for (const block of blocks) {
    if (block.kind === "rows") {
      for (const values of block.values) {
        writeNew(values, block.highlight ? YELLOW : undefined);
      }
      continue;
    }
    writeCopy(sheet, block, next, write, leftOut);
    next += block.to - block.from + 1;
  }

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
  { fileId, source, from, to, columns }: CopyPlan,
  top: number,
  write: (
    row: number,
    column: number,
    value: ExcelJS.CellValue,
    style: Partial<ExcelJS.Style>
  ) => void,
  leftOut: LeftOut
): void {
  const { merges, instead, cutBelow } = mergesOf(source, from, to, columns);
  for (let r = from; r <= to; r++) {
    const row = source.row(r);
    columns.forEach((column, c) => {
      if (column === null) return;
      const master = instead.get(keyOf(r, c));
      const cell: SourceCell | undefined = master
        ? source.row(master.top)(master.left)
        : row(column);
      if (!cell) return;
      const covered = master === null;
      write(top + r - from, c + 1, covered ? null : cell.value, cell.style);
      if (!covered) leftOut.add(fileId, source.label, cell.lost);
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
 * The worker script: its source next to this file in development and tests,
 * the separately built `workbook-worker.js` next to the server bundle in
 * production.
 */
const WORKBOOK_WORKER_URL = new URL(
  import.meta.url.endsWith(".ts")
    ? "./workbook-worker.ts"
    : "./workbook-worker.js",
  import.meta.url
);

/**
 * `buildWorkbook` in a worker thread (workbook-worker.ts) that is terminated
 * after `timeoutMs` or on `signal`: the web app shares this process. The
 * sources' bytes are copied, and stay usable. Rejects when aborted, with the
 * signal's reason, and when the build fails unexpectedly.
 */
export function runWorkbookBuild(
  recipe: Recipe,
  sources: ReadonlyMap<string, Uint8Array>,
  options: { timeoutMs?: number; signal?: AbortSignal; workerUrl?: URL } = {}
): Promise<BuildResult> {
  const { signal } = options;
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(options.workerUrl ?? WORKBOOK_WORKER_URL);
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      worker.terminate();
    };
    const abort = () => {
      done();
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      done();
      resolve({
        ok: false,
        error: `the workbook was not finished in time: ${SMALLER}`,
      });
    }, options.timeoutMs ?? BUILD_TIMEOUT_MS);
    signal?.addEventListener("abort", abort);
    worker.onmessage = (event: MessageEvent<WorkbookResponse>) => {
      done();
      if ("failed" in event.data) reject(new Error(event.data.failed));
      else resolve(event.data);
    };
    worker.onerror = () => {
      done();
      reject(new Error("the workbook worker failed"));
    };
    // Also after terminate(), when the promise is long settled.
    worker.addEventListener("close", () => {
      done();
      reject(new Error("the workbook worker ended without an answer"));
    });
    const copies = Array.from(
      sources,
      ([id, bytes]) => [id, new Uint8Array(bytes)] as const
    );
    const request: WorkbookRequest = { recipe, sources: copies };
    worker.postMessage(
      request,
      copies.map(([, bytes]) => bytes.buffer)
    );
  });
}
