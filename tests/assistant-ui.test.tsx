// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import type { UIMessageChunk } from "ai";
import type * as React from "react";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import { locales } from "@/i18n/locales";
import { TOOL_NAMES } from "@/lib/assistant/tool-defs";
import { DATA_TOOL_NAMES } from "@/lib/assistant/tools/data";
import { REFUSED_APPROVAL_PREFIX } from "@/lib/assistant/turn-approvals";
import { LANDING_TOP } from "@/lib/landing";
import { ME_QUERY_KEY } from "@/web/query-client";
import enMessages from "../messages/en.json";

const messages = applyBranding(enMessages, {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
});

const api = vi.hoisted(() => ({
  createJiraIssue: vi.fn(),
  saveDraft: vi.fn(),
  sendMessage: vi.fn(),
  createConversation: vi.fn(),
  renameConversation: vi.fn(),
  deleteConversation: vi.fn(),
  uploadFile: vi.fn(),
  deleteUpload: vi.fn(),
  stopAnswer: vi.fn(),
  retryAnswer: vi.fn(),
  pinConversation: vi.fn(),
  editLastQuestion: vi.fn(),
}));
const nav = vi.hoisted(() => ({ pathname: "/" }));
// A test's own get-conversation result (e.g. a 404); default: never settles.
const conversationFetch = vi.hoisted(
  () => new Map<string, () => Promise<unknown>>()
);
// A test's own allowance read; default: never settles.
const allowanceFetch = vi.hoisted(() => ({
  current: null as (() => Promise<unknown>) | null,
}));
// The chat transport: each reconnect gets a test's stream, or null (a 204).
const transport = vi.hoisted(() => ({
  reconnect:
    vi.fn<
      (options: {
        chatId: string;
        abortSignal?: AbortSignal;
      }) => Promise<ReadableStream<unknown> | null>
    >(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/web/api/assistant", () => ({
  getAllowanceQuery: () => ({
    queryKey: ["assistant", "getAllowance"],
    queryFn: () => allowanceFetch.current?.() ?? new Promise(() => {}),
  }),
  getConversationQuery: (id: string) => ({
    queryKey: ["assistant", "getConversation", [id]],
    queryFn: () => conversationFetch.get(id)?.() ?? new Promise(() => {}),
  }),
  assistantSuggestionsQuery: () => ({
    queryKey: ["assistant", "suggestions"],
    queryFn: () => new Promise(() => {}),
  }),
  listConversationsQuery: (query?: string) => ({
    queryKey: query
      ? ["assistant", "listConversations", { query }]
      : ["assistant", "listConversations"],
    queryFn: () => new Promise(() => {}),
  }),
  listDraftProjectsQuery: () => ({
    queryKey: ["assistant", "listDraftProjects"],
    queryFn: () => new Promise(() => {}),
  }),
  listIssueAttachmentsQuery: (key: string) => ({
    queryKey: ["assistant", "listIssueAttachments", [key]],
    queryFn: () => new Promise(() => {}),
  }),
  answerStreamUrl: (id: string) =>
    `/api/assistant/answer-stream?conversationId=${id}`,
  ...api,
}));
vi.mock("@/web/api/assistant-shares", () => ({
  listSharedChatsQuery: () => ({
    queryKey: ["assistant", "listSharedChats"],
    queryFn: () => new Promise(() => {}),
  }),
  getShareQuery: (id: string) => ({
    queryKey: ["assistant", "getShare", id],
    queryFn: () => new Promise(() => {}),
  }),
  leaveShare: vi.fn(),
  SHARED_CHATS_KEY: ["assistant", "getSharedChat"],
}));
vi.mock("@/web/api/assistant-transport", () => ({
  AssistantChatTransport: class {
    readonly resumeStreamIsReplay = true;
    reconnectToStream(options: { chatId: string; abortSignal?: AbortSignal }) {
      return transport.reconnect(options);
    }
    sendMessages(options: { chatId: string; abortSignal?: AbortSignal }) {
      return transport.reconnect(options);
    }
  },
}));
vi.mock("@/i18n/navigation", () => ({
  usePathname: () => nav.pathname,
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
// The context picker's projects and environments: seeded per test.
vi.mock("@/web/api/project-catalog", () => ({
  listProjectsQuery: () => ({
    queryKey: ["project-catalog", "listProjects", []],
    queryFn: () => new Promise(() => {}),
  }),
}));
vi.mock("@/web/api/environments", () => ({
  listEnvironmentsQuery: () => ({
    queryKey: ["environments", "listEnvironments", []],
    queryFn: () => new Promise(() => {}),
  }),
}));

import type { QuestionContextInput } from "@/lib/assistant/context";
import { ApiError } from "@/web/api/client";
import {
  AllowanceBadge,
  showMeter,
} from "@/web/components/assistant/allowance-badge";
import { ASSISTANT_COMPOSER_ID } from "@/web/components/assistant/assistant-panel-provider";
import { AssistantWorkspace } from "@/web/components/assistant/assistant-workspace";
import { AttachmentPicker } from "@/web/components/assistant/attachment-picker";
import { ChatThread } from "@/web/components/assistant/chat-thread";
import { Composer } from "@/web/components/assistant/composer";
import {
  composerDrafts,
  NEW_CHAT,
} from "@/web/components/assistant/composer-drafts";
import { DraftPanel } from "@/web/components/assistant/draft-panel";
import { JiraDraftForm } from "@/web/components/assistant/jira-draft-form";
import {
  MessageSources,
  summarizeReads,
} from "@/web/components/assistant/message-sources";
import { MessageView } from "@/web/components/assistant/message-view";
import {
  resetTitleRefreshForTests,
  TITLE_REFRESH_DELAYS_MS,
} from "@/web/components/assistant/title-refresh";

const ENV_ID = "3f0c2a52-2a7e-4d1b-9a43-6f1f6f0f0e01";
const ENV_2 = "3f0c2a52-2a7e-4d1b-9a43-6f1f6f0f0e02";
const ENV_3 = "3f0c2a52-2a7e-4d1b-9a43-6f1f6f0f0e03";
const CONV_ID = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const AUTO: QuestionContextInput = { kind: "auto" };

/**
 * The caller's visible projects and environments, as the shell loads them:
 * Heron Membership (Dev 1, UAT) and Globex Billing (Staging).
 */
function seedCatalog() {
  queryClient.setQueryData(
    ["project-catalog", "listProjects", []],
    [
      { id: "p1", key: "HMEM", name: "Heron Membership" },
      { id: "p2", key: "GBIL", name: "Globex Billing" },
    ]
  );
  queryClient.setQueryData(
    ["environments", "listEnvironments", []],
    [
      { id: ENV_2, projectId: "p1", name: "UAT", kind: "dev" },
      {
        id: ENV_ID,
        projectId: "p1",
        name: "Dev 1",
        kind: "dev",
      },
      { id: ENV_3, projectId: "p2", name: "Staging", kind: "dev" },
    ]
  );
}

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// --- a controllable answer stream ------------------------------------------

/** Lets the chat process what was pushed (its jobs run on promises). */
async function flushStream() {
  for (let i = 0; i < 5; i++) {
    await new Promise<void>((resolve) => queueMicrotask(resolve));
  }
}

/** Lets React Query deliver what changed (it notifies on a timeout). */
const queryTick = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

/** A UI message stream the test writes chunks to, frame by frame. */
function answerStream() {
  let controller: ReadableStreamDefaultController<UIMessageChunk> | undefined;
  const stream = new ReadableStream<UIMessageChunk>({
    start(c) {
      controller = c;
    },
  });
  return {
    stream,
    push: (...chunks: UIMessageChunk[]) =>
      act(async () => {
        for (const chunk of chunks) controller?.enqueue(chunk);
        await flushStream();
      }),
    close: () =>
      act(async () => {
        controller?.close();
        await flushStream();
      }),
  };
}

/** The next reconnect gets a new stream (returned), later ones a 204. */
function nextStream() {
  const s = answerStream();
  transport.reconnect.mockResolvedValueOnce(s.stream);
  return s;
}

const finishChunk = (
  status: "done" | "failed",
  errorCode: string | null = null
): UIMessageChunk => ({
  type: "finish",
  messageMetadata: { status, errorCode },
});

// --- rendering ---------------------------------------------------------------

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: QueryClient;

beforeEach(() => {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(ME_QUERY_KEY, {
    user: { id: "user-1" },
    orgRole: "member",
    session: { impersonated: false },
    timeZone: "UTC",
  });
  composerDrafts.resetForTests();
  // The owner `useDraftUser` makes the signed-in user; a Composer rendered
  // alone has no workspace to do it.
  composerDrafts.forUser("user-1");
  for (const fn of Object.values(api)) fn.mockReset();
  transport.reconnect.mockReset();
  transport.reconnect.mockResolvedValue(null);
  conversationFetch.clear();
  allowanceFetch.current = null;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

async function render(ui: React.ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider
          locale="en"
          messages={messages}
          timeZone="Asia/Jakarta"
          now={new Date("2026-11-16T05:00:00Z")}
        >
          {ui}
        </IntlProvider>
      </QueryClientProvider>
    );
  });
}

const text = () => document.body.textContent ?? "";
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) =>
      b.textContent?.trim() === label || b.getAttribute("aria-label") === label
  );

const usageLink = () =>
  document.querySelector<HTMLElement>(`a[aria-label="${t.usageMenu}"]`);

const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (item) => item.textContent?.trim() === label
  );

// The form's create button and the dialog's confirm button share a label.
const confirmButton = () =>
  [
    ...document.querySelectorAll<HTMLButtonElement>(
      '[role="dialog"] button, [role="alertdialog"] button'
    ),
  ].find((b) => b.textContent?.trim() === messages.assistant.confirmCreate);

const t = messages.assistant;

/**
 * A message's context as the API returns it: none on answers, the project
 * branches of "Heron Membership" without an environment name, else that
 * environment.
 */
function contextOf(
  role: string,
  environmentId: string | null,
  environmentName: string | null,
  deleted = false
) {
  if (role !== "user") return null;
  if (environmentName === null) {
    return {
      kind: "project",
      label: "Heron Membership",
      deleted: false,
      projectId: "p1",
      environmentId: null,
    };
  }
  return {
    kind: "environment",
    label: environmentName,
    deleted,
    projectId: "p1",
    environmentId,
  };
}

const pageKey = ["issues", "getIssue", ["i1"]];
const pageRead = vi.fn(async () => "Done");

/** A page beside the chat, showing one query's data. */
function PageBeside() {
  const { data } = useQuery({ queryKey: pageKey, queryFn: pageRead });
  return <p data-page>{data}</p>;
}

// --- tests -------------------------------------------------------------------

describe("daily cap", () => {
  const allowance = {
    enabled: true,
    usedFraction: 1,
    capReached: true,
    // Midnight in Asia/Jakarta.
    resetsAt: "2026-11-16T17:00:00.000Z",
    readsImages: true,
  };

  it("the meter shows the share used and the reset time, without dollars", async () => {
    await render(
      <AllowanceBadge
        allowance={{ ...allowance, usedFraction: 0.4, capReached: false }}
      />
    );
    expect(text()).toContain("40% of today's limit used");
    expect(text()).toMatch(/Resets (12:00|00:00)/);
    expect(text()).not.toMatch(/\$|USD/);
    const bar = container.querySelector("[role=progressbar]");
    expect(bar?.getAttribute("aria-valuenow")).toBe("40");
    expect(
      container.querySelector("[data-slot=progress]")?.className
    ).not.toMatch(/amber|destructive/);
  });

  it("the meter turns amber from 80% used", async () => {
    await render(
      <AllowanceBadge
        allowance={{ ...allowance, usedFraction: 0.85, capReached: false }}
      />
    );
    expect(text()).toContain("85% of today's limit used");
    expect(
      container.querySelector("[data-slot=progress]")?.className
    ).toContain("amber");
  });

  it("at the cap the meter turns destructive and role=status; 100% only then", async () => {
    await render(<AllowanceBadge allowance={allowance} />);
    expect(text()).toContain("100% of today's limit used");
    expect(text()).not.toMatch(/\$|USD/);
    expect(
      container.querySelector("[data-slot=progress]")?.className
    ).toContain("destructive");
    expect(container.querySelector("[role=status]")).not.toBeNull();
  });

  it("rounds the percent down and has no status role below the cap", async () => {
    await render(
      <AllowanceBadge
        allowance={{ ...allowance, usedFraction: 0.9996, capReached: false }}
      />
    );
    expect(text()).toContain("99% of today's limit used");
    expect(container.querySelector("[role=status]")).toBeNull();
  });

  it("the composer explains the limit with the reset time at the cap", async () => {
    await render(
      <Composer
        id={ASSISTANT_COMPOSER_ID}
        running={false}
        onStop={() => {}}
        context={AUTO}
        draftKey="new"
        userId="user-1"
        disabled
        onSend={vi.fn()}
        focusKey="new"
        capResetsAt={allowance.resetsAt}
      />
    );
    expect(container.querySelector("form, div")?.textContent).toMatch(
      /You've reached today's limit\. It resets at (12:00|00:00)/
    );
    expect(button(t.send)?.disabled).toBe(true);
  });

  it("a refused send words assistant.daily_cap_reached", async () => {
    const onSend = vi.fn().mockRejectedValue(
      new ApiError(429, "server text", "assistant.daily_cap_reached", {
        resetsAt: allowance.resetsAt,
      })
    );
    await render(
      <Composer
        id={ASSISTANT_COMPOSER_ID}
        running={false}
        onStop={() => {}}
        context={AUTO}
        draftKey="new"
        userId="user-1"
        disabled={false}
        onSend={onSend}
        focusKey="new"
      />
    );
    const box = container.querySelector("textarea");
    if (!box) throw new Error("no textarea");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value"
      )?.set;
      setter?.call(box, "Bagaimana iuran dihitung?");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(t.send)?.click());
    expect(onSend).toHaveBeenCalledWith("Bagaimana iuran dihitung?", [], []);
    expect(text()).toMatch(
      /reached today's limit\. It resets at (12:00|00:00)/
    );
    expect(text()).not.toMatch(/USD|server text/);
    // Kept so it can be sent again tomorrow.
    expect(box.value).toBe("Bagaimana iuran dihitung?");
  });
});

describe("Create Jira ticket", () => {
  const draft = {
    id: "d1",
    kind: "jira" as const,
    content: {
      summary: "Validasi NIK saat registrasi",
      issueType: "Story",
      description: "Deskripsi",
      acceptanceCriteria: ["NIK 16 digit"],
    },
    issueId: null,
    projectId: "p1" as string | null,
    jiraKey: null,
    issueNumber: null,
    createdAt: "2026-11-16T01:00:00Z",
    updatedAt: "2026-11-16T01:00:00Z",
  };
  // What /draft-projects returns: the caller's visible projects, each with
  // its own Jira write-back switch and issue:write.
  const projects = [
    {
      id: "p1",
      key: "HMEM",
      name: "Heron Membership",
      jiraPushEnabled: true,
      canCreateIssue: true,
    },
    {
      id: "p2",
      key: "KMEM",
      name: "Kestrel Membership",
      jiraPushEnabled: false,
      canCreateIssue: true,
    },
    {
      id: "p3",
      key: "OSP",
      name: "Osprey Portal",
      jiraPushEnabled: true,
      canCreateIssue: false,
    },
  ];
  const renderForm = (
    props: { draft?: typeof draft | Record<string, unknown> } = {}
  ) =>
    render(
      <JiraDraftForm
        draft={(props.draft ?? draft) as never}
        projects={projects}
      />
    );
  const picker = () =>
    container.querySelector<HTMLElement>("#draft-d1-project");
  const pick = async (name: string) => {
    await act(async () => picker()?.click());
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
    const item = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="combobox-item"]'),
    ].find((el) => el.textContent?.includes(name));
    if (!item) throw new Error(`no project item ${name}`);
    await act(async () => item.click());
  };

  it("preselects the draft's project and lists the visible projects", async () => {
    await renderForm();
    expect(picker()?.textContent).toContain("Heron Membership");
    await act(async () => picker()?.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const items = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="combobox-item"]'),
    ].map((el) => el.textContent);
    expect(items).toEqual([
      "Heron MembershipHMEM",
      "Kestrel MembershipKMEM",
      "Osprey PortalOSP",
    ]);
  });

  it("without a project, Create is disabled with the project hint", async () => {
    await renderForm({ draft: { ...draft, projectId: null } });
    expect(picker()?.textContent).toContain(t.draftProjectPlaceholder);
    expect(button(t.createJira)?.disabled).toBe(true);
    expect(text()).toContain(t.draftProjectRequired);
  });

  it("is disabled with a hint when the project's Jira push is off", async () => {
    await renderForm({ draft: { ...draft, projectId: "p2" } });
    expect(button(t.createJira)?.disabled).toBe(true);
    expect(text()).toContain(t.jiraPushOff);
  });

  it("is disabled with a hint without the right to create issues", async () => {
    await renderForm({ draft: { ...draft, projectId: "p3" } });
    expect(button(t.createJira)?.disabled).toBe(true);
    expect(text()).toContain(t.noIssueWrite);
  });

  it("the push hint follows the picked project", async () => {
    await renderForm();
    expect(text()).not.toContain(t.jiraPushOff);
    await pick("Kestrel Membership");
    expect(picker()?.textContent).toContain("Kestrel Membership");
    expect(text()).toContain(t.jiraPushOff);
    await pick("Heron Membership");
    expect(text()).not.toContain(t.jiraPushOff);
  });

  it("a picked project is an edit, saved with the draft", async () => {
    api.saveDraft.mockResolvedValue({ id: "d1" });
    await renderForm({ draft: { ...draft, projectId: null } });
    await pick("Heron Membership");
    // A new project is an unsaved edit: saved before the issue is created.
    expect(button(t.createJira)?.disabled).toBe(true);
    expect(text()).toContain(t.saveBeforeCreate);
    await act(async () => button(t.saveDraft)?.click());
    expect(api.saveDraft).toHaveBeenCalledWith({
      draftId: "d1",
      content: {
        summary: "Validasi NIK saat registrasi",
        issueType: "Story",
        description: "Deskripsi",
        acceptanceCriteria: ["NIK 16 digit"],
      },
      projectId: "p1",
    });
  });

  it("follows a new saved project while clean, and keeps an unsaved pick", async () => {
    const rerender = (projectId: string) =>
      act(async () =>
        root.render(
          <QueryClientProvider client={queryClient}>
            <IntlProvider
              locale="en"
              messages={messages}
              timeZone="Asia/Jakarta"
              now={new Date("2026-11-16T05:00:00Z")}
            >
              <JiraDraftForm
                draft={{ ...draft, projectId } as never}
                projects={projects}
              />
            </IntlProvider>
          </QueryClientProvider>
        )
      );
    await renderForm();
    await rerender("p2");
    expect(picker()?.textContent).toContain("Kestrel Membership");
    await pick("Osprey Portal");
    await rerender("p1");
    expect(picker()?.textContent).toContain("Osprey Portal");
  });

  it("asks for confirmation (project, summary and type) before creating", async () => {
    api.createJiraIssue.mockResolvedValue({ issueId: "i1", jiraKey: "KST-9" });
    await renderForm();
    const create = button(t.createJira);
    expect(create?.disabled).toBe(false);
    await act(async () => create?.click());
    expect(api.createJiraIssue).not.toHaveBeenCalled();
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain(t.confirmCreateDescription);
    expect(dialog?.textContent).toContain("Heron Membership");
    expect(dialog?.textContent).toContain("Validasi NIK saat registrasi");
    expect(dialog?.textContent).toContain("Story");
    await act(async () => confirmButton()?.click());
    expect(api.createJiraIssue).toHaveBeenCalledWith("d1");
  });

  it("a 403 from the server becomes the no-right hint", async () => {
    api.createJiraIssue.mockRejectedValue(new ApiError(403, "Forbidden"));
    await renderForm();
    await act(async () => button(t.createJira)?.click());
    await act(async () => confirmButton()?.click());
    expect(text()).toContain(t.noIssueWrite);
    expect(text()).not.toContain("Forbidden");
    expect(button(t.createJira)?.disabled).toBe(true);
  });

  it("is disabled while the draft has unsaved edits", async () => {
    await renderForm();
    const summary =
      container.querySelector<HTMLInputElement>("#draft-d1-summary");
    if (!summary) throw new Error("no summary");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set?.call(summary, "Ringkasan baru");
      summary.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button(t.createJira)?.disabled).toBe(true);
    expect(text()).toContain(t.saveBeforeCreate);
  });

  it("links the created issue to Menara issue of the draft's project", async () => {
    await renderForm({
      draft: { ...draft, issueId: "i1", jiraKey: "KST-9", issueNumber: 42 },
    });
    expect(text()).toContain("Created as KST-9.");
    expect(
      container.querySelector('a[href="/HMEM/issues/42"]')?.textContent
    ).toContain(t.openAppIssue);
    expect(button(t.createJira)).toBeUndefined();
  });
});

