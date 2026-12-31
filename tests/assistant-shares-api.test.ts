import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type { ConversationMessage } from "@/lib/assistant/conversation-store";
import type { ShareFileRow, ShareRow } from "@/lib/assistant/share-store";
import type { ShareRequirements } from "@/lib/assistant/share-types";

// Sharing a chat through the Hono app (server/services/assistant-shares.ts),
// over in-memory rows and object storage: who may call what, what each
// refusal says and exactly what a reader gets. The rows, the requirements and
// the races run against Postgres in assistant-shares-scratch.test.ts.

function assertPresent<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("expected a value");
  return value;
}

const id = (n: number) =>
  `0197f3a0-1b2c-7def-8000-${String(n).padStart(12, "0")}`;
const OWNER = id(1);
const DANA = id(2);
const EKO = id(3);
const STRANGER = id(4);
const ACME = id(11);
const CHAT = id(21);
const OTHER_CHAT = id(22);
const QUESTION = id(31);
const ANSWER = id(32);
const DOCUMENT = id(41);
const FILE = id(51);

const state = vi.hoisted(() => ({
  userId: "",
  impersonatedBy: null as string | null,
  enabled: true,
  /** Project ids by user; a user who is not listed is deactivated. */
  members: {} as Record<string, string[]>,
  title: "Why did dev fail?",
  temporary: false,
  messages: [] as ConversationMessage[],
  /** The tool that keeps the chat from being shared, or null. */
  unshareable: null as string | null,
  mentionsOthers: true,
  shares: new Map<string, ShareRow>(),
  recipients: new Map<string, string[]>(),
  files: [] as (ShareFileRow & { shareId: string })[],
  objects: new Map<string, string>(),
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => {
  const current = async () => ({
    user: { id: state.userId, role: "qa" },
    session: { impersonatedBy: state.impersonatedBy },
  });
  return { requireSession: current, getServerSession: current };
});

const scopeOf = (userId: string): AccessScope => ({
  userId,
  orgRole: "qa",
  seesAllProjects: false,
  projectRoles: Object.fromEntries(
    (state.members[userId] ?? []).map((project) => [project, "qa" as const])
  ),
});
vi.mock("@/lib/access-scope", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/access-scope")>();
  return {
    ...real,
    accessScopeFromSession: async () => scopeOf(state.userId),
    accessScopeForUser: async (userId: string) => {
      if (!state.members[userId]) {
        throw new real.AccessScopeError("User is banned", "banned");
      }
      return scopeOf(userId);
    },
    accessScopesOfActiveUsers: async () =>
      new Map(
        Object.keys(state.members).map((userId) => [userId, scopeOf(userId)])
      ),
  };
});
// Only the names of the projects are read from it (loadShareTargets).
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => [{ id: id(11), name: "ACME" }],
      }),
    }),
  },
  pgClient: vi.fn(),
}));

const requirements: ShareRequirements = {
  projects: [ACME],
  permissions: [],
  documents: [],
  allProjects: false,
  goneDocuments: false,
  mayMentionOthers: true,
};
vi.mock("@/lib/assistant/share-requirements", () => ({
  requirementsOf: async () =>
    state.unshareable
      ? { ok: false, tool: state.unshareable }
      : {
          ok: true,
          requirements: {
            ...requirements,
            mayMentionOthers: state.mentionsOthers,
          },
        },
}));

vi.mock("@/lib/assistant/conversation-store", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/assistant/conversation-store")
  >()),
  loadAssistantLimits: async () => ({
    enabled: state.enabled,
    hasApiKey: true,
    dailyCapUsd: 5,
    readsImages: true,
  }),
  findConversation: async (chat: string) =>
    ({
      [id(21)]: { id: chat, userId: id(1) },
      [id(22)]: { id: chat, userId: id(4) },
    })[chat] ?? null,
  loadConversationDetail: async (chat: string) => ({
    id: chat,
    title: state.title,
    temporary: state.temporary,
    pinnedAt: null,
    messages: state.messages,
    drafts: [],
  }),
}));

