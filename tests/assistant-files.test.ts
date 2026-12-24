import ExcelJS from "exceljs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  docxBytes,
  pdfBytes,
  pngBytes,
  withClaimedSizes,
  zipBytes,
} from "./support/upload-fixtures";

// Files uploaded for a question, end to end through the Hono app over an
// in-memory file store and object storage: the upload's checks (type by its
// bytes, size by its type, unsent files per user), owner-only removal, the
// send that attaches them, the hourly prune, and read_upload per provider.
// The SQL itself (attach, removal, prune, a chat's files) runs against
// Postgres in assistant-files-scratch.test.ts.

const QA = "0197f3a0-1b2c-7def-8000-00000000f001";
const OTHER = "0197f3a0-1b2c-7def-8000-00000000f002";
const CONV = "0197f3a0-1b2c-7def-8000-00000000c001";
const OTHER_CONV = "0197f3a0-1b2c-7def-8000-00000000c002";

type FileRow = {
  id: string;
  userId: string;
  storageKey: string;
  filename: string;
  mediaType: string;
  size: number;
  messageId: string | null;
  conversationId: string | null;
  createdAt: Date;
};

const state = vi.hoisted(() => ({
  userId: "",
  limits: { enabled: true, hasApiKey: true, dailyCapUsd: 5, readsImages: true },
  files: [] as FileRow[],
  objects: new Map<string, { bytes: Buffer; contentType: string }>(),
  messages: [] as { id: string; conversationId: string; role: string }[],
  seq: 0,
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => ({
    user: { id: state.userId, role: "qa" },
  })),
}));
vi.mock("@/lib/authz", async () => {
  const { HTTPException } = await import("hono/http-exception");
  class ForbiddenError extends HTTPException {
    constructor() {
      super(403, { message: "Forbidden" });
    }
  }
  return {
    ForbiddenError,
    accessibleProjectIds: vi.fn(async () => ["p1"]),
    getProjectAccess: vi.fn(async () => ({ all: false, roles: { p1: "qa" } })),
    requireProjectPermission: vi.fn(),
  };
});
vi.mock("@/lib/assistant/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/client")>()),
  loadAssistantRuntime: vi.fn(async () => ({ dailyCapUsd: 5 })),
}));
vi.mock("@/lib/assistant/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/usage")>()),
  spentTodayUsd: vi.fn(async () => 0),
}));
const queue = vi.hoisted(() => ({ enqueue: vi.fn(async () => {}) }));
vi.mock("@/lib/assistant/queue", () => ({
  enqueueAssistantTurn: queue.enqueue,
}));

const temporaryPrune = vi.hoisted(() => ({
  keys: [] as string[],
  cutoffs: [] as Date[],
}));

vi.mock("@/lib/assistant/conversation-store", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/assistant/conversation-store")>();
  const owners: Record<string, string> = {
    "0197f3a0-1b2c-7def-8000-00000000c001":
      "0197f3a0-1b2c-7def-8000-00000000f001",
    "0197f3a0-1b2c-7def-8000-00000000c002":
      "0197f3a0-1b2c-7def-8000-00000000f002",
  };
  const nextId = () =>
    `0197f3a0-1b2c-7def-8000-${String(++state.seq).padStart(12, "0")}`;
  return {
    ...real,
    loadAssistantLimits: async () => state.limits,
    // The real query is covered by the conversation store's scratch suite.
    deleteStaleTemporaryConversations: vi.fn(async (now: Date) => {
      temporaryPrune.cutoffs.push(now);
      return {
        count: temporaryPrune.keys.length > 0 ? 1 : 0,
        storageKeys: temporaryPrune.keys,
      };
    }),
    findConversation: async (id: string) =>
      owners[id] ? { id, userId: owners[id] } : null,
    // Like the transaction: every file must be the owner's unsent upload,
    // else nothing is written.
    insertTurn: async (p: { conversationId: string; fileIds?: string[] }) => {
      const owner = owners[p.conversationId];
      const ids = p.fileIds ?? [];
      const mine = state.files.filter(
        (f) => ids.includes(f.id) && f.userId === owner && !f.messageId
      );
      if (mine.length !== new Set(ids).size) return "files_gone";
      const question = { id: nextId(), conversationId: p.conversationId };
      const answer = { id: nextId(), conversationId: p.conversationId };
      state.messages.push(
        { ...question, role: "user" },
        { ...answer, role: "assistant" }
      );
      for (const f of mine) {
        f.messageId = question.id;
        f.conversationId = p.conversationId;
      }
      return { userMessageId: question.id, assistantMessageId: answer.id };
    },
  };
});

vi.mock("@/lib/assistant/file-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/file-store")>()),
  insertUpload: vi.fn(
    async (v: Omit<FileRow, "messageId" | "conversationId" | "createdAt">) => {
      state.files.push({
        ...v,
        messageId: null,
        conversationId: null,
        createdAt: new Date(),
      });
    }
  ),
  countUnsentUploads: vi.fn(
    async (userId: string) =>
      state.files.filter((f) => f.userId === userId && !f.messageId).length
  ),
  deleteUnsentUpload: vi.fn(async (userId: string, id: string) => {
    const f = state.files.find(
      (x) => x.id === id && x.userId === userId && !x.messageId
    );
    if (!f) return null;
    state.files = state.files.filter((x) => x !== f);
    return f.storageKey;
  }),
  deleteStaleUnsentUploads: vi.fn(async () => {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const stale = state.files.filter(
      (f) => !f.messageId && f.createdAt.getTime() < cutoff
    );
    state.files = state.files.filter((f) => !stale.includes(f));
    return stale.map((f) => f.storageKey);
  }),
  findOwnFile: vi.fn(async (userId: string, id: string) => {
    const f = state.files.find((x) => x.id === id && x.userId === userId);
    if (!f) return null;
    const { filename, mediaType, size, storageKey } = f;
    return { id, filename, mediaType, size, storageKey };
  }),
}));

vi.mock("@/lib/assistant/file-text", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/assistant/file-text")>();
  return { ...real, extractUploadText: vi.fn(real.extractUploadText) };
});

const storage = vi.hoisted(() => ({
  putObject: vi.fn(async (key: string, bytes: Buffer, contentType: string) => {
    state.objects.set(key, { bytes, contentType });
  }),
  deleteObject: vi.fn(async (key: string) => {
    state.objects.delete(key);
  }),
  getObjectBytes: vi.fn(async (key: string, max: number) => {
    const object = state.objects.get(key);
    if (!object) throw new Error("NoSuchKey");
    if (object.bytes.byteLength > max) throw new Error("too large");
    return new Uint8Array(object.bytes);
  }),
  getObject: vi.fn(async (key: string) => {
    const object = state.objects.get(key);
    if (!object) {
      throw Object.assign(new Error("gone"), { name: "NoSuchKey" });
    }
    return {
      body: new Response(new Uint8Array(object.bytes)).body as ReadableStream,
      contentType: object.contentType,
      contentLength: object.bytes.byteLength as number | undefined,
    };
  }),
}));
vi.mock("@/lib/storage", () => storage);

