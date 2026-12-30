// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ME_QUERY_KEY } from "@/web/query-client";
import messages from "../messages/en.json";

// What is on screen, as the assistant beside the page names it: the page's
// one object, or one asked about, as a removable label that goes with the
// question; and the project and environment chip, which follows it.

const nav = vi.hoisted(() => ({ pathname: "/", push: vi.fn() }));
const api = vi.hoisted(() => ({
  conversations: new Map<string, unknown>(),
  createConversation: vi.fn(),
  sendMessage: vi.fn(),
}));
vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(),
  Link: ({
    href,
    children,
    onClick,
    ...rest
  }: React.ComponentProps<"a"> & { href: string }) => (
    <a
      href={href}
      onClick={(e) => {
        onClick?.(e);
        e.preventDefault();
      }}
      {...rest}
    >
      {children}
    </a>
  ),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const never = vi.hoisted(() => () => new Promise(() => {}));
vi.mock("@/web/api/assistant", () => {
  const query = (name: string) => () => ({
    queryKey: ["assistant", name],
    queryFn: never,
  });
  return {
    getAllowanceQuery: query("getAllowance"),
    getConversationQuery: (id: string) => ({
      queryKey: ["assistant", "getConversation", [id]],
      queryFn: async () => api.conversations.get(id) ?? never(),
    }),
    assistantSuggestionsQuery: query("suggestions"),
    listConversationsQuery: query("listConversations"),
    listDraftProjectsQuery: query("listDraftProjects"),
    listIssueAttachmentsQuery: query("listIssueAttachments"),
    answerStreamUrl: (id: string) => `/stream/${id}`,
    createConversation: api.createConversation,
    sendMessage: api.sendMessage,
  };
});
vi.mock("@/web/api/assistant-transport", () => ({
  AssistantChatTransport: class {
    reconnectToStream() {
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

import { ApiError } from "@/web/api/client";
import { AssistantPanel } from "@/web/components/assistant/assistant-panel";
import {
  ASSISTANT_COMPOSER_ID,
  ASSISTANT_PANEL_ID,
  AssistantPanelProvider,
  PANEL_COMPOSER_ID,
  useAssistantPanel,
} from "@/web/components/assistant/assistant-panel-provider";
import { AssistantWorkspace } from "@/web/components/assistant/assistant-workspace";
import {
  composerDrafts,
  NEW_CHAT,
} from "@/web/components/assistant/composer-drafts";
import { MessageView } from "@/web/components/assistant/message-view";
import {
  type PagePlace,
  type PageSubject,
  usePagePlace,
  usePageSubject,
} from "@/web/components/assistant/page-subject";
import { AskAssistantCard } from "@/web/routes/$locale/_app/-components/home/ask-assistant-card";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.assistant;
const C1 = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4a01";
const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const issue = (
  n: number,
  projectId = "p1",
  environmentId: string | null = null
): PageSubject => ({
  subject: { kind: "issue", issueId: uuid(n) },
  label: `ACME-${n}`,
  projectId,
  environmentId,
});
const DOCUMENT: PageSubject = {
  subject: { kind: "document", documentId: uuid(9) },
  label: "Release guide",
  projectId: null,
  environmentId: null,
};
const place = (projectId: string, environmentId: string | null = null) => ({
  projectId,
  environmentId,
});
const inProject = (projectId: string) => ({
  kind: "project",
  projectId,
});

/** What a path shows. */
type Shown = { subject?: PageSubject | null; place?: PagePlace };
let pages: Record<string, Shown>;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: QueryClient;
let assistant: ReturnType<typeof useAssistantPanel>;

function Probe() {
  assistant = useAssistantPanel();
  return null;
}

function Page({ subject = null, place = undefined }: Shown) {
  usePageSubject(subject);
  usePagePlace(place ?? null);
  return null;
}

async function render() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <AssistantPanelProvider userId="user-1" available>
            <Probe />
            <main id="main-content" tabIndex={-1}>
              {nav.pathname === "/" ? (
                <AskAssistantCard />
              ) : nav.pathname === "/assistant" ? (
                <AssistantWorkspace />
              ) : (
                <Page key={nav.pathname} {...pages[nav.pathname]} />
              )}
            </main>
            <AssistantPanel />
          </AssistantPanelProvider>
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await act(async () => {
    await vi.dynamicImportSettled();
  });
}

async function go(pathname: string) {
  nav.pathname = pathname;
  await render();
}

const side = () =>
  document.getElementById(ASSISTANT_PANEL_ID) as HTMLElement | null;
const main = () => document.getElementById("main-content") as HTMLElement;
const button = (name: string, within: ParentNode | null = side()) =>
  within?.querySelector<HTMLElement>(`[aria-label="${name}"]`) ?? null;
const labelIn = (within: ParentNode | null) =>
  within?.querySelector("[data-subject-chip]")?.textContent ?? null;
const label = () => labelIn(side());
const chipIn = (within: ParentNode | null) =>
  within
    ?.querySelector('[data-composer] [role="combobox"][aria-label]')
    ?.getAttribute("aria-label")
    ?.replace("Context: ", "") ?? null;
const chip = () => chipIn(side());
const box = (id = PANEL_COMPOSER_ID) =>
  document.getElementById(id) as HTMLTextAreaElement;

async function type(text: string, id?: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set?.call(box(id), text);
    box(id).dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function send(text = "Why?", id?: string) {
  await type(text, id);
  await act(async () => {
    box(id).dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      })
    );
  });
}
/** Sends; the send settles on the returned function. */
async function sendPending() {
  let finish = () => {};
  api.sendMessage.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    })
  );
  await send();
  return () => act(async () => finish());
}
const sent = (n = -1) => api.sendMessage.mock.calls.at(n)?.[0];
const ask = (subject: PageSubject) => act(async () => assistant.ask(subject));
/** Picks a project in the chip by hand, as a click in its list does. */
async function pick(name: string) {
  const trigger = side()?.querySelector<HTMLElement>(
    '[data-composer] [role="combobox"][aria-label]'
  );
  await act(async () => trigger?.click());
  const option = [
    ...document.querySelectorAll<HTMLElement>('[role="option"]'),
  ].find((o) => o.textContent === name);
  await act(async () => option?.click());
}