vi.mock("@/lib/assistant/file-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/file-store")>()),
  uploadsOfConversation: async () =>
    new Map(
      state.messages.map((m) => [
        m.id,
        m.files.map((f) => ({ ...f, storageKey: `assistant/${f.id}` })),
      ])
    ),
}));

const PEOPLE = [
  [id(1), "Bayu", "Bay"],
  [id(2), "Dana", null],
  [id(3), "Eko", null],
  [id(4), "Sari", null],
  [id(5), "Tono", null],
] as const;
vi.mock("@/lib/assistant/share-store", () => ({
  findShare: async (shareId: string) => state.shares.get(shareId) ?? null,
  findShareCopy: async (shareId: string) => {
    const share = state.shares.get(shareId);
    return share
      ? { ...share, files: state.files.filter((f) => f.shareId === shareId) }
      : null;
  },
  findShareOfConversation: async (chat: string) =>
    [...state.shares.values()].find((s) => s.conversationId === chat) ?? null,
  filesOfShare: async (shareId: string) =>
    state.files.filter((f) => f.shareId === shareId),
  findShareFile: async (fileId: string) =>
    state.files.find((f) => f.id === fileId) ?? null,
  recipientsOfShare: async (shareId: string) =>
    state.recipients.get(shareId) ?? [],
  sharesWithRecipient: async (userId: string) =>
    [...state.shares.values()]
      .filter((s) => state.recipients.get(s.id)?.includes(userId))
      .map((s) => ({ ...s, sharedAt: new Date("2026-12-02T00:00:00Z") })),
  shareUsers: async (ids?: string[]) =>
    PEOPLE.filter(([userId]) => !ids || ids.includes(userId)).map(
      ([userId, name, preferredName]) => ({
        id: userId,
        name,
        preferredName,
        email: `${name.toLowerCase()}@example.com`,
        image: null,
      })
    ),
  saveShare: async (
    v: Omit<ShareRow, "id" | "copiedAt" | "createdAt"> & {
      files: ShareFileRow[];
      userIds: string[];
      messageIds: string[];
    }
  ) => {
    const shareId = id(900 + state.shares.size);
    const { files, userIds, messageIds: _, ...copy } = v;
    const now = new Date("2026-12-01T00:00:00Z");
    state.shares.set(shareId, {
      ...copy,
      id: shareId,
      copiedAt: now,
      createdAt: now,
    });
    state.recipients.set(shareId, userIds);
    state.files.push(...files.map((f) => ({ ...f, shareId })));
    return { status: "created", shareId, added: userIds };
  },
  addShareRecipients: async (shareId: string, userIds: string[]) => {
    const on = state.recipients.get(shareId);
    if (!on) return null;
    const added = userIds.filter((u) => !on.includes(u));
    state.recipients.set(shareId, [...on, ...added]);
    return added;
  },
  replaceShareCopy: async (
    shareId: string,
    {
      files,
      messageIds: _,
      ...copy
    }: Partial<ShareRow> & { files: ShareFileRow[]; messageIds: string[] }
  ) => {
    const share = state.shares.get(shareId);
    if (!share) return null;
    state.shares.set(shareId, { ...share, ...copy });
    const removed = state.files.filter((f) => f.shareId === shareId);
    state.files = files.map((f) => ({ ...f, shareId }));
    return { removedKeys: removed.map((f) => f.storageKey) };
  },
  removeRecipient: async (shareId: string, userId: string) => {
    const on = state.recipients.get(shareId) ?? [];
    if (!on.includes(userId)) {
      return { removed: false, stopped: false, removedKeys: [] };
    }
    const left = on.filter((u) => u !== userId);
    state.recipients.set(shareId, left);
    if (left.length === 0) state.shares.delete(shareId);
    return { removed: true, stopped: left.length === 0, removedKeys: [] };
  },
  deleteShare: async (shareId: string) => {
    if (!state.shares.delete(shareId)) return null;
    state.recipients.delete(shareId);
    const removed = state.files.filter((f) => f.shareId === shareId);
    state.files = state.files.filter((f) => f.shareId !== shareId);
    return removed.map((f) => f.storageKey);
  },
}));

