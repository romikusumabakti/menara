import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { MAX_EXTRACTED_CHARS } from "@/lib/assistant/upload-types";
import { buildWorkbook } from "@/lib/assistant/workbook-build";
import { hiddenCells } from "@/lib/assistant/workbook-hidden";
import type { Recipe } from "@/lib/assistant/workbook-recipe";
import {
  renderRow,
  type SheetText,
  workbookSheets,
} from "@/lib/assistant/workbook-text";

// What read_upload hides in a source stays hidden in a copy of it, or the
// copy is refused. All credentials here are invented.

const BEGIN = "-----BEGIN RSA PRIVATE KEY-----";
const END = "-----END RSA PRIVATE KEY-----";
const BODY = [
  "MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun",
  "VTLw7onLRnrq0/IzW7yWR7QkrmBL7jTKEn5u+qKhbwKfBstIs+bMY2Zkp18gnTxK",
  "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4",
] as const;
const SECRET = "Zx9!kq-Demo";

type Block = Recipe["sheets"][number]["blocks"][number];

async function book(
  rows: string[][],
  change: (sheet: ExcelJS.Worksheet) => void = () => {}
): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Login");
  sheet.addRows(rows);
  change(sheet);
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}

const copy = (
  from_row: number,
  to_row: number,
  columns: (string | null)[] | null = null,
  highlight = false
): Block => ({
  copy: { file_id: "a", sheet: "Login", from_row, to_row, columns },
  rows: null,
  highlight,
});

const build = (source: Uint8Array, blocks: Block[]) =>
  buildWorkbook(
    {
      filename: "cases.xlsx",
      sheets: [{ name: "Login", header: null, blocks }],
    },
    new Map([["a", source]])
  );

async function made(source: Uint8Array, ...blocks: Block[]) {
  const result = await build(source, blocks);
  if (!result.ok) throw new Error(result.error);
  return result.bytes;
}

/** The refusal, which never says a value. */
async function refusal(source: Uint8Array, ...blocks: Block[]) {
  const result = await build(source, blocks);
  if (result.ok) throw new Error("expected a refusal");
  expect(result.error).not.toContain(SECRET);
  for (const line of BODY) expect(result.error).not.toContain(line);
  return result.error;
}

/** All that read_upload can show: every column together, and each alone. */
async function readable(bytes: Uint8Array): Promise<string> {
  const { sheets } = await workbookSheets(bytes);
  const views = [null, ...["A", "B", "C", "D", "E", "F", "G"].map((c) => [c])];
  const render = (sheet: SheetText) =>
    views.flatMap((columns) => sheet.rows.map((r) => renderRow(r, columns)));
  return sheets.flatMap(render).join("\n");
}

const split = [
  ["Step", "Value", "Result"],
  ["password:", SECRET, "OK"],
  ["Open the page", "Home", "OK"],
];
const keyRows = [
  ["Note", "Text"],
  ["key", BEGIN],
  ["", BODY[0]],
  ["", BODY[1]],
  ["", BODY[2]],
  ["", END],
  ["last", "done"],
];

describe("a copy of a row with a credential over two cells", () => {
  it("is refused for the value's column alone, naming the rows", async () => {
    const error = await refusal(await book(split), copy(1, 3, ["B"]));
    expect(error).toContain('sheet "Login", block 1: in "Login" of file a');
    expect(error).toContain("in rows 2,");
    expect(error).toContain("all their columns in place");
    expect(error).toContain("leave these rows out");
  });

  it("passes with its label, and stays hidden when read", async () => {
    const source = await book(split);
    for (const columns of [null, ["A", "B"], ["A", null, "C", "B"]]) {
      for (const highlight of [false, true]) {
        const bytes = await made(source, copy(1, 3, columns, highlight));
        const text = await readable(bytes);
        expect(text).not.toContain(SECRET);
        expect(text).toContain("Home");
      }
    }
  });

  it.each([[["B", "A"]], [["B", "C", "A"]], [["C", null, "B"]]])(
    "is refused when the columns %j separate label and value",
    async (columns) => {
      expect(await refusal(await book(split), copy(1, 3, columns))).toContain(
        "in rows 2,"
      );
    }
  );

  it("is refused for rows cut out of a merged range, by its first row", async () => {
    const source = await book(split, (sheet) => sheet.mergeCells("B2:B3"));
    expect(await refusal(source, copy(3, 3, ["B"]))).toContain("in rows 2,");
  });

  it("passes without the row", async () => {
    const bytes = await made(
      await book(split),
      copy(1, 1, ["B"]),
      copy(3, 3, ["B"])
    );
    expect(await readable(bytes)).toContain("Home");
  });

  it("is checked in a copy of a copy", async () => {
    const first = await made(await book(split), copy(1, 3));
    await refusal(first, copy(2, 2, ["B"]));
    const second = await made(first, copy(2, 3));
    expect(await readable(second)).not.toContain(SECRET);
  });
});