const { app } = await import("@/server/app");
const { requireSession } = await import("@/lib/auth-session");
const { HTTPException } = await import("hono/http-exception");
const { pruneUnsentUploads, pruneTemporaryConversations } = await import(
  "@/lib/assistant/upload-prune"
);
const { executeTool, toolModelOutput } = await import(
  "@/lib/assistant/tool-defs"
);
const { buildHistory } = await import("@/lib/assistant/run-turn");
const { createUploadReading } = await import("@/lib/assistant/upload-reader");
const { createSpreadsheetCalls } = await import(
  "@/lib/assistant/tools/spreadsheets"
);
const { REDACTED_LINE, redactSecretLines } = await import(
  "@/lib/assistant/secret-filter"
);
const { MODEL_NO_IMAGES } = await import("@/lib/assistant/tools/uploads");
const fileText = await import("@/lib/assistant/file-text");

const BASE = "/api/assistant";
const MiB = 1024 * 1024;

function upload(bytes: Uint8Array, name: string) {
  const body = new FormData();
  body.set("file", new File([new Uint8Array(bytes)], name));
  return app.request(`${BASE}/upload`, {
    method: "POST",
    headers: { "Sec-Fetch-Site": "same-origin" },
    body,
  });
}

function remove(id: string) {
  return app.request(`${BASE}/upload/${id}`, {
    method: "DELETE",
    headers: { "Sec-Fetch-Site": "same-origin" },
  });
}

function send(conversationId: string, fileIds: string[]) {
  return app.request(`${BASE}/send-message`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      conversationId,
      text: "What is in these files?",
      context: { kind: "auto" },
      fileIds,
    }),
  });
}

async function uploaded(name = "shot.png", bytes: Uint8Array = pngBytes()) {
  const res = await upload(bytes, name);
  expect(res.status).toBe(200);
  return (await res.json()) as {
    id: string;
    filename: string;
    mediaType: string;
    size: number;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.userId = QA;
  state.limits = {
    enabled: true,
    hasApiKey: true,
    dailyCapUsd: 5,
    readsImages: true,
  };
  state.files = [];
  state.objects = new Map();
  state.messages = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe("POST /upload", () => {
  it("stores an image under the uploader's prefix, unsent", async () => {
    const file = await uploaded("Screen shot.png");
    expect(file).toEqual({
      id: expect.any(String),
      filename: "Screen shot.png",
      mediaType: "image/png",
      size: 64,
    });
    expect(storage.putObject).toHaveBeenCalledWith(
      `assistant/${QA}/${file.id}`,
      expect.any(Buffer),
      "image/png"
    );
    expect(state.files).toEqual([
      expect.objectContaining({
        id: file.id,
        userId: QA,
        storageKey: `assistant/${QA}/${file.id}`,
        messageId: null,
      }),
    ]);
  });

  it("refuses a ZIP named .png, storing nothing", async () => {
    const res = await upload(await zipBytes(), "shot.png");
    expect(res.status).toBe(415);
    expect(await res.json()).toMatchObject({
      code: "assistant.file_type_unsupported",
    });
    expect(storage.putObject).not.toHaveBeenCalled();
    expect(state.files).toEqual([]);
  });

  it("refuses a 6 MB PNG with the image limit, storing nothing", async () => {
    const res = await upload(pngBytes(6 * MiB), "big.png");
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({
      code: "assistant.file_too_large",
      params: { limitMb: 5 },
    });
    expect(storage.putObject).not.toHaveBeenCalled();
    expect(state.files).toEqual([]);
  });

  it("takes a 6 MB PDF (its limit is 15 MB) and a Word document", async () => {
    const pdf = new Uint8Array(6 * MiB);
    pdf.set(pdfBytes("Acme"));
    expect((await uploaded("report.pdf", pdf)).mediaType).toBe(
      "application/pdf"
    );
    expect((await uploaded("brief.docx", await docxBytes(["Hi"]))).size).toBe(
      (await docxBytes(["Hi"])).byteLength
    );
  });

  it("refuses a body over the largest limit before parsing it", async () => {
    const res = await upload(new Uint8Array(21 * MiB), "huge.txt");
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({
      code: "assistant.file_too_large",
      params: { limitMb: 20 },
    });
    expect(storage.putObject).not.toHaveBeenCalled();
  });

  it("refuses a request without a file, and an empty file", async () => {
    const res = await app.request(`${BASE}/upload`, {
      method: "POST",
      headers: { "Sec-Fetch-Site": "same-origin" },
      body: new FormData(),
    });
    expect(res.status).toBe(400);
    expect((await upload(new Uint8Array(0), "a.txt")).status).toBe(415);
    expect(state.files).toEqual([]);
  });

  it("refuses more unsent files than a few questions' worth", async () => {
    const text = new TextEncoder().encode("x");
    for (let i = 0; i < 30; i++) await uploaded(`n${i}.txt`, text);
    const res = await upload(text, "one-more.txt");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "assistant.too_many_files",
      params: { max: 10 },
    });
    // Refused before the body is read: the file is never buffered.
    const { uploadFile } = await import("@/server/services/assistant-files");
    const readFile = vi.fn(async () => new File([text], "late.txt"));
    await expect(uploadFile(readFile)).rejects.toMatchObject({ status: 409 });
    expect(readFile).not.toHaveBeenCalled();
  });

  it("is behind the assistant's gate, checked before the body limit", async () => {
    state.limits.enabled = false;
    const res = await upload(pngBytes(), "shot.png");
    expect(res.status).toBe(503);
    // An oversized body gets the gate's answer, not the body limit's.
    const huge = await upload(new Uint8Array(21 * MiB), "huge.txt");
    expect(huge.status).toBe(503);
    expect(state.files).toEqual([]);
  });

  it("refuses a Word document that would inflate past the bounds", async () => {
    const bomb = withClaimedSizes(await docxBytes(["Hi"]), 60 * MiB);
    const res = await upload(bomb, "brief.docx");
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      code: "assistant.file_too_complex",
    });
    expect(storage.putObject).not.toHaveBeenCalled();
    expect(state.files).toEqual([]);
  });
});

describe("DELETE /upload/:id", () => {
  it("removes the owner's unsent upload and its object", async () => {
    const file = await uploaded();
    const res = await remove(file.id);
    expect(res.status).toBe(200);
    expect(state.files).toEqual([]);
    expect(storage.deleteObject).toHaveBeenCalledWith(
      `assistant/${QA}/${file.id}`
    );
  });

  it("is a 404 for another user's upload and for one already sent", async () => {
    const file = await uploaded();
    state.userId = OTHER;
    expect((await remove(file.id)).status).toBe(404);
    state.userId = QA;
    expect((await send(CONV, [file.id])).status).toBe(200);
    expect((await remove(file.id)).status).toBe(404);
    expect((await remove("not-a-uuid")).status).toBe(404);
    expect(state.files).toHaveLength(1);
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });
});

