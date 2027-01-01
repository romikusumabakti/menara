// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DialogProvider } from "@/components/dialog-provider";
import { ProjectRoleProvider } from "@/components/project-role";
import { ME_QUERY_KEY } from "@/web/query-client";
import messages from "../messages/en.json";

// "Ask about this": from each place it is offered, the assistant opens beside
// the page with that object as the question's label and the box focused, and
// nothing is sent.

/** The URL's search, as the router keeps it: a change renders its readers. */
const nav = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const url = {
    search: "",
    go(search: string) {
      url.search = search;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return url;
});
const api = vi.hoisted(() => ({
  createConversation: vi.fn(),
  sendMessage: vi.fn(),
}));
const never = vi.hoisted(() => () => new Promise(() => {}));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/ACME/dev",
  useSearchParams: () =>
    new URLSearchParams(
      React.useSyncExternalStore(nav.subscribe, () => nav.search)
    ),
  Link: ({
    href,
    children,
    ...rest
  }: React.ComponentProps<"a"> & { href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// It reads its own data (tests/chat-cards.test.tsx).
vi.mock("@/web/components/chat/issue-discussions", () => ({
  IssueDiscussions: () => null,
}));
// It reads its own data (tests/chat-discuss.test.tsx).
vi.mock("@/web/components/chat/discuss-in-chat", () => ({
  DiscussInChatButton: () => null,
  useDiscussInChat: () => null,
}));
vi.mock("@/web/api/assistant", () => {
  const query = (name: string) => () => ({
    queryKey: ["assistant", name],
    queryFn: never,
  });
  return {
    getAllowanceQuery: query("getAllowance"),
    getConversationQuery: query("getConversation"),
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
vi.mock("@/web/api/service-catalog", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  componentPipelinesQuery: () => ({
    queryKey: ["service-catalog", "pipelines"],
    queryFn: async () => ({ pipelines: [], ciUnavailable: false }),
  }),
  componentPipelineQuery: () => ({
    queryKey: ["service-catalog", "pipeline"],
    queryFn: never,
  }),
}));
vi.mock("@/components/live-run-panel", () => ({ LiveRunPanel: () => null }));
vi.mock("@/components/run-toasts", () => ({
  useRunToast: () => vi.fn(),
  useEnvPath: () => "/ACME/dev",
}));
vi.mock(
  "../web/routes/$locale/_app/-components/env/deploys/deploy-lock",
  () => ({
    DeployLockControl: () => null,
    useDeployLock: () => ({ data: { lock: null } }),
  })
);
vi.mock(
  "../web/routes/$locale/_app/-components/env/provisioning-panel",
  () => ({ ProvisioningPanel: () => null })
);

import { DocumentActions } from "@/components/document-actions";
import {
  DropdownMenu,
  DropdownMenuContent,
} from "@/components/ui/dropdown-menu";
import { getRunQuery } from "@/web/api/runs";
import {
  AskAboutThisButton,
  AskAboutThisItem,
} from "@/web/components/assistant/ask-about-this";
import { AssistantPanel } from "@/web/components/assistant/assistant-panel";
import {
  ASSISTANT_PANEL_ID,
  AssistantPanelProvider,
  PANEL_COMPOSER_ID,
  useAssistantPanel,
} from "@/web/components/assistant/assistant-panel-provider";
import { composerDrafts } from "@/web/components/assistant/composer-drafts";
import type { PageSubject } from "@/web/components/assistant/page-subject";
import { DeploysClient } from "../web/routes/$locale/_app/-components/env/deploys/deploys-client";
import { PipelineSheet } from "../web/routes/$locale/_app/-components/env/deploys/pipeline-sheet";
import { LogsClient } from "../web/routes/$locale/_app/-components/env/logs-client";
import { RunPage } from "../web/routes/$locale/_app/-components/env/run-page";
import { IssueDetailClient } from "../web/routes/$locale/_app/-components/project/issue-detail-client";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ASK = "Ask about this";
const ISSUE: PageSubject = {
  subject: { kind: "issue", issueId: "00000000-0000-4000-8000-000000000001" },
  label: "ACME-1",
  projectId: "p1",
  environmentId: null,
};
const originalMatchMedia = window.matchMedia;
const originalEventSource = window.EventSource;
const originalGetAnimations = Element.prototype.getAnimations;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: QueryClient;
let available: boolean;
let docked: boolean;
let assistant: ReturnType<typeof useAssistantPanel>;
/** Ends the animations of menus and sheets, which take as long as this waits. */
let animated: Promise<void> | null;

function Probe() {
  assistant = useAssistantPanel();
  return null;
}

/** Lets closing menus and sheets finish and the chat's code load. */
async function settle() {
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

async function render(page: React.ReactNode) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <DialogProvider>
            {/* biome-ignore lint/a11y/useValidAriaRole: project role, not an ARIA role */}
            <ProjectRoleProvider role="viewer">
              <AssistantPanelProvider userId="user-1" available={available}>
                <Probe />
                <main id="main-content" tabIndex={-1}>
                  {page}
                </main>
                <AssistantPanel />
              </AssistantPanelProvider>
            </ProjectRoleProvider>
          </DialogProvider>
        </IntlProvider>
      </QueryClientProvider>
    )
  );
  await settle();
}

const side = () => document.getElementById(ASSISTANT_PANEL_ID);
const byText = (selector: string, label: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find(
    (el) => el.textContent?.trim() === label
  );
const askButton = () => byText("button", ASK);
const items = () =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((el) =>
    el.textContent?.trim()
  );
async function click(el: HTMLElement | null | undefined) {
  if (!el) throw new Error("nothing to click");
  el.focus();
  await act(async () => el.click());
  await settle();
}
const openMenu = (name: string) =>
  click(document.querySelector<HTMLElement>(`[aria-label="${name}"]`));

/** What a question would now be about: the object itself, not only its name. */
function expectAsked(label: string, subject: PageSubject["subject"]) {
  expect(assistant.subject?.subject).toEqual(subject);
  expect(side()?.querySelector("[data-subject-chip]")?.textContent).toBe(label);
  const box = document.getElementById(PANEL_COMPOSER_ID);
  expect(box).not.toBeNull();
  expect(document.activeElement).toBe(box);
  expect((box as HTMLTextAreaElement).value).toBe("");
  expect(api.createConversation).not.toHaveBeenCalled();
  expect(api.sendMessage).not.toHaveBeenCalled();
}

beforeEach(() => {
  available = true;
  docked = true;
  animated = null;
  nav.search = "";
  sessionStorage.clear();
  composerDrafts.resetForTests();
  window.matchMedia = ((query: string) => ({
    matches: query === "(min-width: 80rem)" ? docked : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  Element.prototype.getAnimations = () =>
    animated
      ? [
          {
            finished: animated,
            effect: { getTiming: () => ({ duration: 1, iterations: 1 }) },
          } as unknown as Animation,
        ]
      : [];
  window.EventSource = class {
    addEventListener() {}
    close() {}
  } as unknown as typeof window.EventSource;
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
  queryClient.setQueryData(["project-catalog", "listProjects", []], []);
  queryClient.setQueryData(
    ["environments", "listEnvironments", []],
    [{ id: "e1", projectId: "p1" }]
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  window.matchMedia = originalMatchMedia;
  window.EventSource = originalEventSource;
  Element.prototype.getAnimations = originalGetAnimations;
  vi.clearAllMocks();
});

describe("the button and the menu item", () => {
  const both = (
    <>
      <AskAboutThisButton subject={ISSUE} />
      <DropdownMenu open>
        <DropdownMenuContent>
          <AskAboutThisItem subject={ISSUE} />
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );

  it("are absent while the assistant is not available", async () => {
    available = false;
    await render(both);
    expect(document.body.textContent).not.toContain(ASK);
  });

  it("are offered while it is, but not without an object", async () => {
    await render(both);
    expect(askButton()).toBeDefined();
    expect(items()).toEqual([ASK]);
    await render(<AskAboutThisButton subject={null} />);
    expect(askButton()).toBeUndefined();
  });

  it("open the assistant on a small screen too", async () => {
    docked = false;
    await render(<AskAboutThisButton subject={ISSUE} />);
    await click(askButton());
    expect(side()?.getAttribute("role")).toBe("dialog");
    expectAsked("ACME-1", ISSUE.subject);
  });

  it("are worded in every locale", async () => {
    for (const locale of ["ar", "en", "es", "id", "zh"]) {
      const words = (await import(`../messages/${locale}.json`)).default;
      expect(words.assistant.askAboutThis, locale).toBeTruthy();
    }
  });
});

const RUN = {
  id: "r1",
  environmentId: "e1",
  description: "Deploy 1.4.0",
  kind: "deploy",
  tag: "1.4.0",
  status: "failed",
  runAt: "2026-11-16T01:00:00Z",
  completedAt: "2026-11-16T01:01:00Z",
  user: null,
  autoUser: null,
  triggeredBy: null,
  backupFile: null,
  errorCode: null,
  errorMessage: null,
  errorParams: null,
};

describe("a run's page", () => {
  it.each(["failed", "success"])(
    "asks about a run that ended in %s",
    async (status) => {
      queryClient.setQueryData(getRunQuery("r1").queryKey, {
        ...RUN,
        status,
      } as never);
      await render(<RunPage runId="r1" envPath="/ACME/dev" />);
      await click(askButton());
      expectAsked("Deploy 1.4.0", { kind: "run", runId: "r1" });
    }
  );
});

it("a run's page shows its header buttons in the order Tab reaches them", async () => {
  queryClient.setQueryData(getRunQuery("r1").queryKey, RUN as never);
  await render(<RunPage runId="r1" envPath="/ACME/dev" />);
  const actions = askButton()?.parentElement;
  expect([...(actions?.children ?? [])].map((el) => el.textContent)).toEqual([
    ASK,
    messages.history.runBackToHistory,
  ]);
  expect(actions?.className).not.toContain("reverse");
});

describe("a service's logs", () => {
  const logs = (subject: PageSubject | null) => (
    // biome-ignore lint/a11y/useValidAriaRole: a service's role, not an ARIA role
    <LogsClient
      environment={{ id: "e1" } as never}
      role="backend"
      serviceName="web"
      initial={{ tail: 200, q: "", level: "all", view: "pretty" }}
      subject={subject}
    />
  );

  it("are asked about from the toolbar", async () => {
    await render(
      logs({
        subject: { kind: "serviceLogs", environmentId: "e1", role: "backend" },
        label: "backend",
        projectId: "p1",
        environmentId: "e1",
      })
    );
    await click(askButton());
    expectAsked("Backend logs", {
      kind: "serviceLogs",
      environmentId: "e1",
      role: "backend",
    });
  });

  it("are not where the page tells the assistant nothing", async () => {
    await render(logs(null));
    expect(askButton()).toBeUndefined();
  });
});

describe("an issue's page", () => {
  const issue = (jiraUrl: string | null) => (
    <IssueDetailClient
      issue={
        {
          id: "i1",
          number: 1,
          title: "Totals are off by one",
          description: "",
          status: "open",
          priority: "medium",
          type: "bug",
          projectId: "p1",
          environmentId: null,
          assigneeId: null,
          parentId: null,
          jiraKey: null,
          createdAt: "2026-11-19T08:00:00.000Z",
          updatedAt: "2026-11-19T08:00:00.000Z",
          project: { id: "p1", name: "Acme", key: "ACME" },
          environment: null,
          assignee: null,
          createdBy: null,
          comments: [],
          labels: [],
          parent: null,
          children: [],
          events: [],
        } as never
      }
      users={[]}
      environments={[]}
      siblings={[]}
      attachments={[]}
      testRuns={[]}
      allLabels={[]}
      canEdit={false}
      jiraUrl={jiraUrl}
      subject={ISSUE}
      onReload={async () => null}
    />
  );

  it("asks from its header, beside Open in Jira", async () => {
    await render(issue("https://jira.example.com/browse/X-1"));
    const jira = document.querySelector('a[href^="https://jira.example.com"]');
    expect(askButton()?.parentElement?.contains(jira)).toBe(true);
    await click(askButton());
    expectAsked("ACME-1", ISSUE.subject);
  });

  it("asks for an issue that is not in Jira too", async () => {
    await render(issue(null));
    expect(askButton()).toBeDefined();
  });
});

describe("a document's menu", () => {
  const actions = (
    <DocumentActions
      documentId="d1"
      slug="release-guide"
      canWrite={false}
      canDelete={false}
      subject={{
        subject: { kind: "document", documentId: "d1" },
        label: "Release guide",
        projectId: null,
        environmentId: null,
      }}
    />
  );

  it("asks, and the box keeps the focus after the menu has closed", async () => {
    await render(actions);
    await openMenu("More");
    await click(byText('[role="menuitem"]', ASK));
    expect(items()).toEqual([]);
    expectAsked("Release guide", { kind: "document", documentId: "d1" });
  });

  it("does not while the assistant is not available", async () => {
    available = false;
    await render(actions);
    await openMenu("More");
    expect(items()).toEqual(["Copy link"]);
  });
});

describe("a deploy's row", () => {
  const deployment = (
    tag: string,
    status: string,
    runId: string | null,
    minute = 0
  ) => ({
    id: `${tag}-${status}-${minute}`,
    tag,
    status,
    trigger: "manual",
    runId,
    userName: "Ada Example",
    triggeredBy: null,
    autoUser: null,
    build: null,
    createdAt: new Date(Date.UTC(2026, 10, 12, 9, minute)),
    startedAt: null,
    finishedAt: null,
  });
  const page = (
    recentDeployments: object[],
    currentTag: string | null = null
  ) => (
    <DeploysClient
      environment={
        { id: "e1", projectId: "p1", ownerId: null, services: [] } as never
      }
      targets={
        [
          {
            id: "a",
            componentKey: "app-a",
            repoFullName: null,
            sourceBranch: "main",
            serverId: "s1",
            deployDir: "/srv/a",
            services: ["web"],
            kind: "compose",
            currentTag,
            currentStatus: currentTag ? "success" : null,
            previousTag: null,
            recentBuilds: [],
            recentDeployments,
          },
        ] as never
      }
      settingsHref="/s"
      addTargetHref="/a"
    />
  );
  const menu = (tag: string) => openMenu(`Actions for ${tag}`);
  async function rightClick() {
    await act(async () => {
      document.querySelector('[data-slot="timeline-row"]')?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
        })
      );
    });
    await settle();
  }

  it.each([
    ["⋯", () => menu("1.4.0")],
    ["right-click", rightClick],
  ])("that failed asks from the %s menu", async (_name, open) => {
    await render(page([deployment("1.4.0", "failed", "r1")]));
    await open();
    expect(items()).toEqual(["View log", ASK]);
    await click(byText('[role="menuitem"]', ASK));
    expect(items()).toEqual([]);
    expectAsked("Deploy 1.4.0", { kind: "run", runId: "r1" });
  });

  // "View log" opens the successful run's log there, so the item says which
  // run it means.
  it("whose redeploy failed asks about that run, and says so", async () => {
    await render(
      page(
        [
          deployment("1.4.0", "success", "r1"),
          deployment("1.4.0", "failed", "r2", 5),
        ],
        "1.4.0"
      )
    );
    await menu("1.4.0");
    const item = byText(
      '[role="menuitem"]',
      `${ASK}${messages.deploys.row.redeployFailed}`
    );
    await click(item);
    expectAsked("Deploy 1.4.0", { kind: "run", runId: "r2" });
  });

  it.each([
    ["succeeded", [deployment("1.4.0", "success", "r1")]],
    [
      "failed without a run, after one that had one",
      [
        deployment("1.4.0", "success", "r1"),
        deployment("1.4.0", "failed", null, 5),
      ],
    ],
  ])("that %s offers no question", async (_name, deployments) => {
    await render(page(deployments));
    await menu("1.4.0");
    expect(items()).toEqual(["View log"]);
  });

  it("offers none while the assistant is not available", async () => {
    available = false;
    await render(page([deployment("1.4.0", "failed", "r1")]));
    await menu("1.4.0");
    expect(items()).toEqual(["View log"]);
  });
});

const TARGET = "3f0c1f6e-0000-4000-8000-000000000001";
const CI = `${TARGET}:12`;
/** The Deploys page's part: the sheet is open while the URL says so. */
function PipelinePage() {
  const ci = React.useSyncExternalStore(nav.subscribe, () => nav.search);
  return (
    <>
      <button type="button" onClick={() => nav.go(`ci=${CI}`)}>
        Pipeline 12
      </button>
      <PipelineSheet
        ci={ci.replace("ci=", "") || undefined}
        targets={
          [
            { id: TARGET, componentKey: "web-app", sourceBranch: "main" },
          ] as never
        }
        place={{ projectId: "p1", environmentId: "e1" }}
        onOpenPipeline={() => {}}
        onClose={() => nav.go("")}
      />
    </>
  );
}

describe("the CI pipeline's sheet", () => {
  const sheet = () =>
    document.querySelector('[data-slot="pipeline-sheet-header"]');

  beforeEach(() => {
    queryClient.setQueryData(["service-catalog", "pipeline"], {
      number: 12,
      state: "failed",
      message: "Update the build",
      commitSha: "0123456789abcdef",
      author: "Rina",
      url: null,
      createdAt: "2026-11-16T01:00:00Z",
      startedAt: "2026-11-16T01:00:00Z",
      finishedAt: "2026-11-16T01:01:00Z",
      workflows: [],
    });
  });

  it.each([
    ["beside the page", true],
    ["as a sheet of its own", false],
  ])("closes, then opens the assistant %s", async (_name, wide) => {
    docked = wide;
    await render(<PipelinePage />);
    await click(byText("button", "Pipeline 12"));
    expect(sheet()).not.toBeNull();
    await click(askButton());
    expect(nav.search).toBe("");
    expect(sheet()).toBeNull();
    expectAsked("web-app #12", {
      kind: "pipeline",
      targetId: TARGET,
      number: 12,
    });
  });

  it("opened again before it had closed asks nothing when it closes later", async () => {
    await render(<PipelinePage />);
    await click(byText("button", "Pipeline 12"));
    let finish = () => {};
    animated = new Promise((resolve) => {
      finish = resolve;
    });
    await click(askButton());
    // Still on its way out.
    expect(nav.search).toBe("");
    expect(sheet()).not.toBeNull();
    expect(side()).toBeNull();
    await act(async () => nav.go(`ci=${CI}`));
    animated = null;
    await act(async () => finish());
    await settle();
    expect(sheet()).not.toBeNull();
    // As the browser's Back does.
    await act(async () => nav.go(""));
    await settle();
    expect(sheet()).toBeNull();
    expect(side()).toBeNull();
  });

  it("closed by hand asks nothing", async () => {
    await render(<PipelinePage />);
    await click(byText("button", "Pipeline 12"));
    await click(byText("button", "Close"));
    expect(sheet()).toBeNull();
    expect(side()).toBeNull();
  });

  it("offers nothing while the assistant is not available", async () => {
    available = false;
    await render(<PipelinePage />);
    await click(byText("button", "Pipeline 12"));
    expect(sheet()).not.toBeNull();
    expect(askButton()).toBeUndefined();
  });
});
