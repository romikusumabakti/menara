// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/react-query";
import type { Editor } from "@tiptap/react";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatConversationSummary,
  ChatMessage,
  ChatPerson,
} from "@/lib/chat/types";
import { ChatComposer } from "@/web/components/chat/chat-composer";
import { forgetChatDrafts } from "@/web/components/chat/chat-drafts";
import { applyChatEvent } from "@/web/components/chat/chat-live";
import { ChatPage } from "@/web/components/chat/chat-page";
import { queryClient as client, ME_QUERY_KEY } from "@/web/query-client";
import messages from "../messages/en.json";

// The page over a small server behind fetch and a simple layout: every row is
// 100px high in a viewport of 500px. What a real browser does with it is
// checked there.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/i18n/navigation", () => ({
  usePathname: () => "/chat",
  useRouter: () => ({ push: () => {}, back: () => {} }),
  Link: ({ href, ...rest }: React.ComponentProps<"a">) => (
    <a href={href} {...rest} />
  ),
}));

const uuid = (n: number) =>
  `01900000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const GENERAL = uuid(0xa1);
const ACME = uuid(0xb1);
const ROW = 100;
const VIEWPORT = 500;

const person = (id: string, name: string): ChatPerson => ({
  id,
  name,
  image: null,
  status: null,
});
const ALICE = person("alice", "Alice Example");
const BOB = person("bob", "Bob Example");

// Never starts over: the client remembers what it has seen.
let nextId = 0x1000;
let nextUser = 1;
let me: ChatPerson;
let stored: ChatMessage[];
let conversations: ChatConversationSummary[];
let closed: boolean;
let requests: { path: string; json: Record<string, string> }[];
/** The answer to a send, when it is not to work. */
let refuse: (() => Response) | null;

const NOON = Date.parse("2027-01-04T12:00:00.000Z");

function store(over: Partial<ChatMessage> & { minute?: number } = {}) {
  const { minute = stored.length, ...rest } = over;
  const id = uuid(nextId++);
  const message: ChatMessage = {
    id,
    conversationId: GENERAL,
    rootId: null,
    nonce: null,
    author: ALICE,
    body: `text ${id.slice(-4)}`,
    createdAt: new Date(NOON + minute * 60_000).toISOString(),
    editedAt: null,
    deleted: false,
    reactions: [],
    replies: null,
    following: false,
    ...rest,
  };
  stored.push(message);
  return message;
}

const conversation = (
  over: Partial<ChatConversationSummary> = {}
): ChatConversationSummary => ({
  id: GENERAL,
  kind: "general",
  project: null,
  muted: false,
  unread: false,
  count: 0,
  lastReadId: null,
  lastMessageAt: null,
  ...over,
});
const acme = (over: Partial<ChatConversationSummary> = {}) =>
  conversation({
    id: ACME,
    kind: "project",
    project: { id: "p1", key: "ACME", name: "ACME Portal" },
    ...over,
  });

function pageOf(all: ChatMessage[], query: URLSearchParams) {
  const limit = Number(query.get("limit"));
  const [before, after, around] = ["before", "after", "around"].map((k) =>
    query.get(k)
  );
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

function answer(path: string, query: URLSearchParams, json: unknown): unknown {
  switch (path) {
    case "/api/me":
      return client.getQueryData(ME_QUERY_KEY);
    case "list-conversations":
      return conversations;
    case "list-people":
      return [ALICE, BOB];
    case "get-messages":
      return closed
        ? null
        : pageOf(
            stored.filter(
              (m) => m.conversationId === query.get("conversationId")
            ),
            query
          );
    case "get-message":
      return stored.find((m) => m.id === query.get("id")) ?? null;
    case "send-message": {
      const sent = json as Pick<
        ChatMessage,
        "conversationId" | "body" | "nonce"
      >;
      return store({ ...sent, author: me });
    }
    default:
      return { success: true };
  }
}

const sends = () => requests.filter((r) => r.path === "send-message");
const marks = () =>
  requests.filter((r) => r.path === "mark-read").map((r) => r.json.messageId);

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let visibility: DocumentVisibilityState;

const tick = (ms = 10) => act(() => vi.advanceTimersByTimeAsync(ms));

async function show(node: React.ReactNode) {
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <QueryClientProvider client={client}>
          <React.Suspense>{node}</React.Suspense>
        </QueryClientProvider>
      </IntlProvider>
    );
  });
  await tick();
  await tick();
}
const open = (conversationId: string | null = GENERAL, messageId?: string) =>
  show(
    <ChatPage conversationId={conversationId} messageId={messageId ?? null} />
  );

function signIn({ orgRole = "engineer", impersonated = false } = {}) {
  client.setQueryData(ME_QUERY_KEY, {
    user: { ...me, email: "me@example.com" },
    session: { impersonated },
    orgRole,
  });
}

const byRole = (role: string) => [
  ...container.querySelectorAll<HTMLElement>(`[role="${role}"]`),
];
const region = () => byRole("region")[0] as HTMLElement;
const rows = () => [
  ...container.querySelectorAll<HTMLElement>("[data-message-id]"),
];
const rowOf = (id: string) => rows().find((r) => r.dataset.messageId === id);
const button = (name: string) =>
  [...container.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === name
  );
const click = (element?: Element) =>
  act(async () => {
    element?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(10);
  });
const box = () =>
  container.querySelector(".ProseMirror") as HTMLElement & { editor: Editor };

async function type(text: string) {
  await act(async () => {
    const { state, view } = box().editor;
    view.dispatch(state.tr.insertText(text));
  });
}
async function enter() {
  await act(async () => {
    box().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      })
    );
    await vi.advanceTimersByTimeAsync(10);
  });
}
async function scrollTo(top: number) {
  await act(async () => {
    region().scrollTop = top;
    region().dispatchEvent(new Event("scroll"));
    await vi.advanceTimersByTimeAsync(10);
  });
}
/** A message of somebody else comes in over the live stream. */
async function arrive(over: Partial<ChatMessage> = {}) {
  const message = store({ author: BOB, ...over });
  await act(async () => {
    void applyChatEvent(client, {
      conversationId: message.conversationId,
      messageId: message.id,
      rootId: null,
      change: "message",
      affectsUnread: true,
    });
    await vi.advanceTimersByTimeAsync(10);
  });
  return message;
}
async function setVisibility(state: DocumentVisibilityState) {
  visibility = state;
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(10);
  });
}

/** Rows below each other in the scrolled list. */
function layOut() {
  const isRegion = (e: Element) => e.getAttribute("role") === "region";
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(
    VIEWPORT
  );
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.querySelectorAll("ol > li").length * ROW;
    }
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const list = this.closest<HTMLElement>('[role="region"]');
      if (!list || isRegion(this)) return new DOMRect(0, 0, 800, VIEWPORT);
      const all = [...list.querySelectorAll("ol > li")];
      const index = all.indexOf(this.closest("ol > li") as Element);
      return new DOMRect(0, index * ROW - list.scrollTop, 800, ROW);
    }
  );
  // The browser keeps the position within the content.
  const { get, set } = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "scrollTop"
  ) as Required<PropertyDescriptor>;
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(
    function (this: HTMLElement) {
      return get.call(this);
    }
  );
  vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation(
    function (this: HTMLElement, top: number) {
      const last = Math.max(0, this.scrollHeight - this.clientHeight);
      set.call(this, Math.min(Math.max(0, top), last));
    }
  );
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOON + 60 * 60_000 });
  localStorage.clear();
  forgetChatDrafts();
  stored = [];
  requests = [];
  closed = false;
  refuse = null;
  visibility = "visible";
  me = person(`user-${nextUser++}`, "Mia Example");
  conversations = [conversation(), acme()];
  // Class getters: a spy on an instance would miss the list.
  for (const name of ["scrollTop"] as const) {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      ...(Object.getOwnPropertyDescriptor(Element.prototype, name) ?? {}),
    });
  }
  for (const name of ["clientHeight", "scrollHeight"] as const) {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get: () => 0,
    });
  }
  layOut();
  vi.spyOn(document, "visibilityState", "get").mockImplementation(
    () => visibility
  );
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://localhost");
    const path = url.pathname.replace("/api/chat/", "");
    const json = init?.body ? JSON.parse(String(init.body)) : {};
    requests.push({ path, json });
    if (path === "send-message" && refuse) return refuse();
    const body = answer(path, url.searchParams, json);
    return new Response(JSON.stringify(body ?? { error: "Not found" }), {
      status: body === null ? 404 : 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  client.clear();
  signIn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  await vi.runAllTimersAsync();
  container.remove();
  client.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("conversation list", () => {
  const names = () =>
    [...container.querySelectorAll("nav li bdi")].map((e) => e.textContent);

  it("puts the unread ones first and marks them", async () => {
    conversations = [
      conversation(),
      acme({ unread: true, count: 100 }),
      acme({
        id: uuid(0xb2),
        project: { id: "p2", key: "BETA", name: "BETA Desk" },
      }),
    ];
    await open(null);
    expect(names()).toEqual(["ACME Portal", "General", "BETA Desk"]);
    const row = container.querySelector("nav li")?.textContent;
    expect(row).toContain("Unread");
    expect(row).toContain("99+");
  });

  it("does not move the open one when it is read", async () => {
    conversations = [conversation(), acme({ unread: true })];
    await open(ACME);
    expect(names()).toEqual(["ACME Portal", "General"]);
    conversations = [conversation(), acme()];
    await act(async () => {
      void client.refetchQueries();
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(container.querySelector("nav")?.textContent).not.toContain("Unread");
    expect(names()).toEqual(["ACME Portal", "General"]);
    await open();
    expect(names()).toEqual(["General", "ACME Portal"]);
  });

  it("asks to choose one while none is open", async () => {
    await open(null);
    expect(container.textContent).toContain(messages.chat.chooseConversation);
    expect(box()).toBeNull();
  });
});

describe("messages", () => {
  it("groups by day, and by author within 5 minutes", async () => {
    const [first, close, later, other, nextDay] = [
      store({ minute: 0 }),
      store({ minute: 4 }),
      store({ minute: 10 }),
      store({ minute: 11, author: BOB }),
      store({ minute: 24 * 60, author: BOB }),
    ] as ChatMessage[];
    vi.setSystemTime(NOON + 25 * 60 * 60_000);
    await open();
    const shown = (message?: ChatMessage) => {
      const row = rowOf(message?.id ?? "");
      return {
        author: Boolean(row?.querySelector(".items-baseline")),
        day: row?.querySelector("li > div > time")?.textContent,
      };
    };
    expect(shown(first)).toEqual({ author: true, day: "Yesterday" });
    expect(shown(close)).toEqual({ author: false, day: undefined });
    expect(shown(later)).toEqual({ author: true, day: undefined });
    expect(shown(other)).toEqual({ author: true, day: undefined });
    expect(shown(nextDay)).toEqual({ author: true, day: "Today" });
  });

  it("opens at the first unread one, under the New line", async () => {
    for (let i = 0; i < 30; i++) store();
    conversations = [conversation({ unread: true, lastReadId: stored[9]?.id })];
    await open();
    const line = container.querySelector<HTMLElement>("[data-first-unread]");
    expect(line?.dataset.messageId).toBe(stored[10]?.id);
    expect(line?.textContent).toContain("New");
    expect(line?.getBoundingClientRect().top).toBe(48);
  });

  it("opens at the end when all is read", async () => {
    for (let i = 0; i < 30; i++) store();
    conversations = [conversation({ lastReadId: stored[29]?.id })];
    await open();
    expect(container.querySelector("[data-first-unread]")).toBeNull();
    expect(region().scrollTop).toBe(30 * ROW - VIEWPORT);
  });

  it("opens at a message a link points at and marks it for a moment", async () => {
    for (let i = 0; i < 200; i++) store();
    const target = stored[40] as ChatMessage;
    await open(GENERAL, target.id);
    const row = rowOf(target.id);
    expect(row?.getBoundingClientRect().top).toBe((VIEWPORT - ROW) / 2);
    expect(row?.querySelector("[data-highlighted]")).not.toBeNull();
    await tick(3000);
    expect(container.querySelector("[data-highlighted]")).toBeNull();
  });

  it("loads older ones near the top without moving what is read", async () => {
    for (let i = 0; i < 80; i++) store();
    await open();
    const before = rows().length;
    expect(before).toBeLessThan(80);
    const top = rows()[1] as HTMLElement;
    await scrollTo(ROW);
    await tick();
    expect(rows().length).toBeGreaterThan(before);
    expect(top.isConnected).toBe(true);
    expect(top.getBoundingClientRect().top).toBe(0);
  });

  it("follows new ones at the end, and counts them for a reader further up", async () => {
    for (let i = 0; i < 30; i++) store();
    await open();
    await arrive();
    expect(region().scrollTop).toBe(31 * ROW - VIEWPORT);
    await scrollTo(1000);
    await arrive();
    await arrive();
    expect(region().scrollTop).toBe(1000);
    await click(button("2 new messages"));
    expect(region().scrollTop).toBe(33 * ROW - VIEWPORT);
    expect(button("2 new messages")).toBeUndefined();
  });

  it("tells screen readers what arrives, not what is loaded", async () => {
    for (let i = 0; i < 80; i++) store();
    await open();
    const live = container.querySelector('[aria-live="polite"].sr-only');
    await scrollTo(0);
    await tick();
    expect(live?.textContent).toBe("");
    await arrive({ body: "**Done** now" });
    expect(live?.textContent).toBe("Bob Example: Done now");
  });

  it("says so when there are none", async () => {
    await open(ACME);
    expect(container.textContent).toContain(messages.chat.empty);
    expect(container.textContent).toContain(
      "Everyone who can see ACME Portal can read and write here."
    );
  });

  it("shows a deleted one that has replies, and their number", async () => {
    store({
      body: null,
      deleted: true,
      replies: { count: 2, lastAt: null, authors: [] },
    });
    await open();
    expect(rows()[0]?.textContent).toContain(messages.chat.deleted);
    expect(rows()[0]?.textContent).toContain("2 replies");
  });

  it("offers to load again after a failure", async () => {
    const working = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
      input.includes("get-messages")
        ? new Response("{}", { status: 500 })
        : working(input, init)
    );
    store();
    await open();
    await tick(20_000);
    expect(byRole("alert")[0]?.textContent).toContain(messages.chat.loadFailed);
    expect(container.textContent).not.toContain(messages.chat.empty);
    vi.stubGlobal("fetch", working);
    await click(button("Retry"));
    await tick();
    expect(rows()).toHaveLength(1);
  });
});

describe("marking as read", () => {
  it("tells the newest one on screen, once", async () => {
    for (let i = 0; i < 30; i++) store();
    conversations = [conversation({ unread: true, lastReadId: stored[9]?.id })];
    await open();
    await tick(1000);
    // Row 10 is 48px down: 5 to 14 end on screen, less the last half.
    expect(marks()).toEqual([stored[13]?.id]);
    await scrollTo(500);
    await tick(1000);
    expect(marks()).toHaveLength(1);
    await scrollTo(3000);
    await tick(1000);
    expect(marks()).toEqual([stored[13]?.id, stored[29]?.id]);
  });

  it("waits until the tab is visible", async () => {
    visibility = "hidden";
    store();
    conversations = [conversation({ unread: true, lastReadId: uuid(1) })];
    await open();
    await tick(1000);
    expect(marks()).toEqual([]);
    await setVisibility("visible");
    await tick(1000);
    expect(marks()).toEqual([stored[0]?.id]);
  });

  it("stops at what came while the tab was hidden", async () => {
    for (let i = 0; i < 30; i++) store();
    await open();
    await setVisibility("hidden");
    const first = await arrive();
    for (let i = 0; i < 9; i++) await arrive();
    await setVisibility("visible");
    expect(
      container.querySelector<HTMLElement>("[data-first-unread]")?.dataset
        .messageId
    ).toBe(first.id);
    expect(rowOf(first.id)?.getBoundingClientRect().top).toBe(48);
  });

  it("never while impersonating", async () => {
    signIn({ impersonated: true });
    store();
    conversations = [conversation({ unread: true, lastReadId: uuid(1) })];
    await open();
    await tick(1000);
    expect(marks()).toEqual([]);
  });

  it("stays quiet when it fails, and tries again", async () => {
    const working = globalThis.fetch;
    let failures = 0;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (!input.includes("mark-read") || failures > 0) {
        return working(input, init);
      }
      failures++;
      return new Response("{}", { status: 500 });
    });
    store();
    conversations = [conversation({ unread: true, lastReadId: uuid(1) })];
    await open();
    await tick(1000);
    expect(failures).toBe(1);
    await scrollTo(0);
    await tick(1000);
    expect(marks()).toEqual([stored[0]?.id]);
    const next = await arrive();
    await tick(1000);
    expect(marks().at(-1)).toBe(next.id);
    expect(byRole("alert")).toEqual([]);
  });
});

describe("writing", () => {
  it("sends with Enter and empties the box", async () => {
    await open();
    await type("Hello");
    await enter();
    await tick();
    expect(sends().map((r) => r.json.body)).toEqual(["Hello"]);
    expect(box().textContent).toBe("");
    expect(rows().at(-1)?.textContent).toContain("Hello");
  });

  it("does not send blanks", async () => {
    await open();
    await enter();
    await type("   ");
    await enter();
    await click(button("Send"));
    expect(sends()).toEqual([]);
  });

  it("goes to the end when newer ones are not loaded", async () => {
    for (let i = 0; i < 200; i++) store();
    await open(GENERAL, stored[40]?.id);
    await type("Hello");
    await enter();
    await tick();
    await tick();
    expect(rows().at(-1)?.textContent).toContain("Hello");
    expect(region().scrollTop).toBe(region().scrollHeight - VIEWPORT);
  });

  it("offers to retry or discard one that did not go out", async () => {
    refuse = () => new Response("{}", { status: 500 });
    await open();
    await type("Hello");
    await enter();
    await tick(60_000);
    expect(byRole("alert")).toHaveLength(1);
    refuse = null;
    await click(button("Retry"));
    await tick();
    expect(byRole("alert")).toHaveLength(0);
    expect(rows().at(-1)?.textContent).toContain("Hello");
  });

  it("gives the text back when sending again cannot help", async () => {
    refuse = () =>
      Response.json(
        { error: "actionErrors.chatMessageTooLong" },
        { status: 400 }
      );
    await open();
    await type("Hello");
    await enter();
    await tick();
    expect(button("Retry")).toBeUndefined();
    await click(button("Edit text"));
    expect(box().textContent).toBe("Hello");
    expect(byRole("alert")).toHaveLength(0);
  });

  it("keeps the draft per conversation and thread, also of the last moment", async () => {
    await open();
    await type("for everybody");
    // Left before the editor reported it.
    await open(ACME);
    expect(box().textContent).toBe("");
    await type("for ACME");
    await open();
    expect(box().textContent).toBe("for everybody");
    await show(
      <ChatComposer
        key="thread"
        conversationId={GENERAL}
        rootId={uuid(7)}
        autoFocus={false}
        label="Reply"
      />
    );
    expect(box().textContent).toBe("");
    await open(ACME);
    expect(box().textContent).toBe("for ACME");
  });

  it("survives a reload, and is gone after sending", async () => {
    await open();
    await type("later");
    await tick(400);
    expect(Object.values({ ...localStorage })).toContain("later");
    await enter();
    expect(Object.values({ ...localStorage })).not.toContain("later");
  });

  it("has no box while impersonating, and says why", async () => {
    signIn({ impersonated: true });
    store();
    await open();
    expect(box()).toBeNull();
    expect(byRole("note")[0]?.textContent).toBe(messages.chat.impersonated);
    expect(rows()).toHaveLength(1);
  });
});

describe("who may open it", () => {
  it("is General alone for staff, without links to people", async () => {
    signIn({ orgRole: "staff" });
    conversations = [conversation()];
    store();
    await open();
    expect(container.querySelectorAll("nav li")).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain("Alice Example");
    expect(container.querySelector('a[href^="/people"]')).toBeNull();
  });

  it("is not found for a channel that cannot be opened, also from one moment to the next", async () => {
    store({ conversationId: ACME });
    await open(ACME);
    expect(rows()).toHaveLength(1);
    closed = true;
    await act(async () => {
      await client.refetchQueries();
    });
    await tick();
    expect(rows()).toHaveLength(0);
    expect(box()).toBeNull();
    expect(container.textContent).toContain(messages.common.notFoundTitle);
  });
});
