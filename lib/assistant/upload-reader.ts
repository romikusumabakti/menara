import type { UploadRef } from "./file-store";
import {
  extractUploadText,
  MAX_PDF_PAGES,
  requireZipBounds,
} from "./file-text";
import {
  REDACTED_LINE,
  redactKeepingLines,
  redactSecretLines,
} from "./secret-filter";
import {
  MAX_EXTRACTED_CHARS,
  MAX_READ_CHARS_PER_ANSWER,
  MAX_UPLOAD_TEXT_CHARS,
  type UploadKind,
} from "./upload-types";
import {
  columnIndex,
  renderRow,
  type SheetText,
  workbookSheets,
} from "./workbook-text";

/**
 * An upload as parts of at most MAX_UPLOAD_TEXT_CHARS characters. A part ends
 * at a whole row (workbook) or line (other text) and says where the next one
 * starts. Everything in it, names from the file included, is already without
 * credentials: `redactSecretLines` leaves a part as it is.
 */

type ReadableSheet = SheetText & {
  /** The sheet's name as the model sees and gives it. */
  label: string;
};

export type ReadableUpload =
  | { kind: "workbook"; sheets: ReadableSheet[] }
  | { kind: "text"; lines: string[]; truncated: boolean };

/** What one turn read: characters given to the model, and the files' text. */
export type UploadReading = {
  spent: number;
  texts: Map<string, Promise<ReadableUpload>>;
};

export function createUploadReading(): UploadReading {
  return { spent: 0, texts: new Map() };
}

export type PartInput = {
  sheet: string | null;
  start: number | null;
  columns: string[] | null;
};

export type UploadPart =
  | {
      ok: true;
      text: string;
      /** Rows or lines of the part with something hidden. */
      hidden: number;
      /** Something of what was asked for is not in the part. */
      truncated: boolean;
    }
  | { ok: false; error: string };

/** Kept free in a part for the lines after its rows. */
const TAIL_CHARS = 2000;
const MAX_HIDDEN_NOTE_CHARS = 1000;
const MAX_SHEET_LIST_CHARS = 5000;
const MAX_LABEL_CHARS = 100;
const MAX_COLUMNS = 100;
/** With less room than this, not even a few short rows fit in a part. */
const MIN_ROOM = TAIL_CHARS + 1000;

const count = (n: number) => n.toLocaleString("en-US");
const isClean = (text: string) => redactSecretLines(text).redacted === 0;

/** The file could not be fetched from storage. */
export class UploadStorageError extends Error {
  constructor(cause: unknown) {
    super("the upload could not be read from storage", { cause });
    this.name = "UploadStorageError";
  }
}

/** The file's text, extracted once per turn. A failed extraction is not kept. */
export function readableUpload(
  reading: UploadReading,
  file: UploadRef,
  kind: Exclude<UploadKind, "image">,
  load: () => Promise<Uint8Array>
): Promise<ReadableUpload> {
  const known = reading.texts.get(file.id);
  if (known) return known;
  const made = load().then(
    (bytes) => extract(bytes, kind),
    (error) => {
      throw new UploadStorageError(error);
    }
  );
  reading.texts.set(file.id, made);
  made.catch(() => reading.texts.delete(file.id));
  return made;
}

async function extract(
  bytes: Uint8Array,
  kind: Exclude<UploadKind, "image">
): Promise<ReadableUpload> {
  if (kind === "xlsx") {
    await requireZipBounds(bytes);
    const { sheets } = await workbookSheets(bytes);
    const labels = sheetLabels(sheets.map(({ name }) => name));
    return {
      kind: "workbook",
      sheets: sheets.map((sheet, i) => ({ ...sheet, label: labels[i] ?? "" })),
    };
  }
  const { text, truncated } = await extractUploadText(
    bytes,
    kind,
    MAX_EXTRACTED_CHARS
  );
  // Filtered whole, before any cut. The last line of a truncated text is not
  // whole itself, so the filter could miss what it starts.
  const lines = redactKeepingLines(text).text.split("\n");
  if (lines.length > 1 && (truncated || lines.at(-1) === "")) lines.pop();
  return { kind: "text", lines, truncated };
}

const sameName = (name: string) => name.trim().toLowerCase();

/**
 * The sheets' names, or `[sheet 2]` (brackets are not allowed in a real name)
 * for one that holds a credential, could break the text or is there twice.
 */
