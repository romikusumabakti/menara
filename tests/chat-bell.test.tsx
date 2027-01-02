// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/react-query";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationBell } from "@/components/notification-bell";
import { locales } from "@/i18n/locales";
import type {
  ChatConversationSummary,
  ChatMessage,
  ChatNotice,
  ChatPerson,
} from "@/lib/chat/types";
import { chatHref } from "@/lib/nav-path";
import { chatConversationsQuery } from "@/web/api/chat";
import { applyChatEvent } from "@/web/components/chat/chat-live";
import { ChatPage } from "@/web/components/chat/chat-page";
import { queryClient as client, ME_QUERY_KEY } from "@/web/query-client";
import messages from "../messages/en.json";

// Team chat in the bell, beside the chat page, over a small server behind
// fetch that knows what is read and builds the rows from it. Every message is
// on screen: what a scrolled list does is in chat-page.test.tsx.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const router = vi.hoisted(() => ({
  href: "/",
  show: () => {},
  push(href: string) {
    this.href = href;
    this.show();
  },
}));
vi.mock("@/i18n/navigation", () => ({
  usePathname: () => "/chat",
  useRouter: () => ({ push: (href: string) => router.push(href) }),
  Link: ({ href, onClick, ...rest }: React.ComponentProps<"a">) => (
    <a
      href={href}
      onClick={(event) => {
        onClick?.(event);
        event.preventDefault();
        if (!event.ctrlKey) router.push(href ?? "");
      }}
      {...rest}
    />
  ),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/web/push-device", async (original) => ({
  ...(await original<typeof import("@/web/push-device")>()),
  readDevicePushState: async () => "unsupported",
}));

