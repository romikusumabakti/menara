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
import type { ChatMessage, ChatNotice } from "@/lib/chat/types";
import { mentionLink } from "@/lib/mentions";
import {
  type ChatScratch,
  chatScratchEnabled,
  createChatScratch,
} from "@/tests/support/chat-scratch";

// Team chat in the bell, and its push: the rows and their counts through the
// routes on a real Postgres (tests/support/chat-scratch.ts). Faked are Valkey
// (what would be announced and queued is kept here, and the tests run the
// queued jobs themselves) and the push service (sendWebPush). The queue itself
// is in chat-push-queue-scratch.test.ts.
//
//   CHAT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/chat-notices-scratch.test.ts

type Push = {
  userId: string;
  conversationId: string;
  rootId: string | null;
  messageId: string;
  subscriptionIds?: string[];
};
const fake = vi.hoisted(() => ({
  bell: [] as string[],
  queued: [] as { name: string; data: unknown; options: unknown }[],
  enqueue: null as null | (() => Promise<void>),
  sent: [] as {
    endpoint: string;
    message: { title: string; body: string; href: string; tag: string };
    options: { urgency: string; topic: string };
  }[],
  statuses: new Map<string, number>(),
  /** The next push finds no keys, or its worker dies as it sends. */
  broken: null as null | "keys" | "send",
  /** Runs once, after a push job read what is unread. */
  onUnread: null as null | (() => PromiseLike<unknown>),
}));
const isBroken = (step: "keys" | "send") => {
  if (fake.broken !== step) return false;
  fake.broken = null;
  return true;
};
vi.mock("@/lib/chat/bus", async (original) => ({
  ...(await original<typeof import("@/lib/chat/bus")>()),
  publishChatEvent: async () => {},
  publishBellChange: async (userIds: string[]) => {
    fake.bell.push(...userIds);
  },
}));
vi.mock("@/lib/queue", async (original) => ({
  ...(await original<typeof import("@/lib/queue")>()),
  enqueueAll: async (
    name: string,
    jobs: { data: unknown; options: unknown }[]
  ) => {
    if (fake.enqueue) return fake.enqueue();
    for (const job of jobs) fake.queued.push({ name, ...job });
  },
}));
vi.mock("@/lib/push/send", async (original) => ({
  ...(await original<typeof import("@/lib/push/send")>()),
  sendWebPush: async (
    { endpoint }: { endpoint: string },
    payload: string,
    options: { urgency: string; topic: string }
  ) => {
    if (isBroken("send")) return new Promise(() => {});
    fake.sent.push({ endpoint, message: JSON.parse(payload), options });
    return { status: fake.statuses.get(endpoint) ?? 201 };
  },
}));
vi.mock("@/lib/chat/notices", async (original) => {
  const real = await original<typeof import("@/lib/chat/notices")>();
  return {
    ...real,
    unreadForPush: async (...args: Parameters<typeof real.unreadForPush>) => {
      const waiting = await real.unreadForPush(...args);
      const then = fake.onUnread;
      fake.onUnread = null;
      await then?.();
      return waiting;
    },
  };
});
vi.mock("@/lib/push/vapid", () => ({
  getVapidKeys: async () => {
    if (isBroken("keys")) throw new Error("no keys");
    return {
      publicKey: "pub",
      privateKey: "priv",
      subject: "https://menara.example.com",
    };
  },
}));

const MISSING = "01900000-0000-7000-8000-00000000dead";

