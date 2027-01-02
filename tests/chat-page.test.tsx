// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/react-query";
import type { Editor } from "@tiptap/react";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import type {
  ChatConversationSummary,
  ChatEvent,
  ChatMessage,
  ChatPerson,
} from "@/lib/chat/types";
import { chatConversationsQuery } from "@/web/api/chat";
import { bootstrapQuery } from "@/web/api/session";
import { ChatComposer } from "@/web/components/chat/chat-composer";
import { forgetChatDrafts } from "@/web/components/chat/chat-drafts";
import { applyChatEvent, catchUpChat } from "@/web/components/chat/chat-live";
import { ChatPage } from "@/web/components/chat/chat-page";
import { openAtUnread } from "@/web/components/chat/open-at-unread";
import { queryClient as client, ME_QUERY_KEY } from "@/web/query-client";
import rawMessages from "../messages/en.json";

const messages = applyBranding(rawMessages, {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
});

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
    system: null,
    isSystem: false,
    via: null,
    cards: [],
    body: `text ${id.slice(-4)}`,
    createdAt: new Date(NOON + minute * 60_000).toISOString(),
    editedAt: null,
    deleted: false,
    files: [],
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
  people: [],
  deletedCount: 0,
  readOnly: null,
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
    case "list-threads":
      return { threads: [], next: null };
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
    case "/api/home/issue-projects":
      return [];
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
/** The list's height, and a picture's. */
let viewport: number;
let picture: number;
/** Tells the list that sizes changed. */
let resize: () => Promise<void>;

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
async function arrive(
  over: Partial<ChatMessage> = {},
  change: ChatEvent["change"] = "message"
) {
  const message = store({ author: BOB, ...over });
  await act(async () => {
    void applyChatEvent(client, {
      conversationId: message.conversationId,
      messageId: message.id,
      rootId: null,
      change,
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

const PARAGRAPH =
  "[data-chat-text] p:not([class*=text-]), [data-chat-text] [data-file]";

/** 100px a paragraph, more for a picture that is in. */
const heightOf = (paragraph?: Element) =>
  ROW + (paragraph?.querySelector("img") ? picture : 0);
const heightOfRow = (row: Element) => {
  const paragraphs = [...row.querySelectorAll(PARAGRAPH)];
  return paragraphs.reduce((sum, p) => sum + heightOf(p), 0) || ROW;
};

/** Rows below each other in the scrolled list, paragraphs in a row. */
function layOut() {
  const isRegion = (e: Element) => e.getAttribute("role") === "region";
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
    () => viewport
  );
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return [...this.querySelectorAll("ol[data-messages] > li")].reduce(
        (sum, row) => sum + heightOfRow(row),
        0
      );
    }
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const list = this.closest<HTMLElement>('[role="region"]');
      if (!list || isRegion(this)) return new DOMRect(0, 0, 800, viewport);
      const row = this.closest("ol[data-messages] > li");
      let top = -list.scrollTop;
      for (const other of list.querySelectorAll("ol[data-messages] > li")) {
        if (other === row) break;
        top += heightOfRow(other);
      }
      if (!(row && this.matches(PARAGRAPH))) {
        return new DOMRect(0, top, 800, row ? heightOfRow(row) : ROW);
      }
      for (const other of row.querySelectorAll(PARAGRAPH)) {
        if (other === this) break;
        top += heightOf(other);
      }
      return new DOMRect(0, top, 800, heightOf(this));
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
  viewport = VIEWPORT;
  picture = 0;
  const observers = new Set<() => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly told: () => void) {}
      observe() {
        observers.add(this.told);
      }
      unobserve() {}
      disconnect() {
        observers.delete(this.told);
      }
    }
  );
  resize = () =>
    act(async () => {
      for (const told of observers) told();
    });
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
    expect(row).toContain("99+More than 99 mentions and replies waiting");
  });

  it("names a direct one after its other members, never General", async () => {
    const person = (id: string, name: string) => ({
      id,
      name,
      image: null,
      status: null,
    });
    conversations = [
      conversation(),
      conversation({
        id: "d1",
        kind: "direct",
        people: [person("u8", "Dana"), person("u9", "Eka")],
        deletedCount: 1,
      }),
    ];
    await open(null);
    expect(names()).toEqual(["Dana, Eka, Deleted user", "General"]);
  });

  it("opens a direct one without a marker at its very first message", async () => {
    // Older than the 7 days a channel looks back.
    const first = store();
    store();
    conversations = [conversation({ kind: "direct", unread: true, count: 2 })];
    await open();
    expect(
      container.querySelector<HTMLElement>("[data-first-unread]")?.dataset
        .messageId
    ).toBe(first.id);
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

  it("opens a muted one at the first missed one too, without a mark", async () => {
    for (let i = 0; i < 80; i++) store();
    conversations = [conversation({ muted: true, lastReadId: stored[9]?.id })];
    await open();
    const line = container.querySelector<HTMLElement>("[data-first-unread]");
    expect(line?.dataset.messageId).toBe(stored[10]?.id);
    expect(line?.getBoundingClientRect().top).toBe(48);
    expect(container.querySelector("nav")?.textContent).not.toContain("Unread");
  });

  it("opens a muted one without a marker at what the last 7 days brought", async () => {
    // Its ids carry the time, as the server's do.
    const id = `${(NOON - 60_000).toString(16).padStart(12, "0")}`;
    store();
    const recent = store({
      id: `${id.slice(0, 8)}-${id.slice(8)}-7000-8000-000000000001`,
    });
    conversations = [conversation({ muted: true })];
    await open();
    expect(
      container.querySelector<HTMLElement>("[data-first-unread]")?.dataset
        .messageId
    ).toBe(recent.id);
  });

  it("draws no line in a muted one for what comes while it is watched", async () => {
    for (let i = 0; i < 30; i++) store();
    conversations = [conversation({ muted: true, lastReadId: stored[29]?.id })];
    await open();
    await arrive();
    expect(region().scrollTop).toBe(region().scrollHeight - VIEWPORT);
    expect(container.querySelector("[data-first-unread]")).toBeNull();
  });

  it("draws no New line for what comes while it is watched", async () => {
    for (let i = 0; i < 30; i++) store();
    conversations = [conversation({ lastReadId: stored[29]?.id })];
    await open();
    await arrive();
    await arrive();
    expect(region().scrollTop).toBe(32 * ROW - VIEWPORT);
    expect(container.querySelector("[data-first-unread]")).toBeNull();
  });

  it("draws the New line in a channel opened at a link before it", async () => {
    for (let i = 0; i < 60; i++) store();
    conversations = [
      conversation({ unread: true, lastReadId: stored[50]?.id }),
    ];
    await open(GENERAL, stored[5]?.id);
    await scrollTo(100_000);
    await tick();
    expect(
      container.querySelector<HTMLElement>("[data-first-unread]")?.dataset
        .messageId
    ).toBe(stored[51]?.id);
  });

  it("announces the same words once more when they come again", async () => {
    store();
    await open();
    const live = () => container.querySelector('[aria-live="polite"].sr-only');
    await arrive({ body: "Done" });
    const first = live()?.firstElementChild;
    expect(first?.textContent).toContain("Done");
    await arrive({ body: "Done" });
    expect(live()?.textContent).toBe(first?.textContent);
    expect(live()?.children).toHaveLength(1);
    expect(live()?.firstElementChild).not.toBe(first);
  });

  it("announces the result of a deploy in words", async () => {
    client.setQueryData(bootstrapQuery().queryKey, { logo: null } as never);
    store();
    await open();
    await arrive({
      author: null,
      isSystem: true,
      body: "Live · acme-backend · v1.2.3",
      system: {
        type: "deploy",
        result: "success",
        rollback: true,
        environment: "Live",
        component: "acme-backend",
        version: "v1.2.3",
        startedBy: null,
        href: null,
      },
    });
    expect(
      container.querySelector('[aria-live="polite"].sr-only')?.textContent
    ).toBe(
      "Menara: Rollback succeeded: Live · acme-backend · v1.2.3. Started automatically."
    );
  });

  it("announces one of a type this tab does not know by its body", async () => {
    client.setQueryData(bootstrapQuery().queryKey, { logo: null } as never);
    store();
    await open();
    await arrive({ author: null, isSystem: true, body: "Live · v1.2.3" });
    expect(
      container.querySelector('[aria-live="polite"].sr-only')?.textContent
    ).toBe("Menara: Live · v1.2.3");
  });

  it("does not call a loaded page new", async () => {
    for (let i = 0; i < 80; i++) store();
    conversations = [conversation({ lastReadId: stored[79]?.id })];
    await open(GENERAL, stored[5]?.id);
    // Down until the last page is in, not to its end.
    await scrollTo(rows().length * ROW - VIEWPORT - 200);
    await tick();
    expect(rowOf(stored[79]?.id ?? "")).toBeDefined();
    expect(button("Go to newest")).toBeDefined();
    await arrive();
    expect(button("1 new message")).toBeDefined();
  });

  it("is placed once it has a height", async () => {
    for (let i = 0; i < 30; i++) store();
    conversations = [conversation({ unread: true, lastReadId: stored[9]?.id })];
    viewport = 0;
    await open();
    expect(rows()).toHaveLength(30);
    viewport = VIEWPORT;
    await resize();
    expect(
      container.querySelector("[data-first-unread]")?.getBoundingClientRect()
        .top
    ).toBe(48);
    await scrollTo(200);
    await resize();
    expect(region().scrollTop).toBe(200);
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

  it("says beside the time what a message was sent through", async () => {
    const own = store();
    const sent = store({ via: { channel: "assistant" } });
    const same = store({ via: { channel: "assistant" } });
    const app = store({
      via: { channel: "mcp", client: "<b>Editor</b> **one**" },
    });
    // From an older server.
    const old = store({ via: undefined });
    await open();
    const messageOf = (id: string) =>
      container.querySelector(`[data-message="${id}"]`);
    const text = (m: ChatMessage) => messageOf(m.id)?.textContent ?? "";
    expect(text(own)).not.toContain("via");
    expect(text(old)).not.toContain("via");
    expect(text(sent)).toContain("via Assistant");
    expect(text(app)).toContain("via <b>Editor</b> **one**");
    expect(messageOf(app.id)?.querySelector("b, strong")).toBeNull();
    // Each starts a group, so that it is in view; the next one alike does not.
    const startsGroup = (m: ChatMessage) =>
      messageOf(m.id)?.className.includes("mt-3");
    expect([own, sent, same, app, old].map(startsGroup)).toEqual([
      true,
      true,
      false,
      true,
      true,
    ]);
    // A screen reader hears it with the name in every one.
    expect(text(same)).toContain("via Assistant");
  });

  it("tells screen readers what an agent sent, also for oneself", async () => {
    store();
    await open();
    const live = () =>
      container.querySelector('[aria-live="polite"].sr-only')?.textContent;
    await arrive({
      body: "Done",
      via: { channel: "mcp", client: "Editor" },
    });
    expect(live()).toBe("Bob Example via Editor: Done");
    await arrive({ author: me, body: "Mine" });
    expect(live()).toBe("Bob Example via Editor: Done");
    await arrive({ author: me, body: "Sent", via: { channel: "assistant" } });
    expect(live()).toBe(`${me.name} via Assistant: Sent`);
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

  it("calls one that is not in the list empty, and nobody's audience", async () => {
    conversations = [];
    await open();
    expect(container.textContent).toContain("No messages yet");
    expect(container.textContent).not.toContain("Everyone");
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

describe("what is being read stays where it is", () => {
  const LONG = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `Paragraph ${n}`);
  const paragraph = (text: string) =>
    [...container.querySelectorAll("p")].find((p) => p.textContent === text);
  const topOf = (text: string) => paragraph(text)?.getBoundingClientRect().top;

  /** Reading the middle of a message that is taller than the screen. */
  async function openLong(paragraphs: string[]) {
    store();
    const long = store({ body: paragraphs.join("\n\n") });
    for (let i = 0; i < 9; i++) store();
    await open();
    await scrollTo(3 * ROW + 50);
    return long;
  }
  async function edit(message: ChatMessage, body: string) {
    stored = stored.map((m) => (m.id === message.id ? { ...m, body } : m));
    await act(async () => {
      void applyChatEvent(client, {
        conversationId: GENERAL,
        messageId: message.id,
        rootId: null,
        change: "message",
        affectsUnread: false,
      });
      await vi.advanceTimersByTimeAsync(10);
    });
  }

  it("when a picture above it in the same message loads", async () => {
    await openLong([
      "![Chart](/api/issues/attachments/01900000-0000-7000-8000-000000000001)",
      ...LONG,
    ]);
    const before = topOf("Paragraph 4");
    picture = 300;
    await resize();
    expect(topOf("Paragraph 4")).toBe(before);
  });

  it("when a picture above it loads while the reader scrolls", async () => {
    await openLong([
      "![Chart](/api/issues/attachments/01900000-0000-7000-8000-000000000001)",
      ...LONG,
    ]);
    const before = topOf("Paragraph 4") ?? 0;
    // The browser tells of the scroll before it tells of the new sizes.
    picture = 300;
    await scrollTo(region().scrollTop + 10);
    await resize();
    expect(topOf("Paragraph 4")).toBe(before - 10);
  });

  it("when the list renders between a scroll and its event", async () => {
    for (let i = 0; i < 40; i++) store();
    await open();
    const end = region().scrollTop;
    // From the end, further up, and down again.
    for (const top of [end - 300, end - 800, end - 200]) {
      region().scrollTop = top;
      await open();
      expect(region().scrollTop).toBe(top);
      await scrollTo(top);
      expect(region().scrollTop).toBe(top);
    }
  });

  it("at the end, when the browser moves it up because the list got shorter", async () => {
    for (let i = 0; i < 20; i++) store();
    const last = store({ body: LONG.join("\n\n") });
    await open();
    await edit(last, "Short");
    // As the browser does it: moved to the new end, and told afterwards.
    region().scrollTop = region().scrollHeight - VIEWPORT;
    await open();
    await scrollTo(region().scrollTop);
    await arrive();
    expect(region().scrollTop).toBe(region().scrollHeight - VIEWPORT);
  });

  it("when a picture below it in the same message loads", async () => {
    await openLong([
      ...LONG.slice(0, 4),
      "![Chart](/api/issues/attachments/01900000-0000-7000-8000-000000000001)",
    ]);
    const before = topOf("Paragraph 4");
    picture = 300;
    await resize();
    expect(topOf("Paragraph 4")).toBe(before);
  });

  it("when a picture of a message cannot be loaded and becomes a row", async () => {
    const pictures = [1, 2, 3].map((n) => ({
      id: uuid(0xf1 + n),
      name: `shot-${n}.png`,
      contentType: "image/png",
      size: 100,
      width: 400,
      height: 300,
    }));
    store();
    store({ body: "", files: pictures });
    for (let i = 0; i < 9; i++) store();
    await open();
    // The second one is the first on screen to its full height.
    await scrollTo(2 * ROW - 10);
    const shown = () =>
      container.querySelector(`[data-file="${pictures[1]?.id}"]`);
    const before = shown()?.getBoundingClientRect().top;
    expect(before).toBe(10);
    await act(async () => {
      shown()?.querySelector("img")?.dispatchEvent(new Event("error"));
    });
    await resize();
    expect(shown()?.querySelector("a")).not.toBeNull();
    expect(shown()?.getBoundingClientRect().top).toBe(before);
  });

  it("when an edit adds to the start of the message", async () => {
    const long = await openLong(LONG);
    const before = topOf("Paragraph 4");
    expect(before).toBeDefined();
    await edit(long, ["Added", "Added too", ...LONG].join("\n\n"));
    expect(paragraph("Added too")).toBeDefined();
    expect(topOf("Paragraph 4")).toBe(before);
  });

  it("when an edit adds to the start and changes the first one on screen", async () => {
    const long = await openLong(LONG);
    const before = topOf("Paragraph 5");
    const edited = LONG.with(3, "Paragraph 4, changed");
    expect(topOf("Paragraph 4")).toBe(50);
    await edit(long, ["Added", "Added too", ...edited].join("\n\n"));
    expect(paragraph("Paragraph 4, changed")).toBeDefined();
    expect(topOf("Paragraph 5")).toBe(before);
  });

  it("when the first one on screen grows and is edited after that", async () => {
    const chart =
      "![Chart](/api/issues/attachments/01900000-0000-7000-8000-000000000001)";
    const long = await openLong(LONG.with(3, `Paragraph 4 ${chart}`));
    const first = () =>
      [...container.querySelectorAll("p")]
        .find((p) => p.textContent?.startsWith("Paragraph 4"))
        ?.getBoundingClientRect().top;
    expect(first()).toBe(50);
    picture = 300;
    await resize();
    expect(first()).toBe(50);
    await edit(
      long,
      LONG.with(3, `Paragraph 4, changed ${chart}`).join("\n\n")
    );
    expect(container.textContent).toContain("Paragraph 4, changed");
    expect(first()).toBe(50);
  });
});

describe("a message not sent that is taller than the screen", () => {
  const TALL = Array.from({ length: 12 }, (_, n) => `Line ${n}`).join("\n\n");
  /** Leaves it in General, with 30 messages that are read. */
  async function fail() {
    for (let i = 0; i < 30; i++) store();
    conversations = [conversation({ lastReadId: stored[29]?.id })];
    refuse = () => new Response("{}", { status: 500 });
    await open();
    await act(async () => {
      box().editor.commands.setContent(TALL, { contentType: "markdown" });
      await vi.advanceTimersByTimeAsync(400);
    });
    await enter();
    await tick(1000);
    expect(button("Retry")).toBeDefined();
  }
  const isOnScreen = (id?: string) => {
    const at = rowOf(id ?? "")?.getBoundingClientRect();
    return at !== undefined && at.bottom > 0 && at.top < VIEWPORT;
  };

  it("neither loads page after page nor marks them read", async () => {
    await fail();
    for (let i = 0; i < 400; i++) store({ author: BOB });
    await open(GENERAL, stored[40]?.id);
    const before = rows().length;
    requests = [];
    await scrollTo(100_000);
    for (let i = 0; i < 20; i++) await tick(200);
    expect(rows().length).toBeGreaterThan(before);
    expect(requests.filter((r) => r.path === "get-messages")).toHaveLength(1);
    expect(isOnScreen(marks().at(-1))).toBe(true);
    expect(button("Retry")).toBeDefined();
  });

  it("does not have what was missed marked read past the New line", async () => {
    await fail();
    for (let i = 0; i < 400; i++) store({ author: BOB });
    await act(async () => {
      void catchUpChat(client);
      await vi.advanceTimersByTimeAsync(20);
    });
    await tick(1000);
    expect(rowOf(stored[30]?.id ?? "")?.getBoundingClientRect().top).toBe(48);
    expect(marks().at(-1)).toBe(stored[33]?.id);
  });

  it("draws the line for more than one request's worth missed by who is reading it", async () => {
    await fail();
    // Further up in it, with what was read above the screen.
    await scrollTo(region().scrollTop - 200);
    expect(isOnScreen(stored[29]?.id)).toBe(false);
    for (let i = 0; i < 400; i++) store({ author: BOB });
    await act(async () => {
      void catchUpChat(client);
      await vi.advanceTimersByTimeAsync(20);
    });
    await tick(1000);
    expect(container.querySelector("[data-first-unread]")).toBe(
      rowOf(stored[30]?.id ?? "")
    );
  });

  it("does not have what arrives above the screen marked read", async () => {
    await fail();
    const message = await arrive();
    await tick(1000);
    expect(isOnScreen(message.id)).toBe(false);
    expect(marks()).toEqual([]);
  });

  it("goes to the end when it is sent again", async () => {
    await fail();
    for (let i = 0; i < 400; i++) store({ author: BOB });
    await open(GENERAL, stored[40]?.id);
    refuse = null;
    await click(button("Retry"));
    await tick();
    await tick();
    expect(rows().at(-1)?.textContent).toContain("Line 11");
    expect(region().scrollTop).toBe(region().scrollHeight - VIEWPORT);
  });
});

describe("more than one request's worth missed", () => {
  const miss = async (count: number) => {
    for (let i = 0; i < count; i++) store({ author: BOB });
    await act(async () => {
      void catchUpChat(client, { spread: false });
      await vi.advanceTimersByTimeAsync(20);
    });
    await tick();
  };
  const openRead = async () => {
    for (let i = 0; i < 30; i++) store();
    conversations = [conversation({ lastReadId: stored[29]?.id })];
    await open();
  };

  it("goes to the end by the button and by sending, from a list opened there", async () => {
    await openRead();
    await setVisibility("hidden");
    await miss(400);
    await setVisibility("visible");
    expect(rowOf(stored.at(-1)?.id ?? "")).toBeUndefined();
    await click(button("Go to newest"));
    await tick();
    expect(rowOf(stored.at(-1)?.id ?? "")).toBeDefined();
    expect(region().scrollTop).toBe(region().scrollHeight - VIEWPORT);

    await setVisibility("hidden");
    await miss(400);
    await setVisibility("visible");
    await type("Hello");
    await enter();
    await tick();
    expect(rows().at(-1)?.textContent).toContain("Hello");
    expect(region().scrollTop).toBe(region().scrollHeight - VIEWPORT);
  });

  it("goes to the first missed one again when the bell asks for it", async () => {
    await openRead();
    await tick(1000);
    await scrollTo(0);
    await act(async () => {
      openAtUnread(client, { conversationId: ACME, rootId: null });
    });
    await tick();
    // Another place.
    expect(region().scrollTop).toBe(0);
    const first = await arrive();
    for (let i = 0; i < 20; i++) await arrive();
    expect(region().scrollTop).toBe(0);
    await type("half a sen");
    await act(async () => {
      openAtUnread(client, { conversationId: GENERAL, rootId: null });
    });
    await tick();
    await tick();
    expect(container.querySelector("[data-first-unread]")).toBe(
      rowOf(first.id)
    );
    expect(region().scrollTop).toBeGreaterThan(0);
    expect(box().textContent).toBe("half a sen");
  });

  it("goes to the real end when an old one is kept from before", async () => {
    await openRead();
    // Kept as the end while a link to an older message is open.
    const early = stored[2]?.id;
    for (let i = 0; i < 400; i++) store({ author: BOB });
    await open(GENERAL, early);
    await click(button("Go to newest"));
    await tick();
    expect(rowOf(stored.at(-1)?.id ?? "")).toBeDefined();
    expect(region().scrollTop).toBe(region().scrollHeight - VIEWPORT);
  });

  it("shows a message that was not sent while newer ones are not loaded", async () => {
    refuse = () => new Response("{}", { status: 500 });
    await open();
    await type("Hello");
    await enter();
    await tick(60_000);
    for (let i = 0; i < 200; i++) store();
    await open(GENERAL, stored[40]?.id);
    expect(container.querySelector("main")?.textContent).toContain("Hello");
    expect(button("Retry")).toBeDefined();
  });

  it("stops at the first of them in a visible tab, under the New line", async () => {
    await openRead();
    const read = stored[29]?.id;
    const first = stored.length;
    await miss(400);
    await tick(1000);
    const line = container.querySelector<HTMLElement>("[data-first-unread]");
    expect(line?.dataset.messageId).toBe(stored[first]?.id);
    expect(line?.getBoundingClientRect().top).toBe(48);
    expect(rowOf(stored.at(-1)?.id ?? "")).toBeUndefined();
    expect(marks().at(-1) ?? read).not.toBe(stored.at(-1)?.id);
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

  it("does not pass messages whose events were lost", async () => {
    store();
    conversations = [conversation({ lastReadId: stored[0]?.id })];
    await open();
    await tick(1000);
    requests = [];
    const y1 = store({ author: BOB });
    const y2 = store({ author: BOB });
    const seen: number[] = [];
    const working = globalThis.fetch;
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (input.includes("mark-read")) seen.push(rows().length);
      return working(input, init);
    });
    const z = await arrive({}, "created");
    expect(rows().map((r) => r.dataset.messageId)).toEqual([
      stored[0]?.id,
      y1.id,
      y2.id,
      z.id,
    ]);
    await tick(1000);
    expect(marks()).toEqual([z.id]);
    expect(seen).toEqual([4]);
  });

  it("stops at the first of more lost ones than a page, under the New line", async () => {
    for (let i = 0; i < 30; i++) store();
    conversations = [conversation({ lastReadId: stored[29]?.id })];
    await open();
    for (let i = 0; i < 250; i++) store({ author: BOB });
    await arrive({}, "created");
    await tick(1000);
    const line = container.querySelector<HTMLElement>("[data-first-unread]");
    expect(line?.dataset.messageId).toBe(stored[30]?.id);
    expect(line?.getBoundingClientRect().top).toBe(48);
    expect(marks().at(-1)).toBe(stored[33]?.id);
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

  describe("in an open conversation that is watched", () => {
    const DIRECT = uuid(0xd1);
    const listed = (over: Partial<ChatConversationSummary> = {}) =>
      conversation({ id: DIRECT, kind: "direct", people: [BOB], ...over });
    const count = () =>
      client
        .getQueryData(chatConversationsQuery().queryKey)
        ?.find(({ id }) => id === DIRECT)?.count;
    let answerMark: (status: number) => Promise<void>;
    let first: ChatMessage;

    beforeEach(async () => {
      const working = globalThis.fetch;
      const held = Promise.withResolvers<Response>();
      answerMark = (status) =>
        act(async () => {
          held.resolve(new Response("{}", { status }));
          await vi.advanceTimersByTimeAsync(10);
        });
      vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
        input.includes("mark-read") ? held.promise : working(input, init)
      );
      first = store({ conversationId: DIRECT, author: me });
      conversations = [conversation(), listed({ lastReadId: first.id })];
      await open(DIRECT);
    });
    /** The list is read after the message came, before it is marked read. */
    const receive = async () => {
      await arrive({ conversationId: DIRECT }, "created");
      conversations = [
        conversation(),
        listed({ lastReadId: first.id, unread: true, count: 1 }),
      ];
      await act(() =>
        client.refetchQueries({ queryKey: chatConversationsQuery().queryKey })
      );
    };

    it("shows no number for what is being read, in the list or the sidebar", async () => {
      await receive();
      // What both of them show.
      expect(count()).toBe(0);
      expect(container.querySelector("nav")?.textContent).not.toContain(
        "waiting"
      );
      await answerMark(200);
      expect(count()).toBe(0);
    });

    it("shows it when marking it read fails", async () => {
      await receive();
      await tick(400);
      await answerMark(500);
      await tick(5000);
      expect(count()).toBe(1);
    });

    it("shows it when the conversation is left before it is marked", async () => {
      await receive();
      await open(GENERAL);
      await tick(5000);
      expect(count()).toBe(1);
    });

    it("shows it in a tab that is not visible", async () => {
      await setVisibility("hidden");
      await receive();
      expect(count()).toBe(1);
    });

    it("shows it to a reader further up", async () => {
      for (let i = 0; i < 30; i++) {
        store({ conversationId: DIRECT, author: me });
      }
      await act(() => client.refetchQueries());
      await tick();
      await scrollTo(0);
      await receive();
      expect(count()).toBe(1);
    });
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

  it("shows what was not sent also when nothing could be loaded", async () => {
    const down = () => new Response("{}", { status: 500 });
    refuse = down;
    const working = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
      input.includes("get-messages") ? down() : working(input, init)
    );
    await open();
    await tick(20_000);
    await type("Hello");
    await enter();
    await tick(60_000);
    expect(container.textContent).toContain(messages.chat.loadFailed);
    expect(container.textContent).toContain("Hello");
    // The list and the message.
    expect(byRole("alert")).toHaveLength(2);
    expect(button("Discard")).toBeDefined();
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
    // The way on, where the list is not beside it.
    const ways = [...container.querySelectorAll("a")].filter(
      (a) => a.textContent === messages.chat.back
    );
    expect(ways.map((a) => a.getAttribute("href"))).toEqual(["/chat"]);
  });
});
