import { z } from "zod";

/**
 * What a new workbook is made of: sheets with rows copied from the chat's
 * workbooks and rows the model wrote. `recipeModelSchema` is what the model
 * sees; `recipeSchema` adds the rules, whose messages name the sheet and the
 * block, counted from 1. What takes the source files to know is checked by
 * workbook-build.ts.
 */

export const MAX_SHEETS = 20;
export const MAX_SHEET_ROWS = 20_000;
export const MAX_SHEET_COLUMNS = 100;
export const MAX_WORKBOOK_CELLS = 500_000;
/** Rows the model writes itself, in one call. */
export const MAX_NEW_ROWS = 200;
/** Excel's own limits. */
const MAX_NAME_CHARS = 31;
const MAX_CELL_CHARS = 32_767;
/** Problems named in one answer. */
const MAX_PROBLEMS = 10;

const count = (n: number) => n.toLocaleString("en-US");

/** `sheets, 0, blocks, 1, rows, values, 2, 3` as places counted from 1. */
function placeOf(path: PropertyKey[]): string {
  const [sheet, block, row, column] = path.filter(
    (part) => typeof part === "number"
  );
  return [
    ["sheet", sheet],
    ["block", block],
    ["row", row],
    ["column", column],
  ]
    .flatMap(([what, at]) =>
      typeof at === "number" ? `${what} ${at + 1}` : []
    )
    .join(", ");
}

const valueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()], {
  error: (issue) =>
    `${placeOf(issue.path ?? [])}: not a text, a finite number, true, false or null`,
});

const copySchema = z.strictObject({
  file_id: z
    .string()
    .trim()
    .describe("Id of the workbook to copy from, as listed with the files."),
  sheet: z
    .string()
    .describe("The sheet's name as read_upload shows it, also `[sheet 2]`."),
  // Plain numbers: z.int() emits safe-integer minimum/maximum, which strict
  // tool schemas reject.
  from_row: z
    .number()
    .describe("First row to copy: the row number read_upload shows."),
  to_row: z.number().describe("Last row to copy, included."),
  columns: z
    .array(z.string().nullable())
    .nullable()
    .describe(
      `The source column's letter for each column of the new sheet, from left to right, at most ${MAX_SHEET_COLUMNS}: ["A", null, "C"] leaves the second one empty. Use it to line up files with different columns. null copies all columns in place.`
    ),
});

const rowsSchema = z.strictObject({
  values: z
    .array(z.array(valueSchema))
    .describe(
      `The rows, each a list of cell values from left to right; null for an empty cell. Text stays text, also when it starts with "=". At most ${MAX_NEW_ROWS} new rows in one call, over all sheets.`
    ),
  highlight: z
    .boolean()
    .describe("Fill these rows yellow, to mark them as added."),
});

const blockSchema = z.strictObject({
  copy: copySchema
    .nullable()
    .describe("Copies rows of a workbook with their formats, or null."),
  rows: rowsSchema.nullable().describe("New rows, or null."),
});

const sheetSchema = z.strictObject({
  name: z
    .string()
    .describe(
      `The sheet's name: at most ${MAX_NAME_CHARS} characters, none of [ ] : * ? / \\, and no name twice.`
    ),
  header: z
    .array(z.string())
    .nullable()
    .describe(
      "The header row to write; null when the first row of the blocks is the header."
    ),
  blocks: z
    .array(blockSchema)
    .describe(
      `The rows, from top to bottom. Each block sets exactly one of copy and rows, and null for the other. At most ${count(MAX_SHEET_ROWS)} rows and ${MAX_SHEET_COLUMNS} columns in a sheet.`
    ),
});

export const recipeModelSchema = z.strictObject({
  filename: z.string().describe("The new file's name, such as cases.xlsx."),
  sheets: z
    .array(sheetSchema)
    .describe(
      `The sheets, 1 to ${MAX_SHEETS}, with at most ${count(MAX_WORKBOOK_CELLS)} cells in all.`
    ),
});

export type Recipe = z.infer<typeof recipeModelSchema>;
export type RecipeSheet = Recipe["sheets"][number];
type RecipeBlock = RecipeSheet["blocks"][number];

export const recipeSchema = recipeModelSchema.superRefine((recipe, ctx) => {
  const problems = recipeProblems(recipe);
  for (const message of problems.slice(0, MAX_PROBLEMS)) {
    ctx.addIssue({ code: "custom", message });
  }
});

