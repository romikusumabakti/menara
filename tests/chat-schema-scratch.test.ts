import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The team chat tables, their migration with its backfill, and creating a
// project, on real rows: a throwaway database made in the local
// menara-postgres container (superuser password read from the container,
// never printed) and dropped afterwards. Every migration before the team chat
// one runs first, two projects go in, then the real drizzle/ folder runs.
// The deletes are plain SQL on `projects` and `users`, as an app version that
// knows nothing about chat runs them.
//
//   CHAT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/chat-schema-scratch.test.ts
const enabled = process.env.CHAT_SCRATCH_DB === "1";
const MIGRATION = readdirSync("drizzle").find((entry) =>
  entry.endsWith("_team_chat")
);
const DIRECT_MIGRATION = readdirSync("drizzle").find((entry) =>
  entry.endsWith("_chat_direct")
);
const dbName = `chat_schema_${randomBytes(4).toString("hex")}`;

const state = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => {
  const current = async () => ({
    user: { id: state.userId, role: "engineer" },
    session: { signInMethod: "passkey" },
  });
  return { requireSession: current, getServerSession: current };
});

function first<T>(rows: readonly T[]): T {
  const [row] = rows;
  if (!row) throw new Error("expected a row");
  return row;
}

describe.skipIf(!enabled)("the team chat tables on a real Postgres", () => {
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let before: string | undefined;
  let previousUrl: string | undefined;

  // Names are unique among active accounts.
  const addUser = async (
    name = `person-${randomBytes(4).toString("hex")}`
  ): Promise<string> =>
    first(
      await sql`insert into users (id, name, email, role) values
        (${crypto.randomUUID()}, ${name}, ${`${name}@example.com`}, 'engineer')
        returning id`
    ).id;
  const addProjectRow = async (key: string): Promise<string> =>
    first(
      await sql`insert into projects (name, key)
        values (${`Project ${key}`}, ${key}) returning id`
    ).id;
  const addConversation = async (projectId: string): Promise<string> =>
    first(
      await sql`insert into chat_conversations (kind, project_id)
        values ('project', ${projectId}) returning id`
    ).id;
  const addMessage = async (
    conversationId: string,
    authorId: string,
    rootId: string | null = null,
    nonce: string = crypto.randomUUID()
  ): Promise<string> =>
    first(
      await sql`insert into chat_messages
        (conversation_id, root_id, author_id, body, nonce)
        values (${conversationId}, ${rootId}, ${authorId}, 'Hello', ${nonce})
        returning id`
    ).id;
  const generalId = async (): Promise<string> =>
    first(await sql`select id from chat_conversations where kind = 'general'`)
      .id;

  /** A root by `author`, and everything `reader` can leave on it. */
  const fill = async (
    conversationId: string,
    author: string,
    reader: string
  ) => {
    const root = await addMessage(conversationId, author);
    const reply = await addMessage(conversationId, reader, root);
    await sql`insert into chat_read_positions
      (conversation_id, user_id, last_read_id)
      values (${conversationId}, ${reader}, ${root})`;
    await sql`insert into chat_thread_follows (root_id, user_id, last_read_id)
      values (${root}, ${reader}, ${reply})`;
    await sql`insert into chat_mentions
      (conversation_id, message_id, user_id)
      values (${conversationId}, ${root}, ${reader})`;
    await sql`insert into chat_reactions (message_id, user_id, emoji)
      values (${root}, ${reader}, '👍')`;
    return { root, reply };
  };
  /** Rows left about these messages and this conversation, per table. */
  const left = async (conversationId: string, root: string) =>
    first(
      await sql`select
        (select count(*)::int from chat_messages
          where conversation_id = ${conversationId}) as messages,
        (select count(*)::int from chat_read_positions
          where conversation_id = ${conversationId}) as reads,
        (select count(*)::int from chat_thread_follows
          where root_id = ${root}) as follows,
        (select count(*)::int from chat_mentions
          where message_id = ${root}) as mentions,
        (select count(*)::int from chat_reactions
          where message_id = ${root}) as reactions`
    );

  beforeAll(async () => {
    const password = encodeURIComponent(
      execFileSync("podman", [
        "exec",
        "menara-postgres",
        "printenv",
        "POSTGRES_PASSWORD",
      ])
        .toString()
        .trim()
    );
    const base = `postgres://postgres:${password}@127.0.0.1:5432`;
    admin = postgres(`${base}/postgres`, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${dbName}`);
    sql = postgres(`${base}/${dbName}`, {
      max: 2,
      onnotice: () => {},
      connection: { TimeZone: "UTC" },
    });
    const db = drizzle({ client: sql });
    before = mkdtempSync(join(tmpdir(), "menara-team-chat-"));
    for (const entry of readdirSync("drizzle")) {
      if (MIGRATION && entry >= MIGRATION) continue;
      cpSync(join("drizzle", entry), join(before, entry), { recursive: true });
    }
    await migrate(db, { migrationsFolder: before });
    await addProjectRow("ACME");
    await addProjectRow("BETA");
    await migrate(db, { migrationsFolder: "drizzle" });

    previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = `${base}/${dbName}`;
  }, 60_000);

  afterAll(async () => {
    const { pgClient } = await import("@/lib/db");
    await pgClient().end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    if (before) rmSync(before, { recursive: true, force: true });
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin?.end();
  });

  it("creates General and one conversation per existing project", async () => {
    const rows = await sql`select c.kind, p.key from chat_conversations c
      left join projects p on p.id = c.project_id order by p.key nulls first`;
    expect(rows.map((r) => [r.kind, r.key])).toEqual([
      ["general", null],
      ["project", "ACME"],
      ["project", "BETA"],
    ]);
  });

  it("gives up on a busy table instead of queuing behind it", () => {
    for (const name of [MIGRATION, DIRECT_MIGRATION]) {
      const text = readFileSync(
        join("drizzle", name ?? "missing", "migration.sql"),
        "utf8"
      );
      expect(text.startsWith("SET LOCAL lock_timeout = '5s';")).toBe(true);
    }
  });

  it("refuses a second General", async () => {
    await expect(
      sql`insert into chat_conversations (kind) values ('general')`
    ).rejects.toMatchObject({
      code: "23505",
      constraint_name: "chat_conversations_one_general_idx",
    });
  });

  it("refuses a second conversation of a project", async () => {
    const project = await addProjectRow("TWICE");
    await addConversation(project);
    await expect(addConversation(project)).rejects.toMatchObject({
      code: "23505",
    });
  });

  it("ties a project to the project kind only, and knows three kinds", async () => {
    const project = await addProjectRow("KINDS");
    const refused = { code: "23514" };
    await expect(
      sql`insert into chat_conversations (kind) values ('project')`
    ).rejects.toMatchObject(refused);
    for (const kind of ["general", "direct"]) {
      await expect(
        sql`insert into chat_conversations (kind, project_id)
          values (${kind}, ${project})`
      ).rejects.toMatchObject(refused);
    }
    await expect(
      sql`insert into chat_conversations (kind) values ('private')`
    ).rejects.toMatchObject({
      ...refused,
      constraint_name: "chat_conversations_kind_check",
    });
  });

  it("takes many direct conversations, each with its people and one per set", async () => {
    const direct = await sql`insert into chat_conversations (kind, people_key)
      values ('direct', 'a,b'), ('direct', 'a,c') returning id`;
    expect(direct).toHaveLength(2);
    await expect(
      sql`insert into chat_conversations (kind, people_key)
        values ('direct', 'a,b')`
    ).rejects.toMatchObject({
      code: "23505",
      constraint_name: "chat_conversations_people_key_key",
    });
    const refused = {
      code: "23514",
      constraint_name: "chat_conversations_people_check",
    };
    await expect(
      sql`insert into chat_conversations (kind) values ('direct')`
    ).rejects.toMatchObject(refused);
    await expect(
      sql`update chat_conversations set people_key = 'a,d'
        where kind = 'general'`
    ).rejects.toMatchObject(refused);
    await sql`delete from chat_conversations where kind = 'direct'`;
  });

  it("keeps a direct conversation and its key when a member's account goes", async () => {
    const [author, reader] = [await addUser(), await addUser()];
    const key = [author, reader].sort().join(",");
    const id = first(
      await sql`insert into chat_conversations (kind, people_key)
        values ('direct', ${key}) returning id`
    ).id;
    await sql`insert into chat_members (conversation_id, user_id)
      values (${id}, ${author}), (${id}, ${reader})`;
    const { root, reply } = await fill(id, author, reader);

    // As v0.25.0 does, which has no chat.
    await sql`delete from users where id = ${reader}`;

    expect(
      await sql`select people_key from chat_conversations where id = ${id}`
    ).toMatchObject([{ people_key: key }]);
    expect(
      await sql`select user_id from chat_members where conversation_id = ${id}`
    ).toMatchObject([{ user_id: author }]);
    expect(
      await sql`select id, author_id from chat_messages
        where conversation_id = ${id} order by id`
    ).toMatchObject([
      { id: root, author_id: author },
      { id: reply, author_id: null },
    ]);
  });

  it("removes a deleted project's conversation, messages, reads and reactions", async () => {
    const [author, reader] = [await addUser(), await addUser()];
    const project = await addProjectRow("GONE");
    const conversation = await addConversation(project);
    const { root } = await fill(conversation, author, reader);
    const general = await generalId();
    const kept = await fill(general, author, reader);

    await sql`delete from projects where id = ${project}`;

    expect(
      await sql`select id from chat_conversations where id = ${conversation}`
    ).toHaveLength(0);
    expect(await left(conversation, root)).toEqual({
      messages: 0,
      reads: 0,
      follows: 0,
      mentions: 0,
      reactions: 0,
    });
    expect(await left(general, kept.root)).toEqual({
      messages: 2,
      reads: 1,
      follows: 1,
      mentions: 1,
      reactions: 1,
    });
  });

  it("keeps a deleted account's messages without an author, and removes its reads, follows, mentions and reactions", async () => {
    const [author, reader] = [await addUser(), await addUser()];
    const conversation = await addConversation(await addProjectRow("STAY"));
    const { root, reply } = await fill(conversation, author, reader);
    const second = await addMessage(conversation, reader);

    await sql`delete from users where id = ${reader}`;

    const messages = await sql`select id, author_id, body from chat_messages
      where conversation_id = ${conversation} order by id`;
    expect(messages.map((m) => ({ ...m }))).toEqual([
      { id: root, author_id: author, body: "Hello" },
      { id: reply, author_id: null, body: "Hello" },
      { id: second, author_id: null, body: "Hello" },
    ]);
    expect(await left(conversation, root)).toEqual({
      messages: 3,
      reads: 0,
      follows: 0,
      mentions: 0,
      reactions: 0,
    });
  });

  it("refuses the same author and nonce twice, but not two authors with one nonce", async () => {
    const [dana, eko] = [await addUser(), await addUser()];
    const general = await generalId();
    const nonce = crypto.randomUUID();
    await addMessage(general, dana, null, nonce);
    await expect(addMessage(general, dana, null, nonce)).rejects.toMatchObject({
      code: "23505",
      constraint_name: "chat_messages_author_nonce_key",
    });
    await expect(addMessage(general, eko, null, nonce)).resolves.toBeTruthy();
    // Both accounts deleted: the two rows now share (null, nonce).
    await sql`delete from users where id in (${dana}, ${eko})`;
    expect(
      await sql`select id from chat_messages where nonce = ${nonce}`
    ).toHaveLength(2);
  });

  it("gives a project created by the service a conversation", async () => {
    state.userId = await addUser();
    const { addProject } = await import("@/server/services/project-catalog");
    const { db } = await import("@/lib/db");
    const { ensureProjectConversation } = await import("@/lib/chat/store");
    const created = await addProject({ name: "New project", key: "NEW" });
    if (!created.success || !created.data) throw new Error("not created");
    const projectId = created.data.id;
    const rows = await sql`select id, kind from chat_conversations
      where project_id = ${projectId}`;
    expect(rows).toHaveLength(1);
    expect(first(rows).kind).toBe("project");
    // Asking again answers the same one.
    expect(
      await db.transaction((tx) => ensureProjectConversation(tx, projectId))
    ).toBe(first(rows).id);
  });

  it("answers one conversation to two callers that find none", async () => {
    const { db } = await import("@/lib/db");
    const { ensureProjectConversation } = await import("@/lib/chat/store");
    const project = await addProjectRow("RACE");
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inserted = () => {};
    const waiting = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    const one = db.transaction(async (tx) => {
      const id = await ensureProjectConversation(tx, project);
      inserted();
      await held;
      return id;
    });
    await waiting;
    const other = db.transaction((tx) =>
      ensureProjectConversation(tx, project)
    );
    // The second insert waits for the first transaction.
    await vi.waitFor(async () => {
      const blocked = await sql`select 1 from pg_stat_activity
        where datname = ${dbName} and wait_event_type = 'Lock'`;
      expect(blocked).toHaveLength(1);
    });
    release();
    expect(await other).toBe(await one);
  });
});