const spies = vi.hoisted(() => ({
  describeSubjects: vi.fn(),
  notify: vi.fn(async (_: unknown) => null),
  activity: vi.fn(async (_: unknown) => {}),
}));
vi.mock("@/lib/assistant/subject-resolver", () => ({
  resolveSubject: vi.fn(),
  describeSubjects: spies.describeSubjects,
}));
vi.mock("@/lib/notifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/notifications")>()),
  createNotification: spies.notify,
}));
vi.mock("@/lib/activity", () => ({ recordActivity: spies.activity }));
vi.mock("@/lib/storage", () => ({
  putObject: vi.fn(),
  deleteObject: vi.fn(),
  getObjectBytes: vi.fn(),
  copyObject: async (from: string, to: string) => {
    const object = state.objects.get(from);
    if (object === undefined) {
      throw Object.assign(new Error("gone"), { name: "NoSuchKey" });
    }
    state.objects.set(to, object);
  },
  deleteStoredObjects: async (keys: string[]) => {
    for (const key of keys) state.objects.delete(key);
  },
  getObject: async (key: string) => {
    const object = state.objects.get(key);
    if (object === undefined) {
      throw Object.assign(new Error("gone"), { name: "NoSuchKey" });
    }
    return {
      body: new Response(object).body as ReadableStream,
      contentType: "text/html",
      contentLength: object.length,
    };
  },
}));

const { app } = await import("@/server/app");

