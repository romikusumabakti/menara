// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ME_QUERY_KEY } from "@/web/query-client";
import messages from "../messages/en.json";

// The assistant beside any page: its open state and chat live in the shell's
// provider, the shortcut and the header button drive it, and the real chat
// (hook, pane) renders inside.

const push = vi.hoisted(() => vi.fn());
const nav = vi.hoisted(() => ({ pathname: "/projects", search: "" }));
const api = vi.hoisted(() => ({
  conversations: new Map<string, unknown>(),
  gone: null as Error | null,
  createConversation: vi.fn(),
  sendMessage: vi.fn(),
}));
/** The chat throws while it renders. */
const crash = vi.hoisted(() => ({ on: false }));
vi.mock("@/web/components/assistant/chat-pane", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/web/components/assistant/chat-pane")
    >();
  return {
    ChatPane: (props: React.ComponentProps<typeof actual.ChatPane>) => {
      if (crash.on) throw new Error("boom");
      return <actual.ChatPane {...props} />;
    },
  };
});
vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.search),
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children?: React.ReactNode;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const never = vi.hoisted(() => () => new Promise(() => {}));
vi.mock("@/web/api/assistant", () => ({
  getAllowanceQuery: () => ({
    queryKey: ["assistant", "getAllowance"],
    queryFn: never,
  }),
  getConversationQuery: (id: string) => ({
    queryKey: ["assistant", "getConversation", [id]],
    queryFn: async () => {
      const found = api.conversations.get(id);
      if (!found && api.gone) throw api.gone;
      return found ?? never();
    },
  }),
  assistantSuggestionsQuery: () => ({
    queryKey: ["assistant", "suggestions"],
    queryFn: never,
  }),
  listConversationsQuery: () => ({
    queryKey: ["assistant", "listConversations"],
    queryFn: never,
  }),
  listDraftProjectsQuery: () => ({
    queryKey: ["assistant", "listDraftProjects"],
    queryFn: never,
  }),
  listIssueAttachmentsQuery: (key: string) => ({
    queryKey: ["assistant", "listIssueAttachments", [key]],
    queryFn: never,
  }),
  answerStreamUrl: (id: string) => `/stream/${id}`,
  createConversation: api.createConversation,
  sendMessage: api.sendMessage,
}));
vi.mock("@/web/api/assistant-transport", () => ({
  AssistantChatTransport: class {
    reconnectToStream() {
      return Promise.resolve(null);
    }
    sendMessages() {
      return Promise.resolve(null);
    }
  },
}));
vi.mock("@/web/api/project-catalog", () => ({
  listProjectsQuery: () => ({
    queryKey: ["project-catalog", "listProjects", []],
    queryFn: never,
  }),
}));
vi.mock("@/web/api/environments", () => ({
  listEnvironmentsQuery: () => ({
    queryKey: ["environments", "listEnvironments", []],
    queryFn: never,
  }),
}));

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { ApiError } from "@/web/api/client";
import {
  AssistantPanel,
  AssistantPanelToggle,
} from "@/web/components/assistant/assistant-panel";
import {
  ASSISTANT_COMPOSER_ID,
  ASSISTANT_PANEL_ID,
  AssistantPanelProvider,
  PANEL_COMPOSER_ID,
  useAssistantPanel,
} from "@/web/components/assistant/assistant-panel-provider";
import {
  clearPanelState,
  PANEL_STORAGE_KEY,
} from "@/web/components/assistant/assistant-panel-storage";
import { AssistantShortcut } from "@/web/components/assistant/assistant-shortcut";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.assistant;
const C1 = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4a01";
const C2 = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4a02";
const originalMatchMedia = window.matchMedia;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: QueryClient;
let wide: boolean;
let userId: string;
let available: boolean;
let dialogOpen: boolean;
let extra: React.ReactNode;
let panel: ReturnType<typeof useAssistantPanel>;

function Probe() {
  panel = useAssistantPanel();
  return null;
}