describe("sources", () => {
  const source = {
    componentKey: "backend",
    repoFullName: "acme/membership",
    ciConnectionId: null,
    ref: "kestrel/development",
  };

  it("marks a never-deployed and an unknown-commit component", async () => {
    await render(
      <MessageSources
        sources={[
          {
            ...source,
            commitSha: "0123456789abcdef",
            deployed: true,
            deployedAt: "2026-11-16T03:00:00Z",
          },
          {
            ...source,
            componentKey: "portal",
            repoFullName: "acme/portal",
            commitSha: null,
            deployed: false,
            deployedAt: null,
          },
          {
            ...source,
            componentKey: "legacy",
            repoFullName: "acme/legacy",
            commitSha: null,
            deployed: true,
            deployedAt: "2026-11-15T03:00:00Z",
          },
        ]}
        toolCalls={[]}
      />
    );
    await act(async () => button(t.sources)?.click());
    expect(text()).toContain("acme/membership @ 0123456");
    expect(text()).toContain(
      "never deployed — using the head of branch kestrel/development"
    );
    expect(text()).toContain(
      "running commit unknown — using the head of branch kestrel/development"
    );
  });

  it("labels a project-branch answer with its branch head, not as never deployed", async () => {
    await render(
      <MessageSources
        sources={[
          {
            ...source,
            commitSha: "0123456789abcdef",
            deployed: false,
            deployedAt: null,
          },
        ]}
        toolCalls={[]}
        projectBranches
      />
    );
    await act(async () => button(t.sources)?.click());
    expect(text()).toContain("acme/membership @ 0123456");
    expect(text()).toContain(
      t.sourceBranchHead.replace("{ref}", "kestrel/development")
    );
    expect(text()).not.toContain("never deployed");
  });

  it("the thread passes each answer the source of its question", async () => {
    const message = (
      id: string,
      role: string,
      environmentId: string | null,
      environmentName: string | null
    ) => ({
      id,
      role,
      content: role === "user" ? "Q" : "A",
      status: "done",
      errorCode: null,
      sources:
        role === "user"
          ? null
          : [{ ...source, commitSha: null, deployed: false, deployedAt: null }],
      attachmentIds: [],
      files: [],
      createdAt: "2026-11-16T01:00:00Z",
      toolCalls: [],
      context: contextOf(role, environmentId, environmentName),
    });
    queryClient.setQueryData(["assistant", "getConversation", ["c1"]], {
      id: "c1",
      title: "Iuran",
      drafts: [],
      messages: [
        message("u1", "user", null, null),
        message("a1", "assistant", null, null),
        message("u2", "user", ENV_ID, "Dev 1"),
        message("a2", "assistant", null, null),
      ],
    });
    await render(<ChatThread conversationId="c1" />);
    const triggers = [...document.querySelectorAll("button")].filter(
      (b) => b.textContent?.trim() === t.sources
    );
    for (const trigger of triggers) await act(async () => trigger.click());
    const all = text();
    expect(all).toContain(
      t.sourceBranchHead.replace("{ref}", "kestrel/development")
    );
    // The environment question keeps the deployment wording.
    expect(all).toContain(
      "never deployed — using the head of branch kestrel/development"
    );
  });

  it("names the project of each source and read of an automatic answer", async () => {
    expect(
      summarizeReads([
        {
          tool: "read_file",
          meta: { project: "KST", ranges: ["backend/a.ts:1-9"] },
        },
        {
          tool: "search_code",
          meta: { project: "OSP", paths: ["backend/a.ts"] },
        },
      ]).files
    ).toEqual(["KST backend/a.ts:1-9", "OSP backend/a.ts"]);
    await render(
      <MessageSources
        sources={[
          {
            ...source,
            commitSha: "0123456789abcdef",
            deployed: false,
            deployedAt: null,
            projectKey: "KST",
            projectName: "Kestrel",
          },
        ]}
        toolCalls={[]}
        projectBranches
      />
    );
    await act(async () => button(t.sources)?.click());
    expect(text()).toContain("KST · acme/membership @ 0123456");
  });

  it("labels an automatic answer's sources as branch heads", async () => {
    const auto = {
      kind: "auto",
      label: null,
      deleted: false,
      projectId: null,
      environmentId: null,
    };
    const base = {
      content: "Q",
      status: "done",
      errorCode: null,
      attachmentIds: [],
      files: [],
      createdAt: "2026-11-16T01:00:00Z",
      toolCalls: [],
    };
    queryClient.setQueryData(["assistant", "getConversation", ["c1"]], {
      id: "c1",
      title: "Iuran",
      drafts: [],
      messages: [
        { ...base, id: "u1", role: "user", sources: null, context: auto },
        {
          ...base,
          id: "a1",
          role: "assistant",
          content: "A",
          context: null,
          sources: [
            {
              ...source,
              commitSha: "0123456789abcdef",
              deployed: false,
              deployedAt: null,
              projectKey: "KST",
              projectName: "Kestrel",
            },
          ],
        },
      ],
    });
    await render(<ChatThread conversationId="c1" />);
    await act(async () => button(t.sources)?.click());
    expect(text()).toContain(
      t.sourceBranchHead.replace("{ref}", "kestrel/development")
    );
    expect(text()).not.toContain("never deployed");
  });

  describe("versions", () => {
    const read = {
      ...source,
      commitSha: "0123456789abcdef",
      deployed: false,
      deployedAt: null,
    };
    const release = {
      ...read,
      ref: "release/a",
      commitSha: "aaaaaaa111111111",
      version: { kind: "branch" as const, name: "release/a" },
    };
    const uat = {
      ...read,
      ref: "bbbbbbb222222222",
      commitSha: "bbbbbbb222222222",
      deployed: true,
      deployedAt: "2026-11-16T03:00:00Z",
      version: { kind: "environment" as const, slug: "uat", name: "ACME UAT" },
    };
    /** The rows of the Code list, each its [source, state] line. */
    const rows = async (
      sources: React.ComponentProps<typeof MessageSources>["sources"],
      props: Partial<React.ComponentProps<typeof MessageSources>> = {}
    ) => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      await render(
        <MessageSources sources={sources} toolCalls={[]} {...props} />
      );
      await act(async () => button(t.sources)?.click());
      // React reports duplicate keys with console.error.
      expect(errors.mock.calls).toEqual([]);
      errors.mockRestore();
      return [...document.querySelectorAll("li")].map((li) =>
        [...li.children].map((line) => line.textContent)
      );
    };

    it("names the environment or branch of each version of one component", async () => {
      expect(
        await rows([read, uat, release], { projectBranches: true })
      ).toEqual([
        [
          "acme/membership @ 0123456",
          t.sourceBranchHead.replace("{ref}", "kestrel/development"),
        ],
        [
          "acme/membership @ bbbbbbb",
          expect.stringMatching(/^ACME UAT \(uat\) · deployed .*2026/),
        ],
        [
          "acme/membership @ aaaaaaa",
          `release/a · ${t.sourceVersionBranchHead}`,
        ],
      ]);
    });

    it("shows an environment's slug when its name does not give it away", async () => {
      const env = (slug: string, name: string) => ({
        ...uat,
        version: { kind: "environment" as const, slug, name },
      });
      // Renamed: "Files read" says `uat` for the old one, `uat-2` for the new.
      const shown = await rows([
        env("uat", "UAT Old"),
        env("uat-2", "UAT"),
        env("dev", "Dev"),
        env("2026-qa", "\u0627\u062e\u062a\u0628\u0627\u0631"),
      ]);
      expect(shown.map((row) => row[1]?.split(" · ")[0])).toEqual([
        "UAT Old (uat)",
        "UAT (uat-2)",
        // Slugs are lowercase: only its capitals differ.
        "Dev",
        "\u0627\u062e\u062a\u0628\u0627\u0631 (2026-qa)",
      ]);
      // The slug is isolated from the name, and both from the state.
      expect(
        [...document.querySelectorAll("li bdi > bdi")].map((b) => b.textContent)
      ).toEqual(["uat", "uat-2", "2026-qa"]);
    });

    it("shows a branch as neutral, never as not deployed, in an environment's answer too", async () => {
      const [row] = await rows([release]);
      expect(row?.[1]).toBe(`release/a · ${t.sourceVersionBranchHead}`);
      expect(text()).not.toContain("never deployed");
      expect(document.querySelector("li .text-amber-600")).toBeNull();
    });

    it("warns when an environment's running commit is not what was read", async () => {
      // The head of the source branch was read, so the commit is known.
      const unknown = { ...uat, ref: "main", commitSha: read.commitSha };
      const never = { ...unknown, deployed: false, deployedAt: null };
      const states = (
        await rows([unknown, { ...never, componentKey: "portal" }], {
          projectBranches: true,
        })
      ).map((row) => row[1]);
      expect(states).toEqual([
        `ACME UAT (uat) · ${t.sourceUnknownCommit.replace("{ref}", "main")}`,
        `ACME UAT (uat) · ${t.sourceNotDeployed.replace("{ref}", "main")}`,
      ]);
      expect(document.querySelectorAll("li .text-amber-600")).toHaveLength(2);
    });

    it("says so when a named version could not be read", async () => {
      const [environment, branch] = await rows([
        { ...uat, commitSha: null },
        { ...release, commitSha: null },
      ]);
      expect(environment?.[1]).toBe(`ACME UAT (uat) · ${t.sourceUnread}`);
      expect(branch?.[1]).toBe(`release/a · ${t.sourceUnread}`);
    });

    it("keeps every entry of one version: a moved branch, targets on one or several commits", async () => {
      const sources = [
        release,
        { ...release, commitSha: "ccccccc333333333" },
        uat,
        { ...uat, ref: "ddddddd4", commitSha: "ddddddd4" },
        // The own entries are stored per deploy target, also when equal.
        read,
        read,
        // The same component key in another project.
        { ...release, projectKey: "ACME" },
        { ...release, projectKey: "BETA" },
      ];
      expect(await rows(sources)).toHaveLength(sources.length);
    });

    it("names the question's own environment only next to another version", async () => {
      const { version: _version, ...own } = uat;
      const [first] = await rows([own, release], {
        ownEnvironment: { name: "Dev 1", slug: null },
      });
      expect(first?.[1]).toMatch(/^Dev 1 · deployed /);
      act(() => root.unmount());
      container.remove();
      const [alone] = await rows([own], {
        ownEnvironment: { name: "Dev 1", slug: null },
      });
      expect(alone?.[1]).toMatch(/^deployed /);
    });

    it("gets the question's environment from the thread, its slug from the loaded list", async () => {
      queryClient.setQueryData(
        ["environments", "listEnvironments", []],
        [{ id: ENV_ID, projectId: "p1", name: "UAT", slug: "uat", kind: "dev" }]
      );
      const { version: _version, ...own } = uat;
      const base = {
        status: "done",
        errorCode: null,
        attachmentIds: [],
        files: [],
        createdAt: "2026-11-16T01:00:00Z",
        toolCalls: [],
      };
      queryClient.setQueryData(["assistant", "getConversation", ["c1"]], {
        id: "c1",
        title: "Iuran",
        drafts: [],
        messages: [
          {
            ...base,
            id: "u1",
            role: "user",
            content: "Q",
            sources: null,
            context: contextOf("user", ENV_ID, "UAT Old"),
          },
          {
            ...base,
            id: "a1",
            role: "assistant",
            content: "A",
            sources: [own, release],
            context: null,
          },
        ],
      });
      await render(<ChatThread conversationId="c1" />);
      await act(async () => button(t.sources)?.click());
      expect(text()).toContain("UAT Old (uat) · deployed ");
      expect(text()).toContain(`release/a · ${t.sourceVersionBranchHead}`);
    });

    it("isolates names, paths and hashes from right-to-left text", async () => {
      await rows([release], {
        toolCalls: [
          {
            tool: "read_file",
            meta: { version: "2026/a", ranges: ["backend/a.ts:1-9"] },
          },
        ],
      });
      expect(
        [...document.querySelectorAll("li bdi")].map((b) => b.textContent)
      ).toEqual([
        "acme/membership @ aaaaaaa",
        "release/a",
        "2026/a: backend/a.ts:1-9",
      ]);
    });

    it("puts the version before each file read", () => {
      const path = "backend/src/App.java";
      expect(
        summarizeReads([
          {
            tool: "read_file",
            meta: {
              project: "ACME",
              version: "release/a",
              paths: [path],
              ranges: [`${path}:1-9`],
            },
          },
          {
            tool: "search_code",
            meta: { project: "ACME", version: "release/a", paths: [path] },
          },
          { tool: "search_code", meta: { project: "ACME", paths: [path] } },
          { tool: "search_code", meta: { version: "uat", paths: [path] } },
        ]).files
      ).toEqual([
        `ACME ${path}`,
        `ACME release/a: ${path}:1-9`,
        `uat: ${path}`,
      ]);
    });
  });

  it("lists what the tools read, with the withheld count", () => {
    expect(
      summarizeReads([
        { tool: "list_files", meta: { withheld: 2 } },
        { tool: "search_code", meta: { paths: ["a.ts", "b.ts"], withheld: 1 } },
        { tool: "read_file", meta: { paths: ["a.ts"], ranges: ["a.ts:1-40"] } },
        { tool: "get_issue", meta: { issueKeys: ["KST-1"] } },
        { tool: "search_docs", meta: { docSlugs: ["iuran"], paths: 3 } },
      ])
    ).toEqual({
      files: ["a.ts:1-40", "b.ts"],
      issueKeys: ["KST-1"],
      docSlugs: ["iuran"],
      data: [],
      withheld: 3,
    });
  });

  it("lists Menara data an answer read, once per tool and subject", async () => {
    const calls: Parameters<typeof summarizeReads>[0] = [
      { tool: "list_environments", meta: { project: "DEMO" } },
      {
        tool: "get_environment_status",
        meta: { project: "DEMO", environment: "DEMO/dev", checked: true },
      },
      {
        tool: "get_environment_status",
        meta: { project: "DEMO", environment: "DEMO/dev", checked: true },
      },
      { tool: "list_servers", meta: {} },
      {
        tool: "get_service_logs",
        meta: { project: "DEMO", environment: "DEMO/dev", withheld: 2 },
      },
      // Issue keys are listed under Issues, not twice.
      { tool: "list_issues", meta: { issueKeys: ["DEMO-1"] } },
    ];
    expect(summarizeReads(calls).data).toEqual([
      { tool: "list_environments", subject: "DEMO" },
      { tool: "get_environment_status", subject: "DEMO/dev" },
      { tool: "list_servers", subject: null },
      { tool: "get_service_logs", subject: "DEMO/dev" },
    ]);
    expect(summarizeReads(calls).withheld).toBe(2);
    await render(<MessageSources sources={null} toolCalls={calls} />);
    await act(async () => button(t.sources)?.click());
    expect(text()).toContain(t.appData);
    expect(text()).toContain(
      `${t.toolLabels.get_environment_status} · DEMO/dev`
    );
    expect(text()).toContain(`${t.toolLabels.list_environments} · DEMO`);
    expect(text()).toContain(t.toolLabels.list_servers);
    expect(text()).toContain(`${t.toolLabels.get_service_logs} · DEMO/dev`);
    expect(text()).toContain("DEMO-1");
  });
});

