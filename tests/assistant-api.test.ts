import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  QuestionSubjectInput,
  StoredSubject,
} from "@/lib/assistant/subject";
import enMessages from "../messages/en.json";

// The assistant chat API end to end through the Hono app, over an in-memory
// conversation store. Authorization is simulated per project membership; the
// quota-day math (quotaDay, quotaDayResetsAt) is the real one.

const ENV_KMEM = "0197f3a0-1b2c-7def-8000-00000000e001";
const ENV_HMEM = "0197f3a0-1b2c-7def-8000-00000000e002";
// Found by the send-time check, deleted before the insert (a race).
const ENV_RACED = "0197f3a0-1b2c-7def-8000-00000000e003";
const PROJECT_KMEM = "0197f3a0-1b2c-7def-8000-00000000a001";
const PROJECT_HMEM = "0197f3a0-1b2c-7def-8000-00000000a002";
const QA = "0197f3a0-1b2c-7def-8000-00000000f001";
const OTHER = "0197f3a0-1b2c-7def-8000-00000000f002";
const ADMIN = "0197f3a0-1b2c-7def-8000-00000000f003";
const LONER = "0197f3a0-1b2c-7def-8000-00000000f004";
const UNKNOWN_ID = "0197f3a0-1b2c-7def-8000-00000000dead";

type Message = {
  id: string;
  conversationId: string;
  role: "user" | "assistant";
  content: string;
  status: "queued" | "streaming" | "done" | "failed" | "awaiting_approval";
  errorCode: string | null;
  attachmentIds: string[];
  projectId: string | null;
  projectName: string | null;
  environmentId: string | null;
  environmentName: string | null;
  /** User messages: what was on screen, as stored. */
  subject?: StoredSubject | null;
  /** Answers: the ordered UIMessage parts; absent until a turn writes them. */
  parts?: unknown[] | null;
};
type Conversation = {
  id: string;
  userId: string;
  // Stage 2 conversations keep their project; new ones have none.
  projectId: string | null;
  title: string;
  updatedAt: Date;
  temporary?: boolean;
  pinnedAt?: Date | null;
  titleSource?: "first_message" | "generated" | "user";
};

const state = vi.hoisted(() => ({
  userId: "",
  orgRole: "qa",
  // project id -> member user ids; admins see every project.
  members: {} as Record<string, string[]>,
  runtime: null as null | { dailyCapUsd: number },
  runtimeThrows: false,
  limits: { enabled: true, hasApiKey: true, dailyCapUsd: 1.5 },
  // spend rows: what the usage table holds, by the instant it was recorded.
  spend: [] as { userId: string; at: Date; costUsd: number }[],
  // project members whose project role is viewer (no issue:write).
  viewers: [] as string[],
  // project id -> its Jira link's write-back switch (no entry: no link).
  jiraPush: {} as Record<string, boolean>,
  impersonatedBy: null as string | null,
}));

const store = vi.hoisted(() => ({
  conversations: [] as Conversation[],
  messages: [] as Message[],
  toolCalls: [] as {
    messageId: string;
    tool: string;
    input: Record<string, unknown>;
    meta: Record<string, unknown>;
  }[],
  drafts: [] as {
    id: string;
    conversationId: string;
    projectId: string | null;
    kind: "brd" | "jira";
    content: Record<string, unknown>;
    issueId: string | null;
  }[],
  // Ratings of answers, by message and person.
  ratings: [] as {
    messageId: string;
    userId: string;
    rating: "up" | "down";
    comment: string | null;
  }[],
  // A retry deletes the answer right after the rating's check found it.
  answerVanishes: false,
  // Uploaded files of a chat, by their storage key.
  files: [] as {
    conversationId: string;
    storageKey: string;
    messageId?: string;
  }[],
  // draft id -> the Jira issue an earlier failed create left unlinked.
  unlinked: {} as Record<
    string,
    { jiraIssueId: string; jiraKey: string; projectId: string | null }
  >,
  seq: 0,
}));

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => ({
    user: { id: state.userId, role: state.orgRole },
    session: { impersonatedBy: state.impersonatedBy },
  })),
}));

const ENV_PROJECT: Record<string, string> = {
  "0197f3a0-1b2c-7def-8000-00000000e001":
    "0197f3a0-1b2c-7def-8000-00000000a001",
  "0197f3a0-1b2c-7def-8000-00000000e002":
    "0197f3a0-1b2c-7def-8000-00000000a002",
  "0197f3a0-1b2c-7def-8000-00000000e003":
    "0197f3a0-1b2c-7def-8000-00000000a001",
};
const ENV_NAME: Record<string, string> = {
  "0197f3a0-1b2c-7def-8000-00000000e001": "Dev 1",
  "0197f3a0-1b2c-7def-8000-00000000e002": "UAT",
  "0197f3a0-1b2c-7def-8000-00000000e003": "Raced",
};
const PROJECT_NAME: Record<string, string> = {
  "0197f3a0-1b2c-7def-8000-00000000a001": "Kestrel Membership",
  "0197f3a0-1b2c-7def-8000-00000000a002": "Heron Membership",
};

vi.mock("@/lib/authz", async () => {
  const { HTTPException } = await import("hono/http-exception");
  class ForbiddenError extends HTTPException {
    constructor() {
      super(403, { message: "Forbidden" });
    }
  }
  const sees = (projectId: string) =>
    state.orgRole === "admin" ||
    (state.members[projectId] ?? []).includes(state.userId);
  return {
    ForbiddenError,
    accessibleProjectIds: vi.fn(async () =>
      state.orgRole === "admin"
        ? "all"
        : Object.keys(state.members).filter((id) => sees(id))
    ),
    getProjectAccess: vi.fn(async () => ({
      all: state.orgRole === "admin",
      roles: Object.fromEntries(
        Object.keys(PROJECT_NAME)
          .filter((id) => sees(id))
          .map((id) => [
            id,
            state.viewers.includes(state.userId) ? "viewer" : "qa",
          ])
      ),
    })),
    requireProjectPermission: vi.fn(
      async (
        scope: { environmentId?: string; projectId?: string },
        perms: Record<string, string[]>
      ) => {
        // assistant:use everywhere; creating a Jira issue adds issue:write.
        expect([
          JSON.stringify({ assistant: ["use"] }),
          JSON.stringify({ issue: ["write"] }),
        ]).toContain(JSON.stringify(perms));
        const projectId =
          scope.projectId ?? ENV_PROJECT[scope.environmentId ?? ""];
        if (!projectId || !sees(projectId)) {
          throw new HTTPException(404, { message: "Not Found" });
        }
        if (perms.issue && state.viewers.includes(state.userId)) {
          throw new ForbiddenError();
        }
        return {
          session: { user: { id: state.userId, role: state.orgRole } },
          role: "qa",
          projectId,
        };
      }
    ),
  };
});

vi.mock("@/lib/assistant/client", async (importOriginal) => {
  const load = async () => {
    if (state.runtimeThrows) throw new Error("Unsupported state");
    return state.runtime;
  };
  return {
    ...(await importOriginal<typeof import("@/lib/assistant/client")>()),
    loadAssistantRuntime: vi.fn(load),
  };
});

vi.mock("@/lib/assistant/usage", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/assistant/usage")>();
  return {
    ...real,
    // Sums the rows whose quota day (real quotaDay) is the one `now` is on.
    spentTodayUsd: vi.fn(async (userId: string, now: Date = new Date()) =>
      state.spend
        .filter(
          (s) =>
            s.userId === userId && real.quotaDay(s.at) === real.quotaDay(now)
        )
        .reduce((sum, s) => sum + s.costUsd, 0)
    ),
  };
});

// The access rules of a subject run against a real Postgres in
// tests/assistant-subject-scratch.test.ts; here only issue VISIBLE_ISSUE is
// visible.
const VISIBLE_ISSUE = "0197f3a0-1b2c-7def-8000-00000000b001";
const subjects = vi.hoisted(() => ({ resolve: vi.fn(), describe: vi.fn() }));
vi.mock("@/lib/assistant/subject-resolver", () => ({
  resolveSubject: subjects.resolve,
  describeSubjects: subjects.describe,
}));
vi.mock("@/lib/access-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/access-scope")>()),
  accessScopeFromSession: async () => ({ userId: state.userId }),
}));

const queue = vi.hoisted(() => ({ enqueue: vi.fn(async () => {}) }));
vi.mock("@/lib/assistant/queue", () => ({
  enqueueAssistantTurn: queue.enqueue,
}));

const jira = vi.hoisted(() => ({
  visible: vi.fn(),
  list: vi.fn(),
  viewer: vi.fn(),
}));
vi.mock("@/lib/assistant/viewer", () => ({ loadAssistantViewer: jira.viewer }));
vi.mock("@/lib/assistant/tools/context", async (importOriginal) => ({
  normalizeJiraKey: (
    await importOriginal<typeof import("@/lib/assistant/tools/context")>()
  ).normalizeJiraKey,
  visibleIssueByKey: jira.visible,
  listIssueAttachments: jira.list,
}));