describe("a copy of a row with a random word next to a credential", () => {
  // Read alone it is shown; a command with a password hides itself.
  const TOKEN = "kQ7xZ2pL9vT4mB8nR3wY6cD1";
  const rows = [
    ["TC-01", TOKEN, `password: ${SECRET}`],
    ["TC-02", "Home", "OK"],
  ];

  it("passes whole, and is refused without the credential next to it", async () => {
    const source = await book(rows);
    const text = await readable(await made(source, copy(1, 2)));
    expect(text).toContain("Home");
    for (const value of [TOKEN, SECRET, "TC-01"]) {
      expect(text).not.toContain(value);
    }
    for (const columns of [["B"], ["A", "B"]]) {
      const error = await refusal(source, copy(1, 2, columns));
      expect(error).toContain("in rows 1,");
      expect(error).not.toContain(TOKEN);
    }
  });

  it("is refused when the credential is in a note, which is not copied", async () => {
    const source = await book([rows[0]?.slice(0, 2) ?? []], (sheet) => {
      sheet.getCell("A1").note = `password: ${SECRET}`;
    });
    const error = await refusal(source, copy(1, 1));
    expect(error).toContain("in rows 1 because of a note");
    expect(error).not.toContain(TOKEN);
  });
});

describe("a copy of a private key over several rows", () => {
  it("is refused for rows inside the key, naming them", async () => {
    const source = await book(keyRows);
    expect(await refusal(source, copy(1, 1), copy(3, 4))).toContain(
      'block 2: in "Login" of file a, read_upload hides a credential or private key in rows 3-4,'
    );
    await refusal(source, copy(5, 5), copy(3, 3));
    // The END line alone hides the key text above it.
    const tail = await readable(await made(source, copy(4, 7)));
    expect(tail).toContain("done");
    for (const line of BODY) expect(tail).not.toContain(line);
  });

  it("passes for the whole key, and stays hidden when read", async () => {
    const source = await book(keyRows);
    for (const block of [copy(1, 7), copy(2, 6), copy(1, 7, null, true)]) {
      const text = await readable(await made(source, block));
      for (const line of BODY) expect(text).not.toContain(line);
    }
  });

  it("is looked at past the reading bound, in the source and in the copy", async () => {
    // The rows before the key fill the bound.
    const long = "word ".repeat(6000);
    const filler = Array.from({ length: 200 }, () => ["", long]);
    const source = await book([...filler, ...keyRows]);
    expect(filler.length * long.length).toBeGreaterThan(MAX_EXTRACTED_CHARS);
    expect(await refusal(source, copy(203, 204))).toContain("rows 203-204");
    // Read to the bound the copy ends inside the key, without its BEGIN.
    const cut = await book([
      ...filler.slice(0, 166),
      ["", `${long.slice(0, 19_000)}`],
      ...keyRows,
    ]);
    const { sheets, truncated } = await workbookSheets(cut);
    expect(truncated).toBe(true);
    expect(sheets[0]?.rows.at(-1)?.number).toBeLessThan(174);
    expect((await build(cut, [copy(1, 174)])).ok).toBe(true);
  }, 30_000);
});

