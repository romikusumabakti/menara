import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { AccessScope } from "@/lib/access-scope";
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
  /** The quotas that are used up, by the beginning of their name. */
  full: null as string | null,
  /** Whether messages cannot be read as people see them. */
  unreadable: false,
}));
vi.mock("@/lib/chat/store", async (original) => {
  const real = await original<typeof import("@/lib/chat/store")>();
  return {
    ...real,
    toChatMessages: (...args: Parameters<typeof real.toChatMessages>) => {
      if (fake.unreadable) throw new Error("the database went away");
      return real.toChatMessages(...args);
    },
  };
});
vi.mock("@/lib/rate-limit", async (original) => ({
  ...(await original<typeof import("@/lib/rate-limit")>()),
  consumeMinuteQuota: async (name: string) =>
    fake.full !== null && name.startsWith(fake.full)
      ? { ok: false, retryAfterSeconds: 7 }
      : { ok: true },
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
const CHATS = "/chat?c=";
const SECRET = "password: hunter2secret";
const HIDDEN = "[disembunyikan: berisi kredensial]";

/** What a call of a tool answers, whichever adapter ran it. */
type Called = {
  ok: boolean;
  // biome-ignore lint/suspicious/noExplicitAny: assertions read the data as is.
  data: any;
  code: string | null;
  /** All the agent is told of a refusal. */
  text: string;
  meta?: { chatProjects?: string[] };
};
const ADAPTERS = ["assistant", "mcp"] as const;
type Adapter = (typeof ADAPTERS)[number];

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
    fake.full = null;
    fake.unreadable = false;
  });

  /** One call through the real adapter, as the person has access right now. */
  const call = async (
    adapter: Adapter,
    user: string,
    tool: string,
    input: object = {},
    scope?: AccessScope
  ): Promise<Called> => {
    const { buildAssistantViewer } = await import("@/lib/assistant/viewer");
    const viewer = buildAssistantViewer(scope ?? (await scopeOf(user)));
    if (adapter === "assistant") {
      const { createAutoToolContext } = await import(
        "@/lib/assistant/auto-context"
      );
      const { assistantActions, callAssistantAction } = await import(
        "@/lib/assistant/action-tools"
      );
      const action = assistantActions(viewer.scope, "auto").find(
        ({ name }) => name === tool
      );
      if (!action) throw new Error(`${tool} is not offered`);
      const context = await createAutoToolContext(viewer, { timeZone: "UTC" });
      const result = await callAssistantAction(
        { ...context, conversationId: crypto.randomUUID() },
        action,
        input
      );
      return result.ok
        ? { ...result, data: result.data, code: null, text: "" }
        : {
            ...result,
            data: null,
            text: result.error,
            code: result.code ?? null,
          };
    }
    const { registerActionTools } = await import("@/lib/mcp/action-tools");
    type Handler = (
      input: unknown,
      ctx: unknown
    ) => Promise<{
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content: { text: string }[];
    }>;
    const handlers = new Map<string, Handler>();
    registerActionTools(
      {
        registerTool: (name: string, _config: unknown, handler: Handler) =>
          handlers.set(name, handler),
      } as never,
      {
        viewer,
        clientId: "https://agent.example.com/client.json",
        clientName: "Editor",
        scopes: new Set(),
        tokenScopes: new Set(),
      }
    );
    const handler = handlers.get(tool);
    if (!handler) throw new Error(`${tool} is not offered`);
    const result = await handler(input, {
      mcpReq: { signal: new AbortController().signal },
    });
    const text = result.content.map((part) => part.text).join("");
    return result.isError
      ? { ok: false, data: null, code: text.split(":")[0] ?? null, text }
      : { ok: true, data: JSON.parse(text), code: null, text: "" };
  };
  /** A call that must work, through the Assistant, with what it reports. */
  const agent = async (user: string, tool: string, input: object = {}) => {
    const result = await call("assistant", user, tool, input);
    expect(result.ok, `${tool}: ${result.text}`).toBe(true);
    return result;
  };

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
      core.sendThroughAgentFor(
        await scopeOf(user),
        {
          conversationId: channel,
          body,
          rootId,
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

    it("makes the person follow from there, with nothing more unread", async () => {
      const root = await send(eka);
      await send(finn, "One", root.id);
      const last = await send(eka, "Two", root.id);
      expect(await followOf(root.id, dana)).toBeUndefined();
      await agentSend(dana, "For me", root.id);
      expect((await followOf(root.id, dana))?.last_read_id).toBe(last.id);
      expect((await threadOf(dana, root.id)).unread).toBe(0);
      await send(finn, "Three", root.id);
      await agentSend(dana, "For me again", root.id);
      expect((await followOf(root.id, dana))?.last_read_id).toBe(last.id);
      expect((await threadOf(dana, root.id)).unread).toBe(1);
    });

    it("as the first reply starts at the thread's first message", async () => {
      const root = await send(eka);
      await agentSend(dana, "For me", root.id);
      expect((await followOf(root.id, dana))?.last_read_id).toBe(root.id);
      expect((await threadOf(dana, root.id)).unread).toBe(0);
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
        core.sendThroughAgentFor(
          await scopeOf(dana),
          {
            conversationId: direct,
            body: "Hi",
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

  describe("the tools", () => {
    const MISSING = "01900000-0000-7000-8000-00000000dead";

    it.each(ADAPTERS)("show every role its own channels (%s)", async (via) => {
      const { ORG_ROLES } = await import("@/lib/permissions");
      const general = await chat.generalId();
      const other = await chat.addChannel(`OTH${keys}`);
      for (const role of ORG_ROLES) {
        const user = await chat.addUser(role, `${role} ${via} ${keys}`);
        await chat.sql`insert into project_members (project_id, user_id)
          select project_id, ${user} from chat_conversations
          where id = ${channel}`;
        await chat.addMessage(await chat.addDirect([user, dana]), {
          author: dana,
        });
        const open = (await chat.get(user, "list-conversations")).body as {
          id: string;
          kind: string;
        }[];
        expect(open.some((c) => c.kind === "direct")).toBe(true);
        const { data } = await call(via, user, "list_chat_channels");
        const ids = data.channels.map((c: { id: string }) => c.id);
        expect(ids, role).toEqual(
          open.filter((c) => c.kind !== "direct").map((c) => c.id)
        );
        // Staff have General alone; those who see everything, the other too.
        expect(ids.includes(channel), role).toBe(role !== "staff");
        expect(ids.includes(other.id), role).toBe(
          ["admin", "infra", "observer"].includes(role)
        );

        for (const id of [general, channel, other.id]) {
          const isOpen = ids.includes(id);
          const answers = await Promise.all([
            call(via, user, "read_chat_channel", { conversationId: id }),
            call(via, user, "send_chat_message", {
              conversationId: id,
              text: `By ${role}`,
            }),
            call(via, user, "search_chat", {
              query: `By ${role}`,
              conversationId: id,
            }),
          ]);
          expect(
            answers.map((a) => a.code),
            `${role} ${id}`
          ).toEqual(answers.map(() => (isOpen ? null : "notFound")));
          const sent = answers[1]?.data?.id;
          const thread = await call(via, user, "read_chat_thread", {
            rootId: sent ?? MISSING,
          });
          expect(thread.ok).toBe(isOpen);
        }
      }
    });

    it.each(ADAPTERS)("know no direct conversation (%s)", async (via) => {
      const root = await chat.addMessage(direct, {
        author: eka,
        body: "Zebra",
      });
      const reply = await chat.addMessage(direct, {
        author: dana,
        root,
        body: "Zebra too",
      });
      const inChannel = await chat.addMessage(channel, {
        author: eka,
        body: "Zebra here",
      });
      const calls: [string, object][] = [
        ["read_chat_channel", { conversationId: direct }],
        ["read_chat_channel", { conversationId: direct, messageId: root }],
        // Of a channel that is open, a message that is not.
        ["read_chat_channel", { conversationId: channel, messageId: root }],
        ["read_chat_channel", { conversationId: channel, messageId: reply }],
        ["read_chat_thread", { rootId: root }],
        ["read_chat_thread", { rootId: reply }],
        ["search_chat", { query: "Zebra", conversationId: direct }],
        ["send_chat_message", { conversationId: direct, text: "Hi" }],
        [
          "send_chat_message",
          { conversationId: direct, rootId: root, text: "Hi" },
        ],
        [
          "send_chat_message",
          { conversationId: channel, rootId: root, text: "Hi" },
        ],
      ];
      for (const [tool, input] of calls) {
        const answer = await call(via, dana, tool, input);
        const missing = await call(
          via,
          dana,
          tool,
          Object.fromEntries(
            Object.entries(input).map(([key, value]) => [
              key,
              [direct, root, reply].includes(value) ? MISSING : value,
            ])
          )
        );
        expect(answer.code, tool).toBe("notFound");
        // Nor does the answer say which of the two it is.
        expect({ ...answer, meta: null }).toEqual({ ...missing, meta: null });
      }
      const found = await call(via, dana, "search_chat", { query: "Zebra" });
      expect(found.data.messages.map((m: { id: string }) => m.id)).toEqual([
        inChannel,
      ]);
      // A place in the order may be anybody's: it tells nothing of itself.
      const page = await call(via, dana, "read_chat_channel", {
        conversationId: channel,
        after: root,
      });
      expect(page.data.messages.map((m: { id: string }) => m.id)).toEqual([
        inChannel,
      ]);
      expect(
        await chat.sql`select 1 from chat_messages
          where conversation_id in (${direct}, ${channel}) and via is not null`
      ).toHaveLength(0);
    });

    it("ask anew what the person may open", async () => {
      const before = await scopeOf(dana);
      await chat.sql`delete from project_members where user_id = ${dana}`;
      for (const via of ADAPTERS) {
        const read = (tool: string, input: object) =>
          call(via, dana, tool, input, before);
        const input = { conversationId: channel };
        expect((await read("read_chat_channel", input)).code).toBe("notFound");
        expect(
          (await read("send_chat_message", { ...input, text: "Hi" })).code
        ).toBe("notFound");
        const { data } = await read("list_chat_channels", {});
        expect(data.channels).toHaveLength(1);
      }
      await chat.sql`update users set banned = true where id = ${dana}`;
      for (const tool of ["list_chat_channels", "search_chat"]) {
        const answer = await call(
          "assistant",
          dana,
          tool,
          { query: "Hello" },
          before
        );
        expect(answer.code).toBe("forbidden");
      }
    });

    it("do nothing for an administrator acting as the person", async () => {
      const scope = { ...(await scopeOf(dana)), isActingAs: true };
      for (const [tool, input] of [
        ["list_chat_channels", {}],
        ["read_chat_channel", { conversationId: channel }],
        ["search_chat", { query: "Hello" }],
        ["send_chat_message", { conversationId: channel, text: "Hi" }],
      ] as const) {
        const answer = await call("assistant", dana, tool, input, scope);
        expect(answer.code, tool).toBe("chatImpersonation");
      }
    });

    it("show messages as data: names, times with zone, ids and links", async () => {
      const root = await send(
        eka,
        `**Look** ${mentionLink(dana, `Dana ${keys}`)}\n${SECRET}\nEnd`
      );
      const reply = await send(finn, "Reply", root.id);
      await ok(dana, "add-reaction", { id: root.id, emoji: "👍" });
      const sent = await call("mcp", dana, "send_chat_message", {
        conversationId: channel,
        text: "  Done  ",
      });
      const { data, meta } = await agent(dana, "read_chat_channel", {
        conversationId: channel,
      });
      const key = `KEY${keys}`;
      const base = `http://localhost:3000${CHATS}${channel}`;
      expect(data.channel).toEqual({
        id: channel,
        name: `Project ${key}`,
        project: key,
        url: base,
      });
      expect(data.messages).toEqual([
        {
          id: root.id,
          author: `Eka ${keys}`,
          at: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:]{8}Z$/),
          text: `**Look** @Dana ${keys}\n${HIDDEN}\nEnd`,
          replies: 1,
          url: `${base}&m=${root.id}`,
        },
        {
          id: sent.data.id,
          author: `Dana ${keys}`,
          at: expect.any(String),
          via: "Editor",
          text: "Done",
          url: `${base}&m=${sent.data.id}`,
        },
      ]);
      expect([data.hasOlder, data.hasNewer]).toEqual([false, false]);
      const thread = await agent(dana, "read_chat_thread", {
        rootId: root.id,
      });
      expect(thread.data.root.id).toBe(root.id);
      expect(thread.data.messages).toMatchObject([
        {
          id: reply.id,
          threadRootId: root.id,
          url: `${base}&t=${root.id}&m=${reply.id}`,
        },
      ]);
      const everything = JSON.stringify([data, thread.data]);
      for (const hidden of [dana, eka, finn, "example.com", "hunter2"]) {
        expect(everything).not.toContain(hidden);
      }
      expect(meta?.chatProjects).toHaveLength(1);
    });

    it("show files by name and type, and the messages of Menara in English", async () => {
      const file = crypto.randomUUID();
      const message = await chat.addMessage(channel, { author: eka, body: "" });
      await chat.sql`insert into chat_files
        (id, conversation_id, message_id, uploader_id, name, content_type,
          size, position)
        values (${file}, ${channel}, ${message}, ${eka}, 'plan.pdf',
          'application/pdf', 3, 0)`;
      const run = crypto.randomUUID();
      await chat.sql`insert into chat_messages
        (conversation_id, body, nonce, deployment_id, system)
        values (${channel}, 'Dev 1', ${crypto.randomUUID()},
          ${crypto.randomUUID()}, ${chat.sql.json({
            type: "deploy",
            result: "failed",
            rollback: false,
            environment: "Dev 1",
            component: "acme-web",
            version: "v1.2.3",
            startedBy: { userId: eka, name: null },
            runId: run,
          })})`;
      const { data } = await agent(dana, "read_chat_channel", {
        conversationId: channel,
      });
      expect(data.messages[0].files).toEqual([
        { name: "plan.pdf", type: "application/pdf" },
      ]);
      expect(JSON.stringify(data)).not.toContain(file);
      expect(data.messages[1]).toMatchObject({ byMenara: true });
      expect(data.messages[1].author).toBeUndefined();
      expect(data.messages[1].text).toContain("Dev 1 · acme-web · v1.2.3");
      expect(data.messages[1].text).toContain(`Eka ${keys}`);
    });

    it("cut a long text and tell how to read all of it", async () => {
      const long = `${"a".repeat(1999)}😀${"b".repeat(5000)}`;
      const message = await send(eka, long);
      const reply = await send(eka, long, message.id);
      const { data } = await agent(dana, "read_chat_channel", {
        conversationId: channel,
      });
      expect(data.messages[0]).toMatchObject({
        text: `${"a".repeat(1999)}…`,
        cut: true,
        length: long.length,
      });
      for (const { id } of [message, reply]) {
        const whole = await agent(dana, "read_chat_channel", {
          conversationId: channel,
          messageId: id,
        });
        expect(whole.data.messages).toHaveLength(1);
        expect(whole.data.messages[0].text).toBe(long);
        expect(whole.data.messages[0].cut).toBeUndefined();
      }
    });

    it("go through a channel page by page", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        ids.push(
          await chat.addMessage(channel, { author: eka, hoursAgo: 5 - i })
        );
      }
      const page = async (rest: object) => {
        const { data } = await agent(dana, "read_chat_channel", {
          conversationId: channel,
          limit: 2,
          ...rest,
        });
        return [
          data.messages.map((m: { id: string }) => ids.indexOf(m.id)),
          data.hasOlder,
          data.hasNewer,
        ];
      };
      expect(await page({})).toEqual([[3, 4], true, false]);
      expect(await page({ before: ids[3] })).toEqual([[1, 2], true, true]);
      expect(await page({ after: ids[0] })).toEqual([[1, 2], true, true]);
      expect(await page({ around: ids[2] })).toEqual([[2, 3], true, true]);
      const both = await call("mcp", dana, "read_chat_channel", {
        conversationId: channel,
        before: ids[1],
        after: ids[0],
      });
      expect(both.code).toBe("invalidInput");
    });

    it("show a deleted message as one, without its text", async () => {
      const root = await send(eka, "Gone");
      await send(finn, "Reply", root.id);
      await ok(eka, "delete-message", { id: root.id });
      const { data } = await agent(dana, "read_chat_channel", {
        conversationId: channel,
      });
      expect(data.messages[0]).toMatchObject({ deleted: true, replies: 1 });
      expect(data.messages[0].text).toBeUndefined();
    });

    it("leave what the person has read alone", async () => {
      const root = await send(dana);
      await send(eka, "Reply", root.id);
      await send(eka, `Look ${mentionLink(dana, `Dana ${keys}`)}`);
      const unread = async () => {
        const { body } = await chat.get(dana, "list-conversations");
        return body.map((c: { unread: boolean; count: number }) => [
          c.unread,
          c.count,
        ]);
      };
      const before = await unread();
      const follow = await followOf(root.id, dana);
      const input = { conversationId: channel };
      await agent(dana, "list_chat_channels");
      await agent(dana, "read_chat_channel", input);
      await agent(dana, "read_chat_thread", { rootId: root.id });
      await agent(dana, "search_chat", { query: "Reply" });
      await agent(dana, "send_chat_message", { ...input, text: "Hi" });
      await agent(dana, "send_chat_message", {
        ...input,
        rootId: root.id,
        text: "Hi",
      });
      expect(await unread()).toEqual(before);
      expect(await followOf(root.id, dana)).toEqual(follow);
      const { data } = await agent(dana, "list_chat_channels");
      expect(
        data.channels.find((c: { id: string }) => c.id === channel)
      ).toMatchObject({ unread: true, unreadForMe: 2 });
    });

    it("tell of a hit which agent sent it and when it was edited", async () => {
      const text = `Ledger ${keys}`;
      const plain = await send(eka, text);
      const sent: string[] = [];
      for (const adapter of ADAPTERS) {
        const { data } = await call(adapter, dana, "send_chat_message", {
          conversationId: channel,
          text,
        });
        sent.push(data.id);
      }
      await ok(dana, "edit-message", { id: sent[0], body: `${text} again` });
      const { data } = await agent(dana, "search_chat", { query: text });
      expect(data.messages).toMatchObject([
        { id: sent[1], via: "Editor" },
        { id: sent[0], via: "Assistant", editedAt: expect.any(String) },
        { id: plain.id },
      ]);
      expect(data.messages[1].editedAt).toMatch(/^\d{4}-\d\d-\d\dT[\d:]{8}Z$/);
      expect(data.messages[0]).not.toHaveProperty("editedAt");
      expect(data.messages[2]).not.toHaveProperty("via");
      const { body } = await chat.get(
        dana,
        `search?q=${encodeURIComponent(text)}`
      );
      expect(body.items.map((hit: { via: unknown }) => hit.via)).toEqual([
        { channel: "mcp", client: "Editor" },
        { channel: "assistant" },
        null,
      ]);
    });

    it("search by words, channel and person", async () => {
      const ekas = await send(eka, `Invoice ready\n${SECRET} invoice`);
      await send(eka, `Paid\n${SECRET} invoice`);
      const danas = await send(dana, "The invoice");
      const reply = await send(eka, "My invoice", danas.id);
      const ids = async (rest: object) =>
        (await agent(dana, "search_chat", { query: "invoice", ...rest })).data
          .messages;
      const all = await ids({ conversationId: channel });
      expect(all).toMatchObject([
        { id: reply.id, threadRootId: danas.id, author: `Eka ${keys}` },
        { id: danas.id, channel: { id: channel, project: `KEY${keys}` } },
        { id: ekas.id, text: `Invoice ready ${HIDDEN}` },
      ]);
      const by = async (author: string) =>
        (await ids({ conversationId: channel, author })).map(
          (m: { id: string }) => m.id
        );
      expect(await by("me")).toEqual([danas.id]);
      expect(await by(`eka ${keys}`)).toEqual([reply.id, ekas.id]);
      const unknown = await call("assistant", dana, "search_chat", {
        query: "invoice",
        author: "Nobody",
      });
      expect(unknown.code).toBe("toolRefused");
      for (const name of ["Dana", "Eka", "Finn"]) {
        expect(unknown.text).not.toContain(name);
      }
      const short = await call("mcp", dana, "search_chat", { query: "a" });
      expect(short.code).toBe("chatSearchTooShort");
    });

    it("find nothing by what is hidden", async () => {
      const look = async (query: string) =>
        (await agent(dana, "search_chat", { query, conversationId: channel }))
          .data;
      const none = { messages: [], next: null, newestOnly: false };
      const message = await send(
        eka,
        `Ready ${mentionLink(finn, `Finn ${keys}`)}\n${SECRET}\nfor today`
      );
      for (const guess of ["hunter2", "password", "ready hunter2"]) {
        expect(await look(guess), guess).toEqual(none);
      }
      // Nor by the words that stand in its place, which are in every one.
      await send(eka, `Look\n${SECRET}-disembunyikan`);
      expect(await look("disembunyikan")).toEqual(none);
      expect((await look("se")).messages).toEqual([]);
      for (const word of ["READY", "today", `@finn ${keys}`]) {
        expect((await look(word)).messages, word).toMatchObject([
          { id: message.id },
        ]);
      }
      // What only the search knows of a mention stays unknown.
      expect(await look(finn.slice(0, 8))).toEqual(none);

      const file = (name: string, position: number, id: string) =>
        chat.sql`insert into chat_files
          (id, conversation_id, message_id, uploader_id, name, content_type,
            size, position)
          values (${crypto.randomUUID()}, ${channel}, ${id}, ${eka}, ${name},
            'text/plain', 3, ${position})`;
      const withFiles = await chat.addMessage(channel, {
        author: eka,
        body: "Minutes",
      });
      await file("password=plan4secret", 0, withFiles);
      await file("plan4.txt", 1, withFiles);
      expect(await look("plan4secret")).toEqual(none);
      expect((await look("plan4")).messages).toMatchObject([
        { id: withFiles, file: "plan4.txt" },
      ]);
      const [minutes] = (await look("minutes")).messages;
      expect(minutes.id).toBe(withFiles);
      expect(minutes).not.toHaveProperty("file");
      const both = await chat.addMessage(channel, {
        author: eka,
        body: "About hunter9",
      });
      await file("password=hunter9", 0, both);
      const [found] = (await look("hunter9")).messages;
      expect(found.id).toBe(both);
      expect(found).not.toHaveProperty("file");
    });

    it("go through the hits page by page, whatever is hidden between", async () => {
      // Oldest first: hidden ones at both ends, between all others, and more
      // together than are read at once.
      const shown: string[] = [];
      const add = async (body: string, count: number) => {
        const rows = await chat.sql<{ id: string }[]>`
          insert into chat_messages (id, conversation_id, author_id, body, nonce)
          select uuidv7(), ${channel}, ${eka}, ${body}, gen_random_uuid()
          from generate_series(1, ${count}) returning id`;
        return rows.map((row) => row.id).sort();
      };
      const hide = (count: number) => add("password: needle77x", count);
      await hide(3);
      for (let i = 0; i < 65; i++) {
        shown.push(...(await add("The needle77", 1)));
        if (i === 40) await hide(450);
        else if (i < 60 && i !== 4) await hide(1);
      }
      await hide(40);
      shown.reverse();
      const pages: string[][] = [];
      let before: string | undefined;
      do {
        const { data } = await agent(dana, "search_chat", {
          query: "needle77",
          conversationId: channel,
          before,
        });
        pages.push(data.messages.map((m: { id: string }) => m.id));
        before = data.next ?? undefined;
        if (before) expect(before).toBe(pages.at(-1)?.at(-1));
      } while (before);
      expect(pages.map((page) => page.length)).toEqual([30, 30, 5]);
      expect(pages.flat()).toEqual(shown);
      // A full page with only hidden ones after it is the last.
      const { data } = await agent(dana, "search_chat", {
        query: "needle77",
        conversationId: channel,
        before: shown[34],
      });
      expect(data.messages).toHaveLength(30);
      expect(data.next).toBeNull();
    });

    it("never show the part of a secret a search would begin with", async () => {
      const key = [
        "-----BEGIN PRIVATE KEY-----",
        ...Array.from({ length: 12 }, () => "MIIEvQIBADANBgkqhkiG9w0BAQEFAA"),
        "needle0123456789",
        "-----END PRIVATE KEY-----",
      ].join("\n");
      await send(eka, `Here\n${key}\nthat was needle0123`);
      const { data } = await agent(dana, "search_chat", {
        query: "needle0123",
      });
      expect(data.messages).toHaveLength(1);
      expect(data.messages[0].text).toBe(`Here ${HIDDEN} that was needle0123`);
    });

    it("tell which projects they read", async () => {
      const general = await chat.generalId();
      const project = async (id: string) =>
        (
          await chat.sql`select project_id from chat_conversations
            where id = ${id}`
        )[0]?.project_id as string;
      const mine = await project(channel);
      const second = await chat.addChannel(`SEC${keys}`, [dana]);
      const root = await send(eka);
      const projectsOf = async (tool: string, input: object) =>
        (await agent(dana, tool, input)).meta?.chatProjects?.toSorted();
      const both = [mine, second.project].sort();
      const input = { conversationId: channel };
      expect(await projectsOf("read_chat_channel", input)).toEqual([mine]);
      expect(await projectsOf("read_chat_thread", { rootId: root.id })).toEqual(
        [mine]
      );
      expect(
        await projectsOf("send_chat_message", { ...input, text: "Hi" })
      ).toEqual([mine]);
      expect(
        await projectsOf("search_chat", { ...input, query: "Hello" })
      ).toEqual([mine]);
      // With or without a hit.
      for (const query of ["Hello", "nothing like this"]) {
        expect(await projectsOf("search_chat", { query })).toEqual(both);
      }
      for (const [tool, rest] of [
        ["read_chat_channel", {}],
        ["send_chat_message", { text: "Hi" }],
        ["search_chat", { query: "Hi" }],
      ] as const) {
        expect(
          await projectsOf(tool, { conversationId: general, ...rest })
        ).toEqual([]);
      }
      const admin = await chat.addUser("admin", `Ada ${keys}`);
      const all = await chat.sql`select id from projects order by id`;
      expect(
        (
          await agent(admin, "search_chat", { query: "Hello" })
        ).meta?.chatProjects?.toSorted()
      ).toEqual(all.map((row) => row.id));
    });

    it.each(ADAPTERS)("send like the person, and say so (%s)", async (via) => {
      const root = await send(eka);
      const { data } = await call(via, dana, "send_chat_message", {
        conversationId: channel,
        rootId: root.id,
        text: `Look @Eka ${keys}`,
      });
      expect(data).toMatchObject({
        id: expect.any(String),
        threadRootId: root.id,
        url: expect.stringContaining(`&t=${root.id}&m=${data.id}`),
      });
      const { body } = await chat.get(eka, `get-message?id=${data.id}`);
      expect(body).toMatchObject({
        author: { id: dana },
        nonce: null,
        via:
          via === "assistant"
            ? { channel: "assistant" }
            : { channel: "mcp", client: "Editor" },
      });
      const [stored] = await chat.sql`select via from chat_messages
        where id = ${data.id}`;
      expect(Object.keys(stored?.via).sort()).toEqual(
        via === "assistant" ? ["channel"] : ["channel", "client"]
      );
      await vi.waitFor(() => expect(fake.bell).toContain(eka));
      expect(eventsOf(dana)).toMatchObject([
        { messageId: root.id },
        { messageId: data.id, affectsUnread: true },
      ]);
      // Twice is two messages.
      const again = { conversationId: channel, text: "Same" };
      const one = await call(via, dana, "send_chat_message", again);
      const two = await call(via, dana, "send_chat_message", again);
      expect(one.data.id).not.toBe(two.data.id);
    });

    it.each(ADAPTERS)(
      "call a message sent once it is stored, whatever fails then (%s)",
      async (via) => {
        const root = await send(eka);
        fake.unreadable = true;
        const sent = await call(via, dana, "send_chat_message", {
          conversationId: channel,
          rootId: root.id,
          text: "Only once",
        });
        fake.unreadable = false;
        expect(sent.ok, sent.text).toBe(true);
        const rows = await chat.sql`select id from chat_messages
          where root_id = ${root.id}`;
        expect(rows.map((row) => row.id)).toEqual([sent.data.id]);
        expect(sent.data).toMatchObject({
          threadRootId: root.id,
          at: expect.stringMatching(/Z$/),
          url: expect.stringContaining(sent.data.id),
          channel: { id: channel },
        });
        await vi.waitFor(() => expect(eventsOf(eka)).toHaveLength(2));
      }
    );

    it("keep to the person's quotas and the limits of a message", async () => {
      const text = (length: number) => ({
        conversationId: channel,
        text: "x".repeat(length),
      });
      fake.full = `chat:send:${dana}`;
      const full = await call("mcp", dana, "send_chat_message", text(1));
      expect(full.code).toBe("chatRateLimited");
      fake.full = "assistant:rl:write:";
      const writes = await call(
        "assistant",
        dana,
        "send_chat_message",
        text(1)
      );
      expect(writes.code).toBe("assistantWriteLimited");
      fake.full = `chat:search:${dana}`;
      const search = await call("mcp", dana, "search_chat", { query: "Hello" });
      expect(search.code).toBe("chatSearchRateLimited");
      fake.full = null;
      for (const length of [0, 20_001]) {
        const answer = await call(
          "mcp",
          dana,
          "send_chat_message",
          text(length)
        );
        expect(answer.code).toBe("invalidInput");
      }
      expect(
        (await call("mcp", dana, "send_chat_message", text(20_000))).ok
      ).toBe(true);
    });
  });

  describe("the bell", () => {
    const MISSING = "01900000-0000-7000-8000-00000000dead";
    /** Two rows of channels and one of a direct conversation, for Eka. */
    const ring = async () => {
      const root = await send(eka);
      await send(dana, `Look ${mentionLink(eka, `Eka ${keys}`)}\n${SECRET}`);
      await send(finn, "Reply", root.id);
      await ok(dana, "send-message", {
        conversationId: direct,
        body: "Secretly",
        nonce: crypto.randomUUID(),
      });
      await vi.waitFor(async () => expect(await stored()).toHaveLength(3));
      return root;
    };
    const stored = async () =>
      (
        await chat.sql`select conversation_id from chat_notices
          where user_id = ${eka} order by conversation_id`
      ).map((row) => row.conversation_id as string);
    const list = async (via: Adapter, user = eka) => {
      const answer = await call(via, user, "list_notifications");
      expect(answer.ok, answer.text).toBe(true);
      const { data } = await call(via, user, "get_unread_notification_count");
      // One of another kind counts among them.
      expect(data.unread).toBe(answer.data.notifications.length);
      return answer;
    };

    it.each(ADAPTERS)(
      "has the rows of channels, never of direct ones (%s)",
      async (via) => {
        const root = await ring();
        await chat.sql`insert into notifications (user_id, type, data, created_at)
        values (${eka}, 'run_failed', '{}'::jsonb, now() - interval '1 hour')`;
        const { data, meta } = await list(via);
        expect(data.notifications).toEqual([
          {
            id: expect.any(String),
            type: "chat_reply",
            data: {
              channel: `Project KEY${keys}`,
              project: `KEY${keys}`,
              people: [`Finn ${keys}`],
              peopleCount: 1,
              unread: 1,
              conversationId: channel,
              threadRootId: root.id,
            },
            href: `${CHATS}${channel}&t=${root.id}`,
            readAt: null,
            createdAt: expect.any(String),
          },
          expect.objectContaining({
            type: "chat_mention",
            data: expect.objectContaining({ people: [`Dana ${keys}`] }),
          }),
          expect.objectContaining({ type: "run_failed" }),
        ]);
        const text = JSON.stringify(data);
        for (const hidden of [direct, dana, finn, "hunter2", "Secretly"]) {
          expect(text).not.toContain(hidden);
        }
        if (via === "assistant") {
          const [row] = await chat.sql`select project_id from chat_conversations
          where id = ${channel}`;
          // Of each row that was shown.
          expect(new Set(meta?.chatProjects)).toEqual(
            new Set([row?.project_id])
          );
        }
      }
    );

    it("reports no project for General or an empty bell", async () => {
      expect((await list("assistant")).meta).toEqual({ chatProjects: [] });
      await ok(dana, "send-message", {
        conversationId: await chat.generalId(),
        body: `Look ${mentionLink(eka, `Eka ${keys}`)}`,
        nonce: crypto.randomUUID(),
      });
      await vi.waitFor(async () => expect(await stored()).toHaveLength(1));
      const { data, meta } = await list("assistant");
      expect(data.notifications[0].data.channel).toBe("General");
      expect(meta).toEqual({ chatProjects: [] });
    });

    it("has none of a channel that is closed to the person by now", async () => {
      await ring();
      const before = await scopeOf(eka);
      await chat.sql`delete from project_members where user_id = ${eka}`;
      const { data, meta } = await call(
        "assistant",
        eka,
        "list_notifications",
        {},
        before
      );
      expect(data.notifications).toEqual([]);
      expect(meta?.chatProjects).toEqual([]);
    });

    it.each(ADAPTERS)("marks one, and no direct one (%s)", async (via) => {
      await ring();
      const unread = async () =>
        (await chat.get(eka, "list-conversations")).body.map(
          (c: { unread: boolean; count: number; lastReadId: string }) => [
            c.unread,
            c.count,
            c.lastReadId,
          ]
        );
      const before = await unread();
      const mark = (id: string) =>
        call(via, eka, "mark_notification_read", { id });
      const [row] = await chat.sql`select id from chat_notices
        where user_id = ${eka} and conversation_id = ${direct}`;
      const unknown = await mark(MISSING);
      expect(unknown.code).toBe("notificationNotFound");
      expect(await mark(row?.id)).toEqual(unknown);
      expect(await stored()).toHaveLength(3);

      const { data } = await list(via);
      const [first, second] = data.notifications;
      fake.bell.length = 0;
      expect(await mark(first.id)).toMatchObject({
        ok: true,
        data: { id: first.id, read: true },
      });
      expect(fake.bell).toEqual([eka]);
      const left = (await list(via)).data.notifications;
      expect(left.map((n: { id: string }) => n.id)).toEqual([second.id]);
      // Somebody else's row does not exist.
      const foreign = await call(via, dana, "mark_notification_read", {
        id: second.id,
      });
      expect(foreign.code).toBe("notificationNotFound");
      // The chat itself is as unread as before.
      expect(await unread()).toEqual(before);
    });

    it.each(ADAPTERS)(
      "marks all, and leaves the direct ones (%s)",
      async (via) => {
        await ring();
        expect((await call(via, eka, "mark_all_notifications_read")).ok).toBe(
          true
        );
        expect((await list(via)).data.notifications).toEqual([]);
        expect(await stored()).toEqual([direct]);
      }
    );

    it("says nothing of the person's push choices for chat", async () => {
      const { data } = await agent(eka, "get_notification_preferences");
      expect(Object.keys(data.push)).not.toContain("chat_direct");
    });
  });
});
