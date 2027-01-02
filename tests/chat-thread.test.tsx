// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/react-query";
import type { Editor } from "@tiptap/react";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import type {
  ChatConversationSummary,
  ChatMessage,
  ChatPerson,
  ChatSystem,
} from "@/lib/chat/types";
import { chatHref } from "@/lib/nav-path";
import { chatConversationsQuery, chatThreadsQuery } from "@/web/api/chat";
import { bootstrapQuery } from "@/web/api/session";
import { forgetChatDrafts } from "@/web/components/chat/chat-drafts";
import { applyChatEvent, catchUpChat } from "@/web/components/chat/chat-live";
import { ChatPage } from "@/web/components/chat/chat-page";
import { openAtUnread } from "@/web/components/chat/open-at-unread";
import { queryClient as client, ME_QUERY_KEY } from "@/web/query-client";
import messages from "../messages/en.json";
import indonesian from "../messages/id.json";

// Threads, reactions, the message menu, editing, deleting and mute, over a
// small server behind fetch. Every row is on screen: where lists scroll to is
// tested in chat-page.test.tsx.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** The address, and who shows it. */
const router = vi.hoisted(() => ({
  href: "/chat",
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
        router.push(href ?? "");
      }}
      {...rest}
    />
  ),
}));
/** A text on which the renderer gives up. */
const UNSHOWABLE = "**unshowable**";
vi.mock("@/components/markdown", async (original) => {
  const real = await original<typeof import("@/components/markdown")>();
  return {
    ...real,
    Markdown: (props: React.ComponentProps<typeof real.Markdown>) => {
      if (props.content.includes("**unshowable**")) {
        throw new RangeError("Maximum call stack size exceeded");
      }
      return <real.Markdown {...props} />;
    },
  };
});
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));
// The real one draws only what fits, which is nothing here.
vi.mock("@/components/reaction-picker", () => ({
  default: ({ onSelect }: { onSelect: (emoji: string) => void }) => (
    <button type="button" onClick={() => onSelect("🎉")}>
      Pick party
    </button>
  ),
}));

