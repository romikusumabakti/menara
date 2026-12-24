import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { xlsxToText } from "@/lib/assistant/attachment-text";
import {
  REDACTED_LINE,
  redactSecretLines,
} from "@/lib/assistant/secret-filter";
import { MAX_EXTRACTED_CHARS } from "@/lib/assistant/upload-types";
import {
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

const LONG_HINT =
  "this one expires in January and is replaced by the QA team later";
/** Words that point to another cell. */
const POINTERS = [
  ...["below", "above", "next", "see", "column", "berikut", "lihat"],
  ...["kolom", "bawah", "atas", "sebelah", "samping"],
];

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

  it.each([
    ["Password: [note: changed by QA]", "Zebra#991"],
    ["Password: (new)", "Zebra#991"],
    ["old password: Aaa#111, new password:", "Zebra#991"],
    ["old password: Aaa#111, new password", "Zebra#991"],
    ["password: Aaa#111, PIN (6 digits):", "Zebra#991"],
    ["token: Bearer", "Zebra#991abcdef"],
    ["password: see next column", "Zebra#991"],
    ["password: Aaa#111 or", "Zebra#991"],
    ["password=abc https://u:Zeb", "ra#991@host"],
    ["password=Aaa#111 https://u:Zeb", "ra#991@host"],
    ["token: (new)", "", "", "Zebra#991"],
    ["Zebra#991", "password: (new)"],
    ["Password:", "Zebra#991, 2", "token: Aaa#111"],
    ["token: Aaa#111", "Password", "Zebra#991"],
    ["token: Aaa#111", "a _x001B_]0;", "Zebra#991"],
    ["_auth: Basic", "Zebra#991"],
    ["token: Aaa#111", "_auth", "Zebra#991"],
    ["password: temporary, see next column", "Zebra#991"],
    ["password: temporary; ask QA", "Zebra#991"],
    ["password: temporary (ask QA)", "Zebra#991"],
    ["password: temporary\nsee next column", "Zebra#991"],
    ["password: 2nd column", "Zebra#991"],
    [`password: (temporary, ${LONG_HINT})`, "Zebra#991"],
    [`password: [new one, ${LONG_HINT}]`, "Zebra#991"],
    ["password: (Test1, unclosed", "Zebra#991"],
    ["token: Aaa#111", `password (${LONG_HINT}):`, "Zebra#991"],
    ...POINTERS.map((word) => [`password: ${word}`, "Zebra#991"]),
    ["password: kolom-B", "Zebra#991"],
    ["password: Aaa#111 >", "Zebra#991"],
    ["password: Aaa#111 then", "Zebra#991"],
    ["password: Aaa#111 lalu", "Zebra#991"],
  ])(
    "hides the whole row when a credential may go on in another cell: %j, %j",
    async (...cells) => {
      const sheet = await readOne({ 4: cells });
      for (const columns of [null, ["A"], ["B"], ["C"], ["D"]]) {
        expect(render(sheet, columns)).toEqual([hidden(4)]);
      }
    }
  );

  it.each([
    "username admin, password: Test123!",
    "1. Open login\n2. Input username admin\n3. Input password: Test123!\n4. Click Login",
    "Input password: Test123! then click Login",
    "username: budi\npassword: budi123",
    "User: qa1 / Password: Test123!",
    "password: Test123!, OTP: 123456",
    "_auth=YWRtaW46VGVzdDEyMyE",
    "password: password123",
    'open "Change password", then type password: "Test123!" and save',
    '{"password": "Test123!"}',
    "https://admin:Test123!@example.com/",
    `ghp_${"a".repeat(36)}`,
  ])("keeps the other cells next to a whole credential: %s", async (cell) => {
    const sheet = await readOne({
      1: [cell, "Dashboard is shown"],
      2: ["Forgot password", "Login page", cell],
      3: ["TC-01", "", cell, "", "OK"],
    });
    expect(render(sheet)).toEqual([
      `1: ${REDACTED_LINE},Dashboard is shown`,
      `2: Forgot password,Login page,${REDACTED_LINE}`,
      `3: TC-01,,${REDACTED_LINE},,OK`,
    ]);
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

  it("hides all rows of the sheet after a key without its END", async () => {
    const sheet = await readOne({
      1: ["TC-01", "Login"],
      2: ["TC-02", `${BEGIN}\n${BODY[0]}`],
      3: ["", "Proc-Type: 4,ENCRYPTED"],
      5: ["step 2", BODY[1], "remark"],
      6: ["TC-03", "Report menu"],
    });
    expect(render(sheet)).toEqual([
      "1: TC-01,Login",
      `2: TC-02,${REDACTED_LINE}`,
      ...[3, 5, 6].map(hidden),
    ]);
    expect(sheet.hiddenRows).toEqual([2, 3, 5, 6]);
    expect(sheet.rowCount).toBe(6);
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

  it("hides highlighted key text above an END without its BEGIN", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Keys");
    for (const line of ["Report menu", BODY[0], END]) sheet.addRow([line]);
    sheet.getCell("A2").fill = yellow;
    const { sheets } = await workbookSheets(await toBytes(workbook));
    expect(sheets[0]?.hiddenRows).toEqual([2, 3]);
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
      ...["abcd@example.com", "x, y", "", "", "Login", "_x001B_[1mpassword"],
      ...["_x001B_[0m: Test123!", "<property name='password'", "ACME menu"],
      ...["value='Test123!'>", "password", "=", "_x001B_]0;", "_x0007_"],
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

  it("shows no credential that the filter over the whole text hides", async () => {
    let seed = 11;
    const below = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return (seed >> 8) % n;
    };
    const pick = <T>(items: readonly T[]) => items[below(items.length)] as T;
    let marks = 0;
    const secret = () => `Zq${marks++}#9x`;
    const body = () => `MIIEZq${marks++}x9xAbCdEf`;
    const key = () =>
      pick(["password", "Password", "token", "DB_PASSWORD", "_auth"]);
    const plain = () => pick(["TC-01", "OK", "Login page", "", "step 1, 2"]);
    const gap = () => pick([[], [], [""], ["", ""]]);
    /** A cell whose last key has its value in another cell. */
    const open = () =>
      pick([
        ...[`${key()}:`, `${key()} =`, `${key()}: (new)`, `${key()}: Bearer`],
        ...[`${key()} (new):`, `${key()}: -`, `${key()}: see next column`],
        ...[`old ${key()}: ${secret()}, new ${key()}:`, `${key()}: (new) =`],
        ...[`${key()}: ${secret()}, ${key()}: Basic`, `[1] ${key()}: new`],
        ...[`${key()}: temporary, see next column`, `${key()}: soon; ask QA`],
        ...[`${key()}: ${pick(POINTERS)}`, `${key()}: ${pick(POINTERS)}-B`],
        ...[`${key()}: (temporary, ${LONG_HINT})`, `${key()}: (unclosed hint`],
        ...[`${key()}: ${secret()} >`, `${key()}: ${secret()} then`],
      ]);
    const row = (): string[] =>
      pick([
        () => [plain(), plain(), plain()],
        () => [plain(), `${key()}: ${secret()}`, plain()],
        () => [`user a, ${key()}=${secret()}`, plain(), plain()],
        () => [plain(), open(), ...gap(), secret(), plain()],
        () => [open(), ...gap(), secret(), `${key()}: ${secret()}`],
        () => [`${key()}: ${secret()}`, plain(), open(), secret()],
        () => [secret(), open(), plain()],
        () => [`${key()}: ${secret()} https://u:Zeb`, `${secret()}@host`],
        () => ["https://u:Zeb", `${secret()}@host`, `${key()}: ${secret()}`],
        () => [plain(), `${BEGIN}\n${body()}\n${END}`, plain()],
        () => [plain(), `${BEGIN}\n${body()}`],
        () => [BEGIN, body(), pick([END, plain()])],
        () => [body()],
        () => [plain(), body(), plain()],
        () => [`${body()}\n${body()}`, plain()],
        () => [pick([END, `${body()}\n${END}`])],
        () => [plain(), END],
      ])();
    const leaks: string[] = [];
    let hiddenMarks = 0;
    let shownRows = 0;
    for (let n = 0; n < 500; n++) {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet("Cases");
      const rows = Array.from({ length: 6 }, row);
      for (const cells of rows) sheet.addRow(cells);
      sheet.eachRow((r) => {
        r.eachCell((cell) => {
          if (below(6) === 0) cell.note = pick(["changed by QA", "see ACME"]);
          if (below(6) === 0) cell.fill = yellow;
        });
      });
      const bytes = await toBytes(workbook);
      const before = redactSecretLines((await xlsxToText(bytes)).text).text;
      const all =
        rows
          .flat()
          .join("\n")
          .match(/Zq\d+[#x]9x/g) ?? [];
      const marked = all.filter((mark) => !before.includes(mark));
      hiddenMarks += marked.length;
      const { sheets } = await workbookSheets(bytes);
      const views = [null, ["A"], ["B"], ["C"], ["D"], ["E"], ["F"]];
      const now = views
        .flatMap((columns) => sheets.flatMap((s) => render(s, columns)))
        .join("\n");
      shownRows += sheets
        .flatMap((s) => s.rows)
        .filter((r) => !r.hidden).length;
      for (const mark of marked) {
        if (now.includes(mark))
          leaks.push(`${mark} in ${JSON.stringify(rows)}`);
      }
    }
    expect(leaks.slice(0, 5), `${leaks.length} shown`).toEqual([]);
    expect(hiddenMarks).toBeGreaterThan(1000);
    expect(shownRows).toBeGreaterThan(300);
  }, 30_000);

  it.each([
    [20_000, "DEK-Info", BEGIN],
    [20_000, BEGIN, END],
    [20_000, END, BEGIN],
    [100, "password: (".repeat(2000), "password".repeat(3000)],
    [50, "token ".repeat(5000), `password: a${"!".repeat(30_000)}`],
    [50, `password: ${"(new)".repeat(6000)} x`, "Test123!"],
    [50, `password${" ".repeat(30_000)}x: Test123!`, "password: Test123!"],
  ])(
    "takes time in proportion to the text: %#",
    async (count, ...cells) => {
      const workbook = new ExcelJS.Workbook();
      const rows = workbook.addWorksheet("Rows");
      for (let r = 1; r <= count; r++) rows.addRow(cells);
      const bytes = await toBytes(workbook);
      const from = performance.now();
      const { sheets } = await workbookSheets(bytes);
      expect(performance.now() - from).toBeLessThan(5000);
      expect(sheets[0]?.hiddenRows).toHaveLength(count);
    },
    120_000
  );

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
