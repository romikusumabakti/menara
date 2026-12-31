import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ChatConversationSummary, ChatMessage } from "@/lib/chat/types";
import { mentionLink } from "@/lib/mentions";
import {
  type ChatScratch,
  chatScratchEnabled,
  createChatScratch,
} from "@/tests/support/chat-scratch";

// Writing in team chat through the routes on a real Postgres
// (tests/support/chat-scratch.ts): what is stored, and what happens when two
// writes meet. Every test gets its own project channel.
//
//   CHAT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/chat-write-scratch.test.ts

describe.skipIf(!chatScratchEnabled)("writing in team chat", () => {
  let chat: ChatScratch;
  let admin: string;
  let dana: string;
  let eka: string;
  let finn: string;
  /** Has an account, but not the project. */
  let outsider: string;
  let channel: { id: string; project: string };
  let keys = 0;

  beforeAll(async () => {
    chat = await createChatScratch();
    admin = await chat.addUser("admin", "Ada");
    dana = await chat.addUser("engineer", "Dana");
    eka = await chat.addUser("engineer", "Eka");
    finn = await chat.addUser("observer", "Finn");
    outsider = await chat.addUser("engineer", "Omar");
  }, 120_000);
  afterAll(() => chat?.drop());
  beforeEach(async () => {
    keys += 1;
    channel = await chat.addChannel(`KEY${keys}`, [dana, eka, finn]);
  });

  const ok = async (user: string, path: string, body: object) => {
    const answer = await chat.post(user, path, body);
    expect(answer.status, `${path} ${JSON.stringify(answer.body)}`).toBe(200);
    return answer.body;
  };
  const input = (body: string, rest = {}) => ({
    conversationId: channel.id,
    body,
    nonce: crypto.randomUUID(),
    ...rest,
  });
  const send = (
    user: string,
    body = "Hello",
    rest = {}
  ): Promise<ChatMessage> => ok(user, "send-message", input(body, rest));
  const reply = (user: string, rootId: string, body?: string) =>
    send(user, body, { rootId });
  const remove = (user: string, id: string): Promise<{ removed: boolean }> =>
    ok(user, "delete-message", { id });
  const at = (id: string, name: string) => mentionLink(id, name);

  const messageRow = async (id: string) =>
    (await chat.sql`select * from chat_messages where id = ${id}`)[0];
  const messageIds = async () =>
    (
      await chat.sql`select id from chat_messages
        where conversation_id = ${channel.id} order by id`
    ).map((row) => row.id as string);
  const mentionsOf = async (id: string) =>
    (await chat.sql`select user_id from chat_mentions where message_id = ${id}`)
      .map((row) => row.user_id as string)
      .sort();
  /** The thread's followers and how far each has read. */
  const followers = async (rootId: string) =>
    Object.fromEntries(
      (
        await chat.sql`select user_id, last_read_id from chat_thread_follows
          where root_id = ${rootId}`
      ).map((row) => [row.user_id, row.last_read_id])
    );
  const countOf = async (user: string): Promise<number> => {
    const { body } = await chat.get(user, "list-conversations");
    return body.find((c: ChatConversationSummary) => c.id === channel.id).count;
  };
  const markerOf = async (user: string) =>
    (
      await chat.sql`select last_read_id from chat_read_positions
        where conversation_id = ${channel.id} and user_id = ${user}`
    )[0]?.last_read_id;

  /** Waits until this many statements in the database wait for a lock. */
  const waiting = async (count: number) => {
    for (let i = 0; i < 500; i++) {
      const [row] = await chat.sql`select count(*)::int as n
        from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`;
      if (row?.n >= count) return;
      await Bun.sleep(10);
    }
    throw new Error(`never saw ${count} waiting statements`);
  };

  describe("sending", () => {
    it("stores the trimmed text and answers the message", async () => {
      const sent = await send(dana, "  **Hi**\n");
      expect(sent).toMatchObject({
        conversationId: channel.id,
        rootId: null,
        author: { id: dana, name: "Dana" },
        body: "**Hi**",
        editedAt: null,
        deleted: false,
        reactions: [],
        replies: null,
        following: false,
      });
      const { body } = await chat.get(dana, `get-message?id=${sent.id}`);
      expect(body).toEqual(sent);
    });

    it("stores one message for the same nonce, one after the other", async () => {
      const first = input("Hello");
      const sent = await ok(dana, "send-message", first);
      expect(await ok(dana, "send-message", first)).toEqual(sent);
      expect(
        await ok(dana, "send-message", { ...first, body: "Other" })
      ).toEqual(sent);
      expect(await messageIds()).toEqual([sent.id]);
      // Unique per author, not for everybody.
      const other = await ok(eka, "send-message", first);
      expect(other.id).not.toBe(sent.id);
    });

    it("stores one message for the same nonce at once", async () => {
      const first = input(`Hi ${at(eka, "Eka")}`);
      const sent = await Promise.all(
        Array.from({ length: 8 }, () => ok(dana, "send-message", first))
      );
      expect(new Set(sent.map((m) => m.id)).size).toBe(1);
      expect(await messageIds()).toEqual([sent[0]?.id]);
      expect(await countOf(eka)).toBe(1);
    });

    it("stores one message for the same nonce at once in two channels", async () => {
      const other = await chat.addChannel(`TWO${keys}`, [dana]);
      const first = input("Hello");
      const sent = await Promise.all(
        [channel.id, other.id, channel.id, other.id].map((conversationId) =>
          ok(dana, "send-message", { ...first, conversationId })
        )
      );
      expect(new Set(sent.map((m) => m.id)).size).toBe(1);
      // A channel they lost since stays closed, whatever the nonce.
      const stored = sent[0]?.conversationId;
      const [lost, left] =
        stored === channel.id ? [channel, other] : [other, channel];
      await chat.sql`delete from project_members
        where project_id = ${lost.project} and user_id = ${dana}`;
      const answer = await chat.post(dana, "send-message", {
        ...first,
        conversationId: left.id,
      });
      expect(answer.status).toBe(404);
    });

    it("answers a retry with the stored message when its root is deleted since", async () => {
      const root = await send(dana);
      const first = input("Reply", { rootId: root.id });
      const sent = await ok(eka, "send-message", first);
      await remove(dana, root.id);
      expect((await ok(eka, "send-message", first)).id).toBe(sent.id);
    });

    it("gives ids in the order of the commits", async () => {
      let inFront = "";
      let sending: Promise<ChatMessage> | undefined;
      await chat.sql.begin(async (tx) => {
        await tx`select 1 from chat_conversations where id = ${channel.id}
          for no key update`;
        sending = send(dana, "Second");
        await waiting(1);
        const [row] = await tx`insert into chat_messages
          (conversation_id, author_id, body, nonce, created_at)
          values (${channel.id}, ${eka}, 'First', ${crypto.randomUUID()},
            clock_timestamp())
          returning id`;
        inFront = row?.id;
      });
      const second = await sending;
      if (!second) throw new Error("not sent");
      expect(second.id > inFront).toBe(true);
      const [times] = await chat.sql`select
        (select created_at from chat_messages where id = ${second.id}) >
        (select created_at from chat_messages where id = ${inFront}) as later`;
      expect(times?.later).toBe(true);
    });

    it("never lets a reader's cursor pass a message still to come", async () => {
      const seen: string[] = [];
      const start = (await send(dana, "Start")).id;
      let cursor = start;
      let done = false;
      const read = async () => {
        const { body } = await chat.get(
          eka,
          `get-messages?conversationId=${channel.id}&after=${cursor}&limit=100`
        );
        for (const message of body.messages) seen.push(message.id);
        cursor = seen.at(-1) ?? cursor;
      };
      const reading = (async () => {
        while (!done) await read();
      })();
      const people = [dana, eka, finn, admin];
      const sent = await Promise.all(
        Array.from({ length: 80 }, (_, i) =>
          send(people[i % 4] ?? dana, `${i}`)
        )
      );
      done = true;
      await reading;
      await read();
      expect(seen).toEqual(sent.map((m) => m.id).sort());
      expect(await messageIds()).toEqual([start, ...seen]);
    });
  });

  describe("replying", () => {
    it("puts a reply to a reply under the root", async () => {
      const root = await send(dana);
      const first = await reply(eka, root.id);
      const second = await reply(finn, first.id);
      expect([first.rootId, second.rootId]).toEqual([root.id, root.id]);
    });

    it("answers 404 for a root of another conversation, and for none", async () => {
      const other = await chat.addChannel(`OTH${keys}`, [dana]);
      const elsewhere = await chat.addMessage(other.id, { author: dana });
      for (const rootId of [elsewhere, crypto.randomUUID()]) {
        const answer = await chat.post(
          dana,
          "send-message",
          input("Hi", { rootId })
        );
        expect(answer).toEqual({ status: 404, body: { error: "Not Found" } });
      }
      expect(await messageIds()).toEqual([]);
    });

    it("keeps replies and mentions in their message's conversation", async () => {
      const root = await send(dana, `${at(eka, "Eka")}`);
      const answer = await reply(dana, root.id, at(finn, "Finn"));
      await ok(dana, "edit-message", {
        id: answer.id,
        body: `${at(eka, "Eka")} ${at(finn, "Finn")}`,
      });
      const rows = await chat.sql`select c.conversation_id as mention,
          m.conversation_id as message, r.conversation_id as root
        from chat_mentions c join chat_messages m on m.id = c.message_id
        left join chat_messages r on r.id = m.root_id
        where m.id in (${root.id}, ${answer.id})`;
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row.mention).toBe(channel.id);
        expect(row.message).toBe(channel.id);
        expect([channel.id, null]).toContain(row.root);
      }
    });

    it("refuses a reply under a deleted message", async () => {
      const root = await send(dana);
      const kept = await reply(eka, root.id);
      expect(await remove(dana, root.id)).toEqual({ removed: false });
      for (const rootId of [root.id, kept.id]) {
        const answer = await chat.post(
          eka,
          "send-message",
          input("Hi", { rootId })
        );
        expect([answer.status, answer.body.code]).toEqual([
          409,
          "chatRootDeleted",
        ]);
      }
    });

    it("makes its author, the root's author and mentioned people follow", async () => {
      const root = await send(dana);
      const sent = await reply(
        eka,
        root.id,
        `${at(finn, "Finn")} ${at(outsider, "Omar")} ${at(eka, "Eka")}`
      );
      expect(sent.following).toBe(true);
      expect(await mentionsOf(sent.id)).toEqual([finn]);
      expect(await followers(root.id)).toEqual({
        [eka]: sent.id,
        [dana]: root.id,
        [finn]: root.id,
      });
      expect(await countOf(dana)).toBe(1);
      expect(await countOf(finn)).toBe(1);
      expect(await countOf(eka)).toBe(0);
      expect(await countOf(admin)).toBe(0);
    });

    it("makes people mentioned in the first message follow at the first reply", async () => {
      const root = await send(dana, at(finn, "Finn"));
      expect(await followers(root.id)).toEqual({});
      await reply(eka, root.id);
      expect((await followers(root.id))[finn]).toBe(root.id);
    });

    it("starts a new follower at the reply, not at the whole thread", async () => {
      const root = await send(dana);
      await reply(eka, root.id);
      const before = await reply(eka, root.id);
      const sent = await reply(eka, root.id, at(finn, "Finn"));
      expect((await followers(root.id))[finn]).toBe(before.id);
      expect(await countOf(finn)).toBe(1);
      // Following already: a mention leaves the marker where it is.
      await reply(eka, root.id, at(finn, "Finn"));
      expect((await followers(root.id))[finn]).toBe(before.id);
      expect(await countOf(finn)).toBe(2);
      // A reply of one's own reads up to it.
      const own = await reply(finn, root.id);
      expect((await followers(root.id))[finn]).toBe(own.id);
      expect(own.id > sent.id).toBe(true);
      expect(await countOf(finn)).toBe(0);
    });

    it("replies in the thread of a deleted account", async () => {
      const gone = await chat.addUser("admin");
      const root = await send(gone);
      await chat.sql`delete from users where id = ${gone}`;
      const sent = await reply(eka, root.id);
      expect(await followers(root.id)).toEqual({ [eka]: sent.id });
    });
  });

  describe("mentions", () => {
    it("stores those who may open the channel, once, and not the author", async () => {
      const sent = await send(
        dana,
        `${at(eka, "Eka")} @Eka @Finn ${at(outsider, "Omar")} @Omar ${at(dana, "Dana")}`
      );
      expect(await mentionsOf(sent.id)).toEqual([eka, finn].sort());
      expect(await countOf(eka)).toBe(1);
    });

    it("never takes a longer name for a shorter one", async () => {
      const ana = await chat.addUser("admin", "Ana");
      // Not in the project, but it is who the text names.
      await chat.addUser("engineer", "Ana Maria");
      const sent = await send(dana, "@Ana Maria");
      expect(await mentionsOf(sent.id)).toEqual([]);
      expect(await mentionsOf((await send(dana, "@Ana")).id)).toEqual([ana]);
    });

    it("leaves out a deactivated account", async () => {
      const left = await chat.addUser("admin", "Lena");
      await chat.sql`update users set banned = true where id = ${left}`;
      const sent = await send(dana, at(left, "Lena"));
      expect(await mentionsOf(sent.id)).toEqual([]);
    });
  });

  describe("editing", () => {
    it("changes the text and rewrites the mentions", async () => {
      const sent = await send(dana, at(eka, "Eka"));
      const edited = await ok(dana, "edit-message", {
        id: sent.id,
        body: ` ${at(finn, "Finn")} ${at(outsider, "Omar")} `,
      });
      expect(edited).toEqual({
        ...sent,
        body: `${at(finn, "Finn")} ${at(outsider, "Omar")}`,
        editedAt: expect.any(String),
      });
      expect(await mentionsOf(sent.id)).toEqual([finn]);
      expect(await countOf(eka)).toBe(0);
    });

    it("leaves a message whose text is the same alone", async () => {
      const sent = await send(dana, "Same");
      expect(
        await ok(dana, "edit-message", { id: sent.id, body: "Same " })
      ).toEqual(sent);
    });

    it("makes someone an edited reply now mentions follow from there", async () => {
      const root = await send(dana);
      const before = await reply(eka, root.id);
      const sent = await reply(eka, root.id);
      await reply(eka, root.id);
      await ok(eka, "edit-message", { id: sent.id, body: at(finn, "Finn") });
      expect((await followers(root.id))[finn]).toBe(before.id);
      expect(await countOf(finn)).toBe(2);
    });

    it("makes someone an edited first message now mentions follow its thread", async () => {
      const root = await send(dana);
      await ok(dana, "edit-message", { id: root.id, body: at(finn, "Finn") });
      expect(await followers(root.id)).toEqual({});
      await reply(eka, root.id);
      const newest = await reply(eka, root.id);
      await ok(dana, "edit-message", { id: root.id, body: at(admin, "Ada") });
      expect((await followers(root.id))[admin]).toBe(newest.id);
      // The mention itself; the replies before it are not new to them.
      expect(await countOf(admin)).toBe(1);
      await reply(eka, root.id);
      expect(await countOf(admin)).toBe(2);
    });

    it("refuses a deleted message, and one deleted meanwhile", async () => {
      const root = await send(dana);
      await reply(eka, root.id);
      await remove(dana, root.id);
      const answer = await chat.post(dana, "edit-message", {
        id: root.id,
        body: "Back",
      });
      expect([answer.status, answer.body.code]).toEqual([
        409,
        "chatMessageDeleted",
      ]);
      expect((await messageRow(root.id))?.body).toBe("");

      const other = await send(dana);
      let editing: ReturnType<typeof chat.post> | undefined;
      await chat.sql.begin(async (tx) => {
        await tx`select 1 from chat_conversations where id = ${channel.id}
          for no key update`;
        editing = chat.post(dana, "edit-message", { id: other.id, body: "x" });
        await waiting(1);
        await tx`delete from chat_messages where id = ${other.id}`;
      });
      expect((await editing)?.status).toBe(404);
    });
  });

  describe("deleting", () => {
    it("removes a message without replies", async () => {
      const sent = await send(dana, at(eka, "Eka"));
      await ok(eka, "add-reaction", { id: sent.id, emoji: "👍" });
      expect(await remove(dana, sent.id)).toEqual({ removed: true });
      expect(await messageIds()).toEqual([]);
      const again = await chat.post(dana, "delete-message", { id: sent.id });
      expect(again.status).toBe(404);
    });

    it("keeps one with replies, without its text, mentions and reactions", async () => {
      const root = await send(dana, `Secret ${at(eka, "Eka")}`);
      const kept = await reply(eka, root.id, at(finn, "Finn"));
      await ok(eka, "add-reaction", { id: root.id, emoji: "👍" });
      await ok(eka, "add-reaction", { id: kept.id, emoji: "👍" });
      expect(await remove(dana, root.id)).toEqual({ removed: false });
      expect(await messageRow(root.id)).toMatchObject({ body: "" });
      expect((await messageRow(root.id))?.deleted_at).not.toBeNull();
      expect(await mentionsOf(root.id)).toEqual([]);
      expect(await mentionsOf(kept.id)).toEqual([finn]);
      expect(
        await chat.sql`select message_id from chat_reactions
          where message_id in (${root.id}, ${kept.id})`
      ).toEqual([{ message_id: kept.id }]);
      const again = await chat.post(dana, "delete-message", { id: root.id });
      expect([again.status, again.body.code]).toEqual([
        409,
        "chatMessageDeleted",
      ]);
    });

    it("removes a deleted root with its last reply, and a live one never", async () => {
      const root = await send(dana);
      const first = await reply(eka, root.id);
      const last = await reply(finn, root.id);
      await remove(dana, root.id);
      expect(await remove(eka, first.id)).toEqual({ removed: true });
      expect(await messageIds()).toEqual([root.id, last.id]);
      expect(await remove(finn, last.id)).toEqual({ removed: true });
      expect(await messageIds()).toEqual([]);

      const live = await send(dana);
      await remove(eka, (await reply(eka, live.id)).id);
      expect(await messageIds()).toEqual([live.id]);
    });

    it("never takes a reply with it that arrives at the same moment", async () => {
      for (const replyFirst of [true, false]) {
        const root = await send(dana);
        const nonce = crypto.randomUUID();
        const replying = () =>
          chat.post(
            eka,
            "send-message",
            input("Reply", { rootId: root.id, nonce })
          );
        const deleting = () =>
          chat.post(dana, "delete-message", { id: root.id });
        const started: ReturnType<typeof chat.post>[] = [];
        await chat.sql.begin(async (tx) => {
          await tx`select 1 from chat_conversations where id = ${channel.id}
            for no key update`;
          const order = replyFirst
            ? [replying, deleting]
            : [deleting, replying];
          for (const [i, start] of order.entries()) {
            started.push(start());
            await waiting(i + 1);
          }
        });
        const [first, second] = await Promise.all(started);
        const stored = await chat.sql`select 1 from chat_messages
          where nonce = ${nonce}`;
        if (replyFirst) {
          expect(first?.status).toBe(200);
          expect(second?.body).toEqual({ removed: false });
          expect(stored).toHaveLength(1);
        } else {
          expect(first?.body).toEqual({ removed: true });
          expect(second?.status).toBe(404);
          expect(stored).toHaveLength(0);
        }
      }
    });

    it("records an administrator's delete without the text", async () => {
      const entries = () =>
        chat.sql`select actor_id, action, entity_type, entity_id, data
          from activity_log where action like 'chat.%' order by created_at`;
      const own = await send(dana, "Mine");
      await remove(dana, own.id);
      const adminOwn = await send(admin, "Mine");
      await remove(admin, adminOwn.id);
      expect(await entries()).toEqual([]);

      const sent = await send(dana, "hunter2");
      expect(await remove(admin, sent.id)).toEqual({ removed: true });
      const general = await chat.generalId();
      const inGeneral = await chat.addMessage(general, {
        author: null,
        body: "hunter2",
      });
      await remove(admin, inGeneral);
      const rows = await entries();
      expect(rows).toEqual([
        {
          actor_id: admin,
          action: "chat.messageDeleted",
          entity_type: "chatConversation",
          entity_id: channel.id,
          data: {
            author: "Dana",
            project: `Project KEY${keys}`,
            key: `KEY${keys}`,
          },
        },
        {
          actor_id: admin,
          action: "chat.messageDeleted",
          entity_type: "chatConversation",
          entity_id: general,
          data: {},
        },
      ]);
      expect(JSON.stringify(rows)).not.toContain("hunter2");
    });
  });

  describe("while an account is being deleted", () => {
    /** Runs the write while the account's row is locked, then deletes it. */
    const during = async (
      user: string,
      write: () => ReturnType<typeof chat.post>
    ) => {
      let writing: ReturnType<typeof chat.post> | undefined;
      await chat.sql.begin(async (tx) => {
        await tx`select 1 from users where id = ${user} for update`;
        writing = write();
        await waiting(1);
        await tx`delete from users where id = ${user}`;
      });
      const answer = await writing;
      if (!answer) throw new Error("not written");
      return answer;
    };
    let gone: string;
    beforeEach(async () => {
      gone = await chat.addUser("admin");
    });

    it("stores a reply to them", async () => {
      const root = await send(gone);
      const answer = await during(gone, () =>
        chat.post(eka, "send-message", input("Reply", { rootId: root.id }))
      );
      expect(answer.status).toBe(200);
      expect(await followers(root.id)).toEqual({ [eka]: answer.body.id });
    });

    it("stores a reply that mentions them, or whose root does", async () => {
      const root = await send(dana, at(gone, "Gone"));
      const answer = await during(gone, () =>
        chat.post(
          eka,
          "send-message",
          input(at(gone, "Gone"), { rootId: root.id })
        )
      );
      expect(answer.status).toBe(200);
      expect(await mentionsOf(answer.body.id)).toEqual([]);
      expect(Object.keys(await followers(root.id)).sort()).toEqual(
        [dana, eka].sort()
      );
    });

    it("deletes the last reply together with their deleted message", async () => {
      const root = await send(gone);
      const last = await reply(eka, root.id);
      await remove(gone, root.id);
      const answer = await during(gone, () =>
        chat.post(eka, "delete-message", { id: last.id })
      );
      expect(answer).toEqual({ status: 200, body: { removed: true } });
      expect(await messageIds()).toEqual([]);
    });

    it("answers their own message and reaction as gone", async () => {
      const root = await send(gone);
      const sending = await during(gone, () =>
        chat.post(gone, "send-message", input("Mine", { rootId: root.id }))
      );
      expect(sending.status).toBe(404);
      const other = await chat.addUser("admin");
      const own = await send(other);
      const reacting = await during(other, () =>
        chat.post(other, "add-reaction", { id: own.id, emoji: "👍" })
      );
      expect(reacting.status).toBe(404);
    });

    it("edits a message that mentions them", async () => {
      const sent = await send(dana, at(gone, "Gone"));
      const answer = await during(gone, () =>
        chat.post(dana, "edit-message", {
          id: sent.id,
          body: `Changed ${at(gone, "Gone")}`,
        })
      );
      expect(answer.status).toBe(200);
      expect(await mentionsOf(sent.id)).toEqual([]);
    });

    it("deletes their last reply under their own deleted message", async () => {
      const root = await send(gone);
      const last = await reply(gone, root.id);
      await remove(gone, root.id);
      const answer = await during(gone, () =>
        chat.post(admin, "delete-message", { id: last.id })
      );
      expect(answer.body).toEqual({ removed: true });
      expect(await messageIds()).toEqual([]);
    });
  });

  it("deletes nothing when it cannot be recorded", async () => {
    const sent = await send(dana);
    await chat.sql`alter table activity_log add constraint refuse_chat
      check (action not like 'chat.%') not valid`;
    const answer = await chat.post(admin, "delete-message", { id: sent.id });
    await chat.sql`alter table activity_log drop constraint refuse_chat`;
    expect(answer.status).toBe(500);
    expect(await messageIds()).toEqual([sent.id]);
  });

  it("shows the browser's id of a message to its author only", async () => {
    const first = input("Hello");
    const root = await ok(dana, "send-message", first);
    expect(root.nonce).toBe(first.nonce);
    const answer = input("Reply", { rootId: root.id });
    const sent = await ok(eka, "send-message", answer);
    expect(sent.nonce).toBe(answer.nonce);
    const noncesFor = async (user: string) => {
      const get = async (path: string) => (await chat.get(user, path)).body;
      const page = await get(`get-messages?conversationId=${channel.id}`);
      const thread = await get(`get-thread?rootId=${root.id}`);
      const one = await get(`get-message?id=${root.id}`);
      const threads = await get("list-threads");
      const listed = threads.threads.find(
        (t: { root: ChatMessage }) => t.root.id === root.id
      );
      return [
        page.messages[0].nonce,
        thread.root.nonce,
        thread.messages[0].nonce,
        one.nonce,
        listed?.root.nonce,
      ];
    };
    const { nonce } = first;
    expect(await noncesFor(dana)).toEqual([nonce, nonce, null, nonce, nonce]);
    expect(await noncesFor(eka)).toEqual([
      null,
      null,
      answer.nonce,
      null,
      null,
    ]);
    expect(await noncesFor(admin)).toEqual([null, null, null, null, undefined]);
    const edited = await ok(dana, "edit-message", { id: root.id, body: "New" });
    expect(edited.nonce).toBe(nonce);
  });

  describe("reacting", () => {
    it("adds an emoji once and takes back only one's own", async () => {
      const { id } = await send(dana);
      await ok(dana, "add-reaction", { id, emoji: "❤" });
      await ok(eka, "add-reaction", { id, emoji: "❤️" });
      expect(await ok(eka, "add-reaction", { id, emoji: "❤️" })).toEqual([
        { emoji: "❤️", count: 2, mine: true, names: ["Dana", "Eka"] },
      ]);
      expect(await ok(eka, "remove-reaction", { id, emoji: "❤" })).toEqual([
        { emoji: "❤️", count: 1, mine: false, names: ["Dana"] },
      ]);
      expect(await ok(eka, "remove-reaction", { id, emoji: "❤" })).toHaveLength(
        1
      );
    });

    it("refuses a deleted message, also one deleted meanwhile", async () => {
      const root = await send(dana);
      await reply(eka, root.id);
      let reacting: ReturnType<typeof chat.post> | undefined;
      await chat.sql.begin(async (tx) => {
        await tx`update chat_messages set body = '', deleted_at = now()
          where id = ${root.id}`;
        reacting = chat.post(eka, "add-reaction", { id: root.id, emoji: "👍" });
        await waiting(1);
      });
      const answers = [
        await reacting,
        await chat.post(eka, "add-reaction", { id: root.id, emoji: "👍" }),
      ];
      for (const answer of answers) {
        expect([answer?.status, answer?.body.code]).toEqual([
          409,
          "chatMessageDeleted",
        ]);
      }
      expect(
        await ok(eka, "remove-reaction", { id: root.id, emoji: "👍" })
      ).toEqual([]);
    });
  });

  describe("read markers", () => {
    const read = (user: string, messageId: string) =>
      ok(user, "mark-read", { conversationId: channel.id, messageId });

    it("moves forward only, also when two devices answer at once", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) ids.push((await send(dana)).id);
      await read(eka, ids[2] ?? "");
      expect(await markerOf(eka)).toBe(ids[2]);
      await read(eka, ids[0] ?? "");
      expect(await markerOf(eka)).toBe(ids[2]);
      await Promise.all([...ids].reverse().map((id) => read(eka, id)));
      expect(await markerOf(eka)).toBe(ids[4]);
    });

    it("never passes the newest message of the channel itself", async () => {
      const first = await send(dana);
      const second = await send(dana);
      const inThread = await reply(dana, first.id);
      const elsewhere = await chat.addMessage(await chat.generalId(), {
        author: dana,
      });
      for (const id of [
        inThread.id,
        elsewhere,
        "ffffffff-ffff-7fff-bfff-ffffffffffff",
      ]) {
        await read(eka, id);
        expect(await markerOf(eka)).toBe(second.id);
      }
      // A message that is gone marks the ones before it.
      const third = await send(dana);
      const fourth = await send(dana);
      await remove(dana, fourth.id);
      await read(eka, fourth.id);
      expect(await markerOf(eka)).toBe(third.id);
    });

    it("never starts before the last 7 days", async () => {
      const DAY = 24;
      const add = (days: number, root?: string) =>
        chat.addMessage(channel.id, {
          author: dana,
          hoursAgo: days * DAY,
          mentions: root ? [] : [eka],
          root,
        });
      const [oldest, older] = [await add(20), await add(10)];
      await add(3);
      expect(await countOf(eka)).toBe(1);
      await read(eka, oldest);
      expect(await countOf(eka)).toBe(1);
      // A marker that is there moves to where it is told.
      await chat.setRead(channel.id, eka, { lastReadId: oldest });
      await read(eka, older);
      expect(await markerOf(eka)).toBe(older);

      const first = await add(20, oldest);
      await add(10, oldest);
      await add(3, oldest);
      await chat.follow(oldest, finn);
      expect(await countOf(finn)).toBe(1);
      await ok(finn, "mark-thread-read", { rootId: oldest, messageId: first });
      expect(await countOf(finn)).toBe(1);
    });

    it("answers 404 when the project is deleted meanwhile", async () => {
      const root = await send(dana);
      const last = await reply(eka, root.id);
      const conversationId = channel.id;
      const writes: [string, object][] = [
        ["mark-read", { conversationId, messageId: root.id }],
        ["mark-thread-read", { rootId: root.id, messageId: last.id }],
        ["set-muted", { conversationId, muted: true }],
      ];
      const started: ReturnType<typeof chat.post>[] = [];
      await chat.sql.begin(async (tx) => {
        await tx`delete from projects where id = ${channel.project}`;
        for (const [path, body] of writes) {
          started.push(chat.post(admin, path, body));
          await waiting(started.length);
        }
      });
      for (const { status } of await Promise.all(started)) {
        expect(status).toBe(404);
      }
    });

    it("reads a thread apart from its channel", async () => {
      const root = await send(dana);
      const first = await reply(eka, root.id);
      const second = await reply(eka, root.id);
      await read(dana, second.id);
      expect(await countOf(dana)).toBe(2);
      const readThread = (user: string, messageId: string, rootId = root.id) =>
        ok(user, "mark-thread-read", { rootId, messageId });
      await readThread(dana, "ffffffff-ffff-7fff-bfff-ffffffffffff");
      expect((await followers(root.id))[dana]).toBe(second.id);
      await readThread(dana, first.id);
      await readThread(dana, root.id);
      expect((await followers(root.id))[dana]).toBe(second.id);
      expect(await countOf(dana)).toBe(0);
      // Reading a thread does not make anybody follow it.
      await readThread(finn, second.id);
      expect(Object.keys(await followers(root.id)).sort()).toEqual(
        [dana, eka].sort()
      );
      const notRoot = await chat.post(dana, "mark-thread-read", {
        rootId: first.id,
        messageId: second.id,
      });
      expect(notRoot.status).toBe(404);
    });

    it("mutes and unmutes without touching the marker", async () => {
      const mute = (muted: boolean) =>
        ok(eka, "set-muted", { conversationId: channel.id, muted });
      const muted = async () => {
        const { body } = await chat.get(eka, "list-conversations");
        const found = body.find(
          (c: ChatConversationSummary) => c.id === channel.id
        );
        return [found.muted, found.unread];
      };
      const sent = await send(dana);
      expect(await muted()).toEqual([false, true]);
      await mute(true);
      expect(await muted()).toEqual([true, false]);
      await mute(false);
      expect(await muted()).toEqual([false, true]);
      await read(eka, sent.id);
      await mute(true);
      expect(await markerOf(eka)).toBe(sent.id);
      await read(eka, sent.id);
      expect(await muted()).toEqual([true, false]);
    });
  });
});