vi.mock("@/lib/assistant/conversation-store", async (importOriginal) => {
  const { titleFrom, TITLE_MAX_CHARS, SEARCH_QUERY_MAX_CHARS } =
    await importOriginal<typeof import("@/lib/assistant/conversation-store")>();
  const { contextFromRow, contextListLabel, messageContextOf } = await import(
    "@/lib/assistant/context"
  );
  const nextId = () =>
    `0197f3a0-1b2c-7def-8000-${String(++store.seq).padStart(12, "0")}`;
  const owner = (c: Conversation | undefined) =>
    c ? { id: c.id, userId: c.userId } : null;
  const callsOf = (messageId: string) =>
    store.toolCalls
      .filter((t) => t.messageId === messageId)
      .map((t) => ({ tool: t.tool, meta: t.meta }));
  /** The files that go with a deleted answer, by their storage keys. */
  const takeFiles = (messageId: string) => {
    const gone = store.files.filter((f) => f.messageId === messageId);
    store.files = store.files.filter((f) => !gone.includes(f));
    return gone.map((f) => f.storageKey);
  };
  const lastQuestion = (conversationId: string) =>
    store.messages.findLast(
      (m) => m.conversationId === conversationId && m.role === "user"
    );
  return {
    titleFrom,
    TITLE_MAX_CHARS,
    SEARCH_QUERY_MAX_CHARS,
    loadAssistantLimits: async () => state.limits,
    findProject: async (id: string) =>
      PROJECT_NAME[id] ? { id, name: PROJECT_NAME[id] } : null,
    findEnvironment: async (id: string) => {
      const projectId = ENV_PROJECT[id];
      const name = ENV_NAME[id];
      return projectId && name
        ? {
            id,
            name,
            projectId,
            projectName: PROJECT_NAME[projectId] ?? "",
          }
        : null;
    },
    listConversationsOf: async (
      userId: string,
      options: { query?: string } = {}
    ) => {
      const query = options.query?.trim().toLowerCase();
      const items = store.conversations
        .filter((c) => c.userId === userId && !c.temporary)
        .filter(
          (c) =>
            !query ||
            c.title.toLowerCase().includes(query) ||
            store.messages.some(
              (m) =>
                m.conversationId === c.id &&
                m.content.toLowerCase().includes(query)
            )
        )
        .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
        .map((c) => {
          const last = lastQuestion(c.id);
          return {
            id: c.id,
            title: c.title,
            updatedAt: c.updatedAt,
            pinnedAt: c.pinnedAt ?? null,
            lastContextLabel: last ? contextListLabel(last).label : null,
            lastContextDeleted: last ? contextListLabel(last).deleted : false,
          };
        });
      return {
        pinned: items
          .filter((c) => c.pinnedAt)
          .sort(
            (a, b) =>
              (b.pinnedAt?.getTime() ?? 0) - (a.pinnedAt?.getTime() ?? 0)
          ),
        recent: items.filter((c) => !c.pinnedAt),
      };
    },
    insertConversation: async (v: { userId: string; temporary?: boolean }) => {
      const id = nextId();
      store.conversations.push({
        userId: v.userId,
        projectId: null,
        id,
        title: "",
        updatedAt: new Date(),
        temporary: v.temporary ?? false,
        pinnedAt: null,
        titleSource: "first_message",
      });
      return id;
    },
    setConversationPinned: async (
      userId: string,
      conversationId: string,
      pinned: boolean,
      now: Date = new Date()
    ) => {
      const c = store.conversations.find(
        (x) => x.id === conversationId && x.userId === userId
      );
      if (!c) return "not_found";
      if (c.temporary) return "temporary";
      c.pinnedAt = pinned ? (c.pinnedAt ?? now) : null;
      return "ok";
    },
    editLastQuestion: async (
      userId: string,
      conversationId: string,
      text: string
    ) => {
      const c = store.conversations.find(
        (x) => x.id === conversationId && x.userId === userId
      );
      if (!c) return "not_found";
      const mine = store.messages.filter(
        (x) => x.conversationId === conversationId
      );
      const last = mine.at(-1);
      if (
        last?.role === "assistant" &&
        (last.status === "queued" || last.status === "streaming")
      )
        return "busy";
      const question = mine.findLast((x) => x.role === "user");
      if (!question) return "nothing_to_edit";
      question.content = text;
      const storageKeys = last?.role === "assistant" ? takeFiles(last.id) : [];
      if (last?.role === "assistant") {
        store.messages = store.messages.filter((x) => x !== last);
      }
      const answer: Message = {
        conversationId,
        errorCode: null,
        projectId: null,
        projectName: null,
        environmentId: null,
        environmentName: null,
        id: nextId(),
        role: "assistant",
        content: "",
        status: "queued",
        attachmentIds: [],
      };
      store.messages.push(answer);
      return {
        userMessageId: question.id,
        assistantMessageId: answer.id,
        storageKeys,
      };
    },
    findConversation: async (id: string) =>
      owner(store.conversations.find((c) => c.id === id)),
    loadConversationDetail: async (id: string) => {
      const c = store.conversations.find((x) => x.id === id);
      if (!c) return null;
      return {
        id: c.id,
        title: c.title,
        messages: store.messages
          .filter((m) => m.conversationId === id)
          .map((m) => ({
            id: m.id,
            role: m.role,
            content: m.content,
            status: m.status,
            errorCode: m.errorCode,
            attachmentIds: m.attachmentIds,
            context: m.role === "user" ? messageContextOf(m) : null,
            subject: m.subject ?? null,
            sources: null,
            parts: m.parts ?? null,
            createdAt: new Date(0),
            toolCalls: callsOf(m.id),
          })),
        drafts: store.drafts
          .filter((d) => d.conversationId === id)
          .map((d) => ({
            id: d.id,
            kind: d.kind,
            content: d.content,
            issueId: d.issueId,
            projectId: d.projectId,
            jiraKey: d.issueId ? "KST-901" : null,
            createdAt: new Date(0),
            updatedAt: new Date(0),
          })),
      };
    },
    insertTurn: async (p: {
      conversationId: string;
      text: string;
      attachmentIds: string[];
      context:
        | { kind: "auto" }
        | { kind: "project"; projectId: string; projectName: string }
        | {
            kind: "environment";
            environmentId: string;
            environmentName: string;
            projectId: string;
            projectName: string;
          };
      subject: StoredSubject | null;
      fileIds: string[];
      now: Date;
    }) => {
      const busy = store.messages.some(
        (m) =>
          m.conversationId === p.conversationId &&
          m.role === "assistant" &&
          (m.status === "queued" || m.status === "streaming")
      );
      if (busy) return "busy";
      if (
        p.context.kind === "environment" &&
        p.context.environmentId === ENV_RACED
      ) {
        return "context_gone";
      }
      // Files run against a real Postgres elsewhere: no upload exists here.
      if (p.fileIds.length > 0) return "files_gone";
      const base = { conversationId: p.conversationId, errorCode: null };
      const ctx = p.context;
      const question: Message = {
        ...base,
        id: nextId(),
        role: "user",
        content: p.text,
        status: "done",
        attachmentIds: p.attachmentIds,
        projectId: ctx.kind === "auto" ? null : ctx.projectId,
        projectName: ctx.kind === "auto" ? null : ctx.projectName,
        environmentId: ctx.kind === "environment" ? ctx.environmentId : null,
        environmentName:
          ctx.kind === "environment" ? ctx.environmentName : null,
        subject: p.subject,
      };
      const answer: Message = {
        ...base,
        projectId: null,
        projectName: null,
        environmentId: null,
        environmentName: null,
        id: nextId(),
        role: "assistant",
        content: "",
        status: "queued",
        attachmentIds: [],
      };
      store.messages.push(question, answer);
      const c = store.conversations.find((x) => x.id === p.conversationId);
      if (c) {
        c.updatedAt = p.now;
        if (!c.title) c.title = titleFrom(p.text);
      }
      return { userMessageId: question.id, assistantMessageId: answer.id };
    },
    updateConversationTitle: async (id: string, title: string) => {
      const c = store.conversations.find((x) => x.id === id);
      if (c) Object.assign(c, { title, titleSource: "user" });
    },
    // Like the cascade: messages, their tool calls, drafts and files go.
    deleteConversationRows: async (id: string) => {
      const messageIds = new Set(
        store.messages.filter((m) => m.conversationId === id).map((m) => m.id)
      );
      const keys = store.files
        .filter((f) => f.conversationId === id)
        .map((f) => f.storageKey);
      store.conversations = store.conversations.filter((c) => c.id !== id);
      store.messages = store.messages.filter((m) => m.conversationId !== id);
      store.toolCalls = store.toolCalls.filter(
        (t) => !messageIds.has(t.messageId)
      );
      store.drafts = store.drafts.filter((d) => d.conversationId !== id);
      store.files = store.files.filter((f) => f.conversationId !== id);
      return keys;
    },
    failQueuedMessage: async (id: string, errorCode: string) => {
      const m = store.messages.find((x) => x.id === id);
      if (m?.status === "queued")
        Object.assign(m, { status: "failed", errorCode });
    },
    lastQuestionContext: async (conversationId: string) => {
      const q = lastQuestion(conversationId);
      return q ? contextFromRow(q) : null;
    },
    replaceLastAnswer: async (conversationId: string) => {
      const mine = store.messages.filter(
        (x) => x.conversationId === conversationId
      );
      const last = mine.at(-1);
      if (last?.role !== "assistant") return "nothing_to_retry";
      if (last.status === "queued" || last.status === "streaming")
        return "busy";
      store.messages = store.messages.filter((x) => x !== last);
      store.toolCalls = store.toolCalls.filter((t) => t.messageId !== last.id);
      const storageKeys = takeFiles(last.id);
      const answer: Message = {
        conversationId,
        errorCode: null,
        projectId: null,
        projectName: null,
        environmentId: null,
        environmentName: null,
        id: nextId(),
        role: "assistant",
        content: "",
        status: "queued",
        attachmentIds: [],
      };
      store.messages.push(answer);
      return { assistantMessageId: answer.id, storageKeys };
    },
    stopPendingAnswer: async (conversationId: string) => {
      const m = store.messages.find(
        (x) =>
          x.conversationId === conversationId &&
          x.role === "assistant" &&
          (x.status === "queued" || x.status === "streaming")
      );
      if (!m) return null;
      Object.assign(m, { status: "failed", errorCode: "assistant.stopped" });
      return m.id;
    },
    findLatestAnswer: async (conversationId: string) => {
      const m = store.messages.findLast(
        (x) => x.conversationId === conversationId && x.role === "assistant"
      );
      return m ? { id: m.id, status: m.status, errorCode: m.errorCode } : null;
    },
    readAnswerStatus: async (id: string) => {
      const m = store.messages.find(
        (x) => x.id === id && x.role === "assistant"
      );
      return m ? { status: m.status, errorCode: m.errorCode } : null;
    },
  };
});

vi.mock("@/lib/assistant/rating-store", () => {
  const drop = (messageId: string, userId: string) => {
    store.ratings = store.ratings.filter(
      (r) => r.messageId !== messageId || r.userId !== userId
    );
  };
  const exists = (messageId: string) =>
    store.messages.some((m) => m.id === messageId);
  return {
    findRatedMessage: async (messageId: string) => {
      const m = store.messages.find((x) => x.id === messageId);
      const c = store.conversations.find((x) => x.id === m?.conversationId);
      if (store.answerVanishes) {
        store.messages = store.messages.filter((x) => x !== m);
      }
      return m && c
        ? {
            conversation: { id: c.id, userId: c.userId },
            temporary: c.temporary ?? false,
            role: m.role,
            status: m.status,
            errorCode: m.errorCode,
          }
        : null;
    },
    setRating: async (input: (typeof store.ratings)[number]) => {
      if (!exists(input.messageId)) return false;
      drop(input.messageId, input.userId);
      store.ratings.push(input);
      return true;
    },
    clearRating: async (messageId: string, userId: string) => {
      drop(messageId, userId);
      return exists(messageId);
    },
  };
});

// The answers' resumable streams (Valkey): their own tests are
// tests/assistant-turn-stream*.test.ts.
const turnStream = vi.hoisted(() => ({
  resume: vi.fn(),
  has: vi.fn(),
}));
vi.mock("@/lib/assistant/turn-stream", () => ({
  resumeTurnStream: turnStream.resume,
  hasTurnStream: turnStream.has,
}));

const storage = vi.hoisted(() => ({ deleteObject: vi.fn(async () => {}) }));
vi.mock("@/lib/storage", () => storage);