describe("a copy longer than the reading bound", () => {
  const long = "word ".repeat(6000);
  const filler = Array.from({ length: 166 }, () => ["", long]);

  it("is refused for a value past the bound, which a next copy could move up", async () => {
    const source = await book([
      ...filler,
      ["", long],
      ["password:", SECRET],
      ["last", "done"],
    ]);
    expect(await refusal(source, copy(1, 169, ["B"]))).toContain("rows 168,");
    expect((await build(source, [copy(1, 169)])).ok).toBe(true);
  }, 30_000);

  it("is refused for key text whose END is past the bound", async () => {
    const source = await book([
      ...filler,
      ["", BEGIN],
      ["", BODY[0]],
      [long, END],
    ]);
    const cut = [copy(1, 166), copy(168, 169)];
    expect(await refusal(source, ...cut)).toContain("block 2");
    // Without the rows before it the END is read, and hides the text.
    expect((await build(source, [copy(168, 169)])).ok).toBe(true);
  }, 30_000);
});

describe("cells that may be copied alone", () => {
  it("passes a whole credential in one cell, hidden there too", async () => {
    const source = await book([["TC-01", `password: ${SECRET}`, "OK"]]);
    const text = await readable(await made(source, copy(1, 1, ["B"])));
    expect(text).not.toContain(SECRET);
    expect(
      await readable(await made(source, copy(1, 1, ["A", "C"])))
    ).toContain("TC-01");
  });

  it("passes a cell hidden only for the whole credential in its note", async () => {
    const source = await book([["TC-01", "Login page", "OK"]], (sheet) => {
      sheet.getCell("B1").note = `password: ${SECRET}`;
    });
    expect(await readable(source)).not.toContain("Login page");
    const text = await readable(await made(source, copy(1, 1, ["B"])));
    expect(text).toContain("Login page");
    expect(text).not.toContain(SECRET);
  });

  it.each([
    ["a key without its value", `token: Abc123!x, password: see the cell`],
    ["a private key that goes on", `${BEGIN} ${BODY[0]}`],
    ["the end of a private key", `${BODY[0]} ${END}`],
  ])("refuses a cell whose note has %s", async (_, note) => {
    const source = await book([["TC-01", SECRET, "OK"]], (sheet) => {
      sheet.getCell("B1").note = note;
    });
    expect(await readable(source)).not.toContain(SECRET);
    for (const columns of [null, ["A", "B", "C"], ["B"]]) {
      const error = await refusal(source, copy(1, 1, columns));
      // The copy was whole, or could not be mended by being whole.
      expect(error).toContain(
        "in rows 1 because of a note, and notes are not copied. Leave these rows out"
      );
      expect(error).not.toContain("all their columns");
    }
  });

  it("advises to leave out only the rows hidden because of a note", async () => {
    const source = await book(
      [
        ["TC-01", SECRET],
        ["password:", SECRET],
      ],
      (sheet) => {
        sheet.getCell("B1").note = "password: see the cell";
      }
    );
    const error = await refusal(source, copy(1, 2, ["B"]));
    expect(error).toContain("in rows 1 because of a note");
    expect(error).toContain("in rows 2, and this copy would show part of it");
  });

  it("hides a text that only looks like it has a note", async () => {
    const source = await book([[`page [note: password: ${SECRET}]`]]);
    const text = await readable(await made(source, copy(1, 1)));
    expect(text).not.toContain(SECRET);
  });
});

describe("hiddenCells", () => {
  it("fails for a sheet it does not know instead of calling it shown", async () => {
    const isHidden = await hiddenCells(await book(split));
    expect(isHidden("Login", 2, 2)).toBe(true);
    expect(isHidden("Login", 3, 2)).toBe(false);
    expect(() => isHidden("Other", 2, 2)).toThrow("Other");
  });
});

