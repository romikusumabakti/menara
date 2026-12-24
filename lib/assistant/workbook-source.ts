import ExcelJS from "exceljs";
import { isYellowFill } from "./attachment-text";
import { sheetLabels } from "./sheet-labels";
import { formatKind, isoDate, numberFormats } from "./workbook-formats";
import { MAX_SHEET_COLUMNS } from "./workbook-recipe";
import { columnIndex, columnLetters } from "./workbook-text";
import { zipPartText, zipWithinBounds } from "./zip-bounds";

/**
 * A workbook to copy rows from. exceljs parses the file, but its own workbook
 * is not used: it makes a cell object for every cell of a merged range, a
 * defined name and a data validation (a hostile file has billions), rounds
 * numbers it takes for dates, and loses formula results such as 0. The parsed
 * parts are taken before that step (`readParts`) and read here, a cell only
 * when it is copied.
 */

export type SourceCell = {
  value: ExcelJS.CellValue;
  /** Never changed once made: cells with the same format share it. */
  style: Partial<ExcelJS.Style>;
  /** What the source has here and the copy has not. */
  lost: {
    value: boolean;
    link: boolean;
    /** The id of a number format the file does not say more about. */
    format: number | null;
  };
};

/** Rows and columns from 1, all included. */
export type Range = {
  top: number;
  left: number;
  bottom: number;
  right: number;
};

export type SourceSheet = {
  /** The name read_upload shows. */
  label: string;
  /** The last row with content, as read_upload counts it. */
  rowCount: number;
  /** `rowCount`, or the end of a merged range that goes on below it. */
  lastRow: number;
  /** The last column with content or in a merged range. */
  columnCount: number;
  /** The row's cells, by column. */
  row: (number: number) => (column: number) => SourceCell | undefined;
  /** Cells with a date that cannot be copied exactly. */
  badDates: { row: number; column: number }[];
  merges: Range[];
  /** The column's own width, if it has one. */
  width: (column: number) => number | undefined;
  /** Kinds of content the sheet has that are never copied. */
  notCopied: string[];
};

/** The sheets, or null when the file is no workbook or past zip-bounds.ts. */
export async function openSource(
  bytes: Uint8Array
): Promise<SourceSheet[] | null> {
  if (!(await zipWithinBounds(bytes))) return null;
  try {
    const parts = await readParts(bytes);
    const sheets = namedSheets(parts);
    const labels = sheetLabels(sheets.map(({ name }) => name));
    const styleOf = styleReader(
      parts,
      numberFormats(zipPartText(bytes, "xl/styles.xml") ?? "")
    );
    return sheets.map(({ raw }, i) =>
      sourceSheet(raw, labels[i] ?? "", parts, styleOf)
    );
  } catch {
    return null;
  }
}

// --- what exceljs parses, by its internal names -----------------------------

type RawCell = {
  address?: string;
  type: ExcelJS.ValueType;
  styleId?: number;
  /** For a shared string its index, a number. */
  value?: unknown;
  /** A formula's last value. */
  result?: unknown;
};
type RawRow = { number: number; cells?: RawCell[] };
type RawSheet = {
  sheetNo: string;
  rows?: RawRow[];
  cols?: { min: number; max: number; width?: number }[];
  mergeCells?: string[];
  hyperlinks?: {
    address: string;
    rId?: string;
    tooltip?: string;
    /** The place in the workbook, or in the file the link goes to. */
    target?: string;
  }[];
};
type Relationship = { Id: string; Type: string; Target: string };
type Parts = {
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
  reconcile: (parts: Parts) => void;
};