const uuid = (n: number) =>
  `01900000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const DIRECT = uuid(0xd1);
const ACME = uuid(0xb1);
const GENERAL = uuid(0xa1);
const NOON = Date.parse("2027-01-04T12:00:00.000Z");

const person = (id: string, name: string): ChatPerson => ({
  id,
  name,
  image: null,
  status: null,
});
const DANA = person("dana", "Dana Example");
const ELI = person("eli", "Eli Example");

let nextId = 0x20000;
let nextUser = 1;
let me: ChatPerson;
let stored: ChatMessage[];
/** How far each conversation and thread is read. */
let reads: Map<string, string>;
/** Places whose row was marked read in the bell. */
let dismissed: Set<string>;
let others: { id: string; readAt: string | null }[];
let requests: { path: string; json: Record<string, string> }[];
/** Holds or answers a request in place of the server; undefined lets it go. */
let onRequest: (
  path: string,
  json: Record<string, string>
) => Promise<Response | undefined> | undefined;
let impersonated: boolean;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
/** Every number and row the bell has shown, to catch a flicker. */
let seen: { unread: string; rows: number }[];

function store(over: Partial<ChatMessage> = {}): ChatMessage {
  const message: ChatMessage = {
    id: uuid(nextId++),
    conversationId: DIRECT,
    rootId: null,
    nonce: null,
    author: DANA,
    system: null,
    isSystem: false,
    via: null,
    cards: [],
    body: "a secret text",
    createdAt: new Date(NOON).toISOString(),
    editedAt: null,
    deleted: false,
    files: [],
    reactions: [],
    replies: null,
    following: true,
    ...over,
  };
  stored.push(message);
  return message;
}

const kinds = { [DIRECT]: "direct", [ACME]: "project", [GENERAL]: "general" };
const about = (id: string): ChatNotice["conversation"] => ({
  id,
  kind: (kinds[id] ?? "direct") as ChatConversationSummary["kind"],
  project: id === ACME ? { id: "p1", key: "ACME", name: "ACME Portal" } : null,
  people: id === DIRECT ? [DANA] : [],
  deletedCount: 0,
});
const unreadIn = (placeId: string) =>
  stored.filter(
    (m) =>
      (m.rootId ?? m.conversationId) === placeId &&
      m.author?.id !== me.id &&
      m.id > (reads.get(placeId) ?? "")
  );

function notices(): ChatNotice[] {
  const places = new Map(
    stored.map((m) => [m.rootId ?? m.conversationId, m] as const)
  );
  return [...places].flatMap(([placeId, { conversationId, rootId }]) => {
    const unread = unreadIn(placeId);
    const newest = unread.at(-1);
    if (!newest || dismissed.has(placeId)) return [];
    return [
      {
        id: `row-${placeId}`,
        type: conversationId === DIRECT ? "chat_direct" : "chat_reply",
        href: chatHref(conversationId, { threadId: rootId }),
        createdAt: newest.createdAt,
        conversation: about(conversationId),
        rootId,
        messageId: newest.id,
        people: [DANA],
        peopleCount: 1,
        count: unread.length,
      },
    ];
  });
}

function answer(
  path: string,
  query: URLSearchParams,
  json: Record<string, string>
): unknown {
  const pageOf = (all: ChatMessage[]) => ({
    messages: all,
    hasOlder: false,
    hasNewer: false,
  });
  switch (path) {
    case "me":
      return client.getQueryData(ME_QUERY_KEY);
    case "chat/list-conversations":
      return [GENERAL, ACME, DIRECT].map((id) => ({
        ...about(id),
        readOnly: null,
        muted: false,
        unread: unreadIn(id).length > 0,
        count: id === DIRECT ? unreadIn(id).length : 0,
        lastReadId: reads.get(id) ?? null,
        lastMessageAt: null,
      }));
    case "chat/list-people":
      return [me, DANA];
    case "chat/list-threads":
      return { threads: [], next: null };
    case "chat/get-messages":
      return pageOf(
        stored.filter(
          (m) => m.conversationId === query.get("conversationId") && !m.rootId
        )
      );
    case "chat/get-thread":
      return {
        ...pageOf(stored.filter((m) => m.rootId === query.get("rootId"))),
        root: stored.find((m) => m.id === query.get("rootId")),
        lastReadId: reads.get(query.get("rootId") ?? "") ?? null,
      };
    case "chat/get-message":
      return stored.find((m) => m.id === query.get("id"));
    case "chat/mark-read":
      reads.set(json.conversationId ?? "", json.messageId ?? "");
      return { success: true };
    case "chat/mark-thread-read":
      reads.set(json.rootId ?? "", json.messageId ?? "");
      return { success: true };
    case "notifications/list-notifications":
      return [
        ...notices(),
        ...others.map((row) => ({
          ...row,
          type: "issue_assigned",
          data: { key: "ACME", number: "7", title: "Report empty" },
          href: "/ACME/issues/7",
          createdAt: new Date(NOON).toISOString(),
        })),
      ];
    case "notifications/get-unread-notification-count":
      return notices().length + others.filter((row) => !row.readAt).length;
    case "notifications/mark-notification-read":
      dismissed.add((json.id ?? "").replace("row-", ""));
      for (const row of others) {
        if (row.id === json.id) row.readAt = new Date(NOON).toISOString();
      }
      return { success: true };
    case "notifications/mark-all-notifications-read":
      if (!impersonated) {
        for (const { id } of notices()) dismissed.add(id.replace("row-", ""));
      }
      for (const row of others) row.readAt = new Date(NOON).toISOString();
      return { success: true };
    case "home/issue-projects":
      return [];
    default:
      return { success: true };
  }
}

const tick = (ms = 10) => act(() => vi.advanceTimersByTimeAsync(ms));
/** A request waits until the returned function lets it go on. */
function hold(path: string, when: "before" | "after" = "before") {
  const gate = Promise.withResolvers<void>();
  const before = onRequest;
  let isHeld = false;
  onRequest = (asked, json) => {
    if (asked !== path || isHeld) return before(asked, json);
    isHeld = true;
    if (when === "before") return gate.promise.then(() => undefined);
    // Handled by now; only the answer is late.
    const body = answer(path, new URLSearchParams(), json);
    return gate.promise.then(() => Response.json(body));
  };
  return async () => {
    gate.resolve();
    await tick(20);
  };
}

function Shell() {
  const [href, setHref] = React.useState(router.href);
  router.show = () => setHref(router.href);
  const url = new URL(href, "http://localhost");
  const query = url.searchParams;
  return (
    <>
      <header>
        <React.Profiler
          id="bell"
          onRender={() => queueMicrotask(() => seen.push(shown()))}
        >
          <NotificationBell userId={me.id} impersonated={impersonated} />
        </React.Profiler>
      </header>
      {url.pathname === "/chat" && (
        <ChatPage
          conversationId={query.get("c")}
          threadId={query.get("t")}
          messageId={query.get("m")}
        />
      )}
    </>
  );
}

async function open(href = "/", { bell = true } = {}) {
  router.href = href;
  client.setQueryData(ME_QUERY_KEY, {
    user: { ...me, email: "me@example.com" },
    session: { impersonated },
    orgRole: "engineer",
  });
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <QueryClientProvider client={client}>
          <React.Suspense>
            <Shell />
          </React.Suspense>
        </QueryClientProvider>
      </IntlProvider>
    );
  });
  await tick();
  await tick(100);
  if (bell) await openBell();
}
const trigger = () =>
  container.querySelector<HTMLButtonElement>("header button");
const openBell = () => click(trigger());
const popup = () =>
  document.querySelector<HTMLElement>("[data-slot=popover-content]");
const number = () => trigger()?.querySelector("span")?.textContent ?? "";
const bellRows = () => [...(popup()?.querySelectorAll("li") ?? [])];
const shown = () => ({ unread: number(), rows: bellRows().length });
const titles = () =>
  bellRows().map((li) => li.querySelector("[data-slot=title]")?.textContent);
const named = (name: string, within: ParentNode | null | undefined) =>
  [...(within?.querySelectorAll<HTMLElement>("button, a") ?? [])].find(
    (e) => (e.getAttribute("aria-label") ?? e.textContent) === name
  );

async function click(element: Element | null | undefined, init = {}) {
  expect(element).toBeTruthy();
  await act(async () => {
    (element as HTMLElement).focus();
    element?.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, ...init })
    );
    await vi.advanceTimersByTimeAsync(20);
  });
}
/** The stream says that the bell changed. */
const ring = () =>
  act(async () => {
    void client.invalidateQueries({ queryKey: ["notifications"] });
    await vi.advanceTimersByTimeAsync(10);
  });
/** Somebody else writes: both live events, as the server sends them. */
async function receive(over: Partial<ChatMessage> = {}) {
  const message = store(over);
  await act(async () => {
    void applyChatEvent(client, {
      conversationId: message.conversationId,
      messageId: message.id,
      rootId: message.rootId,
      change: "created",
      affectsUnread: true,
      ...(message.conversationId === DIRECT && { direct: true }),
    });
    await vi.advanceTimersByTimeAsync(20);
  });
  return message;
}
const sent = (path: string) =>
  requests.filter((r) => r.path === path).map((r) => r.json);

const t = messages.notifications;

beforeEach(() => {
  vi.useFakeTimers({ now: NOON + 60_000 });
  localStorage.clear();
  me = person(`reader-${nextUser++}`, "Mia Example");
  stored = [];
  reads = new Map();
  dismissed = new Set();
  others = [];
  requests = [];
  seen = [];
  impersonated = false;
  onRequest = () => undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 500,
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return this.getAttribute("role") === "region"
        ? new DOMRect(0, 0, 800, 500)
        : new DOMRect(0, 10, 800, 20);
    }
  );
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://localhost");
    const path = url.pathname.replace("/api/", "");
    const json = init?.body ? JSON.parse(String(init.body)) : {};
    requests.push({ path, json });
    const other = await onRequest(path, json);
    if (other) return other;
    return Response.json(answer(path, url.searchParams, json) ?? null);
  });
  client.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  await vi.runAllTimersAsync();
  container.remove();
  document.body.innerHTML = "";
  client.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("a row", () => {
  it("shows who and how many, where, and nothing of the text", async () => {
    store();
    store();
    await open();
    expect(number()).toBe("1");
    expect(titles()).toEqual(["Dana Example: 2 new messages"]);
    const link = bellRows()[0]?.querySelector("a");
    expect(link?.getAttribute("href")).toBe(chatHref(DIRECT));
    expect(link?.querySelector("[data-slot=detail]")?.textContent).toMatch(
      /^Direct conversation·/
    );
    expect(popup()?.textContent).not.toContain("secret");
    expect(popup()?.textContent).not.toContain("General");
  });

  it("names the thread's channel, and opens the thread", async () => {
    const first = store({ conversationId: ACME, author: me });
    store({ conversationId: ACME, rootId: first.id });
    await open();
    expect(titles()).toEqual(["Dana Example: 1 new reply"]);
    const link = bellRows()[0]?.querySelector("a");
    expect(link?.getAttribute("href")).toBe(
      chatHref(ACME, { threadId: first.id })
    );
    expect(link?.querySelector("[data-slot=detail]")?.textContent).toMatch(
      /^Thread · ACME Portal·/
    );
  });

  it("is opened without being marked: reading does that", async () => {
    reads.set(DIRECT, store().id);
    const message = store();
    await open();
    await click(bellRows()[0]?.querySelector("a"));
    expect(trigger()?.getAttribute("aria-expanded")).toBe("false");
    expect(sent("notifications/mark-notification-read")).toEqual([]);
    await tick(50);
    expect(container.querySelector("[data-first-unread]")).not.toBeNull();
    await tick(400);
    expect(sent("chat/mark-read")).toEqual([
      { conversationId: DIRECT, messageId: message.id },
    ]);
    expect(number()).toBe("");
    expect(sent("notifications/mark-notification-read")).toEqual([]);
  });

  it("opens at the first unread one although the list does not know of it yet", async () => {
    const old = store();
    reads.set(DIRECT, old.id);
    await open("/", { bell: false });
    await act(() => client.query(chatConversationsQuery()));
    store();
    await ring();
    await openBell();
    await click(bellRows()[0]?.querySelector("a"));
    expect(container.querySelector("[data-first-unread]")).not.toBeNull();
  });
});

describe("marked as read in the bell", () => {
  const markRead = () => named(t.markRead, bellRows()[0]);

  it("goes at once and for good, the chat stays unread and it says so", async () => {
    store();
    others = [{ id: "n1", readAt: null }];
    await open();
    expect(number()).toBe("2");
    const release = hold("notifications/mark-notification-read");
    await click(markRead());
    expect(titles()).toEqual(["Assigned to you: ACME-7 · Report empty"]);
    expect(number()).toBe("1");
    // A refetch meanwhile still has it.
    await ring();
    expect(shown()).toEqual({ unread: "1", rows: 1 });
    seen = [];
    await release();
    await tick(500);
    expect(new Set(seen.map((s) => s.rows))).not.toContain(2);
    expect(shown()).toEqual({ unread: "1", rows: 1 });
    expect(reads.size).toBe(0);
    expect(vi.mocked(toast.success).mock.calls[0]?.[0]).toBe(t.chatStaysUnread);
  });

  it("does not come back by an answer from before", async () => {
    store();
    await open();
    const late = hold("notifications/list-notifications", "after");
    await ring();
    await click(markRead());
    await tick(50);
    await late();
    await tick(50);
    expect(shown()).toEqual({ unread: "", rows: 0 });
  });

  it("comes back when that fails", async () => {
    store();
    await open();
    onRequest = (path) =>
      path === "notifications/mark-notification-read"
        ? Promise.resolve(new Response("{}", { status: 500 }))
        : undefined;
    await click(markRead());
    await tick(50);
    expect(shown()).toEqual({ unread: "1", rows: 1 });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("hands the focus on, and keeps it in the bell after the last one", async () => {
    const first = store({ conversationId: ACME, author: me });
    store({ conversationId: ACME, rootId: first.id });
    store();
    await open();
    await click(markRead());
    expect(bellRows()).toHaveLength(1);
    expect(bellRows()[0]?.contains(document.activeElement)).toBe(true);
    await click(markRead());
    expect(document.activeElement).toBe(popup());
  });

  it("takes all of them at once, the others stay as read ones", async () => {
    store();
    others = [{ id: "n1", readAt: null }];
    await open();
    const release = hold("notifications/mark-all-notifications-read");
    await click(named(t.markAllRead, popup()));
    expect(shown()).toEqual({ unread: "", rows: 1 });
    await ring();
    expect(shown()).toEqual({ unread: "", rows: 1 });
    await release();
    await tick(500);
    expect(shown()).toEqual({ unread: "", rows: 1 });
    expect(named(t.markRead, popup())).toBeUndefined();
    expect(reads.size).toBe(0);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  describe.each([
    ["one", "notifications/mark-notification-read"],
    ["all", "notifications/mark-all-notifications-read"],
  ])("marking %s", (what, path) => {
    const press = () =>
      click(what === "one" ? markRead() : named(t.markAllRead, popup()));
    const assigned = "Assigned to you: ACME-7 · Report empty";
    /** One of each kind, after the button was pressed. */
    async function arrive() {
      others.unshift({ id: "n2", readAt: null });
      const first = store({ conversationId: ACME, author: me });
      store({ conversationId: ACME, rootId: first.id });
      await ring();
    }

    it("leaves what arrives while it is under way", async () => {
      store();
      await open();
      const release = hold(path, "after");
      await press();
      expect(shown()).toEqual({ unread: "", rows: 0 });
      await arrive();
      expect(titles()).toEqual(["Dana Example: 1 new reply", assigned]);
      expect(number()).toBe("2");
      expect(bellRows().every((row) => named(t.markRead, row))).toBe(true);
      await release();
      await tick(500);
      expect(shown()).toEqual({ unread: "2", rows: 2 });
    });

    it("shows the row again for a newer message in it", async () => {
      store();
      await open();
      hold(path);
      await press();
      expect(shown()).toEqual({ unread: "", rows: 0 });
      store();
      await ring();
      expect(titles()).toEqual(["Dana Example: 2 new messages"]);
      expect(number()).toBe("1");
    });

    it("leaves what arrives while another query of the page is slow", async () => {
      store();
      await open(chatHref(GENERAL));
      const release = hold("chat/list-conversations");
      await press();
      await tick(50);
      expect(vi.mocked(toast.success).mock.calls[0]?.[0]).toBe(
        t.chatStaysUnread
      );
      await arrive();
      expect(titles()).toEqual(["Dana Example: 1 new reply", assigned]);
      expect(number()).toBe("2");
      expect(bellRows().every((row) => named(t.markRead, row))).toBe(true);
      await release();
    });

    it("stays gone until the bell was read again", async () => {
      store();
      others = [{ id: "n1", readAt: null }];
      await open();
      const late = hold("notifications/list-notifications");
      seen = [];
      await press();
      await tick(50);
      expect(toast.success).toHaveBeenCalledTimes(1);
      await late();
      await tick(500);
      expect(seen.every(({ rows }) => rows === 1)).toBe(true);
      expect(new Set(seen.map(({ unread }) => unread))).toEqual(
        new Set([what === "one" ? "1" : ""])
      );
    });
  });

  it("counts those the list has no room for as cleared, and only those", async () => {
    others = [{ id: "n1", readAt: null }];
    await open();
    let beyond = 5;
    onRequest = async (path) =>
      path === "notifications/get-unread-notification-count"
        ? Response.json(others.filter((row) => !row.readAt).length + beyond)
        : undefined;
    await ring();
    expect(number()).toBe("6");
    const release = hold("notifications/mark-all-notifications-read", "after");
    const late = hold("notifications/list-notifications");
    await click(named(t.markAllRead, popup()));
    expect(number()).toBe("");
    await late();
    // Done there, which the bell hears before the answer to the button.
    beyond = 0;
    others.unshift({ id: "n2", readAt: null });
    await ring();
    expect(number()).toBe("1");
    await release();
    await tick(500);
    expect(number()).toBe("1");
  });

  it("says up to which message a row is cleared", async () => {
    const { id } = store();
    others = [{ id: "n1", readAt: null }];
    await open();
    await click(markRead());
    await click(markRead());
    expect(sent("notifications/mark-notification-read")).toEqual([
      { id: `row-${DIRECT}`, messageId: id },
      { id: "n1" },
    ]);
  });

  it("says nothing about chat when there was none", async () => {
    others = [{ id: "n1", readAt: null }];
    await open();
    await click(named(t.markAllRead, popup()));
    await tick(50);
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("somebody acting as the person", () => {
  beforeEach(() => {
    impersonated = true;
    const first = store({ conversationId: ACME, author: me });
    store({ conversationId: ACME, rootId: first.id });
  });

  it("is offered no way to clear a row of chat", async () => {
    await open();
    expect(titles()).toEqual(["Dana Example: 1 new reply"]);
    expect(number()).toBe("1");
    expect(named(t.markRead, popup())).toBeUndefined();
    expect(named(t.markAllRead, popup())).toBeUndefined();
  });

  it("clears the others and leaves those of chat", async () => {
    others = [{ id: "n1", readAt: null }];
    await open();
    await click(named(t.markAllRead, popup()));
    expect(shown()).toEqual({ unread: "1", rows: 2 });
    await tick(50);
    expect(shown()).toEqual({ unread: "1", rows: 2 });
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("while the place is open and being read", () => {
  it("never shows a row for a conversation", async () => {
    reads.set(DIRECT, store().id);
    await open(chatHref(DIRECT));
    seen = [];
    await receive();
    await ring();
    await tick(100);
    await ring();
    expect(sent("chat/mark-read")).toEqual([]);
    const late = hold("notifications/list-notifications", "after");
    await ring();
    await tick(400);
    expect(sent("chat/mark-read")).toHaveLength(1);
    await late();
    await tick(2000);
    expect(seen.filter((s) => s.rows > 0 || s.unread)).toEqual([]);
  });

  it("never shows a row that counts one the page has not heard of yet", async () => {
    reads.set(DIRECT, store().id);
    await open(chatHref(DIRECT));
    seen = [];
    await receive();
    // Stored, and in the bell's answer, before the word of it is here.
    store();
    await ring();
    await tick(100);
    expect(sent("chat/mark-read")).toEqual([]);
    expect(seen.filter((s) => s.rows > 0 || s.unread)).toEqual([]);
    // It is not read, and shows once the one before it is marked.
    await tick(500);
    expect(number()).toBe("1");
  });

  it("never shows a row for a thread", async () => {
    const first = store({ author: me });
    reads.set(first.id, store({ rootId: first.id }).id);
    await open(chatHref(DIRECT, { threadId: first.id }));
    seen = [];
    await receive({ rootId: first.id });
    await ring();
    await tick(100);
    await ring();
    expect(sent("chat/mark-thread-read")).toEqual([]);
    await tick(2000);
    expect(sent("chat/mark-thread-read")).toHaveLength(1);
    expect(seen.filter((s) => s.rows > 0 || s.unread)).toEqual([]);
  });

  it("shows it when marking it read fails", async () => {
    reads.set(DIRECT, store().id);
    await open(chatHref(DIRECT));
    onRequest = (path) =>
      path === "chat/mark-read"
        ? Promise.resolve(new Response("{}", { status: 500 }))
        : undefined;
    await receive();
    await ring();
    expect(number()).toBe("");
    await tick(500);
    expect(number()).toBe("1");
  });

  it("keeps the row while somebody acting as the person looks at it", async () => {
    impersonated = true;
    const first = store({ conversationId: ACME, author: me });
    reads.set(first.id, first.id);
    await open(chatHref(ACME, { threadId: first.id }));
    await receive({ conversationId: ACME, rootId: first.id });
    await ring();
    expect(shown()).toEqual({ unread: "1", rows: 1 });
    await tick(2000);
    expect(shown()).toEqual({ unread: "1", rows: 1 });
    expect(sent("chat/mark-thread-read")).toEqual([]);
  });

  it("keeps the row of another place", async () => {
    reads.set(DIRECT, store().id);
    await open(chatHref(DIRECT));
    const first = store({ conversationId: ACME, author: me });
    await receive({ conversationId: ACME, rootId: first.id });
    await ring();
    expect(titles()).toEqual(["Dana Example: 1 new reply"]);
  });
});

describe("the words", () => {
  const notice = (over: Partial<ChatNotice>): ChatNotice => ({
    id: "row",
    type: "chat_direct",
    href: chatHref(DIRECT),
    createdAt: new Date(NOON).toISOString(),
    conversation: about(DIRECT),
    rootId: null,
    messageId: uuid(1),
    people: [DANA],
    peopleCount: 1,
    count: 1,
    ...over,
  });
  const group = {
    ...about(DIRECT),
    people: [DANA, ELI],
    deletedCount: 1,
  };
  async function rowOf(
    over: Partial<ChatNotice>,
    locale: (typeof locales)[number] = "en"
  ) {
    onRequest = async (path) =>
      path === "notifications/list-notifications"
        ? Response.json([notice(over)])
        : undefined;
    client.clear();
    const catalog = (await import(`../messages/${locale}.json`)).default;
    await act(async () => {
      root.render(
        <IntlProvider
          key={locale}
          locale={locale}
          messages={catalog}
          timeZone="UTC"
          onError={(error) => {
            throw error;
          }}
        >
          <QueryClientProvider client={client}>
            <React.Suspense>
              <header>
                <NotificationBell userId={me.id} impersonated={false} />
              </header>
            </React.Suspense>
          </QueryClientProvider>
        </IntlProvider>
      );
    });
    await tick();
    await tick();
    if (!popup()) await openBell();
    const [row] = bellRows();
    return {
      title: row?.querySelector("[data-slot=title]")?.textContent,
      detail: row
        ?.querySelector("[data-slot=detail]")
        ?.textContent?.replace(/·[^·]*$/, ""),
      icon: row?.querySelector("svg")?.getAttribute("class"),
    };
  }

  it.each<[Partial<ChatNotice>, string, string, string]>([
    [
      {},
      "Dana Example: 1 new message",
      "Direct conversation",
      "message-square",
    ],
    [
      { rootId: uuid(2), count: 2 },
      "Dana Example: 2 new replies",
      "Thread · Direct conversation",
      "message-square",
    ],
    [
      { people: [DANA, ELI], peopleCount: 2, count: 5, conversation: group },
      "Dana Example and Eli Example: 5 new messages",
      "Dana Example, Eli Example, Deleted user",
      "message-square",
    ],
    [
      { people: [DANA, ELI], peopleCount: 3, count: 5, conversation: group },
      "Dana Example and 2 others: 5 new messages",
      "Dana Example, Eli Example, Deleted user",
      "message-square",
    ],
    [
      // The other one's account was deleted.
      { peopleCount: 2, count: 2, conversation: group },
      "Dana Example and 1 other: 2 new messages",
      "Dana Example, Eli Example, Deleted user",
      "message-square",
    ],
    [
      {
        people: [],
        conversation: { ...about(DIRECT), people: [], deletedCount: 1 },
      },
      "Deleted user: 1 new message",
      "Direct conversation",
      "message-square",
    ],
    [
      { count: 100 },
      "Dana Example: more than 99 new messages",
      "Direct conversation",
      "message-square",
    ],
    [
      { type: "chat_reply", rootId: uuid(2), conversation: about(ACME) },
      "Dana Example: 1 new reply",
      "Thread · ACME Portal",
      "message-square-reply",
    ],
    [
      { type: "chat_mention", conversation: about(GENERAL) },
      "Dana Example mentioned you",
      "General",
      "at-sign",
    ],
    [
      {
        type: "chat_mention",
        conversation: about(ACME),
        people: [DANA, ELI],
        peopleCount: 4,
        count: 100,
      },
      "Dana Example and 3 others mentioned you more than 99 times",
      "ACME Portal",
      "at-sign",
    ],
    [
      // Not everybody who replied mentioned them.
      {
        type: "chat_mention",
        conversation: about(ACME),
        rootId: uuid(2),
        people: [DANA, ELI],
        peopleCount: 2,
        count: 5,
      },
      "You were mentioned · Dana Example and Eli Example: 5 new replies",
      "Thread · ACME Portal",
      "at-sign",
    ],
  ])("%#: %o", async (over, title, detail, icon) => {
    const row = await rowOf(over);
    expect(row.title).toBe(title);
    expect(row.detail).toBe(detail);
    expect(row.icon?.split(" ")).toContain(`lucide-${icon}`);
  });

  it("are there in every language, for every number", async () => {
    for (const locale of locales) {
      for (const count of [1, 2, 3, 11, 99, 100]) {
        for (const over of [
          {},
          { rootId: uuid(2) },
          { type: "chat_mention" as const, conversation: about(ACME) },
          {
            type: "chat_mention" as const,
            conversation: about(ACME),
            rootId: uuid(2),
          },
        ]) {
          const { title } = await rowOf(
            { ...over, count, people: [DANA, ELI], peopleCount: count },
            locale
          );
          expect(title).toContain("Dana Example");
          expect(title).not.toMatch(/[{}<>#]|chat_|undefined/);
        }
      }
    }
  });

  it.each([
    [1, "رسالة جديدة", "رد جديد", ""],
    [2, "رسالتان جديدتان", "ردان جديدان", " مرتين"],
    [3, "3 رسائل جديدة", "3 ردود جديدة", " 3 مرات"],
    [11, "11 رسالة جديدة", "11 ردًا جديدًا", " 11 مرة"],
    [100, "أكثر من 99 رسالة جديدة", "أكثر من 99 ردًا جديدًا", " أكثر من 99 مرة"],
  ])(
    "have the right form in Arabic for %i",
    async (count, direct, replies, times) => {
      const titleOf = async (over: Partial<ChatNotice>) =>
        (await rowOf({ ...over, count }, "ar")).title;
      expect(await titleOf({})).toBe(`Dana Example: ${direct}`);
      expect(await titleOf({ rootId: uuid(2) })).toBe(
        `Dana Example: ${replies}`
      );
      expect(
        await titleOf({ type: "chat_mention", conversation: about(ACME) })
      ).toBe(`أشار Dana Example إليك${times}`);
    }
  );

  it("are natural in Indonesian", async () => {
    const some = { people: [DANA, ELI], peopleCount: 3, count: 5 };
    expect((await rowOf(some, "id")).title).toBe(
      "Dana Example dan 2 lainnya: 5 pesan baru"
    );
    expect(
      (
        await rowOf(
          { ...some, type: "chat_mention", conversation: about(ACME) },
          "id"
        )
      ).title
    ).toBe("Dana Example dan 2 lainnya menyebut Anda 5 kali");
  });

  it("keeps a name apart from the text around it, whatever its script", async () => {
    await rowOf({ people: [person("x", "دانا")], count: 5 });
    const name = bellRows()[0]?.querySelector("[data-slot=title] bdi");
    expect(name?.textContent).toBe("دانا");
  });

  it("never groups rows of chat", async () => {
    onRequest = async (path) =>
      path === "notifications/list-notifications"
        ? Response.json([notice({ id: "a" }), notice({ id: "b" })])
        : undefined;
    await open();
    expect(bellRows()).toHaveLength(2);
    expect(popup()?.textContent).not.toContain("×");
  });
});