describe("random copies of random sheets", () => {
  it("never show a marked value that is hidden in the source", async () => {
    // mulberry32.
    let seed = 23;
    const below = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const pick = <T>(items: readonly T[]) => items[below(items.length)] as T;
    let marks = 0;
    const secret = () => `Zq${marks++}#9x`;
    const body = () => `MIIEZq${marks++}x9xAbCdEf`;
    const key = () => pick(["password", "token", "DB_PASSWORD", "_auth"]);
    const plain = () => pick(["TC-01", "OK", "Login page", "", "step 1, 2"]);
    const open = () =>
      pick([
        ...[`${key()}:`, `${key()} =`, `${key()}: (new)`, `${key()}: Bearer`],
        ...[
          `${key()}: see next column`,
          `old ${key()}: ${secret()}, new ${key()}:`,
        ],
        ...[`${key()}: ${secret()} then`, `${key()}: (unclosed hint`],
      ]);
    const row = (): string[] =>
      pick([
        () => [plain(), plain(), plain()],
        () => [plain(), plain(), plain(), plain()],
        () => [plain(), `${key()}: ${secret()}`, plain()],
        () => [plain(), open(), secret(), plain()],
        () => [open(), "", secret(), `${key()}: ${secret()}`],
        () => ["https://u:Zeb", `${secret()}@host`, `${key()}: ${secret()}`],
        () => [plain(), `${BEGIN}\n${body()}\n${END}`, plain()],
        () => [plain(), `${BEGIN}\n${body()}`],
        () => [BEGIN, body(), pick([END, plain()])],
        () => [body()],
        () => [plain(), body(), plain()],
        () => [pick([END, `${body()}\n${END}`])],
      ])();
    const LETTERS = ["A", "B", "C", "D"];
    const columnsOf = () =>
      pick([
        () => null,
        () => [pick(LETTERS)],
        () => [pick(LETTERS), pick(LETTERS)],
        () => [...LETTERS].sort(() => below(3) - 1),
        () => ["A", null, "B", "C"],
      ])();

    const leaks: string[] = [];
    const count = { refused: 0, passed: 0, hiddenAndCopied: 0 };
    for (let n = 0; n < 600; n++) {
      const rows = Array.from({ length: 7 }, row);
      const source = await book(rows, (sheet) => {
        // The columns a copy can name exist.
        sheet.getCell("D8").value = "end";
        sheet.eachRow((r) => {
          r.eachCell((cell) => {
            if (below(8) === 0) {
              // An open key may mean the cell; a whole one goes on no secret.
              cell.note = /Zq\d/.test(String(cell.value))
                ? pick(["changed by QA", `${key()}: see the cell`])
                : `${key()}: ${secret()}`;
            }
            if (below(8) === 0) {
              cell.fill = {
                type: "pattern",
                pattern: "solid",
                fgColor: { argb: "FFFFFF00" },
              };
            }
          });
        });
      });
      const blocks = Array.from({ length: 1 + below(3) }, () => {
        const from = 1 + below(8);
        return copy(from, from + below(9 - from), columnsOf(), below(4) === 0);
      });
      const result = await build(source, blocks);
      if (!result.ok) {
        expect(result.error).toContain("read_upload hides");
        expect(result.error).not.toMatch(/Zq\d/);
        count.refused++;
        continue;
      }
      count.passed++;
      const before = await readable(source);
      const after = await readable(result.bytes);
      const all =
        rows
          .flat()
          .join("\n")
          .match(/Zq\d+[#x]9x/g) ?? [];
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(result.bytes.slice().buffer);
      const copied = JSON.stringify(workbook.worksheets[0]?.getSheetValues());
      for (const mark of all.filter((m) => !before.includes(m))) {
        if (copied.includes(mark)) count.hiddenAndCopied++;
        if (after.includes(mark)) {
          leaks.push(`${mark} in ${JSON.stringify({ rows, blocks })}`);
        }
      }
    }
    console.info(count);
    expect(leaks.slice(0, 3), `${leaks.length} shown`).toEqual([]);
    expect(count.refused).toBeGreaterThan(150);
    expect(count.passed).toBeGreaterThan(100);
    expect(count.hiddenAndCopied).toBeGreaterThan(50);
  }, 60_000);
});