describe("GET /files/:id", () => {
  const download = (id: string) => app.request(`${BASE}/files/${id}`);
  /** A file of the user, on an answer of the chat. */
  const madeFile = (filename: string, userId = QA) => {
    const id = Bun.randomUUIDv7();
    const storageKey = `assistant/${userId}/${id}`;
    const bytes = Buffer.from("made");
    state.objects.set(storageKey, { bytes, contentType: "text/html" });
    state.files.push({
      id,
      userId,
      storageKey,
      filename,
      mediaType: "application/x-test",
      size: bytes.byteLength,
      messageId: "0197f3a0-1b2c-7def-8000-0000000d0001",
      conversationId: CONV,
      createdAt: new Date(),
    });
    return id;
  };

  it("downloads an own upload, sent or not, and an own made file as an attachment", async () => {
    const image = await uploaded("Screen shot.png");
    const check = async () => {
      const res = await download(image.id);
      expect(res.status).toBe(200);
      expect(Object.fromEntries(res.headers)).toMatchObject({
        "content-type": "image/png",
        "content-disposition": "attachment; filename*=UTF-8''Screen%20shot.png",
        "content-length": "64",
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
      });
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(
        new Uint8Array(pngBytes())
      );
    };
    await check();
    expect((await send(CONV, [image.id])).status).toBe(200);
    await check();

    const made = await download(madeFile("cases.xlsx"));
    expect(await made.text()).toBe("made");
    expect(made.headers.get("content-type")).toBe("application/x-test");
    expect(made.headers.get("content-disposition")).toBe(
      "attachment; filename*=UTF-8''cases.xlsx"
    );
  });

  it("answers the same 404 for another user's file, an unknown id and one that is no UUID", async () => {
    const foreign = madeFile("theirs.xlsx", OTHER);
    const bodies = new Set<string>();
    for (const id of [foreign, Bun.randomUUIDv7(), "not-a-uuid", "%00"]) {
      const res = await download(id);
      expect(res.status, id).toBe(404);
      bodies.add(await res.text());
    }
    expect(bodies.size).toBe(1);
    expect(storage.getObject).not.toHaveBeenCalled();
    // Its owner gets it.
    state.userId = OTHER;
    expect((await download(foreign)).status).toBe(200);
  });

  it("is a 404 when the object is gone, a 502 when storage fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const id = madeFile("cases.xlsx");
    storage.getObject.mockRejectedValueOnce(new Error("refused:3900"));
    const failed = await download(id);
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain("3900");
    state.objects.clear();
    expect((await download(id)).status).toBe(404);
    log.mockRestore();
  });

  it("is behind the assistant's gate, and 401 signed out", async () => {
    const id = madeFile("cases.xlsx");
    state.limits.enabled = false;
    expect((await download(id)).status).toBe(503);
    state.limits.enabled = true;
    vi.mocked(requireSession).mockRejectedValue(
      new HTTPException(401, { message: "Unauthorized" })
    );
    expect((await download(id)).status).toBe(401);
    vi.mocked(requireSession).mockReset();
    expect(storage.getObject).not.toHaveBeenCalled();
  });

  it("leaves the length out when storage does not say it", async () => {
    storage.getObject.mockResolvedValueOnce({
      body: new Response("made").body as ReadableStream,
      contentType: "x",
      contentLength: undefined,
    });
    const res = await download(madeFile("cases.xlsx"));
    expect(res.headers.has("content-length")).toBe(false);
    expect(await res.text()).toBe("made");
  });

  it.each([
    ['say "hi".xlsx', "say%20%22hi%22.xlsx"],
    ["it's (1)*.xlsx", "it%27s%20%281%29%2A.xlsx"],
    ["a/b\\c.xlsx", "a%2Fb%5Cc.xlsx"],
    ["a\r\nX-Evil: 1.xlsx", "a%0D%0AX-Evil%3A%201.xlsx"],
    ["حالات.xlsx", "%D8%AD%D8%A7%D9%84%D8%A7%D8%AA.xlsx"],
    ["cut \ud83d.xlsx", "cut%20%EF%BF%BD.xlsx"],
  ])("sends a valid header for %j", async (filename, encoded) => {
    const res = await download(madeFile(filename));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe(
      `attachment; filename*=UTF-8''${encoded}`
    );
    expect(res.headers.has("x-evil")).toBe(false);
  });
});

describe("send-message with files", () => {
  it("attaches the caller's unsent uploads to the question", async () => {
    const a = await uploaded("a.png");
    const b = await uploaded("b.txt", new TextEncoder().encode("notes"));
    const res = await send(CONV, [a.id, b.id, a.id]);
    expect(res.status).toBe(200);
    const { userMessageId } = (await res.json()) as { userMessageId: string };
    expect(state.files.map((f) => f.messageId)).toEqual([
      userMessageId,
      userMessageId,
    ]);
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
  });

  it("refuses an 11th file, writing nothing", async () => {
    const ids = [];
    for (let i = 0; i < 11; i++) ids.push((await uploaded(`f${i}.png`)).id);
    const res = await send(CONV, ids);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "assistant.too_many_files",
      params: { max: 10 },
    });
    expect(state.messages).toEqual([]);
    expect(state.files.every((f) => f.messageId === null)).toBe(true);
  });

  it("is a 404 for another user's file id, writing nothing", async () => {
    state.userId = OTHER;
    const theirs = await uploaded();
    state.userId = QA;
    const mine = await uploaded();
    const res = await send(CONV, [mine.id, theirs.id]);
    expect(res.status).toBe(404);
    expect(state.messages).toEqual([]);
    expect(state.files.every((f) => f.messageId === null)).toBe(true);
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("is a 404 for a file another question already carries", async () => {
    const file = await uploaded();
    expect((await send(CONV, [file.id])).status).toBe(200);
    expect((await send(CONV, [file.id])).status).toBe(404);
  });

  it("a file id never reaches another user's chat", async () => {
    const file = await uploaded();
    expect((await send(OTHER_CONV, [file.id])).status).toBe(404);
    expect(state.files[0]?.messageId).toBeNull();
  });
});

