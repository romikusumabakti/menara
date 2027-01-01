import { EventEmitter } from "node:events";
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
import { chatBusMessage, createChatPublisher } from "@/lib/chat/bus";
import type { ChatEvent, ChatMessage } from "@/lib/chat/types";
import { mentionLink } from "@/lib/mentions";
import { createNotificationHub } from "@/lib/notifications/hub";
import {
  type ChatScratch,
  chatScratchEnabled,
  createChatScratch,
} from "@/tests/support/chat-scratch";

// Live events of team chat: the bus, the hub it shares with the bell, the
// frame a browser gets, and which write tells whom. The writes go through the
// routes on a real Postgres (tests/support/chat-scratch.ts):
//
//   CHAT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/chat-live.test.ts

const publish = vi.hoisted(() => vi.fn());
vi.mock("@/lib/chat/bus", async (original) => ({
  ...(await original<typeof import("@/lib/chat/bus")>()),
  publishChatEvent: publish,
}));
const access = vi.hoisted(() => ({ fail: false }));
vi.mock("@/lib/access-scope", async (original) => {
  const real = await original<typeof import("@/lib/access-scope")>();
  return {
    ...real,
    accessScopesOfActiveUsers: () =>
      access.fail
        ? Promise.reject(new Error("no database"))
        : real.accessScopesOfActiveUsers(),
  };
});
// One connection stands in for Valkey, for the hub of the stream route.
const valkey = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("@/lib/queue", async (original) => ({
  ...(await original<typeof import("@/lib/queue")>()),
  createRedisConnection: valkey.connect,
}));

const event: ChatEvent = {
  conversationId: "c1",
  rootId: null,
  messageId: "m1",
  change: "message",
  affectsUnread: true,
};

function fakeConnection() {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    subscribe: vi.fn(async () => 2),
    quit: vi.fn(async () => "OK"),
    deliver(channel: string, message: unknown) {
      emitter.emit(
        "message",
        channel,
        typeof message === "string" ? message : JSON.stringify(message)
      );
    },
  });
}

describe("the hub", () => {
  it("serves the bell and chat over one connection", () => {
    const conn = fakeConnection();
    const connect = vi.fn(() => conn as never);
    const hub = createNotificationHub(connect);
    const a = vi.fn();
    const b = vi.fn();
    hub.subscribe("ua", a);
    hub.subscribe("ub", b);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(conn.subscribe.mock.calls).toEqual([["notifications", "chat"]]);

    conn.deliver("notifications", { userId: "ua", id: "n1" });
    conn.deliver("chat", { userIds: ["ua", "uc"], event });
    expect(a.mock.calls).toEqual([
      [{ type: "notification" }],
      [{ type: "chat", event }],
    ]);
    expect(b).not.toHaveBeenCalled();
  });

  it("ignores malformed chat messages, and passes on only known fields", () => {
    const conn = fakeConnection();
    const hub = createNotificationHub(() => conn as never);
    const cb = vi.fn();
    hub.subscribe("ua", cb);
    for (const message of [
      "not json",
      "null",
      { userId: "ua", id: "n1" },
      { userIds: "ua", event },
      { userIds: ["ua"] },
      { userIds: ["ua"], event: { ...event, change: "other" } },
      { userIds: ["ua"], event: { ...event, conversationId: 1 } },
    ]) {
      conn.deliver("chat", message);
    }
    conn.deliver("notifications", { userIds: ["ua"], event });
    expect(cb).not.toHaveBeenCalled();
    conn.deliver("chat", { userIds: ["ua"], event: { ...event, body: "x" } });
    expect(cb.mock.calls).toEqual([[{ type: "chat", event }]]);
    cb.mockClear();
    const direct = { ...event, direct: true };
    conn.deliver("chat", { userIds: ["ua"], event: direct });
    expect(cb.mock.calls).toEqual([[{ type: "chat", event: direct }]]);
    for (const change of ["created", "removed", "read", "muted"]) {
      cb.mockClear();
      conn.deliver("chat", { userIds: ["ua"], event: { ...event, change } });
      expect(cb.mock.calls).toEqual([
        [{ type: "chat", event: { ...event, change } }],
      ]);
    }
  });
});