const get = (path: string) => app.request(`/api/assistant/${path}`);
const post = (path: string, body: unknown) =>
  app.request(`/api/assistant/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const message = (
  role: "user" | "assistant",
  over: Partial<ConversationMessage>
): ConversationMessage => ({
  id: role === "user" ? QUESTION : ANSWER,
  role,
  content: role === "user" ? "Why did dev fail?" : "The disk was full.",
  status: "done",
  errorCode: null,
  sources: null,
  parts: null,
  attachmentIds: [],
  files: [],
  context: null,
  subject: null,
  createdAt: new Date("2026-12-01T00:00:00Z"),
  toolCalls: [],
  rating: null,
  ...over,
});

/** Shares CHAT as its owner; the share's id. */
async function share(userIds: string[] = [DANA]): Promise<string> {
  state.userId = OWNER;
  const res = await post("share-conversation", {
    conversationId: CHAT,
    userIds,
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { shareId: string }).shareId;
}

/** Every key of a payload, at any depth. */
function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, inner]) => [
    key,
    ...keysOf(inner),
  ]);
}

beforeEach(() => {
  vi.clearAllMocks();
  spies.describeSubjects.mockImplementation(
    async (_scope: unknown, subjects: { kind: string; label: string }[]) =>
      subjects.map(({ kind, label }) => ({
        kind,
        label,
        runKind: null,
        href: `/for/${state.userId}`,
        deleted: false,
      }))
  );
  Object.assign(state, {
    userId: OWNER,
    impersonatedBy: null,
    enabled: true,
    members: { [OWNER]: [ACME], [DANA]: [ACME], [EKO]: [ACME], [STRANGER]: [] },
    title: "Why did dev fail?",
    temporary: false,
    unshareable: null,
    mentionsOthers: true,
    shares: new Map(),
    recipients: new Map(),
    files: [],
    objects: new Map([[`assistant/${FILE}`, "log"]]),
    messages: [
      message("user", {
        files: [
          { id: FILE, filename: "log.txt", mediaType: "text/plain", size: 3 },
        ],
        subject: {
          kind: "document",
          documentId: DOCUMENT,
          label: "Runbook",
        } as never,
      }),
      message("assistant", {
        rating: { rating: "up", comment: "private" } as never,
      }),
    ],
  });
});

const routes: [string, () => Response | Promise<Response>][] = [
  ["get-share", () => get(`get-share?conversationId=${CHAT}`)],
  [
    "share-conversation",
    () => post("share-conversation", { conversationId: CHAT, userIds: [DANA] }),
  ],
  [
    "remove-share-recipient",
    () =>
      post("remove-share-recipient", { conversationId: CHAT, userId: DANA }),
  ],
  ["update-share", () => post("update-share", { conversationId: CHAT })],
  ["stop-sharing", () => post("stop-sharing", { conversationId: CHAT })],
  ["list-shared", () => get("list-shared")],
  ["get-shared", () => get(`get-shared?shareId=${id(900)}`)],
  ["leave-share", () => post("leave-share", { shareId: id(900) })],
  ["shared-files", () => get(`shared-files/${FILE}`)],
];

describe("the gate", () => {
  it.each(routes)("%s answers 503 with the Assistant off", async (_, call) => {
    await share();
    state.enabled = false;
    const res = await call();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      code: "assistant.not_configured",
    });
  });

  it.each(routes)("%s answers 403 without any project", async (_, call) => {
    await share();
    state.members[OWNER] = [];
    expect((await call()).status).toBe(403);
  });

  it.each([
    "share-conversation",
    "remove-share-recipient",
    "update-share",
    "stop-sharing",
    "leave-share",
  ])("%s is refused while impersonating", async (name) => {
    await share([DANA, EKO]);
    state.impersonatedBy = STRANGER;
    if (name === "leave-share") state.userId = DANA;
    const call = assertPresent(routes.find(([n]) => n === name))[1];
    const res = await call();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "agentImpersonation" });
    expect([...state.recipients.values()]).toEqual([[DANA, EKO]]);
  });

  it("answers 404 for another user's chat", async () => {
    const chat = { conversationId: OTHER_CHAT };
    for (const res of [
      await get(`get-share?conversationId=${OTHER_CHAT}`),
      await post("share-conversation", { ...chat, userIds: [DANA] }),
      await post("remove-share-recipient", { ...chat, userId: DANA }),
      await post("update-share", chat),
      await post("stop-sharing", chat),
    ]) {
      expect(res.status).toBe(404);
    }
    expect(state.shares.size).toBe(0);
  });
});

describe("get-share", () => {
  it("lists the active people but the owner, with why each may not open it", async () => {
    const res = await get(`get-share?conversationId=${CHAT}`);
    const person = (userId: string, name: string, blocker: unknown) => ({
      id: userId,
      name,
      preferredName: null,
      email: `${name.toLowerCase()}@example.com`,
      image: null,
      added: false,
      blocker,
    });
    expect(await res.json()).toEqual({
      share: null,
      refusal: null,
      mayMentionOthers: true,
      next: null,
      files: [{ filename: "log.txt", mediaType: "text/plain", size: 3 }],
      people: [
        person(DANA, "Dana", null),
        person(EKO, "Eko", null),
        person(STRANGER, "Sari", { reason: "noProject" }),
      ],
    });
  });

  it("says when the chat moved on, and marks who lost access", async () => {
    const shareId = await share();
    const read = async () =>
      (await get(`get-share?conversationId=${CHAT}`)).json();
    expect(await read()).toMatchObject({
      share: {
        id: shareId,
        copiedAt: "2026-12-01T00:00:00.000Z",
        outdated: false,
      },
      people: [{ id: DANA, added: true, blocker: null }, {}, {}],
    });
    state.messages = [
      ...state.messages,
      message("user", { id: id(33) }),
      message("assistant", { id: id(34), status: "streaming" }),
    ];
    state.members[DANA] = [id(12)];
    expect(await read()).toMatchObject({
      share: { id: shareId, outdated: true },
      refusal: "assistant.busy",
      people: [
        {
          id: DANA,
          added: true,
          blocker: { reason: "project", name: "ACME" },
        },
        {},
        {},
      ],
    });
  });

  it("counts another title as a change, which an update takes over", async () => {
    const shareId = await share();
    const read = async () =>
      (await get(`get-share?conversationId=${CHAT}`)).json();
    state.title = "Disk full on dev";
    expect(await read()).toMatchObject({
      share: { id: shareId, outdated: true },
      next: { files: [{ filename: "log.txt" }] },
    });
    const res = await post("update-share", { conversationId: CHAT });
    expect(res.status).toBe(200);
    expect(await read()).toMatchObject({
      share: { id: shareId, outdated: false },
      next: null,
    });
    state.userId = DANA;
    expect(await (await get(`get-shared?shareId=${shareId}`)).json()).toEqual(
      expect.objectContaining({ title: "Disk full on dev" })
    );
  });

  it("keeps a deactivated person who has it, to be removed", async () => {
    const shareId = await share([DANA, EKO]);
    delete state.members[DANA];
    const people = async () =>
      (
        (await (await get(`get-share?conversationId=${CHAT}`)).json()) as {
          people: { id: string; added: boolean; blocker: unknown }[];
        }
      ).people.map(({ id: userId, added, blocker }) => ({
        userId,
        added,
        blocker,
      }));
    const eko = { userId: EKO, added: true, blocker: null };
    const sari = {
      userId: STRANGER,
      added: false,
      blocker: { reason: "noProject" },
    };
    // Tono is deactivated too, but does not have it.
    expect(await people()).toEqual([
      { userId: DANA, added: true, blocker: { reason: "inactive" } },
      eko,
      sari,
    ]);
    const res = await post("remove-share-recipient", {
      conversationId: CHAT,
      userId: DANA,
    });
    expect(await res.json()).toEqual({ stopped: false });
    expect(await people()).toEqual([eko, sari]);
    // Active again, they do not have it back.
    state.members[DANA] = [ACME];
    state.userId = DANA;
    expect((await get(`get-shared?shareId=${shareId}`)).status).toBe(404);
  });

  it("shows what an update would hold, while the copy is outdated and may be updated", async () => {
    await share();
    const read = async () =>
      (await (await get(`get-share?conversationId=${CHAT}`)).json()) as object;
    expect(await read()).toMatchObject({ next: null });
    const added = {
      id: id(53),
      filename: "fees.xlsx",
      mediaType: "text/plain",
      size: 9,
    };
    const before = state.messages;
    state.messages = [
      ...before,
      message("user", { id: id(33) }),
      message("assistant", { id: id(34), files: [added] }),
    ];
    state.mentionsOthers = false;
    const log = { filename: "log.txt", mediaType: "text/plain", size: 3 };
    expect(await read()).toMatchObject({
      share: { outdated: true },
      files: [log],
      mayMentionOthers: true,
      next: {
        files: [log, { filename: "fees.xlsx", size: 9 }],
        mayMentionOthers: false,
      },
    });
    state.unshareable = "read_server_file";
    expect(await read()).toMatchObject({
      share: { outdated: true },
      refusal: "assistant.share_restricted",
      next: null,
    });
  });

  it("does not name what the owner cannot see any more", async () => {
    await share();
    state.members[EKO] = [id(12)];
    const eko = async () => {
      const body = (await (
        await get(`get-share?conversationId=${CHAT}`)
      ).json()) as { people: { id: string; blocker: unknown }[] };
      return body.people.find((p) => p.id === EKO)?.blocker;
    };
    expect(await eko()).toEqual({ reason: "project", name: "ACME" });
    state.members[OWNER] = [id(12)];
    expect(await eko()).toEqual({ reason: "project", name: null });
  });

  it("counts a share whose people are all gone as not shared", async () => {
    const shareId = await share();
    state.recipients.set(shareId, []);
    expect(
      await (await get(`get-share?conversationId=${CHAT}`)).json()
    ).toMatchObject({ share: null, refusal: null });
  });
});

describe("what cannot be shared", () => {
  it.each([
    [
      "assistant.temporary_chat",
      () => {
        state.temporary = true;
      },
    ],
    [
      "assistant.nothing_to_share",
      () => {
        state.messages = [];
      },
    ],
    ...(["queued", "streaming", "awaiting_approval"] as const).map(
      (status) =>
        [
          "assistant.busy",
          () => {
            state.messages = [
              message("user", {}),
              message("assistant", { status }),
            ];
          },
        ] as [string, () => void]
    ),
    [
      "assistant.share_restricted",
      () => {
        state.unshareable = "read_server_file";
      },
    ],
  ] as [string, () => void][])("%s", async (code, arrange) => {
    arrange();
    const read = await get(`get-share?conversationId=${CHAT}`);
    expect(await read.json()).toMatchObject({ share: null, refusal: code });
    const res = await post("share-conversation", {
      conversationId: CHAT,
      userIds: [DANA],
    });
    expect(res.status).toBe(409);
    const body = await res.text();
    expect(JSON.parse(body)).toMatchObject({ code });
    expect(body).not.toContain("read_server_file");
    expect(state.shares.size).toBe(0);
    expect(state.objects.size).toBe(1);
  });

  it("shares a chat whose only answer failed", async () => {
    state.messages = [
      message("user", {}),
      message("assistant", {
        status: "failed",
        errorCode: "assistant.stopped",
      }),
    ];
    await share();
  });

  it("refuses a person who may not open it, and writes nothing", async () => {
    // Without a project, deactivated, unknown, and the owner themselves.
    for (const userId of [STRANGER, id(5), id(6), OWNER]) {
      const res = await post("share-conversation", {
        conversationId: CHAT,
        userIds: [DANA, userId],
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: "assistant.share_not_allowed",
      });
    }
    expect(state.shares.size).toBe(0);
    expect([...state.objects.keys()]).toEqual([`assistant/${FILE}`]);
    expect(spies.notify).not.toHaveBeenCalled();
    expect(spies.activity).not.toHaveBeenCalled();

    // The same on a chat that is shared already.
    const shareId = await share();
    expect(
      (
        await post("share-conversation", {
          conversationId: CHAT,
          userIds: [EKO, STRANGER],
        })
      ).status
    ).toBe(409);
    expect(state.recipients.get(shareId)).toEqual([DANA]);
  });

  it("takes 1 to 50 people", async () => {
    for (const userIds of [[], Array.from({ length: 51 }, (_, i) => id(i))]) {
      const res = await post("share-conversation", {
        conversationId: CHAT,
        userIds,
      });
      expect(res.status).toBe(400);
    }
  });
});

describe("sharing, updating and stopping", () => {
  it("tells and logs only the people added, without the title in the log", async () => {
    const shareId = await share([DANA]);
    await share([DANA, EKO]);
    expect(spies.notify.mock.calls).toEqual(
      [DANA, EKO].map((userId) => [
        {
          userId,
          type: "chat_shared",
          data: { actor: "Bayu", title: "Why did dev fail?" },
          href: `/assistant/shared/${shareId}`,
          audience: { shareId },
        },
      ])
    );
    await post("update-share", { conversationId: CHAT });
    await post("remove-share-recipient", {
      conversationId: CHAT,
      userId: EKO,
    });
    await post("remove-share-recipient", {
      conversationId: CHAT,
      userId: DANA,
    });
    const entry = (action: string, data: object = {}) => [
      {
        actorId: OWNER,
        action,
        entityType: "assistant_share",
        entityId: shareId,
        data,
      },
    ];
    expect(spies.activity.mock.calls).toEqual([
      entry("assistant.chat_shared", { users: "Dana" }),
      entry("assistant.chat_shared", { users: "Eko" }),
      entry("assistant.share_updated"),
      entry("assistant.share_stopped"),
    ]);
    expect(spies.notify).toHaveBeenCalledTimes(2);
  });

  it("keeps the copy when a person is added", async () => {
    const shareId = await share();
    state.messages = [...state.messages, message("user", { id: id(33) })];
    // A chat that could not be shared any more keeps its copy open to others.
    state.unshareable = "read_server_file";
    expect(await share([EKO])).toBe(shareId);
    expect(state.shares.get(shareId)?.content.messages).toHaveLength(2);
    expect(state.recipients.get(shareId)).toEqual([DANA, EKO]);
    expect(state.objects.size).toBe(2);
  });

  it("makes a fresh copy when nobody was left on the old one", async () => {
    const old = await share();
    const oldFile = assertPresent(state.files[0]);
    state.recipients.set(old, []);
    state.messages = state.messages.map((m) => ({ ...m, content: "New" }));
    const shareId = await share([EKO]);
    expect([...state.shares.keys()]).toEqual([shareId]);
    expect(state.shares.get(shareId)?.content.messages[0]?.content).toBe("New");
    expect(state.objects.has(oldFile.storageKey)).toBe(false);
  });

  it("copies each file to assistant-shares/<its own id>, leaving out a missing one", async () => {
    state.messages = state.messages.map((m) =>
      m.role === "assistant"
        ? {
            ...m,
            files: [
              { id: id(52), filename: "b", mediaType: "text/plain", size: 1 },
            ],
          }
        : m
    );
    await share();
    const [file, ...rest] = state.files;
    expect(rest).toEqual([]);
    expect(file).toMatchObject({
      messageId: QUESTION,
      filename: "log.txt",
      storageKey: `assistant-shares/${file?.id}`,
    });
    expect(file?.id).not.toBe(FILE);
    expect(state.objects.get(`assistant-shares/${file?.id}`)).toBe("log");
  });

  it("stops for good, once", async () => {
    const shareId = await share();
    for (let i = 0; i < 2; i++) {
      const res = await post("stop-sharing", { conversationId: CHAT });
      expect(await res.json()).toEqual({ id: CHAT });
    }
    expect(state.shares.has(shareId)).toBe(false);
    expect([...state.objects.keys()]).toEqual([`assistant/${FILE}`]);
    expect(
      spies.activity.mock.calls.filter(
        ([a]) => (a as { action: string }).action === "assistant.share_stopped"
      )
    ).toHaveLength(1);
    expect((await post("update-share", { conversationId: CHAT })).status).toBe(
      404
    );
  });
});

describe("reading a shared chat", () => {
  it("gives exactly the allowed fields, and no user id", async () => {
    state.messages = state.messages.map((m) =>
      m.role === "assistant"
        ? {
            ...m,
            parts: [
              {
                type: "dynamic-tool" as const,
                toolName: "add_project_member",
                toolCallId: "call-1",
                state: "output-available" as const,
                input: { userId: EKO, key: "ACME" },
                output: { ok: true, meta: {} },
              },
            ],
          }
        : m
    );
    const shareId = await share();
    // A field a later version stores is not passed on by itself.
    const stored = assertPresent(state.shares.get(shareId));
    for (const m of stored.content.messages) {
      Object.assign(m, { rating: "up", userId: OWNER });
    }
    state.userId = DANA;
    const res = await get(`get-shared?shareId=${shareId}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: (Record<string, unknown> & { files: unknown[] })[];
    };
    expect(Object.keys(body).sort()).toEqual(
      ["copiedAt", "id", "messages", "owner", "title"].sort()
    );
    expect(body).toMatchObject({
      id: shareId,
      title: "Why did dev fail?",
      owner: "Bayu",
      copiedAt: "2026-12-01T00:00:00.000Z",
    });
    for (const m of body.messages) {
      expect(Object.keys(m).sort()).toEqual(
        [
          "attachmentCount",
          "content",
          "context",
          "createdAt",
          "files",
          "id",
          "parts",
          "role",
          "sources",
          "status",
          "stopped",
          "subject",
          "toolCalls",
        ].sort()
      );
    }
    const file = assertPresent(state.files[0]);
    expect(body.messages.map((m) => m.files)).toEqual([
      [
        {
          id: file.id,
          filename: "log.txt",
          mediaType: "text/plain",
          size: 3,
        },
      ],
      [],
    ]);
    // Described for the reader, by the reader's own rights.
    expect(body.messages[0]?.subject).toMatchObject({
      label: "Runbook",
      href: `/for/${DANA}`,
    });
    expect(keysOf(body)).not.toContain("userId");
    expect(keysOf(body)).not.toContain("storageKey");
    const text = JSON.stringify(body);
    for (const userId of [OWNER, EKO]) expect(text).not.toContain(userId);
  });

  it("opens for the owner too", async () => {
    const shareId = await share();
    expect((await get(`get-shared?shareId=${shareId}`)).status).toBe(200);
  });

  it("serves a file as a download that never renders", async () => {
    await share();
    state.userId = DANA;
    const file = assertPresent(state.files[0]);
    const res = await get(`shared-files/${file.id}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("log");
    expect(Object.fromEntries(res.headers)).toMatchObject({
      "content-type": "text/plain",
      "content-disposition": expect.stringMatching(/^attachment;/),
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
      "content-length": "3",
    });
  });

  it("answers the same 404 to everyone it is not open to", async () => {
    const shareId = await share([DANA, EKO]);
    const file = assertPresent(state.files[0]).id;
    const bodies = new Set<string>();
    const refused = async (share = shareId, fileId = file) => {
      for (const res of [
        await get(`get-shared?shareId=${share}`),
        await get(`shared-files/${fileId}`),
      ]) {
        expect(res.status).toBe(404);
        bodies.add(JSON.stringify([await res.text(), [...res.headers].sort()]));
      }
    };
    state.userId = DANA;
    await refused(id(999), id(998));
    await refused("not-a-uuid", "not-a-uuid");
    // The original's id is not the copy's.
    await refused(id(999), FILE);
    // A stranger who sees the project.
    state.members[STRANGER] = [ACME];
    state.userId = STRANGER;
    await refused();
    // A recipient who lost the project.
    state.members[DANA] = [id(12)];
    state.userId = DANA;
    await refused();
    state.members[DANA] = [ACME];
    // A removed one.
    state.userId = OWNER;
    await post("remove-share-recipient", {
      conversationId: CHAT,
      userId: EKO,
    });
    state.userId = EKO;
    await refused();
    // A deactivated owner.
    delete state.members[OWNER];
    state.userId = DANA;
    await refused();
    // One answer, headers included.
    expect(bodies.size).toBe(1);
    expect([...bodies][0]).toContain("Not Found");
  });
});

describe("shared with me", () => {
  it("lists exactly the allowed fields, only of what opens now", async () => {
    const shareId = await share();
    state.userId = DANA;
    const list = async () => (await get("list-shared")).json();
    expect(await list()).toEqual({
      items: [
        {
          id: shareId,
          title: "Why did dev fail?",
          owner: "Bayu",
          sharedAt: "2026-12-02T00:00:00.000Z",
        },
      ],
    });
    state.members[DANA] = [id(12)];
    expect(await list()).toEqual({ items: [] });
    state.members[DANA] = [ACME];
    delete state.members[OWNER];
    expect(await list()).toEqual({ items: [] });
  });

  it("lets a recipient leave, and nobody else", async () => {
    const shareId = await share([DANA, EKO]);
    for (const userId of [STRANGER, OWNER]) {
      state.members[STRANGER] = [ACME];
      state.userId = userId;
      expect((await post("leave-share", { shareId })).status).toBe(404);
    }
    state.userId = DANA;
    const res = await post("leave-share", { shareId });
    expect(await res.json()).toEqual({ id: shareId });
    expect(state.recipients.get(shareId)).toEqual([EKO]);
    expect((await get(`get-shared?shareId=${shareId}`)).status).toBe(404);
  });
});
