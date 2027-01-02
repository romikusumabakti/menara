// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/react-query";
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
  ChatSearchHit,
  ChatSearchResult,
} from "@/lib/chat/types";
import { chatHref } from "@/lib/nav-path";
import {
  deleteChatMessage,
  editChatMessage,
} from "@/web/components/chat/chat-actions";
import {
  applyChatEvent,
  catchUpChat,
  forgetClosed,
} from "@/web/components/chat/chat-live";
import { ChatPage } from "@/web/components/chat/chat-page";
import { queryClient as client, ME_QUERY_KEY } from "@/web/query-client";
import rawMessages from "../messages/en.json";

const messages = applyBranding(rawMessages, {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
});

// The search on the chat page, over a small server behind fetch and a small
// router: what it is sent to is the page's address. Layout, focus and real
// history are checked in real browsers.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const router = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let entries = ["/chat"];
  const changed = () => {
    for (const listener of listeners) listener();
  };
  return {
    entries: () => entries,
    address: () => entries.at(-1) ?? "",
    start: (href: string) => {
      entries = [href];
    },
    push: (href: string) => {
      entries = [...entries, href];
      changed();
    },
    replace: (href: string) => {
      entries = [...entries.slice(0, -1), href];
      changed();
    },
    back: () => {
      entries = entries.slice(0, -1);
      changed();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
});
vi.mock("@/i18n/navigation", () => ({
  usePathname: () => "/chat",
  useRouter: () => router,
  Link: ({ href = "", ...rest }: React.ComponentProps<"a">) => (
    <a
      href={href}
      onClick={(event) => {
        event.preventDefault();
        router.push(href);
      }}
      {...rest}
    />
  ),
}));