function sheetLabels(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((name, i) => {
    const usable =
      name.trim() !== "" &&
      name.length <= MAX_LABEL_CHARS &&
      !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name) &&
      !used.has(sameName(name)) &&
      // As it stands in a part: alone, before a row number, and in quotes.
      isClean(`${name}\n${name} 100, 200\n"${name}" (100 rows), "`);
    const label = usable ? name : `[sheet ${i + 1}]`;
    used.add(sameName(label));
    return label;
  });
}

/** The file's name, unless it looks like a credential itself. */
export function fileLabel(filename: string): string {
  return redactSecretLines(filename.replace(/\s+/g, " ")).text;
}

/** A row or line of the file, by the sheet's label in a workbook. */
type Place = { sheet: string | null; number: number };
const unitOf = ({ sheet }: Place) => (sheet === null ? "line" : "row");
/** `heading` goes above the text and is not cut. */
type Item = { place: Place; heading: string; text: string };

/**
 * The part of the file that was asked for, within what is left of the turn's
 * reading budget. Takes its characters off the budget before it returns, with
 * no await in between, so that calls at the same time cannot overdraw it.
 */
export function readPart(
  reading: UploadReading,
  filename: string,
  upload: ReadableUpload,
  input: PartInput
): UploadPart {
  const plan =
    upload.kind === "workbook"
      ? workbookPlan(filename, upload.sheets, input)
      : textPlan(filename, upload, input);
  if ("error" in plan) return { ok: false, error: plan.error };

  const room = Math.min(
    MAX_UPLOAD_TEXT_CHARS,
    MAX_READ_CHARS_PER_ANSWER - reading.spent
  );
  const filled = fill(plan.head, plan.items, room);
  if ("unread" in filled) {
    return { ok: false, error: budgetError(plan.unread(filled.unread), room) };
  }
  const { next, hidden } = filled;
  const text = [
    ...filled.blocks,
    ...(upload.kind === "workbook" && hidden.length > 0
      ? [hiddenNote(hidden)]
      : []),
    next
      ? `[next: ${next.sheet === null ? "" : `sheet "${next.sheet}", `}start ${next.number}. The file is not read to its end.]`
      : (plan.unreadable ?? plan.end(cutNote(filled.cut))),
  ].join("\n");
  reading.spent += text.length;
  return {
    ok: true,
    text,
    hidden: hidden.length,
    truncated: filled.cut !== null || next !== null || plan.unreadable !== null,
  };
}

type Plan = {
  head: string;
  items: Iterable<Item>;
  /** The last line when nothing follows; `cut` is cutNote's. */
  end: (cut: string) => string;
  /** The last line instead, when the rest is past the extraction bound. */
  unreadable: string | null;
  /** All that is left out of what was asked for when nothing fits from here. */
  unread: (from: Place) => string;
};

function textPlan(
  filename: string,
  { lines, truncated }: Extract<ReadableUpload, { kind: "text" }>,
  { sheet, start, columns }: PartInput
): Plan | { error: string } {
  if (sheet !== null || columns?.length) {
    return {
      error: `sheet and columns are for workbooks (.xlsx) only, and ${filename} is none: leave them null and use start, a line number`,
    };
  }
  const from = start ?? 1;
  if (!isPosition(from)) return { error: START_ERROR };
  const unreadable = truncated
    ? `[The file cannot be read past line ${lines.length}: it is longer than ${count(MAX_EXTRACTED_CHARS)} characters, or a PDF of more than ${MAX_PDF_PAGES} pages.]`
    : null;
  if (from > lines.length) {
    return {
      error: unreadable
        ? unreadable.slice(1, -1)
        : `start ${from} is past the end: the last line of ${filename} is ${lines.length}`,
    };
  }
  function* items(): Generator<Item> {
    for (let number = from; number <= lines.length; number++) {
      const text = lines[number - 1] ?? "";
      yield { place: { sheet: null, number }, heading: "", text };
    }
  }
  return {
    head: `# ${filename}\n`,
    items: items(),
    end: fileEnd,
    unreadable,
    unread: ({ number }) => `${filename} from line ${number} to its end.`,
  };
}

