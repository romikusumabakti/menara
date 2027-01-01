import { connect } from "node:net";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { MAX_CHAT_FILE_BYTES, MAX_MESSAGE_FILES } from "@/lib/chat/file-limits";
import type { ChatFile, ChatMessage } from "@/lib/chat/types";
import { setRateLimitConnectionForTests } from "@/lib/rate-limit";
import {
  type ChatScratch,
  chatScratchEnabled,
  createChatScratch,
} from "@/tests/support/chat-scratch";
import {
  type FakeStorage,
  startFakeStorage,
} from "@/tests/support/fake-storage";

// Files of team chat, through the routes on a real Postgres
// (tests/support/chat-scratch.ts) and an object storage and imgproxy that are
// faked over HTTP (tests/support/fake-storage.ts). Every test gets its own
// people and an empty bucket.
//
//   CHAT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/chat-files-scratch.test.ts

const ORIGIN = "http://localhost:3000";
const MISSING = "01900000-0000-7000-8000-00000000dead";
const NOT_FOUND = { status: 404, body: { error: "Not Found" } };
const GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64"
);

type Who = string | { cookie: string };
type Upload = { name?: string; type?: string; body?: BodyInit };

describe.skipIf(!chatScratchEnabled)("chat files", () => {
  let chat: ChatScratch;
  let storage: FakeStorage;
  let sweep: () => Promise<number>;
  let limits: { idleMs: number; storeMs: number };
  let admin: string;
  let dana: string;
  let eka: string;
  let finn: string;
  let project: string;
  let channel: string;
  let direct: string;

  beforeAll(async () => {
    storage = startFakeStorage();
    chat = await createChatScratch();
    sweep = (await import("@/lib/chat/files")).sweepChatFiles;
    limits = (await import("@/server/services/chat-files")).UPLOAD_LIMITS;
  }, 120_000);
  afterAll(async () => {
    await chat?.drop();
    await storage?.stop();
  });
  beforeEach(async () => {
    const tag = crypto.randomUUID().slice(0, 8);
    admin = await chat.addUser("admin", `Ada ${tag}`);
    dana = await chat.addUser("engineer", `Dana ${tag}`);
    eka = await chat.addUser("engineer", `Eka ${tag}`);
    finn = await chat.addUser("staff", `Finn ${tag}`);
    ({ id: channel, project } = await chat.addChannel(
      `F${tag.slice(0, 5).toUpperCase()}`,
      [dana, eka]
    ));
    direct = await chat.addDirect([dana, eka]);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    setRateLimitConnectionForTests(undefined);
    Object.assign(limits, { idleMs: 60_000, storeMs: 120_000 });
    storage.before = async () => undefined;
    await chat.sql`delete from chat_files`;
    storage.objects.clear();
    storage.calls.length = 0;
  });

  const cookies = new Map<string, string>();
  const cookieOf = async (who: Who) => {
    if (typeof who !== "string") return who.cookie;
    const cookie = cookies.get(who) ?? (await chat.signIn(who));
    cookies.set(who, cookie);
    return cookie;
  };
  const request = async (who: Who, path: string, init: RequestInit = {}) =>
    chat.app.request(`/api/chat-files${path}`, {
      ...init,
      headers: {
        cookie: await cookieOf(who),
        origin: ORIGIN,
        ...init.headers,
      },
    });
  const post = async (who: Who, conversation: string, file: Upload = {}) => {
    const response = await request(who, `?conversationId=${conversation}`, {
      method: "POST",
      body: file.body ?? "some text",
      headers: {
        "Content-Type": file.type ?? "text/plain",
        "X-File-Name": encodeURIComponent(file.name ?? "notes.txt"),
      },
    });
    return { status: response.status, body: await response.json() };
  };
  const upload = async (
    who: Who,
    conversation: string,
    file?: Upload
  ): Promise<ChatFile> => {
    const answer = await post(who, conversation, file);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    return answer.body;
  };
  const input = (conversationId: string, files: ChatFile[], rest = {}) => ({
    conversationId,
    body: "Hello",
    nonce: crypto.randomUUID(),
    fileIds: files.map((file) => file.id),
    ...rest,
  });
  const send = async (
    who: string,
    conversation: string,
    files: ChatFile[],
    rest?: object
  ): Promise<ChatMessage> => {
    const answer = await chat.post(
      who,
      "send-message",
      input(conversation, files, rest)
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    return answer.body;
  };
  /** The statuses of reading it, previewing it and deleting it. */
  const tries = async (who: Who, id: string) => {
    const statuses: number[] = [];
    for (const [path, method] of [
      [`/${id}`, "GET"],
      [`/${id}?preview=1`, "GET"],
      [`/${id}`, "DELETE"],
    ] as const) {
      const response = await request(who, path, { method });
      statuses.push(response.status);
      if (response.status === 404) {
        expect(await response.json()).toEqual(NOT_FOUND.body);
      } else await response.body?.cancel();
    }
    return statuses;
  };
  const read = async (who: Who, id: string) =>
    (await request(who, `/${id}`)).status;
  const key = ({ id }: { id: string }) => `chat-files/${id}`;
  const rows = () =>
    chat.sql`select id, conversation_id, message_id from chat_files`;
  const empty = () =>
    vi.waitFor(async () => {
      expect([...storage.objects.keys()]).toEqual([]);
      expect(await rows()).toHaveLength(0);
    });
  const age = (...files: ChatFile[]) =>
    chat.sql`update chat_files set created_at = now() - interval '25 hours'
      where id = any(${files.map((file) => file.id)}::uuid[])`;
  const ban = (user: string) =>
    chat.sql`update users set banned = true where id = ${user}`;
  /** Uploads that got past the checks and wait for their body until `go`. */
  const held = async (who: Who, conversation: string, n: number) => {
    const release = Promise.withResolvers<void>();
    let reading = 0;
    const answers = Array.from({ length: n }, () =>
      post(who, conversation, {
        body: new ReadableStream(
          {
            async pull(controller) {
              reading += 1;
              await release.promise;
              controller.enqueue(new TextEncoder().encode("some text"));
              controller.close();
            },
          },
          { highWaterMark: 0 }
        ),
      })
    );
    await vi.waitFor(() => expect(reading).toBe(n));
    return {
      go: () => {
        release.resolve();
        return Promise.all(answers);
      },
    };
  };
  /** An upload as it is on the wire, with ten of a hundred bytes. */
  const cutOff = (cookie: string) =>
    [
      `POST /api/chat-files?conversationId=${channel} HTTP/1.1`,
      "Host: localhost",
      `Cookie: ${cookie}`,
      `Origin: ${ORIGIN}`,
      "Content-Type: application/zip",
      "Content-Length: 100",
      "",
      "0123456789",
    ].join("\r\n");
  const serve = () =>
    Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (incoming) => chat.app.fetch(incoming),
    });
  const statuses = (answers: { status: number }[]) =>
    answers.map((answer) => answer.status).sort();
  const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});

  describe("uploading", () => {
    it("stores the file and answers it, and only its uploader reads it", async () => {
      for (const conversation of [channel, direct]) {
        const file = await upload(dana, conversation);
        expect(file).toEqual({
          id: expect.any(String),
          name: "notes.txt",
          contentType: "text/plain",
          size: 9,
          width: null,
          height: null,
        });
        expect(storage.objects.has(key(file))).toBe(true);
        const response = await request(dana, `/${file.id}`);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("some text");
        for (const other of [eka, finn, admin]) {
          expect(await tries(other, file.id)).toEqual([404, 404, 404]);
        }
        expect(await read(dana, file.id)).toBe(200);
      }
    });

    it("answers a closed conversation, a missing one and a signed-out caller before the body", async () => {
      const unread = () =>
        new ReadableStream({
          pull() {
            throw new Error("the body was read");
          },
        });
      for (const [who, conversation] of [
        [finn, channel],
        [finn, direct],
        [admin, direct],
        [dana, MISSING],
      ] as const) {
        expect(await post(who, conversation, { body: unread() })).toEqual(
          NOT_FOUND
        );
      }
      expect(
        (await post({ cookie: "" }, channel, { body: unread() })).status
      ).toBe(401);
      await ban(eka);
      expect(await post(dana, direct, { body: unread() })).toMatchObject({
        status: 403,
        body: { code: "chatNoOneLeft" },
      });
      expect(storage.calls).toEqual([]);
      expect(await rows()).toHaveLength(0);
    });

    it("takes 25 MiB and refuses one byte more, which leaves nothing", async () => {
      const file = await upload(dana, channel, {
        body: new Uint8Array(MAX_CHAT_FILE_BYTES),
      });
      expect(file.size).toBe(MAX_CHAT_FILE_BYTES);
      await request(dana, `/${file.id}`, { method: "DELETE" });
      await empty();
      const tooMuch = new Uint8Array(MAX_CHAT_FILE_BYTES + 1);
      for (const headers of [
        {},
        { "Content-Length": String(tooMuch.length) },
      ] as Record<string, string>[]) {
        const response = await request(dana, `?conversationId=${channel}`, {
          method: "POST",
          body: tooMuch,
          headers: { "Content-Type": "application/zip", ...headers },
        });
        expect(response.status).toBe(413);
        expect(await response.json()).toMatchObject({
          code: "attachmentTooLarge",
        });
      }
      await empty();
    });

    it("stops at 60 unsent files, and at 60 uploads a minute", async () => {
      await chat.sql`insert into chat_files
        (conversation_id, uploader_id, name, content_type, size)
        select ${channel}, ${dana}, 'x', 'text/plain', 1
        from generate_series(1, 60)`;
      const refused = await post(dana, direct);
      expect(refused).toMatchObject({
        status: 409,
        body: { code: "chatTooManyFiles", params: { max: 60 } },
      });
      expect(refused.body.error).toContain("60");
      await upload(eka, direct);
      await chat.sql`update chat_files set conversation_id = null
        where uploader_id = ${dana}`;
      await upload(dana, direct);

      const names: string[] = [];
      const chain = {
        incrby: (name: string) => {
          names.push(name);
          return chain;
        },
        expire: () => chain,
        exec: async (): Promise<[null, number][]> => [[null, 61]],
      };
      setRateLimitConnectionForTests({ multi: () => chain });
      expect(await post(dana, direct)).toMatchObject({
        status: 429,
        body: {
          code: "chatUploadRateLimited",
          params: { retryAfterSeconds: expect.any(Number) },
        },
      });
      expect(names).toEqual([expect.stringContaining(`chat:upload:${dana}:`)]);
    });

    it("counts toward the 60 only what was uploaded in the last hour", async () => {
      await chat.sql`insert into chat_files
        (conversation_id, uploader_id, name, content_type, size, created_at)
        select ${channel}, ${dana}, 'x', 'text/plain', 1,
          now() - interval '59 minutes'
        from generate_series(1, 60)`;
      expect(await post(dana, direct)).toMatchObject({
        status: 409,
        body: { code: "chatTooManyFiles" },
      });
      await chat.sql`update chat_files
        set created_at = now() - interval '61 minutes'
        where id in (select id from chat_files limit 1)`;
      await upload(dana, direct);
      expect((await post(dana, direct)).status).toBe(409);
    });

    it("does not count an upload toward the minute that finds no place", async () => {
      let counted = 0;
      const chain = {
        incrby: () => {
          counted += 1;
          return chain;
        },
        expire: () => chain,
        exec: async (): Promise<[null, number][]> => [[null, counted]],
      };
      setRateLimitConnectionForTests({ multi: () => chain });
      const uploading = await held(dana, channel, 6);
      for (let i = 0; i < 3; i++) {
        expect((await post(dana, channel)).status).toBe(429);
      }
      expect(counted).toBe(6);
      await uploading.go();
      // Refused for the minute, it keeps no place either.
      counted = 60;
      for (let i = 0; i < 7; i++) {
        expect(await post(dana, channel)).toMatchObject({
          body: { code: "chatUploadRateLimited" },
        });
      }
    });

    it("gives up a storage that does not answer, and leaves the file to the sweep", async () => {
      quiet();
      limits.storeMs = 300;
      const stuck = Promise.withResolvers<void>();
      storage.before = async (method) => {
        if (method === "PUT") await stuck.promise;
        return undefined;
      };
      const answers = await Promise.all(
        Array.from({ length: 6 }, () => post(dana, channel))
      );
      expect(answers).toMatchObject(
        Array(6).fill({ status: 502, body: { code: "attachmentUploadFailed" } })
      );
      // It may still store them: each row stays until its object is gone.
      const left = await rows();
      expect(left).toMatchObject(Array(6).fill({ conversation_id: null }));
      stuck.resolve();
      await vi.waitFor(() => expect(storage.objects.size).toBe(6));
      expect(await rows()).toHaveLength(6);
      expect(await sweep()).toBe(6);
      await empty();
      const uploading = await held(dana, channel, 6);
      expect(statuses(await uploading.go())).toEqual(Array(6).fill(200));
    });

    it("gives up a body that stands still, not one that is slow", async () => {
      // Well above what a busy machine adds to one chunk of the slow body.
      limits.idleMs = 1000;
      const body = (chunks: number, everyMs: number, ends: boolean) => {
        let sent = 0;
        return new ReadableStream({
          async pull(controller) {
            if (sent === chunks) {
              if (ends) return controller.close();
              return new Promise(() => {});
            }
            if (sent > 0) await Bun.sleep(everyMs);
            sent += 1;
            controller.enqueue(new TextEncoder().encode("0123456789"));
          },
        });
      };
      const slow = await upload(dana, channel, { body: body(8, 200, true) });
      expect(slow.size).toBe(80);
      const answers = await Promise.all(
        Array.from({ length: 6 }, () =>
          post(dana, channel, { body: body(1, 0, false) })
        )
      );
      expect(statuses(answers)).toEqual(Array(6).fill(400));
      // As from a browser that is still connected.
      const server = serve();
      const socket = connect(server.port ?? 0, "127.0.0.1");
      try {
        const answer = new Promise<string>((resolve) => {
          socket.once("data", (data) => resolve(String(data)));
        });
        socket.write(cutOff(await cookieOf(dana)));
        expect(await answer).toMatch(/^HTTP\/1.1 400 /);
      } finally {
        socket.destroy();
        await server.stop(true);
      }
      expect(await rows()).toHaveLength(1);
      const uploading = await held(dana, channel, 6);
      expect(statuses(await uploading.go())).toEqual(Array(6).fill(200));
    });

    it("asks for the session and the access again once the body is there", async () => {
      for (const [change, status] of [
        [chat.sql`delete from project_members where user_id = ${dana}`, 404],
        [chat.sql`delete from sessions where user_id = ${eka}`, 401],
      ] as const) {
        const uploading = await held(status === 404 ? dana : eka, channel, 1);
        await change;
        expect(statuses(await uploading.go())).toEqual([status]);
      }
      expect(await rows()).toHaveLength(0);
      expect(storage.calls).toEqual([]);
    });

    it("keeps to 60 unsent files when uploads arrive at the same moment", async () => {
      await chat.sql`insert into chat_files
        (conversation_id, uploader_id, name, content_type, size)
        select ${channel}, ${dana}, 'x', 'text/plain', 1
        from generate_series(1, 58)`;
      const uploading = await held(dana, channel, 6);
      const answers = await uploading.go();
      expect(statuses(answers)).toEqual([200, 200, 409, 409, 409, 409]);
      expect(answers.find((answer) => answer.status === 409)).toMatchObject({
        body: { code: "chatTooManyFiles", params: { max: 60 } },
      });
      expect(await rows()).toHaveLength(60);
    });

    it("receives 6 files of a person at once, and refuses more before the body", async () => {
      const uploading = await held(dana, channel, 6);
      const unread = new ReadableStream(
        {
          pull() {
            throw new Error("the body was read");
          },
        },
        { highWaterMark: 0 }
      );
      const refused = await post(dana, direct, { body: unread });
      expect(refused).toMatchObject({
        status: 429,
        body: { code: "chatTooManyUploads", params: { max: 6 } },
      });
      expect(refused.body.error).toContain("6");
      // Another person is not held up.
      await upload(eka, channel);
      expect(statuses(await uploading.go())).toEqual(Array(6).fill(200));
    });

    it("frees the place of an upload however it ends", async () => {
      quiet();
      const big = new Uint8Array(MAX_CHAT_FILE_BYTES + 1);
      const ends: [number, () => Promise<{ status: number }>][] = [
        [200, () => post(dana, channel)],
        // Of unknown length, and announced.
        [413, () => post(dana, channel, { body: new Blob([big]).stream() })],
        [413, () => post(dana, channel, { body: big })],
        [
          400,
          () =>
            request(dana, `?conversationId=${channel}`, {
              method: "POST",
              body: "x",
              headers: { "X-File-Name": "%E0%A4%A" },
            }),
        ],
        [
          400,
          () =>
            request(dana, `?conversationId=${channel}`, {
              method: "POST",
              body: "x",
              headers: { "Content-Length": "2" },
            }),
        ],
        [
          502,
          () => {
            storage.before = async () => new Response("", { status: 400 });
            return post(dana, channel);
          },
        ],
        [404, () => post(dana, MISSING)],
      ];
      for (const [status, end] of ends) {
        for (let i = 0; i < 6; i++) expect((await end()).status).toBe(status);
      }
      storage.before = async () => undefined;
      const uploading = await held(dana, channel, 6);
      expect(statuses(await uploading.go())).toEqual(Array(6).fill(200));
    });

    it("leaves nothing when the storage fails, and no row that counts when it stays down", async () => {
      quiet();
      const down = new Response("", { status: 400 });
      storage.before = async (method) =>
        method === "PUT" ? down.clone() : undefined;
      expect(await post(dana, channel)).toMatchObject({
        status: 502,
        body: { code: "attachmentUploadFailed" },
      });
      await empty();

      storage.before = async () => down.clone();
      expect((await post(dana, channel)).status).toBe(502);
      expect(await rows()).toMatchObject([{ conversation_id: null }]);
      storage.before = async () => undefined;
      expect(await sweep()).toBe(1);
      await empty();
    });

    it("answers 404 when the conversation is being deleted as the file arrives", async () => {
      let uploading: ReturnType<typeof post> | undefined;
      await chat.sql.begin(async (tx) => {
        await tx`delete from projects where id = ${project}`;
        uploading = post(dana, channel);
        await vi.waitFor(async () =>
          expect(
            await chat.sql`select 1 from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`
          ).toHaveLength(1)
        );
      });
      expect(await uploading).toEqual(NOT_FOUND);
      expect(storage.calls).toEqual([]);
    });

    it("gives up when the conversation goes while the file is stored", async () => {
      storage.before = async (method) => {
        if (method !== "PUT") return;
        await chat.sql`delete from projects where id = ${project}`;
        // The sweep comes by before there is an object.
        expect(await sweep()).toBe(1);
      };
      expect(await post(dana, channel)).toEqual(NOT_FOUND);
      await vi.waitFor(() =>
        expect(storage.calls.map((call) => call.split(" ")[0])).toEqual([
          "PUT",
          "DELETE",
          "DELETE",
        ])
      );
      await empty();
    });

    it("leaves nothing of an upload that is cut off or canceled", async () => {
      const server = serve();
      try {
        const cookie = await cookieOf(dana);
        // Cut off: ten of a hundred bytes, as often as one may at once.
        const sockets = Array.from({ length: 6 }, () =>
          connect(server.port ?? 0, "127.0.0.1")
        );
        for (const socket of sockets) {
          socket.write(cutOff(cookie));
        }
        await Bun.sleep(500);
        expect((await post(dana, channel)).status).toBe(429);
        for (const socket of sockets) socket.destroy();
        await vi.waitFor(async () =>
          expect((await post(dana, channel, { body: "" })).status).toBe(200)
        );
        const uploading = await held(dana, channel, 6);
        expect(statuses(await uploading.go())).toEqual(Array(6).fill(200));
        // None of the six that were cut off left anything.
        const sizes = await chat.sql`select size from chat_files`;
        expect(sizes.every(({ size }) => size !== 10)).toBe(true);

        // Canceled once everything was sent, while it is being stored.
        const storing = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        storage.before = async (method) => {
          if (method !== "PUT") return;
          storing.resolve();
          await release.promise;
        };
        await chat.sql`delete from chat_files`;
        storage.objects.clear();
        const canceled = new AbortController();
        const answer = fetch(
          `http://127.0.0.1:${server.port}/api/chat-files?conversationId=${channel}`,
          {
            method: "POST",
            body: "some text",
            signal: canceled.signal,
            headers: { cookie, origin: ORIGIN },
          }
        ).catch((error) => error);
        await storing.promise;
        canceled.abort();
        expect(await answer).toBeInstanceOf(Error);
        await Bun.sleep(100);
        release.resolve();
        await vi.waitFor(() =>
          expect(storage.calls.at(-1)).toMatch(/^DELETE chat-files\//)
        );
        await empty();
      } finally {
        await server.stop(true);
      }
    });
  });

  describe("names and types", () => {
    it("keeps names in any script, and takes out what could pass one off as another", async () => {
      for (const [raw, name] of [
        ["تقرير الأسبوع.pdf", "تقرير الأسبوع.pdf"],
        ["会议记录（第1版）.docx", "会议记录（第1版）.docx"],
        [`"it's" <b>; a=b.txt`, `"it's" <b>; a=b.txt`],
        ["party 👩‍👩‍👧.txt", "party 👩‍👩‍👧.txt"],
        ["one\r\nX-Evil: 1\u2028two.txt", "one X-Evil: 1 two.txt"],
        ["invoice\u202egpj.exe", "invoicegpj.exe"],
        ["../../etc/passwd", "passwd"],
        ["", "file"],
        ["\u0000", "file"],
        [`${"é".repeat(300)}.tar.gz`, `${"é".repeat(197)}.gz`],
      ]) {
        const file = await upload(dana, channel, { name: raw });
        expect(file.name).toBe(name);
        const response = await request(dana, `/${file.id}`);
        const disposition = response.headers.get("content-disposition") ?? "";
        expect(disposition).toMatch(
          /^attachment; filename\*=UTF-8''[\w%.!~-]+$/
        );
        expect(decodeURIComponent(disposition.split("''")[1] ?? "")).toBe(name);
      }
      const broken = await request(dana, `?conversationId=${channel}`, {
        method: "POST",
        body: "x",
        headers: { "Content-Type": "text/plain", "X-File-Name": "%E0%A4%A" },
      });
      expect(broken.status).toBe(400);
    });

    it("never lets a file run, whatever it is", async () => {
      const script = "<script>alert(1)</script>";
      const svg = `<svg xmlns="http://www.w3.org/2000/svg">${script}</svg>`;
      for (const [type, body, stored] of [
        ["text/html", script, "text/html"],
        ["image/svg+xml", svg, "image/svg+xml"],
        ["image/png", svg, "application/octet-stream"],
        ["not a type", script, "application/octet-stream"],
      ]) {
        const file = await upload(dana, channel, { type, body });
        expect(file.contentType).toBe(stored);
        const response = await request(dana, `/${file.id}`);
        expect(Object.fromEntries(response.headers)).toMatchObject({
          "content-type": stored,
          "content-disposition": expect.stringMatching(/^attachment;/),
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox",
          "cache-control": "private, no-store",
        });
        expect((await request(dana, `/${file.id}?preview=1`)).status).toBe(404);
      }
    });

    it("knows an image by its bytes, measures it as it is shown and draws its preview", async () => {
      const png = Buffer.from(
        await new Bun.Image(GIF).resize(40, 30).png().bytes()
      );
      const jpeg = Buffer.from(await new Bun.Image(png).jpeg().bytes());
      // EXIF orientation 6: shown turned by a quarter.
      const exif = Buffer.from(
        "ffe1002245786966000049492a0008000000010012010300010000000600000000000000",
        "hex"
      );
      const turned = Buffer.concat([
        jpeg.subarray(0, 2),
        exif,
        jpeg.subarray(2),
      ]);
      for (const [body, contentType, width, height] of [
        [png, "image/png", 40, 30],
        [turned, "image/jpeg", 30, 40],
        [GIF, "image/gif", 1, 1],
      ] as const) {
        const file = await upload(dana, channel, { type: "text/html", body });
        expect(file).toMatchObject({ contentType, width, height });
      }
      const file = await upload(dana, channel, { body: png });
      const sources: string[] = [];
      storage.image = async (source) => {
        sources.push(source);
        return new Response("drawn", {
          headers: { "Content-Type": "image/webp" },
        });
      };
      const shown = await request(dana, `/${file.id}?preview=1`);
      expect(await shown.text()).toBe("drawn");
      expect(Object.fromEntries(shown.headers)).toMatchObject({
        "content-type": "image/webp",
        "content-disposition": "inline",
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
        "cache-control": "private, no-store",
      });
      expect(sources).toEqual([`s3://scratch/${key(file)}`]);

      quiet();
      for (const answer of [
        new Response("no", { status: 422 }),
        new Response(svg(), { headers: { "Content-Type": "image/svg+xml" } }),
      ]) {
        storage.image = async () => answer;
        const failed = await request(dana, `/${file.id}?preview=1`);
        expect(failed.status).toBe(502);
        expect(await failed.json()).toMatchObject({
          code: "attachmentUnavailable",
        });
      }
      function svg() {
        return "<svg/>";
      }
    });

    it("answers a missing object 404 and a failing storage 502", async () => {
      quiet();
      const file = await upload(dana, channel);
      storage.objects.clear();
      expect(await read(dana, file.id)).toBe(404);
      storage.before = async () => new Response("", { status: 403 });
      expect(await read(dana, file.id)).toBe(502);
    });
  });

  describe("sending", () => {
    it("gives the files to the message, in order, for whoever may open it", async () => {
      for (const [conversation, outsiders] of [
        [channel, [finn]],
        [direct, [finn, admin]],
      ] as const) {
        const files = [
          await upload(dana, conversation, { name: "b.txt" }),
          await upload(dana, conversation, { name: "a.txt" }),
          await upload(dana, conversation, { name: "c.txt" }),
        ].reverse();
        const message = await send(dana, conversation, files);
        expect(message.files).toEqual(files);
        const { body } = await chat.get(
          eka,
          `get-messages?conversationId=${conversation}`
        );
        expect(body.messages.at(-1).files).toEqual(files);
        const [file] = files;
        if (!file) throw new Error("no file");
        expect(await read(eka, file.id)).toBe(200);
        for (const outsider of outsiders) {
          expect(await tries(outsider, file.id)).toEqual([404, 404, 404]);
        }
        // Sent, it goes with its message only.
        expect(
          (await request(dana, `/${file.id}`, { method: "DELETE" })).status
        ).toBe(404);
        expect(await read(eka, file.id)).toBe(200);
      }
      const gone = await upload(eka, channel);
      await send(eka, channel, [gone]);
      await chat.sql`delete from project_members where user_id = ${eka}`;
      expect(await tries(eka, gone.id)).toEqual([404, 404, 404]);
    });

    it("closes an unsent file to an uploader who lost the conversation", async () => {
      const file = await upload(eka, channel);
      await chat.sql`delete from project_members where user_id = ${eka}`;
      expect(await tries(eka, file.id)).toEqual([404, 404, 404]);
    });

    it("shows files in threads, and lets a file stand without text", async () => {
      const root = await send(dana, channel, [await upload(dana, channel)], {
        body: "  ",
      });
      expect(root).toMatchObject({ body: "", files: [{ name: "notes.txt" }] });
      const reply = await send(eka, channel, [await upload(eka, channel)], {
        body: "",
        rootId: root.id,
      });
      const thread = (await chat.get(eka, `get-thread?rootId=${root.id}`)).body;
      expect(thread.root.files).toEqual(root.files);
      expect(thread.messages[0].files).toEqual(reply.files);
      const threads = (await chat.get(eka, "list-threads")).body;
      expect(threads.threads[0].root.files).toEqual(root.files);

      // An edit may take the text away, but not from a message without files.
      const edit = (id: string, body: string) =>
        chat.post(dana, "edit-message", { id, body });
      expect((await edit(root.id, "Look")).body).toMatchObject({
        body: "Look",
        files: root.files,
      });
      expect((await edit(root.id, "")).body).toMatchObject({
        body: "",
        files: root.files,
      });
      const plain = await send(dana, channel, []);
      for (const answer of [
        await edit(plain.id, " "),
        await chat.post(dana, "send-message", input(channel, [], { body: "" })),
      ]) {
        expect(answer).toMatchObject({
          status: 400,
          body: { code: "chatMessageEmpty" },
        });
      }
    });

    it("is all or nothing: a file of another person, place or message refuses it", async () => {
      const good = await upload(dana, channel);
      const sent = await upload(dana, channel);
      await send(dana, channel, [sent]);
      const removed = await upload(dana, channel);
      await request(dana, `/${removed.id}`, { method: "DELETE" });
      const bad = [
        await upload(eka, channel),
        await upload(dana, direct),
        sent,
        removed,
        { ...good, id: MISSING },
      ];
      for (const file of bad) {
        expect(
          await chat.post(dana, "send-message", input(channel, [good, file]))
        ).toMatchObject({ status: 400, body: { code: "chatFileInvalid" } });
      }
      const count = async () =>
        (
          await chat.sql`select 1 from chat_messages
          where conversation_id = ${channel}`
        ).length;
      expect(await count()).toBe(1);

      const many = Array.from({ length: MAX_MESSAGE_FILES + 1 }, () => good);
      expect(
        (await chat.post(dana, "send-message", input(channel, many))).status
      ).toBe(400);
      expect(await count()).toBe(1);
      // The good one is still there to send, twice named or not.
      const message = await send(dana, channel, [
        good,
        { ...good, id: good.id.toUpperCase() },
      ]);
      expect(message.files).toEqual([good]);
    });

    it("takes 20 files", async () => {
      const files: ChatFile[] = [];
      for (let i = 0; i < MAX_MESSAGE_FILES; i++) {
        files.push(await upload(dana, channel, { name: `${i}.txt` }));
      }
      expect((await send(dana, channel, files)).files).toEqual(files);
    });

    it("answers a retry with the stored message and its files", async () => {
      const file = await upload(dana, channel);
      const body = input(channel, [file]);
      const answers = await Promise.all([
        chat.post(dana, "send-message", body),
        chat.post(dana, "send-message", body),
      ]);
      answers.push(await chat.post(dana, "send-message", body));
      const ids = answers.map((answer) => {
        expect(answer).toMatchObject({ status: 200, body: { files: [file] } });
        return answer.body.id;
      });
      expect(new Set(ids).size).toBe(1);
    });

    it("gives a file to one of two messages that name it at the same moment", async () => {
      const file = await upload(dana, channel);
      const answers = await Promise.all(
        [1, 2].map(() =>
          chat.post(dana, "send-message", input(channel, [file]))
        )
      );
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 400]);
    });
  });

  describe("removing", () => {
    it("removes one's own unsent file with its object", async () => {
      const file = await upload(dana, direct);
      const response = await request(dana, `/${file.id}`, { method: "DELETE" });
      expect(response.status).toBe(200);
      expect(await tries(dana, file.id)).toEqual([404, 404, 404]);
      await empty();
    });

    it("removes the files with the message, and a tombstone keeps none", async () => {
      const [plain, first, second] = [
        await upload(dana, channel),
        await upload(dana, channel),
        await upload(eka, channel),
      ];
      const message = await send(dana, channel, [plain]);
      const root = await send(dana, channel, [first]);
      const reply = await send(eka, channel, [second], { rootId: root.id });
      const remove = (who: string, id: string) =>
        chat.post(who, "delete-message", { id });

      expect((await remove(dana, message.id)).body).toEqual({ removed: true });
      expect((await remove(admin, root.id)).body).toEqual({ removed: false });
      for (const file of [plain, first]) {
        expect(await tries(dana, file.id)).toEqual([404, 404, 404]);
      }
      const thread = (await chat.get(eka, `get-thread?rootId=${root.id}`)).body;
      expect(thread.root).toMatchObject({ deleted: true, files: [] });
      await vi.waitFor(() =>
        expect([...storage.objects.keys()]).toEqual([key(second)])
      );
      await remove(eka, reply.id);
      await empty();
    });

    it("closes the files at once when the storage is down, and the sweep finishes", async () => {
      quiet();
      const file = await upload(dana, channel);
      const message = await send(dana, channel, [file]);
      storage.before = async () => new Response("", { status: 403 });
      expect(
        (await chat.post(dana, "delete-message", { id: message.id })).status
      ).toBe(200);
      await vi.waitFor(() =>
        expect(storage.calls.at(-1)).toBe(`DELETE ${key(file)}`)
      );
      // The refusal is on its way.
      await Bun.sleep(50);
      storage.before = async () => undefined;
      expect(await read(dana, file.id)).toBe(404);
      expect(await rows()).toMatchObject([{ conversation_id: null }]);
      await sweep();
      await empty();
    });

    it("calls the storage in no transaction", async () => {
      const open: string[] = [];
      storage.before = async (method) => {
        const held = await chat.sql`select query from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid()
            and state like 'idle in transaction%'`;
        open.push(...held.map((row) => `${method}: ${row.query}`));
      };
      const file = await upload(dana, channel);
      await request(dana, `/${file.id}`);
      const message = await send(dana, channel, [file]);
      await chat.post(dana, "delete-message", { id: message.id });
      // Deleted behind the answer: the next request must not be running yet.
      await empty();
      await request(dana, `/${(await upload(dana, channel)).id}`, {
        method: "DELETE",
      });
      await empty();
      await age(await upload(dana, channel));
      await sweep();
      await empty();
      expect(storage.calls.length).toBeGreaterThanOrEqual(7);
      expect(open).toEqual([]);
    });
  });

  describe("somebody acting as the person, and somebody left alone", () => {
    it("writes nothing for the person, and has no direct conversation", async () => {
      const acting = { cookie: await chat.signIn(dana, admin) };
      const [inChannel, inDirect, sentChannel, sentDirect] = [
        await upload(dana, channel),
        await upload(dana, direct),
        await upload(dana, channel),
        await upload(dana, direct),
      ];
      await send(dana, channel, [sentChannel]);
      await send(dana, direct, [sentDirect]);
      const code = { status: 403, body: { code: "chatImpersonation" } };
      expect(await post(acting, channel)).toMatchObject(code);
      expect(await post(acting, direct)).toEqual(NOT_FOUND);
      // Unsent, a file is for its uploader alone.
      expect(await tries(acting, inChannel.id)).toEqual([404, 404, 403]);
      expect(await tries(acting, inDirect.id)).toEqual([404, 404, 404]);
      expect(await tries(acting, sentChannel.id)).toEqual([200, 404, 404]);
      expect(await tries(acting, sentDirect.id)).toEqual([404, 404, 404]);
      expect(await rows()).toHaveLength(4);
      expect(await read(dana, inChannel.id)).toBe(200);
    });

    it("lets somebody left alone read and delete what is theirs, and no more", async () => {
      const unsent = await upload(dana, direct);
      const file = await upload(dana, direct);
      const message = await send(dana, direct, [file]);
      await ban(eka);
      const alone = { status: 403, body: { code: "chatNoOneLeft" } };
      expect(await post(dana, direct)).toMatchObject(alone);
      expect(await tries(dana, unsent.id)).toEqual([200, 404, 200]);
      expect(await read(dana, file.id)).toBe(200);
      expect(
        (await chat.post(dana, "delete-message", { id: message.id })).status
      ).toBe(200);
      await empty();
    });
  });

  describe("deletions at the same moment", () => {
    /** Messages of the person in the channel, each with these files. */
    const fill = async (messages: number, files: number) => {
      await chat.sql`with m as (
          insert into chat_messages (conversation_id, author_id, body, nonce)
          select ${channel}, ${dana}, 'x', gen_random_uuid()
          from generate_series(1, ${messages}::int) returning id)
        insert into chat_files (conversation_id, message_id, uploader_id,
          position, name, content_type, size)
        select ${channel}, m.id, ${dana}, p, 'x', 'text/plain', 1
        from m, generate_series(0, ${files - 1}::int) p`;
    };

    it("deletes a project and an account", async () => {
      for (const [messages, files] of [
        [2000, 1],
        [1, 1],
      ] as const) {
        const person = await chat.addUser("engineer");
        const fresh = await chat.addChannel(
          `G${crypto.randomUUID().slice(0, 5).toUpperCase()}`,
          [person]
        );
        [channel, dana] = [fresh.id, person];
        await fill(messages, files);
        // The project has the file, and waits for the message's author.
        await Promise.all([
          chat.sql`delete from projects where id = ${fresh.project}`,
          chat.sql`delete from users where id = ${person}`,
        ]);
        expect(
          await chat.sql`select 1 from chat_files
            where conversation_id is not null or message_id is not null`
        ).toHaveLength(0);
      }
    });

    it("deletes an account and its messages with files", async () => {
      await fill(40, 20);
      const messages = await chat.sql`select id from chat_messages
        where conversation_id = ${channel} order by id desc`;
      const [answers] = await Promise.all([
        Promise.all(
          messages.map(({ id }) => chat.post(admin, "delete-message", { id }))
        ),
        chat.sql`delete from users where id = ${dana}`,
      ]);
      expect(new Set(statuses(answers))).toEqual(new Set([200]));
      await empty();
    });
  });

  describe("the sweep", () => {
    it("clears files not sent within a day, and nothing that is alive", async () => {
      const [old, fresh, sent] = [
        await upload(dana, channel),
        await upload(dana, channel),
        await upload(dana, channel),
      ];
      await send(dana, channel, [sent]);
      await age(old, sent);
      storage.objects.set("chat-files/of-another-installation", {
        bytes: new Uint8Array(1),
        type: "",
      });
      storage.calls.length = 0;
      expect(await sweep()).toBe(1);
      // Only the object of the dead row is touched; nothing is listed.
      expect(storage.calls).toEqual([`DELETE ${key(old)}`]);
      expect(await read(dana, old.id)).toBe(404);
      expect(await read(dana, fresh.id)).toBe(200);
      expect(await read(dana, sent.id)).toBe(200);
      expect(await sweep()).toBe(0);
    });

    it("does nothing without rows, whatever the bucket holds", async () => {
      storage.objects.set(`chat-files/${MISSING}`, {
        bytes: new Uint8Array(1),
        type: "",
      });
      expect(await sweep()).toBe(0);
      expect(storage.calls).toEqual([]);
    });

    it("clears a row whose object is gone, and keeps one whose object stays", async () => {
      quiet();
      const files = [await upload(dana, channel), await upload(dana, channel)];
      const [lost, stuck] = files;
      if (!(lost && stuck)) throw new Error("no files");
      await age(lost, stuck);
      storage.before = async (_method, name) => {
        if (name === key(stuck)) return new Response("", { status: 403 });
        return new Response("<Error><Code>NoSuchKey</Code></Error>", {
          status: 404,
        });
      };
      expect(await sweep()).toBe(1);
      expect(await rows()).toMatchObject([
        { id: stuck.id, conversation_id: null },
      ]);
      storage.before = async () => undefined;
      expect(await sweep()).toBe(1);
      expect(await rows()).toHaveLength(0);
    });

    it("clears more than a page", async () => {
      await chat.sql`insert into chat_files
        (uploader_id, name, content_type, size)
        select ${dana}, 'x', 'text/plain', 1 from generate_series(1, 450)`;
      expect(await sweep()).toBe(450);
      expect(await rows()).toHaveLength(0);
    });

    it("clears what the deletion of a project and an account leaves", async () => {
      const mine = await upload(dana, channel);
      await send(dana, channel, [mine]);
      await upload(eka, channel);
      await chat.sql`delete from projects where id = ${project}`;
      expect(await read(dana, mine.id)).toBe(404);
      await sweep();
      await empty();

      const sent = await upload(dana, direct);
      await send(dana, direct, [sent]);
      // Nobody can send it any more, so it does not wait for its day.
      await upload(dana, direct);
      await chat.sql`delete from users where id = ${dana}`;
      expect(await sweep()).toBe(1);
      // The message stays for the others, with its file.
      expect(await read(eka, sent.id)).toBe(200);
      expect([...storage.objects.keys()]).toEqual([key(sent)]);
    });

    it("clears what an older version left of a deleted message, which nobody opens meanwhile", async () => {
      const [gone, kept] = [
        await upload(dana, channel),
        await upload(dana, channel),
      ];
      const message = await send(dana, channel, [gone]);
      const root = await send(dana, channel, [kept]);
      await send(eka, channel, [], { rootId: root.id });
      // What an app without files does: one row goes, the other stays.
      await chat.sql`delete from chat_messages where id = ${message.id}`;
      await chat.sql`update chat_messages set body = '', deleted_at = now()
        where id = ${root.id}`;
      for (const file of [gone, kept]) {
        expect(await tries(dana, file.id)).toEqual([404, 404, 404]);
        expect(
          await chat.post(dana, "send-message", input(channel, [file]))
        ).toMatchObject({ status: 400, body: { code: "chatFileInvalid" } });
      }
      const page = (
        await chat.get(dana, `get-messages?conversationId=${channel}`)
      ).body;
      expect(page.messages[0]).toMatchObject({ deleted: true, files: [] });
      expect(await sweep()).toBe(2);
      await empty();
    });

    it("removes a direct conversation once all its members are deleted", async () => {
      const file = await upload(dana, direct);
      await send(dana, direct, [file]);
      const unstarted = await chat.addDirect([dana, finn]);
      const exists = async (id: string) =>
        (await chat.sql`select 1 from chat_conversations where id = ${id}`)
          .length === 1;
      await chat.sql`delete from users where id = ${dana}`;
      await sweep();
      expect(await exists(direct)).toBe(true);
      expect(await exists(unstarted)).toBe(true);
      expect(await read(eka, file.id)).toBe(200);
      await chat.sql`delete from users where id = ${eka}`;
      await sweep();
      expect(await exists(direct)).toBe(false);
      expect(
        await chat.sql`select 1 from chat_messages
          where conversation_id = ${direct}`
      ).toHaveLength(0);
      expect(await exists(unstarted)).toBe(true);
      await empty();
      // The channel is no member's, and stays.
      expect(await exists(channel)).toBe(true);
    });

    it("loses nothing while conversations are started, written in and swept at once", async () => {
      const running = { on: true };
      const sweeping = (async () => {
        while (running.on) await sweep();
      })();
      const files: ChatFile[] = [];
      for (let i = 0; i < 15; i++) {
        const other = await chat.addUser("staff");
        const { body } = await chat.post(dana, "start-direct", {
          userIds: [other],
        });
        const file = await upload(dana, body.id);
        // Old enough to go unless the send is first.
        await age(file);
        const answer = await chat.post(
          dana,
          "send-message",
          input(body.id, [file])
        );
        if (answer.status === 200) files.push(file);
        else expect(answer.body.code).toBe("chatFileInvalid");
      }
      running.on = false;
      await sweeping;
      await sweep();
      for (const file of files) expect(await read(dana, file.id)).toBe(200);
      expect(await rows()).toHaveLength(files.length);
      expect(storage.objects.size).toBe(files.length);
    });

    it("leaves a file to the send that holds it, and the send refuses one the sweep took", async () => {
      const [held, taken] = [
        await upload(dana, channel),
        await upload(dana, channel),
      ];
      await age(held);
      await chat.sql.begin(async (tx) => {
        await tx`select 1 from chat_files where id = ${held.id} for update`;
        expect(await sweep()).toBe(0);
      });
      await send(dana, channel, [held]);
      await age(taken);
      let sending: ReturnType<typeof chat.post> | undefined;
      await chat.sql.begin(async (tx) => {
        await tx`update chat_files set conversation_id = null
          where id = ${taken.id}`;
        sending = chat.post(dana, "send-message", input(channel, [taken]));
        await vi.waitFor(async () =>
          expect(
            await chat.sql`select 1 from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`
          ).toHaveLength(1)
        );
      });
      expect(await sending).toMatchObject({
        status: 400,
        body: { code: "chatFileInvalid" },
      });
    });
  });
});