/** The shell as route.tsx lays it out: header, page, panel, shortcut. */
async function render() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages}>
          <AssistantPanelProvider
            key={userId}
            userId={userId}
            available={available}
          >
            <Probe />
            <header>
              <AssistantPanelToggle />
            </header>
            <main id="main-content" tabIndex={-1}>
              {extra}
            </main>
            <AssistantPanel />
            <AssistantShortcut />
            <Dialog open={dialogOpen}>
              <DialogContent>
                <DialogTitle>Other</DialogTitle>
                <DialogDescription>Dialog</DialogDescription>
                <input id="in-dialog" />
              </DialogContent>
            </Dialog>
          </AssistantPanelProvider>
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await settle();
}

/** Lets the panel's lazy chat load, and what it then does run. */
async function settle() {
  await act(async () => {
    await vi.dynamicImportSettled();
  });
}

/** Unmounts and mounts again, as a reload does (sessionStorage stays). */
async function reload() {
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
}

async function go(pathname: string, search = "") {
  nav.pathname = pathname;
  nav.search = search;
  await render();
}

async function press(init: KeyboardEventInit = {}, target?: Element) {
  const event = new KeyboardEvent("keydown", {
    key: "j",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  await act(async () => {
    (target ?? document.activeElement ?? document.body).dispatchEvent(event);
  });
  await settle();
  return event;
}
const NEW_CHAT_KEYS = { key: "O", shiftKey: true };

const shown = () => document.getElementById(ASSISTANT_PANEL_ID);
const box = () => document.getElementById(PANEL_COMPOSER_ID);
const button = (name: string, within: ParentNode = document) =>
  within.querySelector<HTMLElement>(`[aria-label="${name}"]`);
const stored = () =>
  JSON.parse(sessionStorage.getItem(PANEL_STORAGE_KEY) ?? "null");
const conversation = (id: string, title: string) => ({
  id,
  title,
  temporary: false,
  drafts: [],
  messages: [],
});

beforeEach(async () => {
  crash.on = false;
  api.createConversation.mockReset().mockResolvedValue({ id: C1 });
  api.sendMessage.mockReset().mockResolvedValue({});
  wide = true;
  userId = "user-1";
  available = true;
  dialogOpen = false;
  extra = <input id="field" />;
  nav.pathname = "/projects";
  nav.search = "";
  api.gone = null;
  api.conversations = new Map([
    [C1, conversation(C1, "First chat")],
    [C2, conversation(C2, "Second chat")],
  ]);
  sessionStorage.clear();
  window.matchMedia = ((query: string) => ({
    matches: query === "(min-width: 80rem)" ? wide : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(ME_QUERY_KEY, {
    user: { id: "user-1" },
    orgRole: "member",
    session: { impersonated: false },
  });
  queryClient.setQueryData(["assistant", "getAllowance"], {
    enabled: true,
    readsImages: true,
    usedFraction: 0,
    capReached: false,
    resetsAt: "2026-11-16T17:00:00.000Z",
  });
  queryClient.setQueryData(["assistant", "listConversations"], {
    pinned: [{ id: C1, title: "First chat", updatedAt: "2026-11-01T00:00Z" }],
    recent: [
      { id: C2, title: "Second chat", updatedAt: "2026-11-20T00:00Z" },
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `old-${i}`,
        title: `Old ${i}`,
        updatedAt: `2026-11-${String(15 - i).padStart(2, "0")}T00:00Z`,
      })),
    ],
  });
  queryClient.setQueryData(
    ["project-catalog", "listProjects", []],
    [{ id: "p1", key: "ACME", name: "Acme" }]
  );
  queryClient.setQueryData(["environments", "listEnvironments", []], []);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await render();
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  window.matchMedia = originalMatchMedia;
  push.mockClear();
});

describe("Ctrl/Cmd+J", () => {
  it("opens and focuses the box, focuses it from the page, and closes from inside", async () => {
    const field = document.getElementById("field");
    field?.focus();
    const event = await press();
    expect(event.defaultPrevented).toBe(true);
    expect(push).not.toHaveBeenCalled();
    expect(shown()?.tagName).toBe("ASIDE");
    expect(shown()?.getAttribute("aria-label")).toBe(t.title);
    expect(document.activeElement).toBe(box());

    // Open, focus on the page: to the box, still open.
    document.getElementById("main-content")?.focus();
    await press();
    expect(document.activeElement).toBe(box());

    // From inside: closed, focus back where it was last.
    await press();
    expect(shown()).toBeNull();
    expect(document.activeElement?.id).toBe("main-content");
  });

  it("returns focus to the page when what had it is gone", async () => {
    document.getElementById("field")?.focus();
    await press();
    extra = null;
    await render();
    await press();
    expect(shown()).toBeNull();
    expect(document.activeElement?.id).toBe("main-content");
  });

  it("returns focus to where it was when the box was reached by a click", async () => {
    await act(async () => panel.openPanel());
    document.getElementById("field")?.focus();
    box()?.focus();
    await press();
    expect(document.activeElement?.id).toBe("field");
  });

  it("leaves the key alone in the rich-text editor and while a dialog is open", async () => {
    extra = (
      <div contentEditable suppressContentEditableWarning id="editor">
        text
      </div>
    );
    await render();
    const editor = document.getElementById("editor") as HTMLElement;
    expect((await press({}, editor)).defaultPrevented).toBe(false);
    dialogOpen = true;
    await render();
    const inDialog = document.getElementById("in-dialog") as HTMLElement;
    expect((await press({}, inDialog)).defaultPrevented).toBe(false);
    expect((await press(NEW_CHAT_KEYS, inDialog)).defaultPrevented).toBe(false);
    expect(shown()).toBeNull();
  });

  it("on the Assistant page focuses its box and opens nothing", async () => {
    extra = <textarea id={ASSISTANT_COMPOSER_ID} />;
    await go("/assistant");
    await press();
    expect(document.activeElement?.id).toBe(ASSISTANT_COMPOSER_ID);
    expect(push).not.toHaveBeenCalled();
    await go("/projects");
    expect(shown()).toBeNull();
  });
});

describe("Ctrl/Cmd+Shift+O", () => {
  it("opens New chat in the panel, leaving the open chat", async () => {
    await act(async () => {
      panel.openConversation(C1);
      panel.openPanel();
    });
    expect(shown()?.querySelector("h2")?.textContent).toBe("First chat");
    await press(NEW_CHAT_KEYS, document.body);
    expect(push).not.toHaveBeenCalled();
    expect(panel.conversationId).toBeNull();
    expect(shown()?.querySelector("h2")?.textContent).toBe(t.newChat);
    expect(document.activeElement).toBe(box());
  });

  it("on the Assistant page opens its new chat, as before", async () => {
    extra = <textarea id={ASSISTANT_COMPOSER_ID} />;
    await go("/assistant");
    await press(NEW_CHAT_KEYS, document.body);
    expect(push).toHaveBeenCalledExactlyOnceWith("/assistant");
    expect(document.activeElement?.id).toBe(ASSISTANT_COMPOSER_ID);
  });
});

describe("the docked panel", () => {
  it("stays mounted, with its chat, when the page changes", async () => {
    await act(async () => {
      panel.openConversation(C1);
      panel.openPanel();
    });
    const before = box();
    await go("/issues");
    expect(box()).toBe(before);
    expect(panel.conversationId).toBe(C1);
  });

  it("is hidden on the Assistant page and back afterwards", async () => {
    await act(async () => {
      panel.openConversation(C1);
      panel.openPanel();
    });
    await go("/assistant");
    expect(shown()).toBeNull();
    expect(button(t.title)).toBeNull();
    await go("/issues");
    expect(shown()).not.toBeNull();
    expect(panel.conversationId).toBe(C1);
  });

  it("comes back after a reload without taking the focus", async () => {
    await act(async () => {
      panel.openConversation(C1);
      panel.openPanel();
    });
    expect(stored()).toEqual({ userId, open: true, conversationId: C1 });
    await reload();
    expect(shown()?.querySelector("h2")?.textContent).toBe("First chat");
    expect(document.activeElement).toBe(document.body);
  });

  it("opens New chat, quietly, in place of a chat that is gone", async () => {
    api.conversations.clear();
    api.gone = new ApiError(404, "Not found");
    sessionStorage.setItem(
      PANEL_STORAGE_KEY,
      JSON.stringify({ userId, open: true, conversationId: C1 })
    );
    await reload();
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(panel.conversationId).toBeNull();
    expect(stored().conversationId).toBeNull();
    expect(shown()?.querySelector("h2")?.textContent).toBe(t.newChat);
    expect(document.activeElement).toBe(document.body);
  });
});

describe("below 80rem", () => {
  beforeEach(async () => {
    wide = false;
    await reload();
  });

  it("is a labeled sheet that closes when the page changes, keeping the chat", async () => {
    await act(async () => {
      panel.openConversation(C1);
      panel.openPanel();
    });
    expect(shown()?.dataset.slot).toBe("sheet-content");
    expect(shown()?.getAttribute("aria-label")).toBe(t.title);
    await go("/issues");
    expect(panel.open).toBe(false);
    expect(panel.conversationId).toBe(C1);
  });

  it("closes too when only the page's search changes", async () => {
    await act(async () => panel.openPanel());
    await go("/projects", "tab=usage");
    expect(panel.open).toBe(false);
  });

  it("is closed by the shortcut and not reopened by a reload", async () => {
    await press({}, document.body);
    expect(panel.open).toBe(true);
    await reload();
    expect(panel.open).toBe(false);
    await press({}, document.body);
    act(() => box()?.focus());
    await press();
    expect(panel.open).toBe(false);
  });
});

describe("the stored state", () => {
  it("of another user is ignored and dropped", async () => {
    sessionStorage.setItem(
      PANEL_STORAGE_KEY,
      JSON.stringify({ userId: "user-2", open: true, conversationId: C2 })
    );
    await reload();
    expect(shown()).toBeNull();
    expect(panel.conversationId).toBeNull();
    expect(stored()).toBeNull();
  });

  it("that is not ours to read counts as none", async () => {
    sessionStorage.setItem(PANEL_STORAGE_KEY, "{nope");
    await reload();
    expect(panel.open).toBe(false);
  });

  it("is removed by signing out", async () => {
    await act(async () => panel.openPanel());
    expect(stored()).not.toBeNull();
    clearPanelState();
    expect(stored()).toBeNull();
  });
});

describe("availability", () => {
  it("without a project or with the assistant off nothing shows or opens", async () => {
    available = false;
    await render();
    expect(button(t.title)).toBeNull();
    expect((await press({}, document.body)).defaultPrevented).toBe(false);
    await act(async () => panel.openPanel());
    expect(panel).toMatchObject({ available: false, open: false });
    expect(shown()).toBeNull();
  });

  it("outside the shell the hook is unavailable and does nothing", async () => {
    await act(async () => root.render(<Probe />));
    expect(panel.available).toBe(false);
    expect(() => panel.toggle()).not.toThrow();
  });
});

describe("the header button", () => {
  it("opens and closes the panel and says which", async () => {
    const toggle = () => button(t.title, container) as HTMLElement;
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    toggle().focus();
    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(toggle().getAttribute("aria-controls")).toBe(ASSISTANT_PANEL_ID);
    expect(document.activeElement).toBe(box());
    toggle().focus();
    await act(async () => toggle().click());
    expect(shown()).toBeNull();
    expect(document.activeElement).toBe(toggle());
  });
});

describe("the panel's header", () => {
  beforeEach(async () => {
    await act(async () => {
      panel.openConversation(C1);
      panel.openPanel();
    });
  });

  it("offers the 10 latest chats and all of them, and opens the picked one", async () => {
    await act(async () => button(t.recentChatsMenu)?.click());
    const items = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ];
    const titles = items.map((i) => i.textContent);
    expect(titles).toHaveLength(11);
    expect(titles[0]).toBe("Second chat");
    expect(titles).not.toContain("First chat");
    expect(titles.at(-1)).toBe(t.allChats);
    expect(items.at(-1)?.getAttribute("href")).toBe("/assistant");
    await act(async () => items[0]?.click());
    expect(panel.conversationId).toBe(C2);
  });

  it("shares the open chat once it has something in it", async () => {
    const share = messages.assistantShare.action;
    const named = () =>
      shown()?.querySelectorAll(`[aria-label="${share}"]`).length;
    expect(named()).toBe(0);
    await act(async () => {
      queryClient.setQueryData(["assistant", "getConversation", [C1]], {
        ...conversation(C1, "First chat"),
        messages: [
          { id: "q", role: "user", content: "Why?", status: "done" },
          { id: "a", role: "assistant", content: "So.", status: "done" },
        ].map((m) => ({ ...m, files: [], attachmentIds: [], toolCalls: [] })),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // In the header only, not in the chat's toolbar too.
    expect(named()).toBe(1);
    await act(async () => button(t.newChat)?.click());
    expect(named()).toBe(0);
  });

  it("starts a new chat, links the full page, and closes", async () => {
    expect(button(t.openFullPage)?.getAttribute("href")).toBe(
      `/assistant?c=${C1}`
    );
    await act(async () => button(t.newChat)?.click());
    expect(panel.conversationId).toBeNull();
    expect(document.activeElement).toBe(box());
    expect(button(t.openFullPage)?.getAttribute("href")).toBe("/assistant");
    await act(async () => button(t.closeAssistant)?.click());
    expect(shown()).toBeNull();
  });
});

/** Types in the panel's box and sends; the send settles on `finish`. */
async function sendPending(text = "Why?") {
  let finish = () => {};
  api.sendMessage.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    })
  );
  const area = box() as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set?.call(area, text);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press({ key: "Enter", ctrlKey: false }, area);
  expect(api.sendMessage).toHaveBeenCalledTimes(1);
  return () => act(async () => finish());
}

describe("a send that settles late", () => {
  beforeEach(async () => {
    api.conversations.set(C1, conversation(C1, "First chat"));
    await act(async () => panel.openPanel());
    await settle();
  });

  it("opens the chat it made and keeps the focus in the box", async () => {
    const finish = await sendPending();
    await finish();
    expect(panel.conversationId).toBe(C1);
    expect(document.activeElement).toBe(box());
  });

  it("leaves the focus on the page field the user went to", async () => {
    const finish = await sendPending();
    document.getElementById("field")?.focus();
    await finish();
    expect(panel.conversationId).toBe(C1);
    expect(document.activeElement?.id).toBe("field");
  });

  it("does so too when the panel was closed and opened again", async () => {
    const finish = await sendPending();
    await act(async () => panel.closePanel());
    await act(async () => panel.openPanel());
    await settle();
    document.getElementById("field")?.focus();
    await finish();
    expect(panel.conversationId).toBe(C1);
    expect(document.activeElement?.id).toBe("field");
  });

  it("keeps Send disabled in a box opened meanwhile, so it is asked once", async () => {
    const finish = await sendPending();
    await act(async () => panel.closePanel());
    await act(async () => panel.openPanel());
    await settle();
    const again = box() as HTMLTextAreaElement;
    expect(again.value).toBe("Why?");
    const send = () => button(t.send) as HTMLButtonElement;
    expect(send().disabled).toBe(true);
    await press({ key: "Enter", ctrlKey: false }, again);
    await act(async () => send().click());
    await finish();
    expect(api.createConversation).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(panel.conversationId).toBe(C1);
    expect((box() as HTMLTextAreaElement).value).toBe("");
  });

  it("does not replace a chat opened since", async () => {
    const finish = await sendPending();
    await act(async () => panel.closePanel());
    await act(async () => panel.openPanel());
    await settle();
    await act(async () => panel.openConversation(C2));
    await finish();
    expect(panel.conversationId).toBe(C2);
    expect(shown()?.querySelector("h2")?.textContent).toBe("Second chat");
  });

  it("does not replace the New chat started since", async () => {
    const finish = await sendPending();
    await press(NEW_CHAT_KEYS, document.body);
    await finish();
    expect(panel.conversationId).toBeNull();
    expect(shown()?.querySelector("h2")?.textContent).toBe(t.newChat);
  });
});

describe("a chat that cannot be shown", () => {
  const retry = () =>
    [...(shown()?.querySelectorAll("button") ?? [])].find(
      (b) => b.textContent === messages.common.tryAgain
    );
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.mocked(console.error).mockRestore();
  });

  it("leaves the page, says so, and comes back on retry with the focus", async () => {
    crash.on = true;
    await act(async () => panel.openPanel());
    await settle();
    expect(document.getElementById("field")).not.toBeNull();
    expect(shown()?.querySelector('[role="alert"]')?.textContent).toContain(
      t.chatCrashed
    );
    crash.on = false;
    await act(async () => retry()?.click());
    expect(document.activeElement).toBe(box());
  });

  it("can be closed, and another chat starts over", async () => {
    crash.on = true;
    await act(async () => {
      panel.openConversation(C1);
      panel.openPanel();
    });
    await settle();
    crash.on = false;
    await press(NEW_CHAT_KEYS, document.body);
    expect(box()).not.toBeNull();
    crash.on = true;
    await act(async () => panel.openConversation(C2));
    await settle();
    await act(async () => button(t.closeAssistant)?.click());
    expect(shown()).toBeNull();
    expect(stored().open).toBe(false);
  });

  it("read with an error still has a title", async () => {
    api.conversations.clear();
    api.gone = new ApiError(500, "Broken");
    queryClient.setQueryData(["assistant", "listConversations"], {
      pinned: [],
      recent: [],
    });
    await act(async () => {
      panel.openConversation(C1);
      panel.openPanel();
    });
    await settle();
    expect(shown()?.querySelector("h2")?.textContent).toBe(t.title);
  });
});

