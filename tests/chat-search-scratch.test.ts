import { sql } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { ChatSearchHit, ChatSearchResult } from "@/lib/chat/types";
import { setRateLimitConnectionForTests } from "@/lib/rate-limit";
import {
  type ChatScratch,
  chatScratchEnabled,
  createChatScratch,
} from "@/tests/support/chat-scratch";

// The search of team chat through its route, on a real Postgres
// (tests/support/chat-scratch.ts). Every test gets its own reader and project
// channel; General is shared, so its texts must be a test's own.
//
//   CHAT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/chat-search-scratch.test.ts
describe.skipIf(!chatScratchEnabled)("searching team chat", () => {
  let chat: ChatScratch;
  let general: string;
  let dana: string;
  let me: string;
  let channel: { id: string; project: string };
  let closed: { id: string; project: string };
  let keys = 0;

  beforeAll(async () => {
    chat = await createChatScratch();
    general = await chat.generalId();
    dana = await chat.addUser("admin", "Dana");
  }, 120_000);
  afterAll(() => chat?.drop());
  beforeEach(async () => {
    setRateLimitConnectionForTests(quota(new Map()));
    me = await chat.addUser();
    keys += 1;
    channel = await chat.addChannel(`KEY${keys}`, [me]);
    closed = await chat.addChannel(`SHUT${keys}`);
    return () => setRateLimitConnectionForTests(undefined);
  });

  const quota = (counts: Map<string, number>) => ({
    multi() {
      let count = 0;
      const chain = {
        incrby(key: string, by: number) {
          // Per quota and person, whatever the minute.
          const name = key.replace(/:\d+$/, "");
          count = (counts.get(name) ?? 0) + by;
          counts.set(name, count);
          return chain;
        },
        expire: () => chain,
        exec: async (): Promise<[null, number][]> => [[null, count]],
      };
      return chain;
    },
  });
  type Asked = { conversationId?: string; authorId?: string; before?: string };
  const path = (q: string, rest: Asked = {}) =>
    `search?${new URLSearchParams({ q, ...rest })}`;
  const search = async (
    q: string,
    rest: Asked = {},
    user = me
  ): Promise<ChatSearchResult> => {
    const { status, body } = await chat.get(user, path(q, rest));
    expect(status, JSON.stringify(body)).toBe(200);
    return body;
  };
  const idsOf = (items: ChatSearchHit[]) => items.map((hit) => hit.messageId);
  const find = async (q: string, rest: Asked = {}, user = me) =>
    idsOf((await search(q, rest, user)).items);
  const say = (body: string, more: { root?: string; author?: string } = {}) =>
    chat.addMessage(channel.id, { author: dana, body, ...more });
  const addFile = (
    conversation: string,
    message: string | null,
    name: string,
    position: number | null = 0
  ) =>
    chat.sql`insert into chat_files (conversation_id, message_id, uploader_id,
      name, content_type, size, position)
      values (${conversation}, ${message}, ${dana}, ${name}, 'text/plain', 1,
        ${position})`;
  const nothing = { items: [], next: null, newestOnly: false };

  it("finds what the person may open, newest first", async () => {
    const direct = await chat.addDirect([me, dana]);
    const others = await chat.addDirect([dana, await chat.addUser()]);
    const body = `Alpaka${keys} moved`;
    const add = (id: string, root?: string) =>
      chat.addMessage(id, { author: dana, body, root });
    const a = await add(channel.id);
    const b = await add(general);
    const c = await add(direct);
    await add(others);
    await add(closed.id);
    const d = await add(channel.id, a);
    const { items, next, newestOnly } = await search(`alpaka${keys}`);
    expect([next, newestOnly]).toEqual([null, false]);
    const author = { id: dana, name: "Dana", image: null, status: null };
    const said = {
      author,
      isSystem: false,
      system: null,
      via: null,
      excerpt: body,
    };
    const at = {
      createdAt: expect.stringMatching(/Z$/),
      editedAt: null,
      fileName: null,
    };
    const inChannel = {
      id: channel.id,
      kind: "project",
      project: {
        id: channel.project,
        key: `KEY${keys}`,
        name: `Project KEY${keys}`,
      },
      people: [],
      deletedCount: 0,
    };
    expect(items).toEqual([
      { ...said, ...at, messageId: d, rootId: a, conversation: inChannel },
      {
        ...said,
        ...at,
        messageId: c,
        rootId: null,
        conversation: {
          id: direct,
          kind: "direct",
          project: null,
          people: [author],
          deletedCount: 0,
        },
      },
      {
        ...said,
        ...at,
        messageId: b,
        rootId: null,
        conversation: {
          id: general,
          kind: "general",
          project: null,
          people: [],
          deletedCount: 0,
        },
      },
      { ...said, ...at, messageId: a, rootId: null, conversation: inChannel },
    ]);

    // As a message itself says it: the browser compares the two.
    const { accessScopeForUser } = await import("@/lib/access-scope");
    const { editMessageFor } = await import("@/server/services/chat");
    const hers = await accessScopeForUser(dana);
    const { editedAt } = await editMessageFor(hers, a, `${body} again`);
    expect(editedAt).not.toBeNull();
    const again = await search(`alpaka${keys} again`);
    expect(again.items).toMatchObject([{ messageId: a, editedAt }]);
  });

  it("wants every word, and takes a part of one in any case", async () => {
    const a = await say("Deploynya sudah SELESAI untuk ACME-12");
    const b = await say("deploy belum");
    const c = await say("部署失败了，请看日志");
    const d = await say("Élan ÇA VA مرحبا بالعالم");
    expect(await find("deploy")).toEqual([b, a]);
    expect(await find("selesai DEPLOY")).toEqual([a]);
    expect(await find("deploy never")).toEqual([]);
    expect(await find("acme-1")).toEqual([a]);
    expect(await find("署失败")).toEqual([c]);
    expect(await find("日志 部署")).toEqual([c]);
    expect(await find("志")).toEqual([c]);
    expect(await find("élan ça")).toEqual([d]);
    expect(await find("رحبا")).toEqual([d]);
  });

  it("narrows with short words, and covers the newest only without a longer one", async () => {
    const a = await say("QA is done with the report");
    await say("The report is late");
    const b = await say("Ask QA");
    expect(await search("report qa")).toMatchObject({
      items: [{ messageId: a }],
      newestOnly: false,
    });
    expect(await search("qa")).toMatchObject({
      items: [{ messageId: b }, { messageId: a }],
      newestOnly: true,
    });
  });

  it("reads a mention as the name alone, and other addresses whole", async () => {
    const { mentionLink } = await import("@/lib/mentions");
    const id = "01900bad-0000-7000-8000-00000012beef";
    const a = await say(`Ask ${mentionLink(id, "Nadia [QA]")}, please`);
    const b = await say(`${mentionLink(id, "Rui")}${mentionLink(id, "Mo")} ok`);
    const c = await say("See [the log](https://example.com/people/bad-12)");
    const d = await say(
      "[@open [@Zed](/PEOPLE/01900BAD-0000-7000-8000-00000012BEEF)"
    );
    const inChannel = { conversationId: channel.id };
    const expected: [string, string[]][] = [
      ["people", [c]],
      ["bad", [c]],
      ["12", [c]],
      ["01900bad", []],
      ["example.com/people", [c]],
      ["nadia [qa],", [a]],
      ["@nadia", [a]],
      ["@rui@mo", [b]],
      ["@open @zed", [d]],
    ];
    for (const [q, found] of expected) {
      expect([q, await find(q, inChannel)]).toEqual([q, found]);
    }
  });

  it("knows a mention as the rest of Menara does", async () => {
    const { mentionLinkPattern, unescapeMentionLabel } = await import(
      "@/lib/mentions"
    );
    const id = "01900000-0000-7000-8000-0000000000a1";
    const bodies = [
      "@",
      "@Ana",
      "@A\\[b\\]",
      "@A\\[b\\] c",
      "@\\\\",
      "@a\\]",
      "@a]",
      "@a\\",
      "Ana",
      "@two\nlines",
      "@Ångström (ana2)",
    ].map((label) => `x [${label}](/people/${id}) [y](/people/${id}0)`);
    for (const body of bodies) {
      const [row] = await chat.sql`select search_text from chat_messages
        where id = ${await say(body)}`;
      expect(row?.search_text).toBe(
        body
          .replace(
            mentionLinkPattern(),
            (_, name) => `@${unescapeMentionLabel(name)}`
          )
          .toLowerCase()
      );
    }
  });

  it("finds a word however its accents are typed", async () => {
    const a = await say("Caf\u00E9 one");
    const b = await say("CAFE\u0301 two");
    await addFile(channel.id, b, "re\u0301sume\u0301.pdf");
    for (const q of ["caf\u00E9", "cafe\u0301", "CAF\u00C9", "f\u00E9"]) {
      expect(await find(q, { conversationId: channel.id })).toEqual([b, a]);
    }
    expect((await search("r\u00E9sum")).items).toMatchObject([
      { messageId: b, fileName: "re\u0301sume\u0301.pdf" },
    ]);
  });

  it("finds what an older version writes", async () => {
    const [row] = await chat.sql`insert into chat_messages
      (conversation_id, author_id, body, nonce)
      values (${channel.id}, ${dana}, 'Written before', gen_random_uuid())
      returning id`;
    expect(await find("written before")).toEqual([row?.id]);
    await chat.sql`update chat_messages set body = 'Changed after'
      where id = ${row?.id as string}`;
    expect(await find("written before")).toEqual([]);
    expect(await find("changed after")).toEqual([row?.id]);
  });

  it("takes every character for itself", async () => {
    const bodies = [
      "a 50% b",
      "a 50x b",
      "snake_case",
      "snakeXcase",
      "C:\\temp",
      'say "it\'s" x-y',
      "c++ or c",
      "ok 👍🏽 ok",
      "100%_\\",
    ];
    const ids: string[] = [];
    for (const body of bodies) ids.push(await say(body));
    const expected: [string, number[]][] = [
      ["50%", [0]],
      ["0%", [8, 0]],
      ["snake_case", [2]],
      ["e_c", [2]],
      ["C:\\temp", [4]],
      ["%_\\", [8]],
      ['"it\'s"', [5]],
      ["x-y", [5]],
      ["c++", [6]],
      ["👍🏽 ok", [7]],
      ["%%", []],
      ["\\\\", []],
      ["'; drop", []],
    ];
    for (const [q, found] of expected) {
      const inChannel = await find(q, { conversationId: channel.id });
      expect([q, inChannel]).toEqual([q, found.map((i) => ids[i])]);
    }
  });

  it("keeps to a conversation, and says the same of a closed one and of none", async () => {
    const a = await say("Keeping to one");
    const root = await chat.addMessage(general, { author: dana });
    const b = await chat.addMessage(general, {
      author: dana,
      root,
      body: "Keeping to one",
    });
    await chat.addMessage(closed.id, { author: dana, body: "Keeping to one" });
    expect(await find("keeping", { conversationId: channel.id })).toEqual([a]);
    expect(await find("keeping", { conversationId: general })).toEqual([b]);
    const others = await chat.addDirect([dana, await chat.addUser()]);
    const answers = [];
    for (const id of [closed.id, others, crypto.randomUUID()]) {
      for (const q of ["keeping", "a", "x".repeat(300)]) {
        answers.push(await chat.get(me, path(q, { conversationId: id })));
      }
    }
    expect(answers.map((answer) => answer.status)).toEqual(
      answers.map(() => 404)
    );
    expect(new Set(answers.map((a) => JSON.stringify(a.body))).size).toBe(1);
  });

  it("keeps to a person, and tells nothing of what they wrote elsewhere", async () => {
    const eka = await chat.addUser("engineer", `Eka ${keys}`);
    const a = await say("Written by", { author: eka });
    await say("Written by");
    const elsewhere = { author: eka, body: "Written by, elsewhere" };
    await chat.addMessage(closed.id, elsewhere);
    const mine = { conversationId: channel.id };
    expect(await find("written", { authorId: eka })).toEqual([a]);
    expect(await find("written", { authorId: eka, ...mine })).toEqual([a]);
    expect(await search("elsewhere", { authorId: eka })).toEqual(nothing);
    expect(await search("written", { authorId: crypto.randomUUID() })).toEqual(
      nothing
    );
  });

  it("finds a message by the name of a file, once", async () => {
    const a = await say("Here it is");
    await addFile(channel.id, a, "Notes.txt", 0);
    await addFile(channel.id, a, "Quarterly_Budget v2.PDF", 1);
    await addFile(channel.id, a, "quarterly budget.pdf", 2);
    const b = await say("The quarterly budget");
    const c = await say("");
    await addFile(channel.id, c, "QB.pdf");
    const said = ({ items }: ChatSearchResult) =>
      items.map((hit) => [hit.messageId, hit.fileName, hit.excerpt]);
    expect(said(await search("budget QUARTERLY"))).toEqual([
      [b, null, "The quarterly budget"],
      [a, "Quarterly_Budget v2.PDF", "Here it is"],
    ]);
    expect(said(await search("quarterly_ v2"))).toEqual([
      [a, "Quarterly_Budget v2.PDF", "Here it is"],
    ]);
    expect(await search("qb")).toMatchObject({
      items: [{ messageId: c, fileName: "QB.pdf", excerpt: "" }],
      newestOnly: true,
    });
    // Neither over two names, nor over a name and the text.
    expect(await find("notes quarterly")).toEqual([]);
    expect(await find("here quarterly")).toEqual([]);
  });

  it("leaves out what is deleted, was not sent or is closed", async () => {
    const root = await say("Gone soon");
    await say("A reply", { root });
    await addFile(channel.id, root, "gone-file.txt");
    await addFile(channel.id, null, "gone-draft.txt", null);
    const shut = await chat.addMessage(closed.id, { author: dana });
    await addFile(closed.id, shut, "gone-shut.txt");
    expect(await find("gone")).toEqual([root]);
    // The text and the file are still stored, as an older version leaves them.
    await chat.sql`update chat_messages set deleted_at = now() where id = ${root}`;
    for (const q of ["gone", "go"]) expect(await find(q)).toEqual([]);
    expect(await find("gone", { conversationId: channel.id })).toEqual([]);
    expect(await find("gone", { authorId: dana })).toEqual([]);
  });

  it("finds what Menara posted by its names, with what it is about", async () => {
    const eka = await chat.addUser("engineer", `Starter ${keys}`);
    const system = {
      type: "deploy",
      result: "failed",
      rollback: false,
      environment: `Staging ${keys}`,
      component: "backend",
      version: "1.24.0",
      startedBy: { userId: eka, name: null },
      runId: crypto.randomUUID(),
    };
    const post = async (said: object, body: string) => {
      const [row] = await chat.sql`insert into chat_messages
        (conversation_id, body, nonce, deployment_id, system)
        values (${channel.id}, ${body}, gen_random_uuid(), gen_random_uuid(),
          ${chat.sql.json(said as never)}) returning id`;
      return row?.id as string;
    };
    const id = await post(system, `Staging ${keys} · backend · 1.24.0`);
    const { runId: _, ...said } = system;
    for (const q of [`staging ${keys}`, "backend 1.24.0", "staging 1.24"]) {
      expect(await search(q)).toMatchObject({
        items: [
          {
            messageId: id,
            author: null,
            isSystem: true,
            via: null,
            excerpt: `Staging ${keys} · backend · 1.24.0`,
            system: {
              ...said,
              startedBy: { userId: eka, name: `Starter ${keys}` },
              href: null,
            },
          },
        ],
      });
    }
    expect(await find("backend", { authorId: eka })).toEqual([]);
    expect(await find("failed")).toEqual([]);
    const later = await post({ type: "later" }, "Something newer");
    expect((await search("newer")).items).toMatchObject([
      { messageId: later, author: null, isSystem: true, system: null },
    ]);
  });

  it("has no direct conversation for who acts as somebody, and for an agent", async () => {
    const direct = await chat.addDirect([me, dana]);
    const body = `Between us ${keys}`;
    const id = await chat.addMessage(direct, { author: dana, body });
    await addFile(direct, id, `between-${keys}.txt`);
    const a = await say(body);
    const q = `between ${keys}`;
    expect(await find(q)).toEqual([a, id]);

    const cookie = await chat.signIn(me, dana);
    const ask = (rest?: Asked) =>
      chat.app.request(`/api/chat/${path(q, rest)}`, { headers: { cookie } });
    const acting = (await (await ask()).json()) as ChatSearchResult;
    expect(idsOf(acting.items)).toEqual([a]);
    expect((await ask({ conversationId: direct })).status).toBe(404);

    const { accessScopeForUser } = await import("@/lib/access-scope");
    const { searchChatFor } = await import("@/server/services/chat");
    const agent = await accessScopeForUser(me);
    expect(idsOf((await searchChatFor(agent, { q })).items)).toEqual([a]);
    await expect(
      searchChatFor(agent, { q, conversationId: direct })
    ).rejects.toMatchObject({ status: 404 });
  });

  it("finds nothing any more once the access is gone", async () => {
    await say("Losing access");
    expect(await find("losing")).toHaveLength(1);
    await chat.sql`delete from project_members
      where project_id = ${channel.project} and user_id = ${me}`;
    for (const q of ["losing", "lo"]) {
      expect(
        (await search(q)).items.map((i) => i.conversation.id)
      ).not.toContain(channel.id);
    }
    expect(
      (await chat.get(me, path("losing", { conversationId: channel.id })))
        .status
    ).toBe(404);
  });

  it("pages without a gap or a repeat while messages arrive", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 75; i++) {
      const id = await say(i % 3 ? `Paging ${i}` : "See the file", {});
      if (i % 3 === 0) {
        await addFile(channel.id, id, `paging-${i}.txt`, 0);
        await addFile(channel.id, id, `paging-${i}-b.txt`, 1);
      }
      ids.unshift(id);
    }
    const seen: string[][] = [];
    for (const q of ["paging", "pa"]) {
      const found: string[] = [];
      const filter = { conversationId: channel.id };
      let page = await search(q, filter);
      found.push(...idsOf(page.items));
      while (page.next) {
        await say(`Paging, later ${found.length}`);
        page = await search(q, { ...filter, before: page.next });
        found.push(...idsOf(page.items));
      }
      seen.push(found);
    }
    expect(seen[0]).toEqual(ids);
    // The ones that came during the first round are first now.
    expect(seen[1]?.slice(-75)).toEqual(ids);
    expect(new Set(seen[1]).size).toBe(seen[1]?.length);
  });

  it("refuses too little and too much, with a code", async () => {
    for (const q of ["a", " ", "👍", "a b"]) {
      expect(await chat.get(me, path(q))).toMatchObject({
        status: 400,
        body: { code: "chatSearchTooShort" },
      });
    }
    for (const q of ["ab ".repeat(50), "a".repeat(2_000)]) {
      expect(await chat.get(me, path(q))).toMatchObject({
        status: 400,
        body: {
          code: "chatSearchTooLong",
          params: { characters: 200, words: 10 },
        },
      });
    }
    expect((await chat.get(me, "search")).status).toBe(400);
    expect((await chat.get(me, "search?q=abc&before=x")).status).toBe(400);
    expect((await chat.get(me, path("ab\u0000cd"))).status).toBe(200);
  });

  it("stops a person after 60 in a minute", async () => {
    setRateLimitConnectionForTests(quota(new Map()));
    // A refused one costs nothing.
    expect((await chat.get(me, path("a"))).status).toBe(400);
    for (let i = 0; i < 60; i++) await search("quota");
    expect(await chat.get(me, path("quota"))).toMatchObject({
      status: 429,
      body: {
        code: "chatSearchRateLimited",
        params: { retryAfterSeconds: expect.any(Number) },
      },
    });
    await search("quota", {}, dana);
  });

  it("does not fail or wait on a text nested beyond reason", async () => {
    for (let i = 0; i < 30; i++) {
      await say(`${">".repeat(19_000)} nested`);
    }
    const started = performance.now();
    const { items } = await search("nested", { conversationId: channel.id });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(items).toHaveLength(30);
    expect(items[0]?.excerpt).toMatch(/> nested$/);
  });

  it("takes for letters what the index does", async () => {
    const { searchWords } = await import("@/lib/chat/search-words");
    const isLong = (char: string) => {
      const words = searchWords(`${char.repeat(3)} ab`);
      return typeof words !== "string" && words[0]?.long;
    };
    // Every third letter of the first plane, and the emoji and CJK beyond.
    const rows = await chat.sql<{ char: string; indexed: boolean }[]>`
      select chr(n) as char, cardinality(show_trgm(repeat(chr(n), 3))) > 0
        as indexed
      from generate_series(33, 205743) n
      where n not between 55296 and 57343
        and repeat(chr(n), 3) is nfc normalized`;
    const slow = rows.filter((r) => isLong(r.char) && !r.indexed);
    const cautious = rows.filter((r) => !isLong(r.char) && r.indexed);
    expect(cautious).toEqual([]);
    // Letters newer than the database's own table.
    expect(slow.length).toBeLessThan(5_000);
    const common = /[\p{sc=Latin}\p{sc=Arabic}\p{sc=Han}]/u;
    const old = (r: { char: string }) =>
      common.test(r.char) && r.char < "\uA7CE" && r.char !== "\u088F";
    expect(slow.filter(old)).toEqual([]);
  });

  describe("among many messages", () => {
    const fill = (conversation: string, count: number, hoursAgo: number) =>
      chat.sql`insert into chat_messages
        (id, conversation_id, author_id, body, nonce, created_at)
        select uuidv7(-(${`${hoursAgo} hours`}::interval - n * interval '1 ms')),
          ${conversation}, ${dana}, 'Filler text ' || n, gen_random_uuid(),
          now() - ${`${hoursAgo} hours`}::interval
        from generate_series(1, ${count}) n`;

    it("finds a longer word anywhere, a short one in the newest 100,000 of one's own", async () => {
      const old = await chat.addMessage(channel.id, {
        author: dana,
        body: "Zebra zz at the beginning, no filler",
        hoursAgo: 50,
      });
      await fill(channel.id, 99_000, 40);
      // Not the reader's, so they do not count.
      await fill(closed.id, 20_000, 30);
      const filter = { conversationId: channel.id };
      const recent = await chat.addMessage(channel.id, {
        author: dana,
        body: "Zebra zz again",
        hoursAgo: 1,
      });
      await chat.sql`analyze chat_messages`;
      for (const rest of [{}, filter, { authorId: dana }]) {
        expect(await find("zebra", rest)).toEqual([recent, old]);
        expect(await find("zebra at", rest)).toEqual([old]);
        // Most messages have the longer word.
        expect(await find("filler zz", rest)).toEqual([old]);
      }
      expect(await find("zz", filter)).toEqual([recent, old]);
      await fill(channel.id, 1_000, 20);
      expect(await find("zz", filter)).toEqual([recent]);
      expect(await find("zz")).toEqual([recent]);
      // The same messages are covered from a later page.
      expect(await find("zz", { ...filter, before: recent })).toEqual([]);
      expect(await find("zebra", { ...filter, before: recent })).toEqual([old]);
    }, 60_000);
  });

  describe("that takes too long", () => {
    // Searches wait for the table, as they would in a slow one.
    const blocked = async (during: () => Promise<void>) => {
      const held = await chat.sql.reserve();
      await held`begin`;
      await held`lock table chat_messages in access exclusive mode`;
      try {
        await during();
      } finally {
        await held`rollback`;
        held.release();
      }
    };
    const connections = async () =>
      (
        await chat.sql`select pid from pg_stat_activity
          where datname = current_database() order by pid`
      ).map((row) => row.pid);

    it("is refused after three seconds, and leaves its connection and place", async () => {
      const id = await say("Slow to find");
      await find("slow to find");
      const before = await connections();
      await blocked(async () => {
        const started = performance.now();
        const answer = await chat.get(me, path("slow to find"));
        expect(answer).toMatchObject({
          status: 422,
          body: { code: "chatSearchTooSlow" },
        });
        const took = performance.now() - started;
        expect(took).toBeGreaterThan(2_900);
        expect(took).toBeLessThan(4_000);
      });
      expect(await find("slow to find")).toEqual([id]);
      expect(await connections()).toEqual(expect.arrayContaining(before));
    }, 20_000);

    it("has one limit for all its steps", async () => {
      const { searchMessages, SearchTimeoutError } = await import(
        "@/lib/chat/search"
      );
      const { searchWords } = await import("@/lib/chat/search-words");
      const { accessScopeForUser } = await import("@/lib/access-scope");
      const words = searchWords("never there");
      if (typeof words === "string") throw new Error(words);
      const scope = await accessScopeForUser(me);
      await expect(
        searchMessages(scope, words, {}, { maxTime: 0 })
      ).rejects.toThrow(SearchTimeoutError);
    });

    it("keeps nobody else waiting, and refuses the same person's others", async () => {
      await blocked(async () => {
        const first = chat.get(me, path("slow"));
        await Bun.sleep(100);
        const started = performance.now();
        const others = Array.from({ length: 40 }, () =>
          chat.get(me, path("slow"))
        );
        // Every connection of the pool but one is free for the rest.
        await Promise.all(
          Array.from({ length: 9 }, () => chat.pgClient()`select pg_sleep(0.2)`)
        );
        expect(performance.now() - started).toBeLessThan(1_900);
        for (const other of await Promise.all(others)) {
          expect(other).toMatchObject({
            status: 429,
            body: { code: "chatSearchBusy" },
          });
        }
        expect(performance.now() - started).toBeLessThan(2_900);
        expect((await first).status).toBe(422);
      });
    }, 20_000);

    it("is not run once the browser gave up in line", async () => {
      const { searchChatFor } = await import("@/server/services/chat");
      const { accessScopeForUser } = await import("@/lib/access-scope");
      const scope = await accessScopeForUser(me);
      await blocked(async () => {
        const first = searchChatFor(scope, { q: "slow" }).catch(() => {});
        await Bun.sleep(100);
        const gone = new AbortController();
        const unsafe = vi.spyOn(chat.pgClient(), "unsafe");
        const second = searchChatFor(scope, { q: "gone" }, gone.signal);
        await Bun.sleep(100);
        gone.abort();
        await expect(second).rejects.toMatchObject({ status: 429 });
        await first;
        expect(
          JSON.stringify(unsafe.mock.calls.map((c) => c[1]))
        ).not.toContain("%gone%");
        unsafe.mockRestore();
      });
    }, 20_000);
  });

  it("has an index for what it compares", async () => {
    const { db } = await import("@/lib/db");
    const { chatFiles, chatMessages } = await import("@/lib/db/schema");
    const { hasAllIndexed } = await import("@/lib/chat/search");
    for (const [table, column, index] of [
      [chatMessages, chatMessages.searchText, "chat_messages_search_idx"],
      [chatFiles, chatFiles.searchName, "chat_files_search_idx"],
    ] as const) {
      const plan = await db.transaction(async (tx) => {
        await tx.execute("set local enable_seqscan = off");
        await tx.execute("set local enable_indexscan = off");
        const query = sql`explain select 1 from ${table}
          where ${table === chatMessages ? sql`${chatMessages.deletedAt} is null and` : sql``}
            ${hasAllIndexed(column, [{ text: "Report", long: true }])}`;
        return tx.execute(query);
      });
      expect(JSON.stringify(plan)).toContain(`Bitmap Index Scan on ${index}`);
    }
  });

  it("never prepares its query", async () => {
    const unsafe = vi.spyOn(chat.pgClient(), "unsafe");
    await search("prepared");
    const options = unsafe.mock.calls.map((call) => (call as unknown[])[2]);
    unsafe.mockRestore();
    expect(options.length).toBeGreaterThan(0);
    for (const o of options) expect(o).toEqual({ prepare: false });
  });

  it("alone reads the columns made for it", async () => {
    const unsafe = vi.spyOn(chat.pgClient(), "unsafe");
    const id = await say("Read by others");
    await chat.get(me, `get-messages?conversationId=${channel.id}`);
    await chat.get(me, `get-thread?rootId=${id}`);
    const read = unsafe.mock.calls.map((call) => String(call[0]));
    unsafe.mockRestore();
    expect(read.join()).toContain('"chat_messages"."body"');
    expect(read.join()).not.toMatch(/search_(text|name)/);
  });
});
