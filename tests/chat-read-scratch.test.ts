import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type {
  ChatConversationSummary,
  ChatMessage,
  ChatThreadList,
} from "@/lib/chat/types";
import {
  type ChatScratch,
  chatScratchEnabled,
  createChatScratch,
} from "@/tests/support/chat-scratch";

// Pages, threads and unread state of team chat, through the routes on a real
// Postgres (tests/support/chat-scratch.ts). Every test gets its own project
// channel and its own reader.
//
//   CHAT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/chat-read-scratch.test.ts
const DAY = 24;

describe.skipIf(!chatScratchEnabled)("reading team chat", () => {
  let chat: ChatScratch;
  let dana: string;
  let me: string;
  let channel: { id: string; project: string };
  let keys = 0;

  beforeAll(async () => {
    chat = await createChatScratch();
    dana = await chat.addUser("admin", "Dana");
  }, 120_000);
  afterAll(() => chat?.drop());
  beforeEach(async () => {
    me = await chat.addUser();
    keys += 1;
    channel = await chat.addChannel(`KEY${keys}`, [me]);
  });

  const ok = async <T>(path: string, user = me): Promise<T> => {
    const { status, body } = await chat.get(user, path);
    expect(status, `${path} ${JSON.stringify(body)}`).toBe(200);
    return body;
  };
  type Page = {
    messages: ChatMessage[];
    hasOlder: boolean;
    hasNewer: boolean;
  };
  const page = (rest = "") =>
    ok<Page>(`get-messages?conversationId=${channel.id}${rest}`);
  const ids = (p: Page) => p.messages.map((m) => m.id);
  const summary = async (
    id = channel.id,
    user = me
  ): Promise<ChatConversationSummary> => {
    const list = await ok<ChatConversationSummary[]>(
      "list-conversations",
      user
    );
    const found = list.find((c) => c.id === id);
    if (!found) throw new Error("conversation not listed");
    return found;
  };
  const unread = async (id?: string) => {
    const { unread, count } = await summary(id);
    return { unread, count };
  };
  const add = (hoursAgo: number, rest = {}) =>
    chat.addMessage(channel.id, { author: dana, hoursAgo, ...rest });

  describe("pages", () => {
    it("pages 120 messages both ways without gaps or repeats", async () => {
      const all: string[] = [];
      for (let i = 0; i < 120; i++) all.push(await add(0));
      // Replies are not part of the channel.
      await add(0, { root: all[3] });

      let current = await page();
      expect(current.messages).toHaveLength(50);
      expect([current.hasOlder, current.hasNewer]).toEqual([true, false]);
      const back = [ids(current)];
      while (current.hasOlder) {
        current = await page(`&before=${ids(current)[0]}`);
        expect(current.hasNewer).toBe(true);
        back.unshift(ids(current));
      }
      expect(back.map((p) => p.length)).toEqual([20, 50, 50]);
      expect(back.flat()).toEqual(all);

      current = await page(`&after=${all[0]}&limit=40`);
      const forward = [ids(current)];
      while (current.hasNewer) {
        expect(current.hasOlder).toBe(true);
        current = await page(`&after=${ids(current).at(-1)}&limit=40`);
        forward.push(ids(current));
      }
      expect(forward.map((p) => p.length)).toEqual([40, 40, 39]);
      expect(forward.flat()).toEqual(all.slice(1));

      // Past either end: empty, and it says where the messages are.
      expect(await page(`&after=${all.at(-1)}`)).toEqual({
        messages: [],
        hasOlder: true,
        hasNewer: false,
      });
      expect(await page(`&before=${all[0]}`)).toEqual({
        messages: [],
        hasOlder: false,
        hasNewer: true,
      });
    });

    it("centers on a message, and on the root of a reply", async () => {
      const all: string[] = [];
      for (let i = 0; i < 30; i++) all.push(await add(0));
      const reply = await add(0, { root: all[15] });
      for (const target of [all[15], reply]) {
        const p = await page(`&around=${target}&limit=10`);
        expect(ids(p)).toEqual(all.slice(11, 21));
        expect([p.hasOlder, p.hasNewer]).toEqual([true, true]);
      }
      // Near an end the page is still full.
      const start = await page(`&around=${all[0]}&limit=10`);
      expect(ids(start)).toEqual(all.slice(0, 10));
      expect([start.hasOlder, start.hasNewer]).toEqual([false, true]);
      const end = await page(`&around=${all[29]}&limit=10`);
      expect(ids(end)).toEqual(all.slice(20));
      expect([end.hasOlder, end.hasNewer]).toEqual([true, false]);
      expect(ids(await page(`&around=${all[7]}&limit=1`))).toEqual([all[7]]);
    });

    it("opens at the place of a read marker whose message is gone", async () => {
      const all: string[] = [];
      for (let i = 0; i < 9; i++) all.push(await add(0));
      const removed = all.splice(4, 1)[0];
      await chat.sql`delete from chat_messages where id = ${removed ?? ""}`;
      expect(ids(await page(`&around=${removed}&limit=4`))).toEqual(
        all.slice(2, 6)
      );
    });

    it("shows a deleted message only while it has replies, without its text", async () => {
      const kept = await add(3);
      const withReplies = await add(2);
      const reply = await add(1, { root: withReplies });
      const alone = await add(1);
      await chat.sql`insert into chat_reactions (message_id, user_id, emoji)
        values (${withReplies}, ${dana}, '👍')`;
      // The text stays in the row here on purpose: reading must not show it.
      await chat.sql`update chat_messages set deleted_at = now()
        where id in (${withReplies}, ${alone})`;
      const p = await page();
      expect(ids(p)).toEqual([kept, withReplies]);
      expect(p.messages[1]).toMatchObject({
        deleted: true,
        body: null,
        files: [],
        reactions: [],
        replies: { count: 1 },
      });
      const thread = await ok<{ root: ChatMessage; messages: ChatMessage[] }>(
        `get-thread?rootId=${withReplies}`
      );
      expect(thread.root.body).toBeNull();
      expect(thread.messages.map((m) => m.id)).toEqual([reply]);
      const gone = { status: 404, body: { error: "Not Found" } };
      expect(await chat.get(me, `get-message?id=${alone}`)).toEqual(gone);
      expect(await chat.get(me, `get-thread?rootId=${alone}`)).toEqual(gone);
    });

    it("gives a message its author, reactions, replies and following", async () => {
      const [a, b, c] = [
        await chat.addUser("engineer", `Abe ${keys}`),
        await chat.addUser("engineer", `Bea ${keys}`),
        await chat.addUser("engineer", `Cid ${keys}`),
      ];
      await chat.sql`update users set status_emoji = '🌴',
        status_text = 'Away' where id = ${a}`;
      const root = await add(9, { author: a, body: "Plan" });
      await add(8, { author: dana, root });
      await add(7, { author: a, root });
      await add(6, { author: b, root });
      await add(5, { author: c, root });
      const last = await add(4, { author: c, root });
      for (const [user, emoji] of [
        [b, "👍"],
        [me, "👍"],
        [c, "🎉"],
      ] as const) {
        await chat.sql`insert into chat_reactions (message_id, user_id, emoji)
          values (${root}, ${user}, ${emoji})`;
      }
      await chat.follow(root, me);
      const [name] = await chat.sql`select name from users where id = ${me}`;
      const message = await ok<ChatMessage>(`get-message?id=${root}`);
      const [times] = await chat.sql`select
        (select created_at from chat_messages where id = ${root}) as at,
        (select created_at from chat_messages where id = ${last}) as last`;
      // Drizzle's client leaves timestamps as UTC text.
      const iso = (value: string) =>
        new Date(`${value.replace(" ", "T")}Z`).toISOString();
      const person = (id: string, who: string) => ({
        id,
        name: `${who} ${keys}`,
        image: null,
        status: null,
      });
      expect(message).toEqual({
        id: root,
        conversationId: channel.id,
        rootId: null,
        nonce: null,
        author: {
          ...person(a, "Abe"),
          status: { emoji: "🌴", text: "Away", expiresAt: null },
        },
        system: null,
        isSystem: false,
        via: null,
        cards: [],
        body: "Plan",
        createdAt: iso(times?.at),
        editedAt: null,
        deleted: false,
        files: [],
        reactions: [
          {
            emoji: "👍",
            count: 2,
            mine: true,
            names: [`Bea ${keys}`, name?.name],
          },
          { emoji: "🎉", count: 1, mine: false, names: [`Cid ${keys}`] },
        ],
        replies: {
          count: 5,
          lastAt: iso(times?.last),
          // The latest three, the latest first.
          authors: [
            person(c, "Cid"),
            person(b, "Bea"),
            {
              ...person(a, "Abe"),
              status: { emoji: "🌴", text: "Away", expiresAt: null },
            },
          ],
        },
        following: true,
      });
      expect((await page()).messages).toEqual([message]);
    });

    it("keeps a deleted account's message without an author", async () => {
      const user = await chat.addUser();
      const root = await add(1, { author: user });
      await add(0, { author: user, root });
      await chat.sql`delete from users where id = ${user}`;
      const [message] = (await page()).messages;
      expect(message).toMatchObject({
        author: null,
        body: "Hello",
        replies: { count: 1, authors: [] },
      });
    });

    it("pages a thread and gives the reader's marker", async () => {
      const root = await add(5);
      const replies: string[] = [];
      for (let i = 0; i < 12; i++) replies.push(await add(0, { root }));
      type Thread = Page & { root: ChatMessage; lastReadId: string | null };
      const thread = (rest = "") =>
        ok<Thread>(`get-thread?rootId=${root}&limit=5${rest}`);
      let current = await thread();
      expect(current.root.id).toBe(root);
      expect(current.lastReadId).toBeNull();
      expect(ids(current)).toEqual(replies.slice(7));
      expect([current.hasOlder, current.hasNewer]).toEqual([true, false]);
      current = await thread(`&before=${replies[7]}`);
      expect(ids(current)).toEqual(replies.slice(2, 7));
      expect([current.hasOlder, current.hasNewer]).toEqual([true, true]);
      await chat.follow(root, me, replies[1]);
      current = await thread(`&after=${replies[9]}`);
      expect(ids(current)).toEqual(replies.slice(10));
      expect(current.lastReadId).toBe(replies[1]);
      expect(current.messages[0]).toMatchObject({
        rootId: root,
        replies: null,
        following: true,
      });
      // A reply is not a thread.
      expect(
        (await chat.get(me, `get-thread?rootId=${replies[0]}`)).status
      ).toBe(404);
    });

    it("refuses two cursors, a bad limit and a junk id", async () => {
      const id = await add(0);
      for (const rest of [
        `&before=${id}&after=${id}`,
        `&around=${id}&after=${id}`,
        "&limit=0",
        "&limit=101",
        "&before=junk",
      ]) {
        expect(
          (
            await chat.get(
              me,
              `get-messages?conversationId=${channel.id}${rest}`
            )
          ).status,
          rest
        ).toBe(400);
      }
      expect((await chat.get(me, "list-threads?before=junk")).status).toBe(400);
    });
  });

  describe("unread", () => {
    it("is quiet for an empty channel and one's own messages", async () => {
      expect(await summary()).toMatchObject({
        kind: "project",
        project: { id: channel.project, key: `KEY${keys}` },
        muted: false,
        unread: false,
        count: 0,
        lastReadId: null,
        lastMessageAt: null,
      });
      const root = await add(1, { author: me, mentions: [me] });
      await chat.follow(root, me);
      await add(0, { author: me, root, mentions: [me] });
      const mine = await summary();
      expect(mine).toMatchObject({ unread: false, count: 0 });
      expect(mine.lastMessageAt).not.toBeNull();
    });

    it("counts from the marker, however old it is", async () => {
      const old = await add(20 * DAY, { mentions: [me] });
      const newer = await add(10 * DAY, { mentions: [me] });
      await chat.setRead(channel.id, me, { lastReadId: old });
      expect(await unread()).toEqual({ unread: true, count: 1 });
      await chat.setRead(channel.id, me, { lastReadId: newer });
      expect(await unread()).toEqual({ unread: false, count: 0 });
      expect((await summary()).lastReadId).toBe(newer);
    });

    it("takes the last 7 days as unread without a marker", async () => {
      await add(8 * DAY, { mentions: [me] });
      expect(await unread()).toEqual({ unread: false, count: 0 });
      const root = await add(6 * DAY, { mentions: [me] });
      expect(await unread()).toEqual({ unread: true, count: 1 });
      // The same for a followed thread without one.
      await chat.follow(root, me);
      await add(5 * DAY, { root });
      expect(await unread()).toEqual({ unread: true, count: 2 });
      // Muting before reading leaves a row without a marker.
      await chat.setRead(channel.id, me, { muted: false });
      expect(await unread()).toEqual({ unread: true, count: 2 });
    });

    it("counts a mention in a root, not one of somebody else", async () => {
      await add(1);
      await add(1, { mentions: [dana] });
      expect(await unread()).toEqual({ unread: true, count: 0 });
      await add(0, { mentions: [me, dana] });
      expect(await unread()).toEqual({ unread: true, count: 1 });
    });

    it("counts replies in followed threads only, each once", async () => {
      const root = await add(3);
      const other = await add(3);
      await chat.setRead(channel.id, me, { lastReadId: other });
      await add(2, { root: other });
      expect(await unread()).toEqual({ unread: false, count: 0 });
      const read = await add(2, { root });
      await chat.follow(root, me, read);
      expect(await unread()).toEqual({ unread: false, count: 0 });
      await add(1, { root });
      await add(1, { root, mentions: [me] });
      await add(1, { root, author: me });
      // Reading the channel does not clear the thread.
      expect(await unread()).toEqual({ unread: false, count: 2 });
    });

    it("counts only mentions when muted", async () => {
      const root = await add(3);
      await chat.follow(root, me);
      await add(2, { root });
      await add(2, { root, mentions: [me] });
      await add(1, { mentions: [me] });
      expect(await unread()).toEqual({ unread: true, count: 3 });
      await chat.setRead(channel.id, me, { muted: true });
      expect(await summary()).toMatchObject({
        muted: true,
        unread: false,
        count: 2,
      });
      const { threads } = await ok<ChatThreadList>("list-threads");
      expect(threads.map((t) => t.unread)).toEqual([1]);
    });

    it("stops counting at 100, for mentions, replies and both together", async () => {
      const roots = (n: number) =>
        chat.sql`with m as (
          insert into chat_messages (conversation_id, author_id, body, nonce)
          select ${channel.id}, ${dana}, 'Hello', gen_random_uuid()
          from generate_series(1, ${n}::int) returning id, conversation_id)
          insert into chat_mentions (conversation_id, message_id, user_id)
          select conversation_id, id, ${me} from m`;
      const thread = async (n: number) => {
        const root = await add(1);
        await chat.sql`insert into chat_messages
          (conversation_id, root_id, author_id, body, nonce)
          select ${channel.id}, ${root}, ${dana}, 'Hello', gen_random_uuid()
          from generate_series(1, ${n}::int)`;
        await chat.follow(root, me);
        return root;
      };
      await roots(60);
      const small = await thread(39);
      expect((await unread()).count).toBe(99);
      await roots(5);
      expect((await unread()).count).toBe(100);
      const big = await thread(130);
      const { threads } = await ok<ChatThreadList>("list-threads");
      expect(
        Object.fromEntries(threads.map((t) => [t.root.id, t.unread]))
      ).toEqual({ [small]: 39, [big]: 100 });
      expect((await unread()).count).toBe(100);
      // Mentions alone reach it too.
      await chat.sql`delete from chat_thread_follows where user_id = ${me}`;
      await roots(50);
      expect((await unread()).count).toBe(100);
    });

    it("counts a mention after 100 other replies in a muted thread", async () => {
      const root = await add(2);
      await chat.sql`insert into chat_messages
        (conversation_id, root_id, author_id, body, nonce)
        select ${channel.id}, ${root}, ${dana}, 'Hello', gen_random_uuid()
        from generate_series(1, 120)`;
      await add(0, { root, mentions: [me] });
      await chat.follow(root, me);
      await chat.setRead(channel.id, me, { muted: true });
      expect((await unread()).count).toBe(1);
    });

    it("leaves deleted messages out", async () => {
      const root = await add(2, { mentions: [me] });
      await add(1, { root });
      await chat.sql`update chat_messages set deleted_at = now()
        where id = ${root}`;
      expect(await unread()).toEqual({ unread: false, count: 0 });
    });
  });

  describe("the conversation list", () => {
    it("puts General first, then projects by name", async () => {
      const user = await chat.addUser();
      const names = ["beta", "Acme", "Zulu"];
      for (const [i, name] of names.entries()) {
        const { project } = await chat.addChannel(`SORT${i}`, [user]);
        await chat.sql`update projects set name = ${name}
          where id = ${project}`;
      }
      const list = await ok<ChatConversationSummary[]>(
        "list-conversations",
        user
      );
      expect(list.map((c) => c.project?.name ?? c.kind)).toEqual([
        "general",
        "Acme",
        "beta",
        "Zulu",
      ]);
    });

    it("makes the conversations that are missing, General too", async () => {
      const project = await chat.addProject("LATE");
      await chat.sql`insert into project_members (project_id, user_id)
        values (${project}, ${me})`;
      const hidden = await chat.addProject("HIDDEN");
      await chat.sql`delete from chat_conversations where kind = 'general'`;
      const lists = await Promise.all([
        ok<ChatConversationSummary[]>("list-conversations"),
        ok<ChatConversationSummary[]>("list-conversations"),
      ]);
      for (const list of lists) {
        expect(list[0]?.kind).toBe("general");
        expect(list.map((c) => c.project?.id)).toContain(project);
        expect(list).toHaveLength(3);
      }
      expect(lists[0]).toEqual(lists[1]);
      expect(
        await chat.sql`select 1 from chat_conversations
          where project_id = ${hidden}`
      ).toHaveLength(0);
    });

    it("skips a project that is deleted meanwhile", async () => {
      const { listConversationsFor } = await import("@/server/services/chat");
      const { accessScopeForUser } = await import("@/lib/access-scope");
      const project = await chat.addProject("GOING");
      await chat.sql`insert into project_members (project_id, user_id)
        values (${project}, ${me})`;
      const scope = await accessScopeForUser(me);

      // Deleted after the access rule was read.
      const removed = chat.sql.begin(async (tx) => {
        await tx`delete from projects where id = ${project}`;
        // The list is waiting for the delete, or has not asked yet.
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const during = await listConversationsFor(scope);
      await removed;
      const after = await listConversationsFor(scope);
      for (const list of [during, after]) {
        expect(list.map((c) => c.project?.id)).toEqual([
          undefined,
          channel.project,
        ]);
      }
    });

    it("takes the same queries for 2 projects and 30", async () => {
      const spy = vi.spyOn(chat.pgClient(), "unsafe");
      const count = async () => {
        spy.mockClear();
        await ok("list-conversations");
        return spy.mock.calls.length;
      };
      await count(); // Signs in.
      const few = await count();
      expect(few).toBeGreaterThan(0);
      for (let i = 0; i < 28; i++) {
        const { id } = await chat.addChannel(`MANY${i}`, [me]);
        await chat.addMessage(id, { author: dana, mentions: [me] });
      }
      expect(await count()).toBe(few);
      spy.mockRestore();
    });
  });

  describe("threads", () => {
    it("lists followed threads, unread first, then by last reply", async () => {
      const thread = async (hoursAgo: number, read: boolean) => {
        const root = await add(hoursAgo + 1);
        const reply = await add(hoursAgo, { root });
        await chat.follow(root, me, read ? reply : null);
        return root;
      };
      const readNew = await thread(1, true);
      const unreadOld = await thread(50, false);
      const readOld = await thread(60, true);
      const unreadNew = await thread(40, false);
      // Not listed: not followed, and no reply yet.
      await add(0, { root: await add(1) });
      await chat.follow(await add(0), me);

      const list = await ok<ChatThreadList>("list-threads");
      expect(list.threads.map((t) => [t.root.id, t.unread])).toEqual([
        [unreadNew, 1],
        [unreadOld, 1],
        [readNew, 0],
        [readOld, 0],
      ]);
      expect(list.next).toBeNull();
      expect(list.threads[0]).toMatchObject({
        conversationId: channel.id,
        root: { following: true, replies: { count: 1 } },
        lastReplyAt: list.threads[0]?.root.replies?.lastAt,
      });
    });

    it("pages 65 threads across the unread border without gaps or repeats", async () => {
      const expected: { id: string; unread: boolean }[] = [];
      for (let i = 0; i < 65; i++) {
        const root = await add(1);
        const reply = await add(0, { root });
        const read = i % 2 === 0;
        await chat.follow(root, me, read ? reply : null);
        expected.unshift({ id: root, unread: !read });
      }
      const seen: string[] = [];
      const sizes: number[] = [];
      let next: string | null = null;
      do {
        const list: ChatThreadList = await ok(
          `list-threads${next ? `?before=${encodeURIComponent(next)}` : ""}`
        );
        seen.push(...list.threads.map((t) => t.root.id));
        sizes.push(list.threads.length);
        next = list.next;
      } while (next);
      expect(sizes).toEqual([30, 30, 5]);
      expect(seen).toEqual([
        ...expected.filter((t) => t.unread).map((t) => t.id),
        ...expected.filter((t) => !t.unread).map((t) => t.id),
      ]);
    });
  });
});
