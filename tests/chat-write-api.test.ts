import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setRateLimitConnectionForTests } from "@/lib/rate-limit";
import {
  type ChatScratch,
  chatScratchEnabled,
  createChatScratch,
} from "@/tests/support/chat-scratch";

// Who may write in team chat and what a refusal says, on every write route,
// on a real Postgres with real sessions (tests/support/chat-scratch.ts).
//
//   CHAT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/chat-write-api.test.ts

const MISSING = "01900000-0000-7000-8000-00000000dead";
const NOT_FOUND = { status: 404, body: { error: "Not Found" } };

describe.skipIf(!chatScratchEnabled)("who may write in team chat", () => {
  let chat: ChatScratch;
  let admin: string;
  let author: string;
  let member: string;
  let outsider: string;

  type Target = { id: string; root: string; reply: string };
  let open: Target;
  let general: Target;
  let direct: Target;

  const fill = async (id: string): Promise<Target> => {
    const root = await chat.addMessage(id, { author, body: "Plan" });
    const reply = await chat.addMessage(id, { author, root });
    return { id, root, reply };
  };
  const send = (conversationId: string, rest = {}) => ({
    conversationId,
    body: "Hello",
    nonce: crypto.randomUUID(),
    ...rest,
  });
  /** Every write there is, on this conversation and its messages. */
  const writes = (target: Target): [string, object][] => [
    ["send-message", send(target.id)],
    ["send-message", send(target.id, { rootId: target.root })],
    ["edit-message", { id: target.root, body: "Changed" }],
    ["add-reaction", { id: target.root, emoji: "👍" }],
    ["remove-reaction", { id: target.root, emoji: "👍" }],
    ["mark-read", { conversationId: target.id, messageId: target.root }],
    ["mark-thread-read", { rootId: target.root, messageId: target.reply }],
    ["set-muted", { conversationId: target.id, muted: true }],
    ["delete-message", { id: target.reply }],
  ];
  /** Everything chat stores, to compare before and after. */
  const stored = async () =>
    Promise.all([
      chat.sql`select * from chat_messages order by id`,
      chat.sql`select * from chat_mentions order by message_id, user_id`,
      chat.sql`select * from chat_reactions order by message_id, user_id`,
      chat.sql`select * from chat_read_positions order by conversation_id, user_id`,
      chat.sql`select * from chat_thread_follows order by root_id, user_id`,
    ]);

  beforeAll(async () => {
    chat = await createChatScratch();
    admin = await chat.addUser("admin");
    author = await chat.addUser();
    member = await chat.addUser("observer");
    outsider = await chat.addUser();
    open = await fill((await chat.addChannel("ACME", [author, member])).id);
    general = await fill(await chat.generalId());
    direct = await fill(await chat.addDirect([author, member]));
  }, 120_000);
  afterAll(async () => {
    setRateLimitConnectionForTests(undefined);
    await chat?.drop();
  });

  it("answers 404 to every write that may not open it, before anything else", async () => {
    const before = await stored();
    const closed: [string, Target][] = [
      [outsider, open],
      [admin, direct],
      [admin, { id: MISSING, root: MISSING, reply: MISSING }],
    ];
    const impersonated = { cookie: await chat.signIn(outsider, admin) };
    for (const [user, target] of closed) {
      for (const [path, input] of writes(target)) {
        expect(await chat.post(user, path, input), path).toEqual(NOT_FOUND);
      }
    }
    for (const [path, input] of [
      ...writes(open),
      // Wrong in other ways too, and still only a 404.
      ["send-message", send(open.id, { body: " " })],
      ["edit-message", { id: open.root, body: " " }],
      ["add-reaction", { id: open.root, emoji: "abc" }],
    ] as [string, object][]) {
      expect(await chat.post(outsider, path, input), path).toEqual(NOT_FOUND);
      expect(await chat.post(impersonated, path, input), path).toEqual(
        NOT_FOUND
      );
    }
    // Nobody writes, reads or mutes in a direct one as somebody else.
    const asMember = { cookie: await chat.signIn(author, admin) };
    for (const [path, input] of writes(direct)) {
      expect(await chat.post(asMember, path, input), path).toEqual(NOT_FOUND);
    }
    expect(await stored()).toEqual(before);
  });

  it("refuses every write of an impersonated session, and changes nothing", async () => {
    const before = await stored();
    const impersonated = { cookie: await chat.signIn(author, admin) };
    for (const [path, input] of [...writes(open), ...writes(general)]) {
      const answer = await chat.post(impersonated, path, input);
      expect(answer.status, path).toBe(403);
      expect(answer.body.code, path).toBe("chatImpersonation");
    }
    expect(await stored()).toEqual(before);
  });

  it("stops somebody who left the project", async () => {
    const user = await chat.addUser();
    const { id, project } = await chat.addChannel("LEFT", [user]);
    const sent = await chat.post(user, "send-message", send(id));
    expect(sent.status).toBe(200);
    await chat.sql`delete from project_members where project_id = ${project}`;
    const left = { id, root: sent.body.id, reply: sent.body.id };
    for (const [path, input] of writes(left)) {
      expect(await chat.post(user, path, input), path).toEqual(NOT_FOUND);
    }
  });

  it("lets observers write in a project, and staff in General", async () => {
    const staff = await chat.addUser("staff");
    for (const [user, id] of [
      [member, open.id],
      [staff, general.id],
    ] as const) {
      const sent = await chat.post(user, "send-message", send(id));
      expect(sent.status).toBe(200);
    }
  });

  it("lets only the author edit, and only the author or an administrator delete", async () => {
    for (const user of [member, admin]) {
      const answer = await chat.post(user, "edit-message", {
        id: open.root,
        body: "Changed",
      });
      expect([answer.status, answer.body.code]).toEqual([403, "chatNotAuthor"]);
    }
    for (const role of ["observer", "infra", "engineer"]) {
      const user = await chat.addUser(role);
      const answer = await chat.post(user, "delete-message", {
        id: general.root,
      });
      expect([answer.status, answer.body.code], role).toEqual([
        403,
        "chatNotAuthor",
      ]);
    }
  });

  it("takes 1 to 20,000 characters after trimming", async () => {
    const cases: [string, number, string | undefined][] = [
      ["", 400, "chatMessageEmpty"],
      [" \n ", 400, "chatMessageEmpty"],
      ["x".repeat(20_001), 400, "chatMessageTooLong"],
      [` ${"x".repeat(20_000)}\n`, 200, undefined],
    ];
    for (const [body, status, code] of cases) {
      const sent = await chat.post(
        author,
        "send-message",
        send(open.id, { body })
      );
      expect([sent.status, sent.body.code]).toEqual([status, code]);
      const edited = await chat.post(author, "edit-message", {
        id: open.root,
        body,
      });
      expect([edited.status, edited.body.code]).toEqual([status, code]);
    }
  });

  it("takes only one emoji as a reaction", async () => {
    for (const path of ["add-reaction", "remove-reaction"]) {
      for (const emoji of ["", "abc", "👍👍", "👍".repeat(40)]) {
        const answer = await chat.post(member, path, { id: open.root, emoji });
        expect([answer.status, answer.body.code]).toEqual([
          400,
          "invalidEmoji",
        ]);
      }
    }
  });

  it("answers a retry of a stored message with the quota used up", async () => {
    const first = send(open.id);
    const { body: sent } = await chat.post(author, "send-message", first);
    const chain = {
      incrby: () => chain,
      expire: () => chain,
      exec: async (): Promise<[null, number][]> => [[null, 1000]],
    };
    setRateLimitConnectionForTests({ multi: () => chain });
    try {
      const fresh = await chat.post(author, "send-message", send(open.id));
      expect(fresh.status).toBe(429);
      expect(await chat.post(author, "send-message", first)).toEqual({
        status: 200,
        body: sent,
      });
    } finally {
      setRateLimitConnectionForTests(undefined);
    }
  });

  it("stops a person after 60 messages in a minute, and only them", async () => {
    const counts = new Map<string, number>();
    setRateLimitConnectionForTests({
      multi() {
        let count = 0;
        const chain = {
          incrby(key: string, by: number) {
            count = (counts.get(key) ?? 0) + by;
            counts.set(key, count);
            return chain;
          },
          expire: () => chain,
          exec: async (): Promise<[null, number][]> => [[null, count]],
        };
        return chain;
      },
    });
    const fast = await chat.addUser();
    // A refused message costs nothing.
    await chat.post(fast, "send-message", send(general.id, { body: " " }));
    const statuses: number[] = [];
    for (let i = 0; i < 60; i++) {
      const sent = await chat.post(fast, "send-message", send(general.id));
      statuses.push(sent.status);
    }
    // The minute may turn in the middle; then the count starts again.
    if (counts.size === 1) {
      expect(new Set(statuses)).toEqual(new Set([200]));
      const over = await chat.post(fast, "send-message", send(general.id));
      if (counts.size === 1) {
        expect(over.status).toBe(429);
        expect(over.body).toMatchObject({
          code: "chatRateLimited",
          params: { retryAfterSeconds: expect.any(Number) },
        });
      }
    }
    const other = await chat.post(member, "send-message", send(general.id));
    expect(other.status).toBe(200);
  });
});
