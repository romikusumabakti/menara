import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { IMPERSONATION_METHOD } from "@/lib/sign-in-method";

// A throwaway, migrated database in the local menara-postgres container
// (superuser password read from the container, never printed) for the team
// chat suites, with the production app on it. People sign in with real
// better-auth session rows and signed cookies, so a request goes through the
// session, the access rule and the routes exactly as in production.
//
// A suite must import nothing that loads lib/auth before createChatScratch:
// better-auth reads its secret and the database as it loads.
//
// Suites switch it on with CHAT_SCRATCH_DB=1.
export const chatScratchEnabled = process.env.CHAT_SCRATCH_DB === "1";

const BASE = "http://localhost:3000";
const AUTH_SECRET = "scratch-only-secret-0123456789abcdef";

function first<T>(rows: readonly T[]): T {
  const [row] = rows;
  if (!row) throw new Error("expected a row");
  return row;
}

export type MessageInput = {
  author: string | null;
  root?: string;
  body?: string;
  /** Hours ago; the id and `created_at` both say so. */
  hoursAgo?: number;
  deleted?: boolean;
  mentions?: string[];
};

export async function createChatScratch() {
  const dbName = `chat_scratch_${randomBytes(4).toString("hex")}`;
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
  const admin = postgres(`${base}/postgres`, { max: 1, onnotice: () => {} });
  await admin.unsafe(`create database ${dbName}`);
  const sql = postgres(`${base}/${dbName}`, {
    max: 2,
    onnotice: () => {},
    connection: { TimeZone: "UTC" },
  });
  await migrate(drizzle({ client: sql }), { migrationsFolder: "drizzle" });

  const previous = {
    DATABASE_URL: process.env.DATABASE_URL,
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
  };
  process.env.DATABASE_URL = `${base}/${dbName}`;
  process.env.BETTER_AUTH_URL = BASE;
  process.env.BETTER_AUTH_SECRET = AUTH_SECRET;
  const { auth } = await import("@/lib/auth");
  const { app } = await import("@/server/app");
  const { pgClient } = await import("@/lib/db");
  const cookieName = (await auth.$context).authCookies.sessionToken.name;
  const cookies = new Map<string, string>();

  const addUser = async (
    role = "engineer",
    name = `person-${randomBytes(4).toString("hex")}`
  ): Promise<string> =>
    first(
      await sql`insert into users (id, name, email, role) values
        (${Bun.randomUUIDv7()}, ${name}, ${`${name}@example.com`}, ${role})
        returning id`
    ).id;

  /**
   * A signed-in session of the person, as the cookie a browser sends; with
   * `impersonatedBy` the one an administrator gets who acts as them.
   */
  const signIn = async (
    userId: string,
    impersonatedBy: string | null = null
  ): Promise<string> => {
    const token = randomBytes(24).toString("hex");
    await sql`insert into sessions
      (id, user_id, token, expires_at, impersonated_by, sign_in_method)
      values (${Bun.randomUUIDv7()}, ${userId}, ${token},
        now() + interval '1 day', ${impersonatedBy},
        ${impersonatedBy ? IMPERSONATION_METHOD : null})`;
    const signature = createHmac("sha256", AUTH_SECRET)
      .update(token)
      .digest("base64");
    return `${cookieName}=${encodeURIComponent(`${token}.${signature}`)}`;
  };

  type Answer = {
    status: number;
    // biome-ignore lint/suspicious/noExplicitAny: assertions read the JSON as is.
    body: any;
  };
  /** One request to /api/chat/<path>, through the whole app. */
  const request = async (
    path: string,
    cookie: string,
    init: RequestInit = {}
  ): Promise<Answer> => {
    const response = await app.request(`/api/chat/${path}`, {
      ...init,
      headers: { cookie, "Content-Type": "application/json" },
    });
    return { status: response.status, body: await response.json() };
  };
  const cookieOf = async (userId: string): Promise<string> => {
    const cookie = cookies.get(userId) ?? (await signIn(userId));
    cookies.set(userId, cookie);
    return cookie;
  };

  /** GET /api/chat/<path> as the person. */
  const get = async (userId: string, path: string): Promise<Answer> =>
    request(path, await cookieOf(userId));

  /** POST /api/chat/<path> as the person, or with the given session cookie. */
  const post = async (
    who: string | { cookie: string },
    path: string,
    body: object
  ): Promise<Answer> =>
    request(path, typeof who === "string" ? await cookieOf(who) : who.cookie, {
      method: "POST",
      body: JSON.stringify(body),
    });

  const addProject = async (key: string, name = `Project ${key}`) =>
    first(
      await sql`insert into projects (name, key) values (${name}, ${key})
        returning id`
    ).id as string;

  /** A project with its conversation and members. */
  const addChannel = async (key: string, members: string[] = []) => {
    const project = await addProject(key);
    for (const user of members) {
      await sql`insert into project_members (project_id, user_id)
        values (${project}, ${user})`;
    }
    const id = first(
      await sql`insert into chat_conversations (kind, project_id)
        values ('project', ${project}) returning id`
    ).id as string;
    return { project, id };
  };

  /** A direct conversation between these people, as starting one stores it. */
  const addDirect = async (members: string[]): Promise<string> => {
    const id = first(
      await sql`insert into chat_conversations (kind, people_key)
        values ('direct', ${[...members].sort().join(",")}) returning id`
    ).id as string;
    for (const user of members) {
      await sql`insert into chat_members (conversation_id, user_id)
        values (${id}, ${user})`;
    }
    return id;
  };

  const generalId = async (): Promise<string> =>
    first(await sql`select id from chat_conversations where kind = 'general'`)
      .id;

  const addMessage = async (
    conversation: string,
    message: MessageInput
  ): Promise<string> => {
    const ago = `${message.hoursAgo ?? 0} hours`;
    const { id } = first(
      await sql`insert into chat_messages
        (id, conversation_id, root_id, author_id, body, nonce, created_at,
          deleted_at)
        values (uuidv7(-(${ago}::interval)), ${conversation},
          ${message.root ?? null}, ${message.author},
          ${message.deleted ? "" : (message.body ?? "Hello")},
          ${crypto.randomUUID()}, now() - ${ago}::interval,
          ${message.deleted ? sql`now()` : null})
        returning id`
    );
    for (const user of message.mentions ?? []) {
      await sql`insert into chat_mentions
        (conversation_id, message_id, user_id)
        values (${conversation}, ${id}, ${user})`;
    }
    return id;
  };

  const setRead = (
    conversation: string,
    user: string,
    position: { lastReadId?: string | null; muted?: boolean }
  ) =>
    sql`insert into chat_read_positions
      (conversation_id, user_id, last_read_id, muted)
      values (${conversation}, ${user}, ${position.lastReadId ?? null},
        ${position.muted ?? false})
      on conflict (conversation_id, user_id) do update
        set last_read_id = excluded.last_read_id, muted = excluded.muted`;

  const follow = (
    root: string,
    user: string,
    lastReadId: string | null = null
  ) =>
    sql`insert into chat_thread_follows (root_id, user_id, last_read_id)
      values (${root}, ${user}, ${lastReadId})
      on conflict (root_id, user_id) do update
        set last_read_id = excluded.last_read_id`;

  const drop = async () => {
    await pgClient().end();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await sql.end();
    await admin.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin.end();
  };

  return {
    sql,
    app,
    pgClient,
    signIn,
    get,
    post,
    addUser,
    addProject,
    addChannel,
    addDirect,
    generalId,
    addMessage,
    setRead,
    follow,
    drop,
  };
}

export type ChatScratch = Awaited<ReturnType<typeof createChatScratch>>;