const question = (over: object = {}) => ({
  id: "u1",
  role: "user",
  content: "Q",
  status: "done",
  errorCode: null,
  sources: null,
  attachmentIds: [],
  files: [],
  createdAt: "2026-11-16T01:00:00Z",
  toolCalls: [],
  context: null,
  subject: null,
  ...over,
});
const conversation = (id: string, asked: object[] = []) => ({
  id,
  title: "First chat",
  temporary: false,
  drafts: [],
  messages: asked,
});

beforeEach(async () => {
  composerDrafts.resetForTests();
  api.createConversation.mockReset().mockResolvedValue({ id: C1 });
  api.sendMessage.mockReset().mockResolvedValue({});
  api.conversations = new Map([[C1, conversation(C1)]]);
  pages = {
    "/a": { subject: issue(1, "p1") },
    "/a2": { subject: issue(2, "p1") },
    "/b": { subject: issue(3, "p2") },
    "/c": { subject: issue(4, "p3") },
    "/list": { place: place("p1") },
    "/env": { place: place("p1", "e1") },
    "/servers": {},
    "/doc": { subject: DOCUMENT },
  };
  nav.pathname = "/a";
  sessionStorage.clear();
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        matches: query === "(min-width: 80rem)",
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList
  );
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
    pinned: [],
    recent: [],
  });
  queryClient.setQueryData(
    ["project-catalog", "listProjects", []],
    [
      { id: "p1", key: "ACME", name: "Acme" },
      { id: "p2", key: "BETA", name: "Beta" },
      { id: "p3", key: "GAMMA", name: "Gamma" },
    ]
  );
  queryClient.setQueryData(
    ["environments", "listEnvironments", []],
    [{ id: "e1", projectId: "p1", name: "Dev", slug: "dev", kind: "dev" }]
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await render();
  await act(async () => assistant.openPanel());
  await render();
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("the page's label", () => {
  it("follows the page: replaced by the next object, gone without one", async () => {
    expect(label()).toBe("ACME-1");
    await go("/a2");
    expect(label()).toBe("ACME-2");
    await go("/list");
    expect(label()).toBeNull();
    expect(assistant.subject).toBeNull();
  });

  it("is gone while the page shows no object: loading, or it failed", async () => {
    pages["/a"] = { subject: null };
    await render();
    expect(label()).toBeNull();
    pages["/a"] = { subject: issue(1) };
    await render();
    expect(label()).toBe("ACME-1");
  });

  it("removed, stays off until the page shows another object", async () => {
    await act(async () => button("Remove label ACME-1")?.click());
    expect(label()).toBeNull();
    // The box takes the focus the button had.
    expect(document.activeElement).toBe(box());
    // The same object, renamed or read again.
    pages["/a"] = { subject: { ...issue(1), label: "ACME-1b" } };
    await render();
    expect(label()).toBeNull();
    await send();
    expect(sent()).not.toHaveProperty("subject");
    await go("/a2");
    expect(label()).toBe("ACME-2");
    await go("/a");
    expect(label()).toBe("ACME-1b");
  });

  it("goes with every question asked on the page, as identifiers only", async () => {
    await send();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(sent().subject).toEqual({ kind: "issue", issueId: uuid(1) });
    expect(label()).toBe("ACME-1");
    await send("And this?");
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    expect(sent().subject).toEqual({ kind: "issue", issueId: uuid(1) });
  });

  it("names an unnamed run by its kind", async () => {
    pages["/run"] = {
      subject: {
        subject: { kind: "run", runId: uuid(5) },
        label: "",
        runKind: "backup",
        ...place("p1", "e1"),
      },
    };
    await go("/run");
    expect(label()).toBe("Backup");
  });
});

describe("an explicit label", () => {
  it("opens the assistant with its box focused and sends nothing", async () => {
    await act(async () => assistant.closePanel());
    await ask(issue(7, "p2"));
    await render();
    expect(label()).toBe("ACME-7");
    expect(document.activeElement).toBe(box());
    expect(box().value).toBe("");
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(api.createConversation).not.toHaveBeenCalled();
  });

  it("wins over the page's until it is sent", async () => {
    await ask(issue(7, "p2"));
    expect(label()).toBe("ACME-7");
    await send();
    expect(sent().subject).toEqual({ kind: "issue", issueId: uuid(7) });
    expect(label()).toBe("ACME-1");
  });

  it("wins until it is removed", async () => {
    await ask(issue(7, "p2"));
    await act(async () => button("Remove label ACME-7")?.click());
    expect(label()).toBe("ACME-1");
  });

  it("wins until the user moves to another page", async () => {
    await ask(issue(7, "p2"));
    await go("/list");
    expect(label()).toBeNull();
  });

  it("for the page's own object is one label, on and off", async () => {
    await act(async () => button("Remove label ACME-1")?.click());
    await ask(issue(1));
    expect(label()).toBe("ACME-1");
    // Asked for again, so follow-ups keep it like any label of the page.
    await send();
    expect(label()).toBe("ACME-1");
    await ask(issue(1));
    await act(async () => button("Remove label ACME-1")?.click());
    expect(label()).toBeNull();
  });

  it("stays when the send it went with is refused", async () => {
    await ask(issue(7, "p2"));
    api.sendMessage.mockRejectedValueOnce(new ApiError(503, "down"));
    await send();
    expect(label()).toBe("ACME-7");
  });

  it("set while an earlier question is still being sent is not that question's", async () => {
    await ask(issue(7, "p2"));
    const finish = await sendPending();
    // The same object again counts too: it is asked about anew.
    await ask(issue(7, "p2"));
    await finish();
    expect(label()).toBe("ACME-7");
    const finishNext = await sendPending();
    await ask(issue(8, "p2"));
    await finishNext();
    expect(label()).toBe("ACME-8");
  });

  it("is cleared by its send also when the assistant was closed meanwhile", async () => {
    await go("/list");
    await ask(issue(7, "p2"));
    const finish = await sendPending();
    await act(async () => assistant.closePanel());
    await finish();
    expect(assistant.subject).toBeNull();
  });
});

describe("a label whose object is gone", () => {
  it("keeps the question, says so, and sends once the label is removed", async () => {
    api.sendMessage.mockRejectedValueOnce(
      new ApiError(404, "Not found", "assistant.subject_gone")
    );
    await send("Why is it open?");
    expect(side()?.querySelector('[role="alert"]')?.textContent).toBe(
      "Not sent: ACME-1 may have been deleted, or you can no longer see it. You can send the question without its label."
    );
    expect(box().value).toBe("Why is it open?");
    expect(label()).toBe("ACME-1");
    await act(async () => button("Remove label ACME-1")?.click());
    await send("Why is it open?");
    expect(sent()).not.toHaveProperty("subject");
    expect(box().value).toBe("");
    // Into the chat the refused question had made.
    expect(api.createConversation).toHaveBeenCalledTimes(1);
  });
});

describe("anything else that is gone", () => {
  it("is not blamed on the label", async () => {
    api.sendMessage.mockRejectedValueOnce(new ApiError(404, "Not Found"));
    await send("Why is it open?");
    expect(side()?.querySelector('[role="alert"]')?.textContent).toBe(
      t.notFound
    );
    expect(box().value).toBe("Why is it open?");
    expect(label()).toBe("ACME-1");
  });
});

describe("Home and the full page", () => {
  it("Home's box never shows the label of a page", async () => {
    await go("/");
    expect(labelIn(main())).toBeNull();
    await ask(issue(7, "p2"));
    expect(label()).toBe("ACME-7");
    expect(labelIn(main())).toBeNull();
    expect(chipIn(main())).toBe(t.contextAuto);
    await send("From Home", ASSISTANT_COMPOSER_ID);
    expect(sent()).not.toHaveProperty("subject");
  });

  it("Open full page carries the label and its project; it goes with one question", async () => {
    await type("Why is this open?");
    await act(async () => button(t.openFullPage)?.click());
    await go("/assistant");
    expect(box(ASSISTANT_COMPOSER_ID).value).toBe("Why is this open?");
    expect(labelIn(main())).toBe("ACME-1");
    expect(chipIn(main())).toBe("Acme");
    await send("Why is this open?", ASSISTANT_COMPOSER_ID);
    expect(sent()).toMatchObject({
      subject: { kind: "issue", issueId: uuid(1) },
      context: inProject("p1"),
    });
    expect(labelIn(main())).toBeNull();
    expect(composerDrafts.get(NEW_CHAT).subject).toBeNull();
    expect(composerDrafts.get(C1).subject).toBeNull();
  });

  it("Open full page without a label takes an older carried one away", async () => {
    await act(async () => button(t.openFullPage)?.click());
    expect(composerDrafts.get(NEW_CHAT).subject).not.toBeNull();
    await go("/list");
    expect(label()).toBeNull();
    await act(async () => button(t.openFullPage)?.click());
    await go("/assistant");
    expect(labelIn(main())).toBeNull();
  });

  it("a carried label can be removed, and Home shows it too", async () => {
    await act(async () => button(t.openFullPage)?.click());
    await go("/");
    expect(labelIn(main())).toBe("ACME-1");
    await act(async () => button("Remove label ACME-1", main())?.click());
    expect(labelIn(main())).toBeNull();
    expect(chipIn(main())).toBe(t.contextAuto);
  });

  it("nothing but Open full page puts a label into the draft", async () => {
    await type("Half a question");
    await ask(issue(7));
    expect(composerDrafts.get(NEW_CHAT).subject).toBeNull();
    await act(async () => {
      button(t.openFullPage)?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, ctrlKey: true })
      );
    });
    // A new tab has drafts of its own; this one stays where it is.
    expect(composerDrafts.get(NEW_CHAT).subject).toBeNull();
  });

  it("a carried label is not for the pages beside the assistant", async () => {
    await act(async () => button(t.openFullPage)?.click());
    await go("/assistant");
    expect(labelIn(main())).toBe("ACME-1");
    // Left without sending, for a page of Beta that shows no one object.
    pages["/beta-list"] = { place: place("p2") };
    await go("/beta-list");
    expect(label()).toBeNull();
    expect(chip()).toBe("Beta");
    await send();
    expect(sent()).not.toHaveProperty("subject");
    expect(sent().context).toEqual(inProject("p2"));
  });

  it("a send beside a page leaves no carried label behind", async () => {
    await act(async () => button(t.openFullPage)?.click());
    await go("/list");
    await send();
    await act(async () => assistant.closePanel());
    await go("/");
    expect(labelIn(main())).toBeNull();
    await go("/assistant");
    expect(labelIn(main())).toBeNull();
    // Nor in a chat that was already open.
    await go("/a");
    await act(async () => assistant.openPanel());
    await act(async () => assistant.openConversation(C1));
    await render();
    await act(async () => button(t.openFullPage)?.click());
    expect(composerDrafts.get(C1).subject).not.toBeNull();
    await go("/list");
    await send();
    expect(composerDrafts.get(C1).subject).toBeNull();
  });

  it("nor does one carried on while its question is being sent", async () => {
    const finish = await sendPending();
    await act(async () => button(t.openFullPage)?.click());
    await finish();
    expect(composerDrafts.get(NEW_CHAT).subject).toBeNull();
    expect(composerDrafts.get(C1).subject).toBeNull();
  });

  it("a carried label gives way to the page's", async () => {
    await act(async () => button(t.openFullPage)?.click());
    await go("/assistant");
    await go("/b");
    expect(label()).toBe("ACME-3");
    await act(async () => button("Remove label ACME-3")?.click());
    expect(label()).toBeNull();
  });
});

