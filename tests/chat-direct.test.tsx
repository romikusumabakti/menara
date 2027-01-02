// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/react-query";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatConversationSummary,
  ChatEvent,
  ChatMessage,
  ChatPerson,
} from "@/lib/chat/types";
import { CHAT_THREADS, chatHref } from "@/lib/nav-path";
import { chatConversationsQuery } from "@/web/api/chat";
import { markChatRead } from "@/web/components/chat/chat-actions";
import {
  applyChatEvent,
  catchUpChat,
  showWritten,
} from "@/web/components/chat/chat-live";
import { ChatPage } from "@/web/components/chat/chat-page";
import { sortConversations } from "@/web/components/chat/conversation-names";
import { queryClient as client, ME_QUERY_KEY } from "@/web/query-client";
import messages from "../messages/en.json";

// Direct conversations on the chat page, over a small server behind fetch. The
// address is what the router was last sent to. Focus and layout are checked in
// real browsers.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const push = vi.hoisted(() => vi.fn<(href: string) => void>());
vi.mock("@/i18n/navigation", () => ({
  usePathname: () => "/chat",
  useRouter: () => ({ push, back: () => {} }),
  Link: ({ href, ...rest }: React.ComponentProps<"a">) => (
    <a href={href} {...rest} />
  ),
}));