describe("pruneUnsentUploads", () => {
  it("deletes unsent uploads older than 24 h, row and object", async () => {
    const old = await uploaded("old.png");
    const fresh = await uploaded("fresh.png");
    const sent = await uploaded("sent.png");
    expect((await send(CONV, [sent.id])).status).toBe(200);
    for (const f of state.files) {
      if (f.id !== fresh.id) f.createdAt = new Date(Date.now() - 25 * 3600e3);
    }
    expect(await pruneUnsentUploads()).toBe(1);
    expect(state.files.map((f) => f.id).sort()).toEqual(
      [fresh.id, sent.id].sort()
    );
    expect(state.objects.has(`assistant/${QA}/${old.id}`)).toBe(false);
    expect(state.objects.has(`assistant/${QA}/${fresh.id}`)).toBe(true);
  });

  it("logs an object that cannot be removed and still counts the row", async () => {
    const file = await uploaded();
    const row = state.files[0];
    if (row) row.createdAt = new Date(0);
    storage.deleteObject.mockRejectedValueOnce(new Error("storage down"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await pruneUnsentUploads()).toBe(1);
    expect(errors).toHaveBeenCalledWith(
      `[assistant] could not delete stored upload assistant/${QA}/${file.id}:`,
      expect.any(Error)
    );
    errors.mockRestore();
  });
});

describe("pruneTemporaryConversations", () => {
  it("deletes stale temporary chats, then their stored files", async () => {
    state.objects.set("assistant/x/temp-1", {
      bytes: Buffer.from("hi"),
      contentType: "text/plain",
    });
    temporaryPrune.keys = ["assistant/x/temp-1"];
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    expect(await pruneTemporaryConversations()).toBe(1);
    expect(state.objects.has("assistant/x/temp-1")).toBe(false);
    expect(temporaryPrune.cutoffs).toHaveLength(1);
    temporaryPrune.keys = [];
    expect(await pruneTemporaryConversations()).toBe(0);
    info.mockRestore();
  });
});

// --- read_upload ------------------------------------------------------------

function uploadRef(
  id: string,
  filename: string,
  mediaType: string,
  bytes: Uint8Array
) {
  const storageKey = `assistant/${QA}/${id}`;
  state.objects.set(storageKey, {
    bytes: Buffer.from(bytes),
    contentType: mediaType,
  });
  return { id, filename, mediaType, size: bytes.byteLength, storageKey };
}

function toolContext(
  uploads: ReturnType<typeof uploadRef>[],
  nativeFiles: boolean
) {
  return {
    mode: "pinned" as const,
    snaps: [],
    sources: [],
    versions: {} as never,
    viewer: {} as never,
    data: {} as never,
    attachments: [],
    uploads,
    nativeFiles,
    reading: createUploadReading(),
    made: new Set<string>(),
    making: createSpreadsheetCalls(),
  };
}

const IMG = "0197f3a0-1b2c-7def-8000-0000000a0001";
const PDF = "0197f3a0-1b2c-7def-8000-0000000a0002";
const DOC = "0197f3a0-1b2c-7def-8000-0000000a0003";

describe("read_upload", () => {
  it("refuses a file that is not on this chat's questions, reading nothing", async () => {
    // Another chat's upload exists in storage, but this turn's list lacks it.
    uploadRef(IMG, "theirs.png", "image/png", pngBytes());
    const result = await executeTool(
      "read_upload",
      { file_id: IMG },
      toolContext([], true)
    );
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain(
      "not uploaded or made in this chat"
    );
    expect(storage.getObjectBytes).not.toHaveBeenCalled();
  });

  it("gives a native model images and PDFs as file parts", async () => {
    const ctx = toolContext(
      [
        uploadRef(IMG, "shot.png", "image/png", pngBytes()),
        uploadRef(PDF, "report.pdf", "application/pdf", pdfBytes("Acme")),
      ],
      true
    );
    const image = await executeTool("read_upload", { file_id: IMG }, ctx);
    expect(image.meta).toEqual({ fileIds: [IMG] });
    expect(toolModelOutput("read_upload", image)).toEqual({
      type: "content",
      value: [
        {
          type: "file",
          data: {
            type: "data",
            data: Buffer.from(pngBytes()).toString("base64"),
          },
          mediaType: "image/png",
        },
      ],
    });
    const pdf = await executeTool("read_upload", { file_id: PDF }, ctx);
    const output = toolModelOutput("read_upload", pdf);
    expect(output).toMatchObject({
      type: "content",
      value: [{ type: "file", mediaType: "application/pdf" }],
    });
  });

  it("gives an OpenAI-compatible model a PDF's text and says it cannot see images", async () => {
    const ctx = toolContext(
      [
        uploadRef(IMG, "shot.png", "image/png", pngBytes()),
        uploadRef(
          PDF,
          "report.pdf",
          "application/pdf",
          pdfBytes("Acme invoice 42")
        ),
      ],
      false
    );
    const pdf = toolModelOutput(
      "read_upload",
      await executeTool("read_upload", { file_id: PDF }, ctx)
    );
    expect(pdf).toEqual({
      type: "content",
      value: [
        { type: "text", text: expect.stringContaining("Acme invoice 42") },
      ],
    });
    storage.getObjectBytes.mockClear();
    const image = toolModelOutput(
      "read_upload",
      await executeTool("read_upload", { file_id: IMG }, ctx)
    );
    expect(image).toEqual({
      type: "content",
      value: [{ type: "text", text: MODEL_NO_IMAGES }],
    });
    expect(storage.getObjectBytes).not.toHaveBeenCalled();
  });

  it("reads a Word document as text, redacting credential lines", async () => {
    const ctx = toolContext(
      [
        uploadRef(
          DOC,
          "setup.docx",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          await docxBytes(["Install the app.", "DB_PASSWORD=hunter2hunter2"])
        ),
      ],
      true
    );
    const result = await executeTool("read_upload", { file_id: DOC }, ctx);
    expect(result.ok).toBe(true);
    const text = JSON.stringify(toolModelOutput("read_upload", result));
    expect(text).toContain("# setup.docx");
    expect(text).toContain("Install the app.");
    expect(text).not.toContain("hunter2");
    expect(result.meta).toEqual({ fileIds: [DOC], withheld: 1 });
  });

  it("a tripped bound is a tool error, not a failed turn", async () => {
    const ctx = toolContext(
      [
        uploadRef(
          DOC,
          "brief.docx",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          withClaimedSizes(await docxBytes(["Hi"]), 60 * MiB)
        ),
        uploadRef(PDF, "slow.pdf", "application/pdf", pdfBytes("Slow")),
      ],
      false
    );
    const zipped = await executeTool("read_upload", { file_id: DOC }, ctx);
    expect(zipped).toEqual({
      ok: false,
      error: expect.stringContaining("too large or too complex to read"),
      meta: { fileIds: [DOC] },
    });
    // A PDF whose extraction ran past its time (the worker was killed).
    vi.mocked(fileText.extractUploadText).mockRejectedValueOnce(
      new fileText.ExtractionLimitError("timeout")
    );
    const slow = await executeTool("read_upload", { file_id: PDF }, ctx);
    expect(slow.ok).toBe(false);
    expect(toolModelOutput("read_upload", slow)).toEqual({
      type: "error-text",
      value: expect.stringContaining("slow.pdf is too large or too complex"),
    });
  });

  it("does not try a file again that was past a bound", async () => {
    const zip = await docxBytes(["Hi"]);
    const ctx = toolContext(
      [
        uploadRef(
          DOC,
          "bomb.docx",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          withClaimedSizes(zip, 60 * MiB)
        ),
        uploadRef(PDF, "slow.pdf", "application/pdf", pdfBytes("Slow")),
      ],
      false
    );
    const extract = vi.mocked(fileText.extractUploadText);
    extract.mockClear();
    storage.getObjectBytes.mockClear();
    for (const id of [DOC, PDF]) {
      if (id === PDF) {
        extract.mockRejectedValueOnce(
          new fileText.ExtractionLimitError("timeout")
        );
      }
      const first = await executeTool("read_upload", { file_id: id }, ctx);
      expect(first.ok ? "" : first.error).toContain("too large or too complex");
      expect(await executeTool("read_upload", { file_id: id }, ctx)).toEqual(
        first
      );
    }
    expect(extract).toHaveBeenCalledTimes(2);
    expect(storage.getObjectBytes).toHaveBeenCalledTimes(2);
    // Another turn tries again.
    const later = await executeTool(
      "read_upload",
      { file_id: PDF },
      { ...ctx, reading: createUploadReading() }
    );
    expect(later.ok).toBe(true);
  });

  it.each([
    [
      "a storage error",
      () => storage.getObjectBytes.mockRejectedValueOnce(new Error("down")),
    ],
    [
      "an abort",
      () =>
        vi
          .mocked(fileText.extractUploadText)
          .mockRejectedValueOnce(new DOMException("stopped", "AbortError")),
    ],
    [
      "another failure",
      () =>
        vi
          .mocked(fileText.extractUploadText)
          .mockRejectedValueOnce(new Error("the worker failed")),
    ],
  ])("tries again after %s", async (_, failOnce) => {
    const ctx = toolContext(
      [uploadRef(PDF, "report.pdf", "application/pdf", pdfBytes("Acme"))],
      false
    );
    failOnce();
    const read = () => executeTool("read_upload", { file_id: PDF }, ctx);
    expect((await read()).ok).toBe(false);
    expect((await read()).ok).toBe(true);
  });
});

// --- read_upload in parts ---------------------------------------------------

const XLSX =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const BOOK = "0197f3a0-1b2c-7def-8000-0000000a0004";
const BOOK2 = "0197f3a0-1b2c-7def-8000-0000000a0005";
const PART = 100_000;
const BUDGET = 400_000;

type Cells = (string | number)[][];

async function bookRef(
  id: string,
  filename: string,
  sheets: Record<string, Cells>
) {
  const workbook = new ExcelJS.Workbook();
  for (const [name, rows] of Object.entries(sheets)) {
    workbook.addWorksheet(name).addRows(rows);
  }
  const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());
  return uploadRef(id, filename, XLSX, bytes);
}

