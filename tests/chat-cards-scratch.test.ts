import type postgres from "postgres";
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
  ChatCard,
  ChatIssueDiscussions,
  ChatMessage,
  ChatMessagePage,
} from "@/lib/chat/types";
import {
  type ChatScratch,
  chatScratchEnabled,
  createChatScratch,
} from "@/tests/support/chat-scratch";

// Cards for issues and deploys under a message, and "Discussed in chat" on an
// issue, through the routes on a real Postgres (tests/support/chat-scratch.ts).
//
//   CHAT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/chat-cards-scratch.test.ts

const ORIGIN = "http://localhost:3000";

describe.skipIf(!chatScratchEnabled)("work in chat", () => {
  let chat: ChatScratch;
  let sql: ReturnType<typeof postgres>;
  let admin: string;
  let dana: string;
  let eka: string;
  /** Has an account, but is in no project. */
  let omar: string;
  let server: string;
  let general: string;
  /** Dana's and Eka's. */
  let direct: string;
  /** Dana's and Eka's project, and one that only Dana is in. */
  let shared: { id: string; project: string; key: string };
  let hidden: { id: string; project: string; key: string };
  let keys = 0;

  const first = <T>(rows: readonly T[]): T => {
    const [row] = rows;
    if (!row) throw new Error("expected a row");
    return row;
  };

  beforeAll(async () => {
    chat = await createChatScratch();
    sql = chat.sql;
    admin = await chat.addUser("admin", "Ada");
    dana = await chat.addUser("engineer", "Dana");
    eka = await chat.addUser("engineer", "Eka");
    omar = await chat.addUser("engineer", "Omar");
    server = first(
      await sql`insert into servers (name, host, username)
        values ('Example', '192.0.2.5', 'ops') returning id`
    ).id;
    const connection = first(
      await sql`insert into ci_connections (name, provider, forge, base_url)
        values ('CI', 'woodpecker', 'bitbucket', 'https://ci.example.com')
        returning id`
    ).id;
    for (const component of ["acme-backend", "acme-frontend"]) {
      await sql`insert into app_components
        (component_key, ci_connection_id, repo_full_name, bundle_image,
          notify_secret)
        values (${component}, ${connection}, ${`acme/${component}`},
          ${`${component}-deploy`}, 'not-a-secret')`;
    }
    await chat.get(dana, "list-conversations");
    general = await chat.generalId();
    direct = await chat.addDirect([dana, eka]);
  }, 120_000);
  afterAll(() => chat?.drop());
  beforeEach(async () => {
    keys += 1;
    const [a, b] = [`ACME${keys}`, `BETA${keys}`];
    shared = { ...(await chat.addChannel(a, [dana, eka])), key: a };
    hidden = { ...(await chat.addChannel(b, [dana])), key: b };
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const addIssue = async (
    project: string,
    number: number,
    { title = `Issue ${number}`, jiraKey = null as string | null } = {}
  ): Promise<string> =>
    first(
      await sql`insert into issues (project_id, number, title, status, type,
          jira_key, jira_issue_id)
        values (${project}, ${number}, ${title}, 'in_progress', 'bug',
          ${jiraKey}, ${jiraKey && `id-${jiraKey}`})
        returning id`
    ).id;

  type Deployed = {
    status?: string;
    started?: boolean;
    components?: string[];
    slug?: string;
  };
  /** A deploy run in the project, of one deployment per component. */
  const addRun = async (
    project: string,
    {
      status = "success",
      started = true,
      components = ["acme-backend"],
      slug = `live-${crypto.randomUUID().slice(0, 8)}`,
    }: Deployed = {}
  ): Promise<{ run: string; slug: string; environment: string }> => {
    const environment = first(
      await sql`insert into environments (project_id, name, slug, kind)
        values (${project}, 'Production', ${slug}, 'prod') returning id`
    ).id;
    const run = first(
      await sql`insert into runs (environment_id, description, kind, run_at)
        values (${environment}, 'Deploy', 'deploy', now()) returning id`
    ).id;
    for (const component of components) {
      const target = first(
        await sql`insert into deploy_targets (environment_id, component_key,
            server_id, source_branch, deploy_dir, services)
          values (${environment}, ${component}, ${server}, 'main',
            ${`/srv/${component}`}, ${["web"]}) returning id`
      ).id;
      await sql`insert into deployments (target_id, environment_id, run_id, tag,
          trigger, status, started_at)
        values (${target}, ${environment}, ${run}, 'v1.2.3', 'manual',
          ${status}, ${started ? sql`now()` : null})`;
    }
    return { run, slug, environment };
  };

  const ok = async <T>(answer: Promise<{ status: number; body: T }>) => {
    const { status, body } = await answer;
    expect(status, JSON.stringify(body)).toBe(200);
    return body;
  };
  const send = (
    user: string,
    conversationId: string,
    body: string,
    rest = {}
  ): Promise<ChatMessage> =>
    ok(
      chat.post(user, "send-message", {
        conversationId,
        body,
        nonce: crypto.randomUUID(),
        ...rest,
      })
    );
  const read = (user: string, id: string): Promise<ChatMessage> =>
    ok(chat.get(user, `get-message?id=${id}`));
  const cardsOf = async (user: string, id: string): Promise<ChatCard[]> =>
    (await read(user, id)).cards;
  const keysOf = (cards: ChatCard[]) =>
    cards.map((card) => (card.kind === "issue" ? card.key : card.version));
  const linksOf = async (message: string): Promise<string[]> =>
    (
      await sql`select issue_id from chat_issue_links
        where message_id = ${message}`
    )
      .map((row) => row.issue_id as string)
      .sort();

  describe("cards", () => {
    it("show an issue by key and by both addresses", async () => {
      await addIssue(shared.project, 1, { title: "Import fails" });
      await addIssue(shared.project, 2);
      await addIssue(shared.project, 3);
      const sent = await send(
        dana,
        general,
        `${shared.key}-1 ${ORIGIN}/id/${shared.key}/issues/2 ${ORIGIN}/issues/key/${shared.key}-3`
      );
      expect(keysOf(sent.cards)).toEqual(
        [1, 2, 3].map((n) => `${shared.key}-${n}`)
      );
      expect(sent.cards[0]).toEqual({
        kind: "issue",
        key: `${shared.key}-1`,
        title: "Import fails",
        status: "in_progress",
        type: "bug",
        href: `/${shared.key}/issues/1`,
      });
      expect(await cardsOf(eka, sent.id)).toEqual(sent.cards);
      const page = await ok<ChatMessagePage>(
        chat.get(eka, `get-messages?conversationId=${general}&limit=1`)
      );
      expect(page.messages[0]?.cards).toEqual(sent.cards);
    });

    it("show the present title and status", async () => {
      const issue = await addIssue(shared.project, 1);
      const { id } = await send(dana, shared.id, `${shared.key}-1`);
      await sql`update issues set title = 'New', status = 'closed'
        where id = ${issue}`;
      expect(await cardsOf(dana, id)).toMatchObject([
        { title: "New", status: "closed" },
      ]);
      await sql`delete from issues where id = ${issue}`;
      expect(await cardsOf(dana, id)).toEqual([]);
    });

    it("find an issue by its Jira key, once beside its own", async () => {
      const jiraKey = `JIRA${keys}-77`;
      await addIssue(shared.project, 1, { jiraKey });
      const byJira = await send(dana, shared.id, `See ${jiraKey}`);
      expect(byJira.cards).toMatchObject([
        { key: jiraKey, href: `/${shared.key}/issues/1` },
      ]);
      const twice = await send(dana, shared.id, `${shared.key}-1 ${jiraKey}`);
      expect(twice.cards).toEqual(byJira.cards);
    });

    it("prefer Menara's own key to the same key in Jira", async () => {
      await addIssue(shared.project, 5, { title: "Ours" });
      await addIssue(hidden.project, 1, {
        title: "Theirs",
        jiraKey: `${shared.key}-5`,
      });
      const sent = await send(dana, general, `${shared.key}-5`);
      expect(sent.cards).toMatchObject([{ title: "Ours" }]);
    });

    it.each([
      ["queued", { status: "queued", started: false }, "queued"],
      ["running", { status: "running" }, "running"],
      ["success", { status: "success" }, "success"],
      ["failed", { status: "failed" }, "failed"],
      ["canceled", { status: "failed", started: false }, "canceled"],
      ["overtaken", { status: "superseded", started: false }, "superseded"],
    ])("show a deploy that is %s", async (_, deployed, result) => {
      const { run, slug } = await addRun(shared.project, deployed);
      const href = `/${shared.key}/${slug}/history/${run}`;
      const sent = await send(eka, shared.id, `Look: ${ORIGIN}/en${href}`);
      expect(sent.cards).toEqual([
        {
          kind: "deploy",
          environment: "Production",
          version: "v1.2.3",
          component: ["acme-backend"],
          result,
          href,
        },
      ]);
    });

    it("name every component of a run", async () => {
      const { run } = await addRun(shared.project, {
        components: ["acme-frontend", "acme-backend"],
      });
      const sent = await send(dana, shared.id, `[x](/A1/b/history/${run})`);
      expect(sent.cards).toMatchObject([
        { component: ["acme-backend", "acme-frontend"], result: "success" },
      ]);
    });

    it("claim no success for a run of which a part was overtaken", async () => {
      const { run } = await addRun(shared.project, {
        components: ["acme-frontend", "acme-backend"],
      });
      await sql`update deployments set status = 'superseded', started_at = null
        where id = (select id from deployments where run_id = ${run} limit 1)`;
      const sent = await send(dana, shared.id, `[x](/A1/b/history/${run})`);
      expect(sent.cards).toMatchObject([{ result: "superseded" }]);
    });

    it("lead to where a run is now, and leave out one that is no deploy", async () => {
      const { run, environment } = await addRun(shared.project);
      const { id } = await send(
        dana,
        shared.id,
        `[x](/OLD/old/history/${run})`
      );
      await sql`update environments set slug = 'renamed'
        where id = ${environment}`;
      expect(await cardsOf(dana, id)).toMatchObject([
        { href: `/${shared.key}/renamed/history/${run}` },
      ]);
      const backup = first(
        await sql`insert into runs (environment_id, description, kind, run_at)
          values (${environment}, 'Backup', 'backup', now()) returning id`
      ).id;
      const other = await send(dana, shared.id, `[x](/A1/b/history/${backup})`);
      expect(other.cards).toEqual([]);
    });

    it("are of the first three targets, whoever may see them", async () => {
      for (const n of [1, 2, 3, 4]) await addIssue(shared.project, n);
      await addIssue(hidden.project, 1);
      const body = `${shared.key}-1 ${hidden.key}-1 ${shared.key}-2 ${shared.key}-3 ${shared.key}-4`;
      const sent = await send(dana, general, body);
      expect(keysOf(sent.cards)).toEqual([
        `${shared.key}-1`,
        `${hidden.key}-1`,
        `${shared.key}-2`,
      ]);
      // A gap, and no later one in its place.
      expect(keysOf(await cardsOf(eka, sent.id))).toEqual([
        `${shared.key}-1`,
        `${shared.key}-2`,
      ]);
    });

    it("tell nothing of what the reader may not see", async () => {
      const jiraKey = `HID${keys}-9`;
      await addIssue(hidden.project, 1, { jiraKey });
      const { run } = await addRun(hidden.project);
      const real = await send(
        dana,
        general,
        `${hidden.key}-1 ${ORIGIN}/${hidden.key}/live/history/${run}`
      );
      const byJira = await send(dana, general, jiraKey);
      const none = await send(
        dana,
        general,
        `${hidden.key}-999 ${ORIGIN}/${hidden.key}/live/history/${crypto.randomUUID()}`
      );
      expect(real.cards).toHaveLength(2);
      expect(byJira.cards).toHaveLength(1);
      for (const reader of [eka, omar]) {
        const shape = async (id: string) => {
          const message = await read(reader, id);
          return { ...message, id: "", body: "", createdAt: "" };
        };
        expect(await shape(real.id)).toEqual(await shape(none.id));
        expect(await shape(byJira.id)).toEqual(await shape(none.id));
        expect((await read(reader, real.id)).cards).toEqual([]);
      }
      expect(await cardsOf(admin, real.id)).toEqual(real.cards);
    });

    it("go with the access to the project", async () => {
      await addIssue(hidden.project, 1);
      const { run } = await addRun(hidden.project);
      await sql`insert into project_members (project_id, user_id)
        values (${hidden.project}, ${eka})`;
      const { id } = await send(
        dana,
        general,
        `${hidden.key}-1 [x](/A1/b/history/${run})`
      );
      expect(await cardsOf(eka, id)).toHaveLength(2);
      await sql`delete from project_members
        where project_id = ${hidden.project} and user_id = ${eka}`;
      expect(await cardsOf(eka, id)).toEqual([]);
    });

    it("show each member of a direct conversation their own", async () => {
      await addIssue(shared.project, 1);
      await addIssue(hidden.project, 1);
      const sent = await send(dana, direct, `${hidden.key}-1 ${shared.key}-1`);
      expect(sent.cards).toHaveLength(2);
      expect(keysOf(await cardsOf(eka, sent.id))).toEqual([`${shared.key}-1`]);
    });

    it("follow the project's new key, and the old one no more", async () => {
      await addIssue(shared.project, 1);
      const old = await send(dana, general, `${shared.key}-1`);
      const key = `NEW${keys}`;
      await sql`update projects set key = ${key} where id = ${shared.project}`;
      expect(await cardsOf(dana, old.id)).toEqual([]);
      expect((await send(dana, general, `${key}-1`)).cards).toMatchObject([
        { key: `${key}-1`, href: `/${key}/issues/1` },
      ]);
    });

    it("are not for a message by Menara, nor a deleted one", async () => {
      await addIssue(shared.project, 1);
      const body = `Production · acme-backend · ${shared.key}-1`;
      const posted = first(
        await sql`insert into chat_messages
            (conversation_id, body, nonce, deployment_id)
          values (${shared.id}, ${body}, ${crypto.randomUUID()},
            ${crypto.randomUUID()}) returning id`
      ).id;
      expect(await cardsOf(dana, posted)).toEqual([]);
      const { id } = await send(dana, shared.id, `${shared.key}-1`);
      await send(eka, shared.id, "Yes", { rootId: id });
      await ok(chat.post(dana, "delete-message", { id }));
      expect(await read(dana, id)).toMatchObject({ deleted: true, cards: [] });
    });

    it("take three queries more for a page, whatever it holds", async () => {
      const { run } = await addRun(shared.project);
      for (const n of [1, 2, 3]) await addIssue(shared.project, n);
      const client = chat.pgClient();
      const count = async (conversation: string) => {
        const asked = vi.spyOn(client, "unsafe");
        try {
          await ok(
            chat.get(dana, `get-messages?conversationId=${conversation}`)
          );
          return asked.mock.calls.length;
        } finally {
          asked.mockRestore();
        }
      };
      for (let i = 0; i < 50; i++) {
        await chat.addMessage(hidden.id, { author: dana, body: "Plain" });
        await chat.addMessage(shared.id, {
          author: dana,
          body: `${shared.key}-${1 + (i % 3)} NONE-${i + 1} [x](/A1/b/history/${run})`,
        });
      }
      // Messages by Menara link to their run in the same query.
      await sql`update chat_messages set deployment_id = gen_random_uuid(),
          system = ${sql.json({
            type: "deploy",
            result: "success",
            rollback: false,
            environment: "Production",
            component: "acme-backend",
            version: "v1.2.3",
            startedBy: null,
            runId: run,
          })}
        where id in (select id from chat_messages
          where conversation_id = ${shared.id} order by id desc limit 10)`;
      const plain = await count(hidden.id);
      expect(plain).toBeGreaterThan(3);
      expect((await count(shared.id)) - plain).toBeLessThanOrEqual(3);
    });

    it("are left out when one cannot be looked up, and the messages stay", async () => {
      await addIssue(shared.project, 1);
      const { run } = await addRun(shared.project);
      const { id } = await send(
        dana,
        shared.id,
        `${shared.key}-1 [x](/A1/b/history/${run})`
      );
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      await sql`alter table deployments rename to deployments_away`;
      try {
        expect(await read(dana, id)).toMatchObject({
          body: expect.stringContaining(`${shared.key}-1`),
          cards: [],
        });
      } finally {
        await sql`alter table deployments_away rename to deployments`;
      }
      expect(logged).toHaveBeenCalled();
      // What people write does not go to the log.
      expect(JSON.stringify(logged.mock.calls)).not.toContain(shared.key);
      expect(await cardsOf(dana, id)).toHaveLength(2);
    });
  });

  describe("links to issues", () => {
    it("are stored with a message, each issue once", async () => {
      const jiraKey = `JL${keys}-1`;
      const a = await addIssue(shared.project, 1, { jiraKey });
      const rest: string[] = [];
      for (const n of [2, 3, 4]) rest.push(await addIssue(hidden.project, n));
      const sent = await send(
        dana,
        general,
        `${shared.key}-1 ${jiraKey} ${ORIGIN}/${hidden.key}/issues/2 ${hidden.key}-3 ${hidden.key}-4 NONE-1 \`${hidden.key}-5\``
      );
      // All of them, not only those with a card.
      expect(await linksOf(sent.id)).toEqual([a, ...rest].sort());
      const reply = await send(eka, general, `${shared.key}-1`, {
        rootId: sent.id,
      });
      expect(await linksOf(reply.id)).toEqual([a]);
    });

    it("are not stored for an issue the author may not see", async () => {
      await addIssue(hidden.project, 1, { jiraKey: `SEC${keys}-1` });
      const sent = await send(eka, general, `${hidden.key}-1 SEC${keys}-1`);
      expect(await linksOf(sent.id)).toEqual([]);
    });

    it("are not stored for a direct conversation", async () => {
      await addIssue(shared.project, 1);
      const sent = await send(dana, direct, `${shared.key}-1`);
      await ok(
        chat.post(dana, "edit-message", {
          id: sent.id,
          body: `${shared.key}-1!`,
        })
      );
      expect(await linksOf(sent.id)).toEqual([]);
    });

    it("follow an edit, and go with the message and the issue", async () => {
      const a = await addIssue(shared.project, 1);
      const b = await addIssue(shared.project, 2);
      const c = await addIssue(shared.project, 3);
      const { id } = await send(
        dana,
        shared.id,
        `${shared.key}-1 ${shared.key}-2`
      );
      expect(await linksOf(id)).toEqual([a, b].sort());
      await ok(
        chat.post(dana, "edit-message", {
          id,
          body: `${shared.key}-2 ${shared.key}-3`,
        })
      );
      expect(await linksOf(id)).toEqual([b, c].sort());
      await sql`delete from issues where id = ${b}`;
      expect(await linksOf(id)).toEqual([c]);
      await send(eka, shared.id, "Yes", { rootId: id });
      await ok(chat.post(dana, "delete-message", { id }));
      expect(await linksOf(id)).toEqual([]);
    });

    it("do not hold up a send while an issue is being deleted", async () => {
      const a = await addIssue(shared.project, 1);
      const b = await addIssue(shared.project, 2);
      const sent = Promise.withResolvers<ChatMessage>();
      await sql.begin(async (tx) => {
        await tx`delete from issues where id = ${a}`;
        sent.resolve(
          await send(dana, shared.id, `${shared.key}-1 ${shared.key}-2`)
        );
      });
      expect(await linksOf((await sent.promise).id)).toEqual([b]);
    }, 10_000);

    it("survive a project that is deleted at the same time", async () => {
      // Both ways round: what a delete touches first is up to the database.
      for (const from of ["issues", "chat_conversations"] as const) {
        const other = await chat.addChannel(`DEL${keys}${from.length}`, [dana]);
        await addIssue(other.project, 1);
        const key = `DEL${keys}${from.length}`;
        const answers: Promise<{ status: number }>[] = [];
        await sql.begin(async (tx) => {
          await tx`select id from projects where id = ${other.project}
            for update`;
          await tx`delete from ${tx(from)} where project_id = ${other.project}`;
          for (const conversationId of [other.id, general]) {
            answers.push(
              chat.post(dana, "send-message", {
                conversationId,
                body: `${key}-1`,
                nonce: crypto.randomUUID(),
              })
            );
          }
          await Bun.sleep(300);
          await tx`delete from projects where id = ${other.project}`;
        });
        const [inIt, inGeneral] = await Promise.all(answers);
        expect([200, 404]).toContain(inIt?.status);
        expect(inGeneral?.status).toBe(200);
      }
    }, 20_000);

    it("are changed without waiting for an issue that is being deleted", async () => {
      const a = await addIssue(shared.project, 1);
      await addIssue(shared.project, 2);
      const { id } = await send(
        dana,
        shared.id,
        `${shared.key}-1 ${shared.key}-2`
      );
      await sql.begin(async (tx) => {
        await tx`delete from issues where id = ${a}`;
        await ok(chat.post(dana, "edit-message", { id, body: "None" }));
      });
      expect(await linksOf(id)).toEqual([]);
    }, 10_000);

    it("let a message be deleted while its project is", async () => {
      for (const from of ["issues", "chat_conversations"] as const) {
        const key = `RM${keys}${from.length}`;
        const other = await chat.addChannel(key, [dana]);
        await addIssue(other.project, 1);
        const { id } = await send(dana, other.id, `${key}-1`);
        let answer: Promise<{ status: number }> | undefined;
        await sql.begin(async (tx) => {
          await tx`select id from projects where id = ${other.project}
            for update`;
          await tx`delete from ${tx(from)} where project_id = ${other.project}`;
          answer = chat.post(dana, "delete-message", { id });
          await Bun.sleep(300);
          await tx`delete from projects where id = ${other.project}`;
        });
        expect((await answer)?.status).toBe(404);
      }
    }, 20_000);

    it("are stored while the issue is being changed in bulk", async () => {
      const issue = await addIssue(shared.project, 1);
      await sql`create function slow() returns trigger language plpgsql as
        $$ begin perform pg_sleep(1); return new; end $$`;
      await sql`create trigger slow before update on issues
        for each row execute function slow()`;
      try {
        const cookie = await chat.signIn(dana);
        for (const [path, change] of [
          ["bulk-set-status", { status: "closed" }],
          ["bulk-set-assignee", { assigneeId: eka }],
        ] as const) {
          const changed = chat.app.request(`/api/issues/${path}`, {
            method: "POST",
            headers: { cookie, "Content-Type": "application/json" },
            body: JSON.stringify({ ids: [issue], ...change }),
          });
          await Bun.sleep(400);
          const { id } = await send(dana, shared.id, `${shared.key}-1`);
          expect(await linksOf(id)).toEqual([issue]);
          const answer = await changed;
          expect(await answer.json()).toMatchObject({ success: true });
        }
      } finally {
        await sql`drop trigger slow on issues`;
        await sql`drop function slow`;
      }
    }, 20_000);

    it("write thousands of issues at once in a moment", async () => {
      await sql`insert into issues (project_id, number, title)
        select ${shared.project}, n, 'Many' from generate_series(1, 2000) n`;
      const body = Array.from(
        { length: 2000 },
        (_, i) => `${shared.key}-${i + 1}`
      )
        .join(" ")
        .slice(0, 19_990);
      const started = performance.now();
      const { id } = await send(dana, shared.id, body.replace(/\S+$/, ""));
      const took = performance.now() - started;
      const links = await linksOf(id);
      expect(links.length).toBeGreaterThan(1000);
      expect(took).toBeLessThan(1500);
    });
  });

  describe("discussed in chat", () => {
    const discussions = (
      user: string,
      issue: string,
      before?: string
    ): Promise<ChatIssueDiscussions> =>
      ok(
        chat.get(
          user,
          `list-issue-discussions?issueId=${issue}${before ? `&before=${before}` : ""}`
        )
      );
    const messagesOf = async (user: string, issue: string) =>
      (await discussions(user, issue)).discussions.map((d) => d.messageId);

    it("lists the channel messages and replies, newest first", async () => {
      const issue = await addIssue(shared.project, 1);
      const a = await send(dana, shared.id, `**Why** ${shared.key}-1?\n\nNext`);
      const root = await send(dana, general, "Plain");
      const b = await send(eka, general, `\`x\` ${shared.key}-1`, {
        rootId: root.id,
      });
      const answer = await discussions(dana, issue);
      expect(answer).toEqual({
        discussions: [
          {
            messageId: b.id,
            rootId: root.id,
            conversation: { id: general, kind: "general", project: null },
            author: { id: eka, name: "Eka", image: null, status: null },
            via: null,
            createdAt: b.createdAt,
            text: `x ${shared.key}-1`,
          },
          {
            messageId: a.id,
            rootId: null,
            conversation: {
              id: shared.id,
              kind: "project",
              project: {
                id: shared.project,
                key: shared.key,
                name: `Project ${shared.key}`,
              },
            },
            author: { id: dana, name: "Dana", image: null, status: null },
            via: null,
            createdAt: a.createdAt,
            text: `Why ${shared.key}-1? Next`,
          },
        ],
        next: null,
      });
    });

    it("tells of the agent a message was sent through", async () => {
      const issue = await addIssue(shared.project, 1);
      const { id } = await send(dana, shared.id, `${shared.key}-1`);
      const via = { channel: "mcp", client: "Editor" };
      await chat.sql`update chat_messages set via = ${chat.sql.json(via)}
        where id = ${id}`;
      const answer = await discussions(dana, issue);
      expect(answer.discussions).toMatchObject([{ messageId: id, via }]);
    });

    it("comes in pages", async () => {
      const issue = await addIssue(shared.project, 1);
      const sent: string[] = [];
      for (let i = 0; i < 23; i++) {
        sent.unshift((await send(dana, shared.id, `${shared.key}-1 ${i}`)).id);
      }
      const seen: string[] = [];
      let before: string | undefined;
      let pages = 0;
      do {
        const page = await discussions(eka, issue, before);
        seen.push(...page.discussions.map((d) => d.messageId));
        before = page.next ?? undefined;
        pages += 1;
      } while (before);
      expect(seen).toEqual(sent);
      expect(pages).toBe(3);
    });

    it("leaves out channels the reader may not open, and every direct one", async () => {
      const issue = await addIssue(shared.project, 1);
      const inHidden = await send(dana, hidden.id, `${shared.key}-1`);
      const inShared = await send(dana, shared.id, `${shared.key}-1`);
      const secret = await send(dana, direct, `${shared.key}-1`);
      // Even if a row for it was there.
      await sql`insert into chat_issue_links (message_id, issue_id)
        values (${secret.id}, ${issue})`;
      expect(await messagesOf(dana, issue)).toEqual([inShared.id, inHidden.id]);
      expect(await messagesOf(eka, issue)).toEqual([inShared.id]);
      expect(await messagesOf(admin, issue)).toEqual([
        inShared.id,
        inHidden.id,
      ]);
    });

    it("leaves out deleted messages and those an edit took the key from", async () => {
      const issue = await addIssue(shared.project, 1);
      const a = await send(dana, shared.id, `${shared.key}-1`);
      const b = await send(dana, shared.id, `${shared.key}-1`);
      const c = await send(dana, shared.id, "Nothing");
      await send(eka, shared.id, "Yes", { rootId: a.id });
      await ok(chat.post(dana, "delete-message", { id: a.id }));
      await ok(chat.post(dana, "edit-message", { id: b.id, body: "Gone" }));
      await ok(
        chat.post(dana, "edit-message", { id: c.id, body: `${shared.key}-1` })
      );
      expect(await messagesOf(dana, issue)).toEqual([c.id]);
    });

    it("keeps the messages when the project gets another key", async () => {
      const issue = await addIssue(shared.project, 1);
      const a = await send(dana, shared.id, `${shared.key}-1`);
      await sql`update projects set key = ${`REN${keys}`}
        where id = ${shared.project}`;
      expect(await messagesOf(dana, issue)).toEqual([a.id]);
    });

    it("is not found for an issue one may not see, as for none", async () => {
      const issue = await addIssue(hidden.project, 1);
      await send(dana, general, `${hidden.key}-1`);
      const path = (id: string) => `list-issue-discussions?issueId=${id}`;
      const closed = await chat.get(eka, path(issue));
      const none = await chat.get(eka, path(crypto.randomUUID()));
      expect(closed.status).toBe(404);
      expect({ ...closed.body, requestId: "", instance: "" }).toEqual({
        ...none.body,
        requestId: "",
        instance: "",
      });
      expect((await chat.get(eka, path("no-id"))).status).toBe(400);
    });
  });
});
