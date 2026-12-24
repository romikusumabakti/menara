import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { UPLOAD_LIMITS } from "@/lib/assistant/upload-types";
import {
  type BuildResult,
  buildWorkbook,
  MAX_WORKBOOK_BYTES,
  runWorkbookBuild,
} from "@/lib/assistant/workbook-build";
import {
  type Recipe,
  recipeModelSchema,
  recipeSchema,
} from "@/lib/assistant/workbook-recipe";
import { workbookSheets } from "@/lib/assistant/workbook-text";
import { unzip, zip } from "./support/upload-fixtures";

// A new workbook from rows copied out of uploads and rows the model wrote.
// Every made file is opened again and compared cell by cell.

type Sheet = Recipe["sheets"][number];
type Block = Sheet["blocks"][number];
type Values = NonNullable<Block["rows"]>["values"];
type Sources = Record<string, Uint8Array>;

const YELLOW: ExcelJS.Fill = {
  type: "pattern",
  pattern: "solid",
  fgColor: { argb: "FFFFFF00" },
};
const BLUE: ExcelJS.Fill = {
  type: "pattern",
  pattern: "solid",
  fgColor: { argb: "FF3366CC" },
};

/** A workbook's bytes, made by `fill`. */
async function book(
  fill: (sheet: ExcelJS.Worksheet, workbook: ExcelJS.Workbook) => void,
  name = "Login"
): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  fill(workbook.addWorksheet(name), workbook);
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}

/** The workbook with some of its parts changed by hand. */
function edited(
  bytes: Uint8Array,
  edits: Record<string, (xml: string) => string>
): Promise<Uint8Array> {
  const parts = unzip(bytes);
  for (const [path, edit] of Object.entries(edits)) {
    parts[path] = edit(parts[path] ?? "");
  }
  return zip(parts);
}

const SHEET1 = "xl/worksheets/sheet1.xml";

const copy = (
  from_row: number,
  to_row: number,
  columns: (string | null)[] | null = null,
  file_id = "a",
  sheet = "Login"
): Block => ({
  copy: { file_id, sheet, from_row, to_row, columns },
  rows: null,
});

const rows = (values: Values, highlight = false): Block => ({
  copy: null,
  rows: { values, highlight },
});

const sheetOf = (
  blocks: Block[],
  header: string[] | null = null,
  name = "All"
): Sheet => ({ name, header, blocks });

const recipeOf = (...sheets: Sheet[]): Recipe => ({
  filename: "cases.xlsx",
  sheets,
});

const mapOf = (sources: Sources) => new Map(Object.entries(sources));

/** As the tool does it: the recipe is validated, then built. */
async function build(
  recipe: Recipe,
  sources: Sources = {}
): Promise<BuildResult> {
  const parsed = recipeSchema.safeParse(recipe);
  if (!parsed.success) {
    return { ok: false, error: z.prettifyError(parsed.error) };
  }
  return buildWorkbook(parsed.data, mapOf(sources));
}

async function made(recipe: Recipe, sources: Sources = {}) {
  const result = await build(recipe, sources);
  if (!result.ok) throw new Error(result.error);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(result.bytes) as never);
  const sheet = workbook.worksheets[0];
  if (!sheet) throw new Error("no sheet");
  return { result, workbook, sheet };
}

async function errorOf(recipe: Recipe, sources: Sources = {}) {
  const result = await build(recipe, sources);
  return result.ok ? "no error" : result.error;
}

/** Every row's values, `null` for an empty cell. */
function valuesOf(sheet: ExcelJS.Worksheet): unknown[][] {
  const out: unknown[][] = [];
  for (let r = 1; r <= sheet.rowCount; r++) {
    const cells: unknown[] = [];
    for (let c = 1; c <= sheet.columnCount; c++) {
      const cell = sheet.getRow(r).getCell(c);
      cells.push(cell.master === cell ? cell.value : "(merged)");
    }
    out.push(cells);
  }
  return out;
}

/** Three columns, a header and `count` rows: `TC-2,step 2,OK` in row 2. */
const cases = (count: number) =>
  book((sheet) => {
    sheet.addRow(["No", "Steps", "Result"]);
    for (let r = 2; r <= count + 1; r++) {
      sheet.addRow([`TC-${r}`, `step ${r}`, "OK"]);
    }
  });