function workbookPlan(
  filename: string,
  sheets: ReadableSheet[],
  { sheet, start, columns: given }: PartInput
): Plan | { error: string } {
  const asked =
    sheet === null
      ? sheets
      : sheets.filter(({ label }) => sameName(label) === sameName(sheet));
  if (sheet !== null && asked.length === 0) {
    return {
      error: `${filename} has no sheet with that name. ${sheetList(sheets)}`,
    };
  }
  const from = start ?? 1;
  if (!isPosition(from)) return { error: START_ERROR };
  if (given && given.length > MAX_COLUMNS) {
    return { error: `at most ${MAX_COLUMNS} columns can be asked for` };
  }
  const bad = given?.find((letters) => !/^\s*[A-Z]{1,3}\s*$/i.test(letters));
  if (bad !== undefined) {
    return {
      error: `${JSON.stringify(bad.slice(0, 20))} is not a column: give letters such as "A" or "AB"`,
    };
  }
  const columns = given?.length
    ? given.map((letters) => letters.trim().toUpperCase())
    : null;

  // The first sheet with rows past the extraction bound: none follows it.
  const partial = asked.findIndex(isPartial);
  const readable = partial < 0 ? asked : asked.slice(0, partial + 1);
  const last = partial < 0 ? undefined : asked[partial];
  const unreadable = last ? unreadableNote(last) : null;
  const [first] = asked;
  if (first && from > Math.max(1, first.rowCount)) {
    return {
      error: `start ${from} is past the end: the last row of sheet "${first.label}" is ${first.rowCount}`,
    };
  }
  if (first && first === last && from > lastRead(first)) {
    return { error: unreadableNote(first).slice(1, -1) };
  }

  function* items(): Generator<Item> {
    for (const current of readable) {
      const { label } = current;
      let heading = `\n## Sheet: ${label}\n${columnNote(current, columns)}`;
      const min = current === first ? from : 1;
      const rows = current.rows.filter(({ number }) => number >= min);
      if (rows.length === 0 && current !== last) {
        yield {
          place: { sheet: label, number: 1 },
          heading,
          text: "(no rows)",
        };
      }
      for (const row of rows) {
        const place = { sheet: label, number: row.number };
        yield { place, heading, text: renderRow(row, columns) };
        heading = "";
      }
    }
  }
  const listed = sheet === null && from === 1;
  return {
    head: `# ${filename}${listed ? `\n${sheetList(sheets)}` : ""}`,
    items: items(),
    end: (cut) =>
      sheet === null || !first ? fileEnd(cut) : sheetEnd(sheets, first, cut),
    unreadable,
    unread: ({ sheet: label, number }) => {
      const rest = `${filename}, sheet "${label}" from row ${number} to its end`;
      const at = sheets.findIndex((s) => s.label === label);
      const after = sheets.slice(at + 1).map((s) => `"${s.label}"`);
      if (after.length === 0) return `${rest}.`;
      return sheet === null
        ? `${rest}, and the sheets after it: ${bounded(after)}.`
        : `${rest}. This call does not cover the sheets after it: ${bounded(after)}.`;
    },
  };
}

const START_ERROR = "start is a row or line number: a whole number from 1";
const isPosition = (start: number) => Number.isSafeInteger(start) && start >= 1;

/** The last row whose text was read. Less than `rowCount` past the bound. */
const lastRead = (sheet: SheetText) => sheet.rows.at(-1)?.number ?? 0;

/** The sheet has rows past the extraction bound. */
const isPartial = (sheet: SheetText) => sheet.rowCount > lastRead(sheet);

/** What the last line adds when a row or line of the part was cut. */
const cutNote = (cut: Place | null) =>
  cut ? `; the rest of ${unitOf(cut)} ${cut.number} was not shown` : "";

const fileEnd = (cut: string) => `[end of file${cut}]`;

/** The last line of a sheet read by its name: where the workbook goes on. */
function sheetEnd(
  sheets: ReadableSheet[],
  sheet: ReadableSheet,
  cut: string
): string {
  const next = sheets[sheets.indexOf(sheet) + 1];
  if (next) {
    return `[end of sheet "${sheet.label}"${cut}. Next sheet: "${next.label}", start 1.]`;
  }
  const partial = sheets.find(isPartial);
  return partial
    ? unreadableNote(partial)
    : `[end of sheet "${sheet.label}", the last sheet${cut}.]`;
}

function unreadableNote(sheet: ReadableSheet): string {
  const row = lastRead(sheet);
  const where = row === 0 ? "from the start of" : `past row ${row} of`;
  return `[The file cannot be read ${where} sheet "${sheet.label}": it is longer than ${count(MAX_EXTRACTED_CHARS)} characters.]`;
}

function sheetList(sheets: ReadableSheet[]): string {
  const names = sheets.map(
    ({ label, rowCount }) =>
      `"${label}" (${rowCount} ${rowCount === 1 ? "row" : "rows"})`
  );
  return `Sheets: ${bounded(names)}`;
}