/** Content that is only looked for: exceljs would expand or keep it. */
const MARKS = {
  "conditional formats": /<(?:\w+:)?conditionalFormatting\b/,
  "data validation": /<(?:\w+:)?dataValidation\b/,
};
/** exceljs reads an ISO date as a number, its year. */
const ISO_DATES = "ISO dates";
const ISO_TYPE = /(\st\s*=\s*)(["'])d\2/;

async function readParts(bytes: Uint8Array): Promise<Parts> {
  const workbook = new ExcelJS.Workbook();
  const xlsx = workbook.xlsx as unknown as Internals;
  const parseSheet = xlsx._processWorksheetEntry.bind(xlsx);
  const marks: Parts["marks"] = {};
  let kept: Parts | undefined;
  xlsx._processWorksheetEntry = (xml, parts, sheetNo, options, path) => {
    const found = new Set<string>();
    marks[sheetNo] = found;
    return parseSheet(marked(xml, found), parts, sheetNo, options, path);
  };
  // The step from the parsed parts to exceljs's workbook, which gets nothing.
  xlsx.reconcile = (parts) => {
    kept = { ...parts, marks };
    parts.worksheets = [];
    parts.definedNames = [];
  };
  await workbook.xlsx.load(
    // exceljs's typings predate the generic Buffer; the bytes are a plain view.
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) as never,
    { ignoreNodes: ["conditionalFormatting", "dataValidations", "extLst"] }
  );
  if (!kept) throw new Error("exceljs did not hand over the parsed parts");
  return kept;
}

/**
 * The XML with the MARKS in it added to `found`, and its ISO dates given the
 * type of errors, whose text exceljs keeps as it is. Tags are never cut
 * between two chunks.
 */
async function* marked(xml: AsyncIterable<string>, found: Set<string>) {
  let rest = "";
  for await (const chunk of xml) {
    let text = rest + chunk;
    const tag = text.lastIndexOf("<");
    const cut = tag >= 0 && !text.includes(">", tag) ? tag : text.length;
    rest = text.slice(cut);
    text = text.slice(0, cut);
    for (const [kind, mark] of Object.entries(MARKS)) {
      if (mark.test(text)) found.add(kind);
    }
    if (ISO_TYPE.test(text)) {
      text = text.replace(/<c\s[^>]*>/g, (cell) => {
        if (!ISO_TYPE.test(cell)) return cell;
        found.add(ISO_DATES);
        return cell.replace(ISO_TYPE, '$1"e"');
      });
    }
    yield text;
  }
  yield rest;
}

/** The worksheets in the workbook's order, as exceljs finds and names them. */
function namedSheets(parts: Parts): { name: string; raw: RawSheet }[] {
  const targets = new Map(
    parts.workbookRels?.map(({ Id, Target }) => [
      Id,
      `xl/${Target.replace(/^(\s|\/xl\/)+/, "")}`,
    ])
  );
  return (parts.sheets ?? []).flatMap(({ name, rId }) => {
    const raw = parts.worksheetHash[targets.get(rId) ?? ""];
    // exceljs, and so read_upload, cuts a longer name.
    return raw ? [{ name: name.slice(0, 31), raw }] : [];
  });
}

// --- one sheet --------------------------------------------------------------

type StyleReader = {
  /** As the file has it. */
  raw: (id: number) => Partial<ExcelJS.Style>;
  /** The id of the style's number format, if that is all there is to know. */
  unknownFormat: (id: number) => number | null;
  /** Without references to the file's theme. */
  copied: (id: number) => Partial<ExcelJS.Style>;
  /** Text runs have fonts of their own. */
  text: (text: ExcelJS.CellRichTextValue) => ExcelJS.CellRichTextValue;
};

function sourceSheet(
  raw: RawSheet,
  label: string,
  parts: Parts,
  styles: StyleReader
): SourceSheet {
  const rels = parts.worksheetRels[raw.sheetNo] ?? [];
  const links = linksOf(raw, rels);
  const merges = (raw.mergeCells ?? []).flatMap((ref) => rangeOf(ref) ?? []);
  const rows = new Map(raw.rows?.map((row) => [row.number, row]));
  const noted = new Set(
    rels
      .filter(({ Type }) => Type.endsWith("/comments"))
      .flatMap(({ Target }) => parts.comments[Target]?.comments ?? [])
      .filter(({ note }) => note?.texts?.some(({ text }) => text?.trim()))
      .map(({ ref }) => cellAt(ref)?.row)
  );

  const hasIsoDates = parts.marks[raw.sheetNo]?.has(ISO_DATES) ?? false;
  /** The text of a cell whose value is an ISO date, not an error. */
  const isoText = (cell: RawCell): string | null => {
    if (!hasIsoDates) return null;
    const value = cell.type === FORMULA ? cell.result : cell.value;
    if (typeof value !== "object" || value === null) return null;
    const text = "error" in value ? String(value.error) : "#";
    return text.startsWith("#") ? null : text;
  };

  /** A cell's value; undefined when the file has none that can be read. */
  const readValue = (cell: RawCell): ExcelJS.CellValue | undefined => {
    const iso = isoText(cell);
    if (iso !== null) return isoDate(iso)?.serial;
    const formula = cell.type === FORMULA;
    let value = formula ? cell.result : cell.value;
    if (cell.type === ExcelJS.ValueType.String && typeof value === "number") {
      value = parts.sharedStrings?.getString(value);
    } else if (typeof value === "string") {
      // exceljs only does it for shared strings.
      value = value.replace(/_x([\dA-Fa-f]{4})_/g, (_, code) =>
        String.fromCharCode(Number.parseInt(code, 16))
      );
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return undefined;
      const moved =
        parts.properties?.date1904 &&
        formatKind(styles.raw(cell.styleId ?? 0).numFmt) === "date";
      return moved ? value + DAYS_TO_1904 : value;
    }
    if (typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "object" && value !== null) {
      if ("richText" in value) {
        return styles.text(value as ExcelJS.CellRichTextValue);
      }
      if ("error" in value) return value as ExcelJS.CellErrorValue;
    }
    return formula ? undefined : null;
  };

  /** As workbook-text.ts tells rows with content from others. */
  const hasContent = (row: RawRow): boolean => {
    const cells = row.cells ?? [];
    if (noted.has(row.number)) return true;
    const isYellow = ({ styleId }: RawCell) =>
      isYellowFill(styles.raw(styleId ?? 0).fill);
    return (
      cells.some(hasValue) &&
      cells.some(
        (cell) =>
          (isoText(cell) ?? readValue(cell) ?? "") !== "" || isYellow(cell)
      )
    );
  };
  let rowCount = 0;
  let columnCount = 0;
  const badDates: SourceSheet["badDates"] = [];
  for (const row of rows.values()) {
    if (row.number > rowCount && hasContent(row)) rowCount = row.number;
    for (const [column, cell] of placed(row)) {
      if (column > columnCount && hasValue(cell)) columnCount = column;
      const iso = isoText(cell);
      if (iso !== null && !isoDate(iso)) {
        badDates.push({ row: row.number, column });
      }
    }
  }
  let lastRow = rowCount;
  for (const { top, right, bottom } of merges) {
    if (top <= rowCount) lastRow = Math.max(lastRow, bottom);
    // A wider range is never copied whole.
    if (right <= MAX_SHEET_COLUMNS) columnCount = Math.max(columnCount, right);
  }

  const sourceCell = (cell: RawCell, link: Link | undefined): SourceCell => {
    const value = readValue(cell);
    const styleId = cell.styleId ?? 0;
    const iso = isoText(cell);
    let style = styles.copied(styleId);
    if (iso !== null && !formatKind(style.numFmt)) {
      style = { ...style, numFmt: isoDate(iso)?.format };
    }
    const text =
      (typeof value === "string" && value !== "") ||
      (typeof value === "object" && value !== null && "richText" in value);
    const linked = link?.target !== undefined && text;
    return {
      value: linked
        ? // exceljs takes rich text in a link, whatever its types say.
          ({
            text: value,
            hyperlink: link.target,
            tooltip: link.tooltip,
          } as ExcelJS.CellHyperlinkValue)
        : value === "" || value === undefined
          ? null
          : value,
      style,
      lost: {
        value: value === undefined,
        link: link !== undefined && !linked,
        format:
          typeof value === "number" ? styles.unknownFormat(styleId) : null,
      },
    };
  };

  return {
    label,
    rowCount,
    lastRow,
    columnCount,
    merges,
    badDates,
    row: (number) => {
      const row = rows.get(number);
      const cells = new Map(row ? placed(row) : []);
      const linkAt = links(number);
      return (column) => {
        const cell = cells.get(column);
        const link = linkAt(column);
        if (!cell && !link) return undefined;
        return sourceCell(cell ?? { type: ExcelJS.ValueType.Null }, link);
      };
    },
    width: (column) => {
      const width = raw.cols?.find(
        ({ min, max }) => min <= column && column <= max
      )?.width;
      return width && width > 0 ? Math.min(width, MAX_WIDTH) : undefined;
    },
    notCopied: [
      ...drawnKinds(parts, rels),
      ...(rels.some(({ Type }) => Type.endsWith("/comments"))
        ? ["comments"]
        : []),
      ...Object.keys(MARKS).filter((kind) =>
        parts.marks[raw.sheetNo]?.has(kind)
      ),
    ],
  };
}

/** The widest column Excel takes. */
const MAX_WIDTH = 255;
/** From day 0 of a workbook that counts from 1904 to that of any other. */
const DAYS_TO_1904 = 1462;

const FORMULA = ExcelJS.ValueType.Formula;

const hasValue = ({ type }: RawCell) =>
  type !== ExcelJS.ValueType.Null && type !== ExcelJS.ValueType.Merge;

/** The row's cells with their columns. One without an address is the next. */
function* placed(row: RawRow): Generator<[number, RawCell]> {
  let column = 0;
  for (const cell of row.cells ?? []) {
    column = cell.address ? (cellAt(cell.address)?.column ?? 0) : column + 1;
    if (column > 0) yield [column, cell];
  }
}

function cellAt(address: string): { row: number; column: number } | null {
  const match = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/.exec(address);
  return match?.[1]
    ? { row: Number(match[2]), column: columnIndex(match[1]) + 1 }
    : null;
}

function rangeOf(ref: string): Range | null {
  const [a, b] = ref.split(":").map(cellAt);
  if (!a || !b) return null;
  return {
    top: Math.min(a.row, b.row),
    left: Math.min(a.column, b.column),
    bottom: Math.max(a.row, b.row),
    right: Math.max(a.column, b.column),
  };
}

/** Without a target: a link to a place in the workbook itself. */
type Link = { target?: string; tooltip?: string };

/**
 * The link of a cell, by row and column. A range is compared, never expanded:
 * it can cover the whole sheet.
 */
function linksOf(
  raw: RawSheet,
  rels: Relationship[]
): (row: number) => (column: number) => Link | undefined {
  const targets = new Map(rels.map(({ Id, Target }) => [Id, Target]));
  const single = new Map<string, Link>();
  const ranges: (Range & { link: Link })[] = [];
  for (const { address, rId, tooltip, target: place } of raw.hyperlinks ?? []) {
    const file = rId === undefined ? undefined : targets.get(rId);
    const target = file && place ? `${file}#${place.replace(/^#/, "")}` : file;
    const range = rangeOf(address);
    if (range) ranges.push({ ...range, link: { target, tooltip } });
    else single.set(address.replaceAll("$", ""), { target, tooltip });
  }
  return (row) => {
    const here = ranges.filter(
      ({ top, bottom }) => top <= row && row <= bottom
    );
    return (column) =>
      single.get(`${columnLetters(column)}${row}`) ??
      here.find(({ left, right }) => left <= column && column <= right)?.link;
  };
}

/** What the sheet's drawing shows: exceljs itself only knows images. */
function drawnKinds(parts: Parts, rels: Relationship[]): string[] {
  const drawings = rels.filter(({ Type }) => Type.endsWith("/drawing"));
  if (drawings.length === 0) return [];
  const types = drawings
    .flatMap(({ Target }) => {
      const name = /([^/]+)\.xml$/.exec(Target)?.[1];
      return parts.drawingRels[name ?? ""] ?? [];
    })
    .map(({ Type }) => Type);
  const kinds = [
    ...(types.some((type) => type.endsWith("/image")) ? ["images"] : []),
    ...(types.some((type) => /\/chart(?:Ex)?$/.test(type)) ? ["charts"] : []),
  ];
  return kinds.length > 0 ? kinds : ["drawings"];
}

// --- styles -----------------------------------------------------------------

/** The theme's colors in the order a style's `theme` counts them. */
const THEME_COLORS = [
  ...["lt1", "dk1", "lt2", "dk2", "accent1", "accent2"],
  ...["accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"],
];

/**
 * A new workbook has a theme of its own, so a color by its number in the
 * source's theme is copied as the color itself, and a font by its name alone.
 */
function styleReader(
  parts: Parts,
  formats: ReadonlyMap<number, string>
): StyleReader {
  const theme = parts.themes.theme1 ?? "";
  const colors = THEME_COLORS.map(
    (name) =>
      new RegExp(
        `<a:${name}>\\s*<a:(?:srgbClr val|sysClr [^>]*lastClr)="([0-9A-Fa-f]{6})"`
      ).exec(theme)?.[1]
  );
  const own = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(own);
    if (typeof value !== "object" || value === null) return value;
    if ("theme" in value) {
      const { theme, tint } = value as { theme: number; tint?: number };
      const color = colors[theme];
      return color ? { argb: `FF${tinted(color, tint ?? 0)}` } : { ...value };
    }
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "scheme")
        .map(([key, part]) => [key, own(part)])
    );
  };
  const formatId = (id: number) =>
    parts.styles?.model?.styles?.[id]?.numFmtId ?? 0;
  const read = new Map<number, Partial<ExcelJS.Style>>();
  const raw = (id: number) => {
    const known = read.get(id);
    if (known) return known;
    const style: Partial<ExcelJS.Style> = {
      ...parts.styles?.getStyleModel(id),
    };
    const format = formats.get(formatId(id));
    if (format !== undefined) style.numFmt = format;
    read.set(id, style);
    return style;
  };
  const made = new Map<number, Partial<ExcelJS.Style>>();
  return {
    raw,
    unknownFormat: (id) =>
      raw(id).numFmt === undefined && formatId(id) !== 0 ? formatId(id) : null,
    copied: (id) => {
      const known = made.get(id);
      if (known) return known;
      const style = own(raw(id)) as Partial<ExcelJS.Style>;
      made.set(id, style);
      return style;
    },
    text: (text) => own(text) as ExcelJS.CellRichTextValue,
  };
}

/** The color made darker (`tint` below 0) or lighter, as Excel does it. */
function tinted(color: string, tint: number): string {
  if (tint === 0) return color.toUpperCase();
  const rgb = [0, 2, 4].map(
    (at) => Number.parseInt(color.slice(at, at + 2), 16) / 255
  );
  const max = Math.max(...rgb);
  const min = Math.min(...rgb);
  const light = (max + min) / 2;
  const moved = tint < 0 ? light * (1 + tint) : light + (1 - light) * tint;
  // The same hue and saturation at another lightness: each channel keeps its
  // place between the darkest and the lightest one.
  const range = (at: number) => 1 - Math.abs(2 * at - 1);
  const scale = range(light) === 0 ? 0 : range(moved) / range(light);
  return rgb
    .map((channel) => {
      const value = Math.round((moved + (channel - light) * scale) * 255);
      return Math.min(255, Math.max(0, value)).toString(16).padStart(2, "0");
    })
    .join("")
    .toUpperCase();
}
