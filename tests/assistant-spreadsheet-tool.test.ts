import ExcelJS from "exceljs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UploadRef } from "@/lib/assistant/file-store";
import type { ToolContext } from "@/lib/assistant/tool-defs";
import { DOCX_MEDIA_TYPE, XLSX_MEDIA_TYPE } from "@/lib/assistant/upload-types";
import type { Recipe } from "@/lib/assistant/workbook-recipe";

// create_spreadsheet through the tool dispatcher, over an in-memory object
// storage and file table; the workbooks are built and read for real. The SQL
// itself runs against Postgres in assistant-files-scratch.test.ts, the turn
// around it in assistant-run-turn.test.ts.

const USER = "0197f3a0-1b2c-7def-8000-00000000f001";
const CONV = "0197f3a0-1b2c-7def-8000-00000000c001";
const ANSWER = "0197f3a0-1b2c-7def-8000-0000000d0002";
const EARLIER_ANSWER = "0197f3a0-1b2c-7def-8000-0000000d0001";
const CASES = "0197f3a0-1b2c-7def-8000-0000000a0001";
const NOTES = "0197f3a0-1b2c-7def-8000-0000000a0002";

type Row = UploadRef & {
  userId: string;
  conversationId: string;
  messageId: string;
};

const state = vi.hoisted(() => ({
  objects: new Map<string, { bytes: Uint8Array; contentType: string }>(),
  rows: [] as Row[],
  /** The answer still streams and its chat exists. */
  answerLives: true,
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));

const storage = vi.hoisted(() => ({
  putObject: vi.fn(async (key: string, bytes: Buffer, contentType: string) => {
    state.objects.set(key, { bytes: new Uint8Array(bytes), contentType });
  }),
  deleteObject: vi.fn(async (key: string) => {
    state.objects.delete(key);
  }),
  getObjectBytes: vi.fn(async (key: string) => {
    const object = state.objects.get(key);
    if (!object) throw new Error("NoSuchKey");
    return new Uint8Array(object.bytes);
  }),
}));
vi.mock("@/lib/storage", () => storage);

const store = vi.hoisted(() => ({
  insertMadeFile: vi.fn(async (row: Row) => {
    if (!state.answerLives) return false;
    state.rows.push(row);
    return true;
  }),
  deleteMadeFile: vi.fn(
    async (of: {
      userId: string;
      conversationId: string;
      messageId: string;
      fileId: string;
    }) => {
      const row = state.rows.find(
        (r) =>
          r.id === of.fileId &&
          r.userId === of.userId &&
          r.conversationId === of.conversationId &&
          r.messageId === of.messageId
      );
      state.rows = state.rows.filter((r) => r !== row);
      return row?.storageKey ?? null;
    }
  ),
}));
vi.mock("@/lib/assistant/file-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/file-store")>()),
  ...store,
}));

const { executeTool } = await import("@/lib/assistant/tool-defs");
const { assistantActions, callAssistantAction } = await import(
  "@/lib/assistant/action-tools"
);
const { createUploadReading } = await import("@/lib/assistant/upload-reader");
const { createSpreadsheetCalls, MAX_MADE_FILES, MAX_SOURCE_BYTES } =
  await import("@/lib/assistant/tools/spreadsheets");

type Copy = NonNullable<Recipe["sheets"][number]["blocks"][number]["copy"]>;
type Rows = NonNullable<Recipe["sheets"][number]["blocks"][number]["rows"]>;

const copyOf = (
  file_id: string,
  to_row: number,
  extra: Partial<Copy> = {}
) => ({
  copy: {
    file_id,
    sheet: "Login",
    from_row: 1,
    to_row,
    columns: null,
    ...extra,
  },
  rows: null,
  highlight: false,
});
const newRows = (...values: Rows) => ({
  copy: null,
  rows: values,
  highlight: true,
});
const recipe = (
  blocks: Recipe["sheets"][number]["blocks"],
  filename = "cases.xlsx"
): Recipe => ({ filename, sheets: [{ name: "Login", header: null, blocks }] });