describe("copied cells", () => {
  it("copies values, types, number formats, fills, fonts and alignment", async () => {
    const source = await book((sheet) => {
      sheet.addRow(["Text", "Number", "Yes", "Date", "Rich", "Link", "Error"]);
      const row = sheet.getRow(2);
      row.getCell(1).value = "line 1\nline 2 <&> é";
      row.getCell(1).fill = BLUE;
      row.getCell(1).alignment = { wrapText: true, vertical: "top" };
      row.getCell(1).border = { bottom: { style: "thin" } };
      row.getCell(2).value = 1234.5;
      row.getCell(2).numFmt = "#,##0.00";
      row.getCell(2).font = { name: "Arial", size: 9, italic: true };
      row.getCell(3).value = false;
      row.getCell(4).value = new Date("2026-03-04T05:06:07Z");
      row.getCell(4).numFmt = "dd/mm/yyyy hh:mm:ss";
      row.getCell(5).value = {
        richText: [{ text: "bold", font: { bold: true } }, { text: " plain" }],
      };
      row.getCell(6).value = {
        text: "the page",
        hyperlink: "https://example.com/?a=1&b=2",
        tooltip: "Open",
      };
      row.getCell(7).value = { error: "#N/A" };
      // Shown as [h]:mm, which exceljs takes for a date and rounds.
      row.getCell(8).value = 0.1;
      row.getCell(8).numFmt = "[h]:mm";
      row.getCell(9).value = 0;
    });
    const { sheet, result } = await made(recipeOf(sheetOf([copy(1, 2)])), {
      a: source,
    });
    const at = (c: number) => sheet.getRow(2).getCell(c);
    expect(at(1).value).toBe("line 1\nline 2 <&> é");
    expect(at(1).fill).toMatchObject(BLUE);
    expect(at(1).alignment).toMatchObject({ wrapText: true, vertical: "top" });
    expect(at(1).border.bottom?.style).toBe("thin");
    expect(at(2).value).toBe(1234.5);
    expect(at(2).numFmt).toBe("#,##0.00");
    expect(at(2).font).toMatchObject({ name: "Arial", size: 9, italic: true });
    expect(at(3).value).toBe(false);
    expect(at(4).value).toEqual(new Date("2026-03-04T05:06:07Z"));
    expect(at(4).numFmt).toBe("dd/mm/yyyy hh:mm:ss");
    expect(at(5).value).toEqual({
      richText: [{ text: "bold", font: { bold: true } }, { text: " plain" }],
    });
    expect(at(6).value).toMatchObject({
      text: "the page",
      hyperlink: "https://example.com/?a=1&b=2",
    });
    expect(at(7).value).toEqual({ error: "#N/A" });
    expect(at(8).numFmt).toBe("[h]:mm");
    expect(at(9).value).toBe(0);
    expect(result.leftOut).toEqual([]);
    // Not rounded: the number itself is in the file.
    expect(unzip(result.bytes)[SHEET1]).toContain("<v>0.1</v>");
  });

  it("keeps the colors of the source's own theme, and its default font", async () => {
    const source = await edited(
      await book((sheet) => {
        sheet.addRow(["Head"]);
        sheet.addRow(["plain", "dark", "tinted"]);
        const fill = (tint?: number): ExcelJS.Fill => ({
          type: "pattern",
          pattern: "solid",
          fgColor: { theme: 4, tint } as never,
        });
        sheet.getCell("B2").fill = fill();
        sheet.getCell("C2").fill = fill(0.5);
      }),
      {
        "xl/theme/theme1.xml": (xml) => xml.replace("4F81BD", "804020"),
        "xl/styles.xml": (xml) => xml.replace('val="Calibri"', 'val="Verdana"'),
      }
    );
    const { sheet } = await made(recipeOf(sheetOf([copy(1, 2)])), {
      a: source,
    });
    expect(sheet.getCell("A2").font.name).toBe("Verdana");
    const color = (address: string) =>
      (sheet.getCell(address).fill as ExcelJS.FillPattern).fgColor?.argb;
    expect(color("B2")).toBe("FF804020");
    // Half way to white: HSL lightness 31% becomes 66%.
    expect(color("C2")).toBe("FFDC9673");
  });

  it("moves the dates of a workbook that counts from 1904", async () => {
    const source = await book((sheet, workbook) => {
      workbook.properties.date1904 = true;
      sheet.addRow(["Date", "Number"]);
      sheet.addRow([new Date("2026-03-04T00:00:00Z"), 5]);
      sheet.getCell("A2").numFmt = "yyyy-mm-dd";
    });
    const { sheet } = await made(recipeOf(sheetOf([copy(1, 2)])), {
      a: source,
    });
    expect(valuesOf(sheet)[1]).toEqual([new Date("2026-03-04T00:00:00Z"), 5]);
  });

  it("lines up two files with different columns", async () => {
    const a = await book((sheet) => {
      sheet.addRow(["No", "Menu", "Result"]);
      sheet.addRow(["A-1", "Login", "OK"]);
    });
    const b = await book((sheet) => {
      sheet.addRow(["Result", "Skip", "No", "Menu", "Owner"]);
      sheet.addRow(["NOK", "x", "B-1", "Home", "BETA"]);
    });
    const { sheet, result } = await made(
      recipeOf(
        sheetOf(
          [
            copy(2, 2, ["A", "B", null, "C"]),
            // Any case, spaces around it, and a column twice.
            copy(2, 2, ["c", "D", " E ", "A", "C"], "b", " login "),
          ],
          ["No", "Menu", "Owner", "Result"]
        )
      ),
      { a, b }
    );
    expect(valuesOf(sheet)).toEqual([
      ["No", "Menu", "Owner", "Result", null],
      ["A-1", "Login", null, "OK", null],
      ["B-1", "Home", "BETA", "NOK", "B-1"],
    ]);
    expect(result.sheets).toEqual([
      {
        name: "All",
        rows: 3,
        copied: [
          { file_id: "a", rows: 1 },
          { file_id: "b", rows: 1 },
        ],
        new: 0,
      },
    ]);
  });

  it("keeps blank rows of a range blank, so rows keep their distance", async () => {
    const a = await book((sheet) => {
      sheet.getCell("A1").value = "Head";
      sheet.getCell("A3").value = "third";
      sheet.getCell("A6").value = "sixth";
    });
    const { sheet, result } = await made(
      recipeOf(sheetOf([copy(1, 5), copy(6, 6)])),
      { a }
    );
    expect(valuesOf(sheet).flat()).toEqual([
      ...["Head", null, "third"],
      ...[null, null, "sixth"],
    ]);
    expect(result.sheets[0]).toMatchObject({
      rows: 6,
      copied: [{ file_id: "a", rows: 6 }],
    });
  });

  it("copies a formula as its last value, and counts one without a value", async () => {
    const a = await book((sheet) => {
      sheet.addRow(["Formula"]);
      const formulas: [string, unknown][] = [
        ["SUM(1,2)", 3],
        ["1-1", 0],
        ['"a"&"b"', "ab"],
        ["1=2", false],
        ["NA()", { error: "#N/A" }],
        ["A8", undefined],
        ["A7", undefined],
      ];
      for (const [formula, result] of formulas) {
        sheet.addRow([{ formula, result }]);
      }
      // Text in a cell with a date format, which exceljs reads as no date.
      sheet.getCell("A4").numFmt = "yyyy-mm-dd";
      sheet.getCell("A9").value = "end";
      sheet.fillFormula("B2:B4", "A2*2", [6, 0, 7]);
    });
    const { sheet, result } = await made(recipeOf(sheetOf([copy(1, 9)])), {
      a,
    });
    expect(valuesOf(sheet)).toEqual([
      ["Formula", null],
      [3, 6],
      [0, 0],
      ["ab", 7],
      [false, null],
      [{ error: "#N/A" }, null],
      [null, null],
      [null, null],
      ["end", null],
    ]);
    expect(result.leftOut).toEqual([
      'the value of 2 formula cells in "Login" of file a: the file holds none, so they are empty',
    ]);
  });

  it("merges again a range copied whole; keeps the value once when cut", async () => {
    const a = await book((sheet) => {
      for (let r = 1; r <= 6; r++) sheet.addRow([`a${r}`, `b${r}`, `c${r}`]);
      sheet.mergeCells("A2:B3");
      sheet.mergeCells("A4:A6");
      sheet.getCell("A4").fill = BLUE;
    });
    const whole = await made(recipeOf(sheetOf([copy(1, 6)])), { a });
    expect(whole.sheet.model.merges).toEqual(["A2:B3", "A4:A6"]);
    expect(valuesOf(whole.sheet).slice(1, 5)).toEqual([
      ["a2", "(merged)", "c2"],
      ["(merged)", "(merged)", "c3"],
      ["a4", "b4", "c4"],
      ["(merged)", "b5", "c5"],
    ]);

    // Rows 3 to 5 cut both ranges.
    const rowsCut = await made(
      recipeOf(sheetOf([copy(3, 5)], ["A", "B", "C"])),
      { a }
    );
    expect(rowsCut.sheet.model.merges).toEqual([]);
    expect(valuesOf(rowsCut.sheet)).toEqual([
      ["A", "B", "C"],
      ["a2", null, "c3"],
      ["a4", "b4", "c4"],
      [null, "b5", "c5"],
    ]);
    expect(rowsCut.sheet.getCell("A3").fill).toMatchObject(BLUE);

    // Columns in another order cut the first range only.
    const columnsCut = await made(
      recipeOf(sheetOf([copy(1, 6, ["B", "C", "A"])])),
      { a }
    );
    expect(columnsCut.sheet.model.merges).toEqual(["C4:C6"]);
    expect(valuesOf(columnsCut.sheet).slice(1, 4)).toEqual([
      ["a2", "c2", null],
      [null, "c3", null],
      ["b4", "c4", "a4"],
    ]);
  });

  it("names images, comments, conditional formats and data validation left out", async () => {
    const a = await book((sheet, workbook) => {
      sheet.addRow(["No", "Status"]);
      sheet.addRow([1, "OK"]);
      sheet.addRow([2, "OK"]);
      const image = workbook.addImage({
        base64:
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        extension: "png",
      });
      sheet.addImage(image, "D1:E2");
      sheet.getCell("A2").note = "check this";
      sheet.addConditionalFormatting({
        ref: "B1:B3",
        rules: [
          { type: "expression", formulae: ["B2=1"], style: {}, priority: 1 },
        ],
      });
      // A whole column of it must not be read cell by cell.
      (
        sheet as unknown as {
          dataValidations: { add: (range: string, rule: unknown) => void };
        }
      ).dataValidations.add("B1:B1048576", {
        type: "list",
        formulae: ['"OK,NOK"'],
      });
      sheet.getCell("A3").value = {
        text: "x",
        hyperlink: "https://example.com",
      };
    });
    const linked = await edited(a, {
      // A link on a number, and one to a place in the source workbook.
      [SHEET1]: (xml) =>
        xml.replace(
          /<hyperlink ref="A3" ([^>]*)\/>/,
          '<hyperlink ref="A3" $1/><hyperlink ref="A2" $1/><hyperlink ref="B2" location="Other!A1"/>'
        ),
      "xl/drawings/_rels/drawing1.xml.rels": (xml) =>
        xml.replace(
          "</Relationships>",
          '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/></Relationships>'
        ),
    });
    const { result, workbook, sheet } = await made(
      recipeOf(
        sheetOf([copy(1, 2), copy(3, 3)]),
        sheetOf([copy(1, 1)], null, "Second")
      ),
      { a: linked }
    );
    // Once, however often the sheet is copied from.
    expect(result.leftOut).toEqual([
      'images, charts, comments, conditional formats, data validation in "Login" of file a',
      '2 links in "Login" of file a: only a link from text to an address outside the workbook is copied',
    ]);
    expect(workbook.model.media).toEqual([]);
    expect(sheet.getCell("A2").value).toBe(1);
    expect(sheet.getCell("A3").value).toMatchObject({
      hyperlink: "https://example.com",
    });
  });

  it("never changes a source by a copy", async () => {
    const a = await cases(3);
    const before = a.slice();
    const { workbook } = await made(
      recipeOf(
        sheetOf([copy(2, 3), rows([["new"]], true)]),
        sheetOf([copy(1, 4)], null, "Second")
      ),
      { a }
    );
    expect(a).toEqual(before);
    const [first, second] = workbook.worksheets;
    // Row 2 of the source is the bold header of one sheet, not of the other.
    expect(first?.getCell("A1").font.bold).toBe(true);
    expect(first?.getCell("A2").font?.bold).toBeFalsy();
    expect(second?.getCell("A2").value).toBe("TC-2");
    expect(second?.getCell("A2").font?.bold).toBeFalsy();
    expect(second?.getCell("A4").fill).not.toMatchObject(YELLOW);
  });

  it("copies from a file it made", async () => {
    const first = await made(
      recipeOf(sheetOf([copy(1, 3), rows([["N-1", "=1+1", true]], true)])),
      { a: await cases(2) }
    );
    const { sheet, result } = await made(
      recipeOf(
        sheetOf([copy(1, 4, null, "made", "All"), rows([["N-2", null, 7]])])
      ),
      { made: first.result.bytes }
    );
    expect(valuesOf(sheet)).toEqual([
      ["No", "Steps", "Result"],
      ["TC-2", "step 2", "OK"],
      ["TC-3", "step 3", "OK"],
      ["N-1", "=1+1", true],
      ["N-2", null, 7],
    ]);
    expect(sheet.getCell("A4").fill).toMatchObject(YELLOW);
    expect(result.leftOut).toEqual([]);
  });
});

