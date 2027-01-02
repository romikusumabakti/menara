import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { ChatEvent, ChatMessage, ChatNotice } from "@/lib/chat/types";
import { mentionLink } from "@/lib/mentions";
import {
  type ChatScratch,
  chatScratchEnabled,
  createChatScratch,
} from "@/tests/support/chat-scratch";

// Team chat for agents (the Assistant and MCP clients) on a real Postgres
// (tests/support/chat-scratch.ts): what a message they send leaves behind, and
// what each action reads, finds and refuses. Valkey is faked: what would be
// announced is kept here.
//
//   CHAT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/chat-agents-scratch.test.ts

const fake = vi.hoisted(() => ({
  events: [] as { userId: string; event: ChatEvent }[],
  bell: [] as string[],
  queued: [] as { userId: string; messageId: string }[],
}));
vi.mock("@/lib/chat/bus", async (original) => ({
  ...(await original<typeof import("@/lib/chat/bus")>()),
  publishChatEvent: async (userIds: string[], event: ChatEvent) => {
    for (const userId of userIds) fake.events.push({ userId, event });
  },
  publishBellChange: async (userIds: string[]) => {
    fake.bell.push(...userIds);
  },
}));
vi.mock("@/lib/queue", async (original) => ({
  ...(await original<typeof import("@/lib/queue")>()),
  enqueueAll: async (
    _name: string,
    jobs: { data: { userId: string; messageId: string } }[]
  ) => {
    for (const job of jobs) fake.queued.push(job.data);
  },
}));

const ASSISTANT = { channel: "assistant" } as const;