const textRef = (id: string, filename: string, text: string) =>
  uploadRef(id, filename, "text/plain", new TextEncoder().encode(text));

type Ctx = ReturnType<typeof toolContext>;
type Input = {
  sheet?: string | null;
  start?: number | null;
  columns?: string[] | null;
};

/** The text of one part, checked against what holds for every part. */
async function part(ctx: Ctx, id: string, input: Input = {}) {
  const before = ctx.reading.spent;
  const result = await executeTool(
    "read_upload",
    { file_id: id, ...input },
    ctx
  );
  if (!result.ok) throw new Error(result.error);
  const { text } = result.data as { text: string };
  expect(text.length).toBeLessThanOrEqual(PART);
  expect(ctx.reading.spent - before).toBe(text.length);
  // The action registry filters it once more: nothing may be left to hide.
  expect(redactSecretLines(text)).toEqual({ text, redacted: 0 });
  return { text, meta: result.meta };
}

async function refusal(ctx: Ctx, id: string, input: Input = {}) {
  const before = ctx.reading.spent;
  const result = await executeTool(
    "read_upload",
    { file_id: id, ...input },
    ctx
  );
  expect(ctx.reading.spent).toBe(before);
  if (result.ok) throw new Error("expected an error");
  return result.error;
}

function nextOf(text: string): Input | null {
  const last = text.split("\n").at(-1) ?? "";
  const next =
    /^\[next: (?:sheet "(.+)", )?start (\d+)\. The file is not read to its end\.\]$/.exec(
      last
    );
  return next ? { sheet: next[1] ?? null, start: Number(next[2]) } : null;
}

/** Follows `next` until there is none. */
async function readAll(ctx: Ctx, id: string, input: Input = {}) {
  const texts: string[] = [];
  let at: Input | null = input;
  while (at) {
    const { text } = await part(ctx, id, { ...input, ...at });
    texts.push(text);
    at = nextOf(text);
  }
  return texts;
}

const rowNumbers = (texts: string[]) =>
  texts.flatMap((text) =>
    [...text.matchAll(/^(\d+): /gm)].map((match) => Number(match[1]))
  );
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

const testCases = (rows: number, chars: number): Cells =>
  upTo(rows).map((n) => [n, `Menu ${n}`, "s".repeat(chars)]);