describe("new rows and layout", () => {
  it("appends new rows, yellow only with highlight", async () => {
    const { sheet, result } = await made(
      recipeOf(
        sheetOf([
          copy(1, 2),
          rows([["N-1", 12.5, true, null]], true),
          rows([["N-2", ""], []]),
          rows([["N-3"]]),
        ])
      ),
      { a: await cases(1) }
    );
    expect(valuesOf(sheet)).toEqual([
      ["No", "Steps", "Result", null],
      ["TC-2", "step 2", "OK", null],
      ["N-1", 12.5, true, null],
      ["N-2", null, null, null],
      [null, null, null, null],
      ["N-3", null, null, null],
    ]);
    for (const address of ["A3", "B3", "D3"]) {
      expect(sheet.getCell(address).fill).toMatchObject(YELLOW);
    }
    for (const address of ["A2", "A4", "A6"]) {
      expect(sheet.getCell(address).fill).not.toMatchObject(YELLOW);
    }
    expect(sheet.getCell("A3").alignment?.wrapText).toBe(true);
    expect(result.sheets).toEqual([
      { name: "All", rows: 6, copied: [{ file_id: "a", rows: 2 }], new: 4 },
    ]);
  });

  it("writes text that starts with = as text", async () => {
    const texts = ["=1+1", "=HYPERLINK(1)", "+1", "@x"];
    const { sheet } = await made(recipeOf(sheetOf([rows([texts])], ["=A1"])));
    expect(sheet.getCell("A1").value).toBe("=A1");
    expect(valuesOf(sheet)[1]).toEqual(texts);
    expect(sheet.getCell("A2").type).toBe(ExcelJS.ValueType.String);
  });

  it("bolds, freezes and filters the header; takes column widths from the first copy", async () => {
    const a = await book((sheet) => {
      sheet.addRow(["No", "Steps", "Result"]);
      sheet.getCell("A1").font = { name: "Arial", size: 12 };
      sheet.addRow([1, "x".repeat(200), "OK"]);
      sheet.getColumn(1).width = 7;
      sheet.getColumn(3).width = 25;
    });
    const wider = await book((sheet) => {
      sheet.addRow(["No"]);
      sheet.getColumn(1).width = 50;
    });
    const own = await made(
      recipeOf(sheetOf([copy(1, 2), copy(1, 1, null, "b")])),
      { a, b: wider }
    );
    expect(own.sheet.getCell("A1").font).toMatchObject({
      name: "Arial",
      size: 12,
      bold: true,
    });
    expect(own.sheet.getCell("A2").font?.bold).toBeFalsy();
    expect(own.sheet.views).toMatchObject([{ state: "frozen", ySplit: 1 }]);
    expect(own.sheet.autoFilter).toBe("A1:C3");
    // The source has no width for column B: by its content, 60 at most.
    expect([1, 2, 3].map((c) => own.sheet.getColumn(c).width)).toEqual([
      7, 60, 25,
    ]);

    const given = await made(
      recipeOf(sheetOf([rows([["a", "b".repeat(30)]])], ["No", "Steps"]))
    );
    expect(given.sheet.getCell("B1").font).toMatchObject({
      name: "Calibri",
      size: 11,
      bold: true,
    });
    expect(given.sheet.getCell("A2").font?.bold).toBeFalsy();
    expect(given.sheet.autoFilter).toBe("A1:B2");
    expect(given.sheet.getColumn(1).width).toBe(10);
    expect(given.sheet.getColumn(2).width).toBe(32);
    // The header counts as a row, and is neither copied nor new.
    expect(given.result.sheets).toEqual([
      { name: "All", rows: 2, copied: [], new: 1 },
    ]);
  });
});