describe.skipIf(!chatScratchEnabled)("team chat for agents", () => {
  let chat: ChatScratch;
  let core: typeof import("@/server/services/chat");
  let scopeOf: typeof import("@/lib/access-scope").accessScopeForUser;
  let dana: string;
  let eka: string;
  let finn: string;
  let channel: string;
  let direct: string;
  let keys = 0;

  beforeAll(async () => {
    chat = await createChatScratch();
    core = await import("@/server/services/chat");
    scopeOf = (await import("@/lib/access-scope")).accessScopeForUser;
  }, 120_000);
  afterAll(() => chat?.drop());
  beforeEach(async () => {
    keys += 1;
    dana = await chat.addUser("engineer", `Dana ${keys}`);
    eka = await chat.addUser("engineer", `Eka ${keys}`);
    finn = await chat.addUser("observer", `Finn ${keys}`);
    ({ id: channel } = await chat.addChannel(`KEY${keys}`, [dana, eka, finn]));
    direct = await chat.addDirect([dana, eka]);
    fake.events.length = 0;
    fake.bell.length = 0;
    fake.queued.length = 0;
  });

  const ok = async (user: string, path: string, body: object) => {
    const answer = await chat.post(user, path, body);
    expect(answer.status, `${path} ${JSON.stringify(answer.body)}`).toBe(200);
    return answer.body;
  };
  /** As the person, in the browser. */
  const send = (
    user: string,
    body = "Hello",
    rootId?: string
  ): Promise<ChatMessage> =>
    ok(user, "send-message", {
      conversationId: channel,
      body,
      rootId,
      nonce: crypto.randomUUID(),
    });
  const followOf = async (root: string, user: string) =>
    (
      await chat.sql`select last_read_id from chat_thread_follows
        where root_id = ${root} and user_id = ${user}`
    )[0];
  const threadOf = async (user: string, root: string) =>
    (await chat.get(user, "list-threads")).body.threads.find(
      (t: { root: ChatMessage }) => t.root.id === root
    );
  const eventsOf = (user: string) =>
    fake.events.filter((e) => e.userId === user).map((e) => e.event);

  describe("a message sent through one", () => {
    const agentSend = async (
      user: string,
      body = "Sent for me",
      rootId?: string,
      via: NonNullable<ChatMessage["via"]> = ASSISTANT
    ) =>
      core.sendMessageFor(
        await scopeOf(user),
        {
          conversationId: channel,
          body,
          rootId,
          nonce: crypto.randomUUID(),
        },
        via
      );

    it("says so to everybody, until it is deleted", async () => {
      const own = await send(dana);
      const sent = await agentSend(dana);
      const app = await agentSend(dana, "Again", undefined, {
        channel: "mcp",
        client: "Editor",
      });
      const page = (
        await chat.get(eka, `get-messages?conversationId=${channel}`)
      ).body.messages as ChatMessage[];
      expect(page.map((m) => [m.id, m.author?.id, m.via])).toEqual([
        [own.id, dana, null],
        [sent.id, dana, { channel: "assistant" }],
        [app.id, dana, { channel: "mcp", client: "Editor" }],
      ]);
      await ok(eka, "send-message", {
        conversationId: channel,
        body: "Reply",
        rootId: sent.id,
        nonce: crypto.randomUUID(),
      });
      await ok(dana, "delete-message", { id: sent.id });
      const { body } = await chat.get(eka, `get-message?id=${sent.id}`);
      expect([body.deleted, body.via]).toEqual([true, null]);
    });

    it("is not claimed by the browser's route", async () => {
      const message = await ok(dana, "send-message", {
        conversationId: channel,
        body: "Mine",
        nonce: crypto.randomUUID(),
        via: { channel: "assistant" },
      });
      expect(message.via).toBeNull();
    });

    it("leaves the thread's marker, its number and the bell row alone", async () => {
      const root = await send(dana);
      await send(eka, "First", root.id);
      const before = await followOf(root.id, dana);
      expect((await threadOf(dana, root.id)).unread).toBe(1);
      await vi.waitFor(async () =>
        expect(
          await chat.sql`select 1 from chat_notices where user_id = ${dana}`
        ).toHaveLength(1)
      );
      await agentSend(dana, "For me", root.id);
      await vi.waitFor(() => expect(eventsOf(eka)).not.toHaveLength(0));
      await Bun.sleep(100);
      expect(await followOf(root.id, dana)).toEqual(before);
      expect((await threadOf(dana, root.id)).unread).toBe(1);
      expect(
        await chat.sql`select 1 from chat_notices where user_id = ${dana}`
      ).toHaveLength(1);
      // The same reply by the person reads the thread, as before.
      await send(dana, "Mine", root.id);
      expect((await threadOf(dana, root.id)).unread).toBe(0);
    });

    it("in the channel leaves its marker and number alone", async () => {
      await send(eka, `Look ${mentionLink(dana, `Dana ${keys}`)}`);
      const summary = async () =>
        (await chat.get(dana, "list-conversations")).body.find(
          (c: { id: string }) => c.id === channel
        );
      const before = await summary();
      expect([before.unread, before.count]).toEqual([true, 1]);
      await agentSend(dana);
      const after = await summary();
      expect([after.unread, after.count, after.lastReadId]).toEqual([
        true,
        1,
        null,
      ]);
    });

    it("makes the person follow, with the replies they have not seen unread", async () => {
      const root = await send(eka);
      await send(finn, "One", root.id);
      await send(eka, "Two", root.id);
      expect(await followOf(root.id, dana)).toBeUndefined();
      await agentSend(dana, "For me", root.id);
      expect((await followOf(root.id, dana))?.last_read_id).toBe(root.id);
      expect((await threadOf(dana, root.id)).unread).toBe(2);
    });

    it("in an old thread starts at the last 7 days, and stays there", async () => {
      const root = await chat.addMessage(channel, {
        author: eka,
        hoursAgo: 24 * 30,
      });
      await chat.addMessage(channel, {
        author: finn,
        root,
        hoursAgo: 24 * 20,
      });
      const late = await chat.addMessage(channel, {
        author: finn,
        root,
        hoursAgo: 24 * 6,
      });
      await agentSend(dana, "For me", root);
      const marker = (await followOf(root, dana))?.last_read_id as string;
      expect(marker).not.toBeNull();
      expect(marker < late).toBe(true);
      expect((await threadOf(dana, root)).unread).toBe(1);
    });

    it("rings whom it mentions, and the author's own tabs hear it", async () => {
      const sent = await agentSend(
        dana,
        `Look ${mentionLink(eka, `Eka ${keys}`)}`
      );
      await vi.waitFor(() => {
        expect(fake.bell).toContain(eka);
        for (const user of [dana, eka, finn]) {
          expect(eventsOf(user)).toMatchObject([
            { messageId: sent.id, change: "created" },
          ]);
        }
      });
      const rows = (
        await chat.app.request("/api/notifications/list-notifications", {
          headers: { cookie: await chat.signIn(eka) },
        })
      ).json() as Promise<ChatNotice[]>;
      expect((await rows).map((row) => row.messageId)).toEqual([sent.id]);
    });

    it("is refused in a direct conversation, for its members too", async () => {
      await expect(
        core.sendMessageFor(
          await scopeOf(dana),
          {
            conversationId: direct,
            body: "Hi",
            nonce: crypto.randomUUID(),
          },
          ASSISTANT
        )
      ).rejects.toMatchObject({ status: 404 });
      expect(
        await chat.sql`select 1 from chat_messages
          where conversation_id = ${direct}`
      ).toHaveLength(0);
    });
  });
});