describe("read_upload in parts", () => {
  beforeEach(() => {
    storage.getObjectBytes.mockClear();
  });

  it("reads two 400-row workbooks to the end in parts, every row once", async () => {
    const ctx = toolContext(
      [
        await bookRef(BOOK, "acme.xlsx", { Login: testCases(400, 250) }),
        await bookRef(BOOK2, "beta.xlsx", { Login: testCases(400, 250) }),
      ],
      true
    );
    let spent = 0;
    for (const id of [BOOK, BOOK2]) {
      const texts = await readAll(ctx, id);
      expect(texts.length).toBeGreaterThan(1);
      expect(rowNumbers(texts)).toEqual(upTo(400));
      expect(
        texts.at(-1)?.endsWith('\n[end of sheet "Login", the last sheet.]')
      ).toBe(true);
      spent += texts.join("").length;
    }
    expect(ctx.reading.spent).toBe(spent);
  });

  it("gives a small workbook whole, in the documented shape", async () => {
    const ctx = toolContext(
      [
        await bookRef(BOOK, "cases.xlsx", {
          Login: [
            ["No", "Menu", "Steps"],
            [1, "Login", "password: Test123!"],
            [2, "Report, daily", "Open it"],
          ],
          Empty: [],
          Report: [["No"]],
        }),
      ],
      true
    );
    const { text, meta } = await part(ctx, BOOK);
    expect(text).toBe(
      [
        "# cases.xlsx",
        'Sheets: "Login" (3 rows), "Empty" (0 rows), "Report" (1 row)',
        "",
        "## Sheet: Login",
        "1: No,Menu,Steps",
        `2: 1,Login,${REDACTED_LINE}`,
        '3: 2,"Report, daily",Open it',
        "",
        "## Sheet: Empty",
        "(no rows)",
        "",
        "## Sheet: Report",
        "1: No",
        "[Rows with something hidden: Login 2. They exist; they are not missing.]",
        "[end of file]",
      ].join("\n")
    );
    expect(meta).toEqual({ fileIds: [BOOK], withheld: 1 });
  });

  it("lists the sheets only in the first part", async () => {
    const ctx = toolContext(
      [
        await bookRef(BOOK, "cases.xlsx", {
          Login: testCases(300, 500),
          Report: testCases(20, 10),
        }),
      ],
      true
    );
    const first = await part(ctx, BOOK);
    expect(first.text).toContain(
      '\nSheets: "Login" (300 rows), "Report" (20 rows)\n'
    );
    expect(first.meta).toEqual({ fileIds: [BOOK], truncated: true });
    const next = nextOf(first.text);
    expect(next?.sheet).toBe("Login");
    const second = await part(ctx, BOOK, next ?? {});
    expect(second.text).not.toContain("Sheets: ");
    expect(second.text).toMatch(
      new RegExp(`^# cases\\.xlsx\\n\\n## Sheet: Login\\n${next?.start}: `)
    );
    // The rest of its own sheet, then the name of the one after it.
    expect(second.text).not.toContain("## Sheet: Report");
    expect(second.text.split("\n").at(-1)).toBe(
      '[end of sheet "Login". Next sheet: "Report", start 1.]'
    );
    expect(second.meta).toEqual({ fileIds: [BOOK] });
  });

  it("goes on in a later sheet when a part ends there", async () => {
    const ctx = toolContext(
      [
        await bookRef(BOOK, "cases.xlsx", {
          Login: testCases(100, 500),
          Report: testCases(200, 500),
        }),
      ],
      true
    );
    const texts = await readAll(ctx, BOOK);
    expect(nextOf(texts[0] ?? "")?.sheet).toBe("Report");
    expect(texts.at(-1)).toContain('[end of sheet "Report", the last sheet.]');
    expect(rowNumbers(texts)).toEqual([...upTo(100), ...upTo(200)]);
  });

  it("leads through every sheet of a workbook by its last lines, every row once", async () => {
    const ctx = toolContext(
      [
        await bookRef(BOOK, "cases.xlsx", {
          Login: testCases(250, 500),
          "token=": testCases(5, 10),
          Report: testCases(220, 500),
        }),
      ],
      true
    );
    const seen: string[] = [];
    const ends: string[] = [];
    let at: Input | null = {};
    while (at) {
      const { text } = await part(ctx, BOOK, at);
      let sheet = "";
      for (const line of text.split("\n")) {
        sheet = /^## Sheet: (.+)$/.exec(line)?.[1] ?? sheet;
        const row = /^(\d+): /.exec(line)?.[1];
        if (row) seen.push(`${sheet} ${row}`);
      }
      const last = text.split("\n").at(-1) ?? "";
      ends.push(last);
      const to = /(?:next: |Next )sheet:? "(.+)", start (\d+)\./.exec(last);
      at = to ? { sheet: to[1], start: Number(to[2]) } : null;
    }
    expect(seen).toEqual([
      ...upTo(250).map((n) => `Login ${n}`),
      ...upTo(5).map((n) => `[sheet 2] ${n}`),
      ...upTo(220).map((n) => `Report ${n}`),
    ]);
    expect(ends).toContain(
      '[end of sheet "Login". Next sheet: "[sheet 2]", start 1.]'
    );
    expect(ends).toContain(
      '[end of sheet "[sheet 2]". Next sheet: "Report", start 1.]'
    );
    expect(ends.at(-1)).toBe('[end of sheet "Report", the last sheet.]');
  });

  it("reads one sheet, and only the asked columns", async () => {
    const ctx = toolContext(
      [
        await bookRef(BOOK, "cases.xlsx", {
          Login: [["No", "Menu", "Steps"]],
          Report: [
            ["No", "Menu", "Steps"],
            [1, "Daily", "Open"],
            [2, "Password:", "Zebra#991"],
          ],
        }),
      ],
      true
    );
    const { text } = await part(ctx, BOOK, {
      sheet: "report",
      columns: ["c", "A"],
    });
    expect(text).toBe(
      [
        "# cases.xlsx",
        "",
        "## Sheet: Report",
        "1: Steps,No",
        "2: Open,1",
        `3: ${REDACTED_LINE}`,
        "[Rows with something hidden: Report 3. They exist; they are not missing.]",
        '[end of sheet "Report", the last sheet.]',
      ].join("\n")
    );
    // Asking for the value alone does not show it; a column past the last
    // one is named.
    const value = await part(ctx, BOOK, {
      sheet: "Report",
      columns: ["C", "F", "ZZ"],
    });
    expect(value.text).not.toContain("Zebra");
    expect(value.text).toContain(
      "\n[No readable row of this sheet has a column F, ZZ.]\n1: Steps\n"
    );
  });

  it("refuses what is no column letter, naming it, and more than 100", async () => {
    const ctx = toolContext(
      [await bookRef(BOOK, "cases.xlsx", { Login: [["No"]] })],
      true
    );
    for (const bad of ["B2", "1", "", "Menu", "A-B"]) {
      expect(await refusal(ctx, BOOK, { columns: ["A", bad] })).toContain(
        `"${bad}" is not a column`
      );
    }
    expect(
      await refusal(ctx, BOOK, { columns: Array(101).fill("A") })
    ).toContain("at most 100 columns");
  });

  it("continues a text file by line, with a key block across the cut hidden", async () => {
    const lines = upTo(1500).map((n) => `line ${n} ${"x".repeat(100)}`);
    // The first part ends inside the block.
    lines[860] = "-----BEGIN PRIVATE KEY-----";
    for (let i = 861; i < 1100; i++) lines[i] = `MIIE${"k".repeat(96)}`;
    lines[1100] = "-----END PRIVATE KEY-----";
    lines[1200] = "DB_PASSWORD=hunter2hunter2";
    const ctx = toolContext(
      [textRef(DOC, "app.log", `${lines.join("\n")}\n`)],
      true
    );
    const first = await part(ctx, DOC);
    const start = nextOf(first.text)?.start ?? 0;
    expect(start).toBeGreaterThan(861);
    expect(start).toBeLessThan(1101);
    expect(first.text.startsWith("# app.log\n\nline 1 x")).toBe(true);
    expect(first.meta).toEqual({
      fileIds: [DOC],
      truncated: true,
      withheld: start - 861,
    });
    const second = await part(ctx, DOC, { start });
    expect(second.text.endsWith("\n[end of file]")).toBe(true);
    const shown = [first.text, second.text].flatMap((text) =>
      text.split("\n").slice(2, -1)
    );
    expect(shown).toEqual(
      lines.map((line, i) =>
        (i >= 860 && i <= 1100) || i === 1200 ? REDACTED_LINE : line
      )
    );
  });

  it("reads a Word document and a PDF's text by line", async () => {
    const ctx = toolContext(
      [
        uploadRef(
          DOC,
          "brief.docx",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          await docxBytes(["One", "Two", "Three"])
        ),
        uploadRef(PDF, "a.pdf", "application/pdf", pdfBytes(["One", "Two"])),
      ],
      false
    );
    const word = await part(ctx, DOC, { start: 3 });
    expect(word.text).toBe("# brief.docx\n\nTwo\n\nThree\n\n[end of file]");
    const pdf = await part(ctx, PDF, { start: 2 });
    expect(pdf.text).toBe("# a.pdf\n\nTwo\n[end of file]");
  });

  it("cuts and marks a single row longer than a part, and goes on after it", async () => {
    // 5 cells, since a cell holds at most 32,767 characters.
    const long = Array(5).fill("y".repeat(30_000));
    const ctx = toolContext(
      [
        await bookRef(BOOK, "cases.xlsx", {
          Login: [["first"], long, ["last"]],
        }),
      ],
      true
    );
    const texts = await readAll(ctx, BOOK);
    expect(texts.length).toBe(3);
    expect(rowNumbers(texts)).toEqual([1, 2, 3]);
    expect(texts[1]).toContain(
      "\n[The rest of row 2 is not shown: it is too long for one part. Ask for fewer columns to see more of it.]\n"
    );
    expect(texts[1]?.length).toBeGreaterThan(PART - 5000);
    const cut = await part(ctx, BOOK, { sheet: "Login", start: 2 });
    expect(cut.meta.truncated).toBe(true);
  });

  it.each([
    ["an emoji", "😀".repeat(80_000)],
    ["an emoji, one character on", `a${"😀".repeat(80_000)}`],
  ])("never cuts a line inside %s", async (_, line) => {
    const ctx = toolContext([textRef(DOC, "a.txt", `${line}\nend`)], true);
    const [first = "", second] = await readAll(ctx, DOC);
    expect(first.isWellFormed()).toBe(true);
    expect(first).toContain("\n[The rest of line 1 is not shown");
    expect(second).toBe("# a.txt\n\nend\n[end of file]");
  });

  it("does not make a credential out of a value by cutting it", async () => {
    // Every line holds `password: true`, which is none; `tru` would be one.
    for (let shift = 0; shift < 16; shift++) {
      const line = `${"z".repeat(shift)}${"password: true ".repeat(8000)}`;
      const ctx = toolContext([textRef(DOC, "a.txt", line)], true);
      const { text } = await part(ctx, DOC);
      expect(text).toContain("password: true password: true");
      expect(text).toContain("[The rest of line 1 is not shown");
    }
  });

  it("refuses an unknown sheet, naming the sheets, and a start past the end, naming the last row", async () => {
    const ctx = toolContext(
      [
        await bookRef(BOOK, "cases.xlsx", {
          Login: testCases(12, 5),
          Report: testCases(3, 5),
        }),
        textRef(DOC, "a.txt", "one\ntwo\n"),
      ],
      true
    );
    expect(await refusal(ctx, BOOK, { sheet: "Logon" })).toContain(
      'Sheets: "Login" (12 rows), "Report" (3 rows)'
    );
    expect(await refusal(ctx, BOOK, { sheet: "Report", start: 4 })).toContain(
      'the last row of sheet "Report" is 3'
    );
    expect(await refusal(ctx, BOOK, { start: 13 })).toContain(
      'the last row of sheet "Login" is 12'
    );
    expect(await refusal(ctx, DOC, { start: 3 })).toContain(
      "the last line of a.txt is 2"
    );
    for (const start of [0, -1, 1.5]) {
      expect(await refusal(ctx, DOC, { start })).toContain(
        "a whole number from 1"
      );
    }
  });

  it("refuses columns or a sheet for a file that is not a workbook", async () => {
    const ctx = toolContext([textRef(DOC, "a.txt", "one")], true);
    for (const input of [{ sheet: "Login" }, { columns: ["A"] }]) {
      expect(await refusal(ctx, DOC, input)).toContain(
        "for workbooks (.xlsx) only"
      );
    }
  });

  it("stops at 400,000 characters per answer, says what was not read", async () => {
    const ctx = toolContext(
      [await bookRef(BOOK, "cases.xlsx", { Login: testCases(1200, 500) })],
      true
    );
    let next: Input | null = {};
    let error = "";
    const texts: string[] = [];
    while (next && !error) {
      const result = await executeTool(
        "read_upload",
        { file_id: BOOK, ...next },
        ctx
      );
      if (result.ok) {
        const { text } = result.data as { text: string };
        texts.push(text);
        next = nextOf(text);
      } else error = result.error;
    }
    expect(texts.join("").length).toBe(ctx.reading.spent);
    expect(ctx.reading.spent).toBeLessThanOrEqual(BUDGET);
    expect(ctx.reading.spent).toBeGreaterThan(BUDGET - 5000);
    expect(rowNumbers(texts)).toEqual(upTo((next?.start ?? 0) - 1));
    expect(error).toContain("400,000 characters");
    expect(error).toContain(
      `Not read: cases.xlsx, sheet "Login" from row ${next?.start} to its end.`
    );
    // Less than a header and its last lines is left: columns cannot help.
    expect(error).toContain("Nothing more can be read in this answer");
    expect(error).not.toContain("columns");
  });

  it("names all that was asked for and not read, and suggests columns while they can help", async () => {
    const many = Object.fromEntries(
      upTo(400).map((n) => [`Sheet number ${n}`, [["ok"]] as Cells])
    );
    const ctx = toolContext(
      [
        await bookRef(BOOK, "cases.xlsx", {
          A: testCases(3, 9000),
          "token=": [["ok"]],
          C: [["ok"]],
        }),
        await bookRef(BOOK2, "many.xlsx", many),
        textRef(DOC, "a.txt", "one\ntwo\nthree"),
      ],
      true
    );
    ctx.reading.spent = BUDGET - 8000;
    const early = await refusal(ctx, BOOK);
    expect(early).toContain(
      'Not read: cases.xlsx, sheet "A" from row 1 to its end, and the sheets after it: "[sheet 2]", "C". Say so'
    );
    expect(early).toContain("with sheet and columns");
    // The advice holds.
    const { text } = await part(ctx, BOOK, { sheet: "A", columns: ["A", "B"] });
    expect(rowNumbers([text])).toEqual([1, 2, 3]);

    ctx.reading.spent = BUDGET - 1000;
    const named = await refusal(ctx, BOOK, { sheet: "A", start: 2 });
    expect(named).toContain(
      'Not read: cases.xlsx, sheet "A" from row 2 to its end. This call does not cover the sheets after it: "[sheet 2]", "C". Nothing more can be read in this answer'
    );
    expect(named).not.toContain("columns");
    expect(await refusal(ctx, BOOK, { sheet: "C" })).toContain(
      'sheet "C" from row 1 to its end. Nothing more'
    );
    expect(await refusal(ctx, DOC, { start: 2 })).toContain(
      "Not read: a.txt from line 2 to its end. Nothing more"
    );
    const long = await refusal(ctx, BOOK2);
    expect(long.length).toBeLessThan(6000);
    const listed = long.match(/"Sheet number \d+"/g)?.length ?? 0;
    const more = Number(/, and (\d+) more\./.exec(long)?.[1]);
    expect(listed + more).toBe(400);
  });

  it("says in the last line that a row or line was cut", async () => {
    const long = Array(5).fill("y".repeat(30_000));
    const ctx = toolContext(
      [
        textRef(DOC, "a.txt", "x".repeat(150_000)),
        await bookRef(BOOK, "cases.xlsx", { Login: [long], Report: [long] }),
        await bookRef(BOOK2, "one.xlsx", { Login: [long] }),
      ],
      true
    );
    const lastOf = async (id: string, input?: Input) =>
      (await part(ctx, id, input)).text.split("\n").at(-1);
    expect(await lastOf(DOC)).toBe(
      "[end of file; the rest of line 1 was not shown]"
    );
    expect(await lastOf(BOOK2)).toBe(
      "[end of file; the rest of row 1 was not shown]"
    );
    expect(await lastOf(BOOK, { sheet: "Login" })).toBe(
      '[end of sheet "Login"; the rest of row 1 was not shown. Next sheet: "Report", start 1.]'
    );
    ctx.reading.spent = 0;
    expect(await lastOf(BOOK, { sheet: "Report" })).toBe(
      '[end of sheet "Report", the last sheet; the rest of row 1 was not shown.]'
    );
  });

  it("takes a blank sheet name for none", async () => {
    const ctx = toolContext(
      [
        await bookRef(BOOK, "cases.xlsx", { A: [["one"]], B: [["two"]] }),
        textRef(DOC, "a.txt", "one"),
      ],
      true
    );
    for (const sheet of ["", "  "]) {
      const { text } = await part(ctx, BOOK, { sheet });
      expect(text).toContain("## Sheet: B\n1: two\n[end of file]");
      expect((await part(ctx, DOC, { sheet })).text).toContain("one");
    }
  });

  it("shortens a part to what is left of the budget", async () => {
    const ctx = toolContext(
      [await bookRef(BOOK, "cases.xlsx", { Login: testCases(100, 500) })],
      true
    );
    ctx.reading.spent = BUDGET - 10_000;
    const { text } = await part(ctx, BOOK);
    expect(text.length).toBeLessThanOrEqual(10_000);
    expect(nextOf(text)?.start).toBeGreaterThan(10);
    ctx.reading.spent = BUDGET;
    expect(await refusal(ctx, BOOK, { sheet: "Login", start: 7 })).toContain(
      'sheet "Login" from row 7'
    );
  });

  it("holds the budget when two parts are read at once", async () => {
    const ctx = toolContext(
      [
        await bookRef(BOOK, "acme.xlsx", { Login: testCases(400, 500) }),
        await bookRef(BOOK2, "beta.xlsx", { Login: testCases(400, 500) }),
      ],
      true
    );
    ctx.reading.spent = BUDGET - 120_000;
    const results = await Promise.all(
      [BOOK, BOOK2, BOOK, BOOK2].map((id) =>
        executeTool("read_upload", { file_id: id }, ctx)
      )
    );
    const given = results.flatMap((result) =>
      result.ok ? [(result.data as { text: string }).text.length] : []
    );
    expect(given.length).toBeGreaterThan(1);
    expect(given.length).toBeLessThan(4);
    const sum = given.reduce((a, b) => a + b, 0);
    expect(sum).toBeLessThanOrEqual(120_000);
    expect(ctx.reading.spent).toBe(BUDGET - 120_000 + sum);
  });

  it("ignores the three inputs for images and native PDFs, which spend nothing", async () => {
    const ctx = toolContext(
      [
        uploadRef(IMG, "shot.png", "image/png", pngBytes()),
        uploadRef(PDF, "report.pdf", "application/pdf", pdfBytes("Acme")),
      ],
      true
    );
    ctx.reading.spent = BUDGET;
    for (const [id, kind] of [
      [IMG, "image"],
      [PDF, "document"],
    ] as const) {
      const result = await executeTool(
        "read_upload",
        { file_id: id, sheet: "Login", start: 0, columns: ["1"] },
        ctx
      );
      expect(result).toMatchObject({ ok: true, data: { kind } });
    }
    expect(ctx.reading.spent).toBe(BUDGET);
  });

  it("reads a workbook once per turn, however many parts", async () => {
    const ctx = toolContext(
      [await bookRef(BOOK, "cases.xlsx", { Login: testCases(400, 500) })],
      true
    );
    expect((await readAll(ctx, BOOK)).length).toBeGreaterThan(2);
    expect(storage.getObjectBytes).toHaveBeenCalledTimes(1);
  });

  it("tries again after a file could not be fetched", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const ctx = toolContext([textRef(DOC, "a.txt", "one")], true);
    storage.getObjectBytes.mockRejectedValueOnce(new Error("down"));
    expect(await refusal(ctx, DOC)).toBe(
      "the file could not be read from storage"
    );
    expect((await part(ctx, DOC)).text).toContain("one");
    error.mockRestore();
  });

  it("hides a credential in the name of a sheet or the file", async () => {
    const book = async (names: string[]) => {
      const workbook = new ExcelJS.Workbook();
      for (const [i, name] of names.entries()) {
        const sheet = workbook.addWorksheet(`S${i + 1}`);
        sheet.addRow([`row of ${i + 1}`]);
        // Past the setter, which refuses some of them.
        (sheet as unknown as { _name: string })._name = name;
      }
      return new Uint8Array(await workbook.xlsx.writeBuffer());
    };
    const ctx = toolContext(
      [
        uploadRef(
          BOOK,
          "-----BEGIN PRIVATE KEY-----.xlsx",
          XLSX,
          await book([
            "password=Test123!",
            "token=",
            "-----BEGIN PRIVATE KEY-----",
            "two\u2028lines",
            "Login",
          ])
        ),
        // exceljs opens no workbook with a colon in a sheet's name.
        uploadRef(BOOK2, "b.xlsx", XLSX, await book(["password: Test123!"])),
      ],
      true
    );
    const { text } = await part(ctx, BOOK);
    expect(text).toContain(
      `# ${REDACTED_LINE}\nSheets: "[sheet 1]" (1 row), "[sheet 2]" (1 row), "[sheet 3]" (1 row), "[sheet 4]" (1 row), "Login" (1 row)\n`
    );
    expect(text).toContain("## Sheet: Login\n1: row of 5\n[end of file]");
    const one = await part(ctx, BOOK, { sheet: "[sheet 1]" });
    expect(one.text).toContain("\n1: row of 1\n");
    const error = await refusal(ctx, BOOK, { sheet: "none" });
    expect(error).not.toContain("Test123");
    expect(redactSecretLines(error).redacted).toBe(0);
    expect(await refusal(ctx, BOOK2)).toBe(
      "the file b.xlsx could not be read as xlsx"
    );
  });

  it("names hidden rows as ranges, only those of the part, and bounds the line", async () => {
    const secret = ["password: Test123!"];
    const rows = upTo(300).map((n) =>
      n === 12 || (n >= 40 && n <= 212) ? secret : ["ok"]
    );
    // Every second row: no two of them make a range.
    const spread = upTo(3000).map((n) => (n % 2 ? secret : ["ok"]));
    const ctx = toolContext(
      [
        await bookRef(BOOK, "cases.xlsx", { Login: rows, Report: [secret] }),
        await bookRef(BOOK2, "beta.xlsx", { Login: spread }),
      ],
      true
    );
    expect((await part(ctx, BOOK)).text).toContain(
      "\n[Rows with something hidden: Login 12, 40-212; Report 1. They exist; they are not missing.]\n"
    );
    expect(
      (await part(ctx, BOOK, { sheet: "Login", start: 200 })).text
    ).toContain("[Rows with something hidden: Login 200-212. ");
    const { text } = await part(ctx, BOOK2);
    const line = text.split("\n").at(-2) ?? "";
    expect(line.length).toBeLessThan(1200);
    const named = [...line.matchAll(/\d+(?=,|\.)/g)].length;
    const more = Number(/and (\d+) more rows\./.exec(line)?.[1]);
    expect(more).toBeGreaterThan(1000);
    expect(named + more).toBe(1500);
  });

  it("says that the rest cannot be read past 5,000,000 characters", async () => {
    const line = "w".repeat(1000);
    const ctx = toolContext(
      [
        textRef(DOC, "big.log", `${line}\n`.repeat(5100)),
        await bookRef(BOOK, "big.xlsx", {
          First: [["one"]],
          Big: upTo(180).map(() => Array(30).fill("w".repeat(1000))),
          Last: [["three"]],
          Empty: [],
        }),
      ],
      true
    );
    const text = await part(ctx, DOC, { start: 4990 });
    const lastLine = Number(
      /\n\[The file cannot be read past line (\d+): it is longer than 5,000,000 characters/.exec(
        text.text
      )?.[1]
    );
    expect(lastLine).toBe(4995);
    expect(text.text).not.toContain("[end of file]");
    expect(text.meta.truncated).toBe(true);
    // Only whole lines: the last one the bound cut is left out.
    expect(text.text.split("\n").at(-2)).toBe(line);
    expect(await refusal(ctx, DOC, { start: 5000 })).toContain(
      "cannot be read past line 4995"
    );

    const past = /The file cannot be read past row 166 of sheet "Big"/;
    const whole = await part(ctx, BOOK, { sheet: "First" });
    expect(whole.text.split("\n").at(-1)).toBe(
      '[end of sheet "First". Next sheet: "Big", start 1.]'
    );
    // The last sheet was read whole, but not the workbook.
    const empty = await part(ctx, BOOK, { sheet: "Empty" });
    expect(empty.text.split("\n").at(-1)).toMatch(past);
    const book = await part(ctx, BOOK, { sheet: "Big", start: 166 });
    expect(book.text.split("\n").at(-1)).toMatch(past);
    expect(await refusal(ctx, BOOK, { sheet: "Big", start: 170 })).toMatch(
      past
    );
    expect(await refusal(ctx, BOOK, { sheet: "Last" })).toContain(
      'cannot be read from the start of sheet "Last"'
    );
  });
});