async function workbook(rows: string[][]): Promise<Uint8Array> {
  const book = new ExcelJS.Workbook();
  book.addWorksheet("Login").addRows(rows);
  return new Uint8Array(await book.xlsx.writeBuffer());
}

const caseRows = [
  ["Menu", "Result"],
  ["Login", "Pass"],
  ["Reports", "Fail"],
];

/** A stored file of an earlier message of the chat. */
function stored(
  id: string,
  filename: string,
  mediaType: string,
  bytes: Uint8Array
): UploadRef {
  const storageKey = `assistant/${USER}/${id}`;
  state.objects.set(storageKey, { bytes, contentType: mediaType });
  return { id, filename, mediaType, size: bytes.byteLength, storageKey };
}

const casesUpload = async () =>
  stored(CASES, "cases.xlsx", XLSX_MEDIA_TYPE, await workbook(caseRows));

function context(
  uploads: UploadRef[],
  extra: Partial<ToolContext> = {}
): ToolContext {
  return {
    mode: "pinned",
    snaps: [],
    sources: [],
    versions: {} as never,
    viewer: { userId: USER } as never,
    data: {} as never,
    attachments: [],
    uploads,
    nativeFiles: false,
    reading: createUploadReading(),
    conversationId: CONV,
    messageId: ANSWER,
    made: new Set(),
    making: createSpreadsheetCalls(),
    ...extra,
  } as ToolContext;
}

type Made = {
  file_id: string;
  filename: string;
  sheets: unknown[];
  leftOut: string[];
  replaced: string[];
  notReplaced: string[];
};

const create = (ctx: ToolContext, input: Recipe) =>
  executeTool("create_spreadsheet", input, ctx);

async function made(ctx: ToolContext, input: Recipe): Promise<Made> {
  const result = await create(ctx, input);
  if (!result.ok) throw new Error(result.error);
  return result.data as Made;
}

async function refusal(ctx: ToolContext, input: Recipe): Promise<string> {
  const result = await create(ctx, input);
  if (result.ok) throw new Error("expected a refusal");
  return result.error;
}

/** The cells of the stored object's first sheet. */
async function cellsOf(fileId: string): Promise<unknown[][]> {
  const object = state.objects.get(`assistant/${USER}/${fileId}`);
  if (!object) throw new Error("no object");
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(object.bytes.slice().buffer);
  const rows: unknown[][] = [];
  book.worksheets[0]?.eachRow((row) => {
    rows.push((row.values as unknown[]).slice(1));
  });
  return rows;
}

const objectIds = () =>
  [...state.objects.keys()].map((key) => key.split("/").at(-1));

beforeEach(() => {
  vi.clearAllMocks();
  state.objects = new Map();
  state.rows = [];
  state.answerLives = true;
});

