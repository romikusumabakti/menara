import postgres from "postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  type ChatScratch,
  chatScratchEnabled,
  createChatScratch,
} from "@/tests/support/chat-scratch";

// The bell's rows of team chat under everything that deletes: nothing may
// deadlock with them. A third session holds one row while two others run into
// it, so that they meet half way each time and not by luck.
//
//   CHAT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/chat-notices-locks-scratch.test.ts

vi.mock("@/lib/queue", async (original) => ({
  ...(await original<typeof import("@/lib/queue")>()),
  enqueueAll: async () => {},
}));
vi.mock("@/lib/chat/bus", async (original) => ({
  ...(await original<typeof import("@/lib/chat/bus")>()),
  publishChatEvent: async () => {},
  publishBellChange: async () => {},
}));

describe.skipIf(!chatScratchEnabled)("locks around the bell's rows", () => {
  let chat: ChatScratch;
  /** Sessions of their own, beside the app's pool. */
  let pool: ReturnType<typeof postgres>;
  let notices: typeof import("@/lib/chat/notices");
  let sweepFiles: () => Promise<number>;
  let author: string;
  let admin: string;
  let eka: string;
  let project: string;
  let channel: string;

  beforeAll(async () => {
    chat = await createChatScratch();
    notices = await import("@/lib/chat/notices");
    sweepFiles = (await import("@/lib/chat/files")).sweepChatFiles;
    pool = postgres(process.env.DATABASE_URL as string, {
      max: 20,
      onnotice: () => {},
    });
    // Rows enough that Postgres takes an index, which is where orders differ.
    const people = await Promise.all(
      Array.from({ length: 20 }, () => chat.addUser())
    );
    const { id } = await chat.addChannel("FILL");
    await chat.sql`insert into chat_messages
      (conversation_id, author_id, body, nonce)
      select ${id}, ${people[0] as string}, 'x', gen_random_uuid()
      from generate_series(1, 300)`;
    await chat.sql`insert into chat_notices
      (user_id, conversation_id, root_id, message_id)
      select person, ${id}, m.id, m.id
      from chat_messages m, unnest(${people}::uuid[]) person`;
  }, 120_000);
  afterAll(async () => {
    await pool?.end();
    await chat?.drop();
  });
  beforeEach(async () => {
    author = await chat.addUser();
    // Sees the project without being a member: no row of a membership makes
    // the two deletes wait for each other first.
    admin = await chat.addUser("admin");
    eka = await chat.addUser("admin");
    ({ project, id: channel } = await chat.addChannel(
      `L${crypto.randomUUID().slice(0, 6).toUpperCase()}`,
      [author]
    ));
  });

  /** Threads of the channel, each a row for these people, newest on top. */
  const addThreads = async (count: number, people: string[]) => {
    await chat.sql`insert into chat_messages
      (conversation_id, author_id, body, nonce)
      select ${channel}, ${author}, 'x', gen_random_uuid()
      from generate_series(1, ${count})`;
    await chat.sql`insert into chat_thread_follows (root_id, user_id)
      select m.id, person from chat_messages m, unnest(${people}::uuid[]) person
      where m.conversation_id = ${channel}`;
    await chat.sql`insert into chat_notices
      (user_id, conversation_id, root_id, message_id, updated_at)
      select person, ${channel}, m.id, m.id,
        now() - interval '1 day'
          + row_number() over (order by m.id) * interval '1 second'
      from chat_messages m, unnest(${people}::uuid[]) person
      where m.conversation_id = ${channel} order by m.id desc, person`;
    await chat.sql`vacuum analyze chat_notices`;
    const roots = await chat.sql`select id from chat_messages
      where conversation_id = ${channel} order by id`;
    return roots.map((row) => row.id as string);
  };

  /** Holds the one row until `work`, started meanwhile, has run into it. */
  const whileHeld = async (
    row: { user: string; root: string },
    work: () => Promise<unknown>[]
  ) => {
    const release = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const holder = pool.begin(async (tx) => {
      await tx`select 1 from chat_notices
        where user_id = ${row.user} and root_id = ${row.root} for update`;
      held.resolve();
      await release.promise;
    });
    await held.promise;
    const running = Promise.all(work());
    await Bun.sleep(300);
    release.resolve();
    await holder;
    await running;
  };
  const deadlocks = async () => {
    await chat.sql`select pg_stat_force_next_flush()`;
    const [row] = await chat.sql`select deadlocks::int from pg_stat_database
      where datname = current_database()`;
    return row?.deadlocks;
  };
  const notice = (rootId: string, messageId: string, people: string[]) =>
    notices.noticeStatement(
      {
        conversation: { id: channel, kind: "project" },
        message: { id: messageId, rootId, authorId: null },
      },
      people
    );

  it("a project and an account deleted at once", async () => {
    const roots = await addThreads(21, [admin]);
    await whileHeld({ user: admin, root: roots[10] as string }, () => [
      pool`delete from projects where id = ${project}`,
      pool`delete from users where id = ${admin}`,
    ]);
    expect(
      await chat.sql`select 1 from chat_notices where user_id = ${admin}`
    ).toHaveLength(0);
  });

  it("a project deleted while the person clears their bell", async () => {
    const roots = await addThreads(21, [admin]);
    const own = {
      userId: admin,
      isActingAs: false,
      seesAllProjects: true,
    } as never;
    await whileHeld({ user: admin, root: roots[10] as string }, () => [
      pool`delete from projects where id = ${project}`,
      notices.dismissChatNotices(own),
      notices.sweepChatNotices(),
    ]);
  });

  it("a thread's first message, its author's account or the project deleted under a new reply", async () => {
    const [root, other, last] = await addThreads(3, [admin, eka]);
    if (!(root && other && last)) throw new Error("no thread");
    const guest = await chat.addUser("admin");
    for (const id of [root, other, last]) await chat.follow(id, guest);
    const first = [admin, eka].sort()[0] as string;
    for (const [rootId, remove] of [
      [root, () => pool`delete from chat_messages where id = ${root}`],
      [other, () => pool`delete from users where id = ${author}`],
      [last, () => pool`delete from projects where id = ${project}`],
    ] as const) {
      const message = await chat.addMessage(channel, {
        author: null,
        root: rootId,
      });
      await whileHeld({ user: first, root: rootId }, () => [
        notice(rootId, message, [admin, eka, guest]),
        Bun.sleep(100).then(remove),
      ]);
    }
  });

  it("the sweep of a deserted direct conversation", async () => {
    const one = await chat.addUser();
    const two = await chat.addUser();
    const direct = await chat.addDirect([one, two]);
    const message = await chat.addMessage(direct, { author: one });
    await notices.noticeStatement(
      {
        conversation: { id: direct, kind: "direct" },
        message: { id: message, rootId: null, authorId: one },
      },
      [one, two]
    );
    await Promise.all([
      pool`delete from users where id = ${one}`,
      pool`delete from users where id = ${two}`,
      sweepFiles(),
      notices.sweepChatNotices(),
    ]);
    await sweepFiles();
    await notices.sweepChatNotices();
    expect(
      await chat.sql`select 1 from chat_notices
        where conversation_id = ${direct}`
    ).toHaveLength(0);
    expect(
      await chat.sql`select 1 from chat_conversations where id = ${direct}`
    ).toHaveLength(0);
  });

  it("everything at once", { timeout: 60_000 }, async () => {
    const rounds = Number(process.env.LOCK_ROUNDS ?? 3);
    for (let i = 0; i < rounds; i++) {
      const writer = await chat.addUser("admin");
      const reader = await chat.addUser("admin");
      const leaver = await chat.addUser("admin");
      ({ project, id: channel } = await chat.addChannel(
        `M${crypto.randomUUID().slice(0, 6).toUpperCase()}`
      ));
      author = writer;
      const roots = await addThreads(60, [reader, leaver, writer]);
      const reply = (user: string, rootId: string | undefined) =>
        chat.post(user, "send-message", {
          conversationId: channel,
          rootId,
          body: "Hello",
          nonce: crypto.randomUUID(),
        });
      const later = (run: () => PromiseLike<unknown>) =>
        Bun.sleep(Math.random() * 120).then(run);
      const own = {
        userId: reader,
        isActingAs: false,
        seesAllProjects: true,
      } as never;
      const answers = await Promise.all([
        ...roots.slice(0, 20).map((root) => later(() => reply(writer, root))),
        ...roots.slice(0, 20).map((root) => later(() => reply(reader, root))),
        ...roots
          .slice(20, 40)
          .map((id) =>
            later(() => chat.post(writer, "delete-message", { id }))
          ),
        ...roots.slice(40, 50).map((rootId) =>
          later(() =>
            chat.post(reader, "mark-thread-read", {
              rootId,
              messageId: rootId,
            })
          )
        ),
        later(() => notices.dismissChatNotices(own)),
        later(() => notices.sweepChatNotices()),
        later(() => sweepFiles()),
        later(() => pool`delete from users where id = ${leaver}`),
        later(() => pool`delete from projects where id = ${project}`),
      ]);
      for (const answer of answers) {
        const { status } = (answer ?? {}) as { status?: number };
        if (status) expect([200, 404]).toContain(status);
      }
    }
    expect(await deadlocks()).toBe(0);
  });
});