describe("answer stream", () => {
  const conversation = (status: string) => ({
    id: "c1",
    title: "Iuran",
    drafts: [],
    messages: [
      {
        id: "m1",
        role: "user",
        content: "Bagaimana iuran dihitung?",
        status: "done",
        errorCode: null,
        sources: null,
        attachmentIds: [],
        files: [],
        createdAt: "2026-11-16T01:00:00Z",
        toolCalls: [],
      },
      {
        id: "m2",
        role: "assistant",
        content: "",
        status,
        errorCode: null,
        sources: null,
        attachmentIds: [],
        files: [],
        createdAt: "2026-11-16T01:00:01Z",
        toolCalls: [],
      },
    ],
  });
  const key = ["assistant", "getConversation", ["c1"]];

  const allowanceKey = ["assistant", "getAllowance"];
  const start: UIMessageChunk[] = [
    { type: "start", messageId: "m2" },
    { type: "start-step" },
    { type: "text-start", id: "t1" },
  ];
  const step = { type: "step-start" } as const;
  const doneText = (value: string) =>
    ({ type: "text", text: value, state: "done" }) as const;
  const listIssues = {
    type: "dynamic-tool",
    toolName: "list_issues",
    toolCallId: "c1",
    state: "output-available",
    input: { query: "today" },
    output: { ok: true, meta: {} },
  } as const;
  const withAnswer = (
    status: string,
    fields: { content?: string; parts?: unknown[] | null }
  ) => ({
    ...conversation(status),
    messages: conversation(status).messages.map((m) =>
      m.id === "m2" ? { ...m, ...fields } : m
    ),
  });
  const answerMarkdown = () =>
    [
      ...container.querySelectorAll(
        '[data-message-role="assistant"] [data-markdown]'
      ),
    ].filter((el) => !el.closest("[data-step-text]"));

  it("follows a pending answer over the transport and refetches when it finishes", async () => {
    queryClient.setQueryData(key, conversation("queued"));
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const live = nextStream();
    await render(<ChatThread conversationId="c1" />);
    expect(transport.reconnect).toHaveBeenCalledTimes(1);
    expect(transport.reconnect.mock.calls[0]?.[0].chatId).toBe("c1");

    await live.push(...start, {
      type: "text-delta",
      id: "t1",
      delta: "Iuran dihitung dari **gaji pokok**.",
    });
    expect(container.querySelector("strong")?.textContent).toBe("gaji pokok");
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: key });

    await live.push(
      { type: "text-end", id: "t1" },
      { type: "finish-step" },
      finishChunk("done")
    );
    await live.close();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: key });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: allowanceKey });
    expect(transport.reconnect).toHaveBeenCalledTimes(1);
  });

  it("renders text deltas before the turn ends", async () => {
    queryClient.setQueryData(key, conversation("streaming"));
    const live = nextStream();
    await render(<ChatThread conversationId="c1" />);
    await live.push(...start, { type: "text-delta", id: "t1", delta: "Hel" });
    expect(answerMarkdown()[0]?.textContent).toContain("Hel");
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  });

  it("turns a step's text muted when a tool call arrives, never removing it", async () => {
    queryClient.setQueryData(key, conversation("streaming"));
    const live = nextStream();
    await render(<ChatThread conversationId="c1" />);
    await live.push(...start, {
      type: "text-delta",
      id: "t1",
      delta: "Checking issues.",
    });
    expect(answerMarkdown()[0]?.textContent).toContain("Checking issues.");
    expect(container.querySelector("[data-step-text]")).toBeNull();

    // Every frame from here on still shows the text.
    const frames: boolean[] = [];
    const observer = new MutationObserver(() =>
      frames.push(text().includes("Checking issues."))
    );
    observer.observe(container, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    await live.push({ type: "text-end", id: "t1" });
    await live.push({
      type: "tool-input-available",
      toolCallId: "c1",
      toolName: "list_issues",
      input: { query: "today" },
      dynamic: true,
    });
    await flushStream();
    observer.disconnect();
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every(Boolean)).toBe(true);

    const stepText = container.querySelector("[data-step-text]");
    expect(stepText?.textContent).toContain("Checking issues.");
    expect(stepText?.className).toContain("text-muted-foreground");
    expect(answerMarkdown()).toHaveLength(0);
    const chip = container.querySelector("[data-tool-chip]");
    expect(chip?.textContent).toBe(`${t.toolLabels.list_issues} · today`);
  });

  it("collapses the tool groups once the answer finished, and expands on click", async () => {
    queryClient.setQueryData(key, conversation("streaming"));
    const live = nextStream();
    await render(<ChatThread conversationId="c1" />);
    await live.push(
      ...start,
      { type: "text-delta", id: "t1", delta: "Checking issues." },
      { type: "text-end", id: "t1" },
      {
        type: "tool-input-available",
        toolCallId: "c1",
        toolName: "list_issues",
        input: { query: "today" },
        dynamic: true,
      },
      {
        type: "tool-output-available",
        toolCallId: "c1",
        output: { ok: true, meta: {} },
        dynamic: true,
      },
      { type: "finish-step" },
      { type: "start-step" },
      { type: "text-start", id: "t2" },
      { type: "text-delta", id: "t2", delta: "Three issues." }
    );
    const trigger = () =>
      [...container.querySelectorAll("button")].find((b) =>
        b.textContent?.startsWith("1 step")
      );
    // Streaming: open, the answer below it.
    expect(trigger()?.getAttribute("aria-expanded")).toBe("true");
    expect(answerMarkdown()[0]?.textContent).toContain("Three issues.");

    // The stored, finished answer folds its steps.
    await act(async () =>
      queryClient.setQueryData(
        key,
        withAnswer("done", {
          content: "Three issues.",
          parts: [
            step,
            doneText("Checking issues."),
            listIssues,
            step,
            doneText("Three issues."),
          ],
        })
      )
    );
    await queryTick();
    expect(trigger()?.getAttribute("aria-expanded")).toBe("false");
    expect(trigger()?.textContent).toContain(t.showSteps);
    expect(container.querySelector("[data-step-text]")).toBeNull();
    expect(answerMarkdown()[0]?.textContent).toContain("Three issues.");

    await act(async () => trigger()?.click());
    expect(trigger()?.getAttribute("aria-expanded")).toBe("true");
    expect(trigger()?.textContent).toContain(t.hideSteps);
    expect(container.querySelector("[data-step-text]")?.textContent).toContain(
      "Checking issues."
    );
  });

  it("renders an old answer without parts from content", async () => {
    queryClient.setQueryData(
      key,
      withAnswer("done", { content: "Iuran dari **gaji**.", parts: null })
    );
    await render(<ChatThread conversationId="c1" />);
    expect(container.querySelector("strong")?.textContent).toBe("gaji");
    expect(container.querySelector("[data-answer-steps]")).toBeNull();
  });

  it("a 204 shows the stored message", async () => {
    queryClient.setQueryData(
      key,
      withAnswer("done", {
        content: "Three issues.",
        parts: [
          step,
          doneText("Checking issues."),
          listIssues,
          step,
          doneText("Three issues."),
        ],
      })
    );
    await render(<ChatThread conversationId="c1" />);
    await act(flushStream);
    // The mount's resume: nothing runs.
    expect(transport.reconnect).toHaveBeenCalledTimes(1);
    expect(answerMarkdown()[0]?.textContent).toContain("Three issues.");
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(text()).not.toContain(t.streaming);
    expect(container.querySelector(".animate-spin")).toBeNull();
  });

  it("a pending answer whose stream ended early refetches every 5 s until it is terminal", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      queryClient.setQueryData(key, conversation("streaming"));
      const reads = [
        conversation("streaming"),
        conversation("streaming"),
        withAnswer("done", { content: "Selesai.", parts: null }),
      ];
      let read = 0;
      const fetches = vi.fn(async () => reads[Math.min(read++, 2)]);
      conversationFetch.set("c1", fetches);
      // Reconnects find nothing (204s) and stay out of the way here.
      transport.reconnect.mockImplementation(() => new Promise(() => {}));
      const live = nextStream();
      await render(<ChatThread conversationId="c1" />);
      await live.push(...start, { type: "text-delta", id: "t1", delta: "Se" });
      // Cut without a finish (a proxy, a lost stream): read once at once.
      await live.close();
      await act(flushStream);
      expect(fetches).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_999);
      });
      expect(fetches).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(fetches).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(fetches).toHaveBeenCalledTimes(3);
      await queryTick();
      expect(text()).toContain("Selesai.");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(fetches).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  // The conversation is read while the answer runs, the answer ends, and only
  // then does the server look for its stream: a 204, which the SDK reports
  // neither as a finish nor as an error.
  it("an answer that ended before its stream was opened is read at once", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    try {
      queryClient.setQueryData(key, conversation("streaming"));
      const fetches = vi.fn(async () =>
        withAnswer("done", { content: "Selesai.", parts: null })
      );
      conversationFetch.set("c1", fetches);
      await render(<ChatThread conversationId="c1" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(text()).toContain("Selesai.");
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(fetches).toHaveBeenCalledTimes(1);
      expect(transport.reconnect).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("the page beside an answer that ended", () => {
    const toolChunks = (toolName: string): UIMessageChunk[] => [
      { type: "start", messageId: "m2" },
      { type: "start-step" },
      {
        type: "tool-input-available",
        toolCallId: "c1",
        toolName,
        input: {},
        dynamic: true,
      },
      {
        type: "tool-output-available",
        toolCallId: "c1",
        output: { ok: true, meta: {} },
        dynamic: true,
      },
      { type: "finish-step" },
    ];
    const ranTool = (toolName: string) => [
      step,
      { ...listIssues, toolName },
      step,
      doneText("Selesai."),
    ];
    const reads = vi.fn();

    /** The chat beside a page that shows the issue, still open. */
    async function renderBeside(first: unknown, then: () => unknown) {
      pageRead.mockClear();
      reads.mockClear();
      queryClient.setQueryData(pageKey, "Open");
      queryClient.setQueryData(key, first);
      conversationFetch.set("c1", async () => {
        reads();
        return then();
      });
      await render(
        <>
          <PageBeside />
          <ChatThread conversationId="c1" />
        </>
      );
    }
    const page = () => container.querySelector("[data-page]")?.textContent;

    it.each([
      [
        "is read again when the answer changed something",
        "set_issue_status",
        1,
      ],
      ["is left alone when the answer only read", "list_issues", 0],
    ])("%s", async (_name, toolName, times) => {
      const live = nextStream();
      await renderBeside(conversation("streaming"), () =>
        withAnswer("done", { content: "Selesai.", parts: ranTool(toolName) })
      );
      await live.push(...toolChunks(toolName), finishChunk("done"));
      await live.close();
      await queryTick();
      await queryTick();
      expect(pageRead).toHaveBeenCalledTimes(times);
      expect(page()).toBe(times ? "Done" : "Open");
      // The chat itself was read once: for the end, not for the page too.
      expect(reads).toHaveBeenCalledTimes(1);
    });

    it("is read again once for an answer seen to end on its row", async () => {
      await renderBeside(conversation("streaming"), () =>
        withAnswer("failed", {
          content: "",
          parts: ranTool("set_issue_status"),
        })
      );
      await queryTick();
      await queryTick();
      expect(pageRead).toHaveBeenCalledTimes(1);
      expect(reads).toHaveBeenCalledTimes(1);
    });

    it("is read again when an approved action ran", async () => {
      const call = { ...listIssues, toolName: "drop_database" };
      // An id without a record: the card is not what is tested here.
      const approval = { id: `${REFUSED_APPROVAL_PREFIX}a` };
      const asked = withAnswer("awaiting_approval", {
        parts: [
          step,
          {
            ...call,
            state: "approval-requested",
            output: undefined,
            approval,
          },
        ],
      });
      const continued = (status: string, state: object) => ({
        ...asked,
        messages: [
          ...asked.messages.map((m) =>
            m.id === "m2" ? { ...m, status: "done" } : m
          ),
          {
            ...asked.messages[1],
            id: "m3",
            status,
            parts: [
              step,
              { ...call, approval: { ...approval, approved: true }, ...state },
            ],
          },
        ],
      });
      await renderBeside(asked, () =>
        continued("done", { state: "output-available" })
      );
      // Approved: the continuation runs, and nothing has changed yet.
      await act(async () =>
        queryClient.setQueryData(
          key,
          continued("queued", {
            state: "approval-responded",
            output: undefined,
          })
        )
      );
      expect(pageRead).not.toHaveBeenCalled();
      await queryTick();
      await queryTick();
      await queryTick();
      expect(pageRead).toHaveBeenCalledTimes(1);
      expect(page()).toBe("Done");
    });

    it("is read again when a running answer was replaced: its end was not seen", async () => {
      await renderBeside(
        conversation("streaming"),
        () => new Promise(() => {})
      );
      expect(pageRead).not.toHaveBeenCalled();
      await act(async () =>
        queryClient.setQueryData(key, {
          ...conversation("streaming"),
          messages: conversation("streaming").messages.map((m) =>
            m.id === "m2" ? { ...m, id: "m3", status: "queued" } : m
          ),
        })
      );
      await queryTick();
      expect(pageRead).toHaveBeenCalledTimes(1);
    });
  });

  it("reconnects a dropped stream with backoff while the answer is pending, showing the stored row meanwhile", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const tick = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    try {
      queryClient.setQueryData(key, conversation("streaming"));
      let stored = withAnswer("streaming", {
        content: "Stored part.",
        parts: [
          step,
          { type: "text", text: "Stored part.", state: "streaming" },
        ],
      });
      conversationFetch.set("c1", async () => stored);
      const first = nextStream();
      await render(<ChatThread conversationId="c1" />);
      await first.push(...start, {
        type: "text-delta",
        id: "t1",
        delta: "Live part.",
      });
      expect(text()).toContain("Live part.");
      // The network drops mid-turn: the row (refetched) shows, not the
      // frozen live view.
      await act(async () => {
        await first.close();
      });
      await tick(0);
      expect(text()).toContain("Stored part.");
      expect(text()).not.toContain("Live part.");
      expect(transport.reconnect).toHaveBeenCalledTimes(1);

      // 1 s later: a reconnect, which finds nothing yet (a 204).
      await tick(999);
      expect(transport.reconnect).toHaveBeenCalledTimes(1);
      await tick(1);
      expect(transport.reconnect).toHaveBeenCalledTimes(2);
      // 2 s after that: the stream is back, replayed from its start.
      const second = nextStream();
      await tick(1_999);
      expect(transport.reconnect).toHaveBeenCalledTimes(2);
      await tick(1);
      expect(transport.reconnect).toHaveBeenCalledTimes(3);
      await second.push(...start, {
        type: "text-delta",
        id: "t1",
        delta: "Live part. And more.",
      });
      expect(text()).toContain("Live part. And more.");

      stored = withAnswer("done", {
        content: "Live part. And more.",
        parts: [
          step,
          { type: "text", text: "Live part. And more.", state: "done" },
        ],
      });
      await second.push({ type: "text-end", id: "t1" }, finishChunk("done"));
      await second.close();
      await tick(0);
      await tick(60_000);
      expect(transport.reconnect).toHaveBeenCalledTimes(3);
      expect(text()).toContain("Live part. And more.");
      expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off reconnects up to 10 s apart and stops once the answer ended", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const tick = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    try {
      queryClient.setQueryData(key, conversation("streaming"));
      let stored = conversation("streaming");
      conversationFetch.set("c1", async () => stored);
      // Every reconnect is a 204: the answer's stream is not there.
      await render(<ChatThread conversationId="c1" />);
      expect(transport.reconnect).toHaveBeenCalledTimes(1);
      const at: number[] = [];
      let clock = 0;
      for (let i = 0; i < 60; i++) {
        const before = transport.reconnect.mock.calls.length;
        await tick(500);
        clock += 500;
        if (transport.reconnect.mock.calls.length > before) at.push(clock);
      }
      // 1 s, then 2, 5, and 10 s apart from then on.
      expect(at.slice(0, 5)).toEqual([1_000, 3_000, 8_000, 18_000, 28_000]);
      stored = withAnswer("failed", { content: "", parts: null });
      await tick(5_000);
      const calls = transport.reconnect.mock.calls.length;
      await tick(60_000);
      expect(transport.reconnect).toHaveBeenCalledTimes(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a new pending answer mid-follow is followed once, with no reconnect loop", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const tick = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    try {
      queryClient.setQueryData(key, conversation("streaming"));
      conversationFetch.set("c1", () => new Promise(() => {}));
      const first = nextStream();
      await render(<ChatThread conversationId="c1" />);
      await first.push(...start, { type: "text-delta", id: "t1", delta: "A" });
      // The question is edited while m2 runs: m3 replaces it.
      const second = nextStream();
      await act(async () =>
        queryClient.setQueryData(key, {
          ...conversation("streaming"),
          messages: conversation("streaming").messages.map((m) =>
            m.id === "m2" ? { ...m, id: "m3", status: "queued" } : m
          ),
        })
      );
      await tick(0);
      expect(transport.reconnect).toHaveBeenCalledTimes(2);
      await second.push(
        { type: "start", messageId: "m3" },
        { type: "start-step" },
        { type: "text-start", id: "t1" }
      );
      await tick(30_000);
      expect(transport.reconnect).toHaveBeenCalledTimes(2);
      expect(transport.reconnect.mock.calls[1]?.[0].abortSignal?.aborted).toBe(
        false
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("a StrictMode double mount leaves one follow open and no reconnect loop", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const tick = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    try {
      queryClient.setQueryData(key, conversation("streaming"));
      conversationFetch.set("c1", () => new Promise(() => {}));
      // Every reconnect gets a stream that stays open.
      transport.reconnect.mockImplementation(
        async () => answerStream().stream as ReadableStream<unknown>
      );
      await render(
        <StrictMode>
          <ChatThread conversationId="c1" />
        </StrictMode>
      );
      await tick(0);
      const opened = transport.reconnect.mock.calls.length;
      expect(opened).toBeLessThanOrEqual(2);
      await tick(30_000);
      expect(transport.reconnect).toHaveBeenCalledTimes(opened);
      const open = transport.reconnect.mock.calls.filter(
        ([options]) => !options.abortSignal?.aborted
      );
      expect(open).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an interrupted answer's unfinished tool shows as stopped, not spinning", async () => {
    const parts = [
      step,
      { type: "text", text: "Checking issues.", state: "streaming" },
      {
        type: "dynamic-tool",
        toolName: "list_issues",
        toolCallId: "c1",
        state: "input-available",
        input: { query: "today" },
      },
    ];
    queryClient.setQueryData(key, {
      ...conversation("failed"),
      messages: conversation("failed").messages.map((m) =>
        m.id === "m2"
          ? {
              ...m,
              errorCode: "assistant.interrupted",
              content: "Checking issues.",
              parts,
            }
          : m
      ),
    });
    await render(<ChatThread conversationId="c1" />);
    const chip = container.querySelector("[data-tool-chip]");
    expect(chip?.textContent).toBe(`${t.toolLabels.list_issues} · today`);
    expect(container.querySelector(".animate-spin")).toBeNull();
    expect(chip?.querySelector("svg.text-destructive")).not.toBeNull();
    expect(container.querySelector("[data-step-text]")?.textContent).toContain(
      "Checking issues."
    );
  });

  it("a running answer's unfinished tool spins", async () => {
    queryClient.setQueryData(
      key,
      withAnswer("streaming", {
        content: "",
        parts: [
          step,
          {
            type: "dynamic-tool",
            toolName: "list_issues",
            toolCallId: "c1",
            state: "input-available",
            input: { query: "today" },
          },
        ],
      })
    );
    await render(<ChatThread conversationId="c1" />);
    const chip = container.querySelector("[data-tool-chip]");
    expect(chip?.querySelector(".animate-spin")).not.toBeNull();
  });

  it("stops following on unmount", async () => {
    queryClient.setQueryData(key, conversation("streaming"));
    const live = nextStream();
    await render(<ChatThread conversationId="c1" />);
    await live.push(...start);
    const signal = transport.reconnect.mock.calls[0]?.[0].abortSignal;
    expect(signal?.aborted).toBe(false);
    act(() => root.unmount());
    expect(signal?.aborted).toBe(true);
    // afterEach unmounts again.
    root = createRoot(container);
  });

  it("words a failed answer", async () => {
    queryClient.setQueryData(key, {
      ...conversation("failed"),
      messages: conversation("failed").messages.map((m) =>
        m.id === "m2" ? { ...m, errorCode: "assistant.credit_exhausted" } : m
      ),
    });
    await render(<ChatThread conversationId="c1" />);
    expect(text()).toContain(messages.assistantErrors.creditExhausted);
  });

  it("words a turn stopped at the daily cap with the current allowance", async () => {
    queryClient.setQueryData(["assistant", "getAllowance"], {
      enabled: true,
      usedFraction: 1,
      capReached: true,
      resetsAt: "2026-11-16T17:00:00.000Z",
    });
    queryClient.setQueryData(key, {
      ...conversation("failed"),
      messages: conversation("failed").messages.map((m) =>
        m.id === "m2" ? { ...m, errorCode: "assistant.daily_cap_reached" } : m
      ),
    });
    await render(<ChatThread conversationId="c1" />);
    expect(text()).toMatch(
      /reached today's limit\. It resets at (12:00|00:00)/
    );
    expect(text()).not.toContain("USD");
  });

  it("renders no raw HTML from an answer", async () => {
    queryClient.setQueryData(key, {
      ...conversation("done"),
      messages: conversation("done").messages.map((m) =>
        m.id === "m2"
          ? {
              ...m,
              content:
                'Lihat <img src=x onerror="alert(1)"> [docs](https://example.com)',
            }
          : m
      ),
    });
    await render(<ChatThread conversationId="c1" />);
    expect(container.querySelector("img")).toBeNull();
    const link = container.querySelector('a[href^="https://example.com"]');
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toContain("noopener");
  });

  it("never loads a markdown image (no img, no preload)", async () => {
    queryClient.setQueryData(key, {
      ...conversation("done"),
      messages: conversation("done").messages.map((m) =>
        m.id === "m2"
          ? {
              ...m,
              content:
                "Lihat ![x](https://example.com/a.png) dan ![](https://evil.example/p?d=NIK123)",
            }
          : m
      ),
    });
    await render(<ChatThread conversationId="c1" />);
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector('link[rel="preload"]')).toBeNull();
    expect(document.documentElement.innerHTML).not.toContain(
      "example.com/a.png"
    );
    expect(document.documentElement.innerHTML).not.toContain("NIK123");
    expect(text()).toContain("Lihat x dan");
  });

  const answer = (content: string, status = "done") => ({
    ...conversation(status),
    messages: conversation(status).messages.map((m) =>
      m.id === "m2" ? { ...m, content } : m
    ),
  });

  it("renders a GFM table readable: header row, padded cells, horizontal scroll", async () => {
    queryClient.setQueryData(
      key,
      answer(
        "Ringkasan:\n\n| Env | Versi |\n| --- | --- |\n| Dev 1 | 1.4.0 |\n\nSelesai."
      )
    );
    await render(<ChatThread conversationId="c1" />);
    const table = container.querySelector("table");
    expect(table).not.toBeNull();
    expect(table?.className).toContain("text-sm");
    const th = table?.querySelector("thead th");
    expect(th?.textContent).toBe("Env");
    expect(th?.className).toMatch(/\bpx-3\b/);
    expect(th?.className).toMatch(/\bpy-2\b/);
    expect(table?.querySelector("thead")?.className).toContain("bg-muted");
    const td = table?.querySelector("tbody td");
    expect(td?.textContent).toBe("Dev 1");
    expect(td?.className).toMatch(/\bpx-3\b/);
    expect(td?.className).toMatch(/\bpy-2\b/);
    // Wide tables scroll sideways inside the answer instead of overflowing it.
    let scroll = table?.parentElement ?? null;
    while (scroll && !scroll.className.includes("overflow-x-auto")) {
      scroll = scroll.parentElement;
    }
    expect(scroll).not.toBeNull();
  });

  it("draws exactly one border around a table, with no sidebar frame", async () => {
    queryClient.setQueryData(
      key,
      answer(
        "Ringkasan:\n\n| Env | Versi |\n| --- | --- |\n| Dev 1 | 1.4.0 |\n\nSelesai."
      )
    );
    await render(<ChatThread conversationId="c1" />);
    const table = container.querySelector("table") as HTMLElement;
    const root = container.querySelector(
      '[data-message-role="assistant"] [data-markdown]'
    );
    expect(table).not.toBeNull();
    expect(root).not.toBeNull();
    expect(table.className).not.toMatch(/\bborder\b/);
    const chain: HTMLElement[] = [];
    for (
      let el = table.parentElement;
      el && el !== root;
      el = el.parentElement
    ) {
      chain.push(el);
    }
    const bordered = chain.filter((el) => /\bborder\b/.test(el.className));
    expect(bordered).toHaveLength(1);
    expect(bordered[0]).toBe(table.parentElement);
    expect(chain.some((el) => el.className.includes("sidebar"))).toBe(false);
  });

  it("renders incomplete markdown mid-stream without throwing", async () => {
    queryClient.setQueryData(
      key,
      answer(
        "| Env | Versi |\n| --- | --- |\n| Dev 1 |\n\nIuran dihitung dari **gaji pok",
        "streaming"
      )
    );
    await render(<ChatThread conversationId="c1" />);
    // The half-sent row still renders, and the open emphasis is closed.
    expect(container.querySelector("tbody td")?.textContent).toBe("Dev 1");
    expect(container.querySelector("strong")?.textContent).toBe("gaji pok");
  });

  it("renders an unclosed code fence mid-stream as code", async () => {
    queryClient.setQueryData(
      key,
      answer("Query:\n\n```sql\nselect iuran from", "streaming")
    );
    await render(<ChatThread conversationId="c1" />);
    expect(container.querySelector("pre code")?.textContent).toContain(
      "select iuran from"
    );
  });

  it("gives each block the direction of its own text", async () => {
    queryClient.setQueryData(key, answer("Iuran bulanan.\n\nمرحبا بكم"));
    await render(<ChatThread conversationId="c1" />);
    const body = container.querySelector(
      '[data-message-role="assistant"] [data-markdown]'
    );
    const dirOf = (text: string) =>
      [...(body?.querySelectorAll("[dir]") ?? [])]
        .find((el) => el.textContent === text)
        ?.getAttribute("dir");
    expect(dirOf("Iuran bulanan.")).toBe("ltr");
    expect(dirOf("مرحبا بكم")).toBe("rtl");
  });

  it("never links a javascript: URL", async () => {
    queryClient.setQueryData(key, answer("[klik](javascript:alert(1))"));
    await render(<ChatThread conversationId="c1" />);
    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
    expect(container.innerHTML).not.toContain("javascript:");
    // Plain text only: no hard-coded English marker or tooltip.
    expect(text()).toContain("klik");
    expect(text()).not.toContain("[blocked]");
    expect(container.innerHTML).not.toContain("Blocked URL");
    expect(container.querySelector("[title]")).toBeNull();
  });
  it("renders a blocked image as nothing, without the English marker", async () => {
    queryClient.setQueryData(
      key,
      answer("before ![chart](javascript:alert(1)) after")
    );
    await render(<ChatThread conversationId="c1" />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.innerHTML).not.toContain("javascript:");
    expect(text()).toContain("before");
    expect(text()).not.toContain("Image blocked");
    expect(text()).not.toContain("[Image");
  });

  const userMessage = (id: string) => ({
    ...conversation("done").messages[0],
    id,
    content: "Lalu bagaimana pajaknya?",
  });
  // Where the thread scrolls needs layout: e2e/assistant.spec.ts.
  it("anchors the thread on its last question only", async () => {
    const base = conversation("done");
    queryClient.setQueryData(key, {
      ...base,
      messages: [...base.messages, userMessage("m3")],
    });
    await render(<ChatThread conversationId="c1" />);
    const anchors = [
      ...container.querySelectorAll<HTMLElement>('[data-scroll-anchor="true"]'),
    ];
    expect(anchors.map((el) => el.dataset.messageId)).toEqual(["m3"]);
  });
  describe("auto title", () => {
    const listKey = ["assistant", "listConversations"];
    const listed = (title: string) => ({
      pinned: [],
      recent: [{ id: "c1", title, updatedAt: "2026-11-16T01:00:00Z" }],
    });
    // The answer streams over the stream the render opened, then finishes.
    let live = answerStream();
    const follow = () => {
      live = nextStream();
    };
    const finish = async (status: "done" | "failed" = "done") => {
      await live.push(
        ...start,
        { type: "text-delta", id: "t1", delta: "Jawaban" },
        { type: "text-end", id: "t1" },
        finishChunk(status)
      );
      await live.close();
    };
    // The list "refetch" of the test: each read returns the next title.
    const serveTitles = (titles: string[]) => {
      let read = 0;
      return vi
        .spyOn(queryClient, "invalidateQueries")
        .mockImplementation(async (filters) => {
          const queryKey = (filters as { queryKey?: unknown[] })?.queryKey;
          if (JSON.stringify(queryKey) === JSON.stringify(listKey)) {
            const title = titles[Math.min(read++, titles.length - 1)] ?? "";
            queryClient.setQueryData(listKey, listed(title));
          }
        });
    };
    const listReads = (spy: ReturnType<typeof serveTitles>) =>
      spy.mock.calls.filter(
        (c) =>
          JSON.stringify((c[0] as { queryKey?: unknown[] })?.queryKey) ===
          JSON.stringify(listKey)
      ).length;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      resetTitleRefreshForTests();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("after the first answer, reads the list again until the generated title shows", async () => {
      queryClient.setQueryData(key, conversation("streaming"));
      queryClient.setQueryData(listKey, listed("Iuran"));
      const spy = serveTitles(["Iuran", "Iuran", "Cara hitung iuran"]);
      follow();
      await render(<ChatThread conversationId="c1" />);
      await finish();
      expect(listReads(spy)).toBe(0);
      for (const delay of TITLE_REFRESH_DELAYS_MS) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(delay);
        });
      }
      // Two reads still had the first title, the third the generated one.
      expect(listReads(spy)).toBe(3);
      expect(spy).toHaveBeenCalledWith({ queryKey: key });
    });

    it("refreshes the title when the first answer ends on the row after its stream was cut", async () => {
      queryClient.setQueryData(key, conversation("streaming"));
      queryClient.setQueryData(listKey, listed("Iuran"));
      conversationFetch.set("c1", async () =>
        withAnswer("done", { content: "Jawaban", parts: null })
      );
      const spy = serveTitles(["Iuran", "Cara hitung iuran"]);
      // invalidateQueries is mocked for the list: the chat is read by hand.
      follow();
      await render(<ChatThread conversationId="c1" />);
      await live.push(...start, { type: "text-delta", id: "t1", delta: "Ja" });
      await live.close();
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: key });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      for (const delay of TITLE_REFRESH_DELAYS_MS) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(delay);
        });
      }
      expect(listReads(spy)).toBe(2);
    });

    it("gives up after the last delay when no title comes", async () => {
      queryClient.setQueryData(key, conversation("streaming"));
      const spy = serveTitles(["Iuran"]);
      follow();
      await render(<ChatThread conversationId="c1" />);
      await finish();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(listReads(spy)).toBe(TITLE_REFRESH_DELAYS_MS.length);
    });

    it("does not watch a failed answer, a later question's answer or a temporary chat", async () => {
      const spy = serveTitles(["Iuran"]);
      const second = conversation("streaming");
      const cases = [
        { data: conversation("streaming"), status: "failed" },
        {
          data: {
            ...second,
            messages: [
              { ...second.messages[0], id: "m0" },
              { ...second.messages[1], id: "m0a", status: "done" },
              ...second.messages,
            ],
          },
          status: "done",
        },
        {
          data: { ...conversation("streaming"), temporary: true },
          status: "done",
        },
      ];
      for (const c of cases) {
        follow();
        queryClient.setQueryData(key, c.data);
        await render(<ChatThread conversationId="c1" />);
        await finish(c.status as "done" | "failed");
        act(() => root.unmount());
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(listReads(spy)).toBe(0);
      root = createRoot(container);
    });
  });
});

