import { afterEach, describe, expect, it, vi } from "vitest";

// Files in comments, the parts that need no database: the upload's 25 MB cap
// (coded attachmentTooLarge before anything is stored), how a comment body
// names its files, and the Jira client's attachment calls (multipart upload
// with Jira's XSRF header, delete, and the media id read from the content
// redirect). The Postgres side is comment-attachments-scratch.test.ts.

const state = vi.hoisted(() => ({
  stored: [] as string[],
  inserted: 0,
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/access-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/access-scope")>()),
  requireProjectPermissionIn: async () => ({
    role: "engineer",
    projectId: "p1",
  }),
}));
vi.mock("@/lib/db", () => ({
  db: {
    insert: () => {
      state.inserted++;
      return { values: () => ({ returning: async () => [{ id: "a1" }] }) };
    },
  },
  pgClient: vi.fn(),
}));
vi.mock("@/lib/storage", () => ({
  putObject: async (key: string) => {
    state.stored.push(key);
  },
  deleteStoredObjects: async () => {},
  getObjectBytes: async () => new Uint8Array(),
}));

const { uploadDraftAttachmentFor, referencedAttachmentIds } = await import(
  "@/server/services/comment-attachments"
);
const { JiraClient } = await import("@/lib/jira/client");
const { ISSUE_ATTACHMENT_MAX_BYTES } = await import("@/lib/validation");

const scope = { userId: "u1" } as Parameters<
  typeof uploadDraftAttachmentFor
>[0];

afterEach(() => {
  vi.unstubAllGlobals();
  state.stored = [];
  state.inserted = 0;
});

describe("uploadDraftAttachmentFor", () => {
  it("refuses a file of 25 MB + 1 byte, coded attachmentTooLarge, storing nothing", async () => {
    const file = new File(
      [new Uint8Array(ISSUE_ATTACHMENT_MAX_BYTES + 1)],
      "huge.bin"
    );
    await expect(
      uploadDraftAttachmentFor(scope, "i1", file)
    ).rejects.toMatchObject({ status: 413, code: "attachmentTooLarge" });
    expect(state.stored).toEqual([]);
    expect(state.inserted).toBe(0);
  });

  it("stores a file of exactly 25 MB as a draft and answers its route", async () => {
    const file = new File(
      [new Uint8Array(ISSUE_ATTACHMENT_MAX_BYTES)],
      "checkout total.png",
      { type: "image/png" }
    );
    expect(await uploadDraftAttachmentFor(scope, "i1", file)).toEqual({
      id: "a1",
      href: "/api/issues/attachments/a1",
      mime: "image/png",
      filename: "checkout total.png",
    });
    expect(state.stored).toHaveLength(1);
  });
});

describe("referencedAttachmentIds", () => {
  it("names the files an image or a chip of the body points at", () => {
    const a = "0197f3a0-1b2c-7def-8000-00000000a001";
    const b = "0197F3A0-1B2C-7DEF-8000-00000000A002";
    expect(
      referencedAttachmentIds(
        `See ![shot.png](/api/issues/attachments/${a})\n\n[📎 log.txt](/api/issues/attachments/${b}) and /api/issues/attachments/nope`
      )
    ).toEqual(new Set([a, b.toLowerCase()]));
  });
});

describe("JiraClient attachments", () => {
  const client = (flavor: "cloud" | "datacenter" = "cloud") =>
    new JiraClient({
      baseUrl: "https://acme.example.com/",
      flavor,
      email: "bot@example.com",
      token: "token",
    });

  it("uploads a file as multipart with Jira's XSRF header and answers its id", async () => {
    const fetchMock = vi.fn(
      async (_url: URL | string, _init?: RequestInit) =>
        new Response(
          JSON.stringify([{ id: 10042, filename: "shot.png", size: 3 }]),
          { status: 200 }
        )
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(
      await client().uploadAttachment("9001", {
        name: "shot.png",
        bytes: new Uint8Array([1, 2, 3]),
        mime: "image/png",
      })
    ).toEqual({ id: "10042" });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe(
      "https://acme.example.com/rest/api/3/issue/9001/attachments"
    );
    expect(init?.method).toBe("POST");
    const headers = init?.headers as Record<string, string>;
    expect(headers["X-Atlassian-Token"]).toBe("no-check");
    expect(headers["Content-Type"]).toBeUndefined();
    const file = (init?.body as FormData | undefined)?.get("file") as File;
    expect(file.name).toBe("shot.png");
    expect(file.type).toBe("image/png");
    expect(file.size).toBe(3);
  });

  it("does not repeat an upload after a 5xx (it may have landed)", async () => {
    const fetchMock = vi.fn(async () => new Response("", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      client().uploadAttachment("9001", {
        name: "a.txt",
        bytes: new Uint8Array([1]),
        mime: "text/plain",
      })
    ).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("deletes an attachment by id", async () => {
    const fetchMock = vi.fn(
      async (_url: URL | string, _init?: RequestInit) =>
        new Response(null, { status: 204 })
    );
    vi.stubGlobal("fetch", fetchMock);
    await client().deleteAttachment("10042");
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe(
      "https://acme.example.com/rest/api/3/attachment/10042"
    );
    expect(init?.method).toBe("DELETE");
  });

  it("reads the media id from the content redirect's Location", async () => {
    const fetchMock = vi.fn(
      async (_url: URL | string, _init?: RequestInit) =>
        new Response(null, {
          status: 303,
          headers: {
            Location:
              "https://api.media.atlassian.com/file/3F1C2B4A-1D2E-4F3A-9B8C-7D6E5F4A3B2C/binary?token=x&client=y&collection=&dl=true",
          },
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await client().getMediaId("10042")).toBe(
      "3f1c2b4a-1d2e-4f3a-9b8c-7d6e5f4a3b2c"
    );
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe(
      "https://acme.example.com/rest/api/3/attachment/content/10042"
    );
    expect(init?.redirect).toBe("manual");
  });

  it("answers no media id without a redirect, and never asks Data Center", async () => {
    const fetchMock = vi.fn(async () => new Response("bytes", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await client().getMediaId("10042")).toBeNull();
    expect(await client("datacenter").getMediaId("10042")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
