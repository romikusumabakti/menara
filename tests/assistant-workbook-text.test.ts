import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { xlsxToText } from "@/lib/assistant/attachment-text";
import {
  REDACTED_LINE,
  redactSecretLines,
} from "@/lib/assistant/secret-filter";
import {
  MAX_EXTRACTED_CHARS,
  renderRow,
  type SheetText,
  workbookSheets,
} from "@/lib/assistant/workbook-text";

// A workbook as numbered rows, with only the cells that hold a credential
// hidden. All credentials here are invented.

const BEGIN = "-----BEGIN RSA PRIVATE KEY-----";
const END = "-----END RSA PRIVATE KEY-----";
const BODY = [
  "MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun",
  "VTLw7onLRnrq0/IzW7yWR7QkrmBL7jTKEn5u+qKhbwKfBstIs+bMY2Zkp18gnTxK",
  "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4",
] as const;

type Cells = Record<number, string[]>;

async function toBytes(workbook: ExcelJS.Workbook): Promise<Uint8Array> {
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}

/** The sheets of a workbook with these rows, by row number. */
async function read(...sheets: Cells[]): Promise<SheetText[]> {
  const workbook = new ExcelJS.Workbook();
  sheets.forEach((rows, i) => {
    const sheet = workbook.addWorksheet(`Sheet${i + 1}`);
    for (const [number, cells] of Object.entries(rows)) {
      sheet.getRow(Number(number)).values = cells;
    }
  });
  return (await workbookSheets(await toBytes(workbook))).sheets;
}

async function readOne(rows: Cells): Promise<SheetText> {
  const [sheet] = await read(rows);
  if (!sheet) throw new Error("no sheet");
  return sheet;
}

const render = (sheet: SheetText, columns: string[] | null = null) =>
  sheet.rows.map((row) => renderRow(row, columns));

const hidden = (number: number) => `${number}: ${REDACTED_LINE}`;

/**
 * A note on an empty cell. exceljs only keeps it when the file has the cell,
 * which takes a style.
 */
function note(sheet: ExcelJS.Worksheet, address: string, text: string) {
  sheet.getCell(address).note = text;
  sheet.getCell(address).font = { bold: true };
}

const LOGIN = ["TC-01", "Login", "username admin, password: Test123!", "OK"];

