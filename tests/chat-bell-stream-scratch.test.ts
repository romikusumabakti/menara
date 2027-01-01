import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { ChatMessage, ChatNotice } from "@/lib/chat/types";
import { mentionLink } from "@/lib/mentions";
import {
  type ChatScratch,
  chatScratchEnabled,
  createChatScratch,
} from "@/tests/support/chat-scratch";

// The live stream of a person, open twice: in their own session and in that of
// an administrator acting as them. Nothing of a direct conversation may reach
// the second one, not even an empty frame at the moment of a message. Through
// the routes, a real Postgres and the real bus on Valkey.
//
//   CHAT_SCRATCH_DB=1 CHAT_SCRATCH_VALKEY=1 REDIS_URL=redis://127.0.0.1:16379/12 \
//     env -u SECRETS_KEY bun --bun vitest run tests/chat-bell-stream-scratch.test.ts

const enabled = chatScratchEnabled && process.env.CHAT_SCRATCH_VALKEY === "1";

describe.skipIf(!enabled)("the stream of somebody acted for", () => {
  let chat: ChatScratch;
  let dana: string;
  let eka: string;
  let channel: string;
  let direct: string;
  let cookie: string;
  const own: string[] = [];
  const acting: string[] = [];
  const closing = new AbortController();

  const listen = async (who: string, frames: string[]) => {
    const response = await chat.app.request("/api/notifications/stream", {
      headers: { cookie: who },
      signal: closing.signal,
    });
    const body = response.body as unknown as AsyncIterable<Uint8Array>;
    const decoder = new TextDecoder();
    void (async () => {
      for await (const chunk of body) {
        for (const [, name] of decoder
          .decode(chunk)
          .matchAll(/^event: (\w+)$/gm)) {
          frames.push(name as string);
        }
      }
    })().catch(() => {});
  };

  beforeAll(async () => {
    chat = await createChatScratch();
    [dana, eka] = await Promise.all([
      chat.addUser("engineer", "Dana"),
      chat.addUser("engineer", "Eka"),
    ]);
    const admin = await chat.addUser("admin");
    ({ id: channel } = await chat.addChannel("ACME", [dana, eka]));
    direct = await chat.addDirect([dana, eka]);
    cookie = await chat.signIn(eka);
    await listen(cookie, own);
    await listen(await chat.signIn(eka, admin), acting);
    await Bun.sleep(500);
  }, 120_000);
  afterAll(async () => {
    closing.abort();
    await chat?.drop();
  });
  beforeEach(async () => {
    await chat.sql`delete from chat_messages`;
    await chat.sql`delete from chat_read_positions`;
    await chat.sql`delete from notifications`;
    await quiet();
  });

  /** Until nothing comes any more; then the frames start anew. */
  const quiet = async () => {
    let seen = -1;
    while (seen !== own.length + acting.length) {
      seen = own.length + acting.length;
      await Bun.sleep(250);
    }
    own.length = 0;
    acting.length = 0;
  };
  const ok = async (user: string, path: string, body: object) => {
    const answer = await chat.post(user, path, body);
    expect(answer.status, `${path} ${JSON.stringify(answer.body)}`).toBe(200);
    return answer.body;
  };
  const send = async (
    conversationId: string,
    {
      user = dana,
      body = "Hello",
      rootId,
    }: Partial<Record<"user" | "body" | "rootId", string>> = {}
  ): Promise<ChatMessage> => {
    const before = own.length;
    const message = await ok(user, "send-message", {
      conversationId,
      rootId,
      body,
      nonce: crypto.randomUUID(),
    });
    if (user !== eka) {
      await vi.waitFor(() =>
        expect(own.slice(before)).toContain("notification")
      );
    }
    return message;
  };
  const mention = () =>
    send(channel, { body: `Look ${mentionLink(eka, "Eka")}` });
  const bell = async (path: string, body?: object) => {
    const response = await chat.app.request(`/api/notifications/${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        cookie,
        "Content-Type": "application/json",
        origin: "http://localhost:3000",
      },
      body: body && JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  const clearAll = () => bell("mark-all-notifications-read", {});
  const rowId = async (conversationId: string) => {
    const rows: ChatNotice[] = await bell("list-notifications");
    return rows.find((row) => row.conversation?.id === conversationId)?.id;
  };

  /** What both streams got of the bell for one act. */
  const during = async (act: () => Promise<unknown>) => {
    await quiet();
    await act();
    await vi.waitFor(() => expect(own).toContain("notification"));
    await Bun.sleep(300);
    return acting.slice();
  };

  const inDirect: [string, () => Promise<() => Promise<unknown>>][] = [
    ["a message", async () => () => send(direct)],
    [
      "a reply in a thread",
      async () => {
        const root = await send(direct);
        return () => send(direct, { rootId: root.id });
      },
    ],
    [
      "reading",
      async () => {
        const { id } = await send(direct);
        return () =>
          ok(eka, "mark-read", { conversationId: direct, messageId: id });
      },
    ],
    [
      "reading a thread",
      async () => {
        const root = await send(direct);
        const { id } = await send(direct, { rootId: root.id });
        return () =>
          ok(eka, "mark-thread-read", { rootId: root.id, messageId: id });
      },
    ],
    [
      "answering a thread",
      async () => {
        const root = await send(direct);
        await send(direct, { rootId: root.id });
        return () => send(direct, { user: eka, rootId: root.id });
      },
    ],
    [
      "muting",
      async () => {
        await send(direct);
        return () =>
          ok(eka, "set-muted", { conversationId: direct, muted: true });
      },
    ],
    [
      "clearing its row",
      async () => {
        await send(direct);
        const id = await rowId(direct);
        return () => bell("mark-notification-read", { id });
      },
    ],
    [
      "clearing all, when there is nothing else",
      async () => {
        await send(direct);
        return clearAll;
      },
    ],
    [
      "deleting",
      async () => {
        const { id } = await send(direct);
        return () => ok(dana, "delete-message", { id });
      },
    ],
  ];
  it.each(inDirect)(
    "hears nothing of a direct conversation: %s",
    async (_name, prepare) => {
      expect(await during(await prepare())).toEqual([]);
    }
  );

  const inChannel: [string, () => Promise<() => Promise<unknown>>][] = [
    ["a mention", async () => mention],
    [
      "reading",
      async () => {
        const { id } = await mention();
        return () =>
          ok(eka, "mark-read", { conversationId: channel, messageId: id });
      },
    ],
    [
      "muting",
      async () => () =>
        ok(eka, "set-muted", { conversationId: channel, muted: true }),
    ],
    [
      "clearing all, a direct row among them",
      async () => {
        await mention();
        await send(direct);
        return clearAll;
      },
    ],
    [
      "deleting",
      async () => {
        const { id } = await mention();
        return () => ok(dana, "delete-message", { id });
      },
    ],
  ];
  it.each(inChannel)("hears of a channel: %s", async (_name, prepare) => {
    expect(await during(await prepare())).toContain("notification");
  });
});
