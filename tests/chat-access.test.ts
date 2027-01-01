import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORG_ROLES, type OrgRole, seesAllProjects } from "@/lib/permissions";
import {
  type ChatScratch,
  chatScratchEnabled,
  createChatScratch,
} from "@/tests/support/chat-scratch";

// Who may open a team chat conversation, and that every read route answers
// the same 404 for "not allowed" and "does not exist". The matrix runs
// on a real Postgres with real sessions (tests/support/chat-scratch.ts):
//
//   CHAT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/chat-access.test.ts

const MISSING = "01900000-0000-7000-8000-00000000dead";
const NOT_FOUND = { status: 404, body: { error: "Not Found" } };

describe.skipIf(!chatScratchEnabled)("chat reads by role", () => {
  let chat: ChatScratch;
  const people = {} as Record<OrgRole, string>;
  let author: string;
  let partner: string;

  type Target = { id: string; root: string; reply: string };
  let general: Target;
  let mine: Target;
  let other: Target;
  let direct: Target;
  let gone: Target;

  /** Every read of a conversation, its messages, a thread and its people. */
  const reads = (target: Target) => [
    `get-messages?conversationId=${target.id}`,
    `get-messages?conversationId=${target.id}&around=${target.root}`,
    `get-messages?conversationId=${target.id}&before=${target.reply}`,
    `get-messages?conversationId=${target.id}&after=${target.root}`,
    `list-people?conversationId=${target.id}`,
    `get-message?id=${target.root}`,
    `get-message?id=${target.reply}`,
    `get-thread?rootId=${target.root}`,
    `get-thread?rootId=${target.root}&after=${target.root}`,
  ];

  const fill = async (id: string): Promise<Target> => {
    const root = await chat.addMessage(id, { author, body: "Secret plan" });
    const reply = await chat.addMessage(id, { author, root });
    return { id, root, reply };
  };

  beforeAll(async () => {
    chat = await createChatScratch();
    for (const role of ORG_ROLES) people[role] = await chat.addUser(role, role);
    author = await chat.addUser("admin", "author");
    partner = await chat.addUser("staff", "partner");
    // Everyone is a member, staff included: a leftover row gives them nothing.
    const members = Object.values(people);
    general = await fill(await chat.generalId());
    mine = await fill((await chat.addChannel("ACME", members)).id);
    other = await fill((await chat.addChannel("BETA")).id);
    const deleted = await chat.addChannel("GONE", members);
    gone = await fill(deleted.id);
    await chat.sql`delete from projects where id = ${deleted.project}`;
    direct = await fill(await chat.addDirect([author, partner]));
    // Everyone follows every thread there is.
    for (const target of [general, mine, other, direct]) {
      for (const user of members) await chat.follow(target.root, user);
    }
  }, 120_000);

  afterAll(() => chat?.drop());

  const expectOpen = async (user: string, target: Target) => {
    for (const path of reads(target)) {
      expect((await chat.get(user, path)).status, path).toBe(200);
    }
  };
  const expectClosed = async (user: string, target: Target) => {
    for (const path of reads(target)) {
      expect(await chat.get(user, path), path).toEqual(NOT_FOUND);
    }
  };

  it("answers 404 for ids that do not exist", async () => {
    await expectClosed(people.admin, {
      id: MISSING,
      root: MISSING,
      reply: MISSING,
    });
  });

  it.each(ORG_ROLES)("reads as %s", async (role) => {
    const user = people[role];
    const all = seesAllProjects(role);
    const openTargets = [
      general,
      ...(role === "staff" ? [] : [mine]),
      ...(all ? [other] : []),
    ];
    for (const target of openTargets) await expectOpen(user, target);
    for (const target of [mine, other]) {
      if (!openTargets.includes(target)) await expectClosed(user, target);
    }
    await expectClosed(user, gone);
    // Somebody else's, whatever the role, even with a follow left over.
    await expectClosed(user, direct);

    // The two lists hold exactly the same conversations.
    const ids = openTargets.map((t) => t.id).sort();
    const list = await chat.get(user, "list-conversations");
    expect(list.body.map((c: { id: string }) => c.id).sort()).toEqual(ids);
    const threads = await chat.get(user, "list-threads");
    expect(
      threads.body.threads
        .map((t: { conversationId: string }) => t.conversationId)
        .sort()
    ).toEqual(ids);
  });

  it("lists as people exactly those who may open it, and nothing private", async () => {
    const { conversationAudience } = await import("@/lib/chat/access");
    const names = async (target: Target) => {
      const { body } = await chat.get(
        people.admin,
        `list-people?conversationId=${target.id}`
      );
      for (const person of body) {
        expect(Object.keys(person).sort()).toEqual([
          "id",
          "image",
          "name",
          "status",
        ]);
      }
      return body.map((p: { name: string }) => p.name);
    };
    expect(await names(general)).toEqual(
      [...ORG_ROLES, "author", "partner"].sort()
    );
    expect(await names(mine)).toEqual(
      [...ORG_ROLES.filter((r) => r !== "staff"), "author"].sort()
    );
    expect(await names(other)).toEqual(
      ["admin", "author", "infra", "observer"].sort()
    );
    expect(
      (
        await conversationAudience({
          kind: "direct",
          projectId: null,
          memberIds: [author, partner],
        })
      ).sort()
    ).toEqual([author, partner].sort());
  });

  it("opens a direct conversation to its members, and to nobody acting as one", async () => {
    await expectOpen(author, direct);
    await expectOpen(partner, direct);
    const cookie = await chat.signIn(partner, people.admin);
    for (const path of reads(direct)) {
      const answer = await chat.app.request(`/api/chat/${path}`, {
        headers: { cookie },
      });
      expect(
        { status: answer.status, body: await answer.json() },
        path
      ).toEqual(NOT_FOUND);
    }
    for (const path of ["list-conversations", "list-threads"]) {
      const answer = await chat.app.request(`/api/chat/${path}`, {
        headers: { cookie },
      });
      expect(JSON.stringify(await answer.json()), path).not.toContain(
        direct.id
      );
    }
  });

  it("closes a direct conversation to an agent's scope, a member's too", async () => {
    const { accessScopeForUser } = await import("@/lib/access-scope");
    const { openConversation } = await import("@/lib/chat/access");
    const { listConversationsFor, listThreadsFor } = await import(
      "@/server/services/chat"
    );
    const scope = await accessScopeForUser(author);
    await chat.follow(direct.root, author);
    const threads = async (isActingAs?: boolean) =>
      (await listThreadsFor({ ...scope, isActingAs }, null)).threads.map(
        (thread) => thread.conversationId
      );
    await expect(openConversation(scope, direct.id)).rejects.toMatchObject({
      status: 404,
    });
    expect((await listConversationsFor(scope)).map((c) => c.id)).not.toContain(
      direct.id
    );
    expect(await threads()).not.toContain(direct.id);
    // In the member's own session it is there.
    expect(await threads(false)).toContain(direct.id);
  });

  it("applies a role or membership change to the next request", async () => {
    const user = await chat.addUser("infra");
    await expectOpen(user, other);
    await chat.sql`update users set role = 'engineer' where id = ${user}`;
    await expectClosed(user, other);
    await chat.sql`insert into project_members (project_id, user_id)
      select project_id, ${user} from chat_conversations
      where id = ${other.id}`;
    await expectOpen(user, other);
    await chat.sql`delete from project_members where user_id = ${user}`;
    await expectClosed(user, other);
    const list = await chat.get(user, "list-conversations");
    expect(list.body.map((c: { id: string }) => c.id)).toEqual([general.id]);
  });

  it("closes everything to an account that was offboarded", async () => {
    const user = await chat.addUser("admin", "leaver");
    await expectOpen(user, general);
    // What offboarding does (server/services/access.ts).
    await chat.sql`update users set banned = true where id = ${user}`;
    await chat.sql`delete from sessions where user_id = ${user}`;
    for (const path of [
      ...reads(general),
      "list-conversations",
      "list-threads",
    ]) {
      expect((await chat.get(user, path)).status, path).toBe(401);
    }
    const { body } = await chat.get(
      people.admin,
      `list-people?conversationId=${general.id}`
    );
    expect(body.map((p: { id: string }) => p.id)).not.toContain(user);
    const { conversationAudience } = await import("@/lib/chat/access");
    expect(
      await conversationAudience({
        kind: "general",
        projectId: null,
        memberIds: [],
      })
    ).not.toContain(user);
  });

  it("lets an administrator acting as someone read what that person reads", async () => {
    const cookie = await chat.signIn(people.qa, people.admin);
    const status = async (path: string) =>
      (await chat.app.request(`/api/chat/${path}`, { headers: { cookie } }))
        .status;
    expect(await status(`get-messages?conversationId=${mine.id}`)).toBe(200);
    expect(await status(`get-messages?conversationId=${other.id}`)).toBe(404);
  });
});
