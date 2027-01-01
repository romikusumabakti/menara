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
import type {
  ChatConversationSummary,
  ChatMessage,
  ChatPerson,
  ChatThreadList,
  ChatThreadPage,
} from "@/lib/chat/types";
import { mentionLink } from "@/lib/mentions";
import { setRateLimitConnectionForTests } from "@/lib/rate-limit";
import {
  type ChatScratch,
  chatScratchEnabled,
  createChatScratch,
} from "@/tests/support/chat-scratch";

// Direct conversations of team chat, through the routes on a real Postgres
// (tests/support/chat-scratch.ts): starting one, what counts as unread, and
// what becomes of it when a member leaves. Who may open one is in
// chat-access and chat-write-api, live events in chat-live. Every test gets
// its own people.
//
//   CHAT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/chat-direct-scratch.test.ts

const DAY = 24;
const MISSING = "01900000-0000-7000-8000-00000000dead";
const NOT_FOUND = { status: 404, body: { error: "Not Found" } };

describe.skipIf(!chatScratchEnabled)("direct conversations", () => {
  let chat: ChatScratch;
  let admin: string;
  let dana: string;
  let eka: string;
  let finn: string;

  beforeAll(async () => {
    chat = await createChatScratch();
  }, 120_000);
  afterAll(() => chat?.drop());
  beforeEach(async () => {
    const tag = crypto.randomUUID().slice(0, 8);
    admin = await chat.addUser("admin", `Ada ${tag}`);
    dana = await chat.addUser("engineer", `Dana ${tag}`);
    eka = await chat.addUser("staff", `Eka ${tag}`);
    finn = await chat.addUser("observer", `Finn ${tag}`);
  });
  afterEach(() => setRateLimitConnectionForTests(undefined));

  const ok = async (user: string, path: string, body: object) => {
    const answer = await chat.post(user, path, body);
    expect(answer.status, `${path} ${JSON.stringify(answer.body)}`).toBe(200);
    return answer.body;
  };
  const read = async <T>(user: string, path: string): Promise<T> => {
    const { status, body } = await chat.get(user, path);
    expect(status, `${path} ${JSON.stringify(body)}`).toBe(200);
    return body;
  };
  const start = async (user: string, ...userIds: string[]): Promise<string> =>
    (await ok(user, "start-direct", { userIds })).id;
  const input = (conversationId: string, body = "Hello", rest = {}) => ({
    conversationId,
    body,
    nonce: crypto.randomUUID(),
    ...rest,
  });
  const send = (
    user: string,
    conversationId: string,
    body?: string,
    rest?: object
  ): Promise<ChatMessage> =>
    ok(user, "send-message", input(conversationId, body, rest));
  const list = (user: string) =>
    read<ChatConversationSummary[]>(user, "list-conversations");
  const listed = async (user: string, id: string) =>
    (await list(user)).find((c) => c.id === id);
  const countOf = async (user: string, id: string) => {
    const found = await listed(user, id);
    return found && { unread: found.unread, count: found.count };
  };
  const refused = async (user: string, path: string, body: object) => {
    const answer = await chat.post(user, path, body);
    return [answer.status, answer.body.code];
  };
  const ban = (user: string, banned = true, expires: string | null = null) =>
    chat.sql`update users set banned = ${banned}, ban_expires = ${expires}
      where id = ${user}`;
  const nameOf = async (user: string) =>
    (await chat.sql`select name from users where id = ${user}`)[0]?.name;
  /** Until so many of the app's queries wait for a lock. */
  const waiting = (count: number) =>
    vi.waitFor(async () => {
      const blocked = await chat.sql`select 1 from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`;
      expect(blocked).toHaveLength(count);
    });

  describe("starting", () => {
    it("is one conversation per set of people, in any order and case", async () => {
      const id = await start(dana, eka, finn);
      expect(await start(dana, finn, eka)).toBe(id);
      expect(await start(finn, dana, eka)).toBe(id);
      expect(await start(eka, finn.toUpperCase(), dana, finn)).toBe(id);
      expect(await start(dana, eka)).not.toBe(id);
      const rows = await chat.sql`select user_id from chat_members
        where conversation_id = ${id}`;
      expect(rows.map((row) => row.user_id).sort()).toEqual(
        [dana, eka, finn].sort()
      );
    });

    it("is one conversation when several start it at the same moment", async () => {
      const ids = await Promise.all([
        ...Array.from({ length: 4 }, () => start(dana, eka, finn)),
        ...Array.from({ length: 4 }, () => start(eka, finn, dana)),
      ]);
      expect(new Set(ids).size).toBe(1);
      expect(
        await chat.sql`select 1 from chat_members
          where conversation_id = ${ids[0] ?? ""}`
      ).toHaveLength(3);
    });

    it("waits for the one that is being stored, and answers it", async () => {
      const key = [dana, eka].sort().join(",");
      let answer: Promise<string> | undefined;
      const id = await chat.sql.begin(async (tx) => {
        const [row] = await tx`insert into chat_conversations (kind, people_key)
          values ('direct', ${key}) returning id`;
        answer = start(eka, dana);
        await waiting(1);
        for (const user of [dana, eka]) {
          await tx`insert into chat_members (conversation_id, user_id)
            values (${row?.id}, ${user})`;
        }
        return row?.id;
      });
      expect(await answer).toBe(id);
    });

    it("takes 1 to 7 others", async () => {
      const others: string[] = [];
      for (let i = 0; i < 8; i++) others.push(await chat.addUser());
      for (const userIds of [[], others, ["junk"]]) {
        const answer = await chat.post(dana, "start-direct", { userIds });
        expect(answer.status).toBe(400);
      }
      const id = await start(dana, ...others.slice(0, 7));
      await send(dana, id);
      expect((await listed(dana, id))?.people).toHaveLength(7);
    });

    it("refuses a banned, unknown or own id with one and the same answer", async () => {
      await ban(finn);
      const answers = [];
      for (const id of [finn, MISSING, dana]) {
        answers.push(
          await chat.post(dana, "start-direct", { userIds: [eka, id] })
        );
      }
      expect(answers[0]).toMatchObject({
        status: 400,
        body: { code: "chatPersonUnavailable" },
      });
      expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
      expect(
        await chat.sql`select 1 from chat_members where user_id = ${dana}`
      ).toHaveLength(0);
      // A ban that is over is none.
      await ban(finn, true, "2026-01-01");
      await start(dana, finn);
    });

    it("refuses somebody whose account is being deleted", async () => {
      let answer: ReturnType<typeof chat.post> | undefined;
      await chat.sql.begin(async (tx) => {
        await tx`delete from users where id = ${eka}`;
        answer = chat.post(dana, "start-direct", { userIds: [eka, finn] });
        await waiting(1);
      });
      expect((await answer)?.body.code).toBe("chatPersonUnavailable");
    });

    it("is started in one's own session only", async () => {
      const { accessScopeForUser } = await import("@/lib/access-scope");
      const { startDirectFor } = await import("@/server/services/chat");
      // An agent's scope has no session.
      const scope = await accessScopeForUser(dana);
      await expect(startDirectFor(scope, [eka])).rejects.toMatchObject({
        status: 404,
      });
      await expect(
        startDirectFor({ ...scope, isActingAs: true }, [eka])
      ).rejects.toMatchObject({ status: 403, code: "chatImpersonation" });
      expect(
        await chat.sql`select 1 from chat_members where user_id = ${dana}`
      ).toHaveLength(0);
    });

    it("has a quota a minute, and none for an administrator acting as someone", async () => {
      const cookie = await chat.signIn(dana, admin);
      expect(
        await chat.post({ cookie }, "start-direct", { userIds: [eka] })
      ).toMatchObject({ status: 403, body: { code: "chatImpersonation" } });
      const names: string[] = [];
      const chain = {
        incrby: (key: string) => {
          names.push(key);
          return chain;
        },
        expire: () => chain,
        exec: async (): Promise<[null, number][]> => [[null, 1000]],
      };
      setRateLimitConnectionForTests({ multi: () => chain });
      const answer = await chat.post(dana, "start-direct", { userIds: [eka] });
      expect(answer).toMatchObject({
        status: 429,
        body: {
          code: "chatStartRateLimited",
          params: { retryAfterSeconds: expect.any(Number) },
        },
      });
      expect(names).toEqual([
        expect.stringContaining(`chat:start-direct:${dana}:`),
      ]);
    });

    it("offers active accounts without oneself, and nothing private", async () => {
      const found = await read<ChatPerson[]>(eka, "list-candidates");
      const ids = found.map((p) => p.id);
      expect(ids).toEqual(expect.arrayContaining([admin, dana, finn]));
      expect(ids).not.toContain(eka);
      const names = found.map((p) => p.name.toLowerCase());
      expect(names).toEqual([...names].sort());
      for (const person of found) {
        expect(Object.keys(person).sort()).toEqual([
          "id",
          "image",
          "name",
          "status",
        ]);
      }
      await ban(finn);
      await ban(dana, true, "2026-01-01");
      const now = (await read<ChatPerson[]>(eka, "list-candidates")).map(
        (p) => p.id
      );
      expect(now).not.toContain(finn);
      expect(now).toContain(dana);
    });
  });

  describe("the list", () => {
    it("shows one from its first message on, to its members only", async () => {
      const id = await start(dana, eka, finn);
      for (const user of [dana, eka, finn]) {
        expect(await listed(user, id)).toBeUndefined();
      }
      // At its address it is there.
      expect(
        (await chat.get(eka, `get-messages?conversationId=${id}`)).status
      ).toBe(200);
      const sent = await send(dana, id);
      expect(await listed(eka, id)).toEqual({
        id,
        kind: "direct",
        project: null,
        people: [
          {
            id: dana,
            name: await nameOf(dana),
            image: null,
            status: null,
          },
          {
            id: finn,
            name: await nameOf(finn),
            image: null,
            status: null,
          },
        ],
        deletedCount: 0,
        readOnly: null,
        muted: false,
        unread: true,
        count: 1,
        lastReadId: null,
        lastMessageAt: sent.createdAt,
      });
      expect(await countOf(dana, id)).toEqual({ unread: false, count: 0 });
      expect(await listed(admin, id)).toBeUndefined();
      // And no longer once nothing is left of it.
      await ok(dana, "delete-message", { id: sent.id });
      expect(await listed(eka, id)).toBeUndefined();
    });

    it("keeps one whose only message is deleted but has replies", async () => {
      const id = await start(dana, eka);
      const root = await send(dana, id);
      await send(eka, id, "Reply", { rootId: root.id });
      await ok(dana, "delete-message", { id: root.id });
      expect(await countOf(dana, id)).toEqual({ unread: false, count: 1 });
      expect(await countOf(eka, id)).toEqual({ unread: false, count: 0 });
    });

    it("says nothing about people in a channel", async () => {
      const general = (await list(dana)).find((c) => c.kind === "general");
      expect(general).toMatchObject({
        people: [],
        deletedCount: 0,
        readOnly: null,
      });
    });

    it("names as people those who may still read, for mentions", async () => {
      const id = await start(dana, eka, finn);
      await ban(finn);
      const people = await read<ChatPerson[]>(
        dana,
        `list-people?conversationId=${id}`
      );
      expect(people.map((p) => p.id)).toEqual([dana, eka]);
    });
  });

  describe("unread", () => {
    it("counts messages and replies, to a thread started before one looked too", async () => {
      const id = await start(dana, eka, finn);
      const root = await send(dana, id);
      await send(eka, id, "Reply", { rootId: root.id });
      await send(eka, id, "Reply", { rootId: root.id });
      await send(finn, id);
      expect(await countOf(dana, id)).toEqual({ unread: true, count: 3 });
      expect(await countOf(eka, id)).toEqual({ unread: true, count: 2 });
      // Never opened it, and follows the thread from its first reply.
      expect(await countOf(finn, id)).toEqual({ unread: true, count: 3 });
      const threads = await read<ChatThreadList>(finn, "list-threads");
      expect(threads.threads.map((t) => [t.conversationId, t.unread])).toEqual([
        [id, 2],
      ]);
      // Reading the conversation leaves the thread, as in a channel.
      const last = await send(dana, id);
      await ok(finn, "mark-read", { conversationId: id, messageId: last.id });
      expect(await countOf(finn, id)).toEqual({ unread: false, count: 2 });
      const thread = await read<ChatThreadPage>(
        finn,
        `get-thread?rootId=${root.id}`
      );
      await ok(finn, "mark-thread-read", {
        rootId: root.id,
        messageId: thread.messages.at(-1)?.id,
      });
      expect(await countOf(finn, id)).toEqual({ unread: false, count: 0 });
    });

    it("counts a mention once, and stops at 100", async () => {
      const id = await start(dana, eka);
      await send(dana, id, mentionLink(eka, "Eka"));
      expect(await countOf(eka, id)).toEqual({ unread: true, count: 1 });
      await chat.sql`insert into chat_messages
        (conversation_id, author_id, body, nonce)
        select ${id}, ${dana}, 'Hello', gen_random_uuid()
        from generate_series(1, 150)`;
      expect(await countOf(eka, id)).toEqual({ unread: true, count: 100 });
    });

    it("counts everything without a marker, not only 7 days", async () => {
      const id = await start(dana, eka);
      const old = [30, 20, 10].map((days) => days * DAY);
      const ids: string[] = [];
      for (const hoursAgo of old) {
        ids.push(await chat.addMessage(id, { author: dana, hoursAgo }));
      }
      expect(await countOf(eka, id)).toEqual({ unread: true, count: 3 });
      // The first marker does not pass the ones in between either.
      await ok(eka, "mark-read", { conversationId: id, messageId: ids[0] });
      expect(await countOf(eka, id)).toEqual({ unread: true, count: 2 });
      expect((await listed(eka, id))?.lastReadId).toBe(ids[0]);
    });

    it("is silent when muted, mentions included", async () => {
      const id = await start(dana, eka);
      await ok(eka, "set-muted", { conversationId: id, muted: true });
      const mention = mentionLink(eka, "Eka");
      const root = await send(dana, id, mention);
      await send(dana, id, mention, { rootId: root.id });
      expect(await listed(eka, id)).toMatchObject({
        muted: true,
        unread: false,
        count: 0,
      });
      const threads = await read<ChatThreadList>(eka, "list-threads");
      expect(threads.threads.map((t) => t.unread)).toEqual([0]);
      await ok(eka, "set-muted", { conversationId: id, muted: false });
      expect(await countOf(eka, id)).toEqual({ unread: true, count: 2 });
    });
  });

  describe("when a member leaves", () => {
    it("is read-only once nobody else is active, and writable again after", async () => {
      const id = await start(dana, eka, finn);
      const root = await send(dana, id);
      const theirs = await send(eka, id);
      await ban(finn);
      expect((await listed(dana, id))?.readOnly).toBeNull();
      const kept = input(id, "Stored before");
      const stored = await ok(dana, "send-message", kept);

      await ban(eka);
      expect(await listed(dana, id)).toMatchObject({
        readOnly: "noOneLeft",
        people: [{ id: eka }, { id: finn }],
        deletedCount: 0,
      });
      const writes: [string, object][] = [
        ["send-message", input(id)],
        ["send-message", input(id, "Reply", { rootId: root.id })],
        ["edit-message", { id: root.id, body: "Changed" }],
        ["delete-message", { id: theirs.id }],
        ["add-reaction", { id: theirs.id, emoji: "👍" }],
        ["remove-reaction", { id: theirs.id, emoji: "👍" }],
      ];
      for (const [path, body] of writes) {
        expect(await refused(dana, path, body), path).toEqual([
          403,
          "chatNoOneLeft",
        ]);
      }
      // The retry of a message that was stored is no new one.
      expect(await ok(dana, "send-message", kept)).toEqual(stored);
      // One's own message can go, but nobody deletes it as them.
      const cookie = await chat.signIn(dana, admin);
      expect(
        await chat.post({ cookie }, "delete-message", { id: stored.id })
      ).toEqual(NOT_FOUND);
      expect(await ok(dana, "delete-message", { id: stored.id })).toEqual({
        removed: true,
      });
      // Reading goes on, and so does what is only one's own.
      await read(dana, `get-thread?rootId=${root.id}`);
      await ok(dana, "mark-read", { conversationId: id, messageId: theirs.id });
      await ok(dana, "set-muted", { conversationId: id, muted: true });

      await ban(eka, false);
      expect((await listed(dana, id))?.readOnly).toBeNull();
      await send(dana, id);
    });

    it("keeps the messages of a deleted account, and never reopens it for the rest", async () => {
      const id = await start(dana, eka, finn);
      const pair = await start(dana, eka);
      await send(finn, id);
      await chat.sql`delete from users where id = ${finn}`;
      expect(await listed(dana, id)).toMatchObject({
        people: [{ id: eka }],
        deletedCount: 1,
        readOnly: null,
      });
      const page = await read<{ messages: ChatMessage[] }>(
        dana,
        `get-messages?conversationId=${id}`
      );
      expect(page.messages).toMatchObject([{ author: null, body: "Hello" }]);
      // Those two have their own one.
      expect(await start(dana, eka)).toBe(pair);

      await send(dana, pair);
      await chat.sql`delete from users where id = ${eka}`;
      for (const conversation of [id, pair]) {
        expect(await listed(dana, conversation)).toMatchObject({
          people: [],
          readOnly: "noOneLeft",
        });
      }
    });

    it("starts a new one with who remains when they had none", async () => {
      const id = await start(dana, eka, finn);
      await send(dana, id);
      await chat.sql`delete from users where id = ${finn}`;
      const next = await start(dana, eka);
      expect(next).not.toBe(id);
      const page = await read<{ messages: ChatMessage[] }>(
        dana,
        `get-messages?conversationId=${next}`
      );
      expect(page.messages).toEqual([]);
    });

    it("stores a reply while another member's account is being deleted", async () => {
      const id = await start(dana, eka, finn);
      const root = await send(dana, id);
      let writing: ReturnType<typeof chat.post> | undefined;
      await chat.sql.begin(async (tx) => {
        await tx`delete from users where id = ${finn}`;
        writing = chat.post(
          eka,
          "send-message",
          input(id, "Reply", { rootId: root.id })
        );
        await waiting(1);
      });
      expect((await writing)?.status).toBe(200);
      const follows = await chat.sql`select user_id from chat_thread_follows
        where root_id = ${root.id}`;
      expect(follows.map((f) => f.user_id).sort()).toEqual([dana, eka].sort());
    });

    it("survives writing and deleting accounts at the same time", async () => {
      for (let i = 0; i < 5; i++) {
        const leaver = await chat.addUser();
        const id = await start(dana, eka, leaver);
        const root = await send(leaver, id);
        await send(leaver, id, "Reply", { rootId: root.id });
        const answers = await Promise.all([
          ...[dana, eka, dana, eka].map((user) =>
            chat.post(
              user,
              "send-message",
              input(id, "Reply", { rootId: root.id })
            )
          ),
          chat.post(eka, "add-reaction", { id: root.id, emoji: "👍" }),
          chat.post(dana, "start-direct", { userIds: [eka, leaver] }),
          chat.sql`delete from users where id = ${leaver}`.then(() => ({
            status: 200,
          })),
        ]);
        const statuses = answers.map((a) => a.status);
        expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
        expect([200, 400]).toContain(statuses[5]);
      }
    });
  });

  it("is moderated by nobody, and leaves nothing in Activity", async () => {
    const before = await chat.sql`select count(*)::int as n from activity_log`;
    const id = await start(dana, admin);
    const sent = await send(dana, id);
    const last = await send(dana, id, "Reply", { rootId: sent.id });
    // A member, and still no administrator of it.
    expect(await refused(admin, "delete-message", { id: last.id })).toEqual([
      403,
      "chatNotAuthor",
    ]);
    const other = await chat.addUser("admin");
    expect(await chat.post(other, "delete-message", { id: last.id })).toEqual(
      NOT_FOUND
    );
    await ok(dana, "edit-message", { id: sent.id, body: "Changed" });
    await ok(admin, "add-reaction", { id: sent.id, emoji: "👍" });
    await ok(dana, "delete-message", { id: last.id });
    expect(await chat.sql`select count(*)::int as n from activity_log`).toEqual(
      before
    );
  });

  it("does not answer a retry with a message of a conversation that is closed to one", async () => {
    const id = await start(dana, eka);
    const sent = input(id, "Secret plan");
    await ok(dana, "send-message", sent);
    const cookie = await chat.signIn(dana, admin);
    const answer = await chat.post({ cookie }, "send-message", {
      ...sent,
      conversationId: await chat.generalId(),
    });
    expect(answer.status).toBe(403);
    expect(JSON.stringify(answer.body)).not.toContain("Secret");
  });
});
