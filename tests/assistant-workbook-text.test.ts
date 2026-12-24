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
import { openpyxlBytes, unzip, zip } from "./support/upload-fixtures";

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

  describe("next to a hidden credential", () => {
    const CREDENTIAL = "password: Test123!";
    // The filter takes this for a credential only together with another one.
    const WORD = "kQ7xZ2pL9vT4mB8nR3wY6cD1";
    // It takes these for one also when they stand alone.
    const forms = [
      "Authorization: Bearer Zebra991abcdef",
      "Send basic Zebra991abcdef",
      "sshpass -p Zebra991x ssh host",
      "curl -u acme:Zebra991x https://example.com",
      "redis-cli -a Zebra991x",
      "mysql -u root -pZebra991x",
    ];

    it.each(forms)("hides only the cell with %s", async (form) => {
      const steps = `1. Open the terminal\n2. ${form}\n3. See the result`;
      const sheet = await readOne({
        1: [form, CREDENTIAL, "OK"],
        2: ["TC-02", steps, "OK"],
      });
      expect(render(sheet)).toEqual([
        `1: ${REDACTED_LINE},${REDACTED_LINE},OK`,
        `2: TC-02,${REDACTED_LINE},OK`,
      ]);
      expect(render(sheet, ["C"])).toEqual(["1: OK", "2: OK"]);
      expect(sheet.hiddenRows).toEqual([1, 2]);
    });

    it.each(forms)("hides only the cell of a note with %s", async (form) => {
      const workbook = new ExcelJS.Workbook();
      const notes = workbook.addWorksheet("Notes");
      notes.addRow([CREDENTIAL, "Login", "OK"]);
      note(notes, "B1", `Changed by QA\n${form}`);
      const [read] = (await workbookSheets(await toBytes(workbook))).sheets;
      if (!read) throw new Error("no sheet");
      expect(render(read)).toEqual([`1: ${REDACTED_LINE},${REDACTED_LINE},OK`]);
    });

    it("hides the whole row for a random word", async () => {
      const steps = `1. Open the terminal\n2. ${WORD}\n3. See the result`;
      const sheet = await readOne({
        1: [WORD, CREDENTIAL],
        2: [CREDENTIAL, "OK", steps],
        3: ["https://admin:Test123!@example.com/", WORD],
        4: ["TC-02", "Report"],
      });
      for (const columns of [null, ["A"], ["B"], ["C"]]) {
        const rows = render(sheet, columns);
        expect(rows.slice(0, 3)).toEqual([hidden(1), hidden(2), hidden(3)]);
      }
      expect(sheet.hiddenRows).toEqual([1, 2, 3]);
      expect(render(sheet)[3]).toBe("4: TC-02,Report");
    });

    it("hides the whole row for a note with a random word", async () => {
      const workbook = new ExcelJS.Workbook();
      const notes = workbook.addWorksheet("Notes");
      notes.addRow([CREDENTIAL, "Login"]);
      note(notes, "B1", WORD);
      notes.addRow([CREDENTIAL, "Login"]);
      note(notes, "B2", `Changed by QA\n${WORD}`);
      notes.addRow([WORD, "Login"]);
      note(notes, "B3", CREDENTIAL);
      const [read] = (await workbookSheets(await toBytes(workbook))).sheets;
      if (!read) throw new Error("no sheet");
      expect(render(read)).toEqual([hidden(1), hidden(2), hidden(3)]);
    });

    it.each([
      "Bearer token is sent",
      "Basic authentication",
      "TC-LOGIN-001",
      "Klik Lupa password lalu masukkan token dari email",
      "The password field shows an error when the token is expired",
      "Rp 1.500.000",
      "2026-12-24 09:30",
      "qa.user@example.com",
      "https://example.com/reports/monthly?year=2026&page=2",
      "#login-form > button.btn-primary",
      "test-cases-2026.xlsx",
      "v2.14.3",
    ])("keeps an ordinary cell: %s", async (cell) => {
      const sheet = await readOne({ 1: [cell, CREDENTIAL, "OK"] });
      expect(render(sheet)).toEqual([`1: ${cell},${REDACTED_LINE},OK`]);
    });

    it("keeps such a cell in a row without a hidden one", async () => {
      const sheet = await readOne({ 1: [WORD, "OK"] });
      expect(render(sheet)).toEqual([`1: ${WORD},OK`]);
    });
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
    [50, "password: Test123!", "-u a:".repeat(3900)],
    [50, "password: Test123!", "aB3".repeat(6500)],
    [20_000, "password: Test123!", "mysql -u root --port 3306", "OK"],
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

/** A workbook whose style 1 is a highlight. */
function highlightedBytes(): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet("Orders").getCell("A1").fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FFFFFF00" },
  };
  return toBytes(workbook);
}

