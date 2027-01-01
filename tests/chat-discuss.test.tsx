// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DialogProvider } from "@/components/dialog-provider";
import { ProjectRoleProvider } from "@/components/project-role";
import { chatHref } from "@/lib/nav-path";
import { chatConversationsQuery } from "@/web/api/chat";
import { getRunQuery } from "@/web/api/runs";
import { forgetChatDrafts } from "@/web/components/chat/chat-drafts";
import { ME_QUERY_KEY } from "@/web/query-client";
import messages from "../messages/en.json";

// "Discuss in chat": from each place it is offered, the project's channel
// opens with the link in its draft, and nothing is sent.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const push = vi.hoisted(() => vi.fn());
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push, refresh: vi.fn() }),
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/components/live-run-panel", () => ({ LiveRunPanel: () => null }));
vi.mock("@/web/components/chat/issue-discussions", () => ({
  IssueDiscussions: () => null,
}));
vi.mock("@/components/run-toasts", () => ({
  useRunToast: () => vi.fn(),
  useEnvPath: () => "/ACME/live",
}));
vi.mock("@/web/api/service-catalog", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  componentPipelinesQuery: () => ({
    queryKey: ["service-catalog", "pipelines"],
    queryFn: async () => ({ pipelines: [], ciUnavailable: false }),
  }),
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

import { DeploysClient } from "../web/routes/$locale/_app/-components/env/deploys/deploys-client";
import { RunPage } from "../web/routes/$locale/_app/-components/env/run-page";
import { IssueDetailClient } from "../web/routes/$locale/_app/-components/project/issue-detail-client";

const DISCUSS = messages.chat.discussInChat;
const RUN = "01900000-0000-7000-8000-00000000d001";
const AT = `${window.location.origin}/en`;
let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
const fetched = vi.fn(async (_: RequestInfo | URL) => Response.json([]));

const signIn = (impersonated = false) =>
  client.setQueryData(ME_QUERY_KEY, {
    user: { id: "me" },
    session: { impersonated },
    orgRole: "member",
  });
const draft = () => localStorage.getItem("menara:chat-draft:me:c1:");

beforeEach(() => {
  vi.stubGlobal("fetch", fetched);
  fetched.mockClear();
  push.mockClear();
  forgetChatDrafts();
  localStorage.clear();
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  signIn();
  client.setQueryData(chatConversationsQuery().queryKey, [
    { id: "g", kind: "general", project: null },
    { id: "c2", kind: "project", project: { id: "p2", key: "BETA" } },
    { id: "c1", kind: "project", project: { id: "p1", key: "ACME" } },
  ] as never);
  client.setQueryData(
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
  vi.unstubAllGlobals();
});

const settle = () =>
  act(() => new Promise((resolve) => setTimeout(resolve, 30)));
async function show(page: React.ReactNode) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <DialogProvider>
            {/* biome-ignore lint/a11y/useValidAriaRole: project role, not an ARIA role */}
            <ProjectRoleProvider role="viewer">{page}</ProjectRoleProvider>
          </DialogProvider>
        </IntlProvider>
      </QueryClientProvider>
    )
  );
  await settle();
}
const named = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('button, [role="menuitem"]')].find(
    (e) => (e.getAttribute("aria-label") ?? e.textContent) === name
  );
async function click(element: HTMLElement | undefined) {
  expect(element).toBeTruthy();
  await act(async () => element?.click());
  await settle();
}