/** The problems as one text, the first ones when there are many. */
export function problemText(problems: string[]): string {
  return problems.slice(0, MAX_PROBLEMS).join("\n");
}

function recipeProblems({ sheets }: Recipe): string[] {
  const problems: string[] = [];
  if (sheets.length < 1 || sheets.length > MAX_SHEETS) {
    problems.push(`give 1 to ${MAX_SHEETS} sheets, not ${sheets.length}`);
  }
  const names = new Set<string>();
  sheets.forEach((sheet, s) => {
    const named = nameProblem(sheet.name, names);
    names.add(sheet.name.toLowerCase());
    if (named) problems.push(`sheet ${s + 1}: its name ${named}`);
    const where = named ? `sheet ${s + 1}` : `sheet "${sheet.name}"`;
    const header = sheet.header ? headerProblem(sheet.header) : null;
    if (header) problems.push(`${where}: its header ${header}`);
    sheet.blocks.forEach((block, b) => {
      const problem = blockProblem(block);
      if (problem) problems.push(`${where}, block ${b + 1}: ${problem}`);
    });
  });
  const added = sheets
    .flatMap(({ blocks }) => blocks)
    .reduce((sum, { rows }) => sum + (rows?.values.length ?? 0), 0);
  if (added > MAX_NEW_ROWS) {
    problems.push(
      `${count(added)} new rows: at most ${MAX_NEW_ROWS} in one call. Make the file with the first ones, then copy it and add the next`
    );
  }
  return problems;
}

/** What Excel, or exceljs for it, does not take as a sheet's name. */
function nameProblem(name: string, used: Set<string>): string | null {
  if (name.trim() === "") return "is empty";
  if (name.length > MAX_NAME_CHARS) {
    return `is longer than ${MAX_NAME_CHARS} characters`;
  }
  if (/[[\]:*?/\\]/.test(name)) return "has one of [ ] : * ? / \\";
  if (/\p{Cc}/u.test(name)) return "has a line break or control character";
  if (/^'|'$/.test(name)) return "starts or ends with '";
  if (name.toLowerCase() === "history") return "is reserved by Excel";
  if (used.has(name.toLowerCase())) return `"${name}" is there twice`;
  return null;
}

function headerProblem(header: string[]): string | null {
  if (header.length === 0) return "is empty: give null for none";
  if (header.length > MAX_SHEET_COLUMNS) return tooWide("has", header.length);
  if (header.some(hasControl)) return CONTROL;
  return header.some(tooLong) ? TOO_LONG : null;
}

function blockProblem({ copy, rows }: RecipeBlock): string | null {
  if (copy && rows) return ONE_OF;
  if (rows) {
    for (const [r, values] of rows.values.entries()) {
      if (values.length > MAX_SHEET_COLUMNS) {
        return `row ${r + 1} ${tooWide("has", values.length)}`;
      }
      if (values.some(tooLong)) return `row ${r + 1} ${TOO_LONG}`;
      if (values.some(hasControl)) return `row ${r + 1} ${CONTROL}`;
    }
    return null;
  }
  if (!copy) return ONE_OF;
  const { from_row, to_row, columns } = copy;
  if (![from_row, to_row].every((n) => Number.isSafeInteger(n) && n >= 1)) {
    return "from_row and to_row are row numbers: whole numbers from 1";
  }
  if (from_row > to_row) {
    return `from_row ${from_row} is after to_row ${to_row}`;
  }
  if (!columns) return null;
  if (columns.length > MAX_SHEET_COLUMNS) return tooWide("", columns.length);
  const bad = columns.find(
    (letters) => letters !== null && !/^\s*[A-Z]{1,3}\s*$/i.test(letters)
  );
  return bad == null
    ? null
    : `${JSON.stringify(bad.slice(0, 20))} is not a column: give letters such as "A" or "AB", or null`;
}

const ONE_OF = "give either copy or rows, and null for the other";
const TOO_LONG = `has a text of more than ${count(MAX_CELL_CHARS)} characters, the most a cell holds`;
const tooLong = (value: unknown) =>
  typeof value === "string" && value.length > MAX_CELL_CHARS;
const CONTROL =
  "has a control character in a text: only tabs and line breaks can be written";
const hasControl = (value: unknown) =>
  typeof value === "string" && /[^\P{Cc}\t\n\r]/u.test(value);
const tooWide = (has: string, columns: number) =>
  `${has} ${columns} columns: at most ${MAX_SHEET_COLUMNS}`.trim();