describe("the project and environment chip", () => {
  it("follows the page from project to project", async () => {
    expect(chip()).toBe("Acme");
    await go("/b");
    expect(chip()).toBe("Beta");
    await send();
    expect(sent().context).toEqual(inProject("p2"));
  });

  it("follows the label before the page, its environment before its project", async () => {
    await go("/list");
    expect(chip()).toBe("Acme");
    await ask(issue(7, "p2"));
    expect(chip()).toBe("Beta");
    await ask(issue(7, "p1", "e1"));
    expect(chip()).toBe("Acme · Dev");
    await go("/env");
    expect(chip()).toBe("Acme · Dev");
  });

  it("a pick by hand holds in its project and is released by another", async () => {
    await pick("Gamma");
    expect(chip()).toBe("Gamma");
    await go("/a2");
    await go("/list");
    expect(chip()).toBe("Gamma");
    await send();
    expect(sent().context).toEqual(inProject("p3"));
    expect(chip()).toBe("Gamma");
    await go("/b");
    expect(chip()).toBe("Beta");
    // For good: coming back does not bring the pick back.
    await go("/a");
    expect(chip()).toBe("Acme");
  });

  it("a pick is released by another project's label, and while closed", async () => {
    await pick("Gamma");
    await ask(issue(7, "p2"));
    expect(chip()).toBe("Beta");
    await go("/a");
    await pick("Gamma");
    await act(async () => assistant.closePanel());
    await go("/b");
    await act(async () => assistant.openPanel());
    await render();
    expect(chip()).toBe("Beta");
  });

  it("a document leaves it alone", async () => {
    await pick("Gamma");
    await go("/doc");
    expect(label()).toBe("Release guide");
    expect(chip()).toBe("Gamma");
    await go("/a");
    expect(chip()).toBe("Gamma");
  });

  it("without a project on the page is the chat's last context, else Automatic", async () => {
    await go("/servers");
    expect(chip()).toBe(t.contextAuto);
    api.conversations.set(
      C1,
      conversation(C1, [
        question({
          context: {
            kind: "project",
            label: "Beta",
            deleted: false,
            projectId: "p2",
            environmentId: null,
          },
        }),
      ])
    );
    await act(async () => assistant.openConversation(C1));
    await render();
    expect(chip()).toBe("Beta");
    await go("/a");
    expect(chip()).toBe("Acme");
    await go("/doc");
    expect(chip()).toBe("Beta");
  });

  it("a pick that sends New chat's first question goes with its chat", async () => {
    await pick("Gamma");
    await send();
    expect(assistant.conversationId).toBe(C1);
    expect(chip()).toBe("Gamma");
    await act(async () => assistant.openConversation(null));
    expect(chip()).toBe("Acme");
  });
});