describe("composer attachments", () => {
  it("sends each ticked attachment with its issue key", async () => {
    queryClient.setQueryData(
      ["assistant", "listIssueAttachments", ["KST-12"]],
      {
        key: "KST-12",
        attachments: [
          {
            id: "10001",
            filename: "BRD.pdf",
            mime: "application/pdf",
            sizeBytes: 10,
          },
        ],
      }
    );
    const onSend = vi.fn().mockResolvedValue(undefined);
    await render(
      <Composer
        id={ASSISTANT_COMPOSER_ID}
        running={false}
        onStop={() => {}}
        context={AUTO}
        draftKey="new"
        userId="user-1"
        disabled={false}
        onSend={onSend}
        focusKey="new"
      />
    );
    // One Attach menu: "From an issue" opens the picker.
    await act(async () => button(t.attach)?.click());
    await act(async () => menuItem(t.attachFromIssue)?.click());
    const input = document.querySelector<HTMLInputElement>(
      "#assistant-issue-key"
    );
    if (!input) throw new Error("no input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set?.call(input, "kst-12");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(t.showAttachments)?.click());
    await act(async () =>
      (
        document.querySelector(
          '[role="checkbox"][aria-labelledby="assistant-attachment-10001-label"]'
        ) as HTMLElement | null
      )?.click()
    );
    await act(async () => button("Use 1 attachment")?.click());
    const box = container.querySelector("textarea");
    if (!box) throw new Error("no textarea");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value"
      )?.set?.call(box, "Apa isi BRD ini?");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(t.send)?.click());
    expect(onSend).toHaveBeenCalledWith(
      "Apa isi BRD ini?",
      [{ issueKey: "KST-12", attachmentId: "10001" }],
      []
    );
  });
});

describe("composer files", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]);
  const file = (name: string, size?: number) =>
    size === undefined
      ? new File([PNG], name, { type: "image/png" })
      : new File([new Uint8Array(size)], name);

  /** A drop of `files` on `target`, as the browser fires it. */
  const dropOn = async (target: Element, files: File[]) => {
    const dataTransfer = { types: ["Files"], files, dropEffect: "none" };
    for (const type of ["dragenter", "dragover", "drop"]) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
      await act(async () => {
        target.dispatchEvent(event);
      });
    }
  };
  const pasteInto = async (target: Element, files: File[], text = "") => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        files,
        getData: (type: string) => (type === "text/plain" ? text : ""),
      },
    });
    await act(async () => {
      target.dispatchEvent(event);
    });
    return event;
  };
  const chips = () => [
    ...document.querySelectorAll<HTMLElement>("[data-file-chip]"),
  ];
  /** The input box (`InputGroup`): files are dropped on it. */
  const inputBox = () => {
    const group = container.querySelector("[data-slot=input-group]");
    if (!group) throw new Error("no input group");
    return group;
  };
  const typeQuestion = async (value: string) => {
    const box = container.querySelector("textarea");
    if (!box) throw new Error("no textarea");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value"
      )?.set?.call(box, value);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return box;
  };
  const composer = (
    onSend = vi.fn().mockResolvedValue(undefined),
    readsImages = true
  ) => (
    <Composer
      id={ASSISTANT_COMPOSER_ID}
      running={false}
      onStop={() => {}}
      context={AUTO}
      draftKey="new"
      userId="user-1"
      disabled={false}
      onSend={onSend}
      focusKey="new"
      readsImages={readsImages}
    />
  );

  it("the drop overlay covers exactly the input box, not the notices or the disclaimer", async () => {
    api.uploadFile.mockReturnValue(new Promise(() => {}));
    await render(composer());
    const outer = container.firstElementChild as Element;
    // A drag over the disclaimer (outside the box) shows nothing.
    const disclaimer = [...outer.querySelectorAll("p")].find(
      (p) => p.textContent === t.disclaimer
    );
    if (!disclaimer) throw new Error("no disclaimer");
    const enter = (target: Element) => {
      const event = new Event("dragenter", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", {
        value: { types: ["Files"], files: [], dropEffect: "none" },
      });
      target.dispatchEvent(event);
    };
    await act(async () => enter(disclaimer));
    expect(text()).not.toContain(messages.files.dropFiles);
    await act(async () => enter(inputBox()));
    const overlay = [...document.querySelectorAll("div")].find(
      (d) => d.textContent === messages.files.dropFiles
    );
    expect(overlay?.parentElement).toBe(inputBox());
    expect(overlay?.className).toContain("inset-0");
    expect(overlay?.className).toContain("rounded-[inherit]");
    expect(inputBox().className).toContain("rounded-2xl");
  });

  it("a click on blank space in the file chips area focuses the textarea, not the file input", async () => {
    api.uploadFile.mockReturnValue(new Promise(() => {}));
    await render(composer());
    await dropOn(inputBox(), [file("shot.png")]);
    const addon = container.querySelector<HTMLElement>(
      '[data-align="block-start"]'
    );
    if (!addon) throw new Error("no chips addon");
    const box = container.querySelector("textarea");
    box?.blur();
    await act(async () => addon.click());
    expect(document.activeElement).toBe(box);
  });

  it("a drop shows a chip per file with its progress, and the send carries the uploads", async () => {
    let finish: (value: unknown) => void = () => {};
    api.uploadFile.mockImplementation(
      (_file: File, options: { onProgress?: (n: number) => void }) => {
        options.onProgress?.(0.5);
        return new Promise((resolve) => {
          finish = resolve;
        });
      }
    );
    const onSend = vi.fn().mockResolvedValue(undefined);
    await render(composer(onSend));
    const box = await typeQuestion("What is on the screen?");
    const target = inputBox();
    await dropOn(target, [file("shot.png")]);

    expect(api.uploadFile).toHaveBeenCalledTimes(1);
    expect(chips()).toHaveLength(1);
    expect(chips()[0]?.textContent).toContain("shot.png");
    expect(chips()[0]?.textContent).toContain("8 B");
    const bar = chips()[0]?.querySelector("[role=progressbar]");
    expect(bar?.getAttribute("aria-valuenow")).toBe("50");
    // No send while a file is still uploading.
    expect(button(t.send)?.disabled).toBe(true);
    // Its content goes to the AI provider: said as for issue attachments.
    expect(text()).toContain(t.fileWarning);

    await act(async () =>
      finish({
        id: "u1",
        filename: "shot.png",
        mediaType: "image/png",
        size: 8,
      })
    );
    expect(chips()[0]?.querySelector("[role=progressbar]")).toBeNull();
    expect(chips()[0]?.querySelector("img")?.getAttribute("src")).toMatch(
      /^\/api\/assistant\/files\//
    );
    await act(async () => button(t.send)?.click());
    expect(onSend).toHaveBeenCalledWith("What is on the screen?", [], ["u1"]);
    // Sent: the chips belong to the question now.
    expect(chips()).toHaveLength(0);
    expect(text()).not.toContain(t.fileWarning);
    expect(box.value).toBe("");
    expect(api.deleteUpload).not.toHaveBeenCalled();
  });

  it("a pasted image is attached; a paste that carries text pastes the text", async () => {
    api.uploadFile.mockResolvedValue({
      id: "u2",
      filename: "image.png",
      mediaType: "image/png",
      size: 8,
    });
    await render(composer());
    const box = container.querySelector("textarea") as HTMLTextAreaElement;
    const withText = await pasteInto(box, [file("image.png")], "Copied words");
    expect(withText.defaultPrevented).toBe(false);
    expect(chips()).toHaveLength(0);
    const image = await pasteInto(box, [file("image.png")]);
    expect(image.defaultPrevented).toBe(true);
    expect(chips()).toHaveLength(1);
    expect(api.uploadFile).toHaveBeenCalledTimes(1);
  });

  it("Attach > Upload files opens the picker; removing a chip deletes the upload", async () => {
    api.uploadFile.mockResolvedValue({
      id: "u3",
      filename: "notes.txt",
      mediaType: "text/plain",
      size: 5,
    });
    api.deleteUpload.mockResolvedValue({ id: "u3" });
    await render(composer());
    const input = document.querySelector<HTMLInputElement>(
      "[data-testid=composer-file-input]"
    );
    if (!input) throw new Error("no file input");
    const click = vi.spyOn(input, "click").mockImplementation(() => {});
    await act(async () => button(t.attach)?.click());
    await act(async () => menuItem(t.attachFiles)?.click());
    expect(click).toHaveBeenCalled();
    Object.defineProperty(input, "files", {
      value: [new File(["notes"], "notes.txt")],
      configurable: true,
    });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(chips()).toHaveLength(1);
    await act(async () =>
      (
        document.querySelector(
          `[aria-label="Remove notes.txt"]`
        ) as HTMLElement | null
      )?.click()
    );
    expect(chips()).toHaveLength(0);
    expect(api.deleteUpload).toHaveBeenCalledWith("u3");
  });

  it("refuses a too large or unsupported file before uploading, and an 11th file", async () => {
    api.uploadFile.mockImplementation(() => new Promise(() => {}));
    await render(composer());
    const target = inputBox();
    await dropOn(target, [
      file("big.png", 6 * 1024 * 1024),
      file("tool.exe", 10),
    ]);
    expect(api.uploadFile).not.toHaveBeenCalled();
    expect(
      chips().map((c) => c.querySelector("[role=alert]")?.textContent)
    ).toEqual([
      "This file is too large. Files of this type can be at most 5 MB.",
      messages.assistantErrors.fileTypeUnsupported,
    ]);
    // Nothing will be sent, so no warning yet.
    expect(text()).not.toContain(t.fileWarning);
    await dropOn(
      target,
      Array.from({ length: 11 }, (_, i) => file(`f${i}.png`))
    );
    expect(api.uploadFile).toHaveBeenCalledTimes(10);
    expect(text()).toContain("A question can carry at most 10 files.");
  });

  it("words a refused upload from its code, and says when the model cannot see images", async () => {
    api.uploadFile.mockRejectedValue(
      new ApiError(415, "Unsupported", "assistant.file_type_unsupported")
    );
    await render(composer(undefined, false));
    await dropOn(inputBox(), [file("shot.png")]);
    expect(chips()[0]?.querySelector("[role=alert]")?.textContent).toBe(
      messages.assistantErrors.fileTypeUnsupported
    );
    // A refused image is not sent, so nothing to say about it yet.
    expect(text()).not.toContain(t.modelNoImages);
    api.uploadFile.mockReturnValue(new Promise(() => {}));
    await dropOn(inputBox(), [file("two.png")]);
    expect(text()).toContain(t.modelNoImages);
  });
});

describe("composer focus and keys", () => {
  const composer = (focusKey: string | null) => (
    <Composer
      id={ASSISTANT_COMPOSER_ID}
      running={false}
      onStop={() => {}}
      context={AUTO}
      draftKey="new"
      userId="user-1"
      disabled={false}
      onSend={vi.fn().mockResolvedValue(undefined)}
      focusKey={focusKey}
    />
  );
  // Same tree shape as render(), so a re-render keeps the mounted textarea.
  const rerender = (ui: React.ReactNode) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <IntlProvider
            locale="en"
            messages={messages}
            timeZone="Asia/Jakarta"
            now={new Date("2026-11-16T05:00:00Z")}
          >
            {ui}
          </IntlProvider>
        </QueryClientProvider>
      )
    );

  it("focuses the textarea on render and again when focusKey changes", async () => {
    await render(composer("new"));
    const box = container.querySelector("textarea");
    if (!box) throw new Error("no textarea");
    expect(document.activeElement).toBe(box);
    // The id the Ctrl/Cmd+J shortcut focuses.
    expect(box.id).toBe(ASSISTANT_COMPOSER_ID);
    box.blur();
    expect(document.activeElement).not.toBe(box);
    await rerender(composer("c1"));
    expect(document.activeElement).toBe(box);
  });

  it("two boxes on one draft share the text and keep their own focus", async () => {
    const box = (id: string) =>
      container.querySelector<HTMLTextAreaElement>(`#${id}`);
    const props = {
      running: false,
      onStop: () => {},
      context: AUTO,
      draftKey: "new",
      userId: "user-1",
      disabled: false,
      onSend: vi.fn().mockResolvedValue(undefined),
    };
    const both = (secondKey: string) => (
      <>
        <Composer {...props} id="first-box" focusKey="new" />
        <Composer
          {...props}
          id="second-box"
          focusKey={secondKey}
          autoFocus={false}
        />
      </>
    );
    await render(both("new"));
    expect(document.activeElement).toBe(box("first-box"));
    const write = (id: string, value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          "value"
        )?.set?.call(box(id), value);
        box(id)?.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await write("first-box", "Hello");
    expect(box("second-box")?.value).toBe("Hello");
    expect(document.activeElement).toBe(box("first-box"));
    box("second-box")?.focus();
    await write("second-box", "Hello there");
    expect(box("first-box")?.value).toBe("Hello there");
    expect(document.activeElement).toBe(box("second-box"));
    // Only the box whose own key changes takes the focus.
    box("first-box")?.focus();
    await rerender(both("c1"));
    expect(document.activeElement).toBe(box("second-box"));
  });

  it("Enter sends, Shift+Enter does not, and focus returns after a send", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    await render(
      <Composer
        id={ASSISTANT_COMPOSER_ID}
        running={false}
        onStop={() => {}}
        context={AUTO}
        draftKey="new"
        userId="user-1"
        disabled={false}
        onSend={onSend}
        focusKey="new"
      />
    );
    const box = container.querySelector("textarea");
    if (!box) throw new Error("no textarea");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value"
      )?.set?.call(box, "Hello");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      box.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          shiftKey: true,
          bubbles: true,
        })
      );
    });
    expect(onSend).not.toHaveBeenCalled();
    box.blur();
    await act(async () => {
      box.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(onSend).toHaveBeenCalledWith("Hello", [], []);
    expect(box.value).toBe("");
    expect(document.activeElement).toBe(box);
  });
});

describe("draft panel", () => {
  const conversation = {
    id: "c1",
    title: "Iuran",
    drafts: [],
    messages: [
      {
        id: "m2",
        role: "assistant",
        content: "Jawaban",
        status: "done",
        errorCode: null,
        sources: null,
        attachmentIds: [],
        files: [],
        createdAt: "2026-11-16T01:00:01Z",
        toolCalls: [],
      },
    ],
  };
  const key = ["assistant", "getConversation", ["c1"]];

  it("has no generate buttons: drafts come from the assistant's answers", async () => {
    queryClient.setQueryData(key, conversation);
    await render(<DraftPanel conversationId="c1" />);
    expect(button(t.draftBrd)).toBeUndefined();
    expect(button(t.draftJira)).toBeUndefined();
  });

  it("marks the selected draft", async () => {
    queryClient.setQueryData(key, {
      ...conversation,
      drafts: ["d1", "d2"].map((id) => ({
        id,
        kind: "brd",
        content: { title: id, sections: [] },
        issueId: null,
        jiraKey: null,
        issueNumber: null,
        createdAt: "2026-11-16T01:00:00Z",
        updatedAt: "2026-11-16T01:00:00Z",
      })),
    });
    await render(<DraftPanel conversationId="c1" selectedId="d1" />);
    const marked = [...document.querySelectorAll("article[data-selected]")];
    expect(marked).toHaveLength(1);
    expect(marked[0]?.querySelector("input")?.getAttribute("value")).toBe("d1");
  });
});