describe("workbookSheets", () => {
  it("hides only the credential cell and keeps the number and the other cells", async () => {
    const sheet = await readOne({ 1: ["No", "Menu", "Steps"], 12: LOGIN });
    expect(render(sheet)).toEqual([
      "1: No,Menu,Steps",
      `12: TC-01,Login,${REDACTED_LINE},OK`,
    ]);
    expect(sheet.hiddenRows).toEqual([12]);
    expect(sheet.rowCount).toBe(12);
  });

  it("hides the whole row when only the joined cells match", async () => {
    const sheet = await readOne({ 3: ["password:", "Test123!"], 4: ["a"] });
    expect(render(sheet)).toEqual([hidden(3), "4: a"]);
    expect(sheet.hiddenRows).toEqual([3]);
    // Not in the data either, for a reader that forgets the flag.
    expect(JSON.stringify(sheet)).not.toContain("Test123!");
  });

  it("keeps that value hidden when only its column is asked for", async () => {
    const sheet = await readOne({ 3: ["password:", "Test123!"] });
    expect(render(sheet, ["B"])).toEqual([hidden(3)]);
  });

  it("hides a row whose asked columns match on their own", async () => {
    const sheet = await readOne({ 5: ["password:", "a b, c", "Test123!"] });
    expect(render(sheet)).toEqual(['5: password:,"a b, c",Test123!']);
    expect(render(sheet, ["A", "C"])).toEqual([hidden(5)]);
  });

  it("reads the asked columns in the asked order", async () => {
    const sheet = await readOne({ 1: ["a", "b", "c"], 2: ["d"] });
    expect(render(sheet, ["c", "A"])).toEqual(["1: c,a", "2: ,d"]);
    expect(render(sheet, ["B"])).toEqual(["1: b", "2: "]);
    expect(render(sheet, ["AB"])).toEqual(["1: ", "2: "]);
  });

  it("hides a key inside one cell and keeps the rest of its row", async () => {
    const key = [BEGIN, ...BODY, END].join("\n");
    const sheet = await readOne({
      1: ["Word"],
      2: ["TC-02", key, "OK"],
      3: ["Next"],
    });
    expect(render(sheet)).toEqual([
      "1: Word",
      `2: TC-02,${REDACTED_LINE},OK`,
      "3: Next",
    ]);
  });

  it("hides a key over several rows, through its END", async () => {
    const sheet = await readOne({
      1: ["Key:"],
      2: ["TC-02", BEGIN],
      3: ["", BODY[0]],
      5: ["remark, not key text", BODY[1]],
      6: ["", END],
      7: ["TC-03", "Report"],
    });
    expect(render(sheet)).toEqual([
      "1: Key:",
      `2: TC-02,${REDACTED_LINE}`,
      hidden(3),
      hidden(5),
      hidden(6),
      "7: TC-03,Report",
    ]);
    expect(sheet.hiddenRows).toEqual([2, 3, 5, 6]);
  });

  it("hides a key over several cells of one row", async () => {
    const sheet = await readOne({
      1: [BEGIN, BODY[0], END],
      2: ["TC-03", "Report"],
    });
    expect(render(sheet)).toEqual([hidden(1), "2: TC-03,Report"]);
  });

  it("hides a key without its END only while the rows are key text", async () => {
    const sheet = await readOne({
      1: ["", `${BEGIN}\n${BODY[0]}`],
      2: ["", `${BODY[1]}\n${BODY[2]}`],
      3: [BODY.join("").repeat(20)],
      4: ["TC-03", "Report menu"],
      5: ["Done"],
    });
    expect(render(sheet)).toEqual([
      `1: ,${REDACTED_LINE}`,
      hidden(2),
      hidden(3),
      "4: TC-03,Report menu",
      "5: Done",
    ]);
  });

  it("hides the headers of an unclosed key and the key text below them", async () => {
    const headers = [
      "Proc-Type: 4,ENCRYPTED",
      "DEK-Info: AES-128-CBC,0A1B2C3D",
    ];
    const [rows, cell, split] = await read(
      {
        1: [BEGIN],
        2: [headers[0] ?? ""],
        3: [headers[1] ?? ""],
        5: [BODY[0]],
        6: [BODY[1]],
        7: ["TC-03", "Report menu"],
        8: ["Done"],
      },
      {
        1: ["", [BEGIN, ...headers, ""].join("\n")],
        2: ["", BODY[0]],
        3: ["", BODY[1]],
        4: ["TC-03", "Report menu"],
      },
      {
        1: [BEGIN],
        2: ["Proc-Type", "4,ENCRYPTED"],
        3: [`${headers[1]}\n\n${BODY[0]}`],
        4: [BODY[1]],
        5: ["Report menu"],
      }
    );
    expect(rows && render(rows)).toEqual([
      `1: ${REDACTED_LINE}`,
      ...[2, 3, 5, 6].map(hidden),
      "7: TC-03,Report menu",
      "8: Done",
    ]);
    expect(cell && render(cell)).toEqual([
      `1: ,${REDACTED_LINE}`,
      ...[2, 3].map(hidden),
      "4: TC-03,Report menu",
    ]);
    expect(split && render(split)).toEqual([
      ...[1, 2, 3, 4].map(hidden),
      "5: Report menu",
    ]);
  });

  it("goes on hiding an unclosed key past a note", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Keys");
    for (const line of [BEGIN, BODY[0], "", BODY[1], "Report menu"]) {
      sheet.addRow(line ? [line] : []);
    }
    sheet.getCell("A2").note = "from ACME";
    note(sheet, "A3", "checked");
    const { sheets } = await workbookSheets(await toBytes(workbook));
    expect(sheets.map((s) => render(s))).toEqual([
      [...[1, 2, 3, 4].map(hidden), "5: Report menu"],
    ]);
  });

  it("hides the key text above an END without its BEGIN", async () => {
    const sheet = await readOne({
      1: ["TC-01", "Report menu"],
      2: ["", BODY[0]],
      3: ["", BODY[1]],
      4: ["", `${BODY[2]}\n${END}`],
      5: ["Done"],
    });
    expect(render(sheet)).toEqual([
      "1: TC-01,Report menu",
      hidden(2),
      hidden(3),
      hidden(4),
      "5: Done",
    ]);
  });

  it("goes on after a row that ends one key and begins another", async () => {
    const sheet = await readOne({
      1: [BEGIN],
      2: [`${END}\n${BEGIN}`],
      3: ["not key text"],
      4: [END],
      5: ["Done now"],
    });
    expect(render(sheet).slice(1)).toEqual([
      hidden(2),
      hidden(3),
      hidden(4),
      "5: Done now",
    ]);
  });

  it("hides highlighted key rows too", async () => {
    const workbook = new ExcelJS.Workbook();
    const open = workbook.addWorksheet("No END");
    for (const line of [BEGIN, BODY[0], "Report menu"]) open.addRow([line]);
    const cut = workbook.addWorksheet("No BEGIN");
    for (const line of ["Report menu", BODY[0], END]) cut.addRow([line]);
    for (const sheet of [open, cut]) sheet.getCell("A2").fill = yellow;
    const { sheets } = await workbookSheets(await toBytes(workbook));
    expect(sheets.map((s) => s.rows[1]?.hidden)).toEqual([true, true]);
  });

  it("does not hide later sheets after an unclosed key", async () => {
    const [first, second] = await read(
      { 1: [BEGIN], 2: [BODY[0]] },
      { 1: ["Menu"], 2: ["Report"] }
    );
    expect(first?.hiddenRows).toEqual([1, 2]);
    expect(second && render(second)).toEqual(["1: Menu", "2: Report"]);
    expect(second?.hiddenRows).toEqual([]);
  });

  it("is unchanged by redactSecretLines", async () => {
    const atoms = [
      ...[BEGIN, END, BODY[0], BODY[1], `${BEGIN}\n${BODY[0]}`],
      ...[`${BODY[0]}\n${END}`, `${BEGIN}\n${BODY[0]}\n${END}`],
      ...["password:", "Test123!", "password: Test123!", '"password":'],
      ...['"Test123!"', "a\npassword:", "Test123!\nb", "token=", "://a:"],
      ...["abcd@example.com", "x, y", "", "", "Login", "\u001b[1mpassword"],
      ...["\u001b[0m: Test123!", "<property name='password'", "ACME menu"],
      ...["value='Test123!'>", "password", "=", "\u001b]0;", "\u0007"],
    ];
    let seed = 7;
    const pick = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return atoms[(seed >> 8) % atoms.length] ?? "";
    };
    const cases: Cells[] = [
      { 12: LOGIN },
      { 3: ["password:", "Test123!"] },
      { 5: ["password:", "a b, c", "Test123!"] },
      ...Array.from({ length: 300 }, () =>
        Object.fromEntries(
          [1, 2, 3, 5, 8].map((n) => [n, [pick(), pick(), pick(), pick()]])
        )
      ),
    ];
    let shown = 0;
    for (const sheet of await read(...cases)) {
      for (const columns of [
        null,
        ...[["A"], ["B"], ["C"], ["D"], ["A", "C"], ["D", "B"]],
      ]) {
        const rows = render(sheet, columns);
        const text = rows.join("\n");
        expect(redactSecretLines(text)).toEqual({ text, redacted: 0 });
        expect(rows).toHaveLength(sheet.rows.length);
        shown += rows.filter((r) => !r.includes(REDACTED_LINE)).length;
      }
      // Every row that is not shown whole is listed.
      const marked = sheet.rows.filter((row) =>
        renderRow(row, null).includes(REDACTED_LINE)
      );
      expect(sheet.hiddenRows).toEqual(marked.map((row) => row.number));
    }
    expect(shown).toBeGreaterThan(500);
  }, 20_000);

  it("reads 50 rows from a sheet styled down to row 1048576", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Orders");
    for (let i = 1; i <= 50; i++) sheet.addRow([`item ${i}`, i]);
    sheet.getCell("A1048576").fill = yellow;
    const bytes = await toBytes(workbook);
    const from = performance.now();
    const { sheets, truncated } = await workbookSheets(bytes);
    expect(performance.now() - from).toBeLessThan(5000);
    expect(truncated).toBe(false);
    expect(sheets[0]?.rows).toHaveLength(50);
    expect(sheets[0]?.rowCount).toBe(50);
  }, 20_000);

  it("shows a row with only a note, and no row with only a highlight", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Orders");
    sheet.addRow(["No", "Menu"]);
    note(sheet, "B3", "removed by ACME");
    sheet.getCell("A3").fill = yellow;
    note(sheet, "A4", "password: Test123!");
    for (let r = 5; r <= 3000; r++) sheet.getCell(r, 1).fill = yellow;
    note(sheet, "A1048576", "end");
    const { sheets, truncated } = await workbookSheets(await toBytes(workbook));
    expect(truncated).toBe(false);
    expect(sheets.map((s) => render(s))).toEqual([
      [
        "1: No,Menu",
        "3: [highlight] , [note: removed by ACME]",
        `4: ${REDACTED_LINE}`,
        "1048576:  [note: end]",
      ],
    ]);
    expect(sheets[0]?.rowCount).toBe(1048576);
  }, 20_000);

  it("keeps highlights, notes, merged cells and quoted line breaks as xlsxToText does", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Orders");
    sheet.addRow(["No", "Menu", "Remark"]);
    sheet.addRow(["1", "Report", 'line one\nline "two", end']);
    sheet.addRow(["merged", "", "after"]);
    sheet.mergeCells("A3:B3");
    sheet.getCell("B2").fill = yellow;
    sheet.getCell("A2").note = "changed by ACME";
    // A cell that is not in the file takes the fill of its row.
    sheet.getRow(4).fill = yellow;
    sheet.getCell("C4").value = "x";
    const bytes = await toBytes(workbook);
    const { sheets } = await workbookSheets(bytes);
    const [read] = sheets;
    const text = (read?.rows ?? [])
      .map((row) => renderRow(row, null).replace(/^\d+: /, ""))
      .join("\n");
    expect(text).toContain("[highlight] Report");
    expect(text).toContain("1 [note: changed by ACME]");
    expect(text).toContain('"line one\nline ""two"", end"');
    expect(`## Sheet: Orders\n${text}`).toBe((await xlsxToText(bytes)).text);
  });

  it("stops at the character limit, and still counts the rows", async () => {
    const long = "word ".repeat(200_000);
    const { sheets, truncated } = await (async () => {
      const workbook = new ExcelJS.Workbook();
      const first = workbook.addWorksheet("Long");
      for (let i = 0; i < 7; i++) first.addRow([long]);
      workbook.addWorksheet("After").addRow(["a"]);
      return workbookSheets(await toBytes(workbook));
    })();
    expect(truncated).toBe(true);
    expect(sheets.map((s) => [s.name, s.rowCount, s.rows.length])).toEqual([
      ["Long", 7, 4],
      ["After", 1, 0],
    ]);
    const chars = sheets.flatMap((s) => render(s)).join("\n").length;
    expect(chars).toBeLessThanOrEqual(MAX_EXTRACTED_CHARS);
  }, 20_000);
});

const yellow: ExcelJS.Fill = {
  type: "pattern",
  pattern: "solid",
  fgColor: { argb: "FFFFFF00" },
};