describe("create_spreadsheet", () => {
  it("stores the file on the answer and returns its id and counts", async () => {
    const ctx = context([await casesUpload()]);
    const result = await create(
      ctx,
      recipe([copyOf(CASES, 3), newRows(["Export", null])], "Q3 cases")
    );
    if (!result.ok) throw new Error(result.error);
    const data = result.data as Made;
    expect(data).toEqual({
      file_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      filename: "Q3 cases.xlsx",
      sheets: [
        {
          name: "Login",
          rows: 4,
          copied: [{ file_id: CASES, rows: 3 }],
          new: 1,
        },
      ],
      leftOut: [],
      replaced: [],
      notReplaced: [],
    });
    expect(result.meta).toEqual({ madeFileId: data.file_id });

    const storageKey = `assistant/${USER}/${data.file_id}`;
    const object = state.objects.get(storageKey);
    expect(object?.contentType).toBe(XLSX_MEDIA_TYPE);
    const file = {
      id: data.file_id,
      filename: "Q3 cases.xlsx",
      mediaType: XLSX_MEDIA_TYPE,
      size: object?.bytes.byteLength,
      storageKey,
    };
    expect(state.rows).toEqual([
      { ...file, userId: USER, conversationId: CONV, messageId: ANSWER },
    ]);
    expect(ctx.uploads.at(-1)).toEqual(file);
    expect([...ctx.made]).toEqual([data.file_id]);
    expect(await cellsOf(data.file_id)).toEqual([...caseRows, ["Export"]]);
  });

  it("reads the made file with read_upload in the same turn", async () => {
    const ctx = context([]);
    const { file_id } = await made(
      ctx,
      recipe([newRows(["Menu"], ["Export"])])
    );
    const read = await executeTool("read_upload", { file_id }, ctx);
    expect(read).toMatchObject({
      ok: true,
      data: { text: expect.stringContaining("2: [highlight] Export") },
    });
  });

  it("appends to a file made in this answer and leaves one row and one object", async () => {
    const ctx = context([await casesUpload()]);
    const first = await made(ctx, recipe([copyOf(CASES, 3)]));
    await executeTool("read_upload", { file_id: first.file_id }, ctx);
    const second = await made(
      ctx,
      recipe([copyOf(first.file_id, 3), newRows(["Export"])])
    );

    expect(second.replaced).toEqual([first.file_id]);
    expect(state.rows.map((r) => r.id)).toEqual([second.file_id]);
    expect(objectIds()).toEqual([CASES, second.file_id]);
    expect(ctx.uploads.map((u) => u.id)).toEqual([CASES, second.file_id]);
    expect([...ctx.made]).toEqual([second.file_id]);
    expect(await cellsOf(second.file_id)).toEqual([...caseRows, ["Export"]]);
    // Its text, read before, is gone with it.
    expect(
      await executeTool("read_upload", { file_id: first.file_id }, ctx)
    ).toMatchObject({
      ok: false,
      error: `file ${first.file_id} was replaced in this answer by file ${second.file_id}: read that one`,
    });
    expect(ctx.reading.texts.has(first.file_id)).toBe(false);
  });

  it("names the newer file when the older one goes while it is loading", async () => {
    const ctx = context([]);
    const first = await made(ctx, recipe([newRows(["Menu"])]));
    let newer = "";
    storage.getObjectBytes.mockImplementationOnce(async () => {
      const second = await made(ctx, recipe([copyOf(first.file_id, 1)]));
      newer = second.file_id;
      throw new Error("NoSuchKey");
    });
    const read = await executeTool(
      "read_upload",
      { file_id: first.file_id },
      ctx
    );
    expect(newer).not.toBe("");
    expect(read).toMatchObject({
      ok: false,
      error: expect.stringContaining(`by file ${newer}: read that one`),
    });
  });

  it.each([
    ["Q3 Cases.xlsx", "q3 cases.XLSX"],
    ["Q3 cases", "Q3 cases.xlsx"],
    ["Q3 cases.xlsx", "../Q3 cases"],
  ])("replaces %j by %j: the same name", async (before, after) => {
    const ctx = context([]);
    const first = await made(ctx, recipe([newRows(["Menu"])], before));
    const second = await made(ctx, recipe([copyOf(first.file_id, 1)], after));
    expect(second.replaced).toEqual([first.file_id]);
    expect(objectIds()).toEqual([second.file_id]);
  });

  it("keeps a file made in this answer that one with another name copies from", async () => {
    const ctx = context([await casesUpload()]);
    const merged = await made(
      ctx,
      recipe([copyOf(CASES, 3), newRows(["Export"])], "merged.xlsx")
    );
    const added = await made(
      ctx,
      recipe([copyOf(merged.file_id, 4, { from_row: 4 })], "added.xlsx")
    );
    expect(added.replaced).toEqual([]);
    const ids = [merged.file_id, added.file_id];
    expect(state.rows.map((r) => r.id)).toEqual(ids);
    expect(objectIds()).toEqual([CASES, ...ids]);
    expect([...ctx.made]).toEqual(ids);
    expect(ctx.uploads.map((u) => u.id)).toEqual([CASES, ...ids]);
  });

  it("names the file that replaced a source, also after two replacements", async () => {
    const ctx = context([]);
    const first = await made(ctx, recipe([newRows(["Menu"])]));
    const append = recipe([copyOf(first.file_id, 1), newRows(["Export"])]);
    const [second, late] = await Promise.all([
      made(ctx, append),
      refusal(ctx, append),
    ]);
    expect(late).toContain(
      `sheet "Login", block 1: file ${first.file_id} was replaced in this answer by file ${second.file_id}`
    );
    const third = await made(ctx, recipe([copyOf(second.file_id, 2)]));
    expect(await refusal(ctx, append)).toContain(`by file ${third.file_id}`);
  });

  it("copies from at most 20 MiB of files in one call, before it loads one", async () => {
    expect(MAX_SOURCE_BYTES).toBe(20 * 1024 * 1024);
    const upload = await casesUpload();
    const half = { ...upload, size: MAX_SOURCE_BYTES / 2 };
    const other = {
      ...stored(NOTES, "more.xlsx", XLSX_MEDIA_TYPE, await workbook(caseRows)),
      size: MAX_SOURCE_BYTES / 2 + 1,
    };
    const both = recipe([copyOf(CASES, 1), copyOf(NOTES, 1)]);
    const error = await refusal(context([half, other]), both);
    expect(error).toContain("at most 20 MiB");
    expect(error).toContain("copy from fewer files");
    expect(storage.getObjectBytes).not.toHaveBeenCalled();
    // Exactly the limit, and a file named twice counts once.
    other.size--;
    const fits = recipe([copyOf(CASES, 1), copyOf(NOTES, 1), copyOf(CASES, 2)]);
    expect((await create(context([half, other]), fits)).ok).toBe(true);
  });

  it("keeps a file made by an earlier answer when it is a source, also with the same name", async () => {
    const earlier = await casesUpload();
    state.rows.push({
      ...earlier,
      userId: USER,
      conversationId: CONV,
      messageId: EARLIER_ANSWER,
    });
    const ctx = context([earlier]);
    const next = await made(ctx, recipe([copyOf(CASES, 2)]));
    expect(next.replaced).toEqual([]);
    expect(state.rows.map((r) => r.id)).toEqual([CASES, next.file_id]);
    expect(objectIds()).toEqual([CASES, next.file_id]);
  });

  it("makes at most 5 files per answer, also with two calls at once", async () => {
    const ctx = context([]);
    const rows = recipe([newRows(["Menu"])]);
    // A call that makes nothing does not count.
    await refusal(ctx, recipe([copyOf(NOTES, 1)]));
    const first = await made(ctx, rows);
    // One that is replaced later does.
    await made(ctx, recipe([copyOf(first.file_id, 1)]));
    await made(ctx, rows);
    await made(ctx, rows);
    expect(MAX_MADE_FILES).toBe(5);
    const both = await Promise.all([create(ctx, rows), create(ctx, rows)]);
    expect(both.map((r) => r.ok)).toEqual([true, false]);
    expect(both[1]).toMatchObject({
      error: expect.stringContaining("at most 5"),
    });
    expect(state.rows).toHaveLength(4);
    expect(state.objects.size).toBe(4);
  });

  it("goes on after a call that failed unexpectedly", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const ctx = context([]);
    const rows = recipe([newRows(["Menu"])]);
    store.insertMadeFile.mockRejectedValueOnce(new Error("db down"));
    const [failed, next] = await Promise.all([
      create(ctx, rows),
      create(ctx, rows),
    ]);
    expect(failed.ok).toBe(false);
    expect(next.ok).toBe(true);
    expect(state.objects.size).toBe(1);
    logged.mockRestore();
  });

  it("removes the object when the chat is gone before the row is written", async () => {
    const ctx = context([await casesUpload()]);
    storage.putObject.mockImplementationOnce(
      async (key, bytes, contentType) => {
        state.objects.set(key, { bytes: new Uint8Array(bytes), contentType });
        state.answerLives = false;
      }
    );
    await refusal(ctx, recipe([copyOf(CASES, 3)]));
    expect(store.insertMadeFile).toHaveBeenCalledTimes(1);
    expect(objectIds()).toEqual([CASES]);
    expect(ctx.uploads.map((u) => u.id)).toEqual([CASES]);
    expect(ctx.made.size).toBe(0);
  });

  it("stores nothing when the turn is stopped during the build", async () => {
    const stop = new AbortController();
    const ctx = context([await casesUpload()], { signal: stop.signal });
    const call = create(ctx, recipe([copyOf(CASES, 3)]));
    await vi.waitFor(() =>
      expect(storage.getObjectBytes).toHaveBeenCalledTimes(1)
    );
    stop.abort();
    expect((await call).ok).toBe(false);
    // Nor does a call that waited for it.
    await refusal(ctx, recipe([newRows(["Menu"])]));
    expect(storage.putObject).not.toHaveBeenCalled();
    expect(store.insertMadeFile).not.toHaveBeenCalled();
  });

  it("removes the object when the turn is stopped while it is stored", async () => {
    const stop = new AbortController();
    const ctx = context([], { signal: stop.signal });
    storage.putObject.mockImplementationOnce(
      async (key, bytes, contentType) => {
        state.objects.set(key, { bytes: new Uint8Array(bytes), contentType });
        stop.abort();
      }
    );
    await refusal(ctx, recipe([newRows(["Menu"])]));
    expect(store.insertMadeFile).not.toHaveBeenCalled();
    expect(state.objects.size).toBe(0);
  });

  it("refuses a file of another chat, and a source that is not a workbook", async () => {
    // In storage, but not on this chat's list.
    await casesUpload();
    const notes = stored(
      NOTES,
      "notes.docx",
      DOCX_MEDIA_TYPE,
      new Uint8Array([1])
    );
    const ctx = context([notes]);
    const error = await refusal(
      ctx,
      recipe([newRows(["Menu"]), copyOf(CASES, 3), copyOf(NOTES, 3)])
    );
    expect(error).toContain(`sheet "Login", block 2: there is no file`);
    expect(error).toContain(CASES);
    expect(error).toContain(`sheet "Login", block 3: file ${NOTES} is not`);
    expect(error).toContain("as new rows");
    expect(storage.getObjectBytes).not.toHaveBeenCalled();
    expect(storage.putObject).not.toHaveBeenCalled();
  });

  it("answers a storage failure as a tool error that names the block", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const ctx = context([await casesUpload()]);
    storage.getObjectBytes.mockRejectedValueOnce(new Error("refused:3900"));
    const unread = await refusal(ctx, recipe([copyOf(CASES, 3)]));
    expect(unread).toBe(
      `sheet "Login", block 1: file ${CASES} could not be read from storage`
    );
    storage.putObject.mockRejectedValueOnce(new Error("refused:3900"));
    const unstored = await refusal(ctx, recipe([copyOf(CASES, 3)]));
    expect(unstored).toContain("could not be stored");
    expect(unstored).not.toContain("3900");
    expect(state.rows).toEqual([]);
    logged.mockRestore();
  });

  it("leaves no object when storing it fails after it was written", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const ctx = context([await casesUpload()]);
    storage.putObject.mockImplementationOnce(async (key, bytes, type) => {
      state.objects.set(key, {
        bytes: new Uint8Array(bytes),
        contentType: type,
      });
      throw new Error("timeout");
    });
    const error = await refusal(ctx, recipe([copyOf(CASES, 3)]));
    expect(error).toContain("could not be stored");
    expect(objectIds()).toEqual([CASES]);
    logged.mockRestore();
  });

  it("answers a copy that would show a hidden password with an error, and stores nothing", async () => {
    const secret = "Zx9!kq-Demo";
    const bytes = await workbook([...caseRows, ["password:", secret]]);
    const ctx = context([stored(CASES, "a.xlsx", XLSX_MEDIA_TYPE, bytes)]);
    const error = await refusal(
      ctx,
      recipe([copyOf(CASES, 4, { columns: ["B"] })])
    );
    expect(error).toContain("read_upload hides");
    expect(error).not.toContain(secret);
    expect(objectIds()).toEqual([CASES]);

    const { file_id } = await made(ctx, recipe([copyOf(CASES, 4)]));
    const read = await executeTool("read_upload", { file_id }, ctx);
    expect(read.ok).toBe(true);
    expect(JSON.stringify(read)).not.toContain(secret);
  });

  it("keeps the call when the replaced file cannot be removed", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const ctx = context([]);
    const first = await made(ctx, recipe([newRows(["Menu"])]));
    store.deleteMadeFile.mockRejectedValueOnce(new Error("db down"));
    const second = await made(ctx, recipe([copyOf(first.file_id, 1)]));
    // Its row is still there, so it still exists.
    expect(second.replaced).toEqual([]);
    expect(second.notReplaced).toEqual([first.file_id]);
    expect(ctx.uploads.map((u) => u.id)).toEqual([
      first.file_id,
      second.file_id,
    ]);

    // The row went, the object did not: it is gone for the chat.
    storage.deleteObject.mockRejectedValueOnce(new Error("refused:3900"));
    const third = await made(ctx, recipe([copyOf(second.file_id, 1)]));
    expect(third.replaced).toEqual([second.file_id]);
    logged.mockRestore();
  });

  it("cleans the filename and keeps its extension", async () => {
    const ctx = context([]);
    const nameOf = async (filename: string) =>
      (await made(ctx, recipe([newRows(["Menu"])], filename))).filename;
    expect(await nameOf('../BETA\n"cases".XLSX')).toBe("BETA_cases_.XLSX");
    expect(await nameOf("report.pdf")).toBe("report.pdf.xlsx");
    expect(await nameOf(" ")).toBe("file.xlsx");
    const long = await nameOf("n".repeat(300));
    expect(long).toHaveLength(200);
    expect(long.endsWith(".xlsx")).toBe(true);
  });

  it.each([
    ["Cases 24/12/2026", "Cases 24-12-2026.xlsx"],
    ["Cases 24\\12\\2026.xlsx", "Cases 24-12-2026.xlsx"],
    [".xlsx", "file.xlsx"],
    ["/", "file.xlsx"],
  ])("makes a usable name of %j", async (given, expected) => {
    const result = await made(context([]), recipe([newRows(["Menu"])], given));
    expect(result.filename).toBe(expected);
  });

  it("does not take two dates with slashes for the same name", async () => {
    const ctx = context([]);
    const first = await made(ctx, recipe([newRows(["a"])], "Cases 24/12/2026"));
    const second = await made(
      ctx,
      recipe([copyOf(first.file_id, 1)], "Cases 25/12/2026")
    );
    expect(second.replaced).toEqual([]);
    expect(objectIds()).toEqual([first.file_id, second.file_id]);
  });

  it("runs as the chat's action, with the model's spaces around an id", async () => {
    const scope = {
      userId: USER,
      orgRole: "qa" as const,
      projectRoles: { "project-1": "qa" as const },
      seesAllProjects: false,
    };
    const ctx = context([await casesUpload()], {
      viewer: { userId: USER, scope } as never,
    });
    const action = assistantActions(scope, "pinned").find(
      (a) => a.name === "create_spreadsheet"
    );
    if (!action) throw new Error("not offered");
    expect(
      await callAssistantAction(ctx, action, recipe([copyOf(` ${CASES} `, 3)]))
    ).toMatchObject({
      ok: true,
      data: {
        filename: "cases.xlsx",
        sheets: [{ copied: [{ file_id: CASES, rows: 3 }] }],
      },
    });
    // A broken rule names its sheet and block.
    expect(
      await callAssistantAction(
        ctx,
        action,
        recipe([copyOf(CASES, 1, { from_row: 2 })])
      )
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("block 1: from_row 2 is after to_row 1"),
    });
  });

  it("does not exist outside a chat", async () => {
    const ctx = context([], {
      conversationId: undefined,
      messageId: undefined,
    });
    expect(await refusal(ctx, recipe([newRows(["Menu"])]))).toContain("chat");
    expect(storage.putObject).not.toHaveBeenCalled();
  });
});

describe("reading a workbook in a stopped turn", () => {
  it("leaves the queue", async () => {
    const stop = new AbortController();
    const ctx = context([await casesUpload()], { signal: stop.signal });
    stop.abort();
    expect(
      await executeTool("read_upload", { file_id: CASES }, ctx)
    ).toMatchObject({ ok: false });
    // Not kept: without a stop the same file is read.
    const later = { ...ctx, signal: undefined } as ToolContext;
    expect(
      await executeTool("read_upload", { file_id: CASES }, later)
    ).toMatchObject({ ok: true });
  });
});
