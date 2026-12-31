import { execFileSync, spawnSync } from "node:child_process";
import { and, eq, inArray } from "drizzle-orm";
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
import * as schema from "@/lib/db/schema";

// Sharing a chat through the Hono app (server/services/assistant-shares.ts)
// against a real Postgres, with object storage in memory: the local
// menara-postgres container (postgres 18) through its published port, with
// the container's superuser password read from the container and never
// printed. It creates a scratch database, migrates it with `menara migrate`
// and drops it afterwards; no other database is touched.
//
//   ASSISTANT_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/assistant-shares-scratch.test.ts
const enabled = process.env.ASSISTANT_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "assistant_shares_scratch";

const state = vi.hoisted(() => ({
  userId: "",
  objects: new Map<string, string>(),
  /** Runs before every copy. */
  onCopy: async (_from: string) => {},
  /** Runs before the chat is read. */
  onLoad: async () => {},
  /** Runs once a file's row was found by its id. */
  onFileFound: async () => {},
  /** Runs while a reader is checked, after the share was read. */
  onCheck: async () => {},
  /** What saving or replacing a copy does after its commit. */
  afterStore: async () => {},
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => {
  const current = async () => ({
    user: { id: state.userId, role: "qa" },
    session: { signInMethod: "password", impersonatedBy: null },
  });
  return { requireSession: current, getServerSession: current };
});
vi.mock("@/lib/assistant/conversation-store", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/assistant/conversation-store")>();
  return {
    ...real,
    loadAssistantLimits: async () => ({
      enabled: true,
      hasApiKey: true,
      dailyCapUsd: 5,
      readsImages: true,
    }),
    loadConversationDetail: async (id: string) => {
      await state.onLoad();
      return real.loadConversationDetail(id);
    },
  };
});
vi.mock("@/lib/assistant/share-store", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/assistant/share-store")>();
  return {
    ...real,
    findShareFile: async (id: string) => {
      const file = await real.findShareFile(id);
      await state.onFileFound();
      return file;
    },
    saveShare: async (...args: Parameters<typeof real.saveShare>) => {
      const saved = await real.saveShare(...args);
      await state.afterStore();
      return saved;
    },
    replaceShareCopy: async (
      ...args: Parameters<typeof real.replaceShareCopy>
    ) => {
      const replaced = await real.replaceShareCopy(...args);
      await state.afterStore();
      return replaced;
    },
  };
});
vi.mock("@/lib/access-scope", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/access-scope")>();
  return {
    ...real,
    accessScopeForUser: async (userId: string) => {
      await state.onCheck();
      return real.accessScopeForUser(userId);
    },
  };
});
// Delivery only; the inbox rows are real.
vi.mock("@/lib/notifications/bus", () => ({ publishNotification: vi.fn() }));
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  enqueue: vi.fn(async () => {}),
}));
vi.mock("@/lib/storage", async (importOriginal) => {
  const deleteObject = async (key: string) => {
    state.objects.delete(key);
  };
  const missing = () => Object.assign(new Error("gone"), { name: "NoSuchKey" });
  return {
    ...(await importOriginal<typeof import("@/lib/storage")>()),
    deleteObject,
    deleteStoredObjects: async (keys: string[]) => {
      for (const key of keys) await deleteObject(key);
    },
    copyObject: async (from: string, to: string) => {
      await state.onCopy(from);
      const object = state.objects.get(from);
      if (object === undefined) throw missing();
      state.objects.set(to, object);
    },
    getObject: async (key: string) => {
      const object = state.objects.get(key);
      if (object === undefined) throw missing();
      return { body: new Response(object).body as ReadableStream };
    },
  };
});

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