describe("the Temporary choice", () => {
  const pressed = () => button(t.temporaryChat)?.getAttribute("aria-pressed");
  it("outlives closing and stays set for further new chats", async () => {
    await act(async () => panel.openPanel());
    await settle();
    await act(async () => button(t.temporaryChat)?.click());
    expect(pressed()).toBe("true");
    await act(async () => panel.closePanel());
    await act(async () => panel.openPanel());
    await settle();
    expect(pressed()).toBe("true");
    await press(NEW_CHAT_KEYS, document.body);
    expect(pressed()).toBe("true");
    await act(async () => button(t.newChat)?.click());
    expect(pressed()).toBe("true");
    await act(async () => button(t.temporaryChat)?.click());
    expect(pressed()).toBe("false");
  });
});

describe("a draft the answer saved", () => {
  it("waits for its chip instead of opening over the page", async () => {
    const message = (id: string, role: string) => ({
      id,
      role,
      content: role === "user" ? "Draft it" : "Done",
      status: "done",
      errorCode: null,
      sources: null,
      attachmentIds: [],
      files: [],
      createdAt: "2026-11-16T01:00:00Z",
      toolCalls: [],
      context: null,
    });
    const question = message("u1", "user");
    const answer = message("a1", "assistant");
    const running = {
      ...conversation(C1, "First chat"),
      messages: [question, { ...answer, status: "streaming" }],
    };
    const done = {
      ...conversation(C1, "First chat"),
      drafts: [
        {
          id: "d1",
          kind: "brd",
          content: { title: "Export", sections: [] },
          issueId: null,
          jiraKey: null,
          issueNumber: null,
          projectId: null,
          createdAt: "2026-11-16T01:00:00Z",
          updatedAt: "2026-11-16T01:00:00Z",
        },
      ],
      messages: [
        question,
        {
          ...answer,
          parts: [
            { type: "step-start" },
            {
              type: "dynamic-tool",
              toolName: "propose_brd_draft",
              toolCallId: "call-1",
              state: "output-available",
              input: {},
              output: { ok: true, meta: { draftId: "d1" } },
            },
            { type: "text", text: "Done", state: "done" },
          ],
        },
      ],
    };
    api.conversations.set(C1, running);
    await act(async () => {
      panel.openConversation(C1);
      panel.openPanel();
    });
    await settle();
    api.conversations.set(C1, done);
    await act(async () => {
      queryClient.setQueryData(["assistant", "getConversation", [C1]], done);
      await new Promise((r) => setTimeout(r, 60));
    });
    const drafts = () =>
      document.querySelector(`section[aria-label="${t.draftsTitle}"]`);
    expect(drafts()).toBeNull();
    const open = [
      ...document.querySelectorAll<HTMLElement>("[data-draft-chip] button"),
    ].find((b) => b.textContent === t.openDraft);
    await act(async () => open?.click());
    expect(drafts()).not.toBeNull();
  });
});