const t = messages.chat;
const errors = messages.actionErrors;
const uuid = (n: number) =>
  `01900000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const GENERAL = uuid(0xa1);
const ACME = uuid(0xb1);
const DIRECT = uuid(0xd1);

const person = (n: number, name: string): ChatPerson => ({
  id: uuid(n),
  name,
  image: null,
  status: null,
});
const ME = person(0xe0, "Mia Example");
const ALICE = person(0xe1, "Alice Example");
const BOB = person(0xe2, "Bob Example");
const LEFT = person(0xe3, "Lena Left");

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
const general = summary();
const acme = summary({
  id: ACME,
  kind: "project",
  project: { id: "p1", key: "ACME", name: "ACME Portal" },
});
const direct = summary({ id: DIRECT, kind: "direct", people: [ALICE] });

let nextId = 0x1000;
const hit = (over: Partial<ChatSearchHit> = {}): ChatSearchHit => ({
  messageId: uuid(nextId++),
  rootId: null,
  conversation: acme,
  author: ALICE,
  isSystem: false,
  system: null,
  via: null,
  createdAt: "2027-01-04T11:00:00.000Z",
  editedAt: null,
  excerpt: "The Deploy is done",
  fileName: null,
  ...over,
});
/** The message of a hit, as it is read by itself. */
const messageOf = (
  { messageId, rootId, conversation, author, createdAt }: ChatSearchHit,
  over: Partial<ChatMessage> = {}
): ChatMessage => ({
  id: messageId,
  conversationId: conversation.id,
  rootId,
  nonce: null,
  author,
  isSystem: false,
  via: null,
  system: null,
  body: "The Deploy is done",
  files: [],
  cards: [],
  createdAt,
  editedAt: null,
  deleted: false,
  reactions: [],
  replies: null,
  following: false,
  ...over,
});
const result = (
  items: ChatSearchHit[],
  over: Partial<ChatSearchResult> = {}
): ChatSearchResult => ({ items, next: null, newestOnly: false, ...over });

type Search = {
  query: Record<string, string>;
  signal: AbortSignal | undefined;
};
let searches: Search[];
let find: (search: Search) => Response | ChatSearchResult | Promise<Response>;
let listCandidates: () => Response;
let listed: ChatConversationSummary[];
/** Answers in place of the usual ones, by path. */
let answers: Record<string, () => Response | Promise<Response>>;
let paths: string[];

const notFound = () =>
  Response.json({ error: "Not found", code: "notFound" }, { status: 404 });

const refusal = (status: number, code: keyof typeof errors) =>
  Response.json({ error: errors[code], code }, { status });

function answer(path: string): unknown {
  switch (path) {
    case "list-conversations":
      return listed;
    case "list-people":
      return [ME, ALICE, BOB];
    case "list-threads":
      return { threads: [], next: null };
    case "get-messages":
      return { messages: [], hasOlder: false, hasNewer: false };
    case "/api/home/issue-projects":
      return [];
    default:
      return { success: true };
  }
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const tick = (ms = 10) => act(() => vi.advanceTimersByTimeAsync(ms));

/** What the route makes of the address. */
function Page() {
  const address = React.useSyncExternalStore(router.subscribe, router.address);
  const query = new URL(address, "http://localhost").searchParams;
  const q = query.get("q");
  return (
    <ChatPage
      conversationId={query.get("c")}
      threadId={query.get("t")}
      messageId={query.get("m")}
      search={
        q
          ? {
              q,
              conversationId: query.get("in"),
              authorId: query.get("from"),
            }
          : null
      }
    />
  );
}

async function open(href: string) {
  router.start(href);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <QueryClientProvider client={client}>
          <React.Suspense>
            <Page />
          </React.Suspense>
        </QueryClientProvider>
      </IntlProvider>
    );
  });
  for (let i = 0; i < 4; i++) await tick();
}

const field = () =>
  container.querySelector<HTMLInputElement>('input[type="search"]') ??
  (() => {
    throw new Error("no field");
  })();

/** Types without waiting for the pause after it. */
const put = (text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set?.call(field(), text);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
const PAUSE = 400;
/** After the last of several edits. */
const JOINED = 2_010;
async function search(text: string) {
  await put(text);
  await tick(PAUSE);
}
const press = (element: Element, key: string, over: KeyboardEventInit = {}) =>
  act(async () => {
    element.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...over,
      })
    );
    await vi.advanceTimersByTimeAsync(10);
  });
const click = (element?: Element | null) =>
  act(async () => {
    if (!element) throw new Error("nothing to click");
    element.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0 })
    );
    element.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true })
    );
    await vi.advanceTimersByTimeAsync(500);
  });
const labeled = (name: string, within: ParentNode = document) =>
  [
    ...within.querySelectorAll<HTMLElement>("button, a, nav, section, input"),
  ].find((e) => (e.getAttribute("aria-label") ?? e.textContent) === name);

const list = () => labeled(t.conversations, container);
const results = () => labeled(t.searchResults, container);
const hits = () => [
  ...(results()?.querySelectorAll<HTMLAnchorElement>("li a") ?? []),
];
const marks = () =>
  [...(results()?.querySelectorAll("mark") ?? [])].map((e) => e.textContent);
const said = () =>
  container.querySelector('[data-slot="search-status"]')?.textContent;
const alert = () => results()?.querySelector('[role="alert"]');
const options = () =>
  [...document.querySelectorAll<HTMLElement>('[role="option"]')].map(
    (e) => e.textContent
  );
const option = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((e) =>
    e.textContent?.endsWith(name)
  );
const asked = () => searches.map(({ query }) => query);

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2027-01-04T12:00:00.000Z") });
  localStorage.clear();
  searches = [];
  listed = [general, acme, direct];
  answers = {};
  paths = [];
  find = () => result([hit()]);
  listCandidates = () => Response.json([ALICE, BOB]);
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://localhost");
    const path = url.pathname.replace("/api/chat/", "");
    const signal = init?.signal ?? undefined;
    paths.push(path);
    const own = answers[path];
    if (own) return own();
    if (path === "list-candidates") return listCandidates();
    if (path !== "search") return Response.json(answer(path));
    const asked = { query: Object.fromEntries(url.searchParams), signal };
    searches.push(asked);
    const found = find(asked);
    const response =
      "items" in found ? Response.json(found) : await Promise.resolve(found);
    signal?.throwIfAborted();
    return response;
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client.clear();
  client.setQueryData(ME_QUERY_KEY, {
    user: { ...ME, email: "me@example.com" },
    session: { impersonated: false },
    orgRole: "engineer",
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  client.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("searching", () => {
  it("replaces the list with what was found, and brings it back when cleared", async () => {
    await open("/chat");
    expect(list()).toBeDefined();
    expect(results()).toBeUndefined();
    await search("deploy");
    expect(asked()).toEqual([{ q: "deploy" }]);
    expect(list()).toBeUndefined();
    expect(hits()).toHaveLength(1);
    await click(labeled(t.clearSearch));
    expect(field().value).toBe("");
    expect(results()).toBeUndefined();
    expect(list()).toBeDefined();
    expect(router.address()).toBe("/chat");
  });

  it("ends with Escape, in the field and in the results, not while composing", async () => {
    await open("/chat");
    await search("deploy");
    await press(field(), "Escape", { isComposing: true });
    expect(field().value).toBe("deploy");
    await press(field(), "Escape");
    await tick();
    expect(list()).toBeDefined();
    await search("deploy");
    await press(hits()[0] as Element, "Escape");
    await tick();
    expect(list()).toBeDefined();
    expect(document.activeElement).toBe(field());
  });

  it("waits for a pause in typing", async () => {
    await open("/chat");
    for (const text of ["de", "dep", "depl"]) {
      await put(text);
      await tick(150);
    }
    expect(asked()).toEqual([]);
    await tick(PAUSE);
    expect(asked()).toEqual([{ q: "depl" }]);
  });

  it("waits while an input method composes", async () => {
    await open("/chat");
    await act(async () => {
      field().dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true })
      );
    });
    await search("bushu");
    expect(asked()).toEqual([]);
    await put("部署");
    await act(async () => {
      field().dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true })
      );
    });
    await tick(PAUSE);
    expect(asked()).toEqual([{ q: "部署" }]);
  });

  // In Firefox the text is in the field before "compositionend", and "input"
  // comes after it.
  it("keeps what an input method put in as it ended", async () => {
    await open("/chat");
    const compose = (type: string, before = () => {}) =>
      act(async () => {
        before();
        field().dispatchEvent(new CompositionEvent(type, { bubbles: true }));
      });
    await compose("compositionstart");
    await put("bushu");
    await compose("compositionend", () =>
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set?.call(field(), "部署")
    );
    expect(field().value).toBe("部署");
    await tick(PAUSE);
    expect(asked()).toEqual([{ q: "部署" }]);
  });

  it.each(["a", "a b", "👍"])(
    "asks for nothing below the minimum and says so: %s",
    async (text) => {
      await open("/chat");
      await search(text);
      expect(asked()).toEqual([]);
      expect(results()?.textContent).toContain(errors.chatSearchTooShort);
      expect(said()).toBe(errors.chatSearchTooShort);
    }
  );

  it("asks for one Chinese character, and not for more than ten words", async () => {
    await open("/chat");
    await search("木");
    expect(asked()).toEqual([{ q: "木" }]);
    await search("ab ".repeat(11));
    expect(asked()).toHaveLength(1);
    expect(results()?.textContent).toContain(
      "Search for at most 200 characters and 10 words."
    );
  });

  it("keeps the earlier results while it looks, and gives up the earlier search", async () => {
    await open("/chat");
    await search("deploy");
    const slow = Promise.withResolvers<Response>();
    const fast = Promise.withResolvers<Response>();
    find = ({ query }) => (query.q === "slow" ? slow.promise : fast.promise);
    await search("slow");
    expect(hits()).toHaveLength(1);
    expect(results()?.getAttribute("aria-busy")).toBe("true");
    await search("slow fast");
    expect(searches[1]?.signal?.aborted).toBe(true);
    expect(searches[2]?.signal?.aborted).toBe(false);
    fast.resolve(Response.json(result([hit({ excerpt: "new answer" })])));
    await tick();
    slow.resolve(Response.json(result([hit({ excerpt: "old answer" })])));
    await tick();
    expect(hits().map((e) => e.textContent)).toEqual([
      expect.stringContaining("new answer"),
    ]);
    expect(results()?.getAttribute("aria-busy")).toBe("false");
  });

  it("gives up the search when the field is cleared", async () => {
    await open("/chat");
    find = () => new Promise(() => {});
    await search("deploy");
    await press(field(), "Escape");
    await tick();
    expect(searches[0]?.signal?.aborted).toBe(true);
  });
});

describe("a result", () => {
  it("tells who, where and when, with the words marked", async () => {
    find = () =>
      result([
        hit({
          excerpt: "The Deploynya of 部署 <b>deploy</b>",
          rootId: uuid(1),
        }),
      ]);
    await open("/chat");
    await search("deploy 部署 hidden");
    const text = hits()[0]?.textContent;
    for (const part of ["Alice Example", "ACME Portal", "1 hour ago"]) {
      expect(text).toContain(part);
    }
    expect(text).toContain("The Deploynya of 部署 <b>deploy</b>");
    expect(marks()).toEqual(["Deploy", "部署", "deploy"]);
  });

  it("tells of the agent it was sent through", async () => {
    find = () =>
      result([
        hit({ via: { channel: "assistant" } }),
        hit({ via: { channel: "mcp", client: "Editor" } }),
        hit(),
      ]);
    await open("/chat?q=deploy");
    const [assistant, client, person] = texts();
    expect(assistant).toContain("via Assistant");
    expect(client).toContain("via Editor");
    expect(person).not.toContain("via");
  });

  it("names the file that was found", async () => {
    find = () => result([hit({ excerpt: "", fileName: "Deploy-Log.txt" })]);
    await open("/chat");
    await search("log");
    expect(hits()[0]?.textContent).toContain("Deploy-Log.txt");
    expect(marks()).toEqual(["Log"]);
  });

  it("by Menara is worded as in the channel, also without what it is about", async () => {
    const system = {
      type: "deploy",
      result: "failed",
      rollback: false,
      environment: "Production",
      component: "acme-web",
      version: "v1.2.3",
      startedBy: null,
      href: null,
    } as const;
    find = () =>
      result([
        hit({ author: null, isSystem: true, system, excerpt: "stored text" }),
        hit({ author: null, isSystem: true, excerpt: "stored acme" }),
        hit({ author: null, excerpt: "acme by nobody" }),
      ]);
    await open("/chat");
    await search("acme");
    const [worded, plain, deleted] = hits().map((e) => e.textContent);
    expect(worded).toContain("Menara");
    expect(worded).toContain(
      "Deploy failed: Production · acme-web · v1.2.3. Started automatically."
    );
    expect(worded).not.toContain("stored text");
    expect(plain).toContain("Menara");
    expect(plain).toContain("stored acme");
    expect(deleted).toContain(messages.people.deletedUser);
    expect(marks()).toEqual(["acme", "acme", "acme"]);
  });

  it("opens at the message, in its thread, and keeps the search beside it", async () => {
    const reply = hit({ rootId: uuid(1) });
    const message = hit({ conversation: general });
    find = () => result([reply, message]);
    await open("/chat");
    await search("deploy");
    expect(hits().map((e) => e.getAttribute("href"))).toEqual([
      `/chat?c=${ACME}&t=${uuid(1)}&m=${reply.messageId}&q=deploy`,
      `/chat?c=${GENERAL}&m=${message.messageId}&q=deploy`,
    ]);
    await click(hits()[1]);
    expect(hits()).toHaveLength(2);
    expect(hits()[1]?.getAttribute("aria-current")).toBe("true");
    expect(asked()).toHaveLength(1);
    // The way back on a narrow page.
    expect(labeled(t.back)?.getAttribute("href")).toBe("/chat?q=deploy");
  });
});

describe("the address", () => {
  it("holds the search, without an entry for what is typed", async () => {
    await open(`/chat?c=${GENERAL}`);
    await search("dep");
    await search("deploy log");
    expect(router.entries()).toEqual([`/chat?c=${GENERAL}&q=deploy+log`]);
    await press(field(), "Escape");
    await tick();
    expect(router.entries()).toEqual([`/chat?c=${GENERAL}`]);
  });

  it("brings the search back on Back, a reload or a copied link", async () => {
    await open(`/chat?q=deploy&in=${ACME}&from=${ALICE.id}`);
    expect(field().value).toBe("deploy");
    expect(asked()).toEqual([
      { q: "deploy", conversationId: ACME, authorId: ALICE.id },
    ]);
    expect(labeled(t.searchIn)?.textContent).toContain("ACME Portal");
    expect(labeled(t.searchFrom)?.textContent).toContain("Alice Example");
    await click(hits()[0]);
    await search("other");
    await act(async () => router.back());
    await tick();
    expect(field().value).toBe("deploy");
  });

  it("does not take back what is being typed", async () => {
    await open("/chat");
    await search("deploy ");
    expect(router.address()).toBe("/chat?q=deploy");
    expect(field().value).toBe("deploy ");
    await put("deploy l");
    expect(field().value).toBe("deploy l");
  });

  it("with a conversation that is not theirs searches their own", async () => {
    await open(`/chat?q=deploy&in=${uuid(0xff)}`);
    expect(asked()).toEqual([{ q: "deploy" }]);
    expect(labeled(t.searchIn)?.textContent).toContain(t.searchAnywhere);
    expect(hits()).toHaveLength(1);
  });
});

describe("the filters", () => {
  it("are there with a search, and offer what is in the sidebar", async () => {
    await open("/chat");
    expect(labeled(t.searchIn)).toBeUndefined();
    await search("deploy");
    await click(labeled(t.searchIn));
    expect(options()).toEqual([
      t.searchAnywhere,
      "Alice Example",
      "General",
      "ACME PortalACME",
    ]);
    await click(option("Alice Example"));
    expect(asked().at(-1)).toEqual({ q: "deploy", conversationId: DIRECT });
    expect(router.entries()).toEqual([`/chat?q=deploy&in=${DIRECT}`]);
    // And back to all of them.
    await click(labeled(t.searchIn));
    await click(option(t.searchAnywhere));
    expect(router.entries()).toEqual(["/chat?q=deploy"]);
  });

  it("offer the people chat shows, oneself among them", async () => {
    await open("/chat?q=deploy");
    await click(labeled(t.searchFrom));
    expect(options()).toEqual([
      t.searchAnyone,
      // After their initials.
      "MEMia Example",
      "AEAlice Example",
      "BEBob Example",
    ]);
    await click(option("Mia Example"));
    expect(asked().at(-1)).toEqual({ q: "deploy", authorId: ME.id });
    // Another word keeps it.
    await search("log");
    expect(asked().at(-1)).toEqual({ q: "log", authorId: ME.id });
  });

  it("name the person of a link who has left", async () => {
    find = () => result([hit({ author: LEFT })]);
    await open(`/chat?q=deploy&from=${LEFT.id}`);
    expect(labeled(t.searchFrom)?.textContent).toContain("Lena Left");
  });

  it("offer to read the people again when that failed", async () => {
    listCandidates = () => new Response("{}", { status: 400 });
    await open("/chat?q=deploy");
    expect(labeled(t.searchFrom)).toBeUndefined();
    expect(container.textContent).toContain(t.peopleLoadFailed);
    listCandidates = () => Response.json([BOB]);
    await click(labeled(t.retry));
    await click(labeled(t.searchFrom));
    expect(options()).toContain("BEBob Example");
  });
});

describe("what it says", () => {
  it("counts for a screen reader", async () => {
    find = () => result([hit(), hit()], { next: uuid(1) });
    await open("/chat");
    await search("deploy");
    expect(said()).toBe("More than 2 messages found");
    find = () => result([hit()]);
    await search("log");
    expect(said()).toBe("1 message found");
  });

  it("when nothing was found, and how far it looked", async () => {
    find = () => result([], { newestOnly: true });
    await open("/chat");
    await search("QA");
    expect(results()?.textContent).toContain(t.searchNothing);
    expect(results()?.textContent).toContain("newest 100,000 messages");
    expect(said()).toBe(t.searchNothing);
    find = () => result([hit()]);
    await search("deploy");
    expect(results()?.textContent).not.toContain("100,000");
    find = () => result([hit()], { newestOnly: true });
    await search("QB");
    expect(results()?.textContent).toContain("newest 100,000 messages");
  });

  it.each([
    [429, "chatSearchBusy"],
    [429, "chatSearchRateLimited"],
    [422, "chatSearchTooSlow"],
  ] as const)(
    "when refused (%s %s), with another try",
    async (status, code) => {
      find = () => refusal(status, code);
      await open("/chat");
      await search("deploy");
      // Once: trying by itself would keep the server busy.
      await tick(5_000);
      expect(asked()).toHaveLength(1);
      expect(alert()?.textContent).toContain(errors[code]);
      find = () => result([hit()]);
      await click(labeled(t.retry, results()));
      expect(alert()).toBeNull();
      expect(hits()).toHaveLength(1);
    }
  );

  it("when it failed, in words of its own", async () => {
    find = () => new Response("Bad Gateway", { status: 502 });
    await open("/chat");
    await search("deploy");
    expect(alert()?.textContent).toContain(t.searchFailed);
    await tick(5_000);
    expect(asked()).toHaveLength(1);
  });
});

describe("more results", () => {
  it("come by the button; a failure keeps those there are", async () => {
    const [first, second] = [hit(), hit({ excerpt: "older deploy" })];
    find = ({ query }) =>
      query.before
        ? result([second])
        : result([first], { next: first.messageId });
    await open("/chat?q=deploy");
    const more = find;
    find = () => refusal(429, "chatSearchBusy");
    await click(labeled(t.loadMore));
    expect(hits()).toHaveLength(1);
    expect(alert()?.textContent).toContain(errors.chatSearchBusy);
    find = more;
    await click(labeled(t.retry, results()));
    expect(asked().at(-1)).toEqual({ q: "deploy", before: first.messageId });
    expect(hits()).toHaveLength(2);
    expect(labeled(t.loadMore)).toBeUndefined();
  });
});

/** How often the path was asked for since the last `paths = []`. */
const reads = (path: string) => paths.filter((p) => p === path).length;

/** What the live stream tells of a hit. */
const happens = (
  { messageId, rootId, conversation }: ChatSearchHit,
  change: ChatEvent["change"]
) =>
  act(async () => {
    void applyChatEvent(client, {
      conversationId: conversation.id,
      rootId,
      messageId,
      change,
      affectsUnread: false,
    });
    await vi.advanceTimersByTimeAsync(10);
  });
const texts = () => hits().map((e) => e.textContent);
const older = (one: ChatSearchHit) => hit({ ...one, messageId: uuid(0x10) });

describe("what is not theirs to read any more", () => {
  it("leaves the results: a deleted message", async () => {
    const [gone, kept] = [hit(), hit()];
    find = () => result([gone, kept]);
    await open("/chat?q=deploy");
    expect(hits()).toHaveLength(2);
    await happens(gone, "removed");
    expect(hits().map((e) => e.getAttribute("href"))).toEqual([
      `${chatHref(ACME, { messageId: kept.messageId })}&q=deploy`,
    ]);
    expect(said()).toBe("1 message found");
  });

  it("leaves the results: a message deleted but kept for its replies", async () => {
    const [gone, kept] = [hit({ excerpt: "secret" }), hit()];
    find = () => result([gone, kept]);
    await open("/chat?q=deploy");
    answers["get-message"] = () =>
      Response.json(messageOf(gone, { deleted: true, body: null }));
    await happens(gone, "message");
    expect(texts()).toEqual([expect.stringContaining("The Deploy is done")]);
    expect(reads("get-message")).toBe(1);
    expect(asked()).toHaveLength(1);
  });

  it("leaves the results: a changed message that is not there any more", async () => {
    const gone = hit();
    find = () => result([gone]);
    await open("/chat?q=deploy");
    answers["get-message"] = notFound;
    await happens(gone, "message");
    expect(hits()).toHaveLength(0);
    expect(results()?.textContent).toContain(t.searchNothing);
  });

  it("stays for a reaction, which is read but not searched for again", async () => {
    const one = hit({ editedAt: "2027-01-04T11:30:00.000Z" });
    find = () => result([one]);
    await open("/chat?q=deploy");
    answers["get-message"] = () =>
      Response.json(messageOf(one, { editedAt: one.editedAt }));
    await happens(one, "message");
    expect(hits()).toHaveLength(1);
    expect(reads("get-message")).toBe(1);
    expect(asked()).toHaveLength(1);
  });

  it("is not read for a message that no search found", async () => {
    await open("/chat?q=deploy");
    await happens(hit(), "message");
    expect(reads("get-message")).toBe(0);
  });

  it("is searched for again when its text changed", async () => {
    const one = hit({ excerpt: "deploy with secret" });
    find = () => result([one]);
    await open("/chat?q=deploy");
    const editedAt = "2027-01-04T11:59:00.000Z";
    find = () => result([{ ...one, excerpt: "deploy without", editedAt }]);
    answers["get-message"] = () => Response.json(messageOf(one, { editedAt }));
    await happens(one, "message");
    expect(reads("get-message")).toBe(1);
    await tick(JOINED);
    expect(texts()).toEqual([expect.stringContaining("deploy without")]);
    expect(asked()).toHaveLength(2);
  });

  it("is searched for again once for edits that follow each other", async () => {
    const all = [hit(), hit(), hit()];
    find = () => result(all);
    await open("/chat?q=deploy");
    const editedAt = "2027-01-04T11:59:00.000Z";
    for (const one of all) {
      answers["get-message"] = () =>
        Response.json(messageOf(one, { editedAt }));
      await happens(one, "message");
      await tick(1_500);
    }
    expect(asked()).toHaveLength(1);
    // One that is deleted meanwhile does not wait.
    await happens(all[0] ?? hit(), "removed");
    expect(hits()).toHaveLength(2);
    await tick(JOINED);
    expect(asked()).toHaveLength(2);
    await tick(10_000);
    expect(asked()).toHaveLength(2);
  });

  it("is searched for again every ten seconds while edits do not end", async () => {
    const one = hit();
    find = () => result([one]);
    await open("/chat?q=deploy");
    for (let n = 0; n < 24; n++) {
      answers["get-message"] = () =>
        Response.json(messageOf(one, { editedAt: `2027-01-04T11:59:${n}Z` }));
      await happens(one, "message");
      await tick(980);
    }
    expect(asked()).toHaveLength(3);
  });

  it("leaves at once when one deletes it, before anything is read again", async () => {
    for (const removed of [true, false]) {
      const one = hit({ author: ME });
      find = () => result([one]);
      client.removeQueries({ queryKey: ["chat", "search"] });
      await open(`/chat?q=deploy${removed}`);
      expect(hits()).toHaveLength(1);
      answers["delete-message"] = () => Response.json({ removed });
      answers["get-message"] = () => new Promise(() => {});
      await act(async () => {
        void deleteChatMessage(client, messageOf(one));
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(hits()).toHaveLength(0);
    }
  });

  it("is searched for again after one's own edit", async () => {
    const one = hit({ author: ME, excerpt: "deploy with secret" });
    find = () => result([one]);
    await open("/chat?q=deploy");
    const editedAt = "2027-01-04T11:59:00.000Z";
    find = () => result([]);
    const edited = () => Response.json(messageOf(one, { editedAt }));
    answers["edit-message"] = edited;
    answers["get-message"] = edited;
    await act(async () => {
      void editChatMessage(client, messageOf(one), "nothing");
      await vi.advanceTimersByTimeAsync(JOINED);
    });
    expect(hits()).toHaveLength(0);
  });

  it("leaves when the stream comes back, whatever was missed", async () => {
    await open("/chat?q=deploy");
    find = () => result([]);
    await act(async () => {
      void catchUpChat(client, { spread: true });
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(asked()).toHaveLength(2);
    expect(hits()).toHaveLength(0);
  });

  it.each(["removed", "message"] as const)(
    "does not come with an answer from before (%s)",
    async (change) => {
      const [gone, kept] = [hit(), hit()];
      const slow = Promise.withResolvers<Response>();
      find = () => slow.promise;
      await open("/chat?q=deploy");
      answers["get-message"] = () =>
        Response.json(messageOf(gone, { deleted: true, body: null }));
      await happens(gone, change);
      slow.resolve(Response.json(result([gone, kept])));
      await tick();
      await tick();
      expect(hits()).toHaveLength(1);
    }
  );

  it("does not come back with more results that were under way", async () => {
    const [gone, kept] = [hit(), hit()];
    const slow = Promise.withResolvers<Response>();
    find = ({ query }) =>
      query.before
        ? slow.promise
        : result([gone, kept], { next: kept.messageId });
    await open("/chat?q=deploy");
    await click(labeled(t.loadMore));
    await happens(gone, "removed");
    expect(hits()).toHaveLength(1);
    slow.resolve(Response.json(result([older(kept)])));
    await tick();
    expect(hits().map((e) => e.getAttribute("href"))).toEqual([
      expect.stringContaining(kept.messageId),
      expect.stringContaining(uuid(0x10)),
    ]);
  });

  it("leaves the results: a conversation that closed to them", async () => {
    const slow = Promise.withResolvers<Response>();
    find = ({ query }) =>
      query.before
        ? slow.promise
        : result([hit(), hit({ conversation: general })], { next: uuid(1) });
    await open("/chat?q=deploy");
    expect(hits()).toHaveLength(2);
    await click(labeled(t.loadMore));
    // Found out by opening it.
    answers["get-messages"] = notFound;
    answers["list-people"] = notFound;
    listed = [general, direct];
    await click(hits()[0]);
    expect(texts()).toEqual([expect.stringContaining("General")]);
    slow.resolve(Response.json(result([older(hit())])));
    await tick();
    expect(texts()).toEqual([expect.stringContaining("General")]);
  });

  it("is only the thread when that is gone", async () => {
    const thread = uuid(1);
    const others = [hit(), hit({ conversation: general })];
    const inThread = hit({ rootId: thread, excerpt: "in the thread" });
    find = () => result([inThread, ...others]);
    await open("/chat?q=deploy");
    answers["get-thread"] = notFound;
    find = () => result(others);
    await click(hits()[0]);
    expect(texts()).toEqual([
      expect.stringContaining("ACME Portal"),
      expect.stringContaining("General"),
    ]);
  });
});

describe("a search for edited text that fails", () => {
  const one = hit({ excerpt: "deploy with secret" });
  const editedAt = "2027-01-04T11:59:00.000Z";
  const anew = () => result([{ ...one, excerpt: "deploy without", editedAt }]);
  /** The search fails from the first time it is asked again. */
  const failAfterEdit = async (fail: () => Response | Promise<Response>) => {
    find = () => result([one]);
    await open("/chat?q=deploy");
    find = fail;
    answers["get-message"] = () => Response.json(messageOf(one, { editedAt }));
    await happens(one, "message");
    await tick(JOINED);
    expect(asked()).toHaveLength(2);
    expect(texts()).toEqual([expect.stringContaining("with secret")]);
    expect(alert()).not.toBeNull();
  };

  it.each([
    ["it took too long", () => refusal(422, "chatSearchTooSlow")],
    ["too many search at once", () => refusal(429, "chatSearchBusy")],
    ["there is no network", () => Promise.reject(new TypeError("Failed"))],
  ])("is asked again by itself when %s", async (_, fail) => {
    await failAfterEdit(fail);
    find = anew;
    await tick(4_900);
    expect(asked()).toHaveLength(2);
    await tick(200);
    expect(asked()).toHaveLength(3);
    expect(texts()).toEqual([expect.stringContaining("deploy without")]);
    expect(alert()).toBeNull();
    await tick(300_000);
    expect(asked()).toHaveLength(3);
  });

  it("waits longer each time, and gives up after three", async () => {
    await failAfterEdit(() => refusal(422, "chatSearchTooSlow"));
    for (const [pause, count] of [
      [5_100, 3],
      [14_800, 3],
      [300, 4],
      [44_600, 4],
      [500, 5],
      [600_000, 5],
    ] as const) {
      await tick(pause);
      expect(asked()).toHaveLength(count);
    }
    expect(alert()).not.toBeNull();
  });

  it("waits as long as the server says", async () => {
    await failAfterEdit(() =>
      Response.json(
        {
          error: errors.chatSearchRateLimited,
          code: "chatSearchRateLimited",
          params: { retryAfterSeconds: 40 },
        },
        { status: 429 }
      )
    );
    find = anew;
    await tick(39_800);
    expect(asked()).toHaveLength(2);
    await tick(300);
    expect(texts()).toEqual([expect.stringContaining("deploy without")]);
  });

  it("is not asked again off screen, but when it is shown", async () => {
    await failAfterEdit(() => refusal(422, "chatSearchTooSlow"));
    const me = client.getQueryData(ME_QUERY_KEY);
    answers["/api/me"] = () => Response.json(me);
    await press(field(), "Escape");
    await tick(20_000);
    expect(asked()).toHaveLength(2);
    find = anew;
    await search("deploy");
    expect(asked()).toHaveLength(3);
    expect(texts()).toEqual([expect.stringContaining("deploy without")]);
  });

  it("is not asked again once the person did", async () => {
    await failAfterEdit(() => refusal(422, "chatSearchTooSlow"));
    find = anew;
    await click(labeled(t.retry, results()));
    expect(texts()).toEqual([expect.stringContaining("deploy without")]);
    await tick(300_000);
    expect(asked()).toHaveLength(3);
  });

  it("is asked again although more results came meanwhile", async () => {
    find = () => result([one], { next: one.messageId });
    await open("/chat?q=deploy");
    find = () => refusal(422, "chatSearchTooSlow");
    answers["get-message"] = () => Response.json(messageOf(one, { editedAt }));
    await happens(one, "message");
    await tick(JOINED);
    find = ({ query }) => (query.before ? result([older(one)]) : anew());
    await click(labeled(t.loadMore));
    expect(hits()).toHaveLength(2);
    expect(texts()[0]).toContain("with secret");
    await tick(5_000);
    expect(texts()[0]).toContain("deploy without");
  });

  it("is asked once when that is answered, whatever is loaded after it", async () => {
    find = () => result([one], { next: one.messageId });
    await open("/chat?q=deploy");
    answers["get-message"] = () => Response.json(messageOf(one, { editedAt }));
    await happens(one, "message");
    await tick(JOINED);
    find = () => result([older(one)]);
    await click(labeled(t.loadMore));
    await tick(300_000);
    expect(asked()).toHaveLength(3);
  });

  it("is not asked again when it is not theirs", async () => {
    await failAfterEdit(notFound);
    await tick(300_000);
    expect(asked()).toHaveLength(2);
  });
});

describe("a hit whose message was not found", () => {
  const readList = () =>
    act(async () => {
      void client.invalidateQueries({ queryKey: ["chat", "conversations"] });
      await vi.advanceTimersByTimeAsync(10);
    });
  /** A search with this hit, which the server then says is not there. */
  const lose = async () => {
    const one = hit();
    find = () => result([one, hit({ excerpt: "another deploy" })]);
    await open("/chat?q=deploy");
    answers["get-message"] = notFound;
    await happens(one, "message");
    expect(hits()).toHaveLength(1);
    return one;
  };

  it("is there again with the next list, if the search still finds it", async () => {
    await lose();
    await readList();
    expect(asked()).toHaveLength(2);
    expect(hits()).toHaveLength(2);
    await readList();
    expect(asked()).toHaveLength(2);
  });

  it("does not show for a moment when it is gone", async () => {
    const gone = await lose();
    const slow = Promise.withResolvers<Response>();
    find = () => slow.promise;
    await readList();
    expect(hits()).toHaveLength(1);
    slow.resolve(Response.json(result([])));
    await tick();
    expect(hits()).toHaveLength(0);
    // Nor in a search that was not on screen.
    find = () => result([gone]);
    await tick();
    expect(hits()).toHaveLength(0);
  });

  it("stays away while the search cannot be asked again", async () => {
    await lose();
    find = () => refusal(429, "chatSearchRateLimited");
    await readList();
    expect(hits()).toHaveLength(1);
  });

  it("stays away for good once it is deleted", async () => {
    const one = await lose();
    await happens(one, "removed");
    await readList();
    expect(asked()).toHaveLength(1);
    expect(hits()).toHaveLength(1);
  });

  it("is there for the next person after a sign-out", async () => {
    const one = await lose();
    act(() => forgetClosed(client));
    client.removeQueries({ queryKey: ["chat"] });
    find = () => result([one]);
    await open("/chat?q=deploy again");
    expect(hits()).toHaveLength(1);
  });

  it("is there for them in a direct conversation that had closed", async () => {
    const one = hit({ conversation: direct });
    listed = [general, acme];
    find = () => result([one]);
    answers["get-messages"] = notFound;
    answers["list-people"] = notFound;
    await open(`/chat?c=${DIRECT}&q=deploy`);
    expect(hits()).toHaveLength(0);
    act(() => forgetClosed(client));
    client.removeQueries({ queryKey: ["chat"] });
    await open("/chat?q=deploy again");
    expect(hits()).toHaveLength(1);
  });
});

describe("hits and the list of conversations", () => {
  it("shows none of a conversation that left the list", async () => {
    find = () => result([hit(), hit({ conversation: general })]);
    await open("/chat?q=deploy");
    expect(hits()).toHaveLength(2);
    listed = [general, direct];
    await act(async () => {
      void client.invalidateQueries({ queryKey: ["chat", "conversations"] });
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(texts()).toEqual([expect.stringContaining("General")]);
    expect(said()).toBe("1 message found");
    // Theirs again.
    listed = [general, acme, direct];
    await act(async () => {
      void client.invalidateQueries({ queryKey: ["chat", "conversations"] });
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(hits()).toHaveLength(2);
  });

  it("shows those of a direct one that is not in it", async () => {
    listed = [general, acme];
    find = () => result([hit({ conversation: direct })]);
    await open("/chat?q=deploy");
    expect(hits()).toHaveLength(1);
  });

  it("reads the list again for a channel it does not have yet", async () => {
    listed = [general];
    await open("/chat");
    listed = [general, acme];
    await search("deploy");
    expect(hits()).toHaveLength(1);
  });
});

describe("results on screen", () => {
  it("are not those of a search that ended before", async () => {
    await open("/chat");
    await search("deploy");
    await press(field(), "Escape");
    await tick();
    find = () => new Promise(() => {});
    await search("other");
    expect(hits()).toHaveLength(0);
    expect(results()?.getAttribute("aria-busy")).toBe("true");
  });

  it("stay when reading them again fails, which is said", async () => {
    await open("/chat?q=deploy");
    find = () => refusal(429, "chatSearchRateLimited");
    await act(async () => {
      void client.invalidateQueries({ queryKey: ["chat", "search"] });
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(hits()).toHaveLength(1);
    expect(alert()?.textContent).toContain(errors.chatSearchRateLimited);
    find = () => result([hit(), hit()]);
    await click(labeled(t.retry, results()));
    expect(alert()).toBeNull();
    expect(hits()).toHaveLength(2);
  });

  it("go on with the next ones when all that were loaded are gone", async () => {
    const gone = hit();
    const slow = Promise.withResolvers<Response>();
    find = ({ query }) =>
      query.before ? slow.promise : result([gone], { next: gone.messageId });
    await open("/chat?q=deploy");
    await happens(gone, "removed");
    expect(asked().at(-1)).toEqual({ q: "deploy", before: gone.messageId });
    expect(results()?.textContent).not.toContain(t.searchNothing);
    expect(said()).toBe("");
    slow.resolve(Response.json(result([older(gone)])));
    await tick();
    expect(hits()).toHaveLength(1);
  });

  it("go on no more once that failed, until asked to", async () => {
    const gone = hit();
    find = ({ query }) =>
      query.before
        ? refusal(429, "chatSearchBusy")
        : result([gone], { next: gone.messageId });
    await open("/chat?q=deploy");
    await happens(gone, "removed");
    await tick(5_000);
    expect(asked()).toHaveLength(2);
    expect(alert()?.textContent).toContain(errors.chatSearchBusy);
    expect(results()?.textContent).not.toContain(t.searchNothing);
  });

  // React tells of a <search> with an error in every run of the tests.
  it("are made of elements that React knows", async () => {
    await open("/chat?q=deploy");
    expect(container.querySelector("search")).toBeNull();
    expect(container.querySelector('[role="search"]')).not.toBeNull();
  });
});