describe("what is refused", () => {
  it("refuses an unknown file or sheet, and rows outside", async () => {
    const a = await cases(211);
    const second = (block: Block) => recipeOf(sheetOf([rows([["No"]]), block]));
    expect(await errorOf(second(copy(1, 900)), { a })).toBe(
      'sheet "All", block 2: rows 1 to 900 are outside "Login" (212 rows)'
    );
    expect(await errorOf(second(copy(1, 1, null, "b")), { a })).toBe(
      'sheet "All", block 2: there is no file "b" to copy from'
    );
    expect(await errorOf(second(copy(1, 1, null, "a", "Menu")), { a })).toBe(
      'sheet "All", block 2: file a has no sheet "Menu". Sheets: "Login" (212 rows)'
    );
    expect(await errorOf(second(copy(1, 1, ["A", "D"])), { a })).toBe(
      'sheet "All", block 2: "Login" has nothing in column D (it has 3 columns); give null for an empty column'
    );
    expect(
      await errorOf(second(copy(1, 1)), { a: new Uint8Array([1, 2, 3]) })
    ).toBe(
      'sheet "All", block 2: file a cannot be read as a workbook (.xlsx), or is too large to copy from'
    );
  });

  it("refuses from after to, both or neither, and bad positions", async () => {
    const both: Block = { copy: copy(1, 1).copy, rows: rows([[1]]).rows };
    const neither: Block = { copy: null, rows: null };
    const error = await errorOf(
      recipeOf(
        sheetOf([copy(5, 2), both]),
        sheetOf(
          [neither, copy(0, 2), copy(1, 1.5), copy(1, 1, ["1A"])],
          null,
          "B"
        )
      )
    );
    for (const line of [
      'sheet "All", block 1: from_row 5 is after to_row 2',
      'sheet "All", block 2: give either copy or rows, and null for the other',
      'sheet "B", block 1: give either copy or rows, and null for the other',
      'sheet "B", block 2: from_row and to_row are row numbers: whole numbers from 1',
      'sheet "B", block 3: from_row and to_row are row numbers: whole numbers from 1',
      'sheet "B", block 4: "1A" is not a column: give letters such as "A" or "AB", or null',
    ]) {
      expect(error).toContain(line);
    }
  });

  it("refuses sheet names Excel does not take", async () => {
    const named = (...names: string[]) =>
      errorOf(
        recipeOf(...names.map((name) => sheetOf([rows([["x"]])], null, name)))
      );
    expect(await named("x".repeat(32))).toContain(
      "sheet 1: its name is longer than 31 characters"
    );
    for (const name of ["a/b", "a\\b", "a[b", "a]b", "a:b", "a*b", "a?b"]) {
      expect(await named(name)).toContain(
        "sheet 1: its name has one of [ ] : * ? / \\"
      );
    }
    for (const name of ["", " ", "'a", "a'", "History", "a\nb"]) {
      expect(await named(name)).toContain("sheet 1: its name");
    }
    expect(await named("Login", "LOGIN")).toContain(
      'sheet 2: its name "LOGIN" is there twice'
    );
    expect(await named("x".repeat(31), "Émile's & co")).toBe("no error");
  });

  it("refuses more sheets, new rows and columns than the limits", async () => {
    const line = (n: number) => Array.from({ length: n }, () => "x");
    const lines = (n: number) => Array.from({ length: n }, () => ["x"]);
    expect(await errorOf(recipeOf())).toContain("give 1 to 20 sheets");
    expect(
      await errorOf(
        recipeOf(
          ...line(21).map((_, i) => sheetOf([rows([["x"]])], null, `S${i}`))
        )
      )
    ).toContain("give 1 to 20 sheets");
    expect(
      await errorOf(
        recipeOf(
          sheetOf([rows(lines(100))]),
          sheetOf([rows(lines(101))], null, "B")
        )
      )
    ).toContain("201 new rows: at most 200 in one call");
    expect(await errorOf(recipeOf(sheetOf([rows([line(101)])])))).toContain(
      'sheet "All", block 1: row 1 has 101 columns: at most 100'
    );
    expect(await errorOf(recipeOf(sheetOf([], line(101))))).toContain(
      'sheet "All": its header has 101 columns: at most 100'
    );
    expect(
      await errorOf(recipeOf(sheetOf([copy(1, 1, line(101).fill("A"))])))
    ).toContain('sheet "All", block 1: 101 columns: at most 100');
    expect(await errorOf(recipeOf(sheetOf([])))).toBe(
      'sheet "All": there is nothing to write'
    );
  });

  it("refuses values Excel cannot hold", async () => {
    const at = "sheet 1, block 1, row 2, column 1: ";
    for (const value of [Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(
        await errorOf(recipeOf(sheetOf([rows([["x"], [value]])])))
      ).toContain(`${at}not a text, a finite number, true, false or null`);
    }
    expect(
      await errorOf(recipeOf(sheetOf([rows([["x"], ["y".repeat(32_768)]])])))
    ).toContain(
      'sheet "All", block 1: row 2 has a text of more than 32,767 characters, the most a cell holds'
    );
  });

  it("refuses 20,001 rows and 500,001 cells without building", async () => {
    const wide = Array.from({ length: 100 }, () => "A");
    const started = performance.now();
    // Not even the source is opened.
    const a = new Uint8Array();
    expect(
      await errorOf(recipeOf(sheetOf([copy(1, 20_000)], ["No"])), { a })
    ).toBe('sheet "All": 20,001 rows: at most 20,000 in a sheet');
    expect(
      await errorOf(
        recipeOf(
          sheetOf([copy(1, 5000, wide)]),
          sheetOf([rows([["x"]])], null, "B")
        ),
        { a }
      )
    ).toBe("500,001 cells: at most 500,000 in a workbook");
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("counts the columns of the source when none are named", async () => {
    const a = await book((sheet) => {
      sheet.getCell("CV6000").value = "column 100";
    });
    expect(await errorOf(recipeOf(sheetOf([copy(1, 6000)])), { a })).toBe(
      "600,000 cells: at most 500,000 in a workbook"
    );
    const b = await book((sheet) => {
      sheet.getCell("CW2").value = "column 101";
    });
    expect(await errorOf(recipeOf(sheetOf([copy(1, 2)])), { a: b })).toBe(
      'sheet "All", block 1: "Login" has 101 columns: name at most 100 of them in columns'
    );
  });

  it("refuses a file over 20 MiB", async () => {
    expect(MAX_WORKBOOK_BYTES).toBe(20 * 1024 * 1024);
    expect(MAX_WORKBOOK_BYTES).toBe(UPLOAD_LIMITS.other);
    const recipe = recipeOf(sheetOf([rows([["x"]])]));
    expect(await buildWorkbook(recipe, new Map(), { maxBytes: 1000 })).toEqual({
      ok: false,
      error:
        "the file would be larger than 20 MiB: copy fewer rows or columns, or make two files",
    });
  });
});

describe("sources that are not what they seem", () => {
  it("takes the labels read_upload shows, and never says the raw name", async () => {
    const a = await book((sheet, workbook) => {
      sheet.addRow(["first"]);
      const other = workbook.addWorksheet("Sheet2");
      other.addRow(["second"]);
      other.getCell("A1").note = "n";
    });
    const secret = "password=Test123!x";
    const renamed = await edited(a, {
      "xl/workbook.xml": (xml) => xml.replace('"Sheet2"', `"${secret}"`),
    });
    const { sheet, result } = await made(
      recipeOf(sheetOf([copy(1, 1, null, "a", "[Sheet 2]")])),
      { a: renamed }
    );
    expect(sheet.getCell("A1").value).toBe("second");
    expect(result.leftOut).toEqual(['comments in "[sheet 2]" of file a']);
    const missing = await errorOf(
      recipeOf(sheetOf([copy(1, 9, null, "a", "[sheet 2]")])),
      { a: renamed }
    );
    expect(missing).toBe(
      'sheet "All", block 1: rows 1 to 9 are outside "[sheet 2]" (1 row)'
    );
    const unknown = await errorOf(
      recipeOf(sheetOf([copy(1, 1, null, "a", secret)])),
      { a: renamed }
    );
    expect(unknown).toContain('Sheets: "Login" (1 row), "[sheet 2]" (1 row)');
  });

  it("counts the same last row as read_upload", async () => {
    const a = await book((sheet) => {
      sheet.addRow(["x"]);
      sheet.getCell("B4").note = "only a note";
      sheet.getCell("B4").font = { bold: true };
      sheet.getCell("A6").value = { formula: "A7" } as never;
      sheet.getCell("A9").fill = YELLOW;
    });
    const [read] = (await workbookSheets(a)).sheets;
    expect(read?.rowCount).toBe(4);
    expect(await errorOf(recipeOf(sheetOf([copy(1, 5)])), { a })).toContain(
      "(4 rows)"
    );
    expect(await errorOf(recipeOf(sheetOf([copy(1, 4)])), { a })).toBe(
      "no error"
    );
  });

  it("copies from sheets with styles, merges, columns and names to their end", async () => {
    const a = await edited(await cases(2), {
      [SHEET1]: (xml) =>
        xml
          .replace(
            "<sheetData>",
            '<cols><col min="1" max="999999999" width="20" style="1"/></cols><sheetData>'
          )
          .replace(
            "</sheetData>",
            '<row r="1048576" s="1" customFormat="1"><c r="XFD1048576" s="1"/></row></sheetData><mergeCells count="3"><mergeCell ref="A3:XFD1048576"/><mergeCell ref="B3:B4"/><mergeCell ref="nonsense"/></mergeCells>'
          ),
      "xl/workbook.xml": (xml) =>
        xml.replace(
          "</sheets>",
          "</sheets><definedNames><definedName name=\"all\">'Login'!$A$1:$XFD$1048576</definedName></definedNames>"
        ),
    });
    const started = performance.now();
    const { sheet } = await made(recipeOf(sheetOf([copy(1, 3)])), { a });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(valuesOf(sheet)).toEqual([
      ["No", "Steps", "Result"],
      ["TC-2", "step 2", "OK"],
      ["TC-3", null, null],
    ]);
    expect(sheet.getColumn(1).width).toBe(20);
  });

  it("refuses a workbook outside the ZIP bounds", async () => {
    const huge = await edited(await cases(1), {
      "xl/media/big.bin": () => "0".repeat(11 * 1024 * 1024),
    });
    expect(await errorOf(recipeOf(sheetOf([copy(1, 1)])), { a: huge })).toBe(
      'sheet "All", block 1: file a cannot be read as a workbook (.xlsx), or is too large to copy from'
    );
  });

  it("merges thousands of ranges", async () => {
    const merges = Array.from(
      { length: 9000 },
      (_, i) => `<mergeCell ref="A${i + 2}:B${i + 2}"/>`
    );
    const a = await edited(await cases(9000), {
      [SHEET1]: (xml) =>
        xml.replace(
          "</sheetData>",
          `</sheetData><mergeCells>${merges.join("")}</mergeCells>`
        ),
    });
    const started = performance.now();
    const result = await build(recipeOf(sheetOf([copy(1, 9001)])), { a });
    expect(performance.now() - started).toBeLessThan(3000);
    if (!result.ok) throw new Error(result.error);
    expect(unzip(result.bytes)[SHEET1]).toContain(
      '<mergeCells count="9000"><mergeCell ref="A2:B2"/>'
    );
  });
});

describe("recipe schema", () => {
  it("is closed, with every property required and no limits as keywords", () => {
    const schema = z.toJSONSchema(recipeModelSchema);
    const walk = (node: unknown) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (typeof node !== "object" || node === null) return;
      const object = node as Record<string, unknown>;
      if (object.type === "object") {
        expect(object.additionalProperties).toBe(false);
        expect(object.required).toEqual(
          Object.keys(object.properties as object)
        );
      }
      Object.values(object).forEach(walk);
    };
    walk(schema);
    expect(JSON.stringify(schema)).not.toMatch(
      /"(?:min|max|exclusiveM|multipleOf|pattern|format)\w*":/
    );
  });
});

describe("the worker", () => {
  const stuck = new URL("./support/slow-pdf-worker.ts", import.meta.url);
  const recipe = recipeOf(sheetOf([copy(1, 3), rows([["N-1"]], true)]));

  it("runs in the worker, and leaves the source bytes usable", async () => {
    const a = await cases(2);
    const before = a.slice();
    const sources = mapOf({ a });
    const result = await runWorkbookBuild(recipe, sources);
    expect(a).toEqual(before);
    if (!result.ok) throw new Error(result.error);
    expect(result.sheets).toEqual([
      { name: "All", rows: 4, copied: [{ file_id: "a", rows: 3 }], new: 1 },
    ]);
    const [sheet] = (await workbookSheets(result.bytes)).sheets;
    expect(sheet?.rows.at(1)?.cells).toEqual(["TC-2", "step 2", "OK"]);
    expect(await runWorkbookBuild(recipe, new Map())).toEqual({
      ok: false,
      error: 'sheet "All", block 1: there is no file "a" to copy from',
    });
  });

  it("terminates at its timeout", async () => {
    const started = Date.now();
    const result = await runWorkbookBuild(recipe, mapOf({}), {
      timeoutMs: 200,
      workerUrl: stuck,
    });
    expect(result).toEqual({
      ok: false,
      error:
        "the workbook was not finished in time: copy fewer rows or columns, or make two files",
    });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("terminates when aborted, also before it starts", async () => {
    const controller = new AbortController();
    const running = runWorkbookBuild(recipe, mapOf({}), {
      signal: controller.signal,
      workerUrl: stuck,
    });
    setTimeout(() => controller.abort(new Error("stopped")), 50);
    await expect(running).rejects.toThrow("stopped");
    await expect(
      runWorkbookBuild(recipe, mapOf({}), { signal: controller.signal })
    ).rejects.toThrow("stopped");
  });
});