describe("a sent question's label", () => {
  const show = async (subject: object | null, over: object = {}) => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <IntlProvider locale="en" messages={messages}>
            <MessageView message={question({ subject, ...over }) as never} />
          </IntlProvider>
        </QueryClientProvider>
      )
    );
    return container.querySelector<HTMLElement>("[data-question-subject]");
  };
  const base = { runKind: null, href: null, deleted: false };

  it("links to the object, above the bubble", async () => {
    const shown = await show({
      ...base,
      kind: "issue",
      label: "ACME-12",
      href: "/ACME/issues/12",
    });
    expect(shown?.textContent).toBe("ACME-12");
    expect(shown?.querySelector("a")?.getAttribute("href")).toBe(
      "/ACME/issues/12"
    );
    const bubble = [...container.querySelectorAll("p")].find(
      (p) => p.textContent === "Q"
    ) as HTMLElement;
    expect(
      (shown?.compareDocumentPosition(bubble) ?? 0) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("shares one line with the project or environment, which comes first", async () => {
    const context = {
      kind: "environment",
      label: "Dev",
      deleted: true,
      projectId: "p1",
      environmentId: null,
    };
    const shown = await show(
      { ...base, kind: "issue", label: "ACME-12", deleted: true },
      { context, attachmentIds: ["ACME-12:1"] }
    );
    const line = shown?.parentElement as HTMLElement;
    expect([...line.children].map((el) => el.textContent)).toEqual([
      "Acme · Dev (deleted)",
      "ACME-12 (deleted)",
    ]);
    const all = container.textContent ?? "";
    const at = (text: string) => all.indexOf(text);
    // Above the bubble; the count of attached files stays below it.
    expect(at("Acme · Dev")).toBe(0);
    expect(all).toMatch(/\(deleted\)Q1 /);
    // On its own too, and an automatic question names only the object.
    await show(null, { context });
    expect(container.textContent).toBe("Acme · Dev (deleted)Q");
    await show(
      { ...base, kind: "issue", label: "ACME-12" },
      { context: { ...context, kind: "auto", label: null } }
    );
    expect(container.querySelector("[data-question-context]")).toBeNull();
    expect(container.textContent).toBe("ACME-12Q");
  });

  it("of a deleted object is marked, without a link", async () => {
    const shown = await show({
      ...base,
      kind: "issue",
      label: "ACME-12",
      deleted: true,
    });
    expect(shown?.textContent).toBe("ACME-12 (deleted)");
    expect(shown?.querySelector("a")).toBeNull();
  });

  it("of something deleted cuts only a long name, not the mark", async () => {
    const shown = await show(
      { ...base, kind: "document", label: "Release guide", deleted: true },
      {
        context: {
          kind: "project",
          label: "Acme",
          deleted: true,
          projectId: "p1",
          environmentId: null,
        },
      }
    );
    const cut = shown?.parentElement?.querySelectorAll(".truncate") ?? [];
    expect([...cut].map((el) => el.textContent)).toEqual([
      "Acme",
      "Release guide",
    ]);
  });

  it("the reader can no longer open is plain text", async () => {
    const shown = await show({ ...base, kind: "issue", label: "ACME-12" });
    expect(shown?.textContent).toBe("ACME-12");
    expect(shown?.querySelector("a")).toBeNull();
  });

  it.each([
    [{ kind: "run", label: "1.4.0", runKind: "deploy" }, "Deploy 1.4.0"],
    [{ kind: "run", label: "", runKind: "mock_time" }, "Mock time change"],
    [{ kind: "run", label: "" }, "Run"],
    [{ kind: "pipeline", label: "backend #42" }, "backend #42"],
    [{ kind: "serviceLogs", label: "db" }, "Database logs"],
    [{ kind: "document", label: "" }, "Document"],
  ])("words %j", async (subject, name) => {
    expect((await show({ ...base, ...subject }))?.textContent).toBe(name);
  });

  it("is absent from a question without one", async () => {
    expect(await show(null)).toBeNull();
  });
});

describe("the label's words", () => {
  it("exist in every locale", async () => {
    for (const locale of ["ar", "es", "id", "zh"]) {
      const other = (await import(`../messages/${locale}.json`)).default;
      expect(Object.keys(other.assistant.subject), locale).toEqual(
        Object.keys(t.subject)
      );
    }
  });
});
