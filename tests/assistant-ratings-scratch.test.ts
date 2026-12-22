import { execFileSync, spawnSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "@/lib/db/schema";

// Ratings of the Assistant's answers (lib/assistant/rating-store.ts) against a
// real Postgres: the local menara-postgres container (postgres 18) through its
// published port, with the container's superuser password read from the
// container and never printed. It creates a scratch database, migrates it with
// `menara migrate` and drops it afterwards; no other database is touched.
//
//   ASSISTANT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/assistant-ratings-scratch.test.ts
const enabled = process.env.ASSISTANT_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "assistant_ratings_scratch";

function psql(db: string, args: string[]) {
  return execFileSync(
    "podman",
    [
      "exec",
      CONTAINER,
      "psql",
      "-U",
      "postgres",
      "-d",
      db,
      "-q",
      "-v",
      "ON_ERROR_STOP=1",
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
}

function one<T>(rows: T[]): T {
  const [row] = rows;
  if (!row) throw new Error("expected a row");
  return row;
}

describe.skipIf(!enabled)("answer ratings on a real Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;
  let databaseUrl: string;

  beforeAll(() => {
    const password = encodeURIComponent(
      execFileSync("podman", [
        "exec",
        CONTAINER,
        "printenv",
        "POSTGRES_PASSWORD",
      ])
        .toString()
        .trim()
    );
    const url = `postgres://postgres:${password}@127.0.0.1:5432/${DB_NAME}`;
    databaseUrl = url;
    psql("postgres", [
      "-c",
      `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`,
      "-c",
      `CREATE DATABASE ${DB_NAME}`,
    ]);
    const result = spawnSync("bun", ["scripts/cli.ts", "migrate"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        DATABASE_URL: url,
      },
    });
    if (result.status !== 0)
      throw new Error(`migrate failed: ${result.stderr}`);
    // lib/db reads DATABASE_URL lazily, on the first query.
    previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url;
    // UTC like the app's own connections (lib/db), so created_at defaults
    // and now() agree with what the app writes.
    client = postgres(url, {
      max: 1,
      onnotice: () => {},
      connection: { TimeZone: "UTC" },
    });
  });

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  const USER = "00000000-0000-7000-8000-00000000c001";
  const ASKED = new Date("2026-12-01T03:00:00Z");
  const ANSWERED = new Date("2026-12-01T03:00:42Z");

  beforeAll(async () => {
    await drizzle({ client }).insert(schema.users).values({
      id: USER,
      name: "Wulan",
      email: "qa@example.com",
      role: "qa",
    });
  });

  /** A chat with one question and its answer, finished at ANSWERED. */
  async function answered(
    values: {
      status?: "done" | "failed";
      errorCode?: string;
      temporary?: boolean;
    } = {}
  ) {
    const store = await import("@/lib/assistant/conversation-store");
    const conversationId = await store.insertConversation({
      userId: USER,
      temporary: values.temporary,
    });
    const turn = await store.insertTurn({
      conversationId,
      text: "How is the fee computed?",
      attachmentIds: [],
      context: { kind: "auto" },
      now: ASKED,
    });
    if (typeof turn === "string") throw new Error(turn);
    await drizzle({ client })
      .update(schema.assistantMessages)
      .set({
        status: values.status ?? "done",
        errorCode: values.errorCode ?? null,
        content: "Rounded down.",
        finishedAt: ANSWERED,
      })
      .where(eq(schema.assistantMessages.id, turn.assistantMessageId));
    return { conversationId, ...turn };
  }

  function rowsOf(conversationId: string) {
    return drizzle({ client })
      .select()
      .from(schema.assistantMessageRatings)
      .where(eq(schema.assistantMessageRatings.conversationId, conversationId));
  }

  async function detailRatings(conversationId: string) {
    const { loadConversationDetail } = await import(
      "@/lib/assistant/conversation-store"
    );
    const detail = await loadConversationDetail(conversationId);
    return detail?.messages.map((m) => m.rating);
  }

  it("keeps one row per answer and person, with the latest values", async () => {
    const { setRating } = await import("@/lib/assistant/rating-store");
    const chat = await answered();
    const mine = { messageId: chat.assistantMessageId, userId: USER };

    await setRating({ ...mine, rating: "up", comment: null });
    const first = one(await rowsOf(chat.conversationId));
    await setRating({ ...mine, rating: "down", comment: "Wrong rounding" });
    const row = one(await rowsOf(chat.conversationId));

    expect(row).toMatchObject({
      id: first.id,
      messageId: chat.assistantMessageId,
      userId: USER,
      rating: "down",
      comment: "Wrong rounding",
      answeredAt: ANSWERED,
      errorCode: null,
      createdAt: first.createdAt,
    });
    expect(row.updatedAt.getTime()).toBeGreaterThan(first.updatedAt.getTime());
    expect(await detailRatings(chat.conversationId)).toEqual([
      null,
      { rating: "down", comment: "Wrong rounding" },
    ]);
  });

  it("copies a failed answer's error code and clears a rating", async () => {
    const { setRating, clearRating } = await import(
      "@/lib/assistant/rating-store"
    );
    const chat = await answered({
      status: "failed",
      errorCode: "assistant.failed",
    });
    await setRating({
      messageId: chat.assistantMessageId,
      userId: USER,
      rating: "down",
      comment: null,
    });
    expect(one(await rowsOf(chat.conversationId)).errorCode).toBe(
      "assistant.failed"
    );

    await clearRating(chat.assistantMessageId, USER);
    expect(await rowsOf(chat.conversationId)).toEqual([]);
    expect(await detailRatings(chat.conversationId)).toEqual([null, null]);
  });

  it("finds what the service needs to decide whether a message is ratable", async () => {
    const { findRatedMessage } = await import("@/lib/assistant/rating-store");
    const chat = await answered({ temporary: true });
    expect(await findRatedMessage(chat.assistantMessageId)).toEqual({
      conversation: { id: chat.conversationId, userId: USER },
      temporary: true,
      role: "assistant",
      status: "done",
      errorCode: null,
    });
    expect(await findRatedMessage(chat.conversationId)).toBeNull();
  });

  it("survives a retry and an edit, which replace the answer", async () => {
    const store = await import("@/lib/assistant/conversation-store");
    const { setRating } = await import("@/lib/assistant/rating-store");
    const replacements = [
      (id: string) => store.replaceLastAnswer(id),
      (id: string) => store.editLastQuestion(USER, id, "And the levy?"),
    ];
    for (const replace of replacements) {
      const chat = await answered();
      await setRating({
        messageId: chat.assistantMessageId,
        userId: USER,
        rating: "down",
        comment: "Wrong rounding",
      });

      await replace(chat.conversationId);

      expect(one(await rowsOf(chat.conversationId))).toMatchObject({
        messageId: null,
        rating: "down",
        comment: "Wrong rounding",
        answeredAt: ANSWERED,
      });
      expect(await detailRatings(chat.conversationId)).toEqual([null, null]);
    }
  });

  it("goes with its deleted chat", async () => {
    const store = await import("@/lib/assistant/conversation-store");
    const { setRating } = await import("@/lib/assistant/rating-store");
    const chat = await answered();
    await setRating({
      messageId: chat.assistantMessageId,
      userId: USER,
      rating: "up",
      comment: null,
    });
    await store.deleteConversationRows(chat.conversationId);
    expect(await rowsOf(chat.conversationId)).toEqual([]);
  });

  it("tells whether the answer was still there to rate or clear", async () => {
    const store = await import("@/lib/assistant/conversation-store");
    const { setRating, clearRating } = await import(
      "@/lib/assistant/rating-store"
    );
    const chat = await answered();
    const mine = { messageId: chat.assistantMessageId, userId: USER };
    const rating = { ...mine, rating: "up" as const, comment: null };

    expect(await clearRating(mine.messageId, USER)).toBe(true);
    expect(await setRating(rating)).toBe(true);

    await store.replaceLastAnswer(chat.conversationId);

    expect(await setRating(rating)).toBe(false);
    expect(await clearRating(mine.messageId, USER)).toBe(false);
    // The rating made while it was there stays.
    expect(await rowsOf(chat.conversationId)).toHaveLength(1);
  });

  /** Resolves once another connection waits on a lock `pid` holds. */
  async function blockedBy(pid: number) {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const waiting = await client`
        select 1 from pg_stat_activity
        where datname = current_database()
          and ${pid} = any(pg_blocking_pids(pid))`;
      if (waiting.length > 0) return;
    }
    throw new Error("nothing blocked on the retry");
  }

  it("does not deadlock with a retry of the same answer", async () => {
    const { setRating } = await import("@/lib/assistant/rating-store");
    const chat = await answered();
    const other = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    let rated: Promise<unknown> = Promise.resolve();
    try {
      // replaceLastAnswer's statements, held open between its conversation
      // lock and its delete while the rating runs into them.
      await other.begin(async (tx) => {
        const [me] = await tx`select pg_backend_pid() as pid`;
        await tx`select id from assistant_conversations
          where id = ${chat.conversationId} for update`;
        rated = setRating({
          messageId: chat.assistantMessageId,
          userId: USER,
          rating: "up",
          comment: null,
        }).catch((error: Error) => error.message);
        await blockedBy(me?.pid);
        await tx`delete from assistant_messages
          where id = ${chat.assistantMessageId}`;
      });
      expect(await rated).toBe(false);
    } finally {
      await rated;
      await other.end();
    }
  }, 15_000);

  it("keeps the comment out of a failed write's error", async () => {
    const { setRating } = await import("@/lib/assistant/rating-store");
    const chat = await answered();
    // Postgres refuses a NUL byte, so the insert itself fails.
    const error = await setRating({
      messageId: chat.assistantMessageId,
      userId: USER,
      rating: "down",
      comment: "private remark \u0000",
    }).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(Error);
    expect(Bun.inspect(error)).not.toContain("private remark");
  });

  it("lists ratings for admins: newest first, filtered and keyset paged", async () => {
    const store = await import("@/lib/assistant/conversation-store");
    const { setRating, listRatings } = await import(
      "@/lib/assistant/rating-store"
    );
    const table = schema.assistantMessageRatings;
    await drizzle({ client }).delete(table);
    const rate = async (
      rating: "up" | "down",
      comment: string | null,
      createdAt: string
    ) => {
      const chat = await answered();
      await setRating({
        messageId: chat.assistantMessageId,
        userId: USER,
        rating,
        comment,
      });
      // Set as text: a JS Date would drop the microseconds.
      await client`update assistant_message_ratings
        set created_at = ${createdAt}::text::timestamp
        where conversation_id = ${chat.conversationId}`;
      const row = one(await rowsOf(chat.conversationId));
      return { ...chat, ratingId: row.id };
    };
    const oldest = await rate("down", "Wrong rounding", "2026-12-02 00:00:00");
    // Two that differ by a microsecond, and two that tie exactly.
    const micro1 = await rate("up", null, "2026-12-03 00:00:00.000001");
    const micro2 = await rate("down", null, "2026-12-03 00:00:00.000002");
    const tie1 = await rate("down", null, "2026-12-04 00:00:00");
    const tie2 = await rate("up", null, "2026-12-04 00:00:00");
    // A retried answer keeps its rating, without its message.
    await store.replaceLastAnswer(oldest.conversationId);
    const newestFirst = [tie2, tie1, micro2, micro1, oldest].map(
      (r) => r.ratingId
    );

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listRatings({ limit: 1, cursor });
      seen.push(...page.ratings.map((r) => r.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(newestFirst);

    const down = await listRatings({ rating: "down", limit: 2 });
    const rest = await listRatings({
      rating: "down",
      limit: 2,
      cursor: down.nextCursor ?? undefined,
    });
    expect([...down.ratings, ...rest.ratings].map((r) => r.id)).toEqual([
      tie1.ratingId,
      micro2.ratingId,
      oldest.ratingId,
    ]);
    expect(rest.nextCursor).toBeNull();
    expect(rest.ratings).toEqual([
      {
        id: oldest.ratingId,
        rating: "down",
        comment: "Wrong rounding",
        answeredAt: ANSWERED.toISOString(),
        errorCode: null,
        person: { id: USER, name: "Wulan" },
      },
    ]);
  });

  it("refuses a malformed cursor and never lists more than 50", async () => {
    const { listRatings } = await import("@/lib/assistant/rating-store");
    const { encodeCursor, InvalidCursorError } = await import("@/lib/keyset");
    for (const cursor of ["junk", encodeCursor(["yesterday", "nope"])]) {
      await expect(listRatings({ limit: 1, cursor })).rejects.toBeInstanceOf(
        InvalidCursorError
      );
    }
    await client`insert into assistant_message_ratings
      (conversation_id, user_id, rating, answered_at)
      select conversation_id, user_id, rating, answered_at
      from assistant_message_ratings, generate_series(1, 11)
      `;
    const page = await listRatings({ limit: 500 });
    expect(page.ratings).toHaveLength(50);
    expect(page.nextCursor).not.toBeNull();
  });
});
