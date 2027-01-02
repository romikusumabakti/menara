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
  ChatPerson,
  ChatSearchHit,
  ChatSearchResult,
} from "@/lib/chat/types";
import { chatHref } from "@/lib/nav-path";
import {
  applyChatEvent,
  forgetConversation,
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
  createdAt: "2027-01-04T11:00:00.000Z",
  excerpt: "The Deploy is done",
  fileName: null,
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

const refusal = (status: number, code: keyof typeof errors) =>
  Response.json({ error: errors[code], code }, { status });

function answer(path: string): unknown {
  switch (path) {
    case "list-conversations":
      return [general, acme, direct];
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
  find = () => result([hit()]);
  listCandidates = () => Response.json([ALICE, BOB]);
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://localhost");
    const path = url.pathname.replace("/api/chat/", "");
    const signal = init?.signal ?? undefined;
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

describe("what is not theirs to read any more", () => {
  it("leaves the results: a deleted message", async () => {
    const [gone, kept] = [hit(), hit()];
    find = () => result([gone, kept]);
    await open("/chat?q=deploy");
    expect(hits()).toHaveLength(2);
    await act(async () => {
      void applyChatEvent(client, {
        conversationId: gone.conversation.id,
        rootId: null,
        messageId: gone.messageId,
        change: "removed",
        affectsUnread: false,
      });
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(hits().map((e) => e.getAttribute("href"))).toEqual([
      `${chatHref(ACME, { messageId: kept.messageId })}&q=deploy`,
    ]);
  });

  it("leaves the results: a conversation that closed to them", async () => {
    find = () => result([hit(), hit({ conversation: general })]);
    await open("/chat?q=deploy");
    expect(hits()).toHaveLength(2);
    await act(async () => {
      forgetConversation(client, ACME);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(hits().map((e) => e.textContent)).toEqual([
      expect.stringContaining("General"),
    ]);
  });
});
