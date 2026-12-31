// @vitest-environment happy-dom
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationsLive } from "@/components/notifications-live";
import type { ChatEvent, ChatMessage } from "@/lib/chat/types";
import { chatConversationsQuery } from "@/web/api/chat";
import {
  deleteChatMessage,
  editChatMessage,
  markChatRead,
} from "@/web/components/chat/chat-actions";
import { applyChatEvent, catchUpChat } from "@/web/components/chat/chat-live";
import {
  type ChatThreadWindow,
  type ChatWindow,
  useChatMessages,
  useChatThread,
} from "@/web/components/chat/use-chat-window";
import { useSendMessage } from "@/web/components/chat/use-send-message";
import { queryClient as client, ME_QUERY_KEY } from "@/web/query-client";

// The whole client over a small server behind fetch, on the app's own query
// client: that is the one the API client refetches through.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const uuid = (n: number) =>
  `01900000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const ACME = uuid(0xa1);
const BETA = uuid(0xb1);

type Request = {
  path: string;
  query: URLSearchParams;
  json: { [key in "id" | "conversationId" | "nonce" | "body"]: string } & {
    rootId?: string;
  };
};
type Answer = { status: number; body: unknown };

let stored: ChatMessage[];
// Never starts over: the client remembers which ids are deleted.
let nextId = 0x1000;
let nextUser = 1;
let requests: Request[];
/** Runs before the server handles a request; may hold or fail it. */
let onRequest: (request: Request) => Promise<unknown> | undefined;
/** Runs after it was handled, before the answer goes out. */
let onAnswer: (request: Request) => Promise<unknown> | undefined;
let closed: Set<string>;

function store(over: Partial<ChatMessage> = {}): ChatMessage {
  const id = uuid(nextId++);
  const message: ChatMessage = {
    id,
    conversationId: ACME,
    rootId: null,
    nonce: null,
    author: null,
    body: `text ${id.slice(-3)}`,
    createdAt: "2027-01-01T00:00:00.000Z",
    editedAt: null,
    deleted: false,
    reactions: [],
    replies: null,
    following: false,
    ...over,
  };
  stored.push(message);
  const root = stored.find((m) => m.id === message.rootId);
  if (root) {
    change(root.id, {
      replies: {
        count: (root.replies?.count ?? 0) + 1,
        lastAt: message.createdAt,
        authors: [],
      },
    });
  }
  return message;
}

function change(id: string, over: Partial<ChatMessage>) {
  stored = stored.map((m) => (m.id === id ? { ...m, ...over } : m));
}

function remove(id: string) {
  stored = stored.filter((m) => m.id !== id);
}

function pageOf(all: ChatMessage[], query: URLSearchParams) {
  const limit = Number(query.get("limit"));
  const before = query.get("before");
  const after = query.get("after");
  const around = query.get("around");
  let start = Math.max(0, all.length - limit);
  let end = all.length;
  if (before) {
    end = all.filter((m) => m.id < before).length;
    start = Math.max(0, end - limit);
  } else if (after) {
    start = all.filter((m) => m.id <= after).length;
    end = Math.min(all.length, start + limit);
  } else if (around) {
    const at = all.filter((m) => m.id <= around).length;
    start = Math.max(0, at - limit / 2);
    end = Math.min(all.length, start + limit);
  }
  return {
    messages: all.slice(start, end),
    hasOlder: start > 0,
    hasNewer: end < all.length,
  };
}

const notFound: Answer = { status: 404, body: { error: "Not found" } };

function handle({ path, query, json }: Request): Answer {
  const ok = (body: unknown): Answer => ({ status: 200, body });
  switch (path) {
    case "list-conversations":
      return ok([]);
    case "list-threads":
      return ok({ threads: [], next: null });
    case "get-messages": {
      const id = query.get("conversationId") ?? "";
      if (closed.has(id)) return notFound;
      return ok(
        pageOf(
          stored.filter((m) => m.conversationId === id && !m.rootId),
          query
        )
      );
    }
    case "get-thread": {
      const root = stored.find((m) => m.id === query.get("rootId"));
      if (!root) return notFound;
      return ok({
        ...pageOf(
          stored.filter((m) => m.rootId === root.id),
          query
        ),
        root,
        lastReadId: null,
      });
    }
    case "get-message": {
      const message = stored.find((m) => m.id === query.get("id"));
      return message && !closed.has(message.conversationId)
        ? ok(message)
        : notFound;
    }
    case "send-message": {
      if (closed.has(json.conversationId)) return notFound;
      return ok(
        stored.find((m) => m.nonce === json.nonce) ??
          store({ ...json, rootId: json.rootId ?? null })
      );
    }
    case "edit-message":
      change(json.id, { body: json.body, editedAt: "2027-01-01T01:00:00Z" });
      return ok(stored.find((m) => m.id === json.id));
    case "delete-message": {
      remove(json.id);
      return ok({ removed: true });
    }
    default:
      return ok({ success: true });
  }
}

const reads = (path: string) => requests.filter((r) => r.path === path);

function event(over: Partial<ChatEvent> & { messageId: string }): ChatEvent {
  return {
    conversationId: ACME,
    rootId: null,
    change: "message",
    affectsUnread: false,
    ...over,
  };
}

/** A promise to hold a request with, and what lets it go. */
function gate() {
  let open = () => {};
  const held = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { held, open };
}

let root: ReturnType<typeof createRoot>;
let channel: ChatWindow;
let thread: ChatThreadWindow;
let outbox: ReturnType<typeof useSendMessage>;
/** Every render's messages and pending bodies, to catch a flicker. */
let renders: string[][];

function Channel({ id, around }: { id: string; around?: string }) {
  channel = useChatMessages(id, around);
  outbox = useSendMessage(id);
  renders.push([
    ...channel.messages.map((m) => m.body ?? ""),
    ...outbox.pending.map((m) => m.body),
  ]);
  return null;
}

function Thread({ id }: { id: string }) {
  thread = useChatThread(id);
  outbox = useSendMessage(ACME, id);
  return null;
}

function List() {
  useQuery(chatConversationsQuery());
  return null;
}

const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

async function show(node: React.ReactNode) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>{node}</QueryClientProvider>
    );
  });
  await tick(10);
}

async function apply(change: ChatEvent) {
  await act(async () => {
    void applyChatEvent(client, change);
    await vi.advanceTimersByTimeAsync(10);
  });
}

const texts = () => channel.messages.map((m) => m.body);
const ids = () => channel.messages.map((m) => m.id);
const storedIds = () => stored.filter((m) => !m.rootId).map((m) => m.id);

beforeEach(() => {
  vi.useFakeTimers();
  // The longest wait of the spread.
  vi.spyOn(Math, "random").mockReturnValue(1);
  stored = [];
  requests = [];
  renders = [];
  closed = new Set();
  onRequest = () => undefined;
  onAnswer = () => undefined;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://localhost");
    const request: Request = {
      path: url.pathname.replace("/api/chat/", ""),
      query: url.searchParams,
      json: init?.body ? JSON.parse(String(init.body)) : {},
    };
    requests.push(request);
    await onRequest(request);
    const { status, body } = handle(request);
    const answer = JSON.stringify(body);
    await onAnswer(request);
    return new Response(answer, {
      status,
      headers: { "Content-Type": "application/json" },
    });
  });
  client.clear();
  client.setQueryData(ME_QUERY_KEY, { user: { id: `user-${nextUser++}` } });
  root = createRoot(document.createElement("div"));
});

afterEach(async () => {
  await act(async () => root.unmount());
  await vi.runAllTimersAsync();
  client.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("live events", () => {
  it("replaces a message that is there", async () => {
    const message = store();
    store();
    await show(<Channel id={ACME} />);
    change(message.id, { body: "edited" });
    await apply(event({ messageId: message.id }));
    expect(texts()).toEqual(["edited", stored[1]?.body]);
  });

  it("appends a new message, and puts one that comes late in its place", async () => {
    store();
    await show(<Channel id={ACME} />);
    const first = store();
    const second = store();
    await apply(event({ messageId: second.id }));
    await apply(event({ messageId: first.id }));
    expect(ids()).toEqual(storedIds());
  });

  it("takes a removed message out", async () => {
    const message = store();
    store();
    await show(<Channel id={ACME} />);
    remove(message.id);
    await apply(event({ messageId: message.id, change: "removed" }));
    expect(ids()).toEqual(storedIds());
    expect(reads("get-message")).toHaveLength(0);
  });

  it("does not make a gap while newer pages are not loaded", async () => {
    for (let i = 0; i < 120; i++) store();
    await show(<Channel id={ACME} around={stored[20]?.id} />);
    expect(channel.hasNewer).toBe(true);
    const loaded = ids();
    await apply(event({ messageId: store().id }));
    expect(ids()).toEqual(loaded);
    expect(reads("get-message")).toHaveLength(0);
    // Paged to the end, it is there, once.
    while (channel.hasNewer) {
      await act(async () => {
        void channel.loadNewer();
        await vi.advanceTimersByTimeAsync(10);
      });
    }
    expect(ids()).toEqual(storedIds());
  });

  it("asks for nothing when the conversation is not loaded", async () => {
    await show(<Channel id={BETA} />);
    requests = [];
    await apply(event({ messageId: store().id }));
    await tick(5000);
    expect(requests).toEqual([]);
  });

  it("reads a conversation again when it is opened after a change", async () => {
    store();
    await show(<Channel id={ACME} />);
    await show(<Channel id={BETA} />);
    requests = [];
    await apply(event({ messageId: store().id }));
    expect(requests).toEqual([]);
    await show(<Channel id={ACME} />);
    expect(ids()).toEqual(storedIds());
  });

  it("drops a message that answers 404", async () => {
    const message = store();
    store();
    await show(<Channel id={ACME} />);
    remove(message.id);
    await apply(event({ messageId: message.id }));
    expect(ids()).toEqual(storedIds());
    expect(channel.notFound).toBe(false);
  });

  it("says not found when the conversation answers 404", async () => {
    const message = store();
    await show(<Channel id={ACME} />);
    closed.add(ACME);
    await apply(event({ messageId: message.id }));
    expect(channel.notFound).toBe(true);
  });

  it("never lets a slower, older answer overwrite a newer one", async () => {
    const message = store();
    await show(<Channel id={ACME} />);
    const slow = gate();
    onAnswer = ({ path }) => {
      if (path !== "get-message") return;
      onAnswer = () => undefined;
      return slow.held;
    };
    change(message.id, { body: "first edit" });
    await apply(event({ messageId: message.id }));
    change(message.id, { body: "second edit" });
    await apply(event({ messageId: message.id }));
    slow.open();
    await tick(10);
    expect(texts()).toEqual(["second edit"]);
  });

  it("does not let an answer from before a refetch overwrite it", async () => {
    const message = store();
    await show(<Channel id={ACME} />);
    const slow = gate();
    onAnswer = ({ path }) => {
      if (path !== "get-message") return;
      onAnswer = () => undefined;
      return slow.held;
    };
    change(message.id, { body: "first edit" });
    await apply(event({ messageId: message.id }));
    // Its event was lost with the stream; the reconnect brought it.
    change(message.id, { body: "second edit" });
    await act(() => catchUpChat(client));
    slow.open();
    await tick(10);
    expect(texts()).toEqual(["second edit"]);
  });

  it("keeps what changed while an older page was loading", async () => {
    for (let i = 0; i < 80; i++) store();
    await show(<Channel id={ACME} />);
    const slow = gate();
    onAnswer = ({ path }) => (path === "get-messages" ? slow.held : undefined);
    await act(async () => void channel.loadOlder());
    const edited = stored[60]?.id ?? "";
    const removed = stored[70]?.id ?? "";
    change(edited, { body: "edited" });
    remove(removed);
    const added = store();
    await apply(event({ messageId: edited }));
    await apply(event({ messageId: removed, change: "removed" }));
    await apply(event({ messageId: added.id }));
    slow.open();
    await tick(20);
    expect(ids()).toEqual(storedIds());
    expect(texts()).toContain("edited");
  });

  it("keeps what changed while the pages were being read again", async () => {
    const message = store();
    await show(<Channel id={ACME} />);
    const slow = gate();
    onAnswer = ({ path }) => (path === "get-messages" ? slow.held : undefined);
    await act(async () => void catchUpChat(client));
    change(message.id, { body: "edited" });
    await apply(event({ messageId: message.id }));
    await apply(event({ messageId: store().id }));
    slow.open();
    await tick(20);
    expect(texts()).toEqual(stored.map((m) => m.body));
  });

  it("updates the open thread and its root in the channel", async () => {
    const first = store();
    await show(
      <>
        <Channel id={ACME} />
        <Thread id={first.id} />
      </>
    );
    const reply = store({ rootId: first.id });
    await apply(event({ messageId: reply.id, rootId: first.id }));
    expect(thread.messages.map((m) => m.id)).toEqual([reply.id]);
    expect(thread.root?.replies?.count).toBe(1);
    expect(channel.messages[0]?.replies?.count).toBe(1);
    expect(channel.messages).toHaveLength(1);
  });

  it("says not found in the thread of a removed message", async () => {
    const first = store();
    await show(<Thread id={first.id} />);
    remove(first.id);
    await apply(event({ messageId: first.id, change: "removed" }));
    expect(thread.notFound).toBe(true);
  });
});

describe("the conversation list", () => {
  it("is left alone when nothing unread can have changed", async () => {
    await show(<List />);
    requests = [];
    await apply(event({ messageId: store().id }));
    await tick(5000);
    expect(requests).toEqual([]);
  });

  it("is read spread out, no more than every two seconds, and once after the last event", async () => {
    await show(<List />);
    requests = [];
    const times: number[] = [];
    onRequest = ({ path }) => {
      if (path === "list-conversations") times.push(Date.now());
      return undefined;
    };
    const start = Date.now();
    for (let i = 0; i < 50; i++) {
      await apply(event({ messageId: store().id, affectsUnread: true }));
      await tick(90);
    }
    const lastEvent = Date.now();
    await tick(10_000);
    expect((times[0] ?? 0) - start).toBeGreaterThanOrEqual(1700);
    for (let i = 1; i < times.length; i++) {
      expect((times[i] ?? 0) - (times[i - 1] ?? 0)).toBeGreaterThanOrEqual(
        2000
      );
    }
    expect(times.length).toBeLessThanOrEqual(4);
    expect(times.at(-1)).toBeGreaterThan(lastEvent);
  });

  it("follows the user's own reading sooner", async () => {
    await show(<List />);
    requests = [];
    await act(() => markChatRead(client, ACME, uuid(1)));
    await apply({
      ...event({ messageId: "" }),
      messageId: null,
      change: "read",
      affectsUnread: true,
    });
    await tick(300);
    expect(reads("list-conversations")).toHaveLength(1);
  });
});

describe("sending", () => {
  const send = (body: string) => act(async () => outbox.send(body));

  it.each(["answer", "event"])(
    "shows one message, the %s first, without a moment of none or two",
    async (first) => {
      await show(<Channel id={ACME} />);
      const slow = gate();
      onAnswer = ({ path }) =>
        path === "send-message" ? slow.held : undefined;
      await send("hello");
      expect(outbox.pending).toMatchObject([
        { body: "hello", state: "sending" },
      ]);
      if (first === "answer") {
        slow.open();
        await tick(10);
        expect(texts()).toEqual(["hello"]);
      }
      await apply(event({ messageId: stored[0]?.id ?? "" }));
      expect(texts()).toEqual(["hello"]);
      expect(outbox.pending).toEqual([]);
      slow.open();
      await tick(10);
      expect(texts()).toEqual(["hello"]);
      const from = renders.findIndex((r) => r.includes("hello"));
      for (const render of renders.slice(from)) {
        expect(render).toEqual(["hello"]);
      }
    }
  );

  it("refetches nothing outside chat", async () => {
    const other = vi.fn(async () => "x");
    client.setQueryData(["projects", "listProjects"], "x");
    const off = client.getQueryCache().subscribe(({ query, type }) => {
      if (type === "updated" && query.queryKey[0] !== "chat") other();
    });
    await show(<Channel id={ACME} />);
    await send("hello");
    await tick(5000);
    off();
    expect(other).not.toHaveBeenCalled();
    expect(
      client.getQueryState(["projects", "listProjects"])?.isInvalidated
    ).toBe(false);
    expect(reads("get-messages")).toHaveLength(1);
  });

  it("fails when the network drops, and a retry sends the same nonce", async () => {
    await show(<Channel id={ACME} />);
    // Stored, but the answer never arrives.
    onAnswer = ({ path }) =>
      path === "send-message"
        ? Promise.reject(new TypeError("Failed to fetch"))
        : undefined;
    await send("hello");
    await tick(10);
    expect(outbox.pending).toMatchObject([
      { state: "failed", failure: { canRetry: true, message: null } },
    ]);
    onAnswer = () => undefined;
    await act(async () => outbox.retry(outbox.pending[0]?.nonce ?? ""));
    await tick(10);
    const [one, two] = reads("send-message");
    expect(two?.json.nonce).toBe(one?.json.nonce);
    expect(texts()).toEqual(["hello"]);
    expect(outbox.pending).toEqual([]);
  });

  it("drops a failed one that turns out to be stored", async () => {
    await show(<Channel id={ACME} />);
    onAnswer = ({ path }) =>
      path === "send-message" ? Promise.reject(new TypeError("x")) : undefined;
    await send("hello");
    await tick(10);
    expect(outbox.pending).toHaveLength(1);
    await act(() => catchUpChat(client));
    await tick(10);
    expect(texts()).toEqual(["hello"]);
    expect(outbox.pending).toEqual([]);
  });

  it.each([
    [429, "chatRateLimited", true],
    [503, undefined, true],
    [400, "chatMessageTooLong", false],
    [409, "chatRootDeleted", false],
  ])(
    "tells whether a retry makes sense: %i",
    async (status, code, canRetry) => {
      await show(<Channel id={ACME} />);
      const real = globalThis.fetch;
      vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
        input.includes("send-message")
          ? Response.json({ error: "Words", code }, { status })
          : real(input, init)
      );
      await send("hello");
      await tick(10);
      expect(outbox.pending[0]?.failure).toEqual({
        canRetry,
        code: code ?? null,
        message: "Words",
      });
      await act(async () => outbox.discard(outbox.pending[0]?.nonce ?? ""));
      expect(outbox.pending).toEqual([]);
    }
  );

  it("keeps the order, and its place while another conversation is open", async () => {
    await show(<Channel id={ACME} />);
    const slow = gate();
    onRequest = ({ path, json }) =>
      path === "send-message" && json.body === "one" ? slow.held : undefined;
    await send("one");
    await send("two");
    await show(<Channel id={BETA} />);
    expect(outbox.pending).toEqual([]);
    await show(<Channel id={ACME} />);
    expect(outbox.pending.map((m) => m.body)).toEqual(["one", "two"]);
    slow.open();
    await tick(20);
    expect(stored.map((m) => m.body)).toEqual(["one", "two"]);
    expect(texts()).toEqual(["one", "two"]);
    expect(outbox.pending).toEqual([]);
  });

  it("never sends for somebody who signed out", async () => {
    await show(<Channel id={ACME} />);
    const slow = gate();
    onRequest = ({ path }) => (path === "send-message" ? slow.held : undefined);
    await send("one");
    await send("two");
    client.setQueryData(ME_QUERY_KEY, { user: { id: "somebody else" } });
    slow.open();
    await tick(20);
    expect(reads("send-message")).toHaveLength(1);
  });

  it("shows a reply in its thread and counts it on the root", async () => {
    const first = store();
    await show(<Thread id={first.id} />);
    await send("reply");
    await tick(10);
    expect(thread.messages.map((m) => m.body)).toEqual(["reply"]);
    expect(thread.root?.replies?.count).toBe(1);
    expect(reads("send-message")[0]?.json.rootId).toBe(first.id);
  });

  it("finds out that the conversation is closed", async () => {
    await show(<Channel id={ACME} />);
    closed.add(ACME);
    await send("hello");
    await tick(10);
    expect(outbox.pending[0]?.failure?.canRetry).toBe(false);
    expect(channel.notFound).toBe(true);
  });
});

describe("the user's own changes", () => {
  it("show without a live event", async () => {
    const message = store();
    const other = store();
    await show(<Channel id={ACME} />);
    await act(async () => {
      void editChatMessage(client, message, "edited");
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(texts()).toEqual(["edited", other.body]);
    await act(async () => {
      void deleteChatMessage(client, message);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(ids()).toEqual([other.id]);
  });
});

describe("catching up", () => {
  const catchUp = () =>
    act(async () => {
      void catchUpChat(client);
      await vi.advanceTimersByTimeAsync(20);
    });

  it("shows what was edited, deleted and added meanwhile", async () => {
    for (let i = 0; i < 80; i++) store();
    await show(<Channel id={ACME} />);
    await act(async () => {
      void channel.loadOlder();
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(ids()).toEqual(storedIds());
    change(stored[5]?.id ?? "", { body: "edited" });
    remove(stored[79]?.id ?? "");
    remove(stored[30]?.id ?? "");
    remove(stored[0]?.id ?? "");
    for (let i = 0; i < 10; i++) store();
    await catchUp();
    expect(texts()).toEqual(stored.map((m) => m.body));
    expect(channel.hasNewer).toBe(false);
  });

  it("keeps the messages on screen, without a gap, after a long absence", async () => {
    for (let i = 0; i < 60; i++) store();
    await show(<Channel id={ACME} />);
    const loaded = ids();
    for (let i = 0; i < 300; i++) store();
    await catchUp();
    const now = ids();
    expect(now.slice(0, loaded.length)).toEqual(loaded);
    expect(channel.hasNewer).toBe(true);
    const from = storedIds().indexOf(now[0] ?? "");
    expect(now).toEqual(storedIds().slice(from, from + now.length));
  });

  it("keeps the live messages of a window that grew past its first size", async () => {
    for (let i = 0; i < 60; i++) store();
    await show(<Channel id={ACME} />);
    for (let i = 0; i < 70; i++) await apply(event({ messageId: store().id }));
    const loaded = ids();
    expect(loaded).toHaveLength(120);
    await catchUp();
    expect(ids()).toEqual(loaded);
    expect(channel.hasNewer).toBe(false);
  });

  it("does not grow a window in the middle of the conversation", async () => {
    for (let i = 0; i < 200; i++) store();
    await show(<Channel id={ACME} around={stored[100]?.id} />);
    const loaded = ids();
    await catchUp();
    await catchUp();
    expect(ids()).toEqual(loaded);
    expect(channel.hasNewer).toBe(true);
    expect(channel.hasOlder).toBe(true);
  });

  it("survives every loaded message being deleted", async () => {
    store();
    store();
    await show(<Channel id={ACME} />);
    stored = [];
    const next = store();
    await catchUp();
    expect(ids()).toEqual([next.id]);
  });

  it("is not lost when an older page is asked for at the same time", async () => {
    for (let i = 0; i < 80; i++) store();
    await show(<Channel id={ACME} />);
    change(stored[70]?.id ?? "", { body: "edited" });
    await act(async () => {
      void catchUpChat(client);
      void channel.loadOlder();
      void channel.loadOlder();
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(texts()).toEqual(stored.map((m) => m.body));
    expect(requests.filter(({ query }) => query.has("before"))).toHaveLength(1);
  });
});

describe("the stream", () => {
  class FakeEventSource {
    static CLOSED = 2;
    static all: FakeEventSource[] = [];
    readyState = 1;
    handlers = new Map<string, (message: { data: string }) => void>();
    constructor() {
      FakeEventSource.all.push(this);
    }
    addEventListener(type: string, cb: (message: { data: string }) => void) {
      this.handlers.set(type, cb);
    }
    close() {}
    emit(type: string, data = "") {
      return act(async () => {
        this.handlers.get(type)?.({ data });
        await vi.advanceTimersByTimeAsync(20);
      });
    }
  }

  beforeEach(() => {
    FakeEventSource.all = [];
    vi.stubGlobal("EventSource", FakeEventSource);
  });

  const mount = () =>
    show(
      <>
        <NotificationsLive />
        <Channel id={ACME} />
      </>
    );

  it("applies chat events, and ignores a frame it cannot read", async () => {
    await mount();
    const [es] = FakeEventSource.all;
    await es?.emit("open");
    await es?.emit("chat", "{");
    await es?.emit("chat", JSON.stringify(event({ messageId: store().id })));
    expect(ids()).toEqual(storedIds());
    expect(FakeEventSource.all).toHaveLength(1);
  });

  it("catches up on a reconnect and when the tab becomes visible", async () => {
    const message = store();
    const deleted = store();
    await mount();
    const [es] = FakeEventSource.all;
    await es?.emit("open");
    expect(reads("get-messages")).toHaveLength(1);
    change(message.id, { body: "edited" });
    remove(deleted.id);
    await es?.emit("open");
    expect(texts()).toEqual(["edited"]);
    change(message.id, { body: "again" });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(texts()).toEqual(["again"]);
  });

  it("opens a new stream after the browser gave up on it", async () => {
    await mount();
    const [es] = FakeEventSource.all;
    await es?.emit("error");
    await tick(60_000);
    expect(FakeEventSource.all).toHaveLength(1);
    if (es) es.readyState = FakeEventSource.CLOSED;
    await es?.emit("error");
    await tick(20_000);
    expect(FakeEventSource.all).toHaveLength(2);
    await FakeEventSource.all[1]?.emit("open");
    expect(reads("get-messages")).toHaveLength(2);
  });
});