describe.skipIf(!chatScratchEnabled)("chat in the bell", () => {
  let chat: ChatScratch;
  let runPush: typeof import("@/lib/chat/push-job").handleChatPush;
  let sweep: () => Promise<number>;
  let tag: string;
  let admin: string;
  let dana: string;
  let eka: string;
  let finn: string;
  let project: string;
  let channel: string;
  let direct: string;

  beforeAll(async () => {
    chat = await createChatScratch();
    runPush = (await import("@/lib/chat/push-job")).handleChatPush;
    sweep = (await import("@/lib/chat/notices")).sweepChatNotices;
  }, 120_000);
  afterAll(() => chat?.drop());
  beforeEach(async () => {
    tag = crypto.randomUUID().slice(0, 8);
    admin = await chat.addUser("admin", `Ada ${tag}`);
    dana = await chat.addUser("engineer", `Dana ${tag}`);
    eka = await chat.addUser("engineer", `Eka ${tag}`);
    finn = await chat.addUser("engineer", `Finn ${tag}`);
    ({ id: channel, project } = await chat.addChannel(
      `N${tag.slice(0, 5).toUpperCase()}`,
      [dana, eka, finn]
    ));
    direct = await chat.addDirect([dana, eka]);
    for (const user of [dana, eka, finn, admin]) await addDevice(user);
    fake.bell.length = 0;
    fake.queued.length = 0;
    fake.sent.length = 0;
    fake.statuses.clear();
    fake.enqueue = null;
    fake.broken = null;
    fake.onUnread = null;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const addDevice = async (user: string) => {
    await chat.signIn(user);
    const endpoint = `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`;
    await chat.sql`insert into push_subscriptions
      (user_id, session_id, endpoint, p256dh, auth)
      select ${user}, id, ${endpoint}, 'k', 'a' from sessions
      where user_id = ${user} limit 1`;
    return endpoint;
  };
  const nameOf = async (user: string): Promise<string> =>
    (await chat.sql`select name from users where id = ${user}`)[0]?.name;
  const mention = async (user: string) => mentionLink(user, await nameOf(user));

  const cookies = new Map<string, string>();
  type Who = string | { cookie: string };
  const bellRequest = async (who: Who, path: string, body?: object) => {
    let cookie = typeof who === "string" ? cookies.get(who) : who.cookie;
    if (!cookie) {
      cookie = await chat.signIn(who as string);
      cookies.set(who as string, cookie);
    }
    const response = await chat.app.request(`/api/notifications/${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        cookie,
        "Content-Type": "application/json",
        origin: "http://localhost:3000",
      },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  type Row = ChatNotice | { id: string; type: "run_failed"; createdAt: string };
  const all = async (who: Who): Promise<Row[]> => {
    const { status, body } = await bellRequest(who, "list-notifications");
    expect(status).toBe(200);
    return body;
  };
  const rows = async (who: Who): Promise<ChatNotice[]> =>
    (await all(who)).filter((row): row is ChatNotice => "conversation" in row);
  const number = async (who: Who): Promise<number> =>
    (await bellRequest(who, "get-unread-notification-count")).body;
  /** What a person's bell says, in short; the number always agrees. */
  const bell = async (who: Who) => {
    const found = await rows(who);
    expect(await number(who)).toBe(found.length);
    return found.map((row) => [
      row.type,
      row.conversation.id,
      row.rootId,
      row.count,
    ]);
  };

  const ok = async (user: string, path: string, body: object) => {
    const answer = await chat.post(user, path, body);
    expect(answer.status, `${path} ${JSON.stringify(answer.body)}`).toBe(200);
    return answer.body;
  };
  /** Until everything written so far has its notices: they come in order. */
  const settle = async () => {
    const one = await chat.addUser();
    const other = await chat.addUser();
    const conversationId = await chat.addDirect([one, other]);
    await chat.post(one, "send-message", {
      conversationId,
      body: "Settled",
      nonce: crypto.randomUUID(),
    });
    await vi.waitFor(async () => {
      const found =
        await chat.sql`select 1 from chat_notices where user_id = ${other}`;
      expect(found).toHaveLength(1);
    }, 5_000);
    await vi.waitFor(() => expect(fake.bell).toContain(other));
  };
  const send = async (
    user: string,
    conversationId: string,
    body = "Hello",
    rootId?: string
  ): Promise<ChatMessage> => {
    const message = await ok(user, "send-message", {
      conversationId,
      rootId,
      body,
      nonce: crypto.randomUUID(),
    });
    await settle();
    return message;
  };
  const markRead = (user: string, conversationId: string, messageId: string) =>
    ok(user, "mark-read", { conversationId, messageId });
  const markThread = (user: string, rootId: string, messageId: string) =>
    ok(user, "mark-thread-read", { rootId, messageId });
  const mute = (user: string, conversationId: string, muted = true) =>
    ok(user, "set-muted", { conversationId, muted });
  const leave = (user: string) =>
    chat.sql`delete from project_members
      where project_id = ${project} and user_id = ${user}`;
  const stored = (user: string) =>
    chat.sql`select conversation_id, root_id, message_id, pushed_id
      from chat_notices where user_id = ${user} order by updated_at desc`;
  const addRunFailed = (user: string, minutesAgo: number) =>
    chat.sql`insert into notifications (user_id, type, data, created_at)
      values (${user}, 'run_failed', '{}'::jsonb,
        now() - ${`${minutesAgo} minutes`}::interval)`;

  describe("what makes a row", () => {
    it("a message in a channel: none", async () => {
      await send(dana, channel);
      for (const user of [dana, eka, finn, admin]) {
        expect(await bell(user)).toEqual([]);
      }
      expect(
        await chat.sql`select 1 from chat_notices
        where conversation_id = ${channel}`
      ).toHaveLength(0);
    });

    it("a direct message: the other members, with who and how many", async () => {
      const group = await chat.addDirect([dana, eka, finn]);
      await send(dana, group);
      await send(finn, group);
      const newest = await send(dana, group);
      const [row] = await rows(eka);
      expect(row).toMatchObject({
        type: "chat_direct",
        conversation: {
          id: group,
          kind: "direct",
          project: null,
          deletedCount: 0,
        },
        rootId: null,
        messageId: newest.id,
        peopleCount: 2,
        count: 3,
        href: `/chat?c=${group}`,
      });
      expect(row?.people.map((p) => p.id)).toEqual([dana, finn]);
      expect(row?.conversation.people.map((p) => p.id)).toEqual([dana, finn]);
      expect(Date.parse(row?.createdAt ?? "")).toBeGreaterThan(
        Date.parse(newest.createdAt) - 1_000
      );
      // One's own message does not count, that of another does.
      expect(await bell(dana)).toEqual([["chat_direct", group, null, 1]]);
      expect(await bell(admin)).toEqual([]);
    });

    it("a reply in a direct conversation: the others, as a row of the thread", async () => {
      const root = await send(dana, direct);
      await markRead(eka, direct, root.id);
      await send(eka, direct, "Reply", root.id);
      expect(await bell(dana)).toEqual([["chat_direct", direct, root.id, 1]]);
      expect(await bell(eka)).toEqual([]);
      expect((await rows(dana))[0]?.href).toBe(
        `/chat?c=${direct}&t=${root.id}`
      );
    });

    it("a mention in a channel: that person, whoever else reads it", async () => {
      await send(dana, channel, `Look ${await mention(eka)}`);
      expect(await bell(eka)).toEqual([["chat_mention", channel, null, 1]]);
      const [row] = await rows(eka);
      expect(row?.conversation).toMatchObject({
        kind: "project",
        project: { id: project },
        people: [],
      });
      expect(await bell(finn)).toEqual([]);
      expect(await bell(dana)).toEqual([]);
    });

    it("counts only the mentions of a channel, like the sidebar", async () => {
      const look = await send(dana, channel, `Look ${await mention(eka)}`);
      await send(dana, channel, "And more");
      expect(await bell(eka)).toEqual([["chat_mention", channel, null, 1]]);
      expect((await rows(eka))[0]?.messageId).toBe(look.id);
      const { body } = await chat.get(eka, "list-conversations");
      expect(body.find((c: { id: string }) => c.id === channel).count).toBe(1);
    });

    it("a reply: who follows the thread, and a mention in it names the row", async () => {
      const root = await send(dana, channel);
      await send(eka, channel, "First", root.id);
      expect(await bell(dana)).toEqual([["chat_reply", channel, root.id, 1]]);
      expect(await bell(finn)).toEqual([]);

      const asks = await send(
        eka,
        channel,
        `And you ${await mention(dana)} ${await mention(finn)}`,
        root.id
      );
      await send(eka, channel, "Last", root.id);
      expect(await bell(dana)).toEqual([["chat_mention", channel, root.id, 3]]);
      expect(await bell(finn)).toEqual([["chat_mention", channel, root.id, 2]]);
      await markThread(dana, root.id, asks.id);
      expect(await bell(dana)).toEqual([["chat_reply", channel, root.id, 1]]);
    });

    it("a mention of somebody who cannot open the channel: nobody", async () => {
      await leave(eka);
      await send(dana, channel, `Look ${await mention(eka)}`);
      expect(await stored(eka)).toHaveLength(0);
    });

    it("a mention in a direct conversation is a direct message", async () => {
      await send(dana, direct, `Look ${await mention(eka)}`);
      expect(await bell(eka)).toEqual([["chat_direct", direct, null, 1]]);
    });

    it("General: everybody who follows, in one statement", async () => {
      const general = await chat.generalId();
      const root = await send(admin, general);
      for (const user of [dana, eka, finn]) await chat.follow(root.id, user);
      await send(dana, general, "Reply", root.id);
      for (const user of [admin, eka, finn]) {
        expect(await bell(user)).toEqual([["chat_reply", general, root.id, 1]]);
      }
      expect(await bell(dana)).toEqual([]);
    });

    it("keeps one row per place and moves it to the top", async () => {
      const other = await chat.addDirect([eka, finn]);
      await send(dana, direct);
      await send(finn, other);
      await send(dana, direct);
      expect(await bell(eka)).toEqual([
        ["chat_direct", direct, null, 2],
        ["chat_direct", other, null, 1],
      ]);
    });

    it("a deleted account leaves its messages, as nobody's", async () => {
      const group = await chat.addDirect([dana, eka, finn]);
      await send(dana, group);
      await chat.sql`delete from users where id = ${dana}`;
      const [row] = await rows(eka);
      expect(row).toMatchObject({ people: [], peopleCount: 1, count: 1 });
      expect(row?.conversation.deletedCount).toBe(1);
    });
  });

  describe("mute", () => {
    it("hides messages and replies of a channel, not mentions", async () => {
      const root = await send(dana, channel);
      await mute(dana, channel);
      await send(eka, channel, "Reply", root.id);
      expect(await bell(dana)).toEqual([]);
      await send(eka, channel, `You ${await mention(dana)}`, root.id);
      await send(eka, channel, `And here ${await mention(dana)}`);
      expect(await bell(dana)).toEqual([
        ["chat_mention", channel, null, 1],
        ["chat_mention", channel, root.id, 1],
      ]);
    });

    it("silences a direct conversation fully, and back", async () => {
      await send(dana, direct);
      fake.bell.length = 0;
      await mute(eka, direct);
      expect(fake.bell).toEqual([eka]);
      await send(dana, direct, `Look ${await mention(eka)}`);
      expect(await bell(eka)).toEqual([]);
      await mute(eka, direct, false);
      expect(await bell(eka)).toEqual([["chat_direct", direct, null, 2]]);
    });
  });

  describe("reading", () => {
    it("removes the row and tells the other tabs", async () => {
      const message = await send(dana, direct);
      fake.bell.length = 0;
      await markRead(eka, direct, message.id);
      expect(await bell(eka)).toEqual([]);
      expect(await stored(eka)).toHaveLength(0);
      expect(fake.bell).toEqual([eka]);
    });

    it("of a channel with nothing in the bell tells nobody", async () => {
      const message = await send(dana, channel);
      fake.bell.length = 0;
      await markRead(eka, channel, message.id);
      expect(fake.bell).toEqual([]);
    });

    it("leaves the rest counted when it passes only some", async () => {
      const first = await send(dana, direct);
      await send(dana, direct);
      await send(dana, direct);
      fake.bell.length = 0;
      await markRead(eka, direct, first.id);
      expect(await bell(eka)).toEqual([["chat_direct", direct, null, 2]]);
      expect(fake.bell).toEqual([eka]);
    });

    it("of a channel leaves its threads, and of a thread the channel", async () => {
      const root = await send(dana, channel, `Look ${await mention(eka)}`);
      const reply = await send(dana, channel, "More", root.id);
      await markRead(eka, channel, root.id);
      expect(await bell(eka)).toEqual([["chat_reply", channel, root.id, 1]]);
      await markThread(eka, root.id, reply.id);
      expect(await bell(eka)).toEqual([]);
      expect(await stored(eka)).toHaveLength(0);
    });

    it("by answering in the thread removes its row", async () => {
      const root = await send(dana, channel);
      await send(eka, channel, "Reply", root.id);
      fake.bell.length = 0;
      await send(dana, channel, "Thanks", root.id);
      expect(await stored(dana)).toHaveLength(0);
      expect(fake.bell).toContain(dana);
    });

    it("before the row is written leaves none", async () => {
      const { noticeStatement } = await import("@/lib/chat/notices");
      const message = await chat.addMessage(direct, { author: dana });
      await chat.setRead(direct, eka, { lastReadId: message });
      const written = await noticeStatement(
        {
          conversation: { id: direct, kind: "direct" },
          message: { id: message, rootId: null, authorId: dana },
        },
        [dana, eka]
      );
      expect(written).toEqual([]);
      expect(await stored(eka)).toHaveLength(0);
    });
  });

  describe("clearing in the bell", () => {
    const sidebar = async (user: string, id: string) => {
      const { body } = await chat.get(user, "list-conversations");
      return body.find((c: { id: string }) => c.id === id)?.count;
    };

    it("takes one row away, without reading the chat", async () => {
      await send(dana, direct);
      await send(dana, channel, `Look ${await mention(eka)}`);
      const row = (await rows(eka)).find((r) => r.type === "chat_direct");
      fake.bell.length = 0;
      const answer = await bellRequest(eka, "mark-notification-read", {
        id: row?.id,
      });
      expect(answer).toEqual({ status: 200, body: { success: true } });
      expect(fake.bell).toEqual([eka]);
      expect(await bell(eka)).toEqual([["chat_mention", channel, null, 1]]);
      expect(await sidebar(eka, direct)).toBe(1);
      // The next message brings it back with everything unread.
      await send(dana, direct);
      expect((await bell(eka))[0]).toEqual(["chat_direct", direct, null, 2]);
    });

    it("takes all away, beside the other notifications", async () => {
      await send(dana, direct);
      await send(dana, channel, `Look ${await mention(eka)}`);
      await addRunFailed(eka, 1);
      expect(await number(eka)).toBe(3);
      await bellRequest(eka, "mark-all-notifications-read", {});
      expect(await number(eka)).toBe(0);
      expect(await rows(eka)).toEqual([]);
      expect(await sidebar(eka, direct)).toBe(1);
    });

    it("takes a row away only up to the message it was shown with", async () => {
      await send(dana, direct);
      const [shown] = await rows(eka);
      const clear = (row = shown) =>
        bellRequest(eka, "mark-notification-read", {
          id: row?.id,
          messageId: row?.messageId,
        });
      await send(dana, direct);
      fake.bell.length = 0;
      expect(await clear()).toEqual({ status: 200, body: { success: true } });
      expect(await bell(eka)).toEqual([["chat_direct", direct, null, 2]]);
      expect(fake.bell).toEqual([]);
      const [now] = await rows(eka);
      await clear(now);
      expect(await bell(eka)).toEqual([]);
    });

    it("takes a row away whose newest message was deleted", async () => {
      await send(dana, direct);
      const [first] = await rows(eka);
      await send(dana, direct);
      const third = await send(dana, direct);
      await ok(dana, "delete-message", { id: third.id });
      const clear = (row = first) =>
        bellRequest(eka, "mark-notification-read", {
          id: row?.id,
          messageId: row?.messageId,
        });
      // The second one is newer than what was shown then.
      await clear();
      expect(await bell(eka)).toEqual([["chat_direct", direct, null, 2]]);
      const [now] = await rows(eka);
      await clear(now);
      expect(await bell(eka)).toEqual([]);
    });

    it("leaves another person's row alone and tells nothing of it", async () => {
      await send(dana, direct);
      const [row] = await rows(eka);
      const unknown = await bellRequest(finn, "mark-notification-read", {
        id: MISSING,
      });
      const foreign = await bellRequest(finn, "mark-notification-read", {
        id: row?.id,
      });
      expect(foreign).toEqual(unknown);
      expect(await bell(eka)).toHaveLength(1);
    });
  });

  describe("who sees it", () => {
    it("nobody who lost the project, in list and number, until they are back", async () => {
      const root = await send(eka, channel);
      await send(dana, channel, `Look ${await mention(eka)}`);
      await send(dana, channel, "Reply", root.id);
      expect(await bell(eka)).toHaveLength(2);
      await leave(eka);
      expect(await bell(eka)).toEqual([]);
      await chat.sql`insert into project_members (project_id, user_id)
        values (${project}, ${eka})`;
      expect(await bell(eka)).toHaveLength(2);
    });

    it("an administrator acting as them: channels only, and clears none", async () => {
      await send(dana, direct);
      await send(dana, channel, `Look ${await mention(eka)}`);
      const acting = { cookie: await chat.signIn(eka, admin) };
      expect(await bell(acting)).toEqual([["chat_mention", channel, null, 1]]);

      const mine = await rows(eka);
      const idOf = (type: string) => mine.find((r) => r.type === type)?.id;
      const clear = (id: string | undefined) =>
        bellRequest(acting, "mark-notification-read", { id });
      const refused = await clear(idOf("chat_mention"));
      expect([refused.status, refused.body.code]).toEqual([
        403,
        "chatImpersonation",
      ]);
      // A direct row answers like one that does not exist.
      expect(await clear(idOf("chat_direct"))).toEqual(await clear(MISSING));
      await bellRequest(acting, "mark-all-notifications-read", {});
      expect(await bell(eka)).toHaveLength(2);
    });

    it("no agent: neither list, number nor marking reach chat", async () => {
      await send(dana, direct);
      await send(dana, channel, `Look ${await mention(eka)}`);
      const { PROFILE_ACTIONS } = await import("@/lib/actions/areas/profile");
      const { accessScopeForUser } = await import("@/lib/access-scope");
      const scope = await accessScopeForUser(eka);
      const run = (id: string, input = {}) =>
        PROFILE_ACTIONS.find((action) => action.id === id)?.run(
          scope,
          input as never,
          { via: null } as never
        );
      expect(await run("notifications.list")).toMatchObject({
        notifications: [],
      });
      expect(await run("notifications.unreadCount")).toEqual({ unread: 0 });
      const [row] = await rows(eka);
      await expect(
        Promise.resolve(run("notifications.markRead", { id: row?.id }))
      ).rejects.toMatchObject({ code: "notificationNotFound" });
      await run("notifications.markAllRead");
      expect(await bell(eka)).toHaveLength(2);
      const prefs = (await run("notifications.getPreferences")) as {
        push: object;
      };
      expect(Object.keys(prefs.push)).not.toContain("chat_direct");
    });
  });

  describe("deleting and editing", () => {
    it("no row once the last unread message is deleted, and the tabs hear it", async () => {
      const message = await send(dana, direct);
      fake.bell.length = 0;
      await ok(dana, "delete-message", { id: message.id });
      await vi.waitFor(() => expect(fake.bell).toEqual([eka]));
      expect(await bell(eka)).toEqual([]);
    });

    it("counts one less when another is left", async () => {
      await send(dana, direct);
      const second = await send(dana, direct);
      await ok(dana, "delete-message", { id: second.id });
      expect(await bell(eka)).toEqual([["chat_direct", direct, null, 1]]);
    });

    it("a deleted last reply ends the thread's row", async () => {
      const root = await send(dana, channel);
      const reply = await send(eka, channel, "Reply", root.id);
      await ok(dana, "delete-message", { id: root.id });
      fake.bell.length = 0;
      await ok(eka, "delete-message", { id: reply.id });
      await vi.waitFor(() => expect(fake.bell).toEqual([dana]));
      expect(await stored(dana)).toHaveLength(0);
      expect(await bell(dana)).toEqual([]);
    });

    it("tells nobody who can no longer open the channel", async () => {
      const both = async () =>
        `Look ${await mention(eka)} and ${await mention(finn)}`;
      const deleted = await send(dana, channel, await both());
      const edited = await send(dana, channel, await both());
      await leave(eka);
      fake.bell.length = 0;
      await ok(dana, "delete-message", { id: deleted.id });
      await vi.waitFor(() => expect(fake.bell).toContain(finn));
      await ok(dana, "edit-message", { id: edited.id, body: "Look" });
      await vi.waitFor(() => expect(fake.bell).toEqual([finn, finn]));
      fake.bell.length = 0;
      await bellRequest(eka, "mark-all-notifications-read", {});
      await settle();
      expect(fake.bell).not.toContain(eka);
    });

    it("an edit that adds a mention makes a row and no push", async () => {
      const message = await send(dana, channel);
      const body = `Look ${await mention(eka)}`;
      fake.queued.length = 0;
      await ok(dana, "edit-message", { id: message.id, body });
      await settle();
      expect(await bell(eka)).toEqual([["chat_mention", channel, null, 1]]);
      expect(pushesFor(eka)).toEqual([]);
      // The same people again: nothing new to tell.
      const before = await chat.sql`select updated_at from chat_notices
        where user_id = ${eka}`;
      await ok(dana, "edit-message", { id: message.id, body: `${body}!` });
      await settle();
      expect(
        await chat.sql`select updated_at from chat_notices
        where user_id = ${eka}`
      ).toEqual(before);
    });

    it("an edit that takes a mention away takes the row away", async () => {
      const message = await send(
        dana,
        channel,
        `Look ${await mention(eka)} and ${await mention(finn)}`
      );
      fake.bell.length = 0;
      await ok(dana, "edit-message", {
        id: message.id,
        body: `Look ${await mention(finn)}`,
      });
      await vi.waitFor(() => expect(fake.bell).toEqual([eka]));
      expect(await bell(eka)).toEqual([]);
      expect(await bell(finn)).toHaveLength(1);
    });
  });

  describe("the list", () => {
    it("is at most 30 others and 10 of chat, by time", async () => {
      for (let i = 0; i < 31; i++) await addRunFailed(eka, 2 * i + 1);
      for (let i = 0; i < 11; i++) {
        const id = await chat.addDirect([
          eka,
          await chat.addUser("engineer", `Guest ${i} ${tag}`),
        ]);
        const message = await chat.addMessage(id, {
          author: dana,
          hoursAgo: 1,
        });
        await chat.sql`insert into chat_notices
          (user_id, conversation_id, message_id, updated_at)
          values (${eka}, ${id}, ${message},
            now() - ${`${2 * i} minutes`}::interval)`;
      }
      const found = await all(eka);
      expect(found).toHaveLength(40);
      const times = found.map((row) => Date.parse(row.createdAt));
      expect(times).toEqual([...times].sort((a, b) => b - a));
      expect(found.slice(0, 4).map((row) => row.type)).toEqual([
        "chat_direct",
        "run_failed",
        "chat_direct",
        "run_failed",
      ]);
      expect(await number(eka)).toBe(42);
    });

    it("looks past rows with nothing left to show", async () => {
      const first = await send(dana, direct);
      for (let i = 0; i < 12; i++) {
        const id = await chat.addDirect([eka, await chat.addUser()]);
        await chat.sql`insert into chat_notices
          (user_id, conversation_id, message_id)
          values (${eka}, ${id}, ${first.id})`;
      }
      expect(await bell(eka)).toEqual([["chat_direct", direct, null, 1]]);
    });
  });

  const pushesFor = (user: string): Push[] =>
    fake.queued
      .filter((job) => job.name === "chat/push")
      .map((job) => job.data as Push)
      .filter((data) => data.userId === user);
  const attempt = (data: Push, attemptsMade = 0) => {
    const kept = { data };
    const job = {
      attemptsMade,
      opts: { attempts: 5 },
      updateData: async (next: Push) => {
        kept.data = next;
      },
    };
    return { kept, result: runPush(data, job) };
  };
  /** Runs what is queued for the person; what each push said. */
  const deliver = async (user: string) => {
    const jobs = pushesFor(user);
    fake.sent.length = 0;
    for (const data of jobs) await attempt(data).result;
    return fake.sent.map(({ message }) => message);
  };

  describe("the push", () => {
    it("is queued ten seconds ahead with ids only, for who has a device", async () => {
      const guest = await chat.addUser();
      const group = await chat.addDirect([dana, eka, guest]);
      const message = await send(dana, group, "Secret text");
      const jobs = fake.queued.filter(
        (job) => (job.data as Push).conversationId === group
      );
      expect(jobs).toEqual([
        {
          name: "chat/push",
          data: {
            userId: eka,
            conversationId: group,
            rootId: null,
            messageId: message.id,
          },
          options: {
            jobId: `chat-${message.id}-${eka}`,
            delayMs: 10_000,
            attempts: 5,
            backoffMs: 30_000,
          },
        },
      ]);
      expect(JSON.stringify(fake.queued)).not.toContain("Secret");
    });

    it("of a direct message says who, and nothing of the text", async () => {
      await send(dana, direct, "Secret text");
      const pushes = await deliver(eka);
      expect(pushes).toEqual([
        {
          title: await nameOf(dana),
          body: "New message",
          href: expect.stringMatching(`^/chat\\?c=${direct}&m=`),
          tag: `chat:${direct}`,
        },
      ]);
      expect(fake.sent[0]?.options.urgency).toBe("normal");
    });

    it("of a group names the sender and the conversation", async () => {
      const group = await chat.addDirect([dana, eka, finn]);
      await send(dana, group);
      const [push] = await deliver(eka);
      expect(push?.title).toBe(
        `${await nameOf(dana)} · ${await nameOf(dana)}, ${await nameOf(finn)}`
      );
    });

    it("of a channel carries the beginning as plain text", async () => {
      await send(
        dana,
        channel,
        `## Totals\n\n**Look** ${await mention(eka)} at \`run_1\`\n\n- [docs](https://example.com)\n\n${"word ".repeat(100)}`
      );
      const [push] = await deliver(eka);
      expect(push?.title).toBe(
        `${await nameOf(dana)} · Project N${tag.slice(0, 5).toUpperCase()}`
      );
      expect(push?.body).toMatch(
        new RegExp(`^Totals Look @${await nameOf(eka)} at run_1 docs word .*…$`)
      );
      expect([...(push?.body ?? "")].length).toBeLessThanOrEqual(200);
    });

    it("shows no character that turns the direction of the text around it", async () => {
      await chat.sql`update users set name = ${"Dana\u202E evil"}
        where id = ${dana}`;
      await chat.sql`update projects set name = ${"AC\u2066ME"}
        where id = ${project}`;
      await send(
        dana,
        channel,
        `${await mention(eka)} a\u202Eb &#8238;c &#x2067;d \u0645\u06CC\u200C\u062E`
      );
      const [push] = await deliver(eka);
      expect(push?.title).toBe("Dana evil · ACME");
      expect(push?.body).toBe(
        `@${await nameOf(eka)} ab c d \u0645\u06CC\u200C\u062E`
      );
    });

    it("of a thread opens it and has a tag of its own", async () => {
      const root = await send(dana, channel);
      const reply = await send(eka, channel, "Reply", root.id);
      const [push] = await deliver(dana);
      expect(push).toMatchObject({
        body: "Reply",
        href: `/chat?c=${channel}&t=${root.id}&m=${reply.id}`,
        tag: `chat:${channel}:${root.id}`,
      });
    });

    it("of files alone names the file or their number, only in a channel", async () => {
      const root = await send(dana, channel);
      await chat.follow(root.id, eka);
      const withFiles = async (
        conversation: string,
        names: string[],
        rootId?: string
      ) => {
        const fileIds: string[] = [];
        for (const name of names) {
          const [file] = await chat.sql`insert into chat_files
            (conversation_id, uploader_id, name, content_type, size)
            values (${conversation}, ${dana}, ${name}, 'text/plain', 1)
            returning id`;
          fileIds.push(file?.id);
        }
        fake.queued.length = 0;
        await ok(dana, "send-message", {
          conversationId: conversation,
          rootId,
          body: "",
          nonce: crypto.randomUUID(),
          fileIds,
        });
        await settle();
        return (await deliver(eka)).map((push) => push.body);
      };
      expect(await withFiles(channel, ["totals.csv"], root.id)).toEqual([
        "totals.csv",
      ]);
      expect(await withFiles(channel, ["a\u202Evsc.exe"], root.id)).toEqual([
        "avsc.exe",
      ]);
      expect(await withFiles(channel, ["a.csv", "b.csv"], root.id)).toEqual([
        "2 files",
      ]);
      expect(await withFiles(direct, ["secret.csv"])).toEqual(["New message"]);
    });

    it("speaks the recipient's language", async () => {
      await chat.sql`update users set locale = 'id' where id = ${eka}`;
      await send(dana, direct);
      expect((await deliver(eka))[0]?.body).toBe("Pesan baru");
      const general = await chat.generalId();
      fake.queued.length = 0;
      await send(dana, general, `Look ${await mention(eka)}`);
      expect((await deliver(eka))[0]?.title).toBe(
        `${await nameOf(dana)} · Umum`
      );
    });

    it("is one for ten messages, naming the newest", async () => {
      for (let i = 1; i <= 10; i++) {
        await ok(dana, "send-message", {
          conversationId: channel,
          body: `${await mention(eka)} number ${i}`,
          nonce: crypto.randomUUID(),
        });
      }
      await settle();
      expect(pushesFor(eka)).toHaveLength(10);
      const pushes = await deliver(eka);
      expect(pushes).toHaveLength(1);
      expect(pushes[0]?.body).toContain("number 10");
    });

    it("is one when the jobs run at the same moment", async () => {
      for (let i = 1; i <= 5; i++) await send(dana, direct);
      fake.sent.length = 0;
      await Promise.all(pushesFor(eka).map((data) => attempt(data).result));
      expect(fake.sent).toHaveLength(1);
    });

    it("comes again for a message after it", async () => {
      await send(dana, direct);
      expect(await deliver(eka)).toHaveLength(1);
      const next = await send(dana, direct);
      const pushes = await deliver(eka);
      expect(pushes).toHaveLength(1);
      expect(pushes[0]?.href).toContain(next.id);
    });

    describe("is dropped when, by the time it runs,", () => {
      const cases: [string, (m: ChatMessage) => Promise<unknown>][] = [
        ["it was read", (m) => markRead(eka, direct, m.id)],
        ["it was deleted", (m) => ok(dana, "delete-message", { id: m.id })],
        ["the conversation was muted", () => mute(eka, direct)],
        [
          "the row was cleared in the bell",
          () => bellRequest(eka, "mark-all-notifications-read", {}),
        ],
        [
          "the account was deactivated",
          () => chat.sql`update users set banned = true where id = ${eka}`,
        ],
        [
          "the account was deleted",
          () => chat.sql`delete from users where id = ${eka}`,
        ],
        [
          "the kind was switched off",
          () =>
            chat.sql`update users set notification_prefs =
              '{"chat_direct": {"push": false}}'::jsonb where id = ${eka}`,
        ],
      ];
      it.each(cases)("%s", async (_name, change) => {
        const message = await send(dana, direct);
        await change(message);
        expect(await deliver(eka)).toEqual([]);
      });

      it("the person lost the project", async () => {
        await send(dana, channel, `Look ${await mention(eka)}`);
        await leave(eka);
        expect(await deliver(eka)).toEqual([]);
      });
    });

    it("passes a muted channel only with a mention", async () => {
      const root = await send(eka, channel);
      await mute(eka, channel);
      await send(dana, channel, "Reply", root.id);
      expect(await deliver(eka)).toEqual([]);
      await send(dana, channel, `You ${await mention(eka)}`, root.id);
      expect(await deliver(eka)).toHaveLength(1);
    });

    it("goes by the kind of its own message, not of the row", async () => {
      const root = await send(eka, channel);
      await chat.sql`update users set notification_prefs =
        '{"chat_reply": {"push": false}}'::jsonb where id = ${eka}`;
      await send(dana, channel, `You ${await mention(eka)}`, root.id);
      await send(dana, channel, "An aside", root.id);
      const pushes = await deliver(eka);
      expect(pushes.map((push) => push.body)).toEqual([
        `You @${await nameOf(eka)}`,
      ]);
      fake.queued.length = 0;
      await send(dana, channel, "Another", root.id);
      expect(await deliver(eka)).toEqual([]);
    });

    it("names one that is still there when the newest is deleted", async () => {
      await send(dana, channel, `${await mention(eka)} first`);
      const last = await send(dana, channel, `${await mention(eka)} last`);
      await ok(dana, "delete-message", { id: last.id });
      const pushes = await deliver(eka);
      expect(pushes).toHaveLength(1);
      expect(pushes[0]?.body).toContain("first");
    });

    it("tries again for the device that failed only, without claiming", async () => {
      const second = await addDevice(eka);
      await send(dana, direct);
      const [data] = pushesFor(eka);
      if (!data) throw new Error("no job");
      fake.statuses.set(second, 503);
      const first = attempt(data);
      await expect(first.result).rejects.toThrow(/retried for 1/);
      expect(fake.sent).toHaveLength(2);
      fake.sent.length = 0;
      fake.statuses.clear();
      await attempt(first.kept.data, 1).result;
      expect(fake.sent.map((s) => s.endpoint)).toEqual([second]);

      // Read meanwhile, or overtaken by a newer one: nothing to repeat.
      fake.sent.length = 0;
      const next = await send(dana, direct);
      await attempt({ ...data, messageId: next.id }).result;
      fake.sent.length = 0;
      await attempt(first.kept.data, 2).result;
      expect(fake.sent).toEqual([]);
    });

    it("repeats for a failed device what was pushed, and leaves a newer one to its own job", async () => {
      const second = await addDevice(eka);
      const message = await send(dana, direct);
      const [data] = pushesFor(eka);
      if (!data) throw new Error("no job");
      fake.statuses.set(second, 503);
      const first = attempt(data);
      await expect(first.result).rejects.toThrow(/retried for 1/);
      fake.statuses.clear();
      const next = await send(dana, direct);
      fake.sent.length = 0;
      await attempt(first.kept.data, 1).result;
      expect(fake.sent.map((s) => s.message.href)).toEqual([
        expect.stringContaining(message.id),
      ]);
      fake.sent.length = 0;
      await attempt({ ...data, messageId: next.id }).result;
      expect(fake.sent).toHaveLength(2);
    });

    describe("is not lost when", () => {
      /** The jobs of three messages. */
      const three = async () => {
        for (let i = 0; i < 3; i++) await send(dana, direct);
        const [data, ...others] = pushesFor(eka);
        if (!data) throw new Error("no job");
        return { data, others };
      };
      /** A worker takes the job and is gone in the middle of a send. */
      const die = async (data: Push, attemptsMade = 0) => {
        fake.broken = "send";
        void attempt(data, attemptsMade).result;
        await vi.waitFor(() => expect(fake.broken).toBeNull());
      };

      it("the keys cannot be read: no claim was made yet", async () => {
        const { data, others } = await three();
        fake.broken = "keys";
        await expect(attempt(data).result).rejects.toThrow("no keys");
        expect((await stored(eka))[0]?.pushed_id).toBeNull();
        for (const other of [...others, data]) await attempt(other, 1).result;
        expect(fake.sent).toHaveLength(1);
      });

      it("the worker dies after the claim, and the job runs again as it was", async () => {
        const { data, others } = await three();
        await die(data);
        expect((await stored(eka))[0]?.pushed_id).not.toBeNull();
        // The others find themselves covered by it.
        for (const other of others) await attempt(other).result;
        expect(fake.sent).toEqual([]);
        await attempt(data, 1).result;
        expect(fake.sent).toHaveLength(1);
        for (const other of others) await attempt(other, 1).result;
        expect(fake.sent).toHaveLength(1);
      });

      it("the newest is deleted just as its text is read", async () => {
        const { data } = await three();
        const [newest] = await stored(eka);
        fake.onUnread = () =>
          chat.sql`update chat_messages set deleted_at = now()
            where id = ${newest?.message_id}`;
        await expect(attempt(data).result).rejects.toThrow("deleted");
        await attempt(data, 1).result;
        expect(fake.sent).toHaveLength(1);
      });

      it("its own message is read meanwhile, and not the others it covers", async () => {
        const { data, others } = await three();
        await die(data);
        for (const other of others) await attempt(other).result;
        await markRead(eka, direct, data.messageId);
        await attempt(data, 1).result;
        expect(fake.sent).toHaveLength(1);
      });

      it("the queue refuses to keep which devices are left", async () => {
        const { data } = await three();
        fake.statuses.set(
          (
            await chat.sql`select endpoint from push_subscriptions
            where user_id = ${eka}`
          )[0]?.endpoint,
          503
        );
        const job = {
          attemptsMade: 0,
          opts: { attempts: 5 },
          updateData: () => Promise.reject(new Error("no queue")),
        };
        await expect(runPush(data, job)).rejects.toThrow("no queue");
        fake.statuses.clear();
        fake.sent.length = 0;
        await attempt(data, 1).result;
        expect(fake.sent).toHaveLength(1);
      });

      it("the worker dies while it repeats for some devices", async () => {
        const second = await addDevice(eka);
        await send(dana, direct);
        const [data] = pushesFor(eka);
        if (!data) throw new Error("no job");
        fake.statuses.set(second, 503);
        const first = attempt(data);
        await expect(first.result).rejects.toThrow(/retried for 1/);
        fake.statuses.clear();
        fake.sent.length = 0;
        await die(first.kept.data, 1);
        await attempt(first.kept.data, 2).result;
        expect(fake.sent.map((s) => s.endpoint)).toEqual([second]);
      });
    });
  });

  describe("a failure", () => {
    it("of the notices or the queue neither fails nor delays the send", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      await chat.sql`alter table chat_notices rename to chat_notices_away`;
      try {
        const answer = await ok(dana, "send-message", {
          conversationId: direct,
          body: "Secret text",
          nonce: crypto.randomUUID(),
        });
        expect(answer.body).toBe("Secret text");
        await vi.waitFor(() => expect(error).toHaveBeenCalled());
      } finally {
        await chat.sql`alter table chat_notices_away rename to chat_notices`;
      }
      // The queue never answers.
      fake.enqueue = () => new Promise(() => {});
      const startedAt = performance.now();
      await ok(dana, "send-message", {
        conversationId: direct,
        body: "Secret text",
        nonce: crypto.randomUUID(),
      });
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      await vi.waitFor(async () => expect(await bell(eka)).toHaveLength(1));
      expect(JSON.stringify(error.mock.calls.map(String))).not.toContain(
        "Secret"
      );
    });
  });

  describe("the daily sweep", () => {
    /** As if what is there were from yesterday. */
    const age = () =>
      chat.sql`update chat_notices set updated_at = updated_at - interval '1 day'`;

    it("removes rows of accounts that are gone, and read ones", async () => {
      await send(dana, direct);
      await send(eka, direct);
      await chat.sql`delete from users where id = ${eka}`;
      expect(await stored(eka)).toHaveLength(1);
      await age();
      await sweep();
      expect(await stored(eka)).toHaveLength(0);
      expect(await stored(dana)).toHaveLength(1);
      const [row] = await stored(dana);
      await chat.setRead(direct, dana, { lastReadId: row?.message_id });
      await sweep();
      expect(await stored(dana)).toHaveLength(0);
    });

    it("removes one whose newest message is deleted and the rest read", async () => {
      const first = await send(dana, direct);
      const last = await send(dana, direct);
      await age();
      await ok(dana, "delete-message", { id: last.id });
      await sweep();
      expect(await stored(eka)).toHaveLength(1);
      await markRead(eka, direct, first.id);
      await age();
      await sweep();
      expect(await stored(eka)).toHaveLength(0);
    });

    it("removes a mention that fell out of the week of somebody without a marker", async () => {
      const notice = async (hoursAgo: number, user: string) => {
        const message = await chat.addMessage(channel, {
          author: dana,
          hoursAgo,
          mentions: [user],
        });
        await chat.sql`insert into chat_notices
          (user_id, conversation_id, message_id)
          values (${user}, ${channel}, ${message})`;
      };
      await notice(24 * 8, eka);
      await notice(24 * 6, finn);
      await age();
      await sweep();
      expect(await stored(eka)).toHaveLength(0);
      expect(await stored(finn)).toHaveLength(1);
    });

    it("keeps what is unread of somebody who lost the project, until it is read or deleted", async () => {
      const message = await send(dana, channel, `Look ${await mention(eka)}`);
      await leave(eka);
      await age();
      await sweep();
      expect(await stored(eka)).toHaveLength(1);
      await ok(dana, "delete-message", { id: message.id });
      await sweep();
      expect(await stored(eka)).toHaveLength(0);
    });

    it("keeps what is unread in a muted place, for when it is heard again", async () => {
      const root = await send(eka, channel);
      await send(dana, channel, "Reply", root.id);
      await send(dana, direct);
      await mute(eka, channel);
      await mute(eka, direct);
      await age();
      await sweep();
      expect(await stored(eka)).toHaveLength(2);
      await mute(eka, direct, false);
      expect(await bell(eka)).toHaveLength(1);
    });

    it("leaves a row that moved just now, whatever it finds of it", async () => {
      const message = await send(dana, direct);
      await chat.sql`update chat_messages set deleted_at = now()
        where id = ${message.id}`;
      await sweep();
      expect(await stored(eka)).toHaveLength(1);
      await age();
      await sweep();
      expect(await stored(eka)).toHaveLength(0);
    });
  });

  describe("a row", () => {
    it("goes with its project or its thread", async () => {
      const root = await send(dana, channel, `Look ${await mention(eka)}`);
      await send(eka, channel, "Reply", root.id);
      await chat.sql`delete from chat_messages where id = ${root.id}`;
      expect(await stored(dana)).toHaveLength(0);
      expect(await stored(eka)).toHaveLength(1);
      await chat.sql`delete from projects where id = ${project}`;
      expect(await stored(eka)).toHaveLength(0);
    });
  });
});