describe("the question lists its uploads", () => {
  it("names each file with its id for read_upload, on every question", () => {
    const files = [
      { id: IMG, filename: "shot.png", mediaType: "image/png", size: 64 },
    ];
    const messages = buildHistory(
      {
        messageId: "m",
        status: "queued",
        content: "",
        conversationId: CONV,
        userId: QA,
        userName: "Widya",
        preferredName: null,
        userTitle: null,
        timeZone: "Asia/Jakarta",
        context: { kind: "auto" },
        history: [
          {
            role: "user",
            content: "Earlier",
            status: "done",
            context: { kind: "auto" },
            files,
          },
          {
            role: "assistant",
            content: "Answer",
            status: "done",
            context: null,
            files: [],
          },
          {
            role: "user",
            content: "Now",
            status: "done",
            context: { kind: "auto" },
            files,
          },
        ],
        attachmentIds: [],
        uploads: [],
        continuation: null,
        storedSources: [],
      },
      "source note"
    );
    const note = `(Files uploaded with this question, readable with read_upload:\n- file_id ${IMG}: shot.png (image/png, 64 bytes))`;
    expect(JSON.stringify(messages[0])).toContain(
      JSON.stringify(note).slice(1, -1)
    );
    expect(JSON.stringify(messages[2])).toContain(
      JSON.stringify(note).slice(1, -1)
    );
  });
});