const issue = (
  <IssueDetailClient
    issue={
      {
        id: "i1",
        number: 12,
        title: "Import fails",
        description: "",
        status: "open",
        priority: "medium",
        type: "bug",
        projectId: "p1",
        createdAt: "2027-01-01T01:00:00Z",
        updatedAt: "2027-01-01T01:00:00Z",
        project: { id: "p1", name: "ACME Portal", key: "ACME" },
        comments: [],
        labels: [],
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
    onReload={async () => null}
    focusCommentId={null}
  />
);
const runOf = (kind: string) => {
  client.setQueryData(getRunQuery(RUN).queryKey, {
    id: RUN,
    environmentId: "e1",
    description: "Deploy 1.4.0",
    kind,
    tag: "1.4.0",
    status: "failed",
    runAt: "2027-01-01T01:00:00Z",
    completedAt: "2027-01-01T01:01:00Z",
  } as never);
  return <RunPage runId={RUN} envPath="/ACME/live" />;
};
const deployment = (tag: string, status: string, runId: string | null) => ({
  id: `d-${tag}-${status}`,
  tag,
  status,
  trigger: "manual",
  runId,
  userName: "Ada Example",
  triggeredBy: null,
  autoUser: null,
  build: null,
  createdAt: new Date("2027-01-01T01:00:00Z"),
  startedAt: new Date("2027-01-01T01:00:00Z"),
  finishedAt: new Date("2027-01-01T01:01:00Z"),
});
const deploys = (
  <DeploysClient
    environment={
      { id: "e1", projectId: "p1", ownerId: null, services: [] } as never
    }
    targets={
      [
        {
          id: "a",
          componentKey: "app-a",
          repoFullName: "acme/app",
          sourceBranch: "main",
          serverId: "s1",
          deployDir: "/srv/a",
          services: ["web"],
          kind: "compose",
          autoDeploy: false,
          deployNextBuild: false,
          currentTag: "v2",
          currentStatus: "success",
          previousTag: null,
          recentBuilds: [],
          recentDeployments: [
            // Its redeploy failed later; the log shown is the live one's.
            deployment("v2", "success", RUN),
            {
              ...deployment("v2", "failed", "other"),
              createdAt: new Date("2027-01-01T02:00:00Z"),
            },
            deployment("v1", "held", null),
          ],
        },
      ] as never
    }
    settingsHref="/s"
    addTargetHref="/a"
  />
);
const menuOf = (tag: string) =>
  messages.deploys.rowActionsLabel.replace("{tag}", tag);

describe("discuss in chat", () => {
  it("opens the project's channel with the issue's link in the box", async () => {
    localStorage.setItem("menara:chat-draft:me:c1:", "Half a thou");
    await show(issue);
    await click(named(DISCUSS));
    await click(named(DISCUSS));
    expect(draft()).toBe(`Half a thou\n\n${AT}/ACME/issues/12\u00a0`);
    expect(push.mock.calls).toEqual([[chatHref("c1")], [chatHref("c1")]]);
    expect(
      fetched.mock.calls.filter(([url]) => String(url).includes("send-message"))
    ).toEqual([]);
  });

  it("links to the run from a deploy's page, not from other runs", async () => {
    await show(runOf("deploy"));
    await click(named(DISCUSS));
    expect(draft()).toBe(`${AT}/ACME/live/history/${RUN}\u00a0`);
    expect(push).toHaveBeenCalledWith(chatHref("c1"));
    await show(runOf("backup"));
    expect(named(DISCUSS)).toBeUndefined();
  });

  it("links to the run whose log a deploy's row opens", async () => {
    await show(deploys);
    await click(named(menuOf("v2")));
    await click(named(DISCUSS));
    expect(draft()).toBe(`${AT}/ACME/live/history/${RUN}\u00a0`);
    expect(push).toHaveBeenCalledWith(chatHref("c1"));
  });

  it("is not in the menu of a row without a run", async () => {
    await show(deploys);
    const menu = named(menuOf("v1"));
    if (menu) await click(menu);
    expect(named(DISCUSS)).toBeUndefined();
  });

  it.each([
    ["while impersonating", () => void signIn(true)],
    [
      "without a channel one may open",
      () =>
        void client.setQueryData(chatConversationsQuery().queryKey, [
          { id: "g", kind: "general", project: null },
        ] as never),
    ],
  ])("is absent %s", async (_, change) => {
    change();
    await show(issue);
    expect(named(DISCUSS)).toBeUndefined();
    await show(runOf("deploy"));
    expect(named(DISCUSS)).toBeUndefined();
    await show(deploys);
    await click(named(menuOf("v2")));
    expect(named(messages.deploys.viewLog)).toBeDefined();
    expect(named(DISCUSS)).toBeUndefined();
  });

  it("works when storage is blocked", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    await show(issue);
    await click(named(DISCUSS));
    expect(push).toHaveBeenCalledWith(chatHref("c1"));
    vi.restoreAllMocks();
  });
});