describe("drafts panel in the workspace", () => {
  const draft = (id: string) => ({
    id,
    kind: "brd" as const,
    content: { title: "BRD", sections: [] },
    issueId: null,
    jiraKey: null,
    issueNumber: null,
    createdAt: "2026-11-16T01:00:00Z",
    updatedAt: "2026-11-16T01:00:00Z",
  });
  const conversation = {
    id: "c1",
    title: "Iuran",
    drafts: [] as ReturnType<typeof draft>[],
    messages: [],
  };
  const conversationKey = ["assistant", "getConversation", ["c1"]];
  const panel = () => document.querySelector('section[aria-label^="Drafts"]');
  const toggle = (count: number) =>
    button(t.drafts.replace("{count}", String(count)));

  const renderWorkspace = async () => {
    queryClient.setQueryData(["assistant", "getAllowance"], {
      enabled: true,
      usedFraction: 0,
      capReached: false,
      resetsAt: "2026-11-16T17:00:00.000Z",
    });
    queryClient.setQueryData(["assistant", "listConversations"], {
      pinned: [],
      recent: [{ id: "c1", title: "Iuran", updatedAt: "2026-11-16T01:00:00Z" }],
    });
    queryClient.setQueryData(conversationKey, conversation);
    await render(<AssistantWorkspace />);
  };

  it("has no drafts toggle until a conversation is selected", async () => {
    await renderWorkspace();
    expect(toggle(0)).toBeUndefined();
    expect(panel()).toBeNull();
  });

  it("sits in the shared workspace layout: chats as the left aside, drafts as the right aside", async () => {
    await renderWorkspace();
    const chatsNav = document.querySelector("nav");
    const left = chatsNav?.closest("aside");
    expect(left?.className).toContain("@3xl/page:w-64");
    expect(left?.nextElementSibling?.tagName).toBe("MAIN");
    queryClient.setQueryData(conversationKey, {
      ...conversation,
      drafts: [draft("d1")],
    });
    const item = [...document.querySelectorAll("nav button")].find((b) =>
      b.textContent?.includes("Iuran")
    ) as HTMLButtonElement | undefined;
    await act(async () => item?.click());
    await act(async () => toggle(1)?.click());
    const right = panel()?.closest("aside");
    expect(right?.className).toContain("@3xl/page:w-96");
    expect(right).not.toBe(left);
  });

  it("is closed initially and the Drafts button toggles it", async () => {
    await renderWorkspace();
    queryClient.setQueryData(conversationKey, {
      ...conversation,
      drafts: [draft("d1")],
    });
    const item = [...document.querySelectorAll("nav button")].find((b) =>
      b.textContent?.includes("Iuran")
    ) as HTMLButtonElement | undefined;
    await act(async () => item?.click());
    expect(panel()).toBeNull();
    await act(async () => toggle(1)?.click());
    expect(panel()).not.toBeNull();
    await act(async () => toggle(1)?.click());
    expect(panel()).toBeNull();
  });

  it("titles the panel plain Drafts; only the toggle shows the count", async () => {
    await renderWorkspace();
    queryClient.setQueryData(conversationKey, {
      ...conversation,
      drafts: [draft("d1")],
    });
    const item = [...document.querySelectorAll("nav button")].find((b) =>
      b.textContent?.includes("Iuran")
    ) as HTMLButtonElement | undefined;
    await act(async () => item?.click());
    await act(async () => toggle(1)?.click());
    expect(panel()?.querySelector("h2")?.textContent).toBe(t.draftsTitle);
    expect(t.draftsTitle).toBe("Drafts");
    expect(toggle(1)?.textContent).toContain("(1)");
  });
  it("does not open when switching to a conversation that already has drafts", async () => {
    await renderWorkspace();
    queryClient.setQueryData(["assistant", "listConversations"], {
      pinned: [],
      recent: [
        { id: "c1", title: "Iuran", updatedAt: "2026-11-16T01:00:00Z" },
        { id: "c2", title: "Pajak", updatedAt: "2026-11-16T01:00:00Z" },
      ],
    });
    queryClient.setQueryData(["assistant", "getConversation", ["c2"]], {
      ...conversation,
      id: "c2",
      title: "Pajak",
      drafts: [draft("d1"), draft("d2")],
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const pick = (title: string) =>
      [...document.querySelectorAll("nav button")].find((b) =>
        b.textContent?.includes(title)
      ) as HTMLButtonElement | undefined;
    await act(async () => pick("Iuran")?.click());
    await act(async () => pick("Pajak")?.click());
    expect(toggle(2)).toBeDefined();
    expect(panel()).toBeNull();
  });
});

describe("context picker", () => {
  const userMessage = (id: string, context: unknown) => ({
    id,
    role: "user",
    content: "Q",
    status: "done",
    errorCode: null,
    sources: null,
    attachmentIds: [],
    files: [],
    createdAt: "2026-11-16T01:00:00Z",
    toolCalls: [],
    context,
  });
  const answer = {
    ...userMessage("a1", null),
    role: "assistant",
    content: "Jawaban",
  };
  /** What a send into the open chat reads again. */
  const openChat = {
    id: CONV_ID,
    title: "Iuran",
    drafts: [],
    messages: [answer],
  };
  const chip = () =>
    container.querySelector<HTMLElement>('[data-slot="combobox-trigger"]');
  const items = () =>
    [
      ...document.querySelectorAll<HTMLElement>('[data-slot="combobox-item"]'),
    ].map((el) => el.textContent);
  const item = (label: string) =>
    [
      ...document.querySelectorAll<HTMLElement>('[data-slot="combobox-item"]'),
    ].find((el) => el.textContent === label);
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
  };

  const renderWorkspace = async (
    props: {
      initialContext?: QuestionContextInput | null;
      conversationId?: string | null;
      onConversationChange?: (id: string | null) => void;
    } = {},
    messagesOfC1: unknown[] = [],
    conversations: unknown[] = [
      {
        id: CONV_ID,
        title: "Iuran",
        updatedAt: "2026-11-16T01:00:00Z",
        lastContextLabel: null,
      },
    ]
  ) => {
    seedCatalog();
    queryClient.setQueryData(["assistant", "getAllowance"], {
      enabled: true,
      usedFraction: 0,
      capReached: false,
      resetsAt: "2026-11-16T17:00:00.000Z",
    });
    queryClient.setQueryData(["assistant", "listConversations"], {
      pinned: [],
      recent: conversations,
    });
    queryClient.setQueryData(["assistant", "getConversation", [CONV_ID]], {
      id: CONV_ID,
      title: "Iuran",
      drafts: [],
      messages: messagesOfC1,
    });
    await render(<AssistantWorkspace {...props} />);
  };

  const type = async (value: string) => {
    const box = container.querySelector("textarea");
    if (!box) throw new Error("no textarea");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value"
      )?.set?.call(box, value);
      box.setSelectionRange(value.length, value.length);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return box;
  };
  const typeAndSend = async (question: string) => {
    await type(question);
    await act(async () => button(t.send)?.click());
  };

  it("defaults to Automatic and sends an automatic question", async () => {
    api.createConversation.mockResolvedValue({ id: CONV_ID });
    api.sendMessage.mockResolvedValue({});
    await renderWorkspace();
    expect(chip()?.textContent).toBe(t.contextAuto);
    await typeAndSend("Di mana hitung iuran?");
    expect(api.createConversation).toHaveBeenCalledExactlyOnceWith({
      temporary: false,
    });
    expect(api.sendMessage).toHaveBeenCalledWith({
      conversationId: CONV_ID,
      text: "Di mana hitung iuran?",
      context: { kind: "auto" },
    });
  });

  it("stays on a conversation opened while the first send was pending", async () => {
    const NEW_ID = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4a5c";
    let finishSend = () => {};
    api.createConversation.mockResolvedValue({ id: NEW_ID });
    api.sendMessage.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishSend = () => resolve({});
        })
    );
    const onConversationChange = vi.fn();
    await renderWorkspace({ onConversationChange });
    await typeAndSend("Di mana?");
    await settle();
    const row = [
      ...document.querySelectorAll<HTMLButtonElement>("nav button"),
    ].find((b) => b.textContent?.includes("Iuran"));
    await act(async () => row?.click());
    expect(onConversationChange).toHaveBeenLastCalledWith(CONV_ID);
    onConversationChange.mockClear();
    await act(async () => finishSend());
    await settle();
    expect(onConversationChange).not.toHaveBeenCalled();
    expect(
      container.querySelector('[aria-current="true"]')?.textContent
    ).toContain("Iuran");
  });

  it("opens a new conversation only once its first question is stored", async () => {
    // A read of the conversation racing its first send came back empty, and
    // nothing read it again: the thread stayed on "Start asking".
    const NEW_ID = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4a5c";
    let stored = false;
    let finishSend = () => {};
    api.createConversation.mockResolvedValue({ id: NEW_ID });
    api.sendMessage.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishSend = () => {
            stored = true;
            resolve({});
          };
        })
    );
    const reads: boolean[] = [];
    conversationFetch.set(NEW_ID, async () => {
      reads.push(stored);
      return {
        id: NEW_ID,
        title: "",
        drafts: [],
        messages: stored ? [userMessage("u1", null)] : [],
      };
    });
    const onConversationChange = vi.fn();
    await renderWorkspace({ onConversationChange });
    await typeAndSend("Di mana?");
    await settle();
    expect(onConversationChange).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
    await act(async () => finishSend());
    await settle();
    expect(onConversationChange).toHaveBeenCalledExactlyOnceWith(NEW_ID);
    expect(reads).toEqual([true]);
  });

  it("a failed first send is retried into the conversation it created", async () => {
    api.createConversation.mockResolvedValue({ id: CONV_ID });
    api.sendMessage.mockRejectedValueOnce(new Error("boom"));
    api.sendMessage.mockResolvedValue({});
    await renderWorkspace();
    await typeAndSend("Di mana?");
    await settle();
    await act(async () => button(t.send)?.click());
    await settle();
    expect(api.createConversation).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    expect(api.sendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ conversationId: CONV_ID })
    );
  });

  it("a chat made for a failed temporary question is not used for a kept one", async () => {
    api.createConversation.mockResolvedValue({ id: CONV_ID });
    api.sendMessage.mockRejectedValueOnce(new Error("boom"));
    api.sendMessage.mockResolvedValue({});
    await renderWorkspace();
    await act(async () => button(t.temporaryChat)?.click());
    await typeAndSend("Di mana?");
    await settle();
    await act(async () => button(t.temporaryChat)?.click());
    await act(async () => button(t.send)?.click());
    await settle();
    expect(api.createConversation.mock.calls).toEqual([
      [{ temporary: true }],
      [{ temporary: false }],
    ]);
  });

  it("a question in an open chat reads that chat, the list and the allowance again", async () => {
    const chat = {
      id: CONV_ID,
      title: "Iuran",
      drafts: [],
      messages: [userMessage("u1", null), answer],
    };
    conversationFetch.set(CONV_ID, async () => chat);
    api.sendMessage.mockResolvedValue({});
    await renderWorkspace({ conversationId: CONV_ID }, chat.messages);
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await typeAndSend("Lagi?");
    await settle();
    const keys = invalidate.mock.calls.map((c) => c[0]?.queryKey);
    expect(keys).toContainEqual(["assistant", "getConversation", [CONV_ID]]);
    expect(keys).toContainEqual(["assistant", "listConversations"]);
    expect(keys).toContainEqual(["assistant", "getAllowance"]);
  });

  it("starts on the ?project project and the ?env environment", async () => {
    await renderWorkspace({
      initialContext: { kind: "project", projectId: "p1" },
    });
    expect(chip()?.textContent).toBe("Heron Membership");
    act(() => root.unmount());
    container.remove();
    await renderWorkspace({
      initialContext: { kind: "environment", environmentId: ENV_ID },
    });
    expect(chip()?.textContent).toBe("Heron Membership · Dev 1");
  });

  it("a preselected project the caller does not see is Automatic", async () => {
    await renderWorkspace({
      initialContext: { kind: "project", projectId: "gone" },
    });
    expect(chip()?.textContent).toBe(t.contextAuto);
  });

  it("names the context in the chip's label", async () => {
    await renderWorkspace({
      initialContext: { kind: "environment", environmentId: ENV_ID },
    });
    expect(chip()?.getAttribute("aria-label")).toBe(
      t.contextPick.replace("{name}", "Heron Membership · Dev 1")
    );
  });

  it("lists Automatic, then the projects by name, each with its environments in kind order", async () => {
    await renderWorkspace();
    await act(async () => chip()?.click());
    await settle();
    expect(items()).toEqual([
      t.contextAuto,
      "Globex Billing",
      "Staging",
      "Heron Membership",
      "Dev 1",
      "UAT",
    ]);
  });

  it("indents environments under their project", async () => {
    await renderWorkspace();
    await act(async () => chip()?.click());
    await settle();
    const indent = (name: string) => {
      const option = [
        ...document.querySelectorAll<HTMLElement>('[role="option"]'),
      ].find((o) => o.textContent === name);
      if (!option) throw new Error(`no option ${name}`);
      // The indent is a logical margin (ms-*) on the content, so it sits on
      // the start side in RTL (Arabic) too and the item's own padding cannot
      // override it; no physical pl-*/ml-* is involved.
      const content = option.firstElementChild;
      if (!content) throw new Error("no content");
      return [
        option.className.match(/\b(?:pl|ml)-\S+/g) ?? [],
        content.className.split(" ").filter((c) => /^m[se]-/.test(c)),
      ];
    };
    expect(indent("Heron Membership")).toEqual([["pl-2"], []]);
    expect(indent("Dev 1")).toEqual([["pl-2"], ["ms-6"]]);
  });

  it("searches projects and environments together", async () => {
    await renderWorkspace();
    await act(async () => chip()?.click());
    await settle();
    const search = document.querySelector<HTMLInputElement>(
      '[data-slot="combobox-content"] input'
    );
    if (!search) throw new Error("no search");
    const find = async (query: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value"
        )?.set?.call(search, query);
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await settle();
      return items();
    };
    expect(await find("uat")).toEqual(["UAT"]);
    // A project's name finds it and its environments.
    expect(await find("heron")).toEqual(["Heron Membership", "Dev 1", "UAT"]);
  });

  it("sends the environment or project picked in the chip", async () => {
    api.sendMessage.mockResolvedValue({});
    conversationFetch.set(CONV_ID, async () => openChat);
    await renderWorkspace({ conversationId: CONV_ID }, [answer]);
    await act(async () => chip()?.click());
    await settle();
    await act(async () => item("UAT")?.click());
    await settle();
    expect(chip()?.textContent).toBe("Heron Membership · UAT");
    await typeAndSend("Bedanya di UAT?");
    expect(api.sendMessage).toHaveBeenLastCalledWith({
      conversationId: CONV_ID,
      text: "Bedanya di UAT?",
      context: { kind: "environment", environmentId: ENV_2 },
    });
    await act(async () => chip()?.click());
    await settle();
    await act(async () => item("Globex Billing")?.click());
    await settle();
    await typeAndSend("Dan di Globex?");
    expect(api.createConversation).not.toHaveBeenCalled();
    expect(api.sendMessage).toHaveBeenLastCalledWith({
      conversationId: CONV_ID,
      text: "Dan di Globex?",
      context: { kind: "project", projectId: "p2" },
    });
  });

  describe("@ mentions", () => {
    const options = () =>
      [
        ...document.querySelectorAll<HTMLElement>(
          '[data-slot="mention-list"] [role="option"]'
        ),
      ].map((el) => el.textContent);
    const press = async (
      box: HTMLTextAreaElement,
      key: string,
      init: KeyboardEventInit = {}
    ) => {
      const ev = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      });
      await act(async () => {
        box.dispatchEvent(ev);
      });
      await settle();
      return ev;
    };

    it("lists matching projects, then environments, under the box", async () => {
      await renderWorkspace();
      await type("ask @her");
      await settle();
      expect(options()).toEqual([
        "Heron Membership",
        "Heron Membership · Dev 1",
        "Heron Membership · UAT",
      ]);
      // No Automatic entry: that stays on the chip.
      await type("@");
      await settle();
      expect(options()).not.toContain(t.contextAuto);
      expect(options()).toHaveLength(5);
    });

    it("Enter picks the highlighted match: it fills the box and sets the chip", async () => {
      await renderWorkspace();
      const box = await type("@her");
      await settle();
      const ev = await press(box, "Enter");
      expect(ev.defaultPrevented).toBe(true);
      expect(box.value).toBe("@Heron Membership ");
      expect(box.selectionStart).toBe("@Heron Membership ".length);
      expect(chip()?.textContent).toBe("Heron Membership");
      expect(options()).toEqual([]);
      expect(api.sendMessage).not.toHaveBeenCalled();
    });

    it("a pick is typed into the box natively, so Ctrl+Z can undo it", async () => {
      await renderWorkspace();
      const box = await type("Is @her");
      await settle();
      // The browser's insertText edits the selection and fires input, like
      // typing; happy-dom has no execCommand, so it is stood in for here.
      const calls: Array<[string, string, number, number]> = [];
      const exec = vi.fn((command: string, _ui?: boolean, value?: string) => {
        calls.push([
          command,
          value ?? "",
          box.selectionStart,
          box.selectionEnd,
        ]);
        const { selectionStart: from, selectionEnd: to } = box;
        const next =
          box.value.slice(0, from) + (value ?? "") + box.value.slice(to);
        // The prototype setter, as the browser's own edit: React sees a change.
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          "value"
        )?.set?.call(box, next);
        box.setSelectionRange(
          from + (value ?? "").length,
          from + (value ?? "").length
        );
        box.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      });
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: exec,
      });
      try {
        await press(box, "Enter");
      } finally {
        Reflect.deleteProperty(document, "execCommand");
      }
      expect(calls).toEqual([["insertText", "@Heron Membership ", 3, 7]]);
      expect(box.value).toBe("Is @Heron Membership ");
      expect(box.selectionStart).toBe("Is @Heron Membership ".length);
      expect(chip()?.textContent).toBe("Heron Membership");
      expect(options()).toEqual([]);
    });

    it("arrows move the highlight and Tab picks; the last pick wins", async () => {
      api.createConversation.mockResolvedValue({ id: CONV_ID });
      api.sendMessage.mockResolvedValue({});
      await renderWorkspace();
      let box = await type("@gbil");
      await settle();
      await press(box, "Enter");
      expect(chip()?.textContent).toBe("Globex Billing");
      box = await type("@Globex Billing about @her");
      await settle();
      await press(box, "ArrowDown");
      await press(box, "ArrowDown");
      await press(box, "ArrowUp");
      await press(box, "Tab");
      expect(box.value).toBe(
        "@Globex Billing about @Heron Membership · Dev 1 "
      );
      expect(chip()?.textContent).toBe("Heron Membership · Dev 1");
      await press(box, "Enter");
      expect(api.sendMessage).toHaveBeenCalledWith({
        conversationId: CONV_ID,
        text: "@Globex Billing about @Heron Membership · Dev 1",
        context: { kind: "environment", environmentId: ENV_ID },
      });
    });

    it("a click on a match picks it", async () => {
      await renderWorkspace();
      await type("@ua");
      await settle();
      const option = document.querySelector<HTMLElement>(
        '[data-slot="mention-list"] [role="option"]'
      );
      await act(async () => option?.click());
      await settle();
      expect(chip()?.textContent).toBe("Heron Membership · UAT");
    });

    it("Esc closes the list and leaves the text", async () => {
      await renderWorkspace();
      const box = await type("@her");
      await settle();
      await press(box, "Escape");
      expect(options()).toEqual([]);
      expect(box.value).toBe("@her");
      expect(chip()?.textContent).toBe(t.contextAuto);
    });

    it("is announced as the box's autocomplete list", async () => {
      await renderWorkspace();
      const box = await type("@her");
      await settle();
      expect(box.getAttribute("aria-autocomplete")).toBe("list");
      const list = document.querySelector('[data-slot="mention-list"]');
      expect(list?.getAttribute("role")).toBe("listbox");
      expect(box.getAttribute("aria-controls")).toBe(list?.id);
      const first = list?.querySelector('[role="option"]');
      expect(box.getAttribute("aria-activedescendant")).toBe(first?.id);
      expect(first?.getAttribute("aria-selected")).toBe("true");
      await press(box, "Escape");
      expect(box.hasAttribute("aria-controls")).toBe(false);
      expect(box.hasAttribute("aria-activedescendant")).toBe(false);
    });

    it("@ inside words and code stays text and leaves the context alone", async () => {
      await renderWorkspace();
      const box = await type("use @Transactional please");
      await settle();
      expect(box.value).toBe("use @Transactional please");
      expect(options()).toEqual([]);
      await type("mail user@example.invalid");
      await settle();
      expect(options()).toEqual([]);
      expect(chip()?.textContent).toBe(t.contextAuto);
    });

    it("with no match says so briefly and Enter still sends", async () => {
      api.createConversation.mockResolvedValue({ id: CONV_ID });
      api.sendMessage.mockResolvedValue({});
      await renderWorkspace();
      const box = await type("use @Transactional");
      await settle();
      expect(options()).toEqual([]);
      expect(text()).toContain(t.mentionEmpty);
      await settle();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1600));
      });
      expect(text()).not.toContain(t.mentionEmpty);
      await press(box, "Enter");
      expect(api.sendMessage).toHaveBeenCalledWith({
        conversationId: CONV_ID,
        text: "use @Transactional",
        context: { kind: "auto" },
      });
    });

    it("an IME composition never picks or sends", async () => {
      await renderWorkspace();
      const box = await type("@her");
      await settle();
      const ev = await press(box, "Enter", { isComposing: true });
      expect(ev.defaultPrevented).toBe(false);
      expect(box.value).toBe("@her");
      expect(chip()?.textContent).toBe(t.contextAuto);
      await press(box, "Escape", { isComposing: true });
      expect(options()).toHaveLength(3);
    });

    it("leaves the context of earlier questions as they were", async () => {
      api.sendMessage.mockResolvedValue({});
      await renderWorkspace({ conversationId: CONV_ID }, [
        userMessage("u1", {
          kind: "project",
          label: "Globex Billing",
          deleted: false,
          projectId: "p2",
          environmentId: null,
        }),
        answer,
      ]);
      const bubble = () =>
        container.querySelector("[data-question-context]")?.textContent;
      expect(bubble()).toContain("Globex Billing");
      const box = await type("@her");
      await settle();
      await press(box, "Enter");
      expect(chip()?.textContent).toBe("Heron Membership");
      expect(bubble()).toContain("Globex Billing");
    });
  });

  it("with no visible project shows the not-available state, not the workspace", async () => {
    await renderWorkspace();
    act(() => root.unmount());
    container.remove();
    queryClient.setQueryData(["project-catalog", "listProjects", []], []);
    queryClient.setQueryData(["environments", "listEnvironments", []], []);
    await render(<AssistantWorkspace />);
    expect(text()).toContain(t.noProjectsTitle);
    expect(container.querySelector("textarea")).toBeNull();
  });

  it("an opened conversation starts at the context of its last question", async () => {
    await renderWorkspace({ conversationId: CONV_ID }, [
      userMessage("u1", {
        kind: "auto",
        label: null,
        deleted: false,
        projectId: null,
        environmentId: null,
      }),
      answer,
      userMessage("u2", {
        kind: "environment",
        label: "UAT",
        deleted: false,
        projectId: "p1",
        environmentId: ENV_2,
      }),
      { ...answer, id: "a2" },
    ]);
    expect(chip()?.textContent).toBe("Heron Membership · UAT");
  });

  it("a deleted environment falls back to its project; a lost project to Automatic", async () => {
    await renderWorkspace({ conversationId: CONV_ID }, [
      userMessage("u1", {
        kind: "environment",
        label: "Old",
        deleted: true,
        projectId: "p1",
        environmentId: null,
      }),
      answer,
    ]);
    expect(chip()?.textContent).toBe("Heron Membership");
    act(() => root.unmount());
    container.remove();
    // Drafts outlive the workspace: start this chat without one again.
    composerDrafts.drop(CONV_ID);
    await renderWorkspace({ conversationId: CONV_ID }, [
      userMessage("u1", {
        kind: "project",
        label: "Initech Payroll",
        deleted: false,
        projectId: "p9",
        environmentId: null,
      }),
      answer,
    ]);
    expect(chip()?.textContent).toBe(t.contextAuto);
  });

  it("a Stage 2 conversation shows its old questions with their context", async () => {
    await renderWorkspace({ conversationId: CONV_ID }, [
      userMessage("u1", contextOf("user", null, null)),
      answer,
      userMessage("u2", contextOf("user", ENV_ID, "Dev 1")),
      { ...answer, id: "a2" },
      userMessage("u3", contextOf("user", null, "Old", true)),
      { ...answer, id: "a3" },
    ]);
    const labels = [
      ...container.querySelectorAll<HTMLElement>("[data-question-context]"),
    ].map((el) => el.textContent);
    expect(labels).toEqual([
      "Heron Membership",
      "Heron Membership · Dev 1",
      // Its project is still there, so it is named with it.
      `Heron Membership · Old ${t.contextDeleted}`,
    ]);
  });

  it("New chat goes back to Automatic", async () => {
    await renderWorkspace({
      conversationId: CONV_ID,
      initialContext: { kind: "project", projectId: "p1" },
    });
    expect(chip()?.textContent).toBe("Heron Membership");
    await act(async () => button(t.newChat)?.click());
    expect(chip()?.textContent).toBe(t.contextAuto);
  });

  const openChatMenu = async (title: string) => {
    const row = [...document.querySelectorAll("nav li")].find((li) =>
      li.textContent?.includes(title)
    );
    const trigger = row?.querySelector<HTMLButtonElement>(
      `button[aria-label="${t.chatActions}"]`
    );
    if (!trigger) throw new Error("no chat menu");
    await act(async () => trigger.click());
    await settle();
  };
  const menuItem = (label: string) =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (el) => el.textContent?.trim() === label
    );
  const titleField = () =>
    container.querySelector<HTMLInputElement>(
      `input[aria-label="${t.chatTitle}"]`
    );
  const typeTitle = async (value: string, key: string) => {
    const field = titleField();
    if (!field) throw new Error("no title field");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set?.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(
        key === "blur"
          ? new FocusEvent("focusout", { bubbles: true })
          : new KeyboardEvent("keydown", { key, bubbles: true })
      );
    });
    await settle();
  };

  it("renames a chat in place: Enter saves, Escape cancels", async () => {
    api.renameConversation.mockResolvedValue({ id: CONV_ID });
    await renderWorkspace();
    await openChatMenu("Iuran");
    await act(async () => menuItem(t.renameChat)?.click());
    await settle();
    expect(titleField()?.value).toBe("Iuran");
    await typeTitle("Ditolak", "Escape");
    expect(titleField()).toBeNull();
    expect(api.renameConversation).not.toHaveBeenCalled();

    await openChatMenu("Iuran");
    await act(async () => menuItem(t.renameChat)?.click());
    await settle();
    await typeTitle("  Iuran   tambahan ", "Enter");
    expect(titleField()).toBeNull();
    expect(api.renameConversation).toHaveBeenCalledWith({
      conversationId: CONV_ID,
      title: "Iuran tambahan",
    });
  });

  it("saves a renamed title on blur; an empty or unchanged one cancels", async () => {
    api.renameConversation.mockResolvedValue({ id: CONV_ID });
    await renderWorkspace();
    const edit = async () => {
      await openChatMenu("Iuran");
      await act(async () => menuItem(t.renameChat)?.click());
      await settle();
    };
    for (const value of ["   ", "Iuran"]) {
      await edit();
      await typeTitle(value, "blur");
      expect(titleField()).toBeNull();
    }
    expect(api.renameConversation).not.toHaveBeenCalled();
    await edit();
    await typeTitle("Iuran baru", "blur");
    expect(titleField()).toBeNull();
    expect(api.renameConversation).toHaveBeenCalledWith({
      conversationId: CONV_ID,
      title: "Iuran baru",
    });
  });

  it("counts a title's characters, not UTF-16 units, and refuses more than 80", async () => {
    api.renameConversation.mockResolvedValue({ id: CONV_ID });
    await renderWorkspace();
    await openChatMenu("Iuran");
    await act(async () => menuItem(t.renameChat)?.click());
    await settle();
    expect(titleField()?.hasAttribute("maxlength")).toBe(false);
    const tooLong = t.chatTitleTooLong.replace("{max}", "80");
    for (const key of ["Enter", "blur"]) {
      await typeTitle("😀".repeat(81), key);
      expect(titleField()).not.toBeNull();
      expect(titleField()?.getAttribute("aria-invalid")).toBe("true");
      expect(text()).toContain(tooLong);
    }
    expect(api.renameConversation).not.toHaveBeenCalled();
    await typeTitle("😀".repeat(80), "Enter");
    expect(titleField()).toBeNull();
    expect(text()).not.toContain(tooLong);
    expect(api.renameConversation).toHaveBeenCalledWith({
      conversationId: CONV_ID,
      title: "😀".repeat(80),
    });
  });

  it("deletes the open chat after a confirmation and returns to a new chat", async () => {
    api.deleteConversation.mockResolvedValue({ id: CONV_ID });
    const onConversationChange = vi.fn();
    await renderWorkspace({ conversationId: CONV_ID, onConversationChange }, [
      userMessage("u1", contextOf("user", null, null)),
      answer,
    ]);
    expect(usageLink()).toBeDefined();
    await openChatMenu("Iuran");
    await act(async () => menuItem(t.deleteChat)?.click());
    await settle();
    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain(t.deleteChatConfirm);
    expect(dialog?.textContent).toContain("“Iuran”");
    expect(api.deleteConversation).not.toHaveBeenCalled();
    const confirm = [...(dialog?.querySelectorAll("button") ?? [])].find(
      (b) => b.textContent?.trim() === t.deleteChat
    );
    await act(async () => confirm?.click());
    await settle();
    expect(api.deleteConversation).toHaveBeenCalledWith(CONV_ID);
    expect(onConversationChange).toHaveBeenLastCalledWith(null);
    expect(text()).toContain(t.greeting);
    expect(
      queryClient.getQueryData(["assistant", "getConversation", [CONV_ID]])
    ).toBeUndefined();
  });

  it("deleting another chat keeps the open one", async () => {
    api.deleteConversation.mockResolvedValue({ id: "c2" });
    const onConversationChange = vi.fn();
    await renderWorkspace(
      { conversationId: CONV_ID, onConversationChange },
      [userMessage("u1", contextOf("user", null, null)), answer],
      [
        {
          id: CONV_ID,
          title: "Iuran",
          updatedAt: "2026-11-16T01:00:00Z",
          lastContextLabel: null,
        },
        {
          id: "c2",
          title: "Tagihan",
          updatedAt: "2026-11-16T00:00:00Z",
          lastContextLabel: null,
        },
      ]
    );
    await openChatMenu("Tagihan");
    await act(async () => menuItem(t.deleteChat)?.click());
    await settle();
    const confirm = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[role="alertdialog"] button'
      ),
    ].find((b) => b.textContent?.trim() === t.deleteChat);
    await act(async () => confirm?.click());
    await settle();
    expect(api.deleteConversation).toHaveBeenCalledWith("c2");
    expect(onConversationChange).not.toHaveBeenCalled();
    expect(usageLink()).toBeDefined();
  });

  it("no page heading is visible; an sr-only h1 names the page", async () => {
    await renderWorkspace({ conversationId: CONV_ID }, [
      userMessage("u1", contextOf("user", null, null)),
      answer,
    ]);
    const headings = [...document.querySelectorAll("h1")];
    expect(headings).toHaveLength(1);
    expect(headings[0]?.textContent).toBe(t.title);
    expect(headings[0]?.className).toContain("sr-only");
    expect(text()).not.toContain("Ask about your projects");
  });

  it("the meter is hidden below 80% and shown from 80% and at the cap", async () => {
    const seed = async (usedFraction: number, capReached = false) => {
      queryClient.setQueryData(["assistant", "getAllowance"], {
        enabled: true,
        usedFraction,
        capReached,
        resetsAt: "2026-11-16T17:00:00.000Z",
        readsImages: true,
      });
      // React Query notifies observers on a zero-delay timer.
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    await renderWorkspace({ conversationId: CONV_ID }, [
      userMessage("u1", contextOf("user", null, null)),
      answer,
    ]);
    expect(container.querySelector("[role=progressbar]")).toBeNull();
    await act(async () => seed(0.8));
    expect(container.querySelector("[role=progressbar]")).not.toBeNull();
    await act(async () => seed(0.5));
    expect(container.querySelector("[role=progressbar]")).toBeNull();
    await act(async () => seed(1, true));
    expect(container.querySelector("[role=progressbar]")).not.toBeNull();
    const base = {
      enabled: true,
      usedFraction: 0,
      capReached: false,
      resetsAt: "x",
      readsImages: true,
    };
    expect(showMeter({ ...base, usedFraction: 0.79 })).toBe(false);
    expect(showMeter({ ...base, usedFraction: 0.8 })).toBe(true);
    expect(showMeter({ ...base, enabled: false, usedFraction: 1 })).toBe(false);
  });

  it("the toolbar has a direct Usage link and no More menu", async () => {
    await renderWorkspace();
    const link = usageLink();
    expect(link?.tagName).toBe("A");
    expect(link?.getAttribute("href")).toBe("/account?tab=usage");
    expect(document.querySelector('[role="menuitem"]')).toBeNull();
  });

  it("the toolbar shares the open chat, not a new one", async () => {
    const share = () =>
      document.querySelector(
        `[aria-label="${enMessages.assistantShare.action}"]`
      ) ?? undefined;
    await renderWorkspace();
    expect(share()).toBeUndefined();
    await renderWorkspace({ conversationId: CONV_ID }, [
      userMessage("u1", contextOf("user", null, null)),
      answer,
    ]);
    expect(share()).toBeDefined();
  });

  it("the Usage link stays enabled at the cap", async () => {
    await renderWorkspace({ conversationId: CONV_ID }, [
      userMessage("u1", contextOf("user", null, null)),
      answer,
    ]);
    await act(async () => {
      queryClient.setQueryData(["assistant", "getAllowance"], {
        enabled: true,
        usedFraction: 1,
        capReached: true,
        resetsAt: "2026-11-16T17:00:00.000Z",
        readsImages: true,
      });
    });
    expect(usageLink()?.getAttribute("href")).toBe("/account?tab=usage");
    expect(usageLink()?.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("the Drafts toggle shows only when the chat has drafts", async () => {
    await renderWorkspace({ conversationId: CONV_ID }, [
      userMessage("u1", contextOf("user", null, null)),
      answer,
    ]);
    expect(button(t.drafts.replace("{count}", "0"))).toBeUndefined();
    await act(async () => {
      queryClient.setQueryData(["assistant", "getConversation", [CONV_ID]], {
        id: CONV_ID,
        title: "Iuran",
        drafts: [
          {
            id: "d1",
            kind: "brd",
            content: { title: "BRD", sections: [] },
            issueId: null,
            jiraKey: null,
            issueNumber: null,
            createdAt: "2026-11-16T01:00:00Z",
            updatedAt: "2026-11-16T01:00:00Z",
          },
        ],
        messages: [userMessage("u1", contextOf("user", null, null)), answer],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(button(t.drafts.replace("{count}", "1"))).toBeDefined();
  });

  it("Stop calls stop-answer for the open chat", async () => {
    api.stopAnswer.mockResolvedValue({});
    await renderWorkspace({ conversationId: CONV_ID }, [
      userMessage("u1", contextOf("user", null, null)),
      { ...answer, status: "streaming" },
    ]);
    await act(async () => button(t.stop)?.click());
    await settle();
    expect(api.stopAnswer).toHaveBeenCalledWith(CONV_ID);
  });

  it("Stop is disabled until its request settles", async () => {
    let release: () => void = () => {};
    api.stopAnswer.mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    const running = {
      id: CONV_ID,
      title: "Iuran",
      drafts: [],
      messages: [
        userMessage("u1", contextOf("user", null, null)),
        { ...answer, status: "streaming" },
      ],
    };
    // The refetch after Stop settles.
    conversationFetch.set(CONV_ID, async () => running);
    await renderWorkspace({ conversationId: CONV_ID }, running.messages);
    await act(async () => button(t.stop)?.click());
    expect(button(t.stop)?.disabled).toBe(true);
    await act(async () => button(t.stop)?.click());
    expect(api.stopAnswer).toHaveBeenCalledTimes(1);
    await act(async () => release());
    await settle();
    expect(button(t.stop)?.disabled).toBe(false);
  });

  it("Retry calls retry-answer and refetches", async () => {
    api.retryAnswer.mockResolvedValue({});
    await renderWorkspace({ conversationId: CONV_ID }, [
      userMessage("u1", contextOf("user", null, null)),
      answer,
    ]);
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const retry = [...document.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === t.retry
    );
    await act(async () => retry?.click());
    await settle();
    expect(api.retryAnswer).toHaveBeenCalledWith(CONV_ID);
    const keys = invalidate.mock.calls.map((c) => c[0]?.queryKey);
    expect(keys).toContainEqual(["assistant", "getConversation", [CONV_ID]]);
    expect(keys).toContainEqual(["assistant", "getAllowance"]);
  });

  it("Retry is disabled until its request settles", async () => {
    let release: () => void = () => {};
    api.retryAnswer.mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    const done = {
      id: CONV_ID,
      title: "Iuran",
      drafts: [],
      messages: [userMessage("u1", contextOf("user", null, null)), answer],
    };
    conversationFetch.set(CONV_ID, async () => done);
    await renderWorkspace({ conversationId: CONV_ID }, done.messages);
    // The allowance query never resolves in this suite's API mock.
    vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);
    const retry = () =>
      [...document.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === t.retry
      );
    await act(async () => retry()?.click());
    expect(retry()?.disabled).toBe(true);
    await act(async () => retry()?.click());
    expect(api.retryAnswer).toHaveBeenCalledTimes(1);
    await act(async () => release());
    await settle();
    expect(retry()?.disabled).toBe(false);
  });

  describe("following answers", () => {
    const conversationKey = ["assistant", "getConversation", [CONV_ID]];
    const chunks = (messageId: string, delta: string): UIMessageChunk[] => [
      { type: "start", messageId },
      { type: "start-step" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta },
    ];
    const chat = (messages: unknown[]) => ({
      id: CONV_ID,
      title: "Iuran",
      drafts: [],
      messages,
    });
    const question = () => userMessage("u1", contextOf("user", null, null));

    it("a turn capped mid-way shows the cap alert and caps the composer", async () => {
      const live = nextStream();
      allowanceFetch.current = async () => ({
        enabled: true,
        usedFraction: 1,
        capReached: true,
        resetsAt: "2026-11-16T17:00:00.000Z",
      });
      conversationFetch.set(CONV_ID, async () =>
        chat([
          question(),
          {
            ...answer,
            status: "failed",
            errorCode: "assistant.daily_cap_reached",
            content: "Sebagian",
          },
        ])
      );
      await renderWorkspace({ conversationId: CONV_ID }, [
        question(),
        { ...answer, status: "streaming", content: "" },
      ]);
      expect(button(t.stop)).toBeDefined(); // running
      await live.push(
        ...chunks("a1", "Sebagian"),
        { type: "text-end", id: "t1" },
        finishChunk("failed", "assistant.daily_cap_reached")
      );
      await live.close();
      await settle();
      expect(
        container.querySelector('[data-slot="alert"]')?.textContent
      ).toMatch(/reached today's limit\. It resets at (12:00|00:00)/);
      // The composer says so too, and takes no question.
      expect(button(t.send)?.disabled).toBe(true);
      expect(button(t.stop)).toBeUndefined();
    });

    it("Stop calls stop-answer and stops following", async () => {
      const live = nextStream();
      api.stopAnswer.mockResolvedValue({ id: "a1" });
      conversationFetch.set(CONV_ID, async () =>
        chat([
          question(),
          {
            ...answer,
            status: "failed",
            errorCode: "assistant.stopped",
            content: "Sebagian",
          },
        ])
      );
      await renderWorkspace({ conversationId: CONV_ID }, [
        question(),
        { ...answer, status: "streaming", content: "" },
      ]);
      await live.push(...chunks("a1", "Sebagian"));
      expect(text()).toContain("Sebagian");
      const signal = transport.reconnect.mock.calls[0]?.[0].abortSignal;
      expect(signal?.aborted).toBe(false);
      await act(async () => button(t.stop)?.click());
      await settle();
      expect(api.stopAnswer).toHaveBeenCalledWith(CONV_ID);
      expect(signal?.aborted).toBe(true);
      expect(text()).toContain("Sebagian");
      expect(text()).toContain(messages.assistantErrors.stopped);
      expect(transport.reconnect).toHaveBeenCalledTimes(1);
    });

    it("retry and edit follow the new answer's stream once", async () => {
      let stored = chat([question(), answer]);
      conversationFetch.set(CONV_ID, async () => stored);
      await renderWorkspace({ conversationId: CONV_ID }, stored.messages);
      await settle();
      // The mount's resume: a 204, nothing runs.
      expect(transport.reconnect).toHaveBeenCalledTimes(1);

      api.retryAnswer.mockResolvedValue({ assistantMessageId: "a2" });
      const retried = nextStream();
      stored = chat([
        question(),
        { ...answer, id: "a2", status: "queued", content: "" },
      ]);
      await act(async () =>
        [...document.querySelectorAll("button")]
          .find((b) => b.getAttribute("aria-label") === t.retry)
          ?.click()
      );
      await settle();
      expect(api.retryAnswer).toHaveBeenCalledWith(CONV_ID);
      expect(transport.reconnect).toHaveBeenCalledTimes(2);
      await retried.push(...chunks("a2", "Jawaban baru"));
      expect(text()).toContain("Jawaban baru");
      // Read again while it runs: still followed once.
      await act(async () => {
        void queryClient.invalidateQueries({ queryKey: conversationKey });
      });
      await settle();
      expect(transport.reconnect).toHaveBeenCalledTimes(2);
      stored = chat([
        question(),
        { ...answer, id: "a2", content: "Jawaban baru" },
      ]);
      await retried.push({ type: "text-end", id: "t1" }, finishChunk("done"));
      await retried.close();
      await settle();

      api.editLastQuestion.mockResolvedValue({
        userMessageId: "u1",
        assistantMessageId: "a3",
      });
      const edited = nextStream();
      await act(async () =>
        [...document.querySelectorAll("button")]
          .find((b) => b.getAttribute("aria-label") === t.editQuestion)
          ?.click()
      );
      const field = container.querySelector<HTMLTextAreaElement>(
        `textarea[aria-label="${t.editQuestion}"]`
      );
      if (!field) throw new Error("no edit field");
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          "value"
        )?.set?.call(field, "Q lagi");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      stored = chat([
        { ...question(), content: "Q lagi" },
        { ...answer, id: "a3", status: "queued", content: "" },
      ]);
      await act(async () =>
        [
          ...container.querySelectorAll<HTMLButtonElement>(
            "[data-edit-question] button"
          ),
        ]
          .find((b) => b.textContent?.trim() === t.send)
          ?.click()
      );
      await settle();
      expect(api.editLastQuestion).toHaveBeenCalled();
      expect(transport.reconnect).toHaveBeenCalledTimes(3);
      await edited.push(...chunks("a3", "Jawaban ketiga"));
      expect(text()).toContain("Jawaban ketiga");
    });
  });

  it("reports the selected conversation for the URL", async () => {
    const onConversationChange = vi.fn();
    await renderWorkspace({ onConversationChange });
    const row = [...document.querySelectorAll("nav button")].find((b) =>
      b.textContent?.includes("Iuran")
    ) as HTMLButtonElement | undefined;
    await act(async () => row?.click());
    expect(onConversationChange).toHaveBeenLastCalledWith(CONV_ID);
  });

  it("locks the chip while an answer is running", async () => {
    await renderWorkspace({ conversationId: CONV_ID }, [
      userMessage("u1", contextOf("user", null, null)),
      { ...answer, status: "streaming" },
    ]);
    expect(chip()?.hasAttribute("disabled")).toBe(true);
  });

  it("drops a ?c= conversation that is not found", async () => {
    const missing = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4aff";
    conversationFetch.set(missing, () =>
      Promise.reject(new ApiError(404, "Not Found"))
    );
    const onConversationChange = vi.fn();
    await renderWorkspace({ conversationId: missing, onConversationChange });
    await settle();
    expect(onConversationChange).toHaveBeenLastCalledWith(null);
  });

  describe("drafts saved by the assistant", () => {
    const draftRow = (id: string, kind: "brd" | "jira" = "jira") => ({
      id,
      kind,
      content:
        kind === "jira"
          ? {
              summary: `Summary ${id}`,
              issueType: "Task",
              description: "Details",
              acceptanceCriteria: [],
            }
          : { title: `Title ${id}`, sections: [] },
      issueId: null,
      jiraKey: null,
      issueNumber: null,
      projectId: null,
      createdAt: "2026-11-16T01:00:00Z",
      updatedAt: "2026-11-16T01:00:00Z",
    });
    const draftToolPart = (draftId: string) => ({
      type: "dynamic-tool" as const,
      toolName: "propose_jira_draft",
      toolCallId: `call-${draftId}`,
      state: "output-available" as const,
      input: { summary: "Summary" },
      output: { ok: true, meta: { draftId } },
    });
    const withDraft = (status: string) => ({
      ...answer,
      status,
      parts: [
        { type: "step-start" as const },
        draftToolPart("d2"),
        { type: "text" as const, text: "Jawaban", state: "done" as const },
      ],
    });
    const stored = (
      messagesOf: unknown[],
      drafts: ReturnType<typeof draftRow>[]
    ) => ({ id: CONV_ID, title: "Iuran", drafts, messages: messagesOf });
    const draftViewOpen = () =>
      document.querySelector('section[aria-label="Drafts"]');

    it("a draft tool result opens the draft view on that draft", async () => {
      const question = userMessage("u1", contextOf("user", null, null));
      await renderWorkspace({ conversationId: CONV_ID }, [
        question,
        { ...answer, status: "streaming" },
      ]);
      expect(draftViewOpen()).toBeNull();
      // The stream ends: the refetched row is done and carries the result.
      await act(async () => {
        queryClient.setQueryData(
          ["assistant", "getConversation", [CONV_ID]],
          stored(
            [question, withDraft("done")],
            [draftRow("d1", "brd"), draftRow("d2")]
          )
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await settle();
      expect(draftViewOpen()).not.toBeNull();
      const marked = document.querySelectorAll("article[data-selected]");
      expect(marked).toHaveLength(1);
      expect(marked[0]?.textContent).toContain(t.draftJira);
    });

    it("a reloaded conversation does not open the draft view", async () => {
      const question = userMessage("u1", contextOf("user", null, null));
      await renderWorkspace({ conversationId: CONV_ID }, [
        question,
        withDraft("done"),
      ]);
      await act(async () => {
        queryClient.setQueryData(
          ["assistant", "getConversation", [CONV_ID]],
          stored([question, withDraft("done")], [draftRow("d2")])
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await settle();
      expect(draftViewOpen()).toBeNull();
    });

    it("shows an open-draft chip on the message, which opens that draft", async () => {
      const question = userMessage("u1", contextOf("user", null, null));
      await renderWorkspace({ conversationId: CONV_ID }, [
        question,
        withDraft("done"),
      ]);
      await act(async () => {
        queryClient.setQueryData(
          ["assistant", "getConversation", [CONV_ID]],
          stored(
            [question, withDraft("done")],
            [draftRow("d1", "brd"), draftRow("d2")]
          )
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const chip = document.querySelector("[data-draft-chip]");
      expect(chip?.textContent).toContain(t.draftReady);
      expect(draftViewOpen()).toBeNull();
      await act(async () => button(t.openDraft)?.click());
      await settle();
      expect(draftViewOpen()).not.toBeNull();
      expect(
        document.querySelector("article[data-selected]")?.textContent
      ).toContain(t.draftJira);
    });

    it("shows no chip when the draft tool failed", async () => {
      const question = userMessage("u1", contextOf("user", null, null));
      const failed = {
        ...withDraft("done"),
        parts: [
          {
            ...draftToolPart("d2"),
            output: { ok: false, meta: {} },
          },
        ],
      };
      await renderWorkspace({ conversationId: CONV_ID }, [question, failed]);
      expect(document.querySelector("[data-draft-chip]")).toBeNull();
    });
  });

  describe("per-chat drafts", () => {
    const C2 = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4a5d";
    const twoChats = [
      {
        id: CONV_ID,
        title: "Iuran",
        updatedAt: "2026-11-16T01:00:00Z",
        lastContextLabel: null,
      },
      {
        id: C2,
        title: "Tagihan",
        updatedAt: "2026-11-16T00:00:00Z",
        lastContextLabel: null,
      },
    ];
    const seedC2 = (messages: unknown[] = [{ ...answer, id: "a9" }]) =>
      queryClient.setQueryData(["assistant", "getConversation", [C2]], {
        id: C2,
        title: "Tagihan",
        drafts: [],
        messages,
      });
    const open = async (title: string) => {
      const row = [
        ...document.querySelectorAll<HTMLButtonElement>("nav button"),
      ].find((b) => b.textContent?.includes(title));
      if (!row) throw new Error(`no chat ${title}`);
      await act(async () => row.click());
      await settle();
    };
    const box = () => {
      const el = container.querySelector("textarea");
      if (!el) throw new Error("no textarea");
      return el;
    };
    const press = async (key: string) => {
      await act(async () => {
        box().dispatchEvent(
          new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
        );
      });
      await settle();
    };
    const attach = async (name: string) => {
      const input = document.querySelector<HTMLInputElement>(
        "[data-testid=composer-file-input]"
      );
      if (!input) throw new Error("no file input");
      Object.defineProperty(input, "files", {
        value: [new File(["notes"], name)],
        configurable: true,
      });
      await act(async () => {
        input.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await settle();
    };
    const deleteChat = async (title: string) => {
      await openChatMenu(title);
      await act(async () => menuItem(t.deleteChat)?.click());
      await settle();
      const confirm = [
        ...document.querySelectorAll<HTMLButtonElement>(
          '[role="alertdialog"] button'
        ),
      ].find((b) => b.textContent?.trim() === t.deleteChat);
      await act(async () => confirm?.click());
      await settle();
    };
    const chipCount = () =>
      document.querySelectorAll("[data-file-chip]").length;
    /** New props for the mounted workspace, as a URL change gives it. */
    const rerender = (props: React.ComponentProps<typeof AssistantWorkspace>) =>
      act(async () =>
        root.render(
          <QueryClientProvider client={queryClient}>
            <IntlProvider
              locale="en"
              messages={messages}
              timeZone="Asia/Jakarta"
              now={new Date("2026-11-16T05:00:00Z")}
            >
              <AssistantWorkspace {...props} />
            </IntlProvider>
          </QueryClientProvider>
        )
      );
    const mentionOptions = () =>
      [
        ...document.querySelectorAll<HTMLElement>(
          '[data-slot="mention-list"] [role="option"]'
        ),
      ].map((el) => el.textContent);
    const alerts = () =>
      [...container.querySelectorAll('[role="alert"]')].map(
        (el) => el.textContent
      );

    it("switching chats keeps each chat's text and chip", async () => {
      await renderWorkspace({ conversationId: CONV_ID }, [answer]);
      await type("ask @her");
      await settle();
      await press("Enter");
      expect(chip()?.textContent).toBe("Heron Membership");
      await act(async () => button(t.newChat)?.click());
      await settle();
      expect(box().value).toBe("");
      expect(chip()?.textContent).toBe(t.contextAuto);
      await open("Iuran");
      expect(box().value).toBe("ask @Heron Membership ");
      expect(chip()?.textContent).toBe("Heron Membership");
    });

    it("a send clears the draft it was sent from", async () => {
      let finishSend = () => {};
      api.sendMessage.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishSend = () => resolve({});
          })
      );
      await renderWorkspace({ conversationId: CONV_ID }, [answer], twoChats);
      seedC2();
      await typeAndSend("Pertanyaan di Iuran");
      await settle();
      await open("Tagihan");
      await type("Masih diketik");
      await act(async () => finishSend());
      await settle();
      expect(box().value).toBe("Masih diketik");
      expect(composerDrafts.get(C2).text).toBe("Masih diketik");
      expect(composerDrafts.get(CONV_ID).text).toBe("");
      await open("Iuran");
      expect(box().value).toBe("");
    });

    const deletable = () => {
      api.uploadFile.mockImplementation(async (file: File) => ({
        id: `up-${file.name}`,
        filename: file.name,
        mediaType: "text/plain",
        size: 5,
      }));
      api.deleteUpload.mockResolvedValue({});
      api.deleteConversation.mockImplementation(async (id: string) => ({ id }));
    };

    it("deleting a chat drops its draft and its unsent uploads", async () => {
      deletable();
      const onConversationChange = vi.fn();
      await renderWorkspace({ conversationId: CONV_ID, onConversationChange }, [
        answer,
      ]);
      await attach("a.txt");
      await type("Draft di Iuran");
      expect(chipCount()).toBe(1);
      await deleteChat("Iuran");
      expect(api.deleteUpload).toHaveBeenCalledExactlyOnceWith("up-a.txt");
      // New chat shows, with its own (empty) draft.
      expect(onConversationChange).toHaveBeenLastCalledWith(null);
      expect(text()).toContain(t.greeting);
      expect(box().value).toBe("");
      expect(chipCount()).toBe(0);
      expect(composerDrafts.get(CONV_ID).files).toEqual([]);
      expect(composerDrafts.get(CONV_ID).text).toBe("");
    });

    it("deleting another chat drops its draft and its unsent uploads", async () => {
      deletable();
      await renderWorkspace({ conversationId: CONV_ID }, [answer], twoChats);
      seedC2();
      await open("Tagihan");
      await attach("b.txt");
      await type("Draft di Tagihan");
      await open("Iuran");
      await type("Draft di Iuran");
      await deleteChat("Tagihan");
      expect(api.deleteUpload).toHaveBeenCalledExactlyOnceWith("up-b.txt");
      expect(composerDrafts.get(C2).text).toBe("");
      // The open chat and its draft stay.
      expect(box().value).toBe("Draft di Iuran");
    });

    it("preselection seeds the New chat draft", async () => {
      await renderWorkspace(
        { initialContext: { kind: "project", projectId: "p1" } },
        [answer]
      );
      expect(chip()?.textContent).toBe("Heron Membership");
      await open("Iuran");
      expect(chip()?.textContent).toBe(t.contextAuto);
      await act(async () => button(t.newChat)?.click());
      await settle();
      expect(chip()?.textContent).toBe("Heron Membership");
      // A link followed while on New chat moves its chip.
      await rerender({
        initialContext: { kind: "environment", environmentId: ENV_ID },
      });
      await settle();
      expect(chip()?.textContent).toBe("Heron Membership · Dev 1");
    });

    it("a preselection that comes with leaving a chat sets New chat's chip", async () => {
      // On ?c=A, a link to ?project=: the chat closes and the project comes
      // in the same change.
      await renderWorkspace({ conversationId: CONV_ID }, [answer]);
      expect(chip()?.textContent).toBe(t.contextAuto);
      await rerender({
        conversationId: null,
        initialContext: { kind: "project", projectId: "p1" },
      });
      await settle();
      expect(text()).toContain(t.greeting);
      expect(chip()?.textContent).toBe("Heron Membership");
      await open("Iuran");
      expect(chip()?.textContent).toBe(t.contextAuto);
    });

    it("a preselection with a ?c= that is not found sets New chat's chip", async () => {
      const missing = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4aff";
      conversationFetch.set(missing, () =>
        Promise.reject(new ApiError(404, "Not Found"))
      );
      await renderWorkspace({
        conversationId: missing,
        initialContext: { kind: "project", projectId: "p1" },
      });
      await settle();
      expect(text()).toContain(t.greeting);
      expect(chip()?.textContent).toBe("Heron Membership");
      expect(composerDrafts.get(missing).context).toBeNull();
      expect(composerDrafts.get(NEW_CHAT).context).toEqual({
        kind: "project",
        projectId: "p1",
      });
    });

    it("switching chats starts the @ list afresh for that chat's text", async () => {
      const GLOBEX = ["Globex Billing", "Globex Billing · Staging"];
      await renderWorkspace({ conversationId: CONV_ID }, [answer]);
      await type("@gbil");
      await settle();
      expect(mentionOptions()).toEqual(GLOBEX);
      await act(async () => button(t.newChat)?.click());
      await settle();
      // Closed with Esc here: a mention at the same offset in Iuran's text
      // is another one.
      await type("@her");
      await settle();
      await press("Escape");
      expect(mentionOptions()).toEqual([]);
      await open("Iuran");
      expect(box().value).toBe("@gbil");
      expect(mentionOptions()).toEqual(GLOBEX);
      await press("Enter");
      expect(box().value).toBe("@Globex Billing ");
      expect(chip()?.textContent).toBe("Globex Billing");
    });

    it("a refused send shows on the chat it was sent from only", async () => {
      let refuse = () => {};
      api.sendMessage.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            refuse = () =>
              reject(new ApiError(409, "busy", "assistant.busy", {}));
          })
      );
      await renderWorkspace({ conversationId: CONV_ID }, [answer], twoChats);
      seedC2();
      await typeAndSend("Pertanyaan di Iuran");
      await settle();
      await open("Tagihan");
      await act(async () => refuse());
      await settle();
      expect(alerts()).toEqual([]);
      await open("Iuran");
      expect(alerts()).toHaveLength(1);
      expect(box().value).toBe("Pertanyaan di Iuran");
    });

    it("a file added while a send runs stays for the next question", async () => {
      deletable();
      let finishSend = () => {};
      api.sendMessage.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishSend = () => resolve({});
          })
      );
      conversationFetch.set(CONV_ID, async () => openChat);
      await renderWorkspace({ conversationId: CONV_ID }, [answer]);
      await attach("sent.txt");
      await typeAndSend("Dengan file");
      await settle();
      expect(api.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ fileIds: ["up-sent.txt"] })
      );
      await attach("late.txt");
      await act(async () => finishSend());
      await settle();
      expect(box().value).toBe("");
      expect(composerDrafts.get(CONV_ID).files.map((f) => f.name)).toEqual([
        "late.txt",
      ]);
      expect(chipCount()).toBe(1);
    });

    it("a file added while a first question is sent stays in New chat", async () => {
      deletable();
      const NEW_ID = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4a5c";
      api.createConversation.mockResolvedValue({ id: NEW_ID });
      let finishSend = () => {};
      api.sendMessage.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishSend = () => resolve({});
          })
      );
      await renderWorkspace();
      await typeAndSend("Pertanyaan pertama");
      await settle();
      await attach("late.txt");
      await act(async () => finishSend());
      await settle();
      const left = composerDrafts.get("new");
      expect(left.text).toBe("");
      expect(left.files.map((f) => f.name)).toEqual(["late.txt"]);
      expect(api.deleteUpload).not.toHaveBeenCalled();
    });

    it("a chat without a draft seeds its chip from its last question", async () => {
      await renderWorkspace({}, [
        userMessage("u1", {
          kind: "environment",
          label: "UAT",
          deleted: false,
          projectId: "p1",
          environmentId: ENV_2,
        }),
        answer,
      ]);
      await type("@gbil");
      await settle();
      await press("Enter");
      expect(chip()?.textContent).toBe("Globex Billing");
      await open("Iuran");
      expect(chip()?.textContent).toBe("Heron Membership · UAT");
      // A pick in the chat is its draft's from then on.
      await act(async () => chip()?.click());
      await settle();
      await act(async () => item("Staging")?.click());
      await settle();
      await act(async () => button(t.newChat)?.click());
      await settle();
      expect(chip()?.textContent).toBe("Globex Billing");
      await open("Iuran");
      expect(chip()?.textContent).toBe("Globex Billing · Staging");
    });

    it("the 17:41 case: a mid-sentence pick by click is sent with the question", async () => {
      api.createConversation.mockResolvedValue({ id: CONV_ID });
      api.sendMessage.mockResolvedValue({});
      await renderWorkspace();
      await type("buatkan ringkasan untuk proyek @her");
      await settle();
      const option = [
        ...document.querySelectorAll<HTMLElement>(
          '[data-slot="mention-list"] [role="option"]'
        ),
      ].find((el) => el.textContent === "Heron Membership");
      await act(async () => option?.click());
      await settle();
      expect(chip()?.textContent).toBe("Heron Membership");
      expect(box().value).toBe(
        "buatkan ringkasan untuk proyek @Heron Membership "
      );
      // Typed on after the pick, a key at a time from the caret it left.
      for (const ch of "secara singkat") {
        const at = box().selectionStart;
        const value = box().value;
        await type(value.slice(0, at) + ch + value.slice(at));
      }
      expect(chip()?.textContent).toBe("Heron Membership");
      await act(async () => button(t.send)?.click());
      await settle();
      expect(api.sendMessage).toHaveBeenCalledExactlyOnceWith({
        conversationId: CONV_ID,
        text: "buatkan ringkasan untuk proyek @Heron Membership secara singkat",
        context: { kind: "project", projectId: "p1" },
      });
    });
  });
  describe("2026 chat layout", () => {
    const dock = () =>
      container.querySelector<HTMLElement>("[data-composer-dock]");

    it("a new chat shows a greeting and the composer at the shared landing height; the old empty state is gone", async () => {
      await renderWorkspace();
      expect(dock()?.dataset.composerDock).toBe("center");
      expect(dock()?.className).toContain(LANDING_TOP);
      expect(dock()?.className).not.toContain("my-auto");
      expect(dock()?.querySelector("h2")?.textContent).toBe(t.greeting);
      expect(dock()?.contains(container.querySelector("textarea"))).toBe(true);
      expect(text()).not.toContain("Start asking");
    });

    it("the composer dock keeps max-w-3xl in both the centerd and docked states", async () => {
      await renderWorkspace();
      expect(dock()?.className).toContain("max-w-3xl");
      expect(dock()?.className).toContain(LANDING_TOP);
      await act(async () => root.unmount());
      container.innerHTML = "";
      root = createRoot(container);
      await renderWorkspace({ conversationId: CONV_ID }, [
        userMessage("u1", contextOf("user", null, null)),
        answer,
      ]);
      expect(dock()?.dataset.composerDock).toBe("bottom");
      expect(dock()?.className).toContain("max-w-3xl");
    });

    it("an open chat with messages docks the composer at the bottom, without the greeting", async () => {
      await renderWorkspace({ conversationId: CONV_ID }, [
        userMessage("u1", contextOf("user", null, null)),
        answer,
      ]);
      expect(dock()?.dataset.composerDock).toBe("bottom");
      expect(text()).not.toContain(t.greeting);
    });

    it("docks after the first message: the composer stays mounted and focused", async () => {
      api.createConversation.mockResolvedValue({ id: CONV_ID });
      api.sendMessage.mockResolvedValue({});
      conversationFetch.set(CONV_ID, async () => ({
        id: CONV_ID,
        title: "Q",
        temporary: false,
        drafts: [],
        messages: [userMessage("u1", null), answer],
      }));
      await renderWorkspace();
      queryClient.removeQueries({
        queryKey: ["assistant", "getConversation", [CONV_ID]],
      });
      const before = container.querySelector("textarea");
      await typeAndSend("Q");
      await settle();
      expect(dock()?.dataset.composerDock).toBe("bottom");
      expect(container.querySelector("textarea")).toBe(before);
      expect(document.activeElement).toBe(before);
    });

    it("hides suggestion chips when the daily cap is reached", async () => {
      queryClient.setQueryData(["assistant", "suggestions"], {
        items: [
          {
            kind: "general",
            params: { question: "changedToday" },
            context: null,
          },
        ],
      });
      await renderWorkspace();
      expect(dock()?.querySelectorAll("[data-suggestion]")).toHaveLength(1);
      await act(async () => {
        queryClient.setQueryData(["assistant", "getAllowance"], {
          enabled: true,
          usedFraction: 1,
          capReached: true,
          resetsAt: "2026-11-17T17:00:00.000Z",
          readsImages: true,
        });
      });
      await settle();
      expect(dock()?.querySelectorAll("[data-suggestion]")).toHaveLength(0);
    });

    it("shows suggestion chips on an empty new chat, but not in a temporary one", async () => {
      queryClient.setQueryData(["assistant", "suggestions"], {
        items: [
          {
            kind: "general",
            params: { question: "changedToday" },
            context: null,
          },
        ],
      });
      await renderWorkspace();
      expect(dock()?.querySelectorAll("[data-suggestion]")).toHaveLength(1);
      await act(async () => button(t.temporaryChat)?.click());
      expect(dock()?.querySelectorAll("[data-suggestion]")).toHaveLength(0);
    });

    it("the temporary toggle makes the next new chat temporary, and says what that means", async () => {
      api.createConversation.mockResolvedValue({ id: CONV_ID });
      api.sendMessage.mockResolvedValue({});
      await renderWorkspace();
      const toggle = button(t.temporaryChat);
      expect(toggle?.getAttribute("aria-pressed")).toBe("false");
      expect(text()).not.toContain(t.temporaryDescription);
      await act(async () => toggle?.click());
      expect(button(t.temporaryChat)?.getAttribute("aria-pressed")).toBe(
        "true"
      );
      expect(dock()?.querySelector("h2")?.textContent).toBe(t.temporaryChat);
      expect(text()).toContain(t.temporaryDescription);
      await typeAndSend("Sekali saja");
      expect(api.createConversation).toHaveBeenCalledExactlyOnceWith({
        temporary: true,
      });
    });

    it("an open temporary chat shows the Temporary badge and offers no toggle", async () => {
      await renderWorkspace({ conversationId: CONV_ID }, [
        userMessage("u1", null),
        answer,
      ]);
      expect(text()).not.toContain(t.temporaryBadge);
      await act(async () => {
        queryClient.setQueryData(["assistant", "getConversation", [CONV_ID]], {
          id: CONV_ID,
          title: "Iuran",
          temporary: true,
          drafts: [],
          messages: [userMessage("u1", null), answer],
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(
        container.querySelector("[data-temporary-badge]")?.textContent
      ).toBe(t.temporaryBadge);
      expect(button(t.temporaryChat)).toBeUndefined();
    });

    it("an automatic question has no context label; a project question has one", async () => {
      await renderWorkspace({ conversationId: CONV_ID }, [
        userMessage("u1", {
          kind: "auto",
          label: null,
          deleted: false,
          projectId: null,
          environmentId: null,
        }),
        { ...answer, id: "a1" },
        { ...userMessage("u2", contextOf("user", null, null)), content: "Q2" },
        { ...answer, id: "a2" },
      ]);
      const labels = [
        ...container.querySelectorAll("[data-question-context]"),
      ].map((el) => el.textContent);
      expect(labels).toEqual(["Heron Membership"]);
    });
  });

  describe("chat list", () => {
    const iuran = {
      id: CONV_ID,
      title: "Iuran bulanan peserta yang sangat panjang sekali",
      updatedAt: "2026-11-16T01:00:00Z",
      pinnedAt: null,
      lastContextLabel: "Heron Membership",
      lastContextDeleted: false,
    };
    const pajak = {
      id: "c2",
      title: "Pajak",
      updatedAt: "2026-11-16T03:00:00Z",
      pinnedAt: "2026-11-16T04:00:00Z",
      lastContextLabel: null,
      lastContextDeleted: false,
    };
    const tagihan = {
      id: "c3",
      title: "Tagihan",
      updatedAt: "2026-11-16T02:00:00Z",
      pinnedAt: null,
      lastContextLabel: null,
      lastContextDeleted: false,
    };
    const renderList = async () => {
      await renderWorkspace({}, [], []);
      await act(async () => {
        queryClient.setQueryData(["assistant", "listConversations"], {
          pinned: [pajak],
          recent: [tagihan, iuran],
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    const nav = () =>
      document.querySelector<HTMLElement>(`nav[aria-label="${t.chats}"]`);
    const sections = () =>
      [...(nav()?.querySelectorAll("section") ?? [])].map((s) => ({
        heading: s.querySelector("h2")?.textContent,
        rows: [...s.querySelectorAll("li")].map((li) => li.textContent),
      }));
    const openMenu = async (title: string) => {
      const row = [...(nav()?.querySelectorAll("li") ?? [])].find((li) =>
        li.textContent?.includes(title)
      );
      await act(async () =>
        row
          ?.querySelector<HTMLButtonElement>(
            `button[aria-label="${t.chatActions}"]`
          )
          ?.click()
      );
      await settle();
    };
    const search = async (value: string) => {
      const field = nav()?.querySelector<HTMLInputElement>(
        `input[aria-label="${t.searchChats}"]`
      );
      if (!field) throw new Error("no search field");
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value"
        )?.set?.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      return field;
    };

    it("shows Pinned above Recent", async () => {
      await renderList();
      expect(sections()).toEqual([
        { heading: t.pinnedChats, rows: ["Pajak"] },
        { heading: t.recentChats, rows: ["Tagihan", iuran.title] },
      ]);
    });

    it("a row is one truncated line with the title: no time, no context", async () => {
      await renderList();
      for (const li of nav()?.querySelectorAll("li") ?? []) {
        expect(li.querySelector("time")).toBeNull();
        expect(li.textContent).not.toContain("Heron Membership");
        expect(li.textContent).not.toContain(t.contextAuto);
      }
      const title = [...(nav()?.querySelectorAll("li span") ?? [])].find(
        (s) => s.textContent === iuran.title
      );
      expect(title?.className).toContain("truncate");
      expect(title?.className).not.toContain("line-clamp");
    });

    it("the ⋯ menu pins a recent chat and unpins a pinned one", async () => {
      api.pinConversation.mockResolvedValue({ id: "c3", pinned: true });
      await renderList();
      await openMenu("Tagihan");
      expect(menuItem(t.unpinChat)).toBeUndefined();
      expect(menuItem(t.renameChat)).toBeDefined();
      expect(menuItem(t.deleteChat)).toBeDefined();
      await act(async () => menuItem(t.pinChat)?.click());
      await settle();
      expect(api.pinConversation).toHaveBeenCalledWith({
        conversationId: "c3",
        pinned: true,
      });
      await openMenu("Pajak");
      expect(menuItem(t.pinChat)).toBeUndefined();
      await act(async () => menuItem(t.unpinChat)?.click());
      await settle();
      expect(api.pinConversation).toHaveBeenLastCalledWith({
        conversationId: "c2",
        pinned: false,
      });
    });

    it("a right-click on a row offers the ⋯ menu's items, and Rename keeps the title field", async () => {
      await renderList();
      const row = [...(nav()?.querySelectorAll("li") ?? [])].find((li) =>
        li.textContent?.includes("Tagihan")
      );
      await act(async () => {
        row?.querySelector("button")?.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            button: 2,
          })
        );
      });
      await settle();
      expect(menuItem(t.pinChat)).toBeDefined();
      expect(menuItem(t.deleteChat)).toBeDefined();
      await act(async () => menuItem(t.renameChat)?.click());
      await settle();
      const field = nav()?.querySelector<HTMLInputElement>(
        `input[aria-label="${t.chatTitle}"]`
      );
      expect(field?.value).toBe("Tagihan");
      expect(document.activeElement).toBe(field);
    });

    it("the ⋯ menu shares a chat after Rename, in the dialog", async () => {
      const share = enMessages.assistantShare;
      await renderList();
      await openMenu("Tagihan");
      const items = [
        ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ].map((item) => item.textContent?.trim());
      expect(items).toEqual([
        t.pinChat,
        t.renameChat,
        share.action,
        t.deleteChat,
      ]);
      await act(async () => menuItem(share.action)?.click());
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      await settle();
      const dialog = document.querySelector('[data-slot="dialog-content"]');
      expect(dialog?.textContent).toContain(share.title);
      expect(dialog?.textContent).toContain("Tagihan");
    });

    it("offers no Share while impersonating", async () => {
      await renderList();
      queryClient.setQueryData(ME_QUERY_KEY, (me: object | undefined) => ({
        ...me,
        session: { impersonated: true },
      }));
      await settle();
      await openMenu("Tagihan");
      expect(menuItem(t.renameChat)).toBeDefined();
      expect(menuItem(enMessages.assistantShare.action)).toBeUndefined();
    });

    it("marks a chat of the caller's that is shared", async () => {
      await renderList();
      await act(async () => {
        queryClient.setQueryData(["assistant", "listConversations"], {
          pinned: [{ ...pajak, shared: true }],
          recent: [{ ...tagihan, shared: false }],
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const [shared, own] = [...(nav()?.querySelectorAll("li") ?? [])];
      expect(shared?.querySelector("svg.lucide-users")).not.toBeNull();
      expect(shared?.querySelector(".sr-only")?.textContent).toBe(t.sharedChat);
      expect(own?.querySelector("svg.lucide-users")).toBeNull();
      expect(own?.textContent).toBe("Tagihan");
    });

    describe("shared with me", () => {
      const share = (items: object[]) =>
        act(async () => {
          queryClient.setQueryData(["assistant", "listSharedChats"], { items });
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      const notes = {
        id: "s1",
        title: "Release notes",
        owner: "Alex Doe",
        sharedAt: "2026-11-16T03:00:00Z",
      };

      it("is a section below Recent, a row's owner in its tooltip", async () => {
        await renderList();
        await share([notes, { ...notes, id: "s2", title: "" }]);
        expect(sections().at(-1)).toEqual({
          heading: t.sharedWithMe,
          rows: ["Release notes", t.untitled],
        });
        const row = nav()?.querySelector('a[href="/assistant/shared/s1"]');
        expect(row?.getAttribute("title")).toBe("Alex Doe");
      });

      const rightClick = async () => {
        const event = new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
        });
        await act(async () => {
          nav()
            ?.querySelector('a[href="/assistant/shared/s1"]')
            ?.dispatchEvent(event);
        });
        await settle();
        return event;
      };
      const actionsOf = () =>
        nav()
          ?.querySelector('a[href="/assistant/shared/s1"]')
          ?.closest("li")
          ?.querySelector(`button[aria-label="${t.chatActions}"]`);

      it("offers to remove one, also by right-click", async () => {
        await renderList();
        await share([notes]);
        expect(actionsOf()).not.toBeNull();
        await rightClick();
        expect(menuItem(t.leaveShare)).toBeDefined();
      });

      it("offers no removal while impersonating, and keeps the browser's menu", async () => {
        await renderList();
        queryClient.setQueryData(ME_QUERY_KEY, (me: object | undefined) => ({
          ...me,
          session: { impersonated: true },
        }));
        await share([notes]);
        expect(sections().at(-1)?.rows).toEqual(["Release notes"]);
        expect(actionsOf()).toBeNull();
        expect((await rightClick()).defaultPrevented).toBe(false);
        expect(menuItem(t.leaveShare)).toBeUndefined();
      });

      it("is not there when nothing is shared", async () => {
        await renderList();
        await share([]);
        expect(sections().map((s) => s.heading)).toEqual([
          t.pinnedChats,
          t.recentChats,
        ]);
      });

      it("is not there while searching", async () => {
        await renderList();
        await share([notes]);
        queryClient.setQueryData(
          ["assistant", "listConversations", { query: "zzz" }],
          { pinned: [], recent: [] }
        );
        await search("zzz");
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 300));
        });
        expect(nav()?.textContent).toContain(t.noChatsFound);
        expect(nav()?.textContent).not.toContain("Release notes");
      });

      it("shows for someone without a chat of their own", async () => {
        await renderList();
        await share([notes]);
        await act(async () => {
          queryClient.setQueryData(["assistant", "listConversations"], {
            pinned: [],
            recent: [],
          });
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(nav()?.textContent).toContain(t.noChats);
        expect(sections().map((s) => s.heading)).toEqual([t.sharedWithMe]);
      });
    });

    it("a search replaces the list with one flat result list, newest first", async () => {
      await renderList();
      queryClient.setQueryData(
        ["assistant", "listConversations", { query: "a" }],
        { pinned: [pajak], recent: [tagihan, iuran] }
      );
      await search("  a ");
      await settle();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      expect(sections()).toEqual([
        { heading: undefined, rows: ["Pajak", "Tagihan", iuran.title] },
      ]);
    });

    it("says so when a search finds nothing, and Escape clears it", async () => {
      await renderList();
      queryClient.setQueryData(
        ["assistant", "listConversations", { query: "zzz" }],
        { pinned: [], recent: [] }
      );
      const field = await search("zzz");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      await settle();
      expect(nav()?.textContent).toContain(t.noChatsFound);
      await act(async () => {
        field.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      await settle();
      expect(field.value).toBe("");
      expect(sections().map((s) => s.heading)).toEqual([
        t.pinnedChats,
        t.recentChats,
      ]);
    });
  });

  describe("edit last question", () => {
    const thread = [
      { ...userMessage("u1", null), content: "Pertama" },
      { ...answer, id: "a1" },
      { ...userMessage("u2", null), content: "Kedua" },
      { ...answer, id: "a2" },
    ];
    const editButtons = () =>
      [...container.querySelectorAll("button")].filter(
        (b) => b.getAttribute("aria-label") === t.editQuestion
      );
    const editField = () =>
      container.querySelector<HTMLTextAreaElement>(
        `textarea[aria-label="${t.editQuestion}"]`
      );
    const typeEdit = async (value: string) => {
      const field = editField();
      if (!field) throw new Error("no edit field");
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          "value"
        )?.set?.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    const saveEdit = () =>
      [
        ...container.querySelectorAll<HTMLButtonElement>(
          "[data-edit-question] button"
        ),
      ].find((b) => b.textContent?.trim() === t.send);

    it("only the last question offers Edit", async () => {
      await renderWorkspace({ conversationId: CONV_ID }, thread);
      expect(editButtons()).toHaveLength(1);
      const bubble = editButtons()[0]?.closest(".group\\/message");
      expect(bubble?.textContent).toContain("Kedua");
    });

    it("edits in place and resends: Escape cancels, Send replaces the question and its answer", async () => {
      api.editLastQuestion.mockResolvedValue({
        userMessageId: "u2",
        assistantMessageId: "a3",
      });
      await renderWorkspace({ conversationId: CONV_ID }, thread);
      await act(async () => editButtons()[0]?.click());
      expect(editField()?.value).toBe("Kedua");
      // Unchanged: nothing to send.
      expect(saveEdit()?.disabled).toBe(true);
      await act(async () => {
        editField()?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
        );
      });
      expect(editField()).toBeNull();

      await act(async () => editButtons()[0]?.click());
      await typeEdit("  Kedua, diperbaiki ");
      const invalidate = vi.spyOn(queryClient, "invalidateQueries");
      await act(async () => saveEdit()?.click());
      await settle();
      expect(api.stopAnswer).not.toHaveBeenCalled();
      expect(api.editLastQuestion).toHaveBeenCalledExactlyOnceWith({
        conversationId: CONV_ID,
        text: "Kedua, diperbaiki",
      });
      expect(editField()).toBeNull();
      const keys = invalidate.mock.calls.map((c) => c[0]?.queryKey);
      expect(keys).toContainEqual(["assistant", "getConversation", [CONV_ID]]);
      expect(keys).toContainEqual(["assistant", "getAllowance"]);
    });

    it("a question stored with spaces around it, edited only in those spaces, has nothing to send", async () => {
      await renderWorkspace({ conversationId: CONV_ID }, [
        ...thread.slice(0, 2),
        { ...userMessage("u2", null), content: "  Kedua  " },
        { ...answer, id: "a2" },
      ]);
      await act(async () => editButtons()[0]?.click());
      await typeEdit("Kedua");
      expect(saveEdit()?.disabled).toBe(true);
      await typeEdit("Kedua!");
      expect(saveEdit()?.disabled).toBe(false);
    });

    it("stops a running answer first, then resends", async () => {
      api.stopAnswer.mockResolvedValue({ id: "a2" });
      api.editLastQuestion.mockResolvedValue({
        userMessageId: "u2",
        assistantMessageId: "a3",
      });
      await renderWorkspace({ conversationId: CONV_ID }, [
        ...thread.slice(0, 3),
        { ...answer, id: "a2", status: "streaming", content: "" },
      ]);
      await act(async () => editButtons()[0]?.click());
      await typeEdit("Kedua lagi");
      await act(async () => saveEdit()?.click());
      await settle();
      expect(api.stopAnswer).toHaveBeenCalledWith(CONV_ID);
      expect(api.editLastQuestion).toHaveBeenCalledWith({
        conversationId: CONV_ID,
        text: "Kedua lagi",
      });
      expect(api.stopAnswer.mock.invocationCallOrder[0]).toBeLessThan(
        api.editLastQuestion.mock.invocationCallOrder[0] ?? 0
      );
    });

    it("a refused edit keeps the field open with the text", async () => {
      api.editLastQuestion.mockRejectedValue(new Error("boom"));
      await renderWorkspace({ conversationId: CONV_ID }, thread);
      await act(async () => editButtons()[0]?.click());
      await typeEdit("Kedua baru");
      await act(async () => saveEdit()?.click());
      await settle();
      expect(editField()?.value).toBe("Kedua baru");
    });
  });
});

describe("question bubble context", () => {
  const question = {
    id: "u1",
    role: "user" as const,
    content: "Q",
    status: "done" as const,
    errorCode: null,
    sources: null,
    attachmentIds: [],
    files: [],
    createdAt: "2026-11-16T01:00:00Z",
    toolCalls: [],
    context: contextOf("user", null, null),
  };
  const label = () =>
    container.querySelector("[data-question-context]")?.textContent;
  const renderQuestion = (context: unknown) => {
    seedCatalog();
    return render(<MessageView message={{ ...question, context } as never} />);
  };

  it("lists the files sent with the question, images as thumbnails", async () => {
    seedCatalog();
    await render(
      <MessageView
        message={
          {
            ...question,
            files: [
              {
                id: "f1",
                filename: "shot.png",
                mediaType: "image/png",
                size: 2048,
              },
              {
                id: "f2",
                filename: "notes.md",
                mediaType: "text/markdown",
                size: 10,
              },
            ],
          } as never
        }
      />
    );
    const sent = [...container.querySelectorAll("[data-sent-file]")].map(
      (f) => f.textContent
    );
    expect(sent).toEqual(["", "notes.md10 B"]);
    expect(
      container
        .querySelector("[data-sent-file] button")
        ?.getAttribute("aria-label")
    ).toBe("View shot.png");
    const links = [
      ...container.querySelectorAll<HTMLAnchorElement>("[data-sent-file] a"),
    ];
    expect(
      links.map((a) => [a.getAttribute("href"), a.hasAttribute("download")])
    ).toEqual([["/api/assistant/files/f2", true]]);
    expect(links[0]?.getAttribute("aria-label")).toBe("Download notes.md");
  });

  it("does not label an automatic question (Automatic is the default)", async () => {
    await renderQuestion({
      kind: "auto",
      label: null,
      deleted: false,
      projectId: null,
      environmentId: null,
    });
    expect(label()).toBeUndefined();
    expect(text()).not.toContain(t.contextAuto);
  });

  it("names the project it asked about", async () => {
    await renderQuestion(contextOf("user", null, null));
    expect(label()).toBe("Heron Membership");
  });

  it("names the environment with its project", async () => {
    await renderQuestion(contextOf("user", ENV_ID, "Dev 1"));
    expect(label()).toBe("Heron Membership · Dev 1");
    expect(text()).not.toContain(t.contextDeleted);
  });

  it("keeps the stored name of an environment whose project it cannot see", async () => {
    await renderQuestion({
      kind: "environment",
      label: "Initech Staging",
      deleted: false,
      projectId: "p9",
      environmentId: ENV_ID,
    });
    expect(label()).toBe("Initech Staging");
  });

  it("marks a deleted context (deleted)", async () => {
    await renderQuestion(contextOf("user", null, "Dev 1", true));
    expect(label()).toBe(`Heron Membership · Dev 1 ${t.contextDeleted}`);
    act(() => root.unmount());
    container.remove();
    await renderQuestion({
      kind: "project",
      label: "Initech Payroll",
      deleted: true,
      projectId: null,
      environmentId: null,
    });
    expect(label()).toBe(`Initech Payroll ${t.contextDeleted}`);
    expect(t.contextDeleted).toBe("(deleted)");
  });
});

describe("files made by an answer", () => {
  const answer = {
    id: "a1",
    role: "assistant" as const,
    content: "Merged.",
    status: "done" as const,
    errorCode: null,
    parts: null,
    sources: null,
    attachmentIds: [],
    files: [
      {
        id: "f1",
        filename: "cases.xlsx",
        mediaType:
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        size: 5120,
      },
    ],
    createdAt: "2026-11-16T01:00:00Z",
    toolCalls: [],
    context: null,
  };
  const renderAnswer = (over: object = {}) => {
    seedCatalog();
    return render(<MessageView message={{ ...answer, ...over } as never} />);
  };
  const card = () => container.querySelector("[data-made-file]");
  const cardLink = () => card()?.querySelector("a");

  it("shows a download link with the file's name and size", async () => {
    await renderAnswer();
    expect(card()?.textContent).toBe("cases.xlsx5 KB");
    expect(card()?.closest("ul")?.getAttribute("aria-label")).toBe(t.madeFiles);
    const link = cardLink();
    expect(link?.getAttribute("href")).toBe("/api/assistant/files/f1");
    expect(link?.hasAttribute("download")).toBe(true);
    expect(link?.getAttribute("aria-label")).toBe("Download cases.xlsx");
    // The label replaces the link's text, so the size is its description.
    const described = link?.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(described)?.textContent).toBe("5 KB");
  });

  it("shows nothing for an answer without files", async () => {
    await renderAnswer({ files: [] });
    expect(card()).toBeNull();
    expect(container.querySelector("ul")).toBeNull();
  });

  // A file can still be replaced by a later call of the same answer.
  it.each(["queued", "streaming"])("waits for a %s answer", async (status) => {
    await renderAnswer({ status });
    expect(card()).toBeNull();
  });

  it.each([
    ["awaiting_approval", null],
    ["failed", "assistant.stopped"],
  ])("shows the files of a %s answer", async (status, errorCode) => {
    await renderAnswer({ status, errorCode });
    expect(card()).not.toBeNull();
  });

  it("cuts a long name instead of widening the chat, and keeps it whole for assistive technology", async () => {
    const filename = `${"merged-test-cases-".repeat(10)}final.xlsx`;
    await renderAnswer({ files: [{ ...answer.files[0], filename }] });
    expect(card()?.className).toContain("max-w-full");
    expect(card()?.className).toContain("min-w-0");
    const link = cardLink();
    expect(link?.className).toContain("max-w-full");
    expect(link?.getAttribute("aria-label")).toBe(`Download ${filename}`);
    // Isolated: an English name reads the same in a right-to-left page.
    const name = link?.querySelector("bdi");
    expect(name?.textContent).toBe(filename);
    expect(name?.className).toContain("truncate");
  });

  it("shows the card once the answer's row is read, without a reload", async () => {
    seedCatalog();
    const row = (over: object) => ({
      id: CONV_ID,
      title: "Merge",
      temporary: false,
      pinnedAt: null,
      drafts: [],
      messages: [
        { ...answer, id: "u1", role: "user", content: "Q", files: [] },
        { ...answer, ...over },
      ],
    });
    conversationFetch.set(CONV_ID, async () => row({}));
    queryClient.setQueryData(
      ["assistant", "getConversation", [CONV_ID]],
      row({ status: "streaming", content: "", files: [] })
    );
    const stream = nextStream();
    await render(<ChatThread conversationId={CONV_ID} />);
    expect(card()).toBeNull();
    await stream.push(
      { type: "start", messageId: "a1" },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: "Merged." },
      { type: "text-end", id: "t1" },
      finishChunk("done")
    );
    await stream.close();
    await queryTick();
    expect(cardLink()?.getAttribute("aria-label")).toBe("Download cases.xlsx");
  });
});

describe("attachment picker", () => {
  it("shows already-picked attachments locked and counts them in the limit", async () => {
    queryClient.setQueryData(["assistant", "listIssueAttachments", ["KST-1"]], {
      key: "KST-1",
      attachments: [
        {
          id: "1",
          filename: "a.xlsx",
          mime: "application/xlsx",
          sizeBytes: 10,
        },
        {
          id: "2",
          filename: "b.pdf",
          mime: "application/pdf",
          sizeBytes: 20,
        },
        { id: "3", filename: "c.png", mime: "image/png", sizeBytes: 30 },
      ],
    });
    const onAdd = vi.fn();
    await render(
      <AttachmentPicker
        open
        onOpenChange={() => {}}
        max={2}
        picked={new Set(["1"])}
        onAdd={onAdd}
      />
    );
    const input = document.querySelector<HTMLInputElement>(
      "#assistant-issue-key"
    );
    if (!input) throw new Error("no input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set?.call(input, "kst-1");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(t.showAttachments)?.click());
    const box = (id: string) =>
      document.querySelector(
        `[role="checkbox"][aria-labelledby="assistant-attachment-${id}-label"]`
      );
    expect(box("1")?.getAttribute("aria-checked")).toBe("true");
    expect(box("1")?.hasAttribute("data-disabled")).toBe(true);
    // One slot left of two: ticking b.pdf locks c.png.
    await act(async () => (box("2") as HTMLElement | null)?.click());
    expect(box("2")?.getAttribute("aria-checked")).toBe("true");
    expect(box("3")?.hasAttribute("data-disabled")).toBe(true);
    await act(async () => button("Use 1 attachment")?.click());
    expect(onAdd).toHaveBeenCalledWith([
      { id: "2", filename: "b.pdf", issueKey: "KST-1" },
    ]);
  });
});

describe("message actions", () => {
  const msg = (
    id: string,
    role: string,
    content: string,
    status = "done",
    errorCode: string | null = null
  ) => ({
    id,
    role,
    content,
    status,
    errorCode,
    sources: null,
    attachmentIds: [],
    files: [],
    createdAt: "2026-11-16T01:00:00Z",
    toolCalls: [],
  });
  const key = ["assistant", "getConversation", ["c1"]];
  const seed = (messagesList: ReturnType<typeof msg>[]) =>
    queryClient.setQueryData(key, {
      id: "c1",
      title: "Iuran",
      drafts: [],
      messages: messagesList,
    });
  const byLabel = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>("button")].filter(
      (b) => b.getAttribute("aria-label") === label
    );

  it("the last answer has Copy and Retry; earlier answers have Copy only", async () => {
    seed([
      msg("m1", "user", "Q1"),
      msg("m2", "assistant", "A1"),
      msg("m3", "user", "Q2"),
      msg("m4", "assistant", "A2"),
    ]);
    await render(<ChatThread conversationId="c1" onRetry={() => {}} />);
    expect(byLabel(t.copyAnswer)).toHaveLength(2);
    expect(byLabel(t.copyQuestion)).toHaveLength(2);
    expect(byLabel(t.retry)).toHaveLength(1);
    const groups = [...document.querySelectorAll("[data-message-actions]")];
    const answerRows = groups.filter((g) =>
      g.querySelector(`[aria-label="${t.copyAnswer}"]`)
    );
    expect(answerRows[0]?.className).toContain("opacity-0");
    expect(answerRows[1]?.className.split(" ")).toContain("opacity-100");
  });

  it("offers no Retry without onRetry", async () => {
    seed([msg("m1", "user", "Q1"), msg("m2", "assistant", "A1")]);
    await render(<ChatThread conversationId="c1" />);
    expect(byLabel(t.retry)).toHaveLength(0);
  });

  it("Retry calls onRetry and is disabled while retryDisabled", async () => {
    seed([msg("m1", "user", "Q1"), msg("m2", "assistant", "A1")]);
    const onRetry = vi.fn();
    await render(<ChatThread conversationId="c1" onRetry={onRetry} />);
    await act(async () => byLabel(t.retry)[0]?.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    onRetry.mockClear();
    await render(
      <ChatThread conversationId="c1" onRetry={onRetry} retryDisabled />
    );
    const retry = byLabel(t.retry)[0];
    expect(retry?.disabled).toBe(true);
    await act(async () => retry?.click());
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("a stopped answer shows a muted Stopped note, not an alert, and offers Retry", async () => {
    seed([
      msg("m1", "user", "Q1"),
      msg("m2", "assistant", "", "failed", "assistant.stopped"),
    ]);
    await render(<ChatThread conversationId="c1" onRetry={() => {}} />);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    const note = [...document.querySelectorAll("p")].find(
      (p) => p.textContent === messages.assistantErrors.stopped
    );
    expect(note?.className).toContain("text-muted-foreground");
    expect(byLabel(t.retry)).toHaveLength(1);
    // No content: nothing to copy.
    expect(byLabel(t.copyAnswer)).toHaveLength(0);
  });

  it("message actions are focusable and labeled", async () => {
    seed([msg("m1", "user", "Q1"), msg("m2", "assistant", "A1")]);
    await render(<ChatThread conversationId="c1" onRetry={() => {}} />);
    for (const label of [t.copyAnswer, t.copyQuestion, t.retry]) {
      const b = byLabel(label)[0];
      expect(b, label).toBeDefined();
      expect(b?.hidden).toBe(false);
      expect(b?.tabIndex).toBeGreaterThanOrEqual(0);
    }
  });

  it("shows no per-answer disclaimer", async () => {
    seed([msg("m1", "user", "Q1"), msg("m2", "assistant", "A1")]);
    await render(<ChatThread conversationId="c1" />);
    expect(text()).not.toContain(t.disclaimer);
  });
});

describe("assistant messages", () => {
  const load = (locale: string) =>
    JSON.parse(readFileSync(`messages/${locale}.json`, "utf8")) as {
      assistant: Record<string, string>;
      assistantErrors: Record<string, string>;
      assistantShare: Record<string, unknown> & {
        blocked: Record<string, string>;
      };
      breadcrumbs: Record<string, string>;
      nav: Record<string, string>;
      common: Record<string, string>;
    };
  const en = load("en");

  for (const locale of locales) {
    it(`${locale} has every assistant key`, () => {
      const m = load(locale);
      expect(Object.keys(m.assistant).sort()).toEqual(
        Object.keys(en.assistant).sort()
      );
      expect(Object.keys(m.assistantErrors).sort()).toEqual(
        Object.keys(en.assistantErrors).sort()
      );
      expect(Object.keys(m.assistantShare).sort()).toEqual(
        Object.keys(en.assistantShare).sort()
      );
      expect(Object.keys(m.assistantShare.blocked).sort()).toEqual(
        Object.keys(en.assistantShare.blocked).sort()
      );
      // toolLabels is a nested object, checked by its own test.
      for (const value of Object.values(m.assistant)) {
        if (typeof value !== "string") continue;
        expect(value.trim().length).toBeGreaterThan(0);
      }
      expect(m.breadcrumbs.assistant?.length).toBeGreaterThan(0);
      expect(m.nav.assistant?.length).toBeGreaterThan(0);
    });
  }

  it("has a tool label for every offered tool in every locale", () => {
    const names = new Set([
      ...TOOL_NAMES,
      "list_projects",
      "read_upload",
      "create_spreadsheet",
      ...DATA_TOOL_NAMES,
      "list_tables",
      "query_database",
      "list_issues",
      "get_overview",
    ]);
    for (const locale of locales) {
      const { toolLabels } = load(locale).assistant as unknown as {
        toolLabels: Record<string, string>;
      };
      for (const name of names) {
        expect(
          toolLabels[name]?.trim().length,
          `${locale} ${name}`
        ).toBeGreaterThan(0);
      }
    }
  });

  it("every key the components use exists", () => {
    const dir = "web/components/assistant";
    // `t` / `tAssistant` read `assistant`; `tErrors` `assistantErrors`;
    // `tCommon` `common`.
    const namespaces: Record<string, object> = {
      t: en.assistant,
      tAssistant: en.assistant,
      tErrors: en.assistantErrors,
      tCommon: en.common,
      tSuggestions: enMessages.assistant.suggestions,
      tShare: en.assistantShare,
      tBlocked: enMessages.assistantShare.blocked,
      tFiles: enMessages.files,
    };
    const files = [
      ...readdirSync(dir).map((f) => `${dir}/${f}`),
      "web/routes/$locale/_app/assistant.tsx",
      "web/routes/$locale/_app/assistant_.shared.$shareId.tsx",
    ];
    const missing: string[] = [];
    let used = 0;
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(
        /\b(t|tAssistant|tErrors|tCommon|tSuggestions|tShare|tBlocked|tFiles)(?:\.rich)?\(\s*"([a-zA-Z]+)"/g
      )) {
        const [, fn = "", key = ""] = match;
        used++;
        if (!(key in (namespaces[fn] ?? {}))) missing.push(`${fn}:${key}`);
      }
    }
    expect(used).toBeGreaterThan(20);
    expect(missing).toEqual([]);
  });
});

describe("wording", () => {
  it("calls them chats and the feature the Assistant, in every locale's assistant copy", () => {
    const banned: Record<string, RegExp> = {
      en: /conversation|code assistant/i,
      id: /percakapan|asisten kode/i,
      es: /conversaci|asistente de código/i,
      ar: /محادث|مساعد الشيفرة/,
      zh: /对话|代码助手/,
    };
    for (const locale of locales) {
      const all = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as Record<string, Record<string, unknown>>;
      const copy = JSON.stringify([
        all.assistant,
        all.assistantSettings,
        all.assistantErrors,
        all.assistantShare,
        all.homePage?.askRecent,
      ]);
      expect(copy, locale).not.toMatch(banned[locale] as RegExp);
    }
    expect(t.newChat).toBe("New chat");
    expect(t.chats).toBe("Chats");
    expect(t.untitled).toBe("New chat");
    expect(messages.assistantSettings.title).toBe("Assistant");
  });
});

describe("composer container", () => {
  const props = {
    id: ASSISTANT_COMPOSER_ID,
    context: AUTO,
    draftKey: "new",
    userId: "user-1",
    onSend: vi.fn().mockResolvedValue(undefined),
    focusKey: "new",
  };

  it("is one group with attach, context and send inside it", async () => {
    await render(
      <Composer {...props} disabled={false} running={false} onStop={() => {}} />
    );
    const group = container.querySelector("[data-slot=input-group]");
    if (!group) throw new Error("no input group");
    expect(group.contains(container.querySelector("textarea"))).toBe(true);
    expect(group.contains(button(t.attach) ?? null)).toBe(true);
    expect(group.contains(button(t.send) ?? null)).toBe(true);
    expect(group.textContent).toContain("Automatic");
  });

  it("while running the send button is Stop and calls onStop", async () => {
    const onStop = vi.fn();
    await render(<Composer {...props} disabled running onStop={onStop} />);
    expect(button(t.send)).toBeUndefined();
    const stop = button(t.stop);
    expect(stop?.disabled).toBe(false);
    await act(async () => stop?.click());
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("Stop is disabled while a stop request is in flight", async () => {
    await render(
      <Composer {...props} disabled running stopping onStop={vi.fn()} />
    );
    expect(button(t.stop)?.disabled).toBe(true);
  });

  it("a click on empty toolbar space focuses the textarea, not the file input", async () => {
    await render(
      <Composer {...props} disabled={false} running={false} onStop={() => {}} />
    );
    const addon = container.querySelector<HTMLElement>(
      '[data-align="block-end"]'
    );
    await act(async () => addon?.click());
    expect(document.activeElement).toBe(container.querySelector("textarea"));
  });

  it("has no send hint and shows the disclaimer once under the group", async () => {
    await render(
      <Composer {...props} disabled={false} running={false} onStop={() => {}} />
    );
    expect(text()).not.toContain("Shift+Enter for a new line");
    expect(text().split(t.disclaimer).length - 1).toBe(1);
    const group = container.querySelector("[data-slot=input-group]");
    expect(group?.textContent).not.toContain(t.disclaimer);
  });
});