const drafting = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock("@/lib/assistant/draft-store", () => ({
  findDraftOwner: async (draftId: string) => {
    const d = store.drafts.find((x) => x.id === draftId);
    const c = store.conversations.find((x) => x.id === d?.conversationId);
    return d && c
      ? {
          conversation: { id: c.id, userId: c.userId },
          projectId: d.projectId,
          kind: d.kind,
          issueId: d.issueId,
        }
      : null;
  },
  updateDraftContent: async (
    draftId: string,
    content: Record<string, unknown>,
    options: { projectId?: string } = {}
  ) => {
    const d = store.drafts.find((x) => x.id === draftId && !x.issueId);
    if (d) {
      d.content = content;
      if (options.projectId) d.projectId = options.projectId;
    }
    return !!d;
  },
  findUnlinkedRemoteOf: async (draftId: string) =>
    store.unlinked[draftId] ?? null,
  loadDraftProjects: async (ids: string[]) =>
    Object.entries(PROJECT_NAME)
      .filter(([id]) => ids.includes(id))
      .map(([id, name]) => ({
        id,
        key: id === PROJECT_KMEM ? "KMEM" : "HMEM",
        name,
        jiraPushEnabled: state.jiraPush[id] ?? false,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
}));

vi.mock("@/lib/jira/create", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/create")>()),
  createJiraIssueFromDraft: drafting.create,
}));

const { app } = await import("@/server/app");
const { openAnswerStream } = await import("@/server/services/assistant-stream");
const { JiraCreateError } = await import("@/lib/jira/create");

const BASE = "/api/assistant";

const JIRA_DRAFT = {
  summary: "Iuran tambahan dibulatkan ke atas",
  issueType: "Story",
  description: "Saat ini dibulatkan ke bawah.",
  acceptanceCriteria: ["Dibulatkan ke atas"],
};

function get(path: string) {
  return app.request(`${BASE}${path}`);
}

function post(path: string, body: unknown) {
  return app.request(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function as(userId: string, orgRole = "qa") {
  state.userId = userId;
  state.orgRole = orgRole;
}

async function newConversation(): Promise<string> {
  const res = await post("/create-conversation", {});
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

const PINNED_KMEM = { kind: "project", projectId: PROJECT_KMEM };

function send(
  conversationId: string,
  text = "Bagaimana iuran dihitung?",
  extra = {}
) {
  return post("/send-message", {
    conversationId,
    text,
    context: PINNED_KMEM,
    ...extra,
  });
}

/** A Stage 2 conversation: bound to a project, its questions backfilled. */
function stage2Conversation(
  id: string,
  userId: string,
  projectId: string,
  at: string
) {
  store.conversations.push({
    id,
    userId,
    projectId,
    title: `Stage 2 ${id}`,
    updatedAt: new Date(at),
  });
  store.messages.push({
    id: `${id}-q`,
    conversationId: id,
    role: "user",
    content: "Old question",
    status: "done",
    errorCode: null,
    attachmentIds: [],
    projectId,
    projectName: PROJECT_NAME[projectId] ?? null,
    environmentId: null,
    environmentName: null,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  store.conversations = [];
  store.messages = [];
  store.toolCalls = [];
  store.drafts = [];
  store.files = [];
  store.ratings = [];
  store.answerVanishes = false;
  store.unlinked = {};
  state.viewers = [];
  state.jiraPush = { [PROJECT_KMEM]: true };
  drafting.create.mockImplementation(async (draftId: string) => {
    const d = store.drafts.find((x) => x.id === draftId);
    if (d) d.issueId = "0197f3a0-1b2c-7def-8000-0000000011ee";
    return {
      issueId: "0197f3a0-1b2c-7def-8000-0000000011ee",
      jiraKey: "KST-901",
    };
  });
  state.members = { [PROJECT_KMEM]: [QA, OTHER], [PROJECT_HMEM]: [OTHER] };
  state.runtime = { dailyCapUsd: 1.5 };
  state.runtimeThrows = false;
  state.limits = { enabled: true, hasApiKey: true, dailyCapUsd: 1.5 };
  state.spend = [];
  as(QA);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("global gate", () => {
  it("creates a conversation without a project", async () => {
    const id = await newConversation();
    expect(store.conversations).toEqual([
      expect.objectContaining({ id, userId: QA, projectId: null }),
    ]);
  });

  it("refuses list, create and get to a user who sees no project", async () => {
    const id = await newConversation();
    as(LONER, "engineer");
    expect((await get("/list-conversations")).status).toBe(403);
    expect((await post("/create-conversation", {})).status).toBe(403);
    expect((await get("/list-issue-attachments?issueKey=KMEM-12")).status).toBe(
      403
    );
    as(QA);
    state.members = {};
    expect((await get("/list-conversations")).status).toBe(403);
    expect((await get(`/get-conversation?conversationId=${id}`)).status).toBe(
      403
    );
    expect(
      (await send(id, "Tanya", { context: { kind: "auto" } })).status
    ).toBe(403);
    expect((await post("/stop-answer", { conversationId: id })).status).toBe(
      403
    );
    expect((await post("/retry-answer", { conversationId: id })).status).toBe(
      403
    );
    expect(store.conversations).toHaveLength(1);
    expect(store.messages).toEqual([]);
  });

  it.each([
    ["off", { enabled: false, hasApiKey: true, dailyCapUsd: 1.5 }],
    ["without a key", { enabled: true, hasApiKey: false, dailyCapUsd: 1.5 }],
  ])(
    "refuses list and create while the assistant is %s: assistant.not_configured",
    async (_label, limits) => {
      state.limits = limits;
      for (const res of [
        await get("/list-conversations"),
        await post("/create-conversation", {}),
        await get("/list-issue-attachments?issueKey=KMEM-12"),
      ]) {
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({
          code: "assistant.not_configured",
        });
      }
      expect(store.conversations).toEqual([]);
    }
  );

  it("the old project-bound endpoints are gone", async () => {
    expect((await get("/last-project")).status).toBe(404);
  });
});

describe("list-conversations", () => {
  it("lists the caller's own conversations across projects, newest first, with Stage 2 ones", async () => {
    as(OTHER);
    const kmem = await newConversation();
    expect((await send(kmem, "Di Kestrel?")).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2099-01-01T00:00:00Z"));
    const hmem = await newConversation();
    expect(
      (
        await send(hmem, "Di UAT?", {
          context: { kind: "environment", environmentId: ENV_HMEM },
        })
      ).status
    ).toBe(200);
    vi.useRealTimers();
    stage2Conversation("stage2", OTHER, PROJECT_KMEM, "2000-01-01T00:00:00Z");
    // Someone else's conversation never shows.
    stage2Conversation("theirs", QA, PROJECT_KMEM, "2050-01-01T00:00:00Z");

    const res = await get("/list-conversations");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pinned: unknown[];
      recent: { id: string; lastContextLabel: string | null }[];
    };
    expect(body.pinned).toEqual([]);
    expect(body.recent.map((c) => [c.id, c.lastContextLabel])).toEqual([
      [hmem, "Heron Membership · UAT"],
      [kmem, "Kestrel Membership"],
      ["stage2", "Kestrel Membership"],
    ]);
  });

  it("an empty conversation or an automatic question has no context label", async () => {
    const empty = await newConversation();
    const auto = await newConversation();
    await send(auto, "Apa saja?", { context: { kind: "auto" } });
    const body = (await (await get("/list-conversations")).json()) as {
      recent: { id: string; lastContextLabel: string | null }[];
    };
    expect(
      Object.fromEntries(body.recent.map((c) => [c.id, c.lastContextLabel]))
    ).toEqual({ [empty]: null, [auto]: null });
  });

  type ListBody = {
    pinned: { id: string; title: string }[];
    recent: { id: string; title: string }[];
  };
  const listed = async (query?: string) => {
    const res = await get(
      `/list-conversations${query === undefined ? "" : `?query=${encodeURIComponent(query)}`}`
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListBody;
    return {
      pinned: body.pinned.map((c) => c.id),
      recent: body.recent.map((c) => c.id),
    };
  };

  it("never lists or finds a temporary chat, which its owner can still open", async () => {
    const kept = await newConversation();
    await send(kept, "Rekonsiliasi harian");
    const res = await post("/create-conversation", { temporary: true });
    expect(res.status).toBe(200);
    const temporary = ((await res.json()) as { id: string }).id;
    expect(store.conversations.find((c) => c.id === temporary)).toMatchObject({
      temporary: true,
    });
    expect((await send(temporary, "Rekonsiliasi rahasia")).status).toBe(200);
    expect(await listed()).toEqual({ pinned: [], recent: [kept] });
    expect(await listed("rahasia")).toEqual({ pinned: [], recent: [] });
    expect(await listed("rekonsiliasi")).toEqual({
      pinned: [],
      recent: [kept],
    });
    // Its owner opens it; anyone else gets a 404.
    expect(
      (await get(`/get-conversation?conversationId=${temporary}`)).status
    ).toBe(200);
    as(OTHER);
    expect(
      (await get(`/get-conversation?conversationId=${temporary}`)).status
    ).toBe(404);
  });

  it("searches only the caller's own chats, by title or message text", async () => {
    const mine = await newConversation();
    await send(mine, "Status batch?");
    store.messages[1]!.content = "Batch Rekonsiliasi selesai.";
    store.messages[1]!.status = "done";
    as(OTHER);
    const theirs = await newConversation();
    await send(theirs, "Rekonsiliasi milik orang lain");
    as(QA);
    expect(await listed("REKONSILIASI")).toEqual({
      pinned: [],
      recent: [mine],
    });
    expect(await listed("status")).toEqual({ pinned: [], recent: [mine] });
    expect(await listed("milik orang lain")).toEqual({
      pinned: [],
      recent: [],
    });
    // An oversized query is refused.
    expect(
      (await get(`/list-conversations?query=${"a".repeat(201)}`)).status
    ).toBe(400);
  });
});

describe("pin-conversation", () => {
  const pinned = async () =>
    (
      (await (await get("/list-conversations")).json()) as {
        pinned: { id: string }[];
      }
    ).pinned.map((c) => c.id);

  it("pins the caller's chats, most recently pinned first, and unpins them", async () => {
    const first = await newConversation();
    const second = await newConversation();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-20T01:00:00Z"));
    const res = await post("/pin-conversation", {
      conversationId: first,
      pinned: true,
    });
    vi.setSystemTime(new Date("2026-11-20T02:00:00Z"));
    await post("/pin-conversation", { conversationId: second, pinned: true });
    vi.useRealTimers();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: first, pinned: true });
    expect(await pinned()).toEqual([second, first]);
    expect(
      (
        await post("/pin-conversation", {
          conversationId: second,
          pinned: false,
        })
      ).status
    ).toBe(200);
    expect(await pinned()).toEqual([first]);
  });

  it("refuses to pin a temporary chat", async () => {
    const temporary = (
      (await (
        await post("/create-conversation", { temporary: true })
      ).json()) as { id: string }
    ).id;
    const res = await post("/pin-conversation", {
      conversationId: temporary,
      pinned: true,
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "assistant.temporary_chat",
    });
    expect(store.conversations[0]?.pinnedAt).toBeNull();
  });

  it("is a 404 for another user's or an unknown chat", async () => {
    as(OTHER);
    const theirs = await newConversation();
    for (const user of [QA, ADMIN]) {
      as(user, user === ADMIN ? "admin" : "qa");
      for (const id of [theirs, UNKNOWN_ID]) {
        expect(
          (
            await post("/pin-conversation", {
              conversationId: id,
              pinned: true,
            })
          ).status
        ).toBe(404);
      }
    }
    expect(store.conversations[0]?.pinnedAt).toBeNull();
  });
});

describe("edit-last-question", () => {
  it("replaces the last question and its answer, and enqueues the new answer", async () => {
    const id = await newConversation();
    await send(id, "Berapa iuran minimum?");
    store.messages[1]!.status = "done";
    queue.enqueue.mockClear();
    const res = await post("/edit-last-question", {
      conversationId: id,
      text: "  Berapa iuran maksimum?  ",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      userMessageId: string;
      assistantMessageId: string;
    };
    expect(store.messages.map((m) => [m.role, m.content, m.status])).toEqual([
      ["user", "Berapa iuran maksimum?", "done"],
      ["assistant", "", "queued"],
    ]);
    expect(queue.enqueue).toHaveBeenCalledExactlyOnceWith(
      body.assistantMessageId
    );
  });

  it("is busy while the answer runs, and refuses a chat without a question", async () => {
    const id = await newConversation();
    const empty = await post("/edit-last-question", {
      conversationId: id,
      text: "Hai",
    });
    expect(empty.status).toBe(409);
    expect(await empty.json()).toMatchObject({
      code: "assistant.nothing_to_edit",
    });
    await send(id);
    queue.enqueue.mockClear();
    for (const status of ["queued", "streaming"] as const) {
      store.messages[1]!.status = status;
      const busy = await post("/edit-last-question", {
        conversationId: id,
        text: "Ubah",
      });
      expect(busy.status).toBe(409);
      expect(await busy.json()).toMatchObject({ code: "assistant.busy" });
    }
    expect(store.messages[0]?.content).toBe("Bagaimana iuran dihitung?");
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("is a 404 for another user's chat, and refuses at the daily cap", async () => {
    as(OTHER);
    const theirs = await newConversation();
    await send(theirs);
    store.messages[1]!.status = "done";
    as(QA);
    expect(
      (
        await post("/edit-last-question", {
          conversationId: theirs,
          text: "Ubah",
        })
      ).status
    ).toBe(404);
    expect(store.messages[0]?.content).toBe("Bagaimana iuran dihitung?");

    const mine = await newConversation();
    await send(mine);
    store.messages[3]!.status = "done";
    state.spend.push({ userId: QA, at: new Date(), costUsd: 5 });
    const capped = await post("/edit-last-question", {
      conversationId: mine,
      text: "Ubah",
    });
    expect(capped.status).toBe(429);
    expect(store.messages[2]?.content).toBe("Bagaimana iuran dihitung?");
  });
});

describe("per-question context", () => {
  it("stores a pinned environment with its project on the user message", async () => {
    const id = await newConversation();
    const res = await send(id, "Di Dev 1?", {
      context: { kind: "environment", environmentId: ENV_KMEM },
    });
    expect(res.status).toBe(200);
    expect(store.messages[0]).toMatchObject({
      role: "user",
      projectId: PROJECT_KMEM,
      projectName: "Kestrel Membership",
      environmentId: ENV_KMEM,
      environmentName: "Dev 1",
    });
    expect(store.messages[1]).toMatchObject({
      role: "assistant",
      projectId: null,
      environmentId: null,
    });
  });

  it("stores a pinned project without an environment", async () => {
    const id = await newConversation();
    expect((await send(id)).status).toBe(200);
    expect(store.messages[0]).toMatchObject({
      projectId: PROJECT_KMEM,
      projectName: "Kestrel Membership",
      environmentId: null,
      environmentName: null,
    });
  });

  it("stores nothing for an automatic question", async () => {
    const id = await newConversation();
    expect((await send(id, "Apa?", { context: { kind: "auto" } })).status).toBe(
      200
    );
    expect(store.messages[0]).toMatchObject({
      projectId: null,
      projectName: null,
      environmentId: null,
      environmentName: null,
    });
  });

  it.each([
    ["an invisible project", { kind: "project", projectId: PROJECT_HMEM }],
    ["an unknown project", { kind: "project", projectId: UNKNOWN_ID }],
    [
      "an environment of an invisible project",
      { kind: "environment", environmentId: ENV_HMEM },
    ],
    [
      "an unknown environment",
      { kind: "environment", environmentId: UNKNOWN_ID },
    ],
  ])("pinning %s is 404, nothing stored", async (_label, context) => {
    const id = await newConversation();
    expect((await send(id, "Tanya", { context })).status).toBe(404);
    expect(store.messages).toEqual([]);
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("an environment deleted between the check and the insert is 404", async () => {
    const id = await newConversation();
    const res = await send(id, "Tanya", {
      context: { kind: "environment", environmentId: ENV_RACED },
    });
    expect(res.status).toBe(404);
    expect(store.messages).toEqual([]);
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("requires a valid context (the Stage 2 environmentId alone is refused)", async () => {
    const id = await newConversation();
    expect(
      (
        await post("/send-message", {
          conversationId: id,
          text: "x",
          environmentId: null,
        })
      ).status
    ).toBe(400);
    expect(
      (
        await post("/send-message", {
          conversationId: id,
          text: "x",
          context: { kind: "project" },
        })
      ).status
    ).toBe(400);
    expect(store.messages).toEqual([]);
  });

  it("returns each user message's context and marks a deleted one", async () => {
    const id = await newConversation();
    const done = (i: number) =>
      Object.assign(store.messages[i] ?? {}, { status: "done" });
    await send(id, "Di Dev 1?", {
      context: { kind: "environment", environmentId: ENV_KMEM },
    });
    done(1);
    await send(id, "Di branch?");
    done(3);
    await send(id, "Otomatis?", { context: { kind: "auto" } });
    done(5);
    await send(id, "Di Dev 1 lama?", {
      context: { kind: "environment", environmentId: ENV_KMEM },
    });
    done(7);
    await send(id, "Di project lama?");
    // Deleted since: the FKs are set null, the name snapshots stay.
    Object.assign(store.messages[6] ?? {}, { environmentId: null });
    Object.assign(store.messages[8] ?? {}, { projectId: null });

    const res = await get(`/get-conversation?conversationId=${id}`);
    const body = (await res.json()) as {
      projectId?: string;
      messages: { role: string; context: unknown }[];
    };
    expect(body).not.toHaveProperty("projectId");
    expect(body.messages.filter((m) => m.role === "assistant")).toEqual(
      Array.from({ length: 5 }, () =>
        expect.objectContaining({ context: null })
      )
    );
    expect(
      body.messages.filter((m) => m.role === "user").map((m) => m.context)
    ).toEqual([
      {
        kind: "environment",
        label: "Dev 1",
        deleted: false,
        projectId: PROJECT_KMEM,
        environmentId: ENV_KMEM,
      },
      {
        kind: "project",
        label: "Kestrel Membership",
        deleted: false,
        projectId: PROJECT_KMEM,
        environmentId: null,
      },
      {
        kind: "auto",
        label: null,
        deleted: false,
        projectId: null,
        environmentId: null,
      },
      {
        kind: "environment",
        label: "Dev 1",
        deleted: true,
        projectId: PROJECT_KMEM,
        environmentId: null,
      },
      {
        kind: "project",
        label: "Kestrel Membership",
        deleted: true,
        projectId: null,
        environmentId: null,
      },
    ]);
  });
});

describe("what is on screen", () => {
  const ISSUE = { kind: "issue", issueId: VISIBLE_ISSUE };

  beforeEach(() => {
    subjects.resolve.mockReset();
    subjects.describe.mockReset();
    subjects.resolve.mockImplementation(
      async (_scope: unknown, input: QuestionSubjectInput) =>
        input.kind === "issue" && input.issueId === VISIBLE_ISSUE
          ? {
              stored: { ...input, label: "ACME-12" },
              href: "/ACME/issues/12",
              note: "",
            }
          : null
    );
    subjects.describe.mockImplementation(
      async (_scope: unknown, stored: StoredSubject[]) =>
        stored.map((s) => ({
          kind: s.kind,
          label: s.label,
          runKind: null,
          href: `/shown-to/${state.userId}`,
          deleted: false,
        }))
    );
  });

  it("stores what the server resolved and returns it with its question only", async () => {
    const id = await newConversation();
    expect((await send(id, "No subject")).status).toBe(200);
    expect(subjects.resolve).not.toHaveBeenCalled();
    Object.assign(store.messages[1] ?? {}, { status: "done" });
    expect((await send(id, "Why?", { subject: ISSUE })).status).toBe(200);
    expect(subjects.resolve).toHaveBeenCalledExactlyOnceWith(
      { userId: QA },
      ISSUE
    );
    expect(store.messages.map((m) => m.subject ?? null)).toEqual([
      null,
      null,
      { ...ISSUE, label: "ACME-12" },
      null,
    ]);

    const res = await get(`/get-conversation?conversationId=${id}`);
    const body = (await res.json()) as { messages: { subject: unknown }[] };
    expect(body.messages.map((m) => m.subject)).toEqual([
      null,
      null,
      {
        kind: "issue",
        label: "ACME-12",
        runKind: null,
        href: `/shown-to/${QA}`,
        deleted: false,
      },
      null,
    ]);
  });

  it("a missing or hidden subject is 404, and nothing is stored or queued", async () => {
    const id = await newConversation();
    queue.enqueue.mockClear();
    const res = await send(id, "Why?", {
      subject: { kind: "issue", issueId: UNKNOWN_ID },
    });
    expect(res.status).toBe(404);
    // Its own code, the same for a missing and a hidden one.
    expect(await res.json()).toEqual({
      error: enMessages.assistantErrors.subjectGone,
      code: "assistant.subject_gone",
    });
    expect(store.messages).toEqual([]);
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("anything else missing is a 404 without the subject's code", async () => {
    const id = await newConversation();
    const goneContext = await send(id, "Why?", {
      subject: ISSUE,
      context: { kind: "project", projectId: UNKNOWN_ID },
    });
    const goneChat = await send(UNKNOWN_ID, "Why?", { subject: ISSUE });
    const goneUpload = await send(id, "Why?", {
      subject: ISSUE,
      fileIds: [UNKNOWN_ID],
    });
    for (const res of [goneContext, goneChat, goneUpload]) {
      expect(res.status).toBe(404);
      expect(await res.json()).not.toHaveProperty("code");
    }
  });

  it("refuses a label or any other content from the client", async () => {
    const id = await newConversation();
    for (const subject of [
      { ...ISSUE, label: "ACME-12" },
      { kind: "issue", issueId: "ACME-12" },
      { kind: "pipeline", targetId: VISIBLE_ISSUE, number: 0 },
      null,
    ]) {
      expect((await send(id, "Why?", { subject })).status).toBe(400);
    }
    expect(store.messages).toEqual([]);
  });
});

describe("conversation ownership", () => {
  it("another user's conversation is 404", async () => {
    as(OTHER);
    const theirs = await newConversation();
    await send(theirs);
    for (const user of [QA, ADMIN]) {
      as(user, user === ADMIN ? "admin" : "qa");
      expect(
        (await get(`/get-conversation?conversationId=${theirs}`)).status
      ).toBe(404);
      expect((await send(theirs)).status).toBe(404);
      expect(
        (await get(`/answer-stream?conversationId=${theirs}`)).status
      ).toBe(404);
    }
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
  });

  it("an unknown conversation is 404", async () => {
    expect(
      (await get(`/get-conversation?conversationId=${UNKNOWN_ID}`)).status
    ).toBe(404);
    expect((await send(UNKNOWN_ID)).status).toBe(404);
    expect(
      (await get(`/answer-stream?conversationId=${UNKNOWN_ID}`)).status
    ).toBe(404);
  });

  it("a Stage 2 conversation stays readable, and answerable elsewhere, after its project is lost", async () => {
    stage2Conversation(
      "0197f3a0-1b2c-7def-8000-0000000c0002",
      OTHER,
      PROJECT_HMEM,
      "2026-11-16T01:00:00Z"
    );
    as(OTHER);
    state.members[PROJECT_HMEM] = [];
    const id = "0197f3a0-1b2c-7def-8000-0000000c0002";
    const res = await get(`/get-conversation?conversationId=${id}`);
    expect(res.status).toBe(200);
    expect((await res.json()).messages[0].context).toMatchObject({
      kind: "project",
      label: "Heron Membership",
    });
    // Pinning the lost project again is refused; another context works.
    expect(
      (
        await send(id, "Lagi", {
          context: { kind: "project", projectId: PROJECT_HMEM },
        })
      ).status
    ).toBe(404);
    expect((await send(id, "Di Kestrel?")).status).toBe(200);
  });

  it("an engineer who is not a member of another project cannot list its attachments", async () => {
    as(QA, "engineer");
    jira.viewer.mockResolvedValue({ userId: QA, projectIds: [PROJECT_KMEM] });
    jira.visible.mockResolvedValue(null);
    expect((await get("/list-issue-attachments?issueKey=HMEM-1")).status).toBe(
      404
    );
    expect(jira.list).not.toHaveBeenCalled();
  });
});

describe("the files of a replaced answer", () => {
  const replaceBy = {
    "retry-answer": (id: string) =>
      post("/retry-answer", { conversationId: id }),
    "edit-last-question": (id: string) =>
      post("/edit-last-question", { conversationId: id, text: "Lagi" }),
  };
  const answered = async () => {
    const id = await newConversation();
    await send(id);
    const [question, answer] = store.messages;
    if (!question || !answer) throw new Error("no turn");
    answer.status = "done";
    store.files.push(
      {
        conversationId: id,
        messageId: question.id,
        storageKey: "assistant/up",
      },
      { conversationId: id, messageId: answer.id, storageKey: "assistant/a" },
      { conversationId: id, messageId: answer.id, storageKey: "assistant/b" }
    );
    queue.enqueue.mockClear();
    storage.deleteObject.mockClear();
    return { id, answer };
  };

  it.each(Object.entries(replaceBy))(
    "%s removes their objects once the new answer is queued, not the question's",
    async (_name, replace) => {
      const { id } = await answered();
      const res = await replace(id);
      expect(res.status).toBe(200);
      expect(storage.deleteObject.mock.calls).toEqual([
        ["assistant/a"],
        ["assistant/b"],
      ]);
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
      expect(queue.enqueue.mock.invocationCallOrder[0]).toBeLessThan(
        Math.min(...storage.deleteObject.mock.invocationCallOrder)
      );
      // Storage keys are not for the client.
      expect(JSON.stringify(await res.json())).not.toContain("storageKeys");
    }
  );

  it.each(Object.entries(replaceBy))(
    "%s does not wait for storage that hangs",
    async (_name, replace) => {
      const { id } = await answered();
      const hang = Promise.withResolvers<void>();
      storage.deleteObject.mockReturnValue(hang.promise);
      try {
        const res = await Promise.race([
          replace(id),
          new Promise<null>((resolve) => setTimeout(resolve, 1000, null)),
        ]);
        expect(res?.status).toBe(200);
        expect(queue.enqueue).toHaveBeenCalledTimes(1);
      } finally {
        storage.deleteObject.mockReset();
        storage.deleteObject.mockResolvedValue(undefined);
        hang.resolve();
      }
    }
  );

  it.each(Object.entries(replaceBy))(
    "%s removes them also when the new answer cannot be queued",
    async (_name, replace) => {
      const { id } = await answered();
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      queue.enqueue.mockRejectedValueOnce(new Error("valkey down"));
      expect((await replace(id)).status).toBe(503);
      expect(storage.deleteObject).toHaveBeenCalledTimes(2);
      log.mockRestore();
    }
  );

  it.each(Object.entries(replaceBy))(
    "%s goes on when an object cannot be removed",
    async (_name, replace) => {
      const { id } = await answered();
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      storage.deleteObject.mockRejectedValueOnce(new Error("storage down"));
      expect((await replace(id)).status).toBe(200);
      expect(storage.deleteObject).toHaveBeenCalledTimes(2);
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
      await vi.waitFor(() =>
        expect(log).toHaveBeenCalledWith(
          expect.stringContaining("assistant/a"),
          expect.any(Error)
        )
      );
      log.mockRestore();
    }
  );

  it.each(Object.entries(replaceBy))(
    "%s removes nothing while the answer runs",
    async (_name, replace) => {
      const { id, answer } = await answered();
      for (const status of ["queued", "streaming"] as const) {
        answer.status = status;
        expect((await replace(id)).status).toBe(409);
      }
      expect(storage.deleteObject).not.toHaveBeenCalled();
      expect(store.files).toHaveLength(3);
    }
  );
});

describe("retry-answer", () => {
  it("replaces the last answer and enqueues the new one", async () => {
    const id = await newConversation();
    await send(id);
    store.messages[1]!.status = "done";
    queue.enqueue.mockClear();
    const res = await post("/retry-answer", { conversationId: id });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(store.messages).toHaveLength(2);
    expect(store.messages[1]).toMatchObject({
      id: body.assistantMessageId,
      role: "assistant",
      status: "queued",
    });
    expect(queue.enqueue).toHaveBeenCalledExactlyOnceWith(
      body.assistantMessageId
    );
  });

  it("accepts a stopped answer", async () => {
    const id = await newConversation();
    await send(id);
    await post("/stop-answer", { conversationId: id });
    const res = await post("/retry-answer", { conversationId: id });
    expect(res.status).toBe(200);
    expect(store.messages[1]?.status).toBe("queued");
  });

  it("refuses a pending answer (busy) and a chat without one", async () => {
    const id = await newConversation();
    const empty = await post("/retry-answer", { conversationId: id });
    expect(empty.status).toBe(409);
    expect(await empty.json()).toMatchObject({
      code: "assistant.nothing_to_retry",
    });
    await send(id);
    queue.enqueue.mockClear();
    const busy = await post("/retry-answer", { conversationId: id });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ code: "assistant.busy" });
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("is a 404 for another user's or an unknown chat", async () => {
    as(OTHER);
    const theirs = await newConversation();
    await send(theirs);
    store.messages[1]!.status = "done";
    as(QA);
    expect(
      (await post("/retry-answer", { conversationId: theirs })).status
    ).toBe(404);
    expect(
      (await post("/retry-answer", { conversationId: UNKNOWN_ID })).status
    ).toBe(404);
    expect(store.messages[1]?.status).toBe("done");
  });

  it("refuses at the daily cap and changes nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-16T03:00:00Z"));
    const id = await newConversation();
    await send(id);
    store.messages[1]!.status = "done";
    const before = store.messages[1]!.id;
    queue.enqueue.mockClear();
    state.spend = [
      { userId: QA, at: new Date("2026-11-16T01:00:00Z"), costUsd: 1.5 },
    ];
    const res = await post("/retry-answer", { conversationId: id });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({
      code: "assistant.daily_cap_reached",
    });
    expect(store.messages[1]).toMatchObject({ id: before, status: "done" });
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    [
      "environment",
      { environmentId: null, environmentName: "Dev 1", projectId: null },
      "assistant.environment_gone",
    ],
    ["project", { projectId: null }, "assistant.context_gone"],
  ])(
    "refuses when the question's pinned %s was deleted and keeps the answer",
    async (_kind, gone, code) => {
      const id = await newConversation();
      await send(id);
      store.messages[1]!.status = "done";
      store.messages[1]!.content = "A good answer";
      Object.assign(store.messages[0]!, gone);
      queue.enqueue.mockClear();
      const res = await post("/retry-answer", { conversationId: id });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code });
      expect(store.messages).toHaveLength(2);
      expect(store.messages[1]).toMatchObject({
        status: "done",
        content: "A good answer",
      });
      expect(queue.enqueue).not.toHaveBeenCalled();
    }
  );

  it("is a 404 and keeps the answer when the user lost the project", async () => {
    const id = await newConversation();
    await send(id);
    store.messages[1]!.status = "done";
    store.messages[1]!.content = "A good answer";
    state.members[PROJECT_KMEM] = [OTHER];
    state.members[PROJECT_HMEM] = [QA];
    queue.enqueue.mockClear();
    const res = await post("/retry-answer", { conversationId: id });
    expect(res.status).toBe(404);
    expect(store.messages).toHaveLength(2);
    expect(store.messages[1]).toMatchObject({
      status: "done",
      content: "A good answer",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("fails the new answer when the job cannot be enqueued", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const id = await newConversation();
    await send(id);
    store.messages[1]!.status = "done";
    queue.enqueue.mockRejectedValueOnce(new Error("redis down"));
    const res = await post("/retry-answer", { conversationId: id });
    expect(res.status).toBe(503);
    expect(store.messages[1]).toMatchObject({
      status: "failed",
      errorCode: "assistant.unavailable",
    });
  });
});

describe("rate-answer", () => {
  /** A chat of the current user with one done answer. */
  async function answeredChat() {
    const id = await newConversation();
    await send(id);
    const answer = store.messages.findLast((m) => m.conversationId === id)!;
    answer.status = "done";
    const question = store.messages.findLast(
      (m) => m.conversationId === id && m.role === "user"
    )!;
    return { id, answer, question };
  }

  const rate = (messageId: string, extra: object = {}) =>
    post("/rate-answer", { messageId, rating: "down", ...extra });

  async function expectNotRatable(res: Response) {
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "assistant.not_ratable" });
    expect(store.ratings).toEqual([]);
  }

  it("stores the person's rating with its trimmed comment, and clears it", async () => {
    const { answer } = await answeredChat();
    const res = await rate(answer.id, { comment: "  Wrong rounding  " });
    expect(res.status).toBe(200);
    expect(store.ratings).toEqual([
      {
        messageId: answer.id,
        userId: QA,
        rating: "down",
        comment: "Wrong rounding",
      },
    ]);

    expect((await rate(answer.id, { rating: null })).status).toBe(200);
    expect(store.ratings).toEqual([]);
  });

  it.each([undefined, "", "   "])(
    "stores no comment for %j",
    async (comment) => {
      const { answer } = await answeredChat();
      expect((await rate(answer.id, { comment })).status).toBe(200);
      expect(store.ratings[0]?.comment).toBeNull();
    }
  );

  it("takes 1,000 characters of comment and refuses 1,001", async () => {
    const { answer } = await answeredChat();
    const res = await rate(answer.id, { comment: "a".repeat(1001) });
    expect(res.status).toBe(400);
    expect(store.ratings).toEqual([]);
    expect((await rate(answer.id, { comment: "a".repeat(1000) })).status).toBe(
      200
    );
  });

  it("rates a failed answer", async () => {
    const { answer } = await answeredChat();
    Object.assign(answer, { status: "failed", errorCode: "assistant.failed" });
    expect((await rate(answer.id)).status).toBe(200);
  });

  it.each(["down", null])(
    "is the same 404 for another person's, an unknown and a malformed message (%s)",
    async (rating) => {
      as(OTHER);
      const theirs = await answeredChat();
      await rate(theirs.answer.id);
      // An admin is no exception.
      as(ADMIN, "admin");
      const bodies = [];
      for (const messageId of [theirs.answer.id, UNKNOWN_ID, "not-an-id"]) {
        const res = await rate(messageId, { rating });
        expect(res.status).toBe(404);
        bodies.push(await res.json());
      }
      expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
      expect(store.ratings).toHaveLength(1);
    }
  );

  it.each(["down", null])(
    "is a 404 when the answer is gone by the time of the write (%s)",
    async (rating) => {
      const { answer } = await answeredChat();
      store.answerVanishes = true;
      const res = await rate(answer.id, { rating });
      expect(res.status).toBe(404);
      expect(store.ratings).toEqual([]);
    }
  );

  it("clears an answer that has no rating", async () => {
    const { answer } = await answeredChat();
    expect((await rate(answer.id, { rating: null })).status).toBe(200);
  });

  it("refuses a question", async () => {
    const { question } = await answeredChat();
    await expectNotRatable(await rate(question.id));
  });

  it.each(["queued", "streaming", "awaiting_approval"] as const)(
    "refuses a %s answer, to set and to clear",
    async (status) => {
      const { answer } = await answeredChat();
      answer.status = status;
      await expectNotRatable(await rate(answer.id));
      await expectNotRatable(await rate(answer.id, { rating: null }));
    }
  );

  it("refuses a stopped answer", async () => {
    const id = await newConversation();
    await send(id);
    await post("/stop-answer", { conversationId: id });
    await expectNotRatable(await rate(store.messages[1]!.id));
  });

  it("refuses an answer of a temporary chat", async () => {
    const { id, answer } = await answeredChat();
    store.conversations.find((c) => c.id === id)!.temporary = true;
    await expectNotRatable(await rate(answer.id));
  });
});

describe("send-message", () => {
  it("enqueues exactly one job with jobId = the assistant message id", async () => {
    const id = await newConversation();
    const res = await send(id, "  Bagaimana iuran dihitung?  ", {
      attachments: [
        { issueKey: "KST-12", attachmentId: "10001" },
        { issueKey: "KST-12", attachmentId: "10001" },
        { issueKey: "KST-13", attachmentId: "10002" },
      ],
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(queue.enqueue).toHaveBeenCalledExactlyOnceWith(
      body.assistantMessageId
    );
    const [question, answer] = store.messages;
    expect(question).toMatchObject({
      id: body.userMessageId,
      role: "user",
      status: "done",
      content: "Bagaimana iuran dihitung?",
      // Stored as KEY:id pairs, deduplicated.
      attachmentIds: ["KST-12:10001", "KST-13:10002"],
    });
    expect(answer).toMatchObject({
      id: body.assistantMessageId,
      role: "assistant",
      status: "queued",
    });
  });

  it("titles the conversation from the first message only (80 chars)", async () => {
    const id = await newConversation();
    const long = `${"a".repeat(79)}é and more`;
    await send(id, long);
    store.messages[1]!.status = "done";
    await send(id, "second question");
    expect(store.conversations[0]?.title).toBe(`${"a".repeat(79)}é`);
  });

  it("refuses while the previous answer is streaming: assistant.busy", async () => {
    const id = await newConversation();
    await send(id);
    store.messages[1]!.status = "streaming";
    const res = await send(id, "again");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "assistant.busy" });
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(store.messages).toHaveLength(2);
  });

  it("refuses at the daily cap: assistant.daily_cap_reached with resetsAt only", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // 2026-11-16 10:00 WIB
    vi.setSystemTime(new Date("2026-11-16T03:00:00Z"));
    state.spend = [
      { userId: QA, at: new Date("2026-11-16T01:00:00Z"), costUsd: 1.5 },
    ];
    const id = await newConversation();
    const res = await send(id);
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body).toMatchObject({
      code: "assistant.daily_cap_reached",
      params: { resetsAt: "2026-11-16T17:00:00.000Z" },
    });
    expect(JSON.stringify(body)).not.toMatch(/capUsd|USD|1\.5/);
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(store.messages).toEqual([]);
  });

  it("refuses when the assistant is off or its key cannot be decrypted: assistant.not_configured", async () => {
    const id = await newConversation();
    state.runtime = null;
    const off = await send(id);
    expect(off.status).toBe(503);
    expect(await off.json()).toMatchObject({
      code: "assistant.not_configured",
    });
    state.runtime = { dailyCapUsd: 1.5 };
    state.runtimeThrows = true;
    const broken = await send(id);
    expect(await broken.json()).toMatchObject({
      code: "assistant.not_configured",
    });
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it("fails the queued answer when the job cannot be enqueued", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    queue.enqueue.mockRejectedValueOnce(new Error("redis down"));
    const id = await newConversation();
    const res = await send(id);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "assistant.unavailable" });
    expect(store.messages[1]).toMatchObject({
      status: "failed",
      errorCode: "assistant.unavailable",
    });
    // Not busy afterwards: the user can send again.
    expect((await send(id)).status).toBe(200);
  });

  it("validates text and attachment ids", async () => {
    const id = await newConversation();
    expect((await send(id, "   ")).status).toBe(400);
    expect((await send(id, "x".repeat(8001))).status).toBe(400);
    const bad = [
      [{ issueKey: "KST-12", attachmentId: "../etc" }],
      [{ issueKey: "kst-12", attachmentId: "10001" }],
      [{ issueKey: "KST-12:1", attachmentId: "10001" }],
      [{ issueKey: "KST-12", attachmentId: "0" }],
      [{ attachmentId: "10001" }],
      [{ issueKey: "KST-12", attachmentId: "10001", extra: 1 }],
    ];
    for (const attachments of bad) {
      expect((await send(id, "q", { attachments })).status).toBe(400);
    }
    const eleven = Array.from({ length: 11 }, (_, i) => ({
      issueKey: "KST-12",
      attachmentId: String(10000 + i),
    }));
    expect((await send(id, "q", { attachments: eleven })).status).toBe(400);
    expect(queue.enqueue).not.toHaveBeenCalled();
  });
});

describe("get-conversation", () => {
  it("returns an answer's ordered parts, and null for messages without them", async () => {
    const id = await newConversation();
    await send(id);
    const answer = store.messages[1]!;
    const parts = [
      { type: "step-start" },
      { type: "text", text: "Checking issues.", state: "done" },
      {
        type: "dynamic-tool",
        toolName: "list_issues",
        toolCallId: "tu_1",
        state: "output-available",
        input: { query: null },
        output: { ok: true, meta: { issueKeys: ["A-1"] } },
      },
      { type: "step-start" },
      { type: "text", text: "There are 3 issues.", state: "done" },
    ];
    answer.parts = parts;
    const body = await (
      await get(`/get-conversation?conversationId=${id}`)
    ).json();
    expect(body.messages[0].parts).toBeNull();
    expect(body.messages[1].parts).toEqual(parts);
  });

  it("returns messages with tool-call metas but never tool inputs, and drafts", async () => {
    const id = await newConversation();
    await send(id);
    const answer = store.messages[1]!;
    store.toolCalls.push({
      messageId: answer.id,
      tool: "read_file",
      input: { path: "backend/secret-input-marker.java" },
      meta: { paths: ["backend/Iuran.java"] },
    });
    const res = await get(`/get-conversation?conversationId=${id}`);
    const text = await res.text();
    expect(text).not.toContain("secret-input-marker");
    const body = JSON.parse(text);
    expect(body.drafts).toEqual([]);
    expect(body.messages[1]).toMatchObject({
      role: "assistant",
      status: "queued",
      errorCode: null,
      toolCalls: [
        { tool: "read_file", meta: { paths: ["backend/Iuran.java"] } },
      ],
    });
  });
});

describe("rename and delete a chat", () => {
  it("renames the owner's chat, trimmed, without reordering it", async () => {
    const id = await newConversation();
    const before = store.conversations[0]?.updatedAt;
    const res = await post("/rename-conversation", {
      conversationId: id,
      title: "  Iuran   tambahan  ",
    });
    expect(res.status).toBe(200);
    expect(store.conversations[0]).toMatchObject({
      title: "Iuran tambahan",
      updatedAt: before,
    });
  });

  it("refuses an empty title or one longer than 80 characters", async () => {
    const id = await newConversation();
    for (const title of ["", "   ", "a".repeat(81), "é".repeat(81)]) {
      const res = await post("/rename-conversation", {
        conversationId: id,
        title,
      });
      expect(res.status).toBe(400);
    }
    // 80 characters (code points) is the longest.
    const longest = "😀".repeat(80);
    expect(
      (
        await post("/rename-conversation", {
          conversationId: id,
          title: longest,
        })
      ).status
    ).toBe(200);
    expect(store.conversations[0]?.title).toBe(longest);
  });

  it("another user's or an unknown chat is 404 on rename and delete, and stays", async () => {
    as(OTHER);
    const theirs = await newConversation();
    await send(theirs);
    store.files.push({ conversationId: theirs, storageKey: "assistant/x" });
    for (const user of [QA, ADMIN]) {
      as(user, user === ADMIN ? "admin" : "qa");
      for (const id of [theirs, UNKNOWN_ID]) {
        expect(
          (
            await post("/rename-conversation", {
              conversationId: id,
              title: "X",
            })
          ).status
        ).toBe(404);
        expect(
          (await post("/delete-conversation", { conversationId: id })).status
        ).toBe(404);
      }
    }
    expect(store.conversations).toHaveLength(1);
    expect(store.conversations[0]?.title).not.toBe("X");
    expect(store.messages).toHaveLength(2);
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it("stops the owner's pending answer; another user's chat is 404; nothing pending is null", async () => {
    const id = await newConversation();
    const sent = await send(id);
    const answerId = store.messages[1]!.id;
    expect(sent.status).toBe(200);
    const res = await post("/stop-answer", { conversationId: id });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: answerId });
    expect(store.messages[1]).toMatchObject({
      status: "failed",
      errorCode: "assistant.stopped",
    });
    const again = await post("/stop-answer", { conversationId: id });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ id: null });

    as(OTHER);
    const theirs = await newConversation();
    await send(theirs);
    as(QA);
    expect(
      (await post("/stop-answer", { conversationId: theirs })).status
    ).toBe(404);
    expect(
      (await post("/stop-answer", { conversationId: UNKNOWN_ID })).status
    ).toBe(404);
    expect(store.messages[3]?.status).toBe("queued");
  });

  it("deletes the owner's chat with its messages, drafts and stored files", async () => {
    const id = await newConversation();
    const kept = await newConversation();
    await send(id);
    store.messages[1]!.status = "done";
    seedDraft(id, "jira");
    store.files.push(
      { conversationId: id, storageKey: "assistant/a" },
      { conversationId: id, storageKey: "assistant/b" },
      { conversationId: kept, storageKey: "assistant/c" }
    );
    const res = await post("/delete-conversation", { conversationId: id });
    expect(res.status).toBe(200);
    expect(store.conversations.map((c) => c.id)).toEqual([kept]);
    expect(store.messages).toEqual([]);
    expect(store.drafts).toEqual([]);
    expect(store.files).toEqual([
      { conversationId: kept, storageKey: "assistant/c" },
    ]);
    expect(storage.deleteObject.mock.calls).toEqual([
      ["assistant/a"],
      ["assistant/b"],
    ]);
    expect((await get(`/get-conversation?conversationId=${id}`)).status).toBe(
      404
    );
  });

  it("keeps the chat deleted when a stored file cannot be removed", async () => {
    const id = await newConversation();
    store.files.push({ conversationId: id, storageKey: "assistant/a" });
    storage.deleteObject.mockRejectedValueOnce(new Error("storage down"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post("/delete-conversation", { conversationId: id });
    expect(res.status).toBe(200);
    expect(store.conversations).toEqual([]);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("deletes a chat whose answer is still running", async () => {
    const id = await newConversation();
    await send(id);
    expect(store.messages[1]?.status).toBe("queued");
    expect(
      (await post("/delete-conversation", { conversationId: id })).status
    ).toBe(200);
    expect(store.messages).toEqual([]);
  });
});

describe("answer-stream", () => {
  const SSE =
    'data: {"type":"start","messageId":"m"}\n\ndata: {"type":"text-delta","id":"t","delta":"Iuran"}\n\ndata: {"type":"finish","messageMetadata":{"status":"done","errorCode":null}}\n\n';
  const sseStream = () =>
    new ReadableStream<string>({
      start(controller) {
        controller.enqueue(SSE);
        controller.close();
      },
    });
  const lastFrame = (text: string) =>
    JSON.parse(
      text
        .split("\n\n")
        .filter((f) => f.startsWith("data: "))
        .at(-1)
        ?.slice("data: ".length) ?? "null"
    );

  it("answer-stream is 204 for a done answer even if its stream id was never cleared", async () => {
    const id = await newConversation();
    await send(id);
    const answer = store.messages[1]!;
    Object.assign(answer, { status: "done", activeStreamId: answer.id });
    turnStream.resume.mockResolvedValue(sseStream());
    turnStream.has.mockResolvedValue(true);
    const res = await get(`/answer-stream?conversationId=${id}`);
    expect(res.status).toBe(204);
    expect(turnStream.resume).not.toHaveBeenCalled();
    // A chat with no answer yet: 204 too.
    const empty = await newConversation();
    expect((await get(`/answer-stream?conversationId=${empty}`)).status).toBe(
      204
    );
  });

  it("answer-stream is 404 for another user's or an unknown chat", async () => {
    as(OTHER);
    const theirs = await newConversation();
    await send(theirs);
    Object.assign(store.messages[1]!, { status: "streaming" });
    turnStream.resume.mockResolvedValue(sseStream());
    for (const user of [QA, ADMIN]) {
      as(user, user === ADMIN ? "admin" : "qa");
      expect(
        (await get(`/answer-stream?conversationId=${theirs}`)).status
      ).toBe(404);
    }
    expect(
      (await get(`/answer-stream?conversationId=${UNKNOWN_ID}`)).status
    ).toBe(404);
    expect(turnStream.resume).not.toHaveBeenCalled();
  });

  it("answer-stream resumes a streaming answer as a UI message stream", async () => {
    const id = await newConversation();
    await send(id);
    const answer = store.messages[1]!;
    Object.assign(answer, { status: "streaming" });
    turnStream.resume.mockResolvedValue(sseStream());
    const res = await get(`/answer-stream?conversationId=${id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    expect(await res.text()).toBe(SSE);
    expect(turnStream.resume).toHaveBeenCalledWith(answer.id);
  });

  it("answer-stream waits briefly for a streaming answer's stream that is not published yet", async () => {
    const id = await newConversation();
    await send(id);
    const answer = store.messages[1]!;
    // Claimed, its stream not set yet: the first resume finds nothing.
    Object.assign(answer, { status: "streaming" });
    turnStream.has
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(true);
    turnStream.resume
      .mockReset()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue(sseStream());
    const res = await get(`/answer-stream?conversationId=${id}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(SSE);
    expect(turnStream.resume).toHaveBeenCalledTimes(2);
  });

  it("answer-stream waits for a queued answer's stream, then pipes it", async () => {
    const id = await newConversation();
    await send(id);
    const answer = store.messages[1]!;
    expect(answer.status).toBe("queued");
    turnStream.has
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValue(true);
    turnStream.resume.mockReset().mockResolvedValue(sseStream());
    const res = await get(`/answer-stream?conversationId=${id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
    expect(await res.text()).toBe(SSE);
    expect(turnStream.has).toHaveBeenCalledTimes(3);
    expect(turnStream.resume).toHaveBeenCalledExactlyOnceWith(answer.id);
  });

  it("a queued answer stopped before it started ends with a finish chunk", async () => {
    const id = await newConversation();
    await send(id);
    const answer = store.messages[1]!;
    turnStream.has.mockReset().mockResolvedValue(null);
    turnStream.resume.mockReset();
    const res = await get(`/answer-stream?conversationId=${id}`);
    expect(res.status).toBe(200);
    // The user presses Stop before the worker picks the turn up.
    Object.assign(answer, { status: "failed", errorCode: "assistant.stopped" });
    const text = await res.text();
    expect(lastFrame(text)).toEqual({
      type: "finish",
      messageMetadata: { status: "failed", errorCode: "assistant.stopped" },
    });
    expect(turnStream.resume).not.toHaveBeenCalled();
  });
});

describe("openAnswerStream", () => {
  const TEXT = 'data: {"type":"text-delta","id":"t","delta":"Iuran"}\n\n';
  const textOf = async (stream: ReadableStream<string> | null) => {
    expect(stream).toBeInstanceOf(ReadableStream);
    let text = "";
    const reader = (stream as ReadableStream<string>).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text;
      text += value;
    }
  };
  const lastFrame = (text: string) =>
    JSON.parse(
      text
        .split("\n\n")
        .filter((f) => f.startsWith("data: "))
        .at(-1)
        ?.slice("data: ".length) ?? "null"
    );
  /** A stream that sends `chunks`, then stays open until canceled. */
  const openStream = (chunks: string[], cancel = vi.fn()) =>
    new ReadableStream<string>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
      },
      cancel,
    });
  const closedStream = (chunks: string[]) =>
    new ReadableStream<string>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(check()).toBe(true);
  };

  it("a resume that never answers is given up: no finish after the grace when streaming, the row's finish when queued", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const id = await newConversation();
    await send(id);
    const answer = store.messages[1]!;
    const resume = vi.fn(() => new Promise<never>(() => {}));
    Object.assign(answer, { status: "streaming" });
    // The client reconnects (and reads the row) after a follow without one.
    expect(
      await textOf(
        await openAnswerStream(id, {
          resume,
          has: vi.fn(async () => true as const),
          resumeTimeoutMs: 20,
          graceMs: 30,
        })
      )
    ).toBe("");

    Object.assign(answer, { status: "queued" });
    const stream = await openAnswerStream(id, {
      resume,
      has: vi.fn(async () => true as const),
      resumeTimeoutMs: 20,
    });
    // The turn failed meanwhile (its worker died).
    Object.assign(answer, { status: "failed", errorCode: "assistant.failed" });
    expect(lastFrame(await textOf(stream))).toEqual({
      type: "finish",
      messageMetadata: { status: "failed", errorCode: "assistant.failed" },
    });
    warn.mockRestore();
  });

  it("canceling while the resume is pending cancels the stream it then gets", async () => {
    const id = await newConversation();
    await send(id);
    let resolveResume!: (stream: ReadableStream<string>) => void;
    const resume = vi.fn(
      () =>
        new Promise<ReadableStream<string>>((resolve) => {
          resolveResume = resolve;
        })
    );
    const stream = await openAnswerStream(id, {
      resume,
      has: vi.fn(async () => true as const),
    });
    await until(() => resume.mock.calls.length > 0);
    await stream?.cancel();
    const cancel = vi.fn();
    resolveResume(openStream([TEXT], cancel));
    await until(() => cancel.mock.calls.length > 0);
  });

  it("canceling a follow cancels the stream it follows", async () => {
    const id = await newConversation();
    await send(id);
    Object.assign(store.messages[1]!, { status: "streaming" });
    const cancel = vi.fn();
    const stream = await openAnswerStream(id, {
      resume: vi.fn(async () => openStream([TEXT], cancel)),
    });
    const reader = (stream as ReadableStream<string>).getReader();
    expect((await reader.read()).value).toBe(TEXT);
    await reader.cancel();
    await until(() => cancel.mock.calls.length > 0);
  });

  it("a follow that ends without a finish ends with the row's", async () => {
    const id = await newConversation();
    await send(id);
    const answer = store.messages[1]!;
    Object.assign(answer, { status: "streaming" });
    const stream = await openAnswerStream(id, {
      resume: vi.fn(async () => closedStream([TEXT])),
    });
    Object.assign(answer, { status: "done", errorCode: null });
    const text = await textOf(stream);
    expect(text.startsWith(TEXT)).toBe(true);
    expect(lastFrame(text)).toEqual({
      type: "finish",
      messageMetadata: { status: "done", errorCode: null },
    });
  });

  it("a queued answer whose stream is already gone ends with the row's finish", async () => {
    const id = await newConversation();
    await send(id);
    const answer = store.messages[1]!;
    const stream = await openAnswerStream(id, {
      has: vi.fn(async () => true as const),
      resume: vi.fn(async () => null),
    });
    Object.assign(answer, { status: "failed", errorCode: "assistant.refused" });
    expect(lastFrame(await textOf(stream))).toEqual({
      type: "finish",
      messageMetadata: { status: "failed", errorCode: "assistant.refused" },
    });
  });

  it("a follow whose chat is deleted ends as stopped", async () => {
    const id = await newConversation();
    await send(id);
    Object.assign(store.messages[1]!, { status: "streaming" });
    const stream = await openAnswerStream(id, {
      resume: vi.fn(async () => closedStream([TEXT])),
    });
    store.messages = [];
    expect(lastFrame(await textOf(stream))).toEqual({
      type: "finish",
      messageMetadata: { status: "failed", errorCode: "assistant.stopped" },
    });
  });

  it("a streaming answer whose stream is not there yet is looked for during the grace", async () => {
    const id = await newConversation();
    await send(id);
    Object.assign(store.messages[1]!, { status: "streaming" });
    const finish =
      'data: {"type":"finish","messageMetadata":{"status":"done","errorCode":null}}\n\n';
    const has = vi
      .fn<() => Promise<null | true | "DONE">>()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(true);
    const resume = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue(closedStream([TEXT, finish]));
    const text = await textOf(await openAnswerStream(id, { has, resume }));
    expect(text).toBe(TEXT + finish);
  });

  it("a streaming answer whose stream never comes ends without a finish after the grace", async () => {
    const id = await newConversation();
    await send(id);
    Object.assign(store.messages[1]!, { status: "streaming" });
    const has = vi.fn(async () => null);
    const stream = await openAnswerStream(id, {
      has,
      resume: vi.fn(async () => undefined),
      graceMs: 30,
    });
    expect(await textOf(stream)).toBe("");
    expect(has).toHaveBeenCalled();
  });

  it("a streaming answer whose turn already ended gets the row's finish at once", async () => {
    const id = await newConversation();
    await send(id);
    const answer = store.messages[1]!;
    Object.assign(answer, { status: "streaming" });
    const resume = vi.fn(async () => {
      // Its stream finished and the row ended while it was resumed.
      Object.assign(answer, { status: "done", errorCode: null });
      return null;
    });
    const stream = await openAnswerStream(id, {
      has: vi.fn(async () => "DONE" as const),
      resume,
    });
    expect(lastFrame(await textOf(stream))).toEqual({
      type: "finish",
      messageMetadata: { status: "done", errorCode: null },
    });
  });

  it("a silent follow sends a keepalive comment so proxies keep the socket", async () => {
    const id = await newConversation();
    await send(id);
    Object.assign(store.messages[1]!, { status: "streaming" });
    const stream = await openAnswerStream(id, {
      resume: vi.fn(async () => openStream([TEXT])),
      keepaliveMs: 20,
    });
    const reader = (stream as ReadableStream<string>).getReader();
    expect((await reader.read()).value).toBe(TEXT);
    expect((await reader.read()).value).toBe(": waiting\n\n");
    expect((await reader.read()).value).toBe(": waiting\n\n");
    await reader.cancel();
  });

  it("only a finish frame counts as the finish, not a tool input naming one", async () => {
    const id = await newConversation();
    await send(id);
    const answer = store.messages[1]!;
    Object.assign(answer, { status: "streaming" });
    const tool =
      'data: {"type":"tool-input-available","toolCallId":"c","toolName":"search_code","input":{"query":"{\\"type\\":\\"finish\\"}","type":"finish"},"dynamic":true}\n\n';
    const stream = await openAnswerStream(id, {
      resume: vi.fn(async () => closedStream([tool])),
    });
    Object.assign(answer, { status: "done", errorCode: null });
    const text = await textOf(stream);
    expect(text.startsWith(tool)).toBe(true);
    expect(lastFrame(text)).toEqual({
      type: "finish",
      messageMetadata: { status: "done", errorCode: null },
    });
  });

  it("a backlog delivered as one string with its finish gets no second finish", async () => {
    const id = await newConversation();
    await send(id);
    Object.assign(store.messages[1]!, { status: "streaming" });
    const finish =
      'data: {"type":"finish","messageMetadata":{"status":"done","errorCode":null}}\n\n';
    const stream = await openAnswerStream(id, {
      resume: vi.fn(async () => closedStream([TEXT + finish])),
    });
    expect(await textOf(stream)).toBe(TEXT + finish);
  });

  it("keeps a queued answer's wait alive, then gives up after waitMs", async () => {
    const id = await newConversation();
    await send(id);
    let clock = 0;
    const has = vi.fn(async () => null);
    const stream = await openAnswerStream(id, {
      has,
      resume: vi.fn(),
      now: () => (clock += 8000),
      waitMs: 30_000,
    });
    expect(stream).toBeInstanceOf(ReadableStream);
    let text = "";
    const reader = (stream as ReadableStream<string>).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += value;
    }
    expect(text).toBe(": waiting\n\n");
    expect(has.mock.calls.length).toBeGreaterThan(1);
  });
});

describe("allowance", () => {
  it("is open to any signed-in user and reports enabled only with a key", async () => {
    as(ADMIN, "observer");
    state.limits = { enabled: true, hasApiKey: false, dailyCapUsd: 1.5 };
    const res = await get("/allowance");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ enabled: false });
  });

  it("reports a share of the limit, counting 23:59 WIB for that day and resetting at 00:01 WIB", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // 23:59 WIB on 2026-11-16 is 16:59 UTC.
    state.spend = [
      { userId: QA, at: new Date("2026-11-16T16:59:00Z"), costUsd: 0.6 },
      { userId: OTHER, at: new Date("2026-11-16T16:59:00Z"), costUsd: 1 },
    ];
    vi.setSystemTime(new Date("2026-11-16T16:59:30Z"));
    expect(await (await get("/allowance")).json()).toEqual({
      enabled: true,
      usedFraction: 0.4,
      capReached: false,
      resetsAt: "2026-11-16T17:00:00.000Z",
    });

    // 00:01 WIB on 2026-11-17.
    vi.setSystemTime(new Date("2026-11-16T17:01:00Z"));
    expect(await (await get("/allowance")).json()).toEqual({
      enabled: true,
      usedFraction: 0,
      capReached: false,
      resetsAt: "2026-11-17T17:00:00.000Z",
    });
  });

  it("has no dollar amounts, even over the cap, and clamps the fraction to 1", async () => {
    state.spend = [{ userId: QA, at: new Date(), costUsd: 2.25 }];
    const res = await get("/allowance");
    const raw = await res.text();
    expect(raw).not.toMatch(/capUsd|spentUsd|remainingUsd/);
    expect(JSON.parse(raw)).toMatchObject({
      usedFraction: 1,
      capReached: true,
    });
  });

  it("treats a cap of 0 as fully used", async () => {
    state.limits = { enabled: true, hasApiKey: true, dailyCapUsd: 0 };
    state.spend = [];
    expect(await (await get("/allowance")).json()).toMatchObject({
      usedFraction: 1,
      capReached: true,
    });
  });
});

describe("list-issue-attachments", () => {
  it("lists the attachments of an issue visible to the caller", async () => {
    const visible = { issue: { id: "i1", jiraKey: "KMEM-12" } };
    jira.viewer.mockResolvedValue({ userId: QA, projectIds: [PROJECT_KMEM] });
    jira.visible.mockResolvedValue(visible);
    jira.list.mockResolvedValue([
      {
        id: "10001",
        filename: "brd.pdf",
        mime: "application/pdf",
        sizeBytes: 9,
      },
    ]);
    const res = await get("/list-issue-attachments?issueKey=kmem-12");
    expect(await res.json()).toEqual({
      key: "KMEM-12",
      attachments: [
        {
          id: "10001",
          filename: "brd.pdf",
          mime: "application/pdf",
          sizeBytes: 9,
        },
      ],
    });
    expect(jira.viewer).toHaveBeenCalledWith(QA);
    expect(jira.visible).toHaveBeenCalledWith(
      { userId: QA, projectIds: [PROJECT_KMEM] },
      "KMEM-12"
    );
    expect(jira.list).toHaveBeenCalledWith(visible);
  });

  it("is 404 for an issue outside the caller's visible projects, without a Jira call", async () => {
    jira.viewer.mockResolvedValue({ userId: QA, projectIds: [PROJECT_KMEM] });
    jira.visible.mockResolvedValue(null);
    const res = await get("/list-issue-attachments?issueKey=HMEM-3");
    expect(res.status).toBe(404);
    expect(jira.list).not.toHaveBeenCalled();
  });
});

/** A draft the assistant's draft tools saved in the conversation. */
function seedDraft(conversationId: string, kind: "brd" | "jira"): string {
  const id = `0197f3a0-1b2c-7def-8000-${String(++store.seq).padStart(12, "0")}`;
  store.drafts.push({
    id,
    conversationId,
    projectId: PROJECT_KMEM,
    kind,
    content: kind === "jira" ? { ...JIRA_DRAFT } : { title: "T", sections: [] },
    issueId: null,
  });
  return id;
}

describe("drafts", () => {
  async function draftOf(kind: "brd" | "jira" = "jira") {
    const id = await newConversation();
    return { conversationId: id, draftId: seedDraft(id, kind) };
  }

  it("lists the owner's drafts of a conversation", async () => {
    const { conversationId, draftId } = await draftOf();
    const body = await (
      await get(`/get-conversation?conversationId=${conversationId}`)
    ).json();
    expect(body).not.toHaveProperty("jiraPushEnabled");
    expect(body.drafts).toEqual([
      expect.objectContaining({
        id: draftId,
        kind: "jira",
        content: JIRA_DRAFT,
        issueId: null,
        jiraKey: null,
        projectId: PROJECT_KMEM,
      }),
    ]);
  });

  it("shows a draft's project only while the caller can see it", async () => {
    const { conversationId } = await draftOf();
    Object.assign(store.drafts[0] ?? {}, { projectId: PROJECT_HMEM });
    const body = await (
      await get(`/get-conversation?conversationId=${conversationId}`)
    ).json();
    expect(body.drafts[0]).toMatchObject({ projectId: null });
  });

  it("lists the projects a draft can choose, each with its own push switch and issue right", async () => {
    state.jiraPush = { [PROJECT_KMEM]: false, [PROJECT_HMEM]: true };
    as(OTHER);
    const res = await get("/draft-projects");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      {
        id: PROJECT_HMEM,
        key: "HMEM",
        name: "Heron Membership",
        jiraPushEnabled: true,
        canCreateIssue: true,
      },
      {
        id: PROJECT_KMEM,
        key: "KMEM",
        name: "Kestrel Membership",
        jiraPushEnabled: false,
        canCreateIssue: true,
      },
    ]);
    // QA sees one project; a viewer may pick it but not create the issue.
    as(QA);
    state.viewers = [QA];
    expect(await (await get("/draft-projects")).json()).toEqual([
      expect.objectContaining({ id: PROJECT_KMEM, canCreateIssue: false }),
    ]);
    // Behind the global gate like every assistant read.
    state.limits = { ...state.limits, enabled: false };
    expect((await get("/draft-projects")).status).toBe(503);
  });

  it("saves the project chosen for a draft only when the caller can see it", async () => {
    state.members[PROJECT_HMEM] = [QA, OTHER];
    const { draftId } = await draftOf();
    const saved = await post("/save-draft", {
      draftId,
      content: JIRA_DRAFT,
      projectId: PROJECT_HMEM,
    });
    expect(saved.status).toBe(200);
    expect(store.drafts[0]?.projectId).toBe(PROJECT_HMEM);

    state.members[PROJECT_HMEM] = [OTHER];
    for (const projectId of [PROJECT_HMEM, UNKNOWN_ID]) {
      const res = await post("/save-draft", {
        draftId,
        content: { ...JIRA_DRAFT, summary: "Diubah" },
        projectId,
      });
      expect(res.status).toBe(404);
    }
    // Nothing of the refused saves was stored.
    expect(store.drafts[0]).toMatchObject({
      projectId: PROJECT_HMEM,
      content: JIRA_DRAFT,
    });
  });

  it("creates the issue in the project chosen for the draft", async () => {
    state.members[PROJECT_HMEM] = [QA, OTHER];
    const { draftId } = await draftOf();
    await post("/save-draft", {
      draftId,
      content: JIRA_DRAFT,
      projectId: PROJECT_HMEM,
    });
    const { requireProjectPermission } = await import("@/lib/authz");
    vi.mocked(requireProjectPermission).mockClear();
    expect((await post("/create-jira-issue", { draftId })).status).toBe(200);
    expect(requireProjectPermission).toHaveBeenCalledWith(
      { projectId: PROJECT_HMEM },
      { issue: ["write"] }
    );
    // The project just authorized: the create refuses a draft moved since.
    expect(drafting.create).toHaveBeenCalledWith(draftId, QA, PROJECT_HMEM);
  });

  it("keeps a draft in the project of a Jira issue it left unlinked", async () => {
    state.members[PROJECT_HMEM] = [QA, OTHER];
    const { draftId } = await draftOf();
    store.unlinked[draftId] = {
      jiraIssueId: "20001",
      jiraKey: "KST-901",
      projectId: PROJECT_KMEM,
    };
    const moved = await post("/save-draft", {
      draftId,
      content: JIRA_DRAFT,
      projectId: PROJECT_HMEM,
    });
    expect(moved.status).toBe(409);
    expect(await moved.json()).toMatchObject({
      code: "assistant.draft_project_locked",
    });
    expect(store.drafts[0]?.projectId).toBe(PROJECT_KMEM);
    // Its own project and a content-only edit still save.
    for (const extra of [{ projectId: PROJECT_KMEM }, {}]) {
      const res = await post("/save-draft", {
        draftId,
        content: { ...JIRA_DRAFT, summary: "Diubah" },
        ...extra,
      });
      expect(res.status).toBe(200);
    }
    // A record from before projects were stored holds the draft's project.
    store.unlinked[draftId] = {
      jiraIssueId: "20001",
      jiraKey: "KST-901",
      projectId: null,
    };
    expect(
      (
        await post("/save-draft", {
          draftId,
          content: JIRA_DRAFT,
          projectId: PROJECT_HMEM,
        })
      ).status
    ).toBe(409);
  });

  it("ignores a project sent with a BRD draft", async () => {
    const { draftId } = await draftOf("brd");
    const res = await post("/save-draft", {
      draftId,
      content: { title: "T2", sections: [] },
      // Not even visible: a BRD draft has no project to choose.
      projectId: PROJECT_HMEM,
    });
    expect(res.status).toBe(200);
    expect(store.drafts[0]).toMatchObject({
      projectId: PROJECT_KMEM,
      content: { title: "T2", sections: [] },
    });
  });

  it("has no generate-draft route", async () => {
    const id = await newConversation();
    expect(
      (await post("/generate-draft", { conversationId: id, kind: "jira" }))
        .status
    ).toBe(404);
  });

  it("another user's draft and conversation are 404 on every draft route", async () => {
    as(OTHER);
    const { draftId } = await draftOf();
    as(QA);
    expect(
      (await post("/save-draft", { draftId, content: JIRA_DRAFT })).status
    ).toBe(404);
    expect((await post("/create-jira-issue", { draftId })).status).toBe(404);
    expect(
      (await post("/create-jira-issue", { draftId: UNKNOWN_ID })).status
    ).toBe(404);
    expect(drafting.create).not.toHaveBeenCalled();
  });

  it("saves an edit validated against the draft's kind and limits", async () => {
    const { draftId } = await draftOf();
    const edited = { ...JIRA_DRAFT, summary: "Diubah" };
    expect(
      (await post("/save-draft", { draftId, content: edited })).status
    ).toBe(200);
    expect(store.drafts[0]?.content).toEqual(edited);

    for (const content of [
      { ...JIRA_DRAFT, summary: "x".repeat(256) },
      { ...JIRA_DRAFT, description: "x".repeat(32_001) },
      {
        ...JIRA_DRAFT,
        acceptanceCriteria: Array.from({ length: 21 }, () => "a"),
      },
      { title: "BRD shape", sections: [] },
    ]) {
      const res = await post("/save-draft", { draftId, content });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: "assistant.invalid_draft",
      });
    }
    expect(store.drafts[0]?.content).toEqual(edited);

    const brd = await draftOf("brd");
    const tooMany = {
      title: "T",
      sections: Array.from({ length: 31 }, () => ({ heading: "H", body: "b" })),
    };
    expect(
      (await post("/save-draft", { draftId: brd.draftId, content: tooMany }))
        .status
    ).toBe(400);
  });

  it("creates the Jira issue once; a second create or a later save is refused", async () => {
    const { conversationId, draftId } = await draftOf();
    const res = await post("/create-jira-issue", { draftId });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      issueId: "0197f3a0-1b2c-7def-8000-0000000011ee",
      jiraKey: "KST-901",
    });
    expect(drafting.create).toHaveBeenCalledWith(draftId, QA, PROJECT_KMEM);

    const again = await post("/create-jira-issue", { draftId });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({
      code: "assistant.draft_already_created",
    });
    const save = await post("/save-draft", { draftId, content: JIRA_DRAFT });
    expect(save.status).toBe(409);
    expect(drafting.create).toHaveBeenCalledTimes(1);

    const body = await (
      await get(`/get-conversation?conversationId=${conversationId}`)
    ).json();
    expect(body.drafts[0]).toMatchObject({ jiraKey: "KST-901" });
  });

  it("needs issue:write: a viewer cannot create the issue", async () => {
    const { draftId } = await draftOf();
    state.viewers = [QA];
    expect((await post("/create-jira-issue", { draftId })).status).toBe(403);
    expect(drafting.create).not.toHaveBeenCalled();
  });

  it("a draft without a project needs one before it becomes a Jira issue", async () => {
    const { draftId } = await draftOf();
    Object.assign(store.drafts[0] ?? {}, { projectId: null });
    const res = await post("/create-jira-issue", { draftId });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "assistant.draft_project_required",
    });
    expect(drafting.create).not.toHaveBeenCalled();
  });

  it("checks issue:write on the draft's project, not the conversation's", async () => {
    const { draftId } = await draftOf();
    Object.assign(store.drafts[0] ?? {}, { projectId: PROJECT_HMEM });
    expect((await post("/create-jira-issue", { draftId })).status).toBe(404);
    expect(drafting.create).not.toHaveBeenCalled();
  });

  it("a BRD draft cannot become a Jira issue", async () => {
    const { draftId } = await draftOf("brd");
    const res = await post("/create-jira-issue", { draftId });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "assistant.invalid_draft" });
  });

  it("words a disabled push, a moved draft and a Jira failure with stable codes", async () => {
    const { draftId } = await draftOf();
    drafting.create.mockRejectedValueOnce(
      new JiraCreateError("assistant.draft_changed")
    );
    const changed = await post("/create-jira-issue", { draftId });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({
      code: "assistant.draft_changed",
    });

    drafting.create.mockRejectedValueOnce(
      new JiraCreateError("assistant.jira_push_disabled")
    );
    const disabled = await post("/create-jira-issue", { draftId });
    expect(disabled.status).toBe(409);
    expect(await disabled.json()).toMatchObject({
      code: "assistant.jira_push_disabled",
    });

    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    drafting.create.mockRejectedValueOnce(
      new Error("Jira request failed (400)")
    );
    const failed = await post("/create-jira-issue", { draftId });
    expect(failed.status).toBe(502);
    const body = await failed.json();
    expect(body).toMatchObject({ code: "assistant.jira_create_failed" });
    expect(JSON.stringify(body)).not.toContain("400");
    log.mockRestore();
  });
});

describe("an impersonated session", () => {
  afterEach(() => {
    state.impersonatedBy = null;
  });

  it.each([
    "/send-message",
    "/retry-answer",
    "/edit-last-question",
    "/rate-answer",
  ])("refuses POST %s with agentImpersonation", async (path) => {
    as(QA);
    state.impersonatedBy = ADMIN;
    const res = await post(path, {
      conversationId: UNKNOWN_ID,
      content: "hi",
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "agentImpersonation" });
  });

  it("refuses the MCP consent page's data", async () => {
    as(QA);
    state.impersonatedBy = ADMIN;
    const res = await app.request("/api/oauth/consent-info?client_id=x");
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "agentImpersonation" });
  });

  it("does not refuse the person's own session", async () => {
    as(QA);
    const res = await post("/send-message", {
      conversationId: UNKNOWN_ID,
      content: "hi",
    });
    expect(await res.json()).not.toMatchObject({ code: "agentImpersonation" });
  });
});
