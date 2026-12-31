import { execFileSync, spawnSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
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
import type {
  ShareContent,
  ShareRequirements,
} from "@/lib/assistant/share-types";
import * as schema from "@/lib/db/schema";

// Shared copies of a chat (lib/assistant/share-store.ts) against a real
// Postgres: the local menara-postgres container (postgres 18) through its
// published port, with the container's superuser password read from the
// container and never printed. It creates a scratch database, migrates it with
// `menara migrate` and drops it afterwards; no other database is touched.
//
//   ASSISTANT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/assistant-share-store-scratch.test.ts
const enabled = process.env.ASSISTANT_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "assistant_share_store_scratch";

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

describe.skipIf(!enabled)("shared chats on a real Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;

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

  const OWNER = "00000000-0000-7000-8000-00000000d001";
  const DANA = "00000000-0000-7000-8000-00000000d002";
  const EKO = "00000000-0000-7000-8000-00000000d003";
  const MESSAGE = "00000000-0000-7000-8000-00000000d0aa";

  const content = (text: string): ShareContent => ({
    messages: [
      {
        id: MESSAGE,
        role: "assistant",
        content: text,
        status: "done",
        stopped: false,
        parts: [{ type: "text", text }],
        sources: null,
        toolCalls: [{ tool: "search_code", meta: { count: 2 } }],
        attachmentCount: 0,
        context: null,
        subject: null,
        createdAt: "2026-12-01T03:00:42.000Z",
      },
    ],
  });
  const requirements: ShareRequirements = {
    projects: ["00000000-0000-7000-8000-00000000d0bb"],
    permissions: [{ deploy: ["run"] }],
    documents: [],
    allProjects: false,
    goneDocuments: false,
    mayMentionOthers: true,
  };

  const file = (name: string, messageId = MESSAGE) => {
    const id = crypto.randomUUID();
    return {
      id,
      messageId,
      filename: `${name}.xlsx`,
      mediaType: "application/vnd.ms-excel",
      size: 12,
      storageKey: `assistant-shares/${id}`,
    };
  };

  const stores = async () => ({
    chats: await import("@/lib/assistant/conversation-store"),
    files: await import("@/lib/assistant/file-store"),
    shares: await import("@/lib/assistant/share-store"),
  });

  beforeEach(async () => {
    const d = drizzle({ client });
    await d.delete(schema.users);
    await d.insert(schema.users).values([
      { id: OWNER, name: "Wulan", email: "qa@example.com", role: "qa" },
      { id: DANA, name: "Dana", email: "dana@example.com", role: "qa" },
      { id: EKO, name: "Eko", email: "eko@example.com", role: "pm" },
    ]);
  });

  /** A chat of `ownerId` shared with `userIds`, with one copied file. */
  async function shared(
    userIds: string[],
    values: { ownerId?: string; title?: string } = {}
  ) {
    const { chats, shares } = await stores();
    const ownerId = values.ownerId ?? OWNER;
    const conversationId = await chats.insertConversation({ userId: ownerId });
    const copied = file("fees");
    const saved = await shares.saveShare({
      conversationId,
      ownerId,
      title: values.title ?? "Fees of ACME",
      content: content("The fee is 2%."),
      requirements,
      files: [copied],
      userIds,
      messageIds: [],
    });
    if (saved.status !== "created") throw new Error(saved.status);
    return { conversationId, shareId: saved.shareId, copied };
  }

  it("stores a copy and reads it back by chat and by id", async () => {
    const { shares } = await stores();
    const { conversationId, shareId, copied } = await shared([DANA, EKO]);
    const share = await shares.findShare(shareId);
    expect(share).toEqual({
      id: shareId,
      conversationId,
      ownerId: OWNER,
      title: "Fees of ACME",
      content: content("The fee is 2%."),
      requirements,
      copiedAt: expect.any(Date),
      createdAt: expect.any(Date),
    });
    expect(await shares.findShareOfConversation(conversationId)).toEqual(share);
    expect(await shares.filesOfShare(shareId)).toEqual([copied]);
    expect(await shares.recipientsOfShare(shareId)).toEqual([DANA, EKO]);
    const unknown = crypto.randomUUID();
    expect(await shares.findShare(unknown)).toBeNull();
    expect(await shares.findShareOfConversation(unknown)).toBeNull();
  });

  it("makes one share of two saves at once, the second only adding people", async () => {
    const { chats, shares } = await stores();
    const conversationId = await chats.insertConversation({ userId: OWNER });
    const save = (name: string, userIds: string[]) => {
      const copied = file(name);
      return shares
        .saveShare({
          conversationId,
          ownerId: OWNER,
          title: name,
          content: content(name),
          requirements,
          files: [copied],
          userIds,
          messageIds: [],
        })
        .then((result) => ({ name, copied, userIds, result }));
    };
    // The chat is held until both saves wait for it, so they truly overlap.
    const both = await client
      .begin(async (tx) => {
        await tx`select 1 from assistant_conversations where id = ${conversationId} for update`;
        const saves = [save("first", [DANA]), save("second", [DANA, EKO])];
        await vi.waitFor(async () => {
          // Read once per transaction otherwise.
          await tx`select pg_stat_clear_snapshot()`;
          const waiting =
            await tx`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
          expect(waiting).toHaveLength(2);
        });
        return { saves };
      })
      .then(({ saves }) => Promise.all(saves));
    const created = both.find((s) => s.result.status === "created");
    const existing = both.find((s) => s.result.status === "existing");
    if (created?.result.status !== "created") throw new Error("no created");
    if (existing?.result.status !== "existing") throw new Error("no existing");
    expect(existing.result.shareId).toBe(created.result.shareId);
    expect([...created.result.added].sort()).toEqual(created.userIds);
    expect(existing.result.added).toEqual(
      existing.userIds.filter((id) => !created.userIds.includes(id))
    );
    // The copy is the first save's, files included.
    const share = await shares.findShareOfConversation(conversationId);
    expect(share).toMatchObject({
      title: created.name,
      content: content(created.name),
    });
    expect(await shares.filesOfShare(created.result.shareId)).toEqual([
      created.copied,
    ]);
    expect(
      await drizzle({ client }).select().from(schema.assistantShares)
    ).toHaveLength(1);
  });

  it("saves nothing once the chat is deleted", async () => {
    const { chats, shares } = await stores();
    const conversationId = await chats.insertConversation({ userId: OWNER });
    await chats.deleteConversationRows(conversationId);
    expect(
      await shares.saveShare({
        conversationId,
        ownerId: OWNER,
        title: "Gone",
        content: content("Gone"),
        requirements,
        files: [file("gone")],
        userIds: [DANA],
        messageIds: [],
      })
    ).toEqual({ status: "gone" });
  });

  it("stores no copy of a chat that has other messages by now", async () => {
    const { chats, shares } = await stores();
    const { conversationId, shareId, copied } = await shared([DANA]);
    const turn = await chats.insertTurn({
      conversationId,
      text: "And next year?",
      attachmentIds: [],
      context: { kind: "auto" },
    });
    if (typeof turn === "string") throw new Error(turn);
    const next = {
      title: "Later",
      content: content("Later"),
      requirements,
      files: [file("later")],
    };
    const now = [turn.userMessageId, turn.assistantMessageId];
    for (const messageIds of [[], now.toReversed(), now.slice(0, 1)]) {
      expect(
        await shares.replaceShareCopy(shareId, { ...next, messageIds })
      ).toBe("changed");
      expect(
        await shares.saveShare({
          ...next,
          conversationId,
          ownerId: OWNER,
          userIds: [EKO],
          messageIds,
        })
      ).toEqual({ status: "changed" });
    }
    expect((await shares.findShare(shareId))?.title).toBe("Fees of ACME");
    expect(await shares.filesOfShare(shareId)).toEqual([copied]);
    expect(await shares.recipientsOfShare(shareId)).toEqual([DANA]);
    expect(
      await shares.replaceShareCopy(shareId, { ...next, messageIds: now })
    ).toEqual({ removedKeys: [copied.storageKey] });
  });

  it("tells the keys no share holds, once an open transaction ended", async () => {
    const { shares } = await stores();
    const { conversationId, copied } = await shared([DANA]);
    const late = file("late");
    const [share] = await drizzle({ client })
      .select()
      .from(schema.assistantShares);
    // A commit whose outcome its client did not hear: still open here.
    let keys: Promise<string[]> | undefined;
    await client.begin(async (tx) => {
      await tx`select 1 from assistant_conversations where id = ${conversationId} for update`;
      await tx`insert into assistant_share_files (id, share_id, message_id, storage_key, filename, media_type, size) values (${late.id}, ${share?.id ?? ""}, ${MESSAGE}, ${late.storageKey}, 'late', 'text/plain', 1)`;
      keys = shares.keysWithoutShare(conversationId, [
        copied.storageKey,
        late.storageKey,
        "assistant-shares/none",
      ]);
      await vi.waitFor(async () => {
        await tx`select pg_stat_clear_snapshot()`;
        expect(
          await tx`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`
        ).toHaveLength(1);
      });
    });
    expect(await keys).toEqual(["assistant-shares/none"]);
  });

  it("replaces the copy and its files, and keeps the people", async () => {
    const { shares } = await stores();
    const { shareId, copied } = await shared([DANA, EKO]);
    const before = await shares.findShare(shareId);
    const next = file("fees-v2");
    const wider = { ...requirements, allProjects: true };
    expect(
      await shares.replaceShareCopy(shareId, {
        title: "Fees of BETA",
        content: content("The fee is 3%."),
        requirements: wider,
        files: [next],
        messageIds: [],
      })
    ).toEqual({ removedKeys: [copied.storageKey] });
    const after = await shares.findShare(shareId);
    expect(after).toMatchObject({
      title: "Fees of BETA",
      content: content("The fee is 3%."),
      requirements: wider,
      createdAt: before?.createdAt,
    });
    expect(after?.copiedAt.getTime()).toBeGreaterThan(
      before?.copiedAt.getTime() ?? Number.POSITIVE_INFINITY
    );
    expect(await shares.filesOfShare(shareId)).toEqual([next]);
    expect(await shares.recipientsOfShare(shareId)).toHaveLength(2);
    expect(
      await shares.replaceShareCopy(crypto.randomUUID(), {
        title: "",
        content: content(""),
        requirements,
        files: [file("none")],
        messageIds: [],
      })
    ).toBeNull();
  });

  it("ends the share when its last person is removed", async () => {
    const { shares } = await stores();
    const { shareId, copied } = await shared([DANA, EKO]);
    expect(await shares.removeRecipient(shareId, DANA)).toEqual({
      removed: true,
      stopped: false,
      removedKeys: [],
    });
    // Not on it (any more): nothing changes.
    expect(await shares.removeRecipient(shareId, DANA)).toEqual({
      removed: false,
      stopped: false,
      removedKeys: [],
    });
    expect(await shares.recipientsOfShare(shareId)).toEqual([EKO]);
    expect(await shares.removeRecipient(shareId, EKO)).toEqual({
      removed: true,
      stopped: true,
      removedKeys: [copied.storageKey],
    });
    expect(await shares.findShare(shareId)).toBeNull();
    expect(await shares.filesOfShare(shareId)).toEqual([]);
  });

  it("ends the share once when its last two people leave at once", async () => {
    const { shares } = await stores();
    const { shareId, copied } = await shared([DANA, EKO]);
    const left = await Promise.all([
      shares.removeRecipient(shareId, DANA),
      shares.removeRecipient(shareId, EKO),
    ]);
    expect(left.map((l) => l.removed)).toEqual([true, true]);
    expect(left.filter((l) => l.stopped)).toHaveLength(1);
    expect(left.flatMap((l) => l.removedKeys)).toEqual([copied.storageKey]);
    expect(await shares.findShare(shareId)).toBeNull();
  });

  it("deletes a share with its people and files, and keeps the chat", async () => {
    const { chats, shares } = await stores();
    const { conversationId, shareId, copied } = await shared([DANA]);
    expect(await shares.deleteShare(shareId)).toEqual([copied.storageKey]);
    expect(await shares.findShare(shareId)).toBeNull();
    expect(await shares.recipientsOfShare(shareId)).toEqual([]);
    expect(await chats.findConversation(conversationId)).not.toBeNull();
    expect(await shares.deleteShare(shareId)).toBeNull();
  });

  it("lists what a person received, the newest shared first, without the copy", async () => {
    const { shares } = await stores();
    const older = await shared([DANA], { title: "Older" });
    const newer = await shared([EKO], { title: "Newer" });
    // The older chat reaches Eko last, so it is the newest for them.
    await shares.saveShare({
      conversationId: older.conversationId,
      ownerId: OWNER,
      title: "Ignored",
      content: content("Ignored"),
      requirements,
      files: [],
      userIds: [EKO],
      messageIds: [],
    });
    const list = await shares.sharesWithRecipient(EKO);
    expect(list.map((s) => [s.id, s.title])).toEqual([
      [older.shareId, "Older"],
      [newer.shareId, "Newer"],
    ]);
    expect(list[0]).toMatchObject({
      ownerId: OWNER,
      requirements,
      sharedAt: expect.any(Date),
    });
    expect(list[0]).not.toHaveProperty("content");
    expect(await shares.sharesWithRecipient(OWNER)).toEqual([]);
  });

  it("lists chats shared at the same moment the newest first", async () => {
    const { shares } = await stores();
    const ids: string[] = [];
    for (const title of ["1", "2", "3", "4"]) {
      ids.push((await shared([EKO], { title })).shareId);
    }
    // Stored in another order than they were made.
    for (const index of [2, 0, 3, 1]) {
      await drizzle({ client })
        .update(schema.assistantShareRecipients)
        .set({ createdAt: new Date("2026-12-01T03:00:42.000Z") })
        .where(eq(schema.assistantShareRecipients.shareId, ids[index] ?? ""));
    }
    expect((await shares.sharesWithRecipient(EKO)).map((s) => s.id)).toEqual(
      ids.toReversed()
    );
  });

  it("dates an updated copy by the database's clock", async () => {
    const { shares } = await stores();
    const { shareId } = await shared([DANA]);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2001-01-01") });
    try {
      await shares.replaceShareCopy(shareId, {
        title: "Fees of BETA",
        content: content("The fee is 3%."),
        requirements,
        files: [],
        messageIds: [],
      });
    } finally {
      vi.useRealTimers();
    }
    const share = await shares.findShare(shareId);
    expect(share?.copiedAt.getTime()).toBeGreaterThan(
      share?.createdAt.getTime() ?? Number.POSITIVE_INFINITY
    );
  });

  it("keeps the share when a person who received it is deleted", async () => {
    const { shares } = await stores();
    const { shareId } = await shared([DANA]);
    await drizzle({ client })
      .delete(schema.users)
      .where(eq(schema.users.id, DANA));
    expect(await shares.findShare(shareId)).not.toBeNull();
    expect(await shares.recipientsOfShare(shareId)).toEqual([]);
    expect(await shares.sharesWithRecipient(DANA)).toEqual([]);
  });

  it("returns the chat's and its share's file keys when the chat is deleted", async () => {
    const { chats, files, shares } = await stores();
    const { conversationId, shareId, copied } = await shared([DANA]);
    const other = await shared([DANA]);
    const uploadId = crypto.randomUUID();
    await files.insertUpload({
      id: uploadId,
      userId: OWNER,
      storageKey: `assistant/${uploadId}`,
      filename: "fees.csv",
      mediaType: "text/csv",
      size: 3,
    });
    const turn = await chats.insertTurn({
      conversationId,
      text: "How is the fee computed?",
      attachmentIds: [],
      fileIds: [uploadId],
      context: { kind: "auto" },
    });
    expect(turn).toHaveProperty("userMessageId");
    expect((await chats.deleteConversationRows(conversationId)).sort()).toEqual(
      [`assistant/${uploadId}`, copied.storageKey].sort()
    );
    expect(await shares.findShare(shareId)).toBeNull();
    expect(await shares.findShare(other.shareId)).not.toBeNull();
  });

  it("counts the files of a user's own shares among theirs, not of received ones", async () => {
    const { files } = await stores();
    const own = await shared([DANA]);
    const received = await shared([OWNER], { ownerId: DANA });
    const uploadId = crypto.randomUUID();
    await files.insertUpload({
      id: uploadId,
      userId: OWNER,
      storageKey: `assistant/${uploadId}`,
      filename: "fees.csv",
      mediaType: "text/csv",
      size: 3,
    });
    expect((await files.uploadStorageKeysOfUser(OWNER)).sort()).toEqual(
      [`assistant/${uploadId}`, own.copied.storageKey].sort()
    );
    expect(await files.uploadStorageKeysOfUser(DANA)).toEqual([
      received.copied.storageKey,
    ]);
  });
});