const t = messages.chat;
const uuid = (n: number) =>
  `01900000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const GENERAL = uuid(0xa1);
const ACME = uuid(0xb1);
const NOON = Date.parse("2027-01-04T12:00:00.000Z");

const person = (id: string, name: string): ChatPerson => ({
  id,
  name,
  image: null,
  status: null,
});
const ALICE = person("alice", "Alice Example");
const BOB = person("bob", "Bob Example");

// Never starts over: the client remembers what it has seen.
let nextId = 0x9000;
let nextUser = 1;
let me: ChatPerson;
let stored: ChatMessage[];
let conversations: ChatConversationSummary[];
/** The followed threads: how far each is read. */
let follows: Map<string, string | null>;
let requests: { path: string; json: Record<string, unknown> }[];
/** Where the person may create issues. */
let writable: { id: string; name: string; key: string }[];
/** Paths that are refused, and how. */
let refusals: Map<string, () => Response>;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function store(over: Partial<ChatMessage> = {}): ChatMessage {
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
    createdAt: new Date(NOON + stored.length * 60_000).toISOString(),
    editedAt: null,
    deleted: false,
    files: [],
    reactions: [],
    replies: null,
    following: false,
    ...over,
  };
  stored.push(message);
  return message;
}
const reply = (to: ChatMessage, over: Partial<ChatMessage> = {}) =>
  store({ rootId: to.id, author: BOB, ...over });

const repliesTo = (id: string) => stored.filter((m) => m.rootId === id);
/** As the server answers: the replies counted, and whether it is followed. */
const seen = (message: ChatMessage): ChatMessage => {
  const replies = repliesTo(message.id);
  return {
    ...message,
    following: follows.has(message.rootId ?? message.id),
    replies: replies.length
      ? {
          count: replies.length,
          lastAt: replies.at(-1)?.createdAt ?? null,
          authors: [BOB],
        }
      : null,
  };
};
const unreadIn = (rootId: string) =>
  repliesTo(rootId).filter(
    (m) => m.id > (follows.get(rootId) ?? "") && m.author?.id !== me.id
  ).length;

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
    messages: all.slice(start, end).map(seen),
    hasOlder: start > 0,
    hasNewer: end < all.length,
  };
}

/** Null answers 404. */
function answer(
  path: string,
  query: URLSearchParams,
  json: Record<string, unknown>
): unknown {
  const target = stored.find((m) => m.id === (json.id ?? query.get("id")));
  switch (path) {
    case "/api/me":
      return client.getQueryData(ME_QUERY_KEY);
    case "list-conversations":
      return conversations;
    case "list-people":
      return [ALICE, BOB];
    case "get-messages":
      return pageOf(
        stored.filter(
          (m) => m.conversationId === query.get("conversationId") && !m.rootId
        ),
        query
      );
    case "get-message":
      return target ? seen(target) : null;
    case "get-thread": {
      const rootId = query.get("rootId") ?? "";
      const first = stored.find((m) => m.id === rootId && !m.rootId);
      return (
        first && {
          root: seen(first),
          ...pageOf(repliesTo(rootId), query),
          lastReadId: follows.get(rootId) ?? null,
        }
      );
    }
    case "list-threads": {
      const threads = [...follows.keys()].flatMap((id) => {
        const first = stored.find((m) => m.id === id);
        const last = repliesTo(id).at(-1);
        return first && last
          ? {
              root: seen(first),
              conversationId: first.conversationId,
              unread: unreadIn(id),
              lastReplyAt: last.createdAt,
            }
          : [];
      });
      threads.sort((a, b) => Number(b.unread > 0) - Number(a.unread > 0));
      return { threads, next: null };
    }
    case "send-message": {
      const rootId = (json.rootId as string | undefined) ?? null;
      const sent = store({
        conversationId: json.conversationId as string,
        body: json.body as string,
        nonce: json.nonce as string,
        rootId,
        author: me,
      });
      if (rootId) follows.set(rootId, sent.id);
      return seen(sent);
    }
    case "edit-message":
      if (!target) return null;
      Object.assign(target, {
        body: json.body,
        editedAt: new Date(NOON).toISOString(),
      });
      return seen(target);
    case "delete-message": {
      if (!target) return null;
      if (repliesTo(target.id).length > 0) {
        Object.assign(target, { body: null, deleted: true, reactions: [] });
        return { removed: false };
      }
      stored = stored.filter((m) => m !== target);
      return { removed: true };
    }
    case "add-reaction":
    case "remove-reaction":
      if (!target) return null;
      target.reactions = target.reactions.filter((r) => r.emoji !== json.emoji);
      if (path === "add-reaction") {
        target.reactions.push({
          emoji: json.emoji as string,
          count: 1,
          mine: true,
          names: [me.name],
        });
      }
      return target.reactions;
    case "mark-thread-read":
      if (follows.has(json.rootId as string)) {
        follows.set(json.rootId as string, json.messageId as string);
      }
      return { success: true };
    case "set-muted":
      conversations = conversations.map((c) =>
        c.id === json.conversationId
          ? { ...c, muted: json.muted as boolean, unread: false }
          : c
      );
      return { success: true };
    case "/api/home/issue-projects":
      return writable;
    case "/api/knowledge/tree":
      return [];
    case "/api/issues/create-issue":
      return { success: true, data: { id: uuid(0xe1) } };
    case "/api/issues/get-issue-form-options":
      return { environments: [], users: [], labels: [], parents: [] };
    default:
      return { success: true };
  }
}

/** Requests to a path wait until the returned function lets them through. */
function holdBack(path: string, count = Infinity): () => Promise<void> {
  const working = globalThis.fetch;
  let left = count;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (input.includes(path) && left-- > 0) await held;
    return working(input, init);
  });
  return async () => {
    release();
    await tick(300);
  };
}
/** Requests like this one are never answered; they end by being given up. */
function neverAnswer(path: string): void {
  const working = globalThis.fetch;
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
    const answered = working(input, init);
    if (!input.includes(path)) return answered;
    return new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(init.signal?.reason)
      );
    });
  });
  // The real one does not follow the test's clock.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const giveUp = new AbortController();
    setTimeout(
      () => giveUp.abort(new DOMException("Timed out", "TimeoutError")),
      ms
    );
    return giveUp.signal;
  });
}
/** An answer nobody worded for the reader. */
const broken = () =>
  Response.json({ error: "Internal Server Error" }, { status: 500 });
/** A refusal the server words for the reader. */
const refusal = () =>
  Response.json(
    { error: "Please wait.", code: "chatRateLimited" },
    {
      status: 429,
    }
  );

const sent = (path: string) =>
  requests.filter((r) => r.path === path).map((r) => r.json);

const tick = (ms = 10) => act(() => vi.advanceTimersByTimeAsync(ms));

function Page() {
  const [href, setHref] = React.useState(router.href);
  router.show = () => setHref(router.href);
  const query = new URL(href, "http://localhost").searchParams;
  return (
    <ChatPage
      conversationId={query.get("c")}
      threadId={query.get("t")}
      messageId={query.get("m")}
    />
  );
}

const branded = (catalog: typeof messages) =>
  applyBranding(catalog, {
    appName: "Menara",
    companyName: null,
    allowedEmailDomain: "example.com",
  });
/** The language of the page. */
let language: { locale: string; messages: typeof messages };

async function open(href: string) {
  router.href = href;
  await act(async () => {
    root.render(
      <IntlProvider {...language} timeZone="UTC">
        <QueryClientProvider client={client}>
          <React.Suspense>
            <Page />
          </React.Suspense>
        </QueryClientProvider>
      </IntlProvider>
    );
    // Shown already: it goes there.
    router.show();
  });
  await tick();
  await tick();
  await tick(100);
}
const openChannel = () => open(chatHref(GENERAL));
const openThread = (id: string, messageId?: string) =>
  open(chatHref(GENERAL, { threadId: id, messageId }));

function signIn({ orgRole = "engineer", impersonated = false } = {}) {
  client.setQueryData(ME_QUERY_KEY, {
    user: { ...me, email: "me@example.com" },
    session: { impersonated },
    orgRole,
  });
}

/** In the same tab, without a reload. */
const signInBob = () =>
  act(async () => {
    client.setQueryData(ME_QUERY_KEY, {
      user: { ...BOB, email: "bob@example.com" },
      session: { impersonated: false },
      orgRole: "engineer",
    });
  });

const main = () => container.querySelector("main") as HTMLElement;
const pane = () =>
  container.querySelector<HTMLElement>('section[data-slot="chat-thread"]');
const named = (
  name: string,
  within: ParentNode = document,
  selector = "button, a, [role^=menuitem]"
) =>
  [...within.querySelectorAll<HTMLElement>(selector)].find(
    (e) => (e.getAttribute("aria-label") ?? e.textContent) === name
  );
const messageOf = (id: string, within: ParentNode = container) =>
  within.querySelector<HTMLElement>(`article[data-message="${id}"]`);
const box = (within: ParentNode = main()) =>
  within.querySelector(
    '[data-slot="chat-composer"] .ProseMirror'
  ) as HTMLElement & { editor: Editor };
const editorBox = () =>
  container.querySelector(
    '[data-slot="message-editor"] .ProseMirror'
  ) as HTMLElement & { editor: Editor };

async function click(element: Element | undefined | null) {
  expect(element).toBeTruthy();
  await act(async () => {
    (element as HTMLElement).focus();
    element?.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true })
    );
    await vi.advanceTimersByTimeAsync(20);
  });
  await tick(300);
}
async function press(
  element: Element,
  key: string,
  init: KeyboardEventInit = {}
) {
  const event = new KeyboardEvent("keydown", {
    key,
    ...init,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => {
    element.dispatchEvent(event);
    await vi.advanceTimersByTimeAsync(20);
  });
  await tick(300);
}
async function write(into: { editor: Editor }, text: string) {
  await act(async () => {
    into.editor.commands.setContent(text);
    await vi.advanceTimersByTimeAsync(400);
  });
}
async function rightClick(element: Element) {
  await act(async () => {
    element.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: 2,
      })
    );
    await vi.advanceTimersByTimeAsync(20);
  });
  await tick(300);
}
const items = () =>
  [...document.querySelectorAll('[role^="menuitem"]')].map(
    (e) => e.textContent
  );
/** Picks from a message's ⋯ menu. */
async function choose(id: string, item: string, within?: ParentNode) {
  await click(named(t.messageActions, messageOf(id, within) as HTMLElement));
  await click(named(item));
}
/** What happened elsewhere comes in over the live stream. */
async function event(
  message: Pick<ChatMessage, "id" | "rootId" | "conversationId">,
  change: "message" | "removed" = "message"
) {
  await act(async () => {
    void applyChatEvent(client, {
      conversationId: message.conversationId,
      messageId: message.id,
      rootId: message.rootId,
      change,
      affectsUnread: true,
    });
    await vi.advanceTimersByTimeAsync(20);
  });
}

beforeEach(() => {
  language = { locale: "en", messages: branded(messages) };
  vi.useFakeTimers({ now: NOON + 60 * 60_000 });
  localStorage.clear();
  forgetChatDrafts();
  stored = [];
  follows = new Map();
  requests = [];
  refusals = new Map();
  writable = [];
  me = person(`viewer-${nextUser++}`, "Mia Example");
  conversations = [
    {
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
    },
  ];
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
    const path = url.pathname.replace("/api/chat/", "");
    const json = init?.body ? JSON.parse(String(init.body)) : {};
    requests.push({ path, json });
    const refused = refusals.get(path);
    if (refused) return refused();
    const body = answer(path, url.searchParams, json) ?? null;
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

describe("a thread", () => {
  it("opens from the reply count, beside the channel, and closes again", async () => {
    const first = store();
    const answered = reply(first);
    await openChannel();
    const count = [...main().querySelectorAll("a")].find((a) =>
      a.textContent?.includes("1 reply")
    );
    await click(count);
    expect(router.href).toBe(chatHref(GENERAL, { threadId: first.id }));
    expect(messageOf(first.id, pane() as HTMLElement)).not.toBeNull();
    expect(messageOf(answered.id, pane() as HTMLElement)).not.toBeNull();
    expect(messageOf(answered.id, main())).toBeNull();
    expect(pane()?.contains(document.activeElement)).toBe(true);
    await click(named(t.closeThread));
    expect(router.href).toBe(chatHref(GENERAL));
    expect(pane()).toBeNull();
    expect(document.activeElement).toBe(messageOf(first.id));
  });

  it("opens from the menu, and is asked for again at its reply box", async () => {
    const first = store();
    await openChannel();
    await choose(first.id, t.writeReply);
    expect(router.href).toBe(chatHref(GENERAL, { threadId: first.id }));
    const reply = box(pane() as HTMLElement);
    expect(document.activeElement).toBe(reply);
    act(() => reply.blur());
    await choose(first.id, t.writeReply, main());
    expect(document.activeElement).toBe(reply);
  });

  it("does not open the channel anew", async () => {
    const [first, second] = [store(), store()];
    reply(first);
    await open(chatHref(GENERAL, { messageId: second.id }));
    const row = messageOf(second.id);
    await click(main().querySelector('a[href*="t="]'));
    await click(named(t.closeThread));
    expect(messageOf(second.id)).toBe(row);
  });

  it("is restored by its address, at the reply a link points at", async () => {
    const first = store();
    const replies = Array.from({ length: 120 }, () => reply(first));
    const target = replies[10] as ChatMessage;
    await openThread(first.id, target.id);
    await tick(100);
    const shown = messageOf(target.id, pane() as HTMLElement);
    expect(shown?.hasAttribute("data-highlighted")).toBe(true);
    // The first message only shows once nothing is missing below it.
    expect(messageOf(first.id, pane() as HTMLElement)).not.toBeNull();
  });

  it("sends replies under its message", async () => {
    const first = store();
    await openThread(first.id);
    const reply = box(pane() as HTMLElement);
    await write(reply, "On it");
    await press(reply, "Enter");
    expect(sent("send-message")).toMatchObject([
      { conversationId: GENERAL, rootId: first.id, body: "On it" },
    ]);
    expect(pane()?.textContent).toContain("On it");
    expect(messageOf(first.id, main())?.textContent).toContain("1 reply");
  });

  it("is read by opening it, not by opening its channel", async () => {
    const first = store();
    const read = reply(first);
    const missed = [reply(first), reply(first)];
    follows.set(first.id, read.id);
    await openChannel();
    await tick(1000);
    expect(sent("mark-read")).toHaveLength(1);
    expect(sent("mark-thread-read")).toEqual([]);
    await openThread(first.id);
    const line = pane()?.querySelector<HTMLElement>("[data-first-unread]");
    expect(line?.dataset.messageId).toBe(missed[0]?.id);
    await tick(1000);
    expect(sent("mark-thread-read")).toEqual([
      { rootId: first.id, messageId: missed[1]?.id },
    ]);
  });

  it("has the New line at what is missed now, not at an earlier visit", async () => {
    const first = store();
    follows.set(first.id, reply(first).id);
    await openThread(first.id);
    await tick(1000);
    await openChannel();
    const missed = reply(first);
    await event(missed);
    await openThread(first.id);
    expect(
      pane()?.querySelector<HTMLElement>("[data-first-unread]")?.dataset
        .messageId
    ).toBe(missed.id);
  });

  it("marks nothing before the first missed one is loaded", async () => {
    const first = store();
    const replies = Array.from({ length: 80 }, () => reply(first));
    follows.set(first.id, replies[9]?.id ?? null);
    const working = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
      input.includes("get-thread") && input.includes("before=")
        ? broken()
        : working(input, init)
    );
    await openThread(first.id);
    await tick(20_000);
    expect(pane()?.textContent).toContain(replies.at(-1)?.body);
    expect(sent("mark-thread-read")).toEqual([]);
    vi.stubGlobal("fetch", working);
    await click(named(t.retry, pane() as HTMLElement));
    await tick(1000);
    expect(
      pane()?.querySelector<HTMLElement>("[data-first-unread]")?.dataset
        .messageId
    ).toBe(replies[10]?.id);
    expect(sent("mark-thread-read")).not.toEqual([]);
  });

  it("counts a reply from just now as past", async () => {
    const first = store();
    reply(first);
    follows.set(first.id, null);
    await openChannel();
    await tick(30_000);
    reply(first, { createdAt: new Date(Date.now()).toISOString() });
    await event(first);
    await tick(100);
    expect(messageOf(first.id)?.textContent).toContain("2 replies · last now");
    await open(chatHref("threads"));
    await tick(30_000);
    reply(first, { createdAt: new Date(Date.now()).toISOString() });
    await act(() =>
      client.invalidateQueries({ queryKey: ["chat", "threads"] })
    );
    await tick(100);
    expect(main().textContent).toContain("3 replies · last now");
  });

  it("marks nothing for somebody who does not follow it", async () => {
    const first = store();
    reply(first);
    await openThread(first.id);
    await tick(1000);
    expect(sent("mark-thread-read")).toEqual([]);
    expect(pane()?.querySelector("[data-first-unread]")).toBeNull();
  });

  it("shows not found in its place, and the channel stays usable", async () => {
    const first = store();
    await openThread(uuid(0x7777));
    expect(pane()?.textContent).toContain(t.threadGone);
    expect(box(pane() as HTMLElement)).toBeNull();
    expect(messageOf(first.id, main())).not.toBeNull();
    expect(box()).not.toBeNull();
  });

  it("is not found beside a channel it is not in", async () => {
    const other = store({ conversationId: ACME });
    await openThread(other.id);
    expect(pane()?.textContent).toContain(t.threadGone);
    expect(pane()?.textContent).not.toContain(other.body);
  });

  it("closes the reply box when its message is deleted", async () => {
    const first = store();
    reply(first, { body: "Still here" });
    await openThread(first.id);
    const writing = box(pane() as HTMLElement);
    expect(writing?.contains(document.activeElement)).toBe(true);
    Object.assign(first, { body: null, deleted: true });
    await event(first);
    await tick(100);
    expect(messageOf(first.id, pane() as HTMLElement)?.textContent).toContain(
      t.deleted
    );
    expect(pane()?.textContent).toContain("Still here");
    expect(pane()?.textContent).toContain(t.threadClosed);
    expect(box(pane() as HTMLElement)).toBeNull();
    // Not lost with the box.
    expect(pane()?.contains(document.activeElement)).toBe(true);
  });

  it("is not found once its message is gone, with the focus kept", async () => {
    const first = store({ author: me });
    await openThread(first.id);
    await choose(first.id, t.delete, pane() as HTMLElement);
    await click(named(t.delete, document, '[role="alertdialog"] button'));
    await tick(500);
    expect(pane()?.textContent).toContain(t.threadGone);
    expect(messageOf(first.id)).toBeNull();
    expect(pane()?.contains(document.activeElement)).toBe(true);
  });
});

describe("Threads", () => {
  const openThreads = () => open(chatHref("threads"));

  it("lists the followed ones, unread first, and opens them", async () => {
    const [read, unread] = [
      store({ body: "Release **2.4**" }),
      store({
        body: "Import failed",
        via: { channel: "mcp", client: "Editor" },
      }),
    ];
    follows.set(read.id, reply(read).id);
    reply(unread);
    follows.set(unread.id, null);
    await openThreads();
    const rows = [...main().querySelectorAll<HTMLElement>("li a")];
    expect(rows[0]?.textContent).toContain("Import failed");
    expect(rows[0]?.textContent).toContain("1 unread reply");
    expect(rows[0]?.textContent).toContain("via Editor");
    expect(rows[1]?.textContent).not.toContain("via");
    expect(rows[1]?.textContent).toContain("Release 2.4");
    expect(rows[1]?.textContent).not.toContain("unread");
    expect(container.querySelector("nav a")?.textContent).toContain(
      "1 unread reply"
    );
    await click(rows[0]);
    expect(router.href).toBe(chatHref(GENERAL, { threadId: unread.id }));
    expect(pane()?.textContent).toContain("Import failed");
  });

  it("says that a number that stopped at 99 is more", async () => {
    const roots = [store(), store()];
    for (let i = 0; i < 100; i++) reply(roots[0] as ChatMessage);
    for (let i = 0; i < 3; i++) reply(roots[1] as ChatMessage);
    for (const { id } of roots) follows.set(id, null);
    await openThreads();
    const rows = [...main().querySelectorAll("li a")].map((a) => a.textContent);
    expect(
      rows.some((r) => r?.endsWith("99+More than 99 unread replies"))
    ).toBe(true);
    expect(rows.some((r) => r?.endsWith("33 unread replies"))).toBe(true);
    expect(container.querySelector("nav a")?.textContent).toContain(
      "99+More than 102 unread replies"
    );
  });

  it("says so when there are none", async () => {
    await openThreads();
    expect(main().textContent).toContain(t.threadsEmpty);
    expect(container.querySelector("nav a")?.textContent).toBe(t.threads);
  });

  it("offers to load again after a failure", async () => {
    refusals.set("list-threads", () => new Response("{}", { status: 500 }));
    await openThreads();
    await tick(20_000);
    expect(main().textContent).toContain(t.threadsLoadFailed);
    refusals.clear();
    await click(named(t.retry, main()));
    await tick();
    expect(main().textContent).toContain(t.threadsEmpty);
  });

  it("keeps one whose message was deleted, and drops one that is gone", async () => {
    const [kept, gone] = [
      store({ body: null, deleted: true }),
      store({ body: "Short lived" }),
    ];
    for (const m of [kept, gone]) {
      reply(m);
      follows.set(m.id, null);
    }
    await openThreads();
    expect(main().querySelectorAll("li a")).toHaveLength(2);
    expect(main().textContent).toContain(t.deleted);
    stored = stored.filter((m) => m !== gone && m.rootId !== gone.id);
    await openThread(gone.id);
    await tick(5000);
    await openThreads();
    expect(main().querySelectorAll("li a")).toHaveLength(1);
  });
});

describe("the result of a deploy", () => {
  const RUN = "01900000-0000-7000-8000-00000000d001";
  const deploy = (over: Partial<ChatSystem> = {}): Partial<ChatMessage> => ({
    author: null,
    isSystem: true,
    body: "Production · acme-backend · v1.2.3",
    system: {
      type: "deploy",
      result: "failed",
      rollback: false,
      environment: "Production",
      component: "acme-backend",
      version: "v1.2.3",
      startedBy: { userId: ALICE.id, name: "Alice Example" },
      href: `/ACME/live/history/${RUN}`,
      ...over,
    },
  });
  beforeEach(() => {
    client.setQueryData(bootstrapQuery().queryKey, {
      appName: "Menara",
      logo: null,
    } as never);
  });

  it("is by Menara, in words and with a link to its run", async () => {
    const message = store(deploy());
    await openChannel();
    const shown = messageOf(message.id) as HTMLElement;
    expect(shown.textContent).toContain("Menara");
    expect(shown.textContent).not.toContain("Deleted user");
    expect(shown.textContent).toContain("Deploy failed");
    expect(shown.textContent).toContain("Production · acme-backend · v1.2.3");
    expect(shown.textContent).toContain("Started by Alice Example");
    expect(shown.querySelector(".brand-logo")).not.toBeNull();
    expect(named("View run", shown)?.getAttribute("href")).toBe(
      `/ACME/live/history/${RUN}`
    );
  });

  it("offers no way to a run that is gone", async () => {
    const message = store(deploy({ href: null }));
    await openChannel();
    const shown = messageOf(message.id) as HTMLElement;
    expect(named("View run", shown)).toBeUndefined();
    expect(shown.textContent).toMatch(/Started by Alice Example(?! ·)/);
  });

  it.each([
    [{ result: "success" }, "Deploy succeeded"],
    [{ result: "success", rollback: true }, "Rollback succeeded"],
    [{ result: "failed", rollback: true }, "Rollback failed"],
    [{ startedBy: null }, "Started automatically"],
    [{ startedBy: { userId: null, name: "octo" } }, "Started by octo"],
    [
      { startedBy: { userId: ALICE.id, name: null } },
      "Started by Deleted user",
    ],
    [{ startedBy: { userId: null, name: null } }, "Started by Deleted user"],
  ] as const)("says what %j is", async (over, words) => {
    const message = store(deploy(over));
    await openChannel();
    expect(messageOf(message.id)?.textContent).toContain(words);
  });

  it("is worded in the reader's language", async () => {
    language = { locale: "id", messages: branded(indonesian) };
    const message = store(deploy());
    await openChannel();
    const shown = messageOf(message.id)?.textContent;
    expect(shown).toContain("Deploy gagal");
    expect(shown).toContain("Dimulai oleh Alice Example");
  });

  it("starts anew each time, also right after another", async () => {
    store(deploy());
    const second = store(deploy());
    await openChannel();
    expect(messageOf(second.id)?.querySelector(".brand-logo")).not.toBeNull();
  });

  it("copies its words, and is for nobody to edit", async () => {
    const copied: string[] = [];
    vi.spyOn(navigator.clipboard, "writeText").mockImplementation(
      async (text) => void copied.push(text)
    );
    const message = store(deploy());
    signIn({ orgRole: "admin" });
    await openChannel();
    await rightClick(messageOf(message.id) as HTMLElement);
    expect(items()).toEqual([
      t.writeReply,
      messages.issues.addReaction,
      t.copyMessageLink,
      t.copyText,
      t.delete,
    ]);
    await click(named(t.copyText));
    expect(copied).toEqual([
      "Deploy failed: Production · acme-backend · v1.2.3. Started by Alice Example.",
    ]);
  });

  it("is the same in Threads and in its thread", async () => {
    const message = store(deploy());
    reply(message);
    follows.set(message.id, null);
    await open(chatHref("threads"));
    const row = main().querySelector("li a");
    expect(row?.textContent).toContain("Menara");
    expect(row?.textContent).toContain(
      "Deploy failed: Production · acme-backend · v1.2.3."
    );
    await openThread(message.id);
    expect(messageOf(message.id, pane() as HTMLElement)?.textContent).toContain(
      "Deploy failed"
    );
  });

  it("is still by Menara once it is deleted", async () => {
    const message = store({
      ...deploy(),
      system: null,
      body: null,
      deleted: true,
    });
    reply(message);
    follows.set(message.id, null);
    await openChannel();
    const inChannel = messageOf(message.id) as HTMLElement;
    expect(inChannel.querySelector(".brand-logo")).not.toBeNull();
    await open(chatHref("threads"));
    const inThreads = main().querySelector("li a");
    expect(inThreads?.querySelector(".brand-logo")).not.toBeNull();
    for (const shown of [inChannel, inThreads]) {
      expect(shown?.textContent).toContain("Menara");
      expect(shown?.textContent).toContain(t.deleted);
      expect(shown?.textContent).not.toContain("Deleted user");
    }
  });

  it("shows the body when it is of a type this tab does not know", async () => {
    const message = store({
      ...deploy(),
      system: { type: "backup" } as unknown as ChatSystem,
    });
    // What a server from before sends.
    const older = store({ ...deploy(), system: undefined as never });
    await openChannel();
    expect(messageOf(message.id)?.textContent).toContain("Menara");
    for (const { id } of [message, older]) {
      const shown = messageOf(id)?.textContent;
      expect(shown).toContain("Production · acme-backend · v1.2.3");
      expect(shown).not.toContain("Deploy failed");
    }
  });
});

describe("the message menu", () => {
  it("is the same on right-click and on ⋯", async () => {
    const own = store({ author: me });
    await openChannel();
    await click(named(t.messageActions, messageOf(own.id) as HTMLElement));
    const all = [
      t.writeReply,
      messages.issues.addReaction,
      t.copyMessageLink,
      t.copyText,
      t.edit,
      t.delete,
    ];
    expect(items()).toEqual(all);
    await press(document.activeElement as Element, "Escape");
    expect(items()).toEqual([]);
    await rightClick(messageOf(own.id)?.querySelector("p") as Element);
    expect(items()).toEqual(all);
  });

  it("offers Edit to the author and Delete also to an administrator", async () => {
    const other = store();
    await openChannel();
    await rightClick(messageOf(other.id) as HTMLElement);
    expect(items()).not.toContain(t.edit);
    expect(items()).not.toContain(t.delete);
    await press(document.activeElement as Element, "Escape");
    await act(async () => signIn({ orgRole: "admin" }));
    await rightClick(messageOf(other.id) as HTMLElement);
    expect(items()).not.toContain(t.edit);
    expect(items()).toContain(t.delete);
  });

  it("offers nothing the server refuses while impersonating", async () => {
    const own = store({
      author: me,
      reactions: [{ emoji: "👍", count: 1, mine: true, names: ["Mia"] }],
    });
    reply(own);
    signIn({ impersonated: true, orgRole: "admin" });
    await openThread(own.id);
    await rightClick(messageOf(own.id, main()) as HTMLElement);
    expect(items()).toEqual([t.copyMessageLink, t.copyText]);
    expect(container.textContent).toContain("👍");
    expect(container.querySelector('[data-slot="reaction-pill"]')).toBeNull();
    expect(named(messages.issues.addReaction, container)).toBeUndefined();
    expect(named(t.mute, container)).toBeUndefined();
    expect(named(t.conversationActions, container)).toBeUndefined();
    expect(container.querySelector(".ProseMirror")).toBeNull();
    await tick(1000);
    expect(
      requests.filter((r) => /^(mark|set|add|edit|delete)/.test(r.path))
    ).toEqual([]);
  });

  it("copies links to a message and to a reply, and the text", async () => {
    const copied: string[] = [];
    vi.spyOn(navigator.clipboard, "writeText").mockImplementation(
      async (text) => void copied.push(text)
    );
    const first = store({ body: "**Bold**" });
    const answered = reply(first);
    await openThread(first.id);
    await choose(first.id, t.copyMessageLink, main());
    await choose(first.id, t.copyText, main());
    await choose(answered.id, t.copyMessageLink, pane() as HTMLElement);
    const base = `${window.location.origin}/en`;
    expect(copied).toEqual([
      `${base}${chatHref(GENERAL, { messageId: first.id })}`,
      "**Bold**",
      `${base}${chatHref(GENERAL, {
        threadId: first.id,
        messageId: answered.id,
      })}`,
    ]);
  });
});

it("shows a message nested beyond reason as it was written", async () => {
  const body = `${"> - ".repeat(4_000)}deep\nsecond line`;
  const message = store({ body });
  await openChannel();
  const shown = messageOf(message.id) as HTMLElement;
  expect(shown.querySelector("blockquote, li")).toBeNull();
  expect(shown.textContent).toContain(body);
});

it("shows a message that cannot be rendered as plain text, alone", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const before = store({ body: "**Before**" });
  const body = `Secret ${UNSHOWABLE}\nsecond line`;
  const broken = store({ body });
  reply(broken, { body: "**An answer**" });
  const after = store({ body: "**After**" });
  await open(chatHref(GENERAL, { threadId: broken.id }));
  for (const within of [container, pane() as HTMLElement]) {
    const shown = messageOf(broken.id, within) as HTMLElement;
    expect(shown.textContent).toContain(body);
    expect(shown.querySelector("[data-markdown]")).toBeNull();
  }
  expect(pane()?.textContent).toContain("An answer");
  for (const message of [before, after]) {
    expect(
      messageOf(message.id)?.querySelector("[data-markdown]")
    ).not.toBeNull();
  }
  expect(logged).toHaveBeenCalled();
  expect(logged.mock.calls.flat().map(String).join()).toContain("RangeError");
  expect(logged.mock.calls.flat().map(String).join()).not.toContain("Secret");

  // An edit is rendered anew.
  stored = stored.map((m) =>
    m.id === broken.id ? { ...m, body: "**Repaired**" } : m
  );
  await event(broken);
  const shown = messageOf(broken.id) as HTMLElement;
  expect(shown.querySelector("[data-markdown]")?.textContent).toBe("Repaired");
});

describe("an issue from a message", () => {
  const CREATE = messages.issues.create;
  const PORTAL = { id: "p1", name: "ACME Portal", key: "ACME" };
  const BETA = { id: "p2", name: "BETA Portal", key: "BETA" };
  const DIRECT = uuid(0xc1);
  const channelOf = (
    over: Partial<ChatConversationSummary>
  ): ChatConversationSummary => ({
    ...(conversations[0] as ChatConversationSummary),
    ...over,
  });
  const link = (message: ChatMessage) =>
    `[Message in chat](${window.location.origin}/en${chatHref(
      message.conversationId,
      { threadId: message.rootId, messageId: message.id }
    )})`;
  const dialog = () =>
    document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
  const title = () =>
    dialog().querySelector<HTMLTextAreaElement>(
      `textarea[aria-label="${messages.issues.titleLabel}"]`
    ) as HTMLTextAreaElement;
  const description = () =>
    dialog().querySelector(".ProseMirror") as HTMLElement & { editor: Editor };
  const type = (value: string) =>
    act(async () => {
      const field = title();
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value"
      )?.set?.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const created = () => sent("/api/issues/create-issue").map((j) => j.data);
  const offered = async (message: ChatMessage, within?: ParentNode) => {
    await rightClick(messageOf(message.id, within) as HTMLElement);
    const all = items();
    await press(document.activeElement as Element, "Escape");
    return all.includes(CREATE);
  };

  beforeEach(() => {
    conversations = [
      ...conversations,
      channelOf({ id: ACME, kind: "project", project: PORTAL }),
      channelOf({ id: DIRECT, kind: "direct", people: [BOB] }),
    ];
    writable = [PORTAL, BETA];
  });

  it("is offered in a project's channel to who may create one there", async () => {
    const message = store({ conversationId: ACME });
    await open(chatHref(ACME));
    expect(await offered(message)).toBe(true);
    writable = [BETA];
    await act(() => client.invalidateQueries());
    await tick(100);
    expect(await offered(message)).toBe(false);
  });

  it("is offered in General to who may create one anywhere", async () => {
    const message = store();
    await openChannel();
    expect(await offered(message)).toBe(true);
    writable = [];
    await act(() => client.invalidateQueries());
    await tick(100);
    expect(await offered(message)).toBe(false);
  });

  it("is not offered in a direct conversation, for a deleted message or while impersonating", async () => {
    const direct = store({ conversationId: DIRECT });
    await open(chatHref(DIRECT));
    expect(await offered(direct)).toBe(false);
    const deleted = store({ deleted: true, body: null });
    reply(deleted);
    const message = store();
    await openChannel();
    expect(await offered(deleted)).toBe(false);
    expect(await offered(message)).toBe(true);
    await act(async () => signIn({ impersonated: true, orgRole: "admin" }));
    expect(await offered(message)).toBe(false);
  });

  it("starts with the message's words and a link to it, in the channel's project", async () => {
    const message = store({
      conversationId: ACME,
      body: "**Import** fails\n\n[@Bob Example](/people/01900000-0000-7000-8000-000000000b0b) saw it.",
    });
    await open(chatHref(ACME));
    await choose(message.id, CREATE);
    expect(title().value).toBe("Import fails");
    expect(description().textContent).toBe(
      "Import failsBob Example saw it.Message in chat"
    );
    expect(created()).toEqual([]);
    await click(named(CREATE, dialog()));
    expect(created()).toMatchObject([
      {
        projectId: PORTAL.id,
        title: "Import fails",
        description: `**Import** fails\n\nBob Example saw it.\n\n${link(message)}`,
      },
    ]);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(messageOf(message.id));
    expect(sent("send-message")).toEqual([]);
  });

  it("links to a reply in its thread, and leaves files where they are", async () => {
    const first = store({ conversationId: ACME });
    const file = {
      id: uuid(0xf1),
      name: "report.pdf",
      contentType: "application/pdf",
      size: 10,
      width: null,
      height: null,
    };
    const answered = reply(first, {
      conversationId: ACME,
      body: "",
      files: [file],
    });
    await open(chatHref(ACME, { threadId: first.id }));
    await choose(answered.id, CREATE, pane() as HTMLElement);
    expect(title().value).toBe("report.pdf");
    await click(named(CREATE, dialog()));
    expect(created()).toMatchObject([
      { title: "report.pdf", description: link(answered) },
    ]);
  });

  it("creates nothing on cancel", async () => {
    const message = store({ conversationId: ACME });
    await open(chatHref(ACME));
    await choose(message.id, CREATE);
    await press(title(), "Escape");
    expect(dialog()).toBeNull();
    expect(created()).toEqual([]);
    // Where the focus goes: e2e/chat-work.spec.ts.
  });

  it("leaves the project to the person in General", async () => {
    const message = store();
    await openChannel();
    await choose(message.id, CREATE);
    expect((named(CREATE, dialog()) as HTMLButtonElement).disabled).toBe(true);
    expect(sent("/api/issues/get-issue-form-options")).toEqual([]);
    await click(
      [...dialog().querySelectorAll("button")].find((b) =>
        b.textContent?.includes(messages.issues.project)
      )
    );
    await click(
      [...document.querySelectorAll('[role="option"]')].find((o) =>
        o.textContent?.includes(BETA.name)
      )
    );
    await click(named(CREATE, dialog()));
    expect(created()).toMatchObject([{ projectId: BETA.id }]);
  });

  it("is in the only project there is, in General too", async () => {
    writable = [BETA];
    const message = store();
    await openChannel();
    await choose(message.id, CREATE);
    await click(named(CREATE, dialog()));
    expect(created()).toMatchObject([{ projectId: BETA.id }]);
  });

  it("keeps what is typed when something happens in the channel", async () => {
    const message = store({ conversationId: ACME });
    await open(chatHref(ACME));
    await choose(message.id, CREATE);
    await type("My own words");
    store({ conversationId: ACME, author: BOB });
    await event(message);
    writable = [PORTAL, BETA, { id: "p3", name: "New", key: "NEW" }];
    await act(() => client.invalidateQueries());
    await tick(100);
    expect(title().value).toBe("My own words");
    stored = stored.filter((m) => m !== message);
    await event(message, "removed");
    expect(title().value).toBe("My own words");
  });

  it("has the words of a message by Menara, and a link to its run", async () => {
    language = { locale: "id", messages: branded(indonesian) };
    const message = store({
      conversationId: ACME,
      author: null,
      isSystem: true,
      body: "Production · acme-backend · v1.2_3",
      system: {
        type: "deploy",
        result: "failed",
        rollback: false,
        environment: "Production",
        component: "acme-backend",
        version: "v1.2_3",
        startedBy: null,
        href: `/ACME/live/history/${uuid(0xd1)}`,
      },
    });
    await open(chatHref(ACME));
    await click(
      named(indonesian.chat.messageActions, messageOf(message.id) as Element)
    );
    await click(named(indonesian.issues.create));
    const words =
      "Deploy gagal: Production · acme-backend · v1.2_3. Dimulai otomatis.";
    expect(dialog().querySelector<HTMLTextAreaElement>("textarea")?.value).toBe(
      words
    );
    await click(named(indonesian.issues.create, dialog()));
    const at = `${window.location.origin}/id`;
    expect(created()).toMatchObject([
      {
        title: words,
        description: [
          words.replace("_", "\\_"),
          `[Lihat eksekusi](${at}/ACME/live/history/${uuid(0xd1)})`,
          `[Pesan di chat](${at}${chatHref(ACME, { messageId: message.id })})`,
        ].join("\n\n"),
      },
    ]);
  });

  it("has no link to a run that is gone", async () => {
    const message = store({
      conversationId: ACME,
      author: null,
      isSystem: true,
      body: "Production · acme-backend · v1.2.3",
      system: {
        type: "deploy",
        result: "failed",
        rollback: false,
        environment: "Production",
        component: "acme-backend",
        version: "v1.2.3",
        startedBy: null,
        href: null,
      },
    });
    await open(chatHref(ACME));
    await choose(message.id, CREATE);
    await click(named(CREATE, dialog()));
    expect(created()).toMatchObject([
      {
        description: `Deploy failed: Production · acme-backend · v1.2.3. Started automatically.\n\n${link(message)}`,
      },
    ]);
  });
});

describe("reactions", () => {
  it("are added from the menu, and taken back at once", async () => {
    const message = store();
    await openChannel();
    await choose(message.id, messages.issues.addReaction);
    await click(named("Pick party"));
    const pill = () =>
      messageOf(message.id)?.querySelector<HTMLElement>(
        '[data-slot="reaction-pill"]'
      );
    expect(sent("add-reaction")).toEqual([{ id: message.id, emoji: "🎉" }]);
    expect(pill()?.getAttribute("aria-pressed")).toBe("true");
    let answerIt = () => {};
    const working = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      await new Promise<void>((resolve) => {
        answerIt = resolve;
      });
      return working(input, init);
    });
    pill()?.focus();
    await click(pill());
    // The pill is gone, and the focus did not go with it.
    expect(messageOf(message.id)?.contains(document.activeElement)).toBe(true);
    expect(pill()).toBeNull();
    vi.stubGlobal("fetch", working);
    answerIt();
    await tick(100);
    expect(sent("remove-reaction")).toHaveLength(1);
    expect(pill()).toBeNull();
  });

  it("are not sent for the next person after a sign-out", async () => {
    const message = store({
      reactions: [
        { emoji: "👍", count: 1, mine: false, names: ["Bob"] },
        { emoji: "🎉", count: 1, mine: false, names: ["Bob"] },
      ],
    });
    await openChannel();
    const answerIt = holdBack("add-reaction", 1);
    const pills = messageOf(message.id)?.querySelectorAll(
      '[data-slot="reaction-pill"]'
    );
    await click(pills?.[0]);
    await click(pills?.[1]);
    await signInBob();
    await answerIt();
    expect(sent("add-reaction").map((r) => r.emoji)).toEqual(["👍"]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("go back when they cannot be saved", async () => {
    const message = store({
      reactions: [{ emoji: "👍", count: 1, mine: false, names: ["Bob"] }],
    });
    refusals.set("add-reaction", () => new Response("{}", { status: 500 }));
    await openChannel();
    const pill = messageOf(message.id)?.querySelector(
      '[data-slot="reaction-pill"]'
    );
    await click(pill);
    await tick(100);
    expect(pill?.getAttribute("aria-pressed")).toBe("false");
    expect(pill?.textContent).toBe("👍1");
    expect(toast.error).toHaveBeenLastCalledWith(
      messages.issues.reactionFailed
    );
    // A refusal says why.
    refusals.set("add-reaction", refusal);
    await click(pill);
    await tick(100);
    expect(toast.error).toHaveBeenLastCalledWith("Please wait.");
  });
});

describe("editing", () => {
  it("starts with ArrowUp in an empty box, at one's last message", async () => {
    const own = store({ author: me, body: "Frist" });
    store();
    await openChannel();
    await write(box(), "typing");
    await press(box(), "ArrowUp");
    expect(editorBox()).toBeNull();
    await write(box(), "");
    await press(box(), "ArrowUp");
    expect(messageOf(own.id)?.contains(editorBox())).toBe(true);
    expect(document.activeElement).toBe(editorBox());
    await write(editorBox(), "First");
    await press(editorBox(), "Enter");
    expect(sent("edit-message")).toEqual([{ id: own.id, body: "First" }]);
    expect(editorBox()).toBeNull();
    expect(messageOf(own.id)?.textContent).toContain("First");
    expect(messageOf(own.id)?.textContent).toContain(t.edited);
    expect(document.activeElement).toBe(box());
  });

  it("gives the focus back however late the editor goes", async () => {
    const own = store({ author: me, body: "One" });
    await openChannel();
    for (const fromBox of [false, true]) {
      for (const leave of [
        () => press(editorBox(), "Enter"),
        () => press(editorBox(), "Escape"),
        () => click(named(messages.common.cancel)),
      ]) {
        if (fromBox) await press(box(), "ArrowUp");
        else await choose(own.id, t.edit);
        await write(editorBox(), `${own.body} more`);
        // A frame that comes before React has taken the editor away.
        const frames = vi
          .spyOn(globalThis, "requestAnimationFrame")
          .mockImplementation((callback) => {
            callback(0);
            return 0;
          });
        await leave();
        frames.mockRestore();
        expect(editorBox()).toBeNull();
        expect(document.activeElement).toBe(
          fromBox ? box() : messageOf(own.id)
        );
      }
    }
  });

  it("keeps the text when saving fails", async () => {
    const own = store({ author: me, body: "Before" });
    refusals.set("edit-message", () => new Response("{}", { status: 500 }));
    await openChannel();
    await choose(own.id, t.edit);
    await write(editorBox(), "After");
    await click(named(messages.common.save));
    expect(editorBox().textContent).toBe("After");
    expect(messageOf(own.id)?.querySelector('[role="alert"]')).not.toBeNull();
    refusals.clear();
    await click(named(messages.common.save));
    expect(editorBox()).toBeNull();
    expect(messageOf(own.id)?.textContent).toContain("After");
  });

  it("is left with Escape, to the message it came from", async () => {
    const own = store({ author: me, body: "Before" });
    await openChannel();
    await choose(own.id, t.edit);
    await write(editorBox(), "After");
    await press(editorBox(), "Escape");
    expect(editorBox()).toBeNull();
    expect(sent("edit-message")).toEqual([]);
    expect(messageOf(own.id)?.textContent).toContain("Before");
    expect(document.activeElement).toBe(messageOf(own.id));
  });

  it("goes on while an input method composes", async () => {
    const own = store({ author: me, body: "Before" });
    await openChannel();
    await choose(own.id, t.edit);
    await write(editorBox(), "After");
    await press(editorBox(), "Escape", { isComposing: true });
    // Safari sends this one when the composition has just ended.
    await press(editorBox(), "Escape", { keyCode: 229 });
    expect(editorBox()?.textContent).toBe("After");
  });

  it("does not write an untouched text over a newer one", async () => {
    const own = store({ author: me, body: "Before" });
    await openChannel();
    await choose(own.id, t.edit);
    Object.assign(own, { body: "Changed elsewhere" });
    await event(own);
    await tick(100);
    await press(editorBox(), "Enter");
    expect(sent("edit-message")).toEqual([]);
    expect(editorBox()).toBeNull();
    expect(messageOf(own.id)?.textContent).toContain("Changed elsewhere");
  });

  it("does not save an empty text", async () => {
    const own = store({ author: me });
    await openChannel();
    await choose(own.id, t.edit);
    await write(editorBox(), "");
    await press(editorBox(), "Enter");
    expect(sent("edit-message")).toEqual([]);
    expect(editorBox()).not.toBeNull();
  });

  it("ends when the message is deleted meanwhile", async () => {
    const own = store({ author: me });
    await openChannel();
    await choose(own.id, t.edit);
    stored = [];
    await event(own, "removed");
    await tick(100);
    expect(editorBox()).toBeNull();
    expect(document.activeElement).toBe(box());
  });
});

describe("an edit, when its place is opened anew", () => {
  /** An own message with something changed in its editor, and one unread. */
  async function begin(where: "a conversation" | "a thread") {
    const first = store();
    const inThread = where === "a thread";
    const own = inThread
      ? reply(first, { author: me, body: "Before" })
      : store({ author: me, body: "Before" });
    if (inThread) {
      follows.set(first.id, own.id);
      await openThread(first.id);
    } else await openChannel();
    await choose(own.id, t.edit);
    // Left before the editor reported it.
    await act(async () => {
      editorBox().editor.commands.setContent("Half a sen", {
        contentType: "markdown",
      });
    });
    const missed = inThread ? reply(first) : store();
    if (!inThread) {
      conversations = conversations.map((c) =>
        c.id === GENERAL ? { ...c, unread: true, lastReadId: own.id } : c
      );
    }
    await event(missed);
    return { own, missed, rootId: inThread ? first.id : null };
  }
  const firstUnread = () =>
    container.querySelector<HTMLElement>("[data-first-unread]")?.dataset
      .messageId;

  for (const where of ["a conversation", "a thread"] as const) {
    it(`is kept in ${where} by the bell, which goes to the first unread one`, async () => {
      const { own, missed, rootId } = await begin(where);
      await act(async () => {
        openAtUnread(client, { conversationId: GENERAL, rootId });
      });
      await tick(100);
      expect(firstUnread()).toBe(missed.id);
      expect(messageOf(own.id)?.contains(editorBox())).toBe(true);
      expect(editorBox().textContent).toBe("Half a sen");
      expect(document.activeElement).not.toBe(editorBox());
      await press(editorBox(), "Enter");
      expect(sent("edit-message")).toEqual([
        { id: own.id, body: "Half a sen" },
      ]);
      expect(editorBox()).toBeNull();
    });

    it(`is kept in ${where} by a push, and by leaving and coming back`, async () => {
      const { own, missed, rootId } = await begin(where);
      const href = (messageId?: string) =>
        chatHref(GENERAL, { threadId: rootId ?? undefined, messageId });
      await open(href(missed.id));
      expect(editorBox()?.textContent).toBe("Half a sen");
      await open(chatHref("threads"));
      expect(editorBox()).toBeNull();
      await open(href());
      expect(messageOf(own.id)?.contains(editorBox())).toBe(true);
      expect(editorBox().textContent).toBe("Half a sen");
      await press(editorBox(), "Escape");
      await open(chatHref("threads"));
      await open(href());
      expect(editorBox()).toBeNull();
    });
  }

  it("is not open again when nothing was changed in it", async () => {
    const own = store({ author: me, body: "Before" });
    await openChannel();
    await choose(own.id, t.edit);
    await open(chatHref("threads"));
    await openChannel();
    expect(editorBox()).toBeNull();
  });

  it("waits for its message while that is not loaded", async () => {
    const own = store({ author: me, body: "Before" });
    await openChannel();
    await choose(own.id, t.edit);
    await write(editorBox(), "Half a sen");
    const later = Array.from({ length: 200 }, () => store());
    // Every row is on screen here, so that it would load them all.
    const loadOlder = holdBack("before=");
    await open(chatHref(GENERAL, { messageId: later[150]?.id }));
    expect(messageOf(own.id)).toBeNull();
    await loadOlder();
    expect(messageOf(own.id)).not.toBeNull();
    expect(editorBox()?.textContent).toBe("Half a sen");
  });

  it("closes when the save from before is stored, and stays when it fails", async () => {
    const own = store({ author: me, body: "Before" });
    await openChannel();
    const answerIt = holdBack("edit-message", 1);
    await choose(own.id, t.edit);
    await write(editorBox(), "After");
    await press(editorBox(), "Enter");
    await act(async () => {
      openAtUnread(client, { conversationId: GENERAL, rootId: null });
    });
    await tick(100);
    expect(editorBox()?.textContent).toBe("After");
    await answerIt();
    expect(editorBox()).toBeNull();
    refusals.set("edit-message", () => new Response("{}", { status: 500 }));
    const refuseIt = holdBack("edit-message", 1);
    await choose(own.id, t.edit);
    await write(editorBox(), "After that");
    await press(editorBox(), "Enter");
    await act(async () => {
      openAtUnread(client, { conversationId: GENERAL, rootId: null });
    });
    await tick(100);
    await refuseIt();
    expect(editorBox()?.textContent).toBe("After that");
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("is forgotten at sign-out", async () => {
    const own = store({ author: me, body: "Before" });
    await openChannel();
    await choose(own.id, t.edit);
    await write(editorBox(), "Half a sen");
    await open(chatHref("threads"));
    act(() => forgetChatDrafts());
    await openChannel();
    expect(editorBox()).toBeNull();
  });
});

describe("closing or reloading the tab with an edit open", () => {
  /** Whether the browser is told to ask first. */
  const asks = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  /** An own message with its editor open. */
  const begin = async (body = "Before") => {
    const own = store({ author: me, body });
    await openChannel();
    await event(own);
    await choose(own.id, t.edit);
    return own;
  };

  it("asks only while something is changed in it", async () => {
    // Written the way the editor would not write it.
    await begin("* one\n* two");
    expect(editorBox()).not.toBeNull();
    await tick(1000);
    expect(asks()).toBe(false);
    await press(editorBox(), "Escape");
    expect(asks()).toBe(false);

    await begin();
    await write(editorBox(), "After");
    expect(asks()).toBe(true);
    await write(editorBox(), "Before");
    expect(asks()).toBe(false);
    await write(editorBox(), "After");
    await press(editorBox(), "Escape");
    expect(asks()).toBe(false);
  });

  it("asks until the change is stored", async () => {
    await begin();
    await write(editorBox(), "After");
    refusals.set("edit-message", () => new Response("{}", { status: 500 }));
    await press(editorBox(), "Enter");
    expect(asks()).toBe(true);
    refusals.clear();
    const answerIt = holdBack("edit-message", 1);
    await press(editorBox(), "Enter");
    expect(asks()).toBe(true);
    await answerIt();
    expect(editorBox()).toBeNull();
    expect(asks()).toBe(false);
  });

  it("asks wherever in the app one is, and for a text left for another", async () => {
    const own = await begin();
    await write(editorBox(), "After");
    await open(chatHref("threads"));
    expect(asks()).toBe(true);
    await openChannel();
    const other = store({ author: me });
    await event(other);
    await choose(other.id, t.edit);
    await press(editorBox(), "Escape");
    expect(asks()).toBe(true);
    await choose(own.id, t.edit);
    expect(editorBox().textContent).toBe("After");
    await press(editorBox(), "Escape");
    expect(asks()).toBe(false);
  });

  it.each(["removed", "message"] as const)(
    "does not ask for a message that is deleted: %s",
    async (change) => {
      const own = await begin();
      const other = store({ author: me });
      await event(other);
      await write(editorBox(), "After");
      // Once with its editor open, once with the text left behind.
      for (const message of [own, other]) {
        if (message === other) {
          await choose(other.id, t.edit);
          await write(editorBox(), "After");
          const last = store({ author: me });
          await event(last);
          await choose(last.id, t.edit);
        }
        expect(asks()).toBe(true);
        if (change === "removed") {
          stored = stored.filter((m) => m.id !== message.id);
        } else Object.assign(message, { body: null, deleted: true });
        await event(message, change);
        await tick(100);
        expect(asks()).toBe(false);
      }
    }
  );

  it("does not ask for a message that went while nothing was heard", async () => {
    await begin();
    await write(editorBox(), "After");
    stored = [];
    await act(async () => void catchUpChat(client));
    await tick(1000);
    expect(editorBox()).toBeNull();
    expect(asks()).toBe(false);
  });

  it("does not ask for one left behind that went while nothing was heard", async () => {
    const own = await begin();
    await write(editorBox(), "After");
    const other = store({ author: me });
    await event(other);
    await choose(other.id, t.edit);
    expect(asks()).toBe(true);
    stored = stored.filter((m) => m.id !== own.id);
    await act(async () => void catchUpChat(client));
    await tick(1000);
    expect(messageOf(other.id)?.contains(editorBox())).toBe(true);
    expect(asks()).toBe(false);
  });

  it("keeps the change to a message that is only not among the loaded ones", async () => {
    const own = await begin();
    await write(editorBox(), "After");
    await open(chatHref("threads"));
    for (let n = 0; n < 200; n++) store();
    client.removeQueries({ queryKey: ["chat", "messages"] });
    const loadOlder = holdBack("before=");
    await openChannel();
    expect(messageOf(own.id)).toBeNull();
    expect(asks()).toBe(true);
    await loadOlder();
  });

  it("does not ask for a first message left behind, deleted but for its replies", async () => {
    const own = store({ author: me, body: "Before" });
    const mine = reply(own, { author: me });
    await openThread(own.id);
    await choose(own.id, t.edit, pane() as HTMLElement);
    await write(editorBox(), "After");
    await choose(mine.id, t.edit, pane() as HTMLElement);
    expect(asks()).toBe(true);
    Object.assign(own, { body: null, deleted: true });
    await act(async () => void catchUpChat(client));
    await tick(1000);
    expect(asks()).toBe(false);
  });

  it("does not ask for the first message of a thread that went", async () => {
    const own = store({ author: me, body: "Before" });
    await openThread(own.id);
    await choose(own.id, t.edit, pane() as HTMLElement);
    await write(editorBox(), "After");
    expect(asks()).toBe(true);
    stored = [];
    await act(async () => void catchUpChat(client));
    await tick(1000);
    expect(container.textContent).toContain(t.threadGone);
    expect(asks()).toBe(false);
  });

  it("does not ask once the conversation is not theirs any more", async () => {
    await begin();
    await write(editorBox(), "After");
    expect(asks()).toBe(true);
    conversations = conversations.filter((c) => c.id !== GENERAL);
    for (const path of ["get-messages", "list-people"]) {
      refusals.set(path, () =>
        Response.json({ error: "Not found", code: "notFound" }, { status: 404 })
      );
    }
    await act(async () => void catchUpChat(client));
    await tick(1000);
    expect(editorBox()).toBeNull();
    expect(asks()).toBe(false);
  });

  it("does not ask once the conversation left the list, wherever one is", async () => {
    await begin();
    await write(editorBox(), "After");
    await open(chatHref("threads"));
    expect(asks()).toBe(true);
    conversations = conversations.filter((c) => c.id !== GENERAL);
    refusals.set("list-people", () =>
      Response.json({ error: "Not found", code: "notFound" }, { status: 404 })
    );
    await act(async () => {
      void client.invalidateQueries({ queryKey: ["chat", "conversations"] });
    });
    await tick(1000);
    expect(asks()).toBe(false);
  });

  it("keeps the change while the messages cannot be read", async () => {
    const own = await begin();
    await write(editorBox(), "After");
    await open(chatHref("threads"));
    client.removeQueries({ queryKey: ["chat", "messages"] });
    refusals.set("get-messages", () => new Response("{}", { status: 500 }));
    await openChannel();
    await tick(30_000);
    expect(messageOf(own.id)).toBeNull();
    expect(asks()).toBe(true);
    refusals.clear();
    await open(chatHref("threads"));
    await openChannel();
    await tick(1000);
    if (!editorBox()) await choose(own.id, t.edit);
    expect(editorBox().textContent).toBe("After");
  });

  it("does not ask after a sign-out", async () => {
    await begin();
    await write(editorBox(), "After");
    await open(chatHref("threads"));
    expect(asks()).toBe(true);
    act(() => forgetChatDrafts());
    expect(asks()).toBe(false);
  });
});

describe("a save that takes its time", () => {
  it("leaves the editor of another message alone", async () => {
    const first = store({ author: me, body: "One" });
    const second = store({ author: me, body: "Two" });
    await openChannel();
    const answerIt = holdBack("edit-message");
    await choose(first.id, t.edit);
    await write(editorBox(), "One, changed");
    await press(editorBox(), "Enter");
    await choose(second.id, t.edit);
    await write(editorBox(), "Two, changed");
    await answerIt();
    expect(messageOf(first.id)?.textContent).toContain("One, changed");
    expect(messageOf(second.id)?.contains(editorBox())).toBe(true);
    expect(editorBox().textContent).toBe("Two, changed");
    expect(document.activeElement).toBe(editorBox());
    // Changed elsewhere since: what was saved here is not kept as unsaved.
    (stored.find((m) => m.id === first.id) as ChatMessage).body = "One, newer";
    await event(first);
    await tick(300);
    await choose(first.id, t.edit);
    expect(editorBox().textContent).toBe("One, newer");
  });

  it("leaves the same message's editor alone when it was opened again", async () => {
    const own = store({ author: me, body: "One" });
    await openChannel();
    const answerIt = holdBack("edit-message");
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    await press(editorBox(), "Escape");
    await choose(own.id, t.edit);
    await write(editorBox(), "Three");
    await answerIt();
    expect(editorBox()?.textContent).toBe("Three");
  });

  it("keeps what was typed since, to be saved with the next Enter", async () => {
    const own = store({ author: me, body: "One" });
    await openChannel();
    const answerIt = holdBack("edit-message");
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    await write(editorBox(), "Two and more");
    await answerIt();
    expect(editorBox()?.textContent).toBe("Two and more");
    expect(document.activeElement).toBe(editorBox());
    await press(editorBox(), "Enter");
    expect(sent("edit-message").map((r) => r.body)).toEqual([
      "Two",
      "Two and more",
    ]);
    expect(editorBox()).toBeNull();
  });

  it("compares with the saved text from then on", async () => {
    const own = store({ author: me, body: "One" });
    await openChannel();
    const answerIt = holdBack("edit-message");
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    await write(editorBox(), "One");
    await answerIt();
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    expect(sent("edit-message")).toHaveLength(1);
    expect(editorBox()).toBeNull();
  });

  it("goes before the next one, which is stored last", async () => {
    const own = store({ author: me, body: "One" });
    await openChannel();
    // Only the first is slow: sent at once, the second would overtake it.
    const answerIt = holdBack("edit-message", 1);
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    await press(editorBox(), "Enter");
    await write(editorBox(), "One");
    await press(editorBox(), "Enter");
    await answerIt();
    expect(sent("edit-message").map((r) => r.body)).toEqual(["Two", "One"]);
    expect(own.body).toBe("One");
    expect(editorBox()).toBeNull();
  });

  it("goes before one from the same message's next editor", async () => {
    const own = store({ author: me, body: "One" });
    await openChannel();
    const answerIt = holdBack("edit-message", 1);
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    await press(editorBox(), "Escape");
    await choose(own.id, t.edit);
    await write(editorBox(), "Three");
    await press(editorBox(), "Enter");
    await answerIt();
    expect(own.body).toBe("Three");
    expect(editorBox()).toBeNull();
  });

  it("does not stop the next one by failing", async () => {
    const own = store({ author: me, body: "One" });
    await openChannel();
    refusals.set("edit-message", () => {
      refusals.delete("edit-message");
      return broken();
    });
    const answerIt = holdBack("edit-message", 1);
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    await write(editorBox(), "Three");
    await press(editorBox(), "Enter");
    await answerIt();
    expect(own.body).toBe("Three");
    expect(editorBox()).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("does not hold up the next one by being shown late", async () => {
    const own = store({ author: me, body: "One" });
    await openChannel();
    const answerIt = holdBack("get-message?");
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    await write(editorBox(), "Three");
    await press(editorBox(), "Enter");
    expect(own.body).toBe("Three");
    await answerIt();
    expect(editorBox()).toBeNull();
    expect(messageOf(own.id)?.textContent).toContain("Three");
  });

  it("is not sent once its author has signed out", async () => {
    const own = store({ author: me, body: "One" });
    await openChannel();
    const answerIt = holdBack("edit-message", 1);
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    await write(editorBox(), "Three");
    await press(editorBox(), "Enter");
    await signInBob();
    await answerIt();
    expect(sent("edit-message").map((r) => r.body)).toEqual(["Two"]);
  });

  it("does not take the focus from the message box", async () => {
    const own = store({ author: me, body: "One" });
    await openChannel();
    const answerIt = holdBack("edit-message");
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    box().focus();
    await answerIt();
    expect(editorBox()).toBeNull();
    expect(document.activeElement).toBe(box());
  });

  it("says so when it fails after its editor is gone", async () => {
    const own = store({ author: me, body: "One" });
    refusals.set("edit-message", broken);
    await openChannel();
    const answerIt = holdBack("edit-message");
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    await press(editorBox(), "Escape");
    await answerIt();
    expect(toast.error).toHaveBeenCalledWith(t.editFailed);
  });

  it("does not tell somebody else who signed in since", async () => {
    const own = store({ author: me, body: "One" });
    await openChannel();
    const answerIt = holdBack("edit-message", 1);
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    // Waits for the one before, and is never sent.
    await write(editorBox(), "Three");
    await press(editorBox(), "Enter");
    await press(editorBox(), "Escape");
    await signInBob();
    await answerIt();
    await tick(100);
    expect(sent("edit-message")).toHaveLength(1);
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("what the server did not word", () => {
  it("is said in the reader's language, and a refusal as it was worded", async () => {
    const own = store({ author: me, body: "Before" });
    await openChannel();
    const alert = () => main().querySelector('[role="alert"]')?.textContent;
    for (const [answerWith, words] of [
      [broken, null],
      [refusal, "Please wait."],
    ] as const) {
      for (const path of [
        "send-message",
        "edit-message",
        "delete-message",
        "set-muted",
      ]) {
        refusals.set(path, answerWith);
      }
      await write(box(), "Hello");
      await press(box(), "Enter");
      await tick(100);
      expect(alert()).toBe(words ?? t.sendFailed);
      await click(named(t.discard));
      await choose(own.id, t.edit);
      await write(editorBox(), "After");
      await press(editorBox(), "Enter");
      expect(alert()).toBe(words ?? t.editFailed);
      await press(editorBox(), "Escape");
      await choose(own.id, t.delete);
      await click(named(t.delete, document, '[role="alertdialog"] button'));
      expect(toast.error).toHaveBeenLastCalledWith(words ?? t.deleteFailed);
      await click(named(t.mute, main()));
      expect(toast.error).toHaveBeenLastCalledWith(words ?? t.muteFailed);
    }
  });
});

describe("a request that is never answered", () => {
  /** The server does what it was asked; only its answer is lost. */
  const loseAnswer = (path: string) =>
    refusals.set(path, () => {
      refusals.delete(path);
      const { json } = requests.at(-1) as (typeof requests)[number];
      answer(path, new URLSearchParams(), json);
      throw new TypeError("Failed to fetch");
    });

  it("may have been done: the message is read again", async () => {
    const own = store({ author: me, body: "One" });
    await openChannel();
    loseAnswer("edit-message");
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    await press(editorBox(), "Escape");
    expect(messageOf(own.id)?.textContent).toContain("Two");
    loseAnswer("delete-message");
    await choose(own.id, t.delete);
    await click(named(t.delete, document, '[role="alertdialog"] button'));
    await tick(300);
    expect(messageOf(own.id)).toBeNull();
  });

  it("leaves unknown what is stored: the next Enter always sends", async () => {
    const own = store({ author: me, body: "One" });
    await openChannel();
    loseAnswer("edit-message");
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    await write(editorBox(), "One");
    await press(editorBox(), "Enter");
    expect(own.body).toBe("One");
    expect(editorBox()).toBeNull();
  });

  it("leaves it unknown also when a later one is refused", async () => {
    const own = store({ author: me, body: "One" });
    await openChannel();
    loseAnswer("edit-message");
    const answerIt = holdBack("edit-message", 1);
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    await write(editorBox(), "Three");
    await press(editorBox(), "Enter");
    const working = globalThis.fetch;
    let edits = 0;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
      input.includes("edit-message") && edits++ === 0
        ? refusal()
        : working(input, init)
    );
    await answerIt();
    await write(editorBox(), "One");
    await press(editorBox(), "Enter");
    expect(own.body).toBe("One");
    expect(editorBox()).toBeNull();
  });

  it("does not keep an editor open when it only reads", async () => {
    const own = store({ author: me, body: "One" });
    await openChannel();
    neverAnswer("get-message?");
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    await tick(31_000);
    expect(editorBox()).toBeNull();
    expect(messageOf(own.id)?.textContent).toContain("Two");
  });

  it("is given up, and said like any other failure", async () => {
    const own = store({
      author: me,
      body: "One",
      reactions: [{ emoji: "👍", count: 1, mine: false, names: ["Bob"] }],
    });
    await openChannel();
    for (const path of [
      "edit-message",
      "delete-message",
      "add-reaction",
      "set-muted",
    ]) {
      neverAnswer(path);
    }
    await choose(own.id, t.edit);
    await write(editorBox(), "Two");
    await press(editorBox(), "Enter");
    await write(editorBox(), "Three");
    await press(editorBox(), "Enter");
    expect(sent("edit-message")).toHaveLength(1);
    await tick(31_000);
    // The next one had its turn.
    expect(sent("edit-message")).toHaveLength(2);
    await tick(31_000);
    expect(main().querySelector('[role="alert"]')?.textContent).toBe(
      t.editFailed
    );
    await press(editorBox(), "Escape");

    await click(
      messageOf(own.id)?.querySelector('[data-slot="reaction-pill"]')
    );
    await tick(31_000);
    expect(toast.error).toHaveBeenLastCalledWith(
      messages.issues.reactionFailed
    );

    await click(named(t.mute, main()));
    await tick(31_000);
    expect(toast.error).toHaveBeenLastCalledWith(t.muteFailed);

    await choose(own.id, t.delete);
    await click(named(t.delete, document, '[role="alertdialog"] button'));
    await tick(31_000);
    expect(toast.error).toHaveBeenLastCalledWith(t.deleteFailed);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });
});

describe("deleting", () => {
  const confirm = () =>
    click(named(t.delete, document, '[role="alertdialog"] button'));
  const dialog = () => document.querySelector('[role="alertdialog"]');

  it("asks first, and goes back to the message or the box", async () => {
    const own = store({ author: me });
    await openChannel();
    await choose(own.id, t.delete);
    expect(dialog()?.textContent).toContain(t.deleteDescription);
    await click(named(messages.common.cancel));
    expect(dialog()).toBeNull();
    expect(sent("delete-message")).toEqual([]);
    expect(document.activeElement).toBe(messageOf(own.id));
    await choose(own.id, t.delete);
    await confirm();
    expect(messageOf(own.id)).toBeNull();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(box());
  });

  it("says that replies stay, and that Activity records an administrator's", async () => {
    signIn({ orgRole: "admin" });
    const other = store();
    reply(other);
    await openChannel();
    await choose(other.id, t.delete);
    expect(dialog()?.textContent).toContain(t.deleteWithReplies);
    expect(dialog()?.textContent).toContain(t.deleteRecorded);
    await confirm();
    expect(messageOf(other.id)?.textContent).toContain(t.deleted);
    expect(messageOf(other.id)?.textContent).toContain("1 reply");
    await rightClick(messageOf(other.id) as HTMLElement);
    expect(items()).toEqual([t.copyMessageLink]);
  });
});

describe("mute", () => {
  it("is in the header and in the channel's menu", async () => {
    await openChannel();
    await click(named(t.mute, main()));
    expect(sent("set-muted")).toEqual([
      { conversationId: GENERAL, muted: true },
    ]);
    // What Threads counts depends on it.
    const after = requests.slice(
      requests.findIndex((r) => r.path === "set-muted")
    );
    expect(after.map((r) => r.path)).toContain("list-threads");
    expect(named(t.unmute, main())).toBeDefined();
    await rightClick(
      container.querySelector(`nav a[href="${chatHref(GENERAL)}"]`) as Element
    );
    await click(named(t.unmute, document, "[role=menuitem]"));
    expect(sent("set-muted").at(-1)).toEqual({
      conversationId: GENERAL,
      muted: false,
    });
    expect(named(t.mute, main())).toBeDefined();
  });
});

describe("a message that was not sent", () => {
  it("leaves the focus in the box after Retry and Discard", async () => {
    refusals.set("send-message", () => new Response("{}", { status: 500 }));
    await openChannel();
    await write(box(), "Hello");
    await press(box(), "Enter");
    await tick(100);
    await click(named(t.retry));
    expect(document.activeElement).toBe(box());
    await tick(100);
    await click(named(t.discard));
    expect(document.activeElement).toBe(box());
    expect(main().textContent).not.toContain("Hello");
  });

  it("puts the text back and the caret after it", async () => {
    refusals.set(
      "send-message",
      () =>
        new Response(JSON.stringify({ error: "Refused." }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        })
    );
    await openChannel();
    await write(box(), "Hello");
    await press(box(), "Enter");
    await tick(100);
    await click(named(t.editUnsent));
    expect(box().textContent).toBe("Hello");
    expect(document.activeElement).toBe(box());
    expect(box().editor.state.selection.from).toBe(6);
  });
});

describe("in an open thread of a direct conversation that is watched", () => {
  const DIRECT = uuid(0xd1);
  const count = () =>
    client
      .getQueryData(chatConversationsQuery().queryKey)
      ?.find(({ id }) => id === DIRECT)?.count;
  const waiting = () =>
    client
      .getQueryData(chatThreadsQuery().queryKey)
      ?.pages.flatMap((page) => page.threads)
      .map((thread) => thread.unread);
  let first: ChatMessage;
  /** What the server counts there, of this thread and of the rest. */
  let others: number;
  const list = () => {
    conversations = conversations.map((c) =>
      c.id === DIRECT ? { ...c, count: others + unreadIn(first.id) } : c
    );
  };
  const readLists = () =>
    act(async () => {
      list();
      await client.refetchQueries({
        queryKey: chatConversationsQuery().queryKey,
      });
      await client.fetchInfiniteQuery({ ...chatThreadsQuery(), staleTime: 0 });
    });
  /** The lists are read after the reply came, before it is marked read. */
  const receive = async () => {
    const answered = reply(first);
    if (!follows.has(first.id)) follows.set(first.id, first.id);
    await event(answered);
    await readLists();
  };

  beforeEach(() => {
    others = 0;
    conversations.push({
      ...(conversations[0] as ChatConversationSummary),
      id: DIRECT,
      kind: "direct",
      people: [BOB],
    });
    first = store({ conversationId: DIRECT, author: me });
  });
  const openIt = () => open(chatHref(DIRECT, { threadId: first.id }));
  const reply = (to: ChatMessage) =>
    store({ conversationId: DIRECT, rootId: to.id, author: BOB });

  it.each([
    ["the first reply", 0],
    ["a later one", 2],
  ])("shows no number for %s while it is being read", async (_, before) => {
    for (let i = 0; i < before; i++) {
      follows.set(first.id, reply(first).id);
    }
    others = 3;
    list();
    await openIt();
    const answerIt = holdBack("mark-thread-read");
    await receive();
    expect(count()).toBe(3);
    expect(waiting()).toEqual([0]);
    await answerIt();
    await readLists();
    expect(count()).toBe(3);
  });

  it("shows it when marking it read fails", async () => {
    await openIt();
    refusals.set("mark-thread-read", broken);
    const answerIt = holdBack("mark-thread-read");
    await receive();
    // The lists are read anew because of the reply before the mark fails.
    await tick(5000);
    expect(waiting()).toEqual([0]);
    await answerIt();
    list();
    await tick(5000);
    expect(count()).toBe(1);
    expect(waiting()).toEqual([1]);
  });

  it("shows it when the thread is closed before it is marked", async () => {
    // The lists are read anew as early as can be, which is before the mark.
    vi.spyOn(Math, "random").mockReturnValue(0);
    await openIt();
    await tick(5000);
    await receive();
    await tick(260);
    expect(waiting()).toEqual([0]);
    await open(chatHref(DIRECT));
    await tick(5000);
    expect(sent("mark-thread-read")).toEqual([]);
    expect(count()).toBe(1);
    expect(waiting()).toEqual([1]);
  });

  it("does not read the threads again for a channel", async () => {
    await open(chatHref(DIRECT));
    refusals.set("mark-read", broken);
    const answerIt = holdBack("mark-read");
    await event(store({ conversationId: DIRECT, author: BOB }));
    await readLists();
    await tick(5000);
    const before = sent("list-threads").length;
    await answerIt();
    await tick(5000);
    expect(sent("mark-read")).not.toEqual([]);
    expect(sent("list-threads")).toHaveLength(before);
  });
});