describe("the publisher", () => {
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    error = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => error.mockRestore());

  it("sends one message for everybody, and none for nobody", async () => {
    const connection = { publish: vi.fn(async () => 1) };
    const send = createChatPublisher(() => connection);
    await send([], event);
    expect(connection.publish).not.toHaveBeenCalled();
    await send(["ua", "ub"], event);
    expect(connection.publish.mock.calls).toEqual([
      ["chat", chatBusMessage(["ua", "ub"], event)],
    ]);
  });

  it("never rejects, and reports an outage once", async () => {
    const connection = { publish: vi.fn(async () => 1) };
    const send = createChatPublisher(() => connection);
    connection.publish.mockRejectedValue(new Error("valkey down"));
    await send(["ua"], event);
    await send(["ua"], event);
    expect(error).toHaveBeenCalledTimes(1);
    connection.publish.mockResolvedValueOnce(1);
    await send(["ua"], event);
    await send(["ua"], event);
    expect(error).toHaveBeenCalledTimes(2);
  });

  it("does not reject without a connection either", async () => {
    const send = createChatPublisher(() => {
      throw new Error("REDIS_URL is not set");
    });
    await expect(send(["ua"], event)).resolves.toBeUndefined();
  });
});

describe.skipIf(!chatScratchEnabled)("who is told what", () => {
  let chat: ChatScratch;
  let admin: string;
  let dana: string;
  let eka: string;
  let finn: string;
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
    publish.mockReset().mockResolvedValue(undefined);
    keys += 1;
    channel = await chat.addChannel(`LIVE${keys}`, [dana, eka, finn]);
  });
  afterEach(() => {
    access.fail = false;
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
  /** Everything announced since the last call, once it is quiet. */
  const announced = async () => {
    let seen = -1;
    while (seen !== publish.mock.calls.length) {
      seen = publish.mock.calls.length;
      await Bun.sleep(100);
    }
    const calls = publish.mock.calls as [string[], ChatEvent][];
    publish.mockClear();
    return calls.filter(([userIds]) => userIds.length > 0);
  };
  /** Who heard of the message, and for whom it may change what is unread. */
  const heard = (
    calls: [string[], ChatEvent][],
    expected: Partial<ChatEvent>
  ) => {
    const mine = calls.filter(([, e]) => e.messageId === expected.messageId);
    for (const [, e] of mine) {
      expect(e).toEqual({
        conversationId: channel.id,
        rootId: null,
        ...expected,
        affectsUnread: e.affectsUnread,
      });
    }
    const of = (affects: boolean) =>
      mine
        .filter(([, e]) => e.affectsUnread === affects)
        .flatMap(([userIds]) => userIds)
        .sort();
    return { unread: of(true), only: of(false) };
  };
  const ids = (...users: string[]) => users.sort();
  const send = async (
    user: string,
    body = "Hello",
    rest = {}
  ): Promise<ChatMessage> => {
    const message = await ok(user, "send-message", input(body, rest));
    await announced();
    return message;
  };

  it("tells everybody who may open the channel about a message", async () => {
    const { id } = await ok(dana, "send-message", input("Hello"));
    const calls = await announced();
    expect(calls.length).toBe(2);
    expect(heard(calls, { messageId: id, change: "created" })).toEqual({
      unread: ids(admin, eka, finn),
      only: [dana],
    });
  });

  it("says nothing about a retry, one after the other or at once", async () => {
    const first = input("Hello");
    await Promise.all(
      Array.from({ length: 6 }, () => ok(dana, "send-message", first))
    );
    const { id } = await ok(dana, "send-message", first);
    const calls = await announced();
    expect(calls.length).toBe(2);
    expect(calls.every(([, e]) => e.messageId === id)).toBe(true);
  });

  it("leaves out somebody removed from the project since", async () => {
    await send(dana);
    await chat.sql`delete from project_members
      where project_id = ${channel.project} and user_id = ${eka}`;
    const { id } = await ok(dana, "send-message", input("Hello"));
    expect(
      heard(await announced(), { messageId: id, change: "created" })
    ).toEqual({ unread: ids(admin, finn), only: [dana] });
  });

  it("marks a reply for those who follow the thread, new ones too", async () => {
    const root = await send(dana);
    const { id } = await ok(
      eka,
      "send-message",
      input(`See ${mentionLink(finn, "Finn")}`, { rootId: root.id })
    );
    expect(
      heard(await announced(), {
        messageId: id,
        rootId: root.id,
        change: "created",
      })
    ).toEqual({ unread: ids(dana, eka, finn), only: [admin] });
  });

  it("marks an own reply for its author when it read replies of others or began to follow", async () => {
    const root = await send(dana);
    const first = { rootId: root.id };
    const heardBy = async (user: string, rest: object) => {
      const { id } = await ok(user, "send-message", input("Reply", rest));
      return heard(await announced(), {
        messageId: id,
        rootId: root.id,
        change: "created",
      }).unread;
    };
    // New to the thread: their other tabs are to list it.
    expect(await heardBy(eka, first)).toEqual(ids(dana, eka));
    expect(await heardBy(eka, first)).toEqual([dana]);
    // Eka's reply was unread for Dana until she answered.
    expect(await heardBy(dana, first)).toEqual(ids(dana, eka));
    // Only their own in between.
    expect(await heardBy(dana, first)).toEqual([eka]);
    // Read before answering.
    const last = (await chat.get(eka, `get-thread?rootId=${root.id}`)).body
      .messages;
    await ok(eka, "mark-thread-read", {
      rootId: root.id,
      messageId: last.at(-1).id,
    });
    await announced();
    expect(await heardBy(eka, first)).toEqual([dana]);
    // A message in the channel moves no marker, whatever is unread there.
    const { id } = await ok(dana, "send-message", input("Channel"));
    expect(
      heard(await announced(), { messageId: id, change: "created" }).only
    ).toEqual([dana]);
  });

  it("says nothing about a write that changes nothing", async () => {
    const root = await send(dana);
    const last = await send(eka, "Reply", { rootId: root.id });
    const place = { conversationId: channel.id };
    const reaction = { id: root.id, emoji: "👍" };
    const writes: [string, string, object, boolean][] = [
      [dana, "edit-message", { id: root.id, body: " Hello " }, false],
      [eka, "remove-reaction", reaction, false],
      [eka, "add-reaction", reaction, true],
      [eka, "add-reaction", reaction, false],
      [eka, "remove-reaction", reaction, true],
      [eka, "mark-read", { ...place, messageId: root.id }, true],
      [eka, "mark-read", { ...place, messageId: root.id }, false],
      [dana, "mark-thread-read", { rootId: root.id, messageId: last.id }, true],
      [
        dana,
        "mark-thread-read",
        { rootId: root.id, messageId: last.id },
        false,
      ],
      // Does not follow the thread.
      [
        finn,
        "mark-thread-read",
        { rootId: root.id, messageId: last.id },
        false,
      ],
      [finn, "set-muted", { ...place, muted: false }, false],
      [finn, "set-muted", { ...place, muted: true }, true],
      [finn, "set-muted", { ...place, muted: true }, false],
      [finn, "set-muted", { ...place, muted: false }, true],
    ];
    for (const [i, [user, path, body, tells]] of writes.entries()) {
      await ok(user, path, body);
      expect((await announced()).length > 0, `${i} ${path}`).toBe(tells);
    }
  });

  it("tells about edits and reactions, which leave the count alone", async () => {
    const { id } = await send(dana);
    await ok(dana, "edit-message", { id, body: "Changed" });
    const expected = { messageId: id, change: "message" } as const;
    expect(heard(await announced(), expected)).toEqual({
      unread: ids(admin, eka, finn),
      only: [dana],
    });
    for (const path of ["add-reaction", "remove-reaction"]) {
      await ok(eka, path, { id, emoji: "👍" });
      expect(heard(await announced(), expected), path).toEqual({
        unread: [],
        only: ids(admin, dana, eka, finn),
      });
    }
  });

  it("tells about a deleted message: gone, kept, or both with its root", async () => {
    const single = await send(dana);
    await ok(admin, "delete-message", { id: single.id });
    expect(
      heard(await announced(), { messageId: single.id, change: "removed" })
    ).toEqual({ unread: ids(admin, eka, finn), only: [dana] });

    const root = await send(dana);
    const last = await send(eka, "Reply", { rootId: root.id });
    await ok(dana, "delete-message", { id: root.id });
    expect(
      heard(await announced(), { messageId: root.id, change: "message" }).unread
    ).toEqual(ids(admin, eka, finn));

    const answer = await ok(eka, "delete-message", { id: last.id });
    expect(answer).toEqual({ removed: true });
    const calls = await announced();
    const reply = heard(calls, {
      messageId: last.id,
      rootId: root.id,
      change: "removed",
    });
    expect([...reply.unread, ...reply.only].sort()).toEqual(
      ids(admin, dana, eka, finn)
    );
    // The thread and who followed it are gone, so everybody looks again.
    expect(
      heard(calls, { messageId: root.id, change: "removed" }).unread
    ).toEqual(ids(admin, dana, eka, finn));
  });

  it("tells about read markers and mute to the person alone", async () => {
    const root = await send(dana);
    const last = await send(eka, "Reply", { rootId: root.id });
    const read = {
      conversationId: channel.id,
      rootId: null,
      messageId: null,
      change: "read",
      affectsUnread: true,
    };
    await ok(finn, "mark-read", {
      conversationId: channel.id,
      messageId: root.id,
    });
    expect(await announced()).toEqual([[[finn], read]]);
    await ok(finn, "set-muted", { conversationId: channel.id, muted: true });
    expect(await announced()).toEqual([[[finn], { ...read, change: "muted" }]]);
    await ok(dana, "mark-thread-read", {
      rootId: root.id,
      messageId: last.id,
    });
    expect(await announced()).toEqual([[[dana], { ...read, rootId: root.id }]]);
  });

  it("tells only the members of a direct conversation, and marks it as one", async () => {
    const [ada, staff] = [await chat.addUser("admin"), await chat.addUser()];
    const place = { conversationId: await chat.addDirect([dana, ada, staff]) };
    const direct = { ...place, direct: true as const };
    const members = ids(dana, ada, staff);
    const write = async (user: string, body: string, rest = {}) =>
      ok(user, "send-message", { ...input(body, rest), ...place });

    const root = await write(dana, "Hello");
    expect(
      heard(await announced(), {
        ...direct,
        messageId: root.id,
        change: "created",
      })
    ).toEqual({ unread: ids(ada, staff), only: [dana] });
    // Everybody follows, also who never wrote.
    const reply = await write(ada, "Reply", { rootId: root.id });
    expect(
      heard(await announced(), {
        ...direct,
        messageId: reply.id,
        rootId: root.id,
        change: "created",
      })
    ).toEqual({ unread: members, only: [] });
    await ok(staff, "add-reaction", { id: root.id, emoji: "👍" });
    expect(
      heard(await announced(), {
        ...direct,
        messageId: root.id,
        change: "message",
      }).only
    ).toEqual(members);
    await ok(staff, "mark-read", { ...place, messageId: root.id });
    await ok(staff, "set-muted", { ...place, muted: true });
    expect(
      (await announced()).map(([to, e]) => [to, e.change, e.direct])
    ).toEqual([
      [[staff], "read", true],
      [[staff], "muted", true],
    ]);
    // Somebody deactivated hears nothing more.
    await chat.sql`update users set banned = true where id = ${staff}`;
    await write(dana, "Hello");
    expect((await announced()).flatMap(([to]) => to).sort()).toEqual(
      ids(dana, ada)
    );
    // Starting one tells nobody.
    await ok(dana, "start-direct", { userIds: [finn] });
    expect(await announced()).toEqual([]);
  });

  it("leaves direct conversations out of an impersonated stream", async () => {
    const conn = fakeConnection();
    valkey.connect.mockReturnValue(conn);
    const open = async (impersonatedBy: string | null) => {
      const response = await chat.app.request("/api/notifications/stream", {
        headers: { cookie: await chat.signIn(eka, impersonatedBy) },
      });
      return (response.body as ReadableStream<Uint8Array>).getReader();
    };
    const readers = [await open(admin), await open(null)];
    await vi.waitFor(() => expect(conn.subscribe).toHaveBeenCalled());
    const direct = { ...event, conversationId: "secret", direct: true };
    conn.deliver("chat", { userIds: [eka], event: direct });
    conn.deliver("chat", { userIds: [eka], event });
    const texts = [];
    for (const reader of readers) {
      let text = "";
      const decoder = new TextDecoder();
      while (!text.includes('"c1"')) {
        text += decoder.decode((await reader.read()).value);
      }
      texts.push(text);
      await reader.cancel();
    }
    expect(texts.map((text) => text.includes("secret"))).toEqual([false, true]);
  });

  it("says nothing about a refused write", async () => {
    const { id } = await send(dana);
    const answers = await Promise.all([
      chat.post(outsider, "send-message", input("Hello")),
      chat.post(eka, "edit-message", { id, body: "Mine" }),
      chat.post(eka, "delete-message", { id }),
      chat.post(dana, "send-message", input(" ")),
    ]);
    expect(answers.map((a) => a.status)).toEqual([404, 403, 403, 400]);
    expect(await announced()).toEqual([]);
  });

  it("answers every write when publishing hangs, rejects, or finds nobody", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const everyWrite = async () => {
      const root = await ok(dana, "send-message", input("Hello"));
      const reply = await ok(
        eka,
        "send-message",
        input("Reply", { rootId: root.id })
      );
      await ok(dana, "edit-message", { id: root.id, body: "Changed" });
      await ok(eka, "add-reaction", { id: root.id, emoji: "👍" });
      await ok(eka, "remove-reaction", { id: root.id, emoji: "👍" });
      const place = { conversationId: channel.id };
      await ok(eka, "mark-read", { ...place, messageId: root.id });
      await ok(dana, "mark-thread-read", {
        rootId: root.id,
        messageId: reply.id,
      });
      await ok(eka, "set-muted", { ...place, muted: true });
      await ok(dana, "delete-message", { id: root.id });
    };
    publish.mockImplementation(() => new Promise(() => {}));
    await everyWrite();
    publish.mockRejectedValue(new Error("valkey down"));
    await everyWrite();
    publish.mockImplementation(() => {
      throw new Error("no connection");
    });
    await everyWrite();
    access.fail = true;
    await everyWrite();
    await announced();
    error.mockRestore();
  });

  it("sends the browser ids only, over the bell's stream", async () => {
    const conn = fakeConnection();
    valkey.connect.mockReturnValue(conn);
    const response = await chat.app.request("/api/notifications/stream", {
      headers: { cookie: await chat.signIn(eka) },
    });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = "";
    const until = async (needle: string) => {
      while (!text.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`stream ended: ${text}`);
        text += decoder.decode(value);
      }
    };
    await until(": connected");
    await vi.waitFor(() => expect(conn.subscribe).toHaveBeenCalled());

    publish.mockImplementation(async (userIds: string[], e: ChatEvent) =>
      conn.deliver("chat", chatBusMessage(userIds, e))
    );
    const { id } = await ok(dana, "send-message", input("Secret plan"));
    await until("affectsUnread");
    conn.deliver("notifications", { userId: eka, id: "n1" });
    await until("event: notification");
    await reader.cancel();
    await vi.waitFor(() => expect(conn.quit).toHaveBeenCalled());

    const frame = JSON.stringify({
      conversationId: channel.id,
      rootId: null,
      messageId: id,
      change: "created",
      affectsUnread: true,
    });
    expect(text).toBe(
      `: connected\n\nevent: chat\ndata: ${frame}\n\nevent: notification\ndata: {}\n\n`
    );
  });
});