const t = messages.chat;
const uuid = (n: number) =>
  `01900000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const GENERAL = uuid(0xa1);
const ACME = uuid(0xb1);
const DIRECT = uuid(0xd1);
const OTHER = uuid(0xd2);

const person = (
  id: string,
  name: string,
  status: ChatPerson["status"] = null
): ChatPerson => ({ id, name, image: null, status });
const ALICE = person("alice", "Alice Example");
const BOB = person("bob", "Bob Example", {
  emoji: "🌴",
  text: "On leave",
  expiresAt: null,
});
const CARA = person("cara", "Cara Example", {
  emoji: "🚗",
  text: "Driving",
  // Over since.
  expiresAt: "2027-01-01T00:00:00.000Z",
});

const summary = (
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
const direct = (over: Partial<ChatConversationSummary> = {}) =>
  summary({
    id: DIRECT,
    kind: "direct",
    people: [ALICE],
    lastMessageAt: "2027-01-04T10:00:00.000Z",
    ...over,
  });
const acme = (over: Partial<ChatConversationSummary> = {}) =>
  summary({
    id: ACME,
    kind: "project",
    project: { id: "p1", key: "ACME", name: "ACME Portal" },
    ...over,
  });

// Never start over: the client remembers what it has seen.
let nextId = 0x1000;
let nextUser = 1;
let me: ChatPerson;
let stored: ChatMessage[];
let conversations: ChatConversationSummary[];
/** Who is in a conversation that is not listed. */
let people: Record<string, ChatPerson[]>;
let candidates: ChatPerson[];
let requests: { path: string; json: Record<string, unknown> }[];
let refuse: Record<string, () => Response | Promise<Response>>;

function store(over: Partial<ChatMessage> = {}) {
  const id = uuid(nextId++);
  const message: ChatMessage = {
    id,
    conversationId: DIRECT,
    rootId: null,
    nonce: null,
    author: ALICE,
    system: null,
    isSystem: false,
    via: null,
    cards: [],
    body: `text ${id.slice(-4)}`,
    createdAt: "2027-01-04T11:00:00.000Z",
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

const refusal = (code: string, error: string) =>
  new Response(JSON.stringify({ error, code }), {
    status: 403,
    headers: { "Content-Type": "application/json" },
  });

function answer(path: string, query: URLSearchParams, json: unknown): unknown {
  const conversationId = query.get("conversationId") ?? "";
  const isOpen =
    conversations.some((c) => c.id === conversationId) ||
    conversationId in people;
  switch (path) {
    case "list-conversations":
      return conversations;
    case "list-candidates":
      return candidates;
    case "list-people":
      return isOpen ? (people[conversationId] ?? [me, ALICE]) : null;
    case "list-threads":
      return { threads: [], next: null };
    case "get-thread": {
      const rootId = query.get("rootId");
      return {
        root: stored.find((m) => m.id === rootId),
        messages: stored.filter((m) => m.rootId === rootId),
        hasOlder: false,
        hasNewer: false,
        lastReadId: null,
      };
    }
    case "get-messages":
      return isOpen
        ? {
            messages: stored.filter(
              (m) => m.conversationId === conversationId && !m.rootId
            ),
            hasOlder: false,
            hasNewer: false,
          }
        : null;
    case "get-message":
      return stored.find((m) => m.id === query.get("id")) ?? null;
    case "send-message":
      return store({ ...(json as Partial<ChatMessage>), author: me });
    case "start-direct":
      return { id: DIRECT };
    case "delete-message":
      return { removed: true };
    case "/api/home/issue-projects":
      return [];
    default:
      return { success: true };
  }
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const tick = (ms = 10) => act(() => vi.advanceTimersByTimeAsync(ms));

async function open(
  conversationId: string | null = DIRECT,
  threadId: string | null = null
) {
  window.history.replaceState(null, "", chatHref(conversationId, { threadId }));
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <QueryClientProvider client={client}>
          <React.Suspense>
            <ChatPage
              conversationId={conversationId}
              threadId={threadId}
              messageId={null}
            />
          </React.Suspense>
        </QueryClientProvider>
      </IntlProvider>
    );
  });
  await tick();
  await tick();
  await tick();
}

function signIn({ orgRole = "engineer", impersonated = false } = {}) {
  client.setQueryData(ME_QUERY_KEY, {
    user: { ...me, email: "me@example.com" },
    session: { impersonated },
    orgRole,
  });
}

const named = (
  name: string,
  within: ParentNode = document,
  selector = "button, a, [role^=menuitem]"
) =>
  [...within.querySelectorAll<HTMLElement>(selector)].find(
    (e) => (e.getAttribute("aria-label") ?? e.textContent) === name
  );
const click = (element?: Element | null) =>
  act(async () => {
    if (!element) throw new Error("nothing to click");
    element.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0 })
    );
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(500);
  });
const nav = () => container.querySelector("nav") as HTMLElement;
/** Every section of the list with the names in it. */
const sections = () =>
  Object.fromEntries(
    [...nav().querySelectorAll("h2")].map((h) => [
      h.textContent,
      [...(h.nextElementSibling?.querySelectorAll("bdi") ?? [])].map(
        (e) => e.textContent
      ),
    ])
  );
const rowOf = (name: string) =>
  [...nav().querySelectorAll("li")].find(
    (li) => li.querySelector("bdi")?.textContent === name
  );
const skeleton = () =>
  container.querySelector('[data-slot="messages-skeleton"]');
const main = () => container.querySelector("main") as HTMLElement;
const heading = () => main().querySelector("h1")?.textContent;
const box = (within: ParentNode = main()) =>
  within.querySelector<HTMLElement>('[data-slot="chat-composer"] .ProseMirror');
const messageOf = (id: string) =>
  container.querySelector<HTMLElement>(`article[data-message="${id}"]`);
const items = () =>
  [...document.querySelectorAll('[role^="menuitem"]')].map(
    (e) => e.textContent
  );
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const options = () => [
  ...document.querySelectorAll<HTMLElement>('[role="option"]'),
];
/** Holds the answers to a path back until the returned function is called. */
function hold(path: string, answer: unknown) {
  const held = Promise.withResolvers<Response>();
  refuse[path] = () => held.promise;
  return () =>
    act(async () => {
      held.resolve(answer instanceof Response ? answer : Response.json(answer));
      await vi.advanceTimersByTimeAsync(500);
    });
}
const failing = () => new Response("{}", { status: 500 });
const sent = (path: string) => requests.filter((r) => r.path === path);

async function event(over: Partial<ChatEvent>) {
  await act(async () => {
    void applyChatEvent(client, {
      conversationId: DIRECT,
      rootId: null,
      messageId: null,
      change: "created",
      affectsUnread: false,
      direct: true,
      ...over,
    });
    await vi.advanceTimersByTimeAsync(10);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2027-01-04T12:00:00.000Z") });
  localStorage.clear();
  push.mockClear();
  document.title = "Menara";
  me = person(`user-${nextUser++}`, "Mia Example");
  stored = [];
  people = {};
  candidates = [ALICE, BOB, CARA];
  requests = [];
  refuse = {};
  conversations = [summary(), acme(), direct()];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://localhost");
    const path = url.pathname.replace("/api/chat/", "");
    const json = init?.body ? JSON.parse(String(init.body)) : {};
    requests.push({ path, json });
    const refused = await refuse[path]?.();
    if (refused) return refused;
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

describe("the list", () => {
  it("has direct conversations between the threads and the channels", async () => {
    await open(null);
    expect(sections()).toEqual({
      [t.directMessages]: ["Alice Example"],
      [t.channels]: ["General", "ACME Portal"],
    });
    const [threads, heading] = nav().querySelectorAll(
      `a[href="/chat?c=${CHAT_THREADS}"], h2`
    );
    expect(threads?.textContent).toBe(t.threads);
    expect(heading?.textContent).toBe(t.directMessages);
  });

  it("puts unread ones first, then the one with the newest message", async () => {
    const one = (name: string, hour: number, unread = false) =>
      direct({
        id: `d-${name}`,
        people: [person(name, name)],
        unread,
        lastMessageAt: `2027-01-04T0${hour}:00:00.000Z`,
      });
    conversations = [
      summary(),
      one("old", 1),
      one("new", 9),
      one("old unread", 2, true),
      one("new unread", 3, true),
    ];
    await open(null);
    expect(sections()[t.directMessages]).toEqual([
      "new unread",
      "old unread",
      "new",
      "old",
    ]);
  });

  it("says that the number of a direct one counts messages", async () => {
    conversations = [
      summary({ count: 2 }),
      direct({ unread: true, count: 1 }),
      direct({ id: OTHER, people: [BOB], unread: true, count: 100 }),
    ];
    await open(null);
    expect(rowOf("General")?.textContent).toContain(
      "2 mentions and replies waiting"
    );
    expect(rowOf("Alice Example")?.textContent).toContain("1 message waiting");
    expect(rowOf("Bob Example")?.textContent).toContain(
      "99+More than 99 messages waiting"
    );
  });

  it("has no section for none, and starts none while acting as somebody", async () => {
    conversations = [summary(), acme()];
    signIn({ impersonated: true, orgRole: "admin" });
    await open(null);
    expect(Object.keys(sections())).toEqual([t.channels]);
    expect(named(t.newMessage)).toBeUndefined();
  });

  it("takes read messages off the number at once", async () => {
    const first = store();
    store({ author: me });
    const last = store();
    conversations = [
      direct({ unread: true, count: 3, lastReadId: first.id }),
      summary(),
    ];
    vi.spyOn(Math, "random").mockReturnValue(1);
    await open();
    const lists = sent("list-conversations").length;
    // One was missed; the other two are replies in its threads.
    await act(() => markChatRead(client, DIRECT, last.id));
    await tick(10);
    expect(sent("list-conversations")).toHaveLength(lists);
    expect(rowOf("Alice Example")?.textContent).toContain("2 messages waiting");
  });

  it("sorts kinds apart for the palette", () => {
    const list = [
      acme(),
      summary(),
      direct({ id: "old", lastMessageAt: "2027-01-01T00:00:00.000Z" }),
      direct({ id: "new" }),
      direct({ id: "unread", unread: true, lastMessageAt: null }),
    ];
    expect(sortConversations(list).map((c) => c.id)).toEqual([
      "unread",
      "new",
      "old",
      GENERAL,
      ACME,
    ]);
  });
});

describe("live", () => {
  it("shows one that appears with its first message, also one's own", async () => {
    conversations = [summary()];
    await open(GENERAL);
    conversations = [summary(), direct()];
    // Written in another tab: nothing unread changed.
    await event({ messageId: store({ author: me }).id });
    await tick(3000);
    expect(sections()[t.directMessages]).toEqual(["Alice Example"]);
  });

  it("does the same when only a reply or a change tells of it", async () => {
    conversations = [summary()];
    await open(GENERAL);
    conversations = [summary(), direct()];
    const first = store();
    await event({ messageId: store().id, rootId: first.id });
    await tick(3000);
    expect(sections()[t.directMessages]).toEqual(["Alice Example"]);
  });

  it("never sets the newest message back after writing", async () => {
    await open(GENERAL);
    const { queryKey } = chatConversationsQuery();
    const newest = () =>
      client.getQueryData(queryKey)?.find(({ id }) => id === DIRECT)
        ?.lastMessageAt;
    showWritten(client, store({ createdAt: "2027-01-04T09:00:00.000Z" }));
    expect(newest()).toBe("2027-01-04T10:00:00.000Z");
    showWritten(client, store({ createdAt: "2027-01-04T10:30:00.000Z" }));
    expect(newest()).toBe("2027-01-04T10:30:00.000Z");
  });

  it.each(["created", "removed"] as const)(
    "follows the order after a message was %s",
    async (change) => {
      await open(GENERAL);
      const before = sent("list-conversations").length;
      await event({ messageId: uuid(nextId++), change });
      await tick(3000);
      expect(sent("list-conversations")).toHaveLength(before + 1);
    }
  );

  it("asks for nothing after a reaction or one's own reply", async () => {
    const first = store();
    await open(GENERAL);
    await tick(3000);
    const before = sent("list-conversations").length;
    await event({ messageId: first.id, change: "message" });
    await event({ messageId: store().id, rootId: first.id });
    await tick(3000);
    expect(sent("list-conversations")).toHaveLength(before);
  });
});

describe("an unstarted conversation", () => {
  beforeEach(() => {
    conversations = [summary(), acme()];
    people = { [DIRECT]: [me, ALICE, BOB] };
  });

  it("is named after its people at its address, and says what is private", async () => {
    await open();
    expect(heading()).toBe("Alice Example, Bob Example");
    expect(document.title).toBe("Alice Example, Bob Example · Menara");
    expect(box()?.getAttribute("aria-label")).toBe(
      "Message Alice Example, Bob Example"
    );
    expect(main().textContent).toContain(t.directPrivate);
    expect(main().textContent).not.toContain(t.emptyGeneral);
    // Nothing of it is listed, so there is nothing to mute either.
    expect(sections()).not.toHaveProperty(t.directMessages);
    expect(named(t.mute, main())).toBeUndefined();
  });

  it("is not taken for one while a channel is not in the list yet", async () => {
    conversations = [summary()];
    await open(GENERAL);
    conversations = [summary(), acme()];
    await open(ACME);
    expect(heading()).toBe("ACME Portal");
    expect(main().textContent).not.toContain(t.directPrivate);
  });

  it("is listed at once after the first message, without a live event", async () => {
    await open();
    conversations = [
      summary(),
      direct({ people: [ALICE, BOB], lastMessageAt: "2027-01-04T12:00:00Z" }),
    ];
    const editor = box() as HTMLElement & {
      editor: import("@tiptap/react").Editor;
    };
    await act(async () => {
      const { state, view } = editor.editor;
      view.dispatch(state.tr.insertText("Hello"));
    });
    await click(named(t.send, main()));
    await tick(50);
    expect(sections()[t.directMessages]).toEqual([
      "Alice Example, Bob Example",
    ]);
    // The same box: nothing was mounted anew.
    expect(box()).toBe(editor);
  });

  it("is read-only when the others are not active any more", async () => {
    people = { [DIRECT]: [me] };
    await open();
    expect(heading()).toBe(t.directUnnamed);
    expect(box()).toBeNull();
    expect(main().querySelector('[role="note"]')?.textContent).toBe(
      messages.actionErrors.chatNoOneLeft
    );
  });

  it("is known for what it is when it was listed for a while", async () => {
    conversations = [summary()];
    await open(GENERAL);
    conversations = [summary(), direct()];
    await open();
    expect(heading()).toBe("Alice Example");
    await open(GENERAL);
    conversations = [summary()];
    await event({ messageId: uuid(nextId++), change: "removed" });
    await tick(3000);
    await open();
    expect(heading()).toBe("Alice Example, Bob Example");
    expect(main().textContent).toContain(t.directPrivate);
  });

  it("is not found for anybody else", async () => {
    people = {};
    await open();
    expect(container.textContent).not.toContain(t.directPrivate);
    expect(box()).toBeNull();
    expect(named(t.back, main())).toBeDefined();
  });

  it("keeps the names list-people does not tell when its last message is deleted", async () => {
    // Bob is not active any more, somebody else is deleted.
    conversations = [
      summary(),
      direct({ people: [ALICE, BOB], deletedCount: 1 }),
    ];
    people = { [DIRECT]: [me, ALICE] };
    const only = store({ author: me });
    await open();
    const editor = box();
    const name = "Alice Example, Bob Example, Deleted user";
    expect(heading()).toBe(name);
    conversations = [summary()];
    stored = [];
    await event({ messageId: only.id, change: "removed" });
    await tick(3000);
    expect(sections()).not.toHaveProperty(t.directMessages);
    expect(heading()).toBe(name);
    expect(box()).toBe(editor);
    expect(main().textContent).toContain(t.directPrivate);
    // Whether anybody is left is what the new answer tells.
    people = { [DIRECT]: [me] };
    await act(() => catchUpChat(client));
    await tick();
    expect(heading()).toBe(name);
    expect(box()).toBeNull();
    expect(main().querySelector('[role="note"]')).not.toBeNull();
  });

  it("keeps all of it while it cannot be read, until the next catch-up", async () => {
    conversations = [summary(), direct({ people: [ALICE, BOB] })];
    const only = store({ author: me });
    await open();
    const editor = box();
    refuse["list-people"] = failing;
    conversations = [summary()];
    stored = [];
    await event({ messageId: only.id, change: "removed" });
    await tick(6000);
    expect(heading()).toBe("Alice Example, Bob Example");
    expect(main().textContent).toContain(t.directPrivate);
    expect(box()).toBe(editor);
    // The connection is back: with nobody else left by now.
    refuse = {};
    people = { [DIRECT]: [me] };
    await act(async () => {
      void catchUpChat(client, { spread: true });
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(heading()).toBe("Alice Example, Bob Example");
    expect(box()).toBeNull();
    expect(main().querySelector('[role="note"]')).not.toBeNull();
  });

  it("offers to load it again when nothing is known of it", async () => {
    refuse["list-people"] = failing;
    await open();
    await tick(3000);
    expect(box()).toBeNull();
    expect(document.title).toBe("Menara");
    expect(main().querySelector('[role="alert"]')?.textContent).toContain(
      t.loadFailed
    );
    // The way back, where the list is not beside it.
    expect(main().querySelector('header a[href="/chat"]')).not.toBeNull();
    // Asked again, it says that it is loading.
    const answer = hold("list-people", [me, ALICE]);
    await click(named(t.retry, main()));
    expect(main().querySelector('[role="alert"]')).toBeNull();
    expect(skeleton()).not.toBeNull();
    await answer();
    expect(heading()).toBe("Alice Example");
    expect(box()).not.toBeNull();
  });

  it("shows no error from before when its address is opened again", async () => {
    refuse["list-people"] = failing;
    await open();
    await tick(3000);
    expect(main().querySelector('[role="alert"]')).not.toBeNull();
    await open(GENERAL);
    const answer = hold("list-people", [me, ALICE]);
    await open();
    expect(main().querySelector('[role="alert"]')).toBeNull();
    expect(skeleton()).not.toBeNull();
    await answer();
    expect(heading()).toBe("Alice Example");
  });

  it("stays not found while it is asked for again, and opens once it is", async () => {
    people = {};
    await open();
    expect(main().textContent).toContain(messages.common.notFoundTitle);
    const answer = hold("list-people", [me, ALICE]);
    people = { [DIRECT]: [me, ALICE] };
    await act(async () => {
      void catchUpChat(client);
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(skeleton()).toBeNull();
    expect(main().textContent).toContain(messages.common.notFoundTitle);
    await answer();
    expect(heading()).toBe("Alice Example");
  });

  it("is given up once it is closed", async () => {
    conversations = [summary(), direct()];
    store();
    await open();
    conversations = [summary()];
    people = {};
    await act(() => client.invalidateQueries({ queryKey: ["chat"] }));
    await tick(100);
    expect(main().textContent).toContain(messages.common.notFoundTitle);
    expect(box()).toBeNull();
    expect(document.title).toBe("Menara");
  });

  it("keeps its name and box when its last message is deleted", async () => {
    conversations = [summary(), direct({ people: [ALICE, BOB] })];
    const only = store({ author: me });
    await open();
    const editor = box();
    conversations = [summary()];
    stored = [];
    await event({ messageId: only.id, change: "removed" });
    await tick(3000);
    expect(sections()).not.toHaveProperty(t.directMessages);
    expect(heading()).toBe("Alice Example, Bob Example");
    expect(box()).toBe(editor);
  });
});

describe("a direct conversation", () => {
  it("has its names in the header, the title and the box", async () => {
    conversations = [
      summary(),
      direct({ people: [ALICE, BOB], deletedCount: 1 }),
    ];
    store();
    await open();
    const name = "Alice Example, Bob Example, Deleted user";
    expect(heading()).toBe(name);
    expect(document.title).toBe(`${name} · Menara`);
    expect(box()?.getAttribute("aria-label")).toBe(`Message ${name}`);
    expect(
      main().querySelector('[role="region"]')?.getAttribute("aria-label")
    ).toBe(`Messages with ${name}`);
    expect(main().querySelector("ol > li")?.textContent).toBe(t.directPrivate);
    await open(null);
    expect(document.title).toBe("Menara");
  });

  it("does not claim to be private in a channel", async () => {
    store({ conversationId: GENERAL });
    await open(GENERAL);
    expect(main().textContent).not.toContain(t.directPrivate);
  });

  it("offers an administrator nothing against others' messages", async () => {
    const theirs = store();
    const own = store({ author: me });
    signIn({ orgRole: "admin" });
    await open();
    await click(named(t.messageActions, messageOf(theirs.id) as HTMLElement));
    expect(items()).toContain(t.writeReply);
    expect(items()).not.toContain(t.delete);
    await click(document.body);
    await click(named(t.messageActions, messageOf(own.id) as HTMLElement));
    expect(items()).toContain(t.delete);
  });

  it("still lets an administrator delete in a channel", async () => {
    const theirs = store({ conversationId: GENERAL });
    signIn({ orgRole: "admin" });
    await open(GENERAL);
    await click(named(t.messageActions, messageOf(theirs.id) as HTMLElement));
    expect(items()).toContain(t.delete);
  });

  describe("with nobody else left", () => {
    const notice = messages.actionErrors.chatNoOneLeft;
    let own: ChatMessage;
    let theirs: ChatMessage;
    beforeEach(() => {
      conversations = [summary(), direct({ readOnly: "noOneLeft" })];
      theirs = store();
      own = store({
        author: me,
        reactions: [{ emoji: "👍", count: 1, mine: true, names: ["Mia"] }],
      });
    });

    it("says so in place of the box, and leaves deleting one's own", async () => {
      await open();
      expect(box()).toBeNull();
      expect(main().querySelector('[role="note"]')?.textContent).toBe(notice);
      expect(container.querySelector('[data-slot="reaction-pill"]')).toBeNull();
      await click(named(t.messageActions, messageOf(own.id) as HTMLElement));
      expect(items()).toEqual([t.copyMessageLink, t.copyText, t.delete]);
      await click(document.body);
      await click(named(t.messageActions, messageOf(theirs.id) as HTMLElement));
      expect(items()).toEqual([t.copyMessageLink, t.copyText]);
    });

    it("does the same in its threads", async () => {
      const reply = store({ author: me, rootId: theirs.id });
      await open(DIRECT, theirs.id);
      const thread = container.querySelector(
        '[data-slot="chat-thread"]'
      ) as HTMLElement;
      expect(box(thread)).toBeNull();
      expect(thread.querySelector('[role="note"]')?.textContent).toBe(notice);
      const message = thread.querySelector(
        `article[data-message="${reply.id}"]`
      ) as HTMLElement;
      await click(named(t.messageActions, message));
      expect(items()).toEqual([t.copyMessageLink, t.copyText, t.delete]);
    });
  });

  it("finds out from a refusal that nobody is left", async () => {
    await open();
    const editor = box() as HTMLElement & {
      editor: import("@tiptap/react").Editor;
    };
    refuse["send-message"] = () =>
      refusal("chatNoOneLeft", messages.actionErrors.chatNoOneLeft);
    conversations = [summary(), direct({ readOnly: "noOneLeft" })];
    await act(async () => {
      const { state, view } = editor.editor;
      view.dispatch(state.tr.insertText("Hello"));
    });
    await click(named(t.send, main()));
    await tick(50);
    expect(box()).toBeNull();
    expect(main().querySelector('[role="note"]')).not.toBeNull();
    // The text is still there to be copied or discarded.
    expect(main().textContent).toContain("Hello");
  });
});

describe("New message", () => {
  const picker = () => named(t.addPeople, dialog() as HTMLElement);
  const pick = async (name: string) => {
    await click(picker());
    await click(options().find((o) => o.textContent?.includes(name)));
  };
  const chosen = () =>
    [...(dialog()?.querySelectorAll("li bdi") ?? [])].map((e) => e.textContent);
  const submit = () => named(t.openConversation, dialog() as HTMLElement);

  it("opens the conversation with everybody who is picked", async () => {
    await open(null);
    await click(named(t.newMessage));
    expect(submit()?.hasAttribute("disabled")).toBe(true);
    await click(picker());
    // Names and the status that still holds; no address of anybody.
    expect(options().map((o) => o.textContent)).toEqual([
      "AEAlice Example",
      "BEBob Example 🌴",
      "CECara Example",
    ]);
    expect(
      document
        .querySelector('[data-slot="combobox-content"] input')
        ?.getAttribute("placeholder")
    ).toBe(t.searchPeople);
    await click(options()[0]);
    await pick("Bob Example");
    expect(chosen()).toEqual(["Alice Example", "Bob Example"]);
    await click(picker());
    expect(options().map((o) => o.textContent)).toEqual(["CECara Example"]);
    await click(options()[0]);
    await click(
      named(t.removePerson.replace("{name}", CARA.name), dialog() as Element)
    );
    expect(chosen()).toEqual(["Alice Example", "Bob Example"]);
    await click(submit());
    expect(sent("start-direct").map((r) => r.json)).toEqual([
      { userIds: ["alice", "bob"] },
    ]);
    expect(push).toHaveBeenCalledExactlyOnceWith(`/chat?c=${DIRECT}`);
    expect(dialog()).toBeNull();
  });

  it("gives the focus to the picker, whichever of the two comes first", async () => {
    await open(null);
    const answer = hold("list-candidates", [ALICE]);
    await click(named(t.newMessage));
    expect(document.activeElement).toBe(dialog());
    await answer();
    expect(document.activeElement).toBe(picker());
    // The dialog takes it only after the people are in.
    await act(async () => dialog()?.focus());
    expect(document.activeElement).toBe(picker());
  });

  it("tells screen readers who was added and removed", async () => {
    await open(null);
    await click(named(t.newMessage));
    const said = () => dialog()?.querySelector('p[role="status"]')?.textContent;
    expect(said()).toBe("");
    await pick("Alice Example");
    expect(said()).toBe("Alice Example added.");
    await click(
      named(t.removePerson.replace("{name}", ALICE.name), dialog() as Element)
    );
    expect(said()).toBe("Alice Example removed.");
  });

  it("opens nothing once it was closed, also while it still fades out", async () => {
    await open(null);
    await click(named(t.newMessage));
    await pick("Alice Example");
    const answer = hold("start-direct", { id: DIRECT });
    await click(submit());
    expect(sent("start-direct")).toHaveLength(1);
    // An exit animation that goes on.
    const fade = Promise.withResolvers<void>();
    const popup = dialog() as HTMLElement;
    popup.getAnimations = () =>
      [
        { finished: fade.promise, pending: false, playState: "running" },
      ] as never;
    await act(async () => {
      popup.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      );
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(dialog()?.hasAttribute("data-closed")).toBe(true);
    await answer();
    await act(async () => {
      fade.resolve();
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(dialog()).toBeNull();
    expect(push).not.toHaveBeenCalled();
  });

  it("stays where the person went meanwhile", async () => {
    await open(GENERAL);
    await click(named(t.newMessage));
    await pick("Alice Example");
    const answer = hold("start-direct", { id: DIRECT });
    await click(submit());
    expect(sent("start-direct")).toHaveLength(1);
    // Back in the browser, under the open dialog.
    await open(ACME);
    await answer();
    expect(push).not.toHaveBeenCalled();
  });

  it("stops at seven others, and says why", async () => {
    candidates = Array.from({ length: 9 }, (_, n) =>
      person(`p${n}`, `Person ${n}`)
    );
    await open(null);
    await click(named(t.newMessage));
    for (let n = 0; n < 7; n++) await pick(`Person ${n}`);
    await click(picker());
    expect(options()).toHaveLength(2);
    for (const option of options()) {
      expect(option.getAttribute("aria-disabled")).toBe("true");
      expect(option.textContent).toContain("At most 7 people");
    }
  });

  it("stays open with the reason when it is refused", async () => {
    refuse["start-direct"] = () =>
      refusal("chatPersonUnavailable", "Choose again.");
    await open(null);
    await click(named(t.newMessage));
    await pick("Alice Example");
    await click(submit());
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      "Choose again."
    );
    expect(chosen()).toEqual(["Alice Example"]);
    expect(push).not.toHaveBeenCalled();
  });

  it("offers to read the people again when that failed", async () => {
    refuse["list-candidates"] = () => new Response("{}", { status: 400 });
    await open(null);
    await click(named(t.newMessage));
    expect(dialog()?.textContent).toContain(t.peopleLoadFailed);
    refuse = {};
    await click(named(t.retry, dialog() as HTMLElement));
    expect(picker()).toBeDefined();
  });
});

describe("somebody's avatar in chat", () => {
  const menuOf = (name: string) =>
    named(t.personActions.replace("{name}", name), main());

  it("offers to write to them", async () => {
    store({ conversationId: GENERAL });
    await open(GENERAL);
    await click(menuOf("Alice Example"));
    expect(items()).toEqual([t.messagePerson, messages.people.viewProfile]);
    await click(named(t.messagePerson));
    expect(sent("start-direct").map((r) => r.json)).toEqual([
      { userIds: ["alice"] },
    ]);
    expect(push).toHaveBeenCalledExactlyOnceWith(`/chat?c=${DIRECT}`);
  });

  it.each([
    ["another conversation", () => open(ACME)],
    ["a thread", () => open(GENERAL, stored[0]?.id)],
    [
      "another page",
      async () => {
        window.history.replaceState(null, "", "/en/projects");
        await act(async () => root.render(null));
      },
    ],
  ])(
    "does not take the person away from %s they went to meanwhile",
    async (_, go) => {
      store({ conversationId: GENERAL });
      await open(GENERAL);
      const answer = hold("start-direct", { id: DIRECT });
      await click(menuOf("Alice Example"));
      await click(named(t.messagePerson));
      expect(sent("start-direct")).toHaveLength(1);
      await go();
      await answer();
      expect(push).not.toHaveBeenCalled();
    }
  );

  it("answers only the last one, at whichever avatar it was asked", async () => {
    store({ conversationId: GENERAL });
    store({ conversationId: GENERAL, author: BOB });
    await open(GENERAL);
    const answer = hold("start-direct", { id: DIRECT });
    await click(menuOf("Alice Example"));
    await click(named(t.messagePerson));
    refuse = {};
    await click(menuOf("Bob Example"));
    await click(named(t.messagePerson));
    expect(sent("start-direct").map((r) => r.json)).toEqual([
      { userIds: ["alice"] },
      { userIds: ["bob"] },
    ]);
    expect(push).toHaveBeenCalledOnce();
    await answer();
    expect(push).toHaveBeenCalledOnce();
  });

  it("answers also when the message it was asked at is gone by then", async () => {
    const asked = store({ conversationId: GENERAL });
    await open(GENERAL);
    const answer = hold("start-direct", { id: DIRECT });
    await click(menuOf("Alice Example"));
    await click(named(t.messagePerson));
    stored = [];
    await event({
      conversationId: GENERAL,
      messageId: asked.id,
      change: "removed",
    });
    expect(menuOf("Alice Example")).toBeUndefined();
    await answer();
    expect(push).toHaveBeenCalledExactlyOnceWith(`/chat?c=${DIRECT}`);
  });

  it("says why it could not also when that message is gone by then", async () => {
    const asked = store({ conversationId: GENERAL });
    const said = vi.spyOn(toast, "error");
    await open(GENERAL);
    const answer = hold("start-direct", failing());
    await click(menuOf("Alice Example"));
    await click(named(t.messagePerson));
    stored = [];
    await event({
      conversationId: GENERAL,
      messageId: asked.id,
      change: "removed",
    });
    await answer();
    expect(said).toHaveBeenCalledOnce();
    expect(push).not.toHaveBeenCalled();
  });

  it("does not in one's conversation with them alone, threads included", async () => {
    const first = store();
    store({ rootId: first.id });
    await open(DIRECT, first.id);
    const menus = () => [
      ...container.querySelectorAll(
        `button[aria-label="${t.personActions.replace("{name}", ALICE.name)}"]`
      ),
    ];
    expect(menus()).toHaveLength(3);
    for (const menu of menus()) {
      await click(menu);
      expect(items()).toEqual([messages.people.viewProfile]);
      await click(document.body);
    }
  });

  it.each([{ people: [ALICE, BOB] }, { people: [ALICE], deletedCount: 1 }])(
    "does in a group",
    async (over) => {
      conversations = [summary(), direct(over)];
      store();
      await open();
      await click(menuOf("Alice Example"));
      expect(items()).toContain(t.messagePerson);
    }
  );

  it("does not on one's own, nor while acting as somebody", async () => {
    store({ conversationId: GENERAL });
    store({ conversationId: GENERAL, author: me });
    await open(GENERAL);
    await click(menuOf(me.name));
    expect(items()).toEqual([messages.people.viewProfile]);
    await click(document.body);
    signIn({ impersonated: true });
    await open(GENERAL);
    await click(menuOf("Alice Example"));
    expect(items()).toEqual([messages.people.viewProfile]);
  });

  it("leads staff to no profile", async () => {
    store({ conversationId: GENERAL });
    store({ conversationId: GENERAL, author: me });
    signIn({ orgRole: "staff" });
    await open(GENERAL);
    expect(menuOf(me.name)).toBeUndefined();
    await click(menuOf("Alice Example"));
    expect(items()).toEqual([t.messagePerson]);
  });

  it("says why it could not", async () => {
    store({ conversationId: GENERAL });
    refuse["start-direct"] = () =>
      refusal("chatPersonUnavailable", "Choose again.");
    const said = vi.spyOn(toast, "error");
    await open(GENERAL);
    await click(menuOf("Alice Example"));
    await click(named(t.messagePerson));
    expect(said).toHaveBeenCalledExactlyOnceWith("Choose again.");
    expect(push).not.toHaveBeenCalled();
  });
});