/** The names as a list, as many as fit, and how many more there are. */
function bounded(names: string[]): string {
  let length = 0;
  let fit = 0;
  for (const name of names) {
    length += name.length + 2;
    if (length > MAX_SHEET_LIST_CHARS) break;
    fit++;
  }
  const more = names.length - fit;
  return `${names.slice(0, fit).join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}

/** Names the asked columns that no readable row of the sheet reaches. */
function columnNote(sheet: ReadableSheet, columns: string[] | null): string {
  if (!columns) return "";
  const width = sheet.rows.reduce((max, r) => Math.max(max, r.cells.length), 0);
  const past = columns.filter((letters) => columnIndex(letters) >= width);
  if (past.length === 0) return "";
  return `[No readable row of this sheet has a column ${[...new Set(past)].join(", ")}.]\n`;
}

type Filled = {
  blocks: string[];
  next: Place | null;
  hidden: Place[];
  /** The row or line that was cut. */
  cut: Place | null;
};

/**
 * The items that fit in `room`, with TAIL_CHARS left. Only a whole part cuts
 * an item that is longer than it; a part shortened by the budget leaves it
 * unread, since `next` cannot go back into a row.
 */
function fill(
  head: string,
  items: Iterable<Item>,
  room: number
): Filled | { unread: Place } {
  const blocks = [head];
  const hidden: Place[] = [];
  let left = room - TAIL_CHARS - head.length;
  let cut: Place | null = null;
  for (const { place, heading, text } of items) {
    let shown = text;
    let mark = "";
    if (heading.length + text.length + 1 > left) {
      if (blocks.length > 1) return { blocks, next: place, hidden, cut };
      if (room < MAX_UPLOAD_TEXT_CHARS) return { unread: place };
      mark = `\n[The rest of ${unitOf(place)} ${place.number} is not shown: it is too long for one part.${place.sheet === null ? "" : " Ask for fewer columns to see more of it."}]`;
      shown = cutText(text, left - heading.length - mark.length - 1);
      cut = place;
    }
    if (shown.includes(REDACTED_LINE)) hidden.push(place);
    const block = `${heading}${shown}${mark}`;
    blocks.push(block);
    left -= block.length + 1;
  }
  return { blocks, next: null, hidden, cut };
}

/** How far a cut moves back before the text is hidden instead. */
const MAX_CUT_STEPS = 64;

/**
 * The text's first `max` characters, or a few less: never half a surrogate
 * pair, and nothing the filter would hide only because of the cut (`true`
 * after a key is no credential, `tru` looks like one).
 */
function cutText(text: string, max: number): string {
  for (let end = max; end > max - MAX_CUT_STEPS; end--) {
    if (/[\ud800-\udbff]/.test(text.charAt(end - 1))) continue;
    const shown = text.slice(0, end);
    if (isClean(shown)) return shown;
  }
  return REDACTED_LINE;
}

/** The hidden rows as ranges, per sheet, as many as fit. */
function hiddenNote(places: Place[]): string {
  const start = "[Rows with something hidden: ";
  let text = "";
  let named = 0;
  let sheet: string | null = null;
  while (named < places.length) {
    const first = places[named];
    if (!first) break;
    let end = named;
    while (
      places[end + 1]?.sheet === first.sheet &&
      places[end + 1]?.number === (places[end]?.number ?? 0) + 1
    ) {
      end++;
    }
    const to = places[end]?.number ?? first.number;
    const range = to === first.number ? `${to}` : `${first.number}-${to}`;
    const separator = named === 0 ? "" : first.sheet === sheet ? ", " : "; ";
    const name = first.sheet === sheet ? "" : `${first.sheet} `;
    const piece = `${separator}${name}${range}`;
    if (text.length + piece.length > MAX_HIDDEN_NOTE_CHARS) break;
    text += piece;
    sheet = first.sheet;
    named = end + 1;
  }
  const more = places.length - named;
  return `${start}${text}${more > 0 ? `, and ${more} more rows` : ""}. They exist; they are not missing.]`;
}

/** `room` is what is left of the budget. */
function budgetError(unread: string, room: number): string {
  const advice =
    room < MIN_ROOM
      ? "Nothing more can be read in this answer: answer with what was read, and say what was not."
      : "Say so in the answer, or ask for less: with sheet and columns, a part of a workbook holds only what is needed.";
  return `At most ${count(MAX_READ_CHARS_PER_ANSWER)} characters of uploaded files can be read per answer, and too little is left. Not read: ${unread} ${advice}`;
}