describe("opening a workbook", () => {
  const SHEET1 = "xl/worksheets/sheet1.xml";

  /** A sheet of `rows` XML, `after` them, and other changed parts. */
  async function raw(
    rows: string,
    after = "",
    edits: Record<string, (xml: string) => string> = {}
  ): Promise<Uint8Array> {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("Orders").addRow(["x"]);
    workbook.getWorksheet("Orders")!.getCell("A1").numFmt = "yyyy-mm-dd";
    const parts = unzip(await toBytes(workbook));
    for (const [path, edit] of Object.entries(edits)) {
      parts[path] = edit(parts[path] ?? "");
    }
    parts[SHEET1] = (parts[SHEET1] ?? "").replace(
      /<sheetData>.*<\/sheetData>/,
      () => `<sheetData>${rows}</sheetData>${after}`
    );
    return zip(parts);
  }
  const text = (address: string, value: string) =>
    `<c r="${address}" t="inlineStr"><is><t>${value}</t></is></c>`;
  /** The sheet's text from both readers, which show the same. */
  async function both(bytes: Uint8Array): Promise<string[]> {
    const [sheet] = (await workbookSheets(bytes)).sheets;
    if (!sheet) throw new Error("no sheet");
    const plain = (await xlsxToText(bytes)).text.split("\n").slice(1);
    for (const row of sheet.rows) {
      expect(`${row.number}: ${plain[row.number - 1]}`).toBe(
        renderRow(row, null)
      );
    }
    return render(sheet);
  }

  const names = (range: string) => ({
    "xl/workbook.xml": (xml: string) =>
      xml.replace(
        "</sheets>",
        `</sheets><definedNames><definedName name="all">Orders!${range}</definedName></definedNames>`
      ),
  });
  const ROWS = `<row r="1">${text("A1", "a")}${text("B1", "b")}</row><row r="2">${text("A2", "c")}</row>`;
  it.each([
    [
      "merged range",
      '<mergeCells><mergeCell ref="A1:XFD1048576"/></mergeCells>',
      {},
      ["1: a"],
    ],
    [
      "data validation",
      '<dataValidations><dataValidation type="list" sqref="A1:XFD1048576"><formula1>"x,y"</formula1></dataValidation></dataValidations>',
      {},
      ["1: a,b", "2: c"],
    ],
    [
      "conditional format",
      '<conditionalFormatting sqref="A1:XFD1048576"><cfRule type="expression" priority="1"><formula>1</formula></cfRule></conditionalFormatting>',
      {},
      ["1: a,b", "2: c"],
    ],
    ["defined name", "", names("$A$1:$XFD$1048576"), ["1: a,b", "2: c"]],
  ])(
    "reads a %s over the whole sheet at once",
    async (_, after, edits, shown) => {
      const bytes = await raw(ROWS, after, edits);
      const started = performance.now();
      const memory = process.memoryUsage().rss;
      expect(await both(bytes)).toEqual(shown);
      expect(performance.now() - started).toBeLessThan(2000);
      expect(process.memoryUsage().rss - memory).toBeLessThan(
        200 * 1024 * 1024
      );
    }
  );

  it("reads thousands of merged ranges", async () => {
    const count = 20_000;
    const bytes = await raw(
      Array.from(
        { length: count },
        (_, i) => `<row r="${i + 1}">${text(`A${i + 1}`, "a")}</row>`
      ).join(""),
      `<mergeCells>${Array.from({ length: count }, (_, i) => `<mergeCell ref="A${i + 1}:B${i + 1}"/>`).join("")}</mergeCells>`
    );
    const started = performance.now();
    expect((await workbookSheets(bytes)).sheets[0]?.rows).toHaveLength(count);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("shows a merge partly outside the used range once, at its first cell", async () => {
    const bytes = await raw(
      `<row r="1">${text("A1", "a")}</row><row r="2">${text("A2", "b")}${text("B2", "covered")}</row><row r="3">${text("A3", "covered")}${text("D3", "d")}</row>`,
      '<mergeCells><mergeCell ref="A2:C500000"/></mergeCells>'
    );
    expect(await both(bytes)).toEqual(["1: a", "2: b", "3: ,,,d"]);
  });

  it("keeps the highlight of a column at an empty merged range's first cell", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Orders");
    sheet.getColumn(2).fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFFFFF00" },
    };
    for (const r of [1, 2, 3]) sheet.getCell(`A${r}`).value = `a${r}`;
    const parts = unzip(await toBytes(workbook));
    // As programs write it that leave empty cells out.
    parts[SHEET1] = (parts[SHEET1] ?? "").replace(
      "</sheetData>",
      '</sheetData><mergeCells><mergeCell ref="B2:B3"/></mergeCells>'
    );
    expect(await both(await zip(parts))).toEqual([
      "1: a1",
      "2: a2,[highlight] ",
      "3: a3",
    ]);
  });

  it("shows formula results of 0 and FALSE, and an empty one as empty", async () => {
    const bytes = await raw(
      '<row r="1"><c r="A1"><f>1-1</f><v>0</v></c></row>' +
        '<row r="2"><c r="A2"><f>1-1</f><v>0</v></c><c r="B2" t="b"><f>1=2</f><v>0</v></c><c r="C2" t="str"><f>""</f><v></v></c><c r="D2"><v>0</v></c><c r="E2" t="b"><v>0</v></c><c r="F2"><f>1+1</f><v>2</v></c></row>' +
        '<row r="3"><c r="A3" t="str"><f>""</f><v></v></c></row>'
    );
    expect(await both(bytes)).toEqual(["1: 0", "2: 0,false,,0,false,2"]);
  });

  it("shows an ISO date as any other date of that day", async () => {
    const bytes = await raw(
      '<row r="1"><c r="A1" s="1"><v>46380</v></c><c r="B1" s="1" t="d"><v>2026-12-24</v></c><c r="C1" t="d"><v>2026-12-24T00:00:00Z</v></c><c r="D1" t="d"><f>TODAY()</f><v>2026-12-24</v></c></row>' +
        '<row r="2"><c r="A2" t="d"><v>2026-02-30</v></c><c r="B2" t="d"><v>2026-12-24T06:00:00+07:00</v></c><c r="C2" t="e"><v>#N/A</v></c></row>'
    );
    const [first, second] = await both(bytes);
    const dates = first?.slice("1: ".length).split(",") ?? [];
    expect(dates[0]).toContain("Dec 24 2026");
    expect(dates).toEqual(new Array(4).fill(dates[0]));
    expect(second).toBe("2: 2026-02-30,2026-12-24T06:00:00+07:00,#N/A");
  });

  it("shows a formula's error result as an error cell's", async () => {
    const bytes = await raw(
      '<row r="1"><c r="A1" t="e"><v>#N/A</v></c><c r="B1" t="e"><f>NA()</f><v>#N/A</v></c><c r="C1" s="1" t="e"><f>1/0</f><v>#DIV/0!</v></c></row>' +
        '<row r="2"><c r="A2" t="e"><f t="shared" ref="A2:B2" si="0">1/0</f><v>#DIV/0!</v></c><c r="B2"><f t="shared" si="0"/><v>5</v></c></row>'
    );
    expect(await both(bytes)).toEqual(["1: #N/A,#N/A,#DIV/0!", "2: #DIV/0!,5"]);
  });

  it("reads notes and tables in the parts openpyxl names", async () => {
    const [sheet, plain] = await Promise.all([
      workbookSheets(await openpyxlBytes()),
      xlsxToText(await openpyxlBytes()),
    ]);
    expect(render(sheet.sheets[0]!)).toEqual([
      "1: Item,Qty [note: check this & that]",
      "2: a,1",
    ]);
    expect(plain.text).toBe(
      "## Sheet: Orders\nItem,Qty [note: check this & that]\na,1"
    );
  });

  it("hides a credential in such a note", async () => {
    const [sheet] = (
      await workbookSheets(await openpyxlBytes("password: Sup3rS3cret!"))
    ).sheets;
    expect(render(sheet!).join("\n")).not.toContain("Sup3rS3cret!");
  });

  // Small files that made the readers take minutes, or gigabytes.
  describe("bounds", () => {
    const RELS = "xl/worksheets/_rels/sheet1.xml.rels";
    const TYPES =
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const relationships = (all: string[]) =>
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${all.join("")}</Relationships>`;
    const relationship = (id: string, type: string, target: string) =>
      `<Relationship Id="${id}" Type="${TYPES}/${type}" Target="${target}"/>`;
    const many = (count: number, item: (n: number) => string) =>
      Array.from({ length: count }, (_, i) => item(i + 1));
    const notes = (count: number) =>
      `<comments><authors/><commentList>${many(count, (n) => `<comment ref="A${n}"><text><r><t>n${n}</t></r></text></comment>`).join("")}</commentList></comments>`;

    /** A workbook of `count` sheets with the same XML, and other parts. */
    async function sheets(
      count: number,
      xml: string,
      parts: Record<string, string> = {}
    ): Promise<Uint8Array> {
      const all = unzip(await raw(""));
      const list = many(
        count,
        (n) => `<sheet name="S${n}" sheetId="${n}" r:id="w${n}"/>`
      );
      all["xl/workbook.xml"] = (all["xl/workbook.xml"] ?? "").replace(
        /<sheets>.*<\/sheets>/,
        `<sheets>${list.join("")}</sheets>`
      );
      all["xl/_rels/workbook.xml.rels"] = relationships([
        relationship("styles", "styles", "styles.xml"),
        ...many(count, (n) =>
          relationship(`w${n}`, "worksheet", `worksheets/sheet${n}.xml`)
        ),
      ]);
      for (let n = 1; n <= count; n++) {
        all[`xl/worksheets/sheet${n}.xml`] =
          `<worksheet xmlns:r="${TYPES}">${xml}</worksheet>`;
      }
      return zip({ ...all, ...parts });
    }

    /** What `read` gives or throws, in under 3 s and 300 MB. */
    async function cheap<T>(read: () => Promise<T>): Promise<T | Error> {
      Bun.gc(true);
      const memory = process.memoryUsage().rss;
      const started = performance.now();
      const result = await read().catch((error: Error) => error);
      expect(performance.now() - started).toBeLessThan(3000);
      expect(process.memoryUsage().rss - memory).toBeLessThan(
        300 * 1024 * 1024
      );
      return result;
    }
    const readBoth = (bytes: Uint8Array) =>
      cheap(async () => [
        (await workbookSheets(bytes)).sheets.map((sheet) => render(sheet)),
        (await xlsxToText(bytes)).text,
      ]);
    const first = async (bytes: Uint8Array) => {
      const read = await readBoth(bytes);
      if (read instanceof Error) throw read;
      return read[0]?.[0];
    };

    it("looks for ISO dates in tags that never end", async () => {
      const cells = '<c t="d" '.repeat(100_000);
      expect(
        await first(
          await raw(`<!-- ${cells} --><row r="1">${text("A1", "a")}</row>`)
        )
      ).toEqual(["1: a"]);
      const quoted = `<c t="d" x="${'<c t="d" x='.repeat(100_000)}`;
      expect(
        await first(
          await raw(`<!-- ${quoted} --><row r="1">${text("A1", "a")}</row>`)
        )
      ).toEqual(["1: a"]);
    });

    it("refuses a tag that is too long", async () => {
      const bytes = await raw(
        `<row r="1" x="${"y".repeat(2 * 1024 * 1024)}"/>`
      );
      expect(await readBoth(bytes)).toEqual(new Error("a tag is too long"));
    });

    it("reads a part with notes once for a sheet, and for one sheet only", async () => {
      const rows = `<sheetData>${many(3, (n) => `<row r="${n}">${text(`A${n}`, "a")}</row>`).join("")}</sheetData>`;
      const merged = `${rows}<mergeCells><mergeCell ref="A1:A2"/></mergeCells>`;
      const parts = {
        "xl/comments1.xml": notes(50_000),
        [RELS]: relationships(
          many(50_000, (n) =>
            relationship(`c${n}`, "comments", "../comments1.xml")
          )
        ),
      };
      expect(await first(await sheets(1, merged, parts))).toEqual([
        "1: a [note: n1]",
        "3: a [note: n3]",
      ]);
      const shared = await sheets(2, merged, {
        ...parts,
        "xl/worksheets/_rels/sheet2.xml.rels": parts[RELS],
      });
      expect(await readBoth(shared)).toEqual(
        new Error("two sheets have the same notes")
      );
    });

    it("refuses rows and cells outside a sheet", async () => {
      for (const row of [
        `<row r="4294967295">${text("A4294967295", "a")}</row>`,
        `<row r="1048577">${text("A1048577", "a")}</row>`,
      ]) {
        expect(await readBoth(await raw(row))).toEqual(
          new Error("a row is outside the sheet")
        );
      }
      expect(
        await readBoth(await raw(`<row r="1">${text("XFE1", "a")}</row>`))
      ).toEqual(new Error("a cell is outside the sheet"));
    });

    it("walks only the rows that exist", async () => {
      const row = `<sheetData><row r="1048576">${text("A1048576", "end")}</row></sheetData>`;
      expect(await first(await sheets(2000, row))).toEqual(["1048576: end"]);
    });

    it("makes no cells up to the last one of a row", async () => {
      const rows = (count: number) =>
        `<sheetData>${many(count, (n) => `<row r="${n}"><c r="A${n}"><v>${n}</v></c><c r="XFD${n}" s="1"/></row>`).join("")}</sheetData>`;
      // Style 1 is a date format here: the cells show nothing.
      const plain = await first(await sheets(1, rows(10_000)));
      expect(plain).toHaveLength(10_000);
      expect(plain?.at(-1)).toBe("10000: 10000");
      // And a highlight here, which column B has too.
      const marked = await sheets(
        1,
        `<cols><col min="2" max="2" style="1"/></cols>${rows(1)}`,
        {
          "xl/styles.xml":
            unzip(await highlightedBytes())["xl/styles.xml"] ?? "",
        }
      );
      expect(await first(marked)).toEqual([
        `1: 1,[highlight] ${",".repeat(16_382)}[highlight] `,
      ]);
    });

    it("makes no columns after the last cell, and no drawings", async () => {
      const cell = `<cols><col min="1" max="16384" width="9"/></cols><sheetData><row r="1">${text("A1", "a")}</row></sheetData>`;
      expect(await first(await sheets(4000, cell))).toEqual(["1: a"]);

      const anchor =
        '<xdr:twoCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to><xdr:pic><xdr:blipFill><a:blip r:embed="i"/></xdr:blipFill></xdr:pic></xdr:twoCellAnchor>';
      const count = 1000;
      const parts: Record<string, string> = {
        "xl/drawings/drawing1.xml": `<xdr:wsDr>${anchor.repeat(3000)}</xdr:wsDr>`,
        "xl/drawings/_rels/drawing1.xml.rels": relationships([
          relationship("i", "image", "../media/image1.png"),
        ]),
        "xl/media/image1.png": "png",
      };
      for (let n = 1; n <= count; n++) {
        parts[`xl/worksheets/_rels/sheet${n}.xml.rels`] = relationships([
          relationship("d", "drawing", "../drawings/drawing1.xml"),
        ]);
      }
      const drawn = `<sheetData><row r="1">${text("A1", "a")}</row></sheetData><drawing r:id="d"/>`;
      expect(await first(await sheets(count, drawn, parts))).toEqual(["1: a"]);
    });

    it("refuses too many columns in all sheets together", async () => {
      const cell = `<sheetData><row r="1">${text("XFD1", "a")}</row></sheetData>`;
      expect(await readBoth(await sheets(4000, cell))).toEqual(
        new Error("too many columns")
      );
    });

    it("looks a column's style up once", async () => {
      const cols = many(
        16_384,
        (n) => `<col min="${n}" max="${n}" width="9"/>`
      );
      const merges = many(
        10_000,
        (n) => `<mergeCell ref="XFC${2 * n}:XFD${2 * n + 1}"/>`
      );
      const xml = `<cols>${cols.join("")}</cols><sheetData><row r="1">${text("A1", "a")}</row></sheetData><mergeCells>${merges.join("")}</mergeCells>`;
      expect(await first(await sheets(1, xml))).toEqual(["1: a"]);
    });

    it("reads row-wide merges on every row", async () => {
      const rows = many(
        18_000,
        (n) => `<row r="${n}">${text(`A${n}`, "a")}${text(`C${n}`, "x")}</row>`
      );
      const merges = many(18_000, (n) => `<mergeCell ref="A${n}:XFD${n}"/>`);
      const xml = `<sheetData>${rows.join("")}</sheetData><mergeCells>${merges.join("")}</mergeCells>`;
      const read = await first(await sheets(1, xml));
      expect(read?.at(-1)).toBe("18000: a");
    });

    it("takes a merged range of one cell as a cell", async () => {
      const xml = `<sheetData><row r="1">${text("A1", "a")}</row></sheetData><mergeCells><mergeCell ref="D4"/></mergeCells>`;
      const bytes = await sheets(2, xml);
      expect(await first(bytes)).toEqual(["1: a"]);
      // Its row is there, empty.
      expect((await xlsxToText(bytes)).text).toBe(
        "## Sheet: S1\na\n\n\n\n\n## Sheet: S2\na"
      );
    });
  });
});