describe.skipIf(!enabled)("sharing a chat on a real Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  let app: typeof import("@/server/app").app;
  let store: typeof import("@/lib/assistant/conversation-store");

  let owner: string;
  let dana: string;
  let eko: string;
  let acme: string;
  let chat: string;
  let answer: string;

  beforeAll(async () => {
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
    client = postgres(url, {
      max: 1,
      onnotice: () => {},
      connection: { TimeZone: "UTC" },
    });
    d = drizzle({ client });
    ({ app } = await import("@/server/app"));
    store = await import("@/lib/assistant/conversation-store");
  });

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  /** The answer's finished text and the file it made. */
  const finish = async (messageId: string, text: string) => {
    await d
      .update(schema.assistantMessages)
      .set({ status: "done", content: text })
      .where(eq(schema.assistantMessages.id, messageId));
    const file = crypto.randomUUID();
    const storageKey = `assistant/${owner}/${file}`;
    state.objects.set(storageKey, text);
    await d.insert(schema.assistantFiles).values({
      id: file,
      userId: owner,
      conversationId: chat,
      messageId,
      storageKey,
      filename: "fees.txt",
      mediaType: "text/plain",
      size: text.length,
    });
  };

  const messageIds = async () =>
    (
      await d
        .select({ id: schema.assistantMessages.id })
        .from(schema.assistantMessages)
        .orderBy(schema.assistantMessages.id)
    ).map((m) => m.id);

  /** Owner, Dana and Eko on ACME, and a chat about it with one answer. */
  beforeEach(async () => {
    state.objects = new Map();
    state.onCopy = async () => {};
    state.onLoad = async () => {};
    state.onFileFound = async () => {};
    state.onCheck = async () => {};
    state.afterStore = async () => {};
    await client`truncate users, projects, activity_log cascade`;
    [owner, dana, eko] = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ];
    await d.insert(schema.users).values(
      [
        { id: owner, name: "Bayu" },
        { id: dana, name: "Dana" },
        { id: eko, name: "Eko" },
      ].map((user) => ({
        ...user,
        email: `${user.name.toLowerCase()}@example.com`,
        role: "qa",
      }))
    );
    acme = one(
      await d
        .insert(schema.projects)
        .values({ name: "Acme", key: "ACME" })
        .returning()
    ).id;
    const beta = one(
      await d
        .insert(schema.projects)
        .values({ name: "Beta", key: "BETA" })
        .returning()
    ).id;
    await d.insert(schema.projectMembers).values(
      [owner, dana, eko].flatMap((userId) => [
        { projectId: acme, userId },
        { projectId: beta, userId },
      ])
    );
    chat = await store.insertConversation({ userId: owner });
    const turn = await store.insertTurn({
      conversationId: chat,
      text: "What are the fees?",
      attachmentIds: [],
      context: { kind: "project", projectId: acme, projectName: "Acme" },
    });
    if (typeof turn === "string") throw new Error(turn);
    answer = turn.assistantMessageId;
    await finish(answer, "The fee is 2%.");
    state.userId = owner;
  });

  const as = async <T>(userId: string, call: () => T | Promise<T>) => {
    state.userId = userId;
    try {
      return await call();
    } finally {
      state.userId = owner;
    }
  };
  const get = async (path: string) => app.request(`/api/assistant/${path}`);
  const post = async (path: string, body: unknown) =>
    app.request(`/api/assistant/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const share = (userIds: string[]) =>
    post("share-conversation", { conversationId: chat, userIds });
  const shared = async (userIds: string[]) => {
    const res = await share(userIds);
    expect(res.status).toBe(200);
    return ((await res.json()) as { shareId: string }).shareId;
  };
  type Shared = {
    messages: { content: string; files: { id: string }[] }[];
  };
  const read = async (shareId: string) => {
    const res = await get(`get-shared?shareId=${shareId}`);
    expect(res.status).toBe(200);
    return (await res.json()) as Shared;
  };
  const fileOf = (copy: Shared) =>
    one(copy.messages.flatMap((m) => m.files)).id;
  const sharedKeys = () =>
    [...state.objects.keys()].filter((k) => k.startsWith("assistant-shares/"));
  const rows = async () => ({
    shares: (await d.select().from(schema.assistantShares)).length,
    files: (await d.select().from(schema.assistantShareFiles)).map(
      (f) => f.storageKey
    ),
  });
  const notified = async () =>
    (
      await d
        .select({ userId: schema.notifications.userId })
        .from(schema.notifications)
        .where(eq(schema.notifications.type, "chat_shared"))
    )
      .map((n) => n.userId)
      .sort();
  const listed = async () =>
    ((await (await get("list-shared")).json()) as { items: unknown[] }).items;

  it("keeps the copy and its file when the owner retries the answer", async () => {
    const shareId = await shared([dana]);
    const retried = await store.replaceLastAnswer(chat);
    if (typeof retried === "string") throw new Error(retried);
    for (const key of [...state.objects.keys()]) {
      if (key.startsWith("assistant/")) state.objects.delete(key);
    }
    await finish(retried.assistantMessageId, "The fee is 3%.");

    await as(dana, async () => {
      const copy = await read(shareId);
      expect(copy.messages.map((m) => m.content)).toEqual([
        "What are the fees?",
        "The fee is 2%.",
      ]);
      const file = await get(`shared-files/${fileOf(copy)}`);
      expect(await file.text()).toBe("The fee is 2%.");
      expect(await listed()).toMatchObject([{ id: shareId, owner: "Bayu" }]);
    });
    expect(
      await (await get(`get-share?conversationId=${chat}`)).json()
    ).toMatchObject({ share: { id: shareId, outdated: true } });
  });

  it("makes one share out of two at once", async () => {
    // Both copy before either is stored.
    let copying = 0;
    const both = Promise.withResolvers<void>();
    state.onCopy = async () => {
      if (++copying === 2) both.resolve();
      await both.promise;
    };
    const [first, second] = await Promise.all([
      shared([dana]),
      shared([dana, eko]),
    ]);
    expect(copying).toBe(2);
    expect(second).toBe(first);
    const stored = await rows();
    expect(stored.shares).toBe(1);
    expect(sharedKeys()).toEqual(stored.files);
    expect(stored.files).toHaveLength(1);
    expect(await notified()).toEqual([dana, eko].sort());
  });

  it("joins a share another tab finished while the chat was read", async () => {
    let first = "";
    state.onLoad = async () => {
      state.onLoad = async () => {};
      first = await shared([dana]);
    };
    expect(await shared([eko])).toBe(first);
    expect(
      (await d.select().from(schema.assistantShareRecipients)).map(
        (r) => r.userId
      )
    ).toEqual(expect.arrayContaining([dana, eko]));
    expect(sharedKeys()).toEqual((await rows()).files);
  });

  it("takes back people another tab's copy is not open to", async () => {
    // While this tab copies, another one shares a chat that needs more.
    const wide = one(
      await d
        .insert(schema.projects)
        .values({ name: "Gamma", key: "GAMMA" })
        .returning()
    ).id;
    await d
      .insert(schema.projectMembers)
      .values({ projectId: wide, userId: dana });
    const shares = await import("@/lib/assistant/share-store");
    state.onCopy = async () => {
      await shares.saveShare({
        conversationId: chat,
        ownerId: owner,
        title: "Other tab",
        content: { messages: [] },
        requirements: {
          projects: [wide],
          permissions: [],
          documents: [],
          allProjects: false,
          goneDocuments: false,
          mayMentionOthers: false,
        },
        files: [],
        userIds: [dana],
        messageIds: await messageIds(),
      });
    };
    const res = await share([eko]);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "assistant.share_not_allowed",
    });
    expect(
      (await d.select().from(schema.assistantShareRecipients)).map(
        (r) => r.userId
      )
    ).toEqual([dana]);
    expect(sharedKeys()).toEqual([]);
    expect(await notified()).toEqual([]);
  });

  it("leaves nothing behind when a copy fails, or the chat or a person goes meanwhile", async () => {
    await d.insert(schema.assistantFiles).values({
      id: crypto.randomUUID(),
      userId: owner,
      conversationId: chat,
      messageId: answer,
      storageKey: "assistant/broken",
      filename: "broken.txt",
      mediaType: "text/plain",
      size: 1,
    });
    state.onCopy = async (from) => {
      if (from === "assistant/broken") throw new Error("storage is down");
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = await share([dana]);
    error.mockRestore();
    expect(failed.status).toBe(502);
    expect(sharedKeys()).toEqual([]);

    // A person whose account is deleted while the files are copied. The
    // broken file has no object: it is left out.
    state.onCopy = async () => {
      await d.delete(schema.users).where(eq(schema.users.id, eko));
    };
    const gonePerson = await share([dana, eko]);
    expect(gonePerson.status).toBe(409);
    expect(await gonePerson.json()).toMatchObject({
      code: "assistant.share_not_allowed",
    });
    expect(sharedKeys()).toEqual([]);

    state.onCopy = async () => {
      await store.deleteConversationRows(chat);
    };
    expect((await share([dana])).status).toBe(404);
    expect(sharedKeys()).toEqual([]);
    expect(await rows()).toEqual({ shares: 0, files: [] });
    expect(await notified()).toEqual([]);
  });

  it("replaces the copy and its files on an update, telling nobody again", async () => {
    const shareId = await shared([dana]);
    const [before] = sharedKeys();
    const retried = await store.replaceLastAnswer(chat);
    if (typeof retried === "string") throw new Error(retried);
    expect((await post("update-share", { conversationId: chat })).status).toBe(
      409
    );
    expect(sharedKeys()).toEqual([before]);
    await finish(retried.assistantMessageId, "The fee is 3%.");

    const res = await post("update-share", { conversationId: chat });
    const { copiedAt } = (await res.json()) as { copiedAt: string };
    const state_ = await (await get(`get-share?conversationId=${chat}`)).json();
    expect(state_).toMatchObject({
      share: { id: shareId, copiedAt, outdated: false },
    });
    expect(sharedKeys()).toEqual((await rows()).files);
    expect(sharedKeys()).toHaveLength(1);
    expect(sharedKeys()).not.toContain(before);
    await as(dana, async () => {
      const copy = await read(shareId);
      expect(copy.messages.at(-1)?.content).toBe("The fee is 3%.");
      const file = await get(`shared-files/${fileOf(copy)}`);
      expect(await file.text()).toBe("The fee is 3%.");
    });
    expect(await notified()).toEqual([dana]);
  });

  it("takes a new title over with an update only", async () => {
    const shareId = await shared([dana]);
    await store.updateConversationTitle(chat, "Fees this year");
    const outdated = async () =>
      (
        (await (await get(`get-share?conversationId=${chat}`)).json()) as {
          share: { outdated: boolean };
        }
      ).share.outdated;
    const titles = () =>
      as(dana, async () => {
        const res = await get(`get-shared?shareId=${shareId}`);
        const { title } = (await res.json()) as { title: string };
        const items = (await listed()) as { title: string }[];
        return [title, one(items).title];
      });
    expect(await outdated()).toBe(true);
    expect(await titles()).not.toContain("Fees this year");
    expect((await post("update-share", { conversationId: chat })).status).toBe(
      200
    );
    expect(await outdated()).toBe(false);
    expect(await titles()).toEqual(["Fees this year", "Fees this year"]);
  });

  it("lists a deactivated person who has it, and takes them off", async () => {
    const shareId = await shared([dana]);
    await d
      .update(schema.users)
      .set({ banned: true })
      .where(inArray(schema.users.id, [dana, eko]));
    expect(
      await (await get(`get-share?conversationId=${chat}`)).json()
    ).toMatchObject({
      share: { id: shareId },
      people: [{ id: dana, added: true, blocker: { reason: "inactive" } }],
    });
    await as(dana, async () => {
      expect((await get(`get-shared?shareId=${shareId}`)).status).toBe(404);
    });
    const res = await post("remove-share-recipient", {
      conversationId: chat,
      userId: dana,
    });
    expect(await res.json()).toEqual({ stopped: true });
    expect(await rows()).toEqual({ shares: 0, files: [] });
  });

  it("stores nothing of a chat retried while its files are copied", async () => {
    const retry = async () => {
      state.onCopy = async () => {};
      const retried = await store.replaceLastAnswer(chat);
      if (typeof retried === "string") throw new Error(retried);
      return retried.assistantMessageId;
    };
    let next = "";
    state.onCopy = async () => {
      next = await retry();
    };
    const first = await share([dana]);
    expect(first.status).toBe(409);
    expect(await first.json()).toMatchObject({ code: "assistant.busy" });
    expect(await rows()).toEqual({ shares: 0, files: [] });
    expect(sharedKeys()).toEqual([]);
    expect(await notified()).toEqual([]);

    // The same for an update, whose copy stays as it was.
    await finish(next, "The fee is 3%.");
    const shareId = await shared([dana]);
    const kept = sharedKeys();
    state.onCopy = async () => {
      next = await retry();
      await finish(next, "The fee is 4%.");
    };
    const update = await post("update-share", { conversationId: chat });
    expect(update.status).toBe(409);
    expect(await update.json()).toMatchObject({ code: "assistant.busy" });
    expect(sharedKeys()).toEqual(kept);
    const copy = await as(dana, () => read(shareId));
    expect(copy.messages.at(-1)?.content).toBe("The fee is 3%.");
  });

  it("keeps the newest copy of two updates at once", async () => {
    const shareId = await shared([dana]);
    const slow = Promise.withResolvers<void>();
    const copying = Promise.withResolvers<void>();
    state.onCopy = async () => {
      state.onCopy = async () => {};
      copying.resolve();
      await slow.promise;
    };
    // The first update loaded the old answer; the second one, the new.
    const older = post("update-share", { conversationId: chat });
    await copying.promise;
    const retried = await store.replaceLastAnswer(chat);
    if (typeof retried === "string") throw new Error(retried);
    await finish(retried.assistantMessageId, "The fee is 3%.");
    const newer = await post("update-share", { conversationId: chat });
    expect(newer.status).toBe(200);
    slow.resolve();
    expect((await older).status).toBe(409);
    expect(sharedKeys()).toEqual((await rows()).files);
    expect(sharedKeys()).toHaveLength(1);
    const copy = await as(dana, () => read(shareId));
    expect(copy.messages.at(-1)?.content).toBe("The fee is 3%.");

    // Two of the same chat: both answer, one set of files stays.
    const both = await Promise.all([
      post("update-share", { conversationId: chat }),
      post("update-share", { conversationId: chat }),
    ]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(sharedKeys()).toEqual((await rows()).files);
    expect(sharedKeys()).toHaveLength(1);
  });

  it("keeps the files of a copy whose commit was not heard of", async () => {
    state.afterStore = async () => {
      throw Object.assign(new Error("closed"), { code: "CONNECTION_CLOSED" });
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await share([dana])).status).toBe(500);
    expect(sharedKeys()).toEqual((await rows()).files);
    expect(sharedKeys()).toHaveLength(1);

    // It cannot even be checked: nothing is removed, and that is logged.
    const shares = await import("@/lib/assistant/share-store");
    const check = vi
      .spyOn(shares, "keysWithoutShare")
      .mockRejectedValue(new Error("down"));
    error.mockClear();
    await post("update-share", { conversationId: chat });
    expect(check).toHaveBeenCalled();
    expect(sharedKeys()).toEqual(expect.arrayContaining((await rows()).files));
    expect(error.mock.calls.flat().join(" ")).toContain("could not check");
    check.mockRestore();
    error.mockRestore();
  });

  it("gives a reader only files of the copy they were checked for", async () => {
    const shareId = await shared([dana]);
    const old = fileOf(await as(dana, () => read(shareId)));
    const update = async () => {
      state.onCheck = async () => {};
      state.onFileFound = async () => {};
      const res = await as(owner, () =>
        post("update-share", { conversationId: chat })
      );
      expect(res.status).toBe(200);
      state.userId = dana;
    };
    // Updated while the reader is checked: the copy that was checked.
    state.onCheck = update;
    const copy = await as(dana, () => read(shareId));
    expect(fileOf(copy)).toBe(old);
    // Updated once the file was found: it is not in the copy checked then.
    const current = fileOf(await as(dana, () => read(shareId)));
    expect(current).not.toBe(old);
    state.onFileFound = update;
    expect((await as(dana, () => get(`shared-files/${current}`))).status).toBe(
      404
    );
  });

  it("logs one stop for two at once", async () => {
    await shared([dana]);
    await Promise.all(
      [1, 2].map(() => post("stop-sharing", { conversationId: chat }))
    );
    const log = await d
      .select({ action: schema.activityLog.action })
      .from(schema.activityLog);
    expect(
      log.filter((a) => a.action === "assistant.share_stopped")
    ).toHaveLength(1);
  });

  it("does not name a project the owner has left", async () => {
    await shared([dana]);
    await d
      .delete(schema.projectMembers)
      .where(eq(schema.projectMembers.projectId, acme));
    await client`update projects set name = 'Acme Next' where id = ${acme}`;
    const body = await (await get(`get-share?conversationId=${chat}`)).text();
    expect(JSON.parse(body)).toMatchObject({
      people: [
        { id: dana, blocker: { reason: "project", name: null } },
        { id: eko, blocker: { reason: "project", name: null } },
      ],
    });
    expect(body).not.toContain("Acme Next");
  });

  it("closes for a recipient who loses the project, and opens again", async () => {
    const shareId = await shared([dana]);
    const file = fileOf(await as(dana, () => read(shareId)));
    const statuses = () =>
      as(dana, async () => [
        (await get(`get-shared?shareId=${shareId}`)).status,
        (await get(`shared-files/${file}`)).status,
        (await listed()).length,
      ]);
    expect(await statuses()).toEqual([200, 200, 1]);
    await d
      .delete(schema.projectMembers)
      .where(
        and(
          eq(schema.projectMembers.projectId, acme),
          eq(schema.projectMembers.userId, dana)
        )
      );
    expect(await statuses()).toEqual([404, 404, 0]);
    expect(
      await (await get(`get-share?conversationId=${chat}`)).json()
    ).toMatchObject({
      people: [
        { id: dana, added: true, blocker: { reason: "project", name: "Acme" } },
        { id: eko, added: false, blocker: null },
      ],
    });
    await d
      .insert(schema.projectMembers)
      .values({ projectId: acme, userId: dana });
    expect(await statuses()).toEqual([200, 200, 1]);
    // A deactivated owner closes it too.
    await d
      .update(schema.users)
      .set({ banned: true })
      .where(eq(schema.users.id, owner));
    expect(await statuses()).toEqual([404, 404, 0]);
  });

  it("marks a shared chat in the owner's list while someone has it", async () => {
    const flag = async () => {
      const list = (await (await get("list-conversations")).json()) as {
        recent: { shared: boolean }[];
      };
      return one(list.recent).shared;
    };
    expect(await flag()).toBe(false);
    const shareId = await shared([dana]);
    expect(await flag()).toBe(true);
    // Its last person's account is deleted: it counts as not shared, and the
    // next person gets a fresh copy.
    await d.delete(schema.users).where(eq(schema.users.id, dana));
    expect(await flag()).toBe(false);
    expect(await shared([eko])).not.toBe(shareId);
    expect(sharedKeys()).toEqual((await rows()).files);
    expect(sharedKeys()).toHaveLength(1);
  });

  it("removes the objects with the last person, the chat and the owner", async () => {
    const shareId = await shared([dana, eko]);
    await as(dana, () => post("leave-share", { shareId }));
    expect(sharedKeys()).toHaveLength(1);
    await as(eko, () => post("leave-share", { shareId }));
    expect(sharedKeys()).toEqual([]);
    expect(await rows()).toEqual({ shares: 0, files: [] });

    await shared([dana]);
    // The owner's account is deleted: server/services/users.ts collects the
    // keys first.
    const files = await import("@/lib/assistant/file-store");
    expect(await files.uploadStorageKeysOfUser(owner)).toEqual(
      expect.arrayContaining(sharedKeys())
    );
    expect(
      (await post("delete-conversation", { conversationId: chat })).status
    ).toBe(200);
    expect(state.objects.size).toBe(0);
    expect(await rows()).toEqual({ shares: 0, files: [] });
  });
});
