// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/react-query";
import {
  CatchNotFound,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  isNotFound,
  Outlet,
  RouterProvider,
  useParams,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "@/messages/en.json";
import { getAllowanceQuery, listConversationsQuery } from "@/web/api/assistant";
import {
  getSharedChatQuery,
  type SharedChat as SharedChatCopy,
  type SharedChatMessage,
} from "@/web/api/assistant-shares";
import { listEnvironmentsQuery } from "@/web/api/environments";
import { listProjectsQuery } from "@/web/api/project-catalog";
import { SharedChat } from "@/web/components/assistant/shared-chat";
import { createQueryClient, ME_QUERY_KEY } from "@/web/query-client";
import { Route as SharedRoute } from "@/web/routes/$locale/_app/assistant_.shared.$shareId";
import { parseSearch, stringifySearch } from "@/web/search-params";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const t = enMessages.assistant;
const SHARE = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const OTHER = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4a5c";
const CHAT = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4a5d";
const ENV = "3f0c2a52-2a7e-4d1b-9a43-6f1f6f0f0e01";

const message = (over: Partial<SharedChatMessage>): SharedChatMessage => ({
  id: "m",
  role: "assistant",
  content: "",
  status: "done",
  stopped: false,
  parts: null,
  sources: null,
  toolCalls: [],
  attachmentCount: 0,
  context: null,
  subject: null,
  createdAt: "2026-11-16T01:00:00Z",
  files: [],
  ...over,
});

const copy = (messages: SharedChatMessage[]): SharedChatCopy => ({
  id: SHARE,
  title: "Why did the export stop?",
  owner: "Alex Doe",
  copiedAt: "2026-11-16T03:00:00Z",
  messages,
});

const question = message({
  id: "q1",
  role: "user",
  content: "Why did the export stop?",
  attachmentCount: 2,
  context: {
    kind: "environment",
    label: "UAT",
    deleted: false,
    projectId: "p1",
    environmentId: ENV,
  },
  files: [
    { id: "f1", filename: "shot.png", mediaType: "image/png", size: 2048 },
  ],
});
const answer = message({
  id: "a1",
  content: "It ran out of disk.",
  parts: [
    { type: "step-start" },
    {
      type: "dynamic-tool",
      toolName: "start_deploy",
      toolCallId: "call-denied",
      state: "output-denied",
      input: {},
      approval: { id: "shared", approved: false },
    },
    {
      type: "dynamic-tool",
      toolName: "save_jira_draft",
      toolCallId: "call-draft",
      state: "output-available",
      input: {},
      output: { ok: true, meta: { draftId: "d1", draftKind: "jira" } },
    },
    { type: "step-start" },
    { type: "text", text: "It ran out of disk.", state: "done" },
  ],
  files: [
    { id: "f2", filename: "report.pdf", mediaType: "application/pdf", size: 9 },
  ],
});

let container: HTMLDivElement;
let root: Root | undefined;
let queryClient: ReturnType<typeof createQueryClient>;
/** `METHOD path` of every request, in order. */
let requests: string[];
/** The server's answers by path; anything else stays pending. */
let served: Map<string, () => Response>;

const json =
  (body: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
const GONE = json({ error: "Not found" }, 404);
const serve = (path: string, answerWith: () => Response) =>
  served.set(
    `/api/${path.includes("/") ? path : `assistant/${path}`}`,
    answerWith
  );

function seed({
  enabled = true,
  projects = [{ id: "p1", key: "ACME", name: "Acme" }] as object[],
} = {}) {
  queryClient.setQueryData(getAllowanceQuery().queryKey, {
    enabled,
    usedFraction: 0,
    capReached: false,
    resetsAt: "2026-11-16T17:00:00.000Z",
    readsImages: true,
  } as never);
  queryClient.setQueryData(listProjectsQuery().queryKey, projects as never);
  queryClient.setQueryData(listEnvironmentsQuery().queryKey, [
    { id: ENV, projectId: "p1", name: "UAT", slug: "uat", kind: "dev" },
  ] as never);
}

beforeEach(() => {
  queryClient = createQueryClient();
  queryClient.setQueryData(ME_QUERY_KEY, {
    user: { id: "user-1" },
    orgRole: "member",
    session: { impersonated: false },
    timeZone: "UTC",
  });
  requests = [];
  served = new Map();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        "http://localhost"
      );
      requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
      return served.get(url.pathname)?.() ?? new Promise<Response>(() => {});
    })
  );
  seed();
  queryClient.setQueryData(listConversationsQuery().queryKey, {
    pinned: [],
    recent: [
      {
        id: CHAT,
        title: "My own chat",
        updatedAt: "2026-11-16T01:00:00Z",
        shared: false,
      },
    ],
  } as never);
  serve(
    "list-shared",
    json({
      items: [
        {
          id: SHARE,
          title: "Why did the export stop?",
          owner: "Alex Doe",
          sharedAt: "2026-11-16T03:00:00Z",
        },
        {
          id: OTHER,
          title: "Release notes",
          owner: "Sam Roe",
          sharedAt: "2026-11-15T03:00:00Z",
        },
      ],
    })
  );
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

/** The page at its address, in a shell like the app's (route.tsx, `Page`). */
async function open() {
  const rootRoute = createRootRoute({
    component: () => (
      <>
        <p data-shell />
        <CatchNotFound fallback={() => <p data-not-found />}>
          <Outlet />
        </CatchNotFound>
      </>
    ),
  });
  const locale = createRoute({
    getParentRoute: () => rootRoute,
    path: "$locale",
  });
  const page = createRoute({
    getParentRoute: () => locale,
    path: "assistant",
    component: () => <p data-assistant-page />,
  });
  const shared = createRoute({
    getParentRoute: () => locale,
    path: "assistant/shared/$shareId",
    component: function Shared() {
      const { shareId = "" } = useParams({ strict: false }) as {
        shareId?: string;
      };
      return <SharedChat shareId={shareId} />;
    },
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([locale.addChildren([page, shared])]),
    history: createMemoryHistory({
      initialEntries: [`/en/assistant/shared/${SHARE}`],
    }),
    parseSearch,
    stringifySearch,
  });
  container = document.createElement("div");
  document.body.append(container);
  const mounted = createRoot(container);
  root = mounted;
  await act(async () => {
    mounted.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider
          locale="en"
          messages={enMessages}
          timeZone="UTC"
          now={new Date("2026-11-16T05:00:00Z")}
        >
          <RouterProvider router={router as never} />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await settle();
  return router;
}

const seedCopy = (messages: SharedChatMessage[]) =>
  queryClient.setQueryData(
    getSharedChatQuery(SHARE).queryKey,
    copy(messages) as never
  );
const labels = () =>
  [...document.querySelectorAll("button, a")].map(
    (b) => b.getAttribute("aria-label") ?? b.textContent
  );
const thread = () =>
  document.querySelector<HTMLElement>(`[aria-label="${t.thread}"]`);
const click = async (el: Element | null | undefined) => {
  if (!el) throw new Error("nothing to click");
  await act(async () => (el as HTMLElement).click());
  await settle();
};
const byText = (selector: string, text: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find(
    (el) => el.textContent?.trim() === text
  );
const sharedRow = (title: string) =>
  [...document.querySelectorAll<HTMLElement>("nav li")].find((li) =>
    li.textContent?.includes(title)
  );
const remove = async (title: string) => {
  await click(
    sharedRow(title)?.querySelector(`[aria-label="${t.chatActions}"]`)
  );
  await click(byText('[role="menuitem"]', t.leaveShare));
};
const confirmRemove = () =>
  click(byText('[role="alertdialog"] button', t.leaveShare));

describe("the copy", () => {
  it("is titled, says who shared it and when it was copied, and has no question box", async () => {
    seedCopy([question, answer]);
    await open();
    const h1 = document.querySelectorAll("h1");
    expect([...h1].map((h) => h.textContent)).toEqual([
      "Why did the export stop?",
    ]);
    const line = h1[0]?.nextElementSibling;
    expect(line?.textContent).toBe(
      "Shared by Alex Doe · Copy from 2 hours ago"
    );
    expect(line?.querySelector("bdi")?.textContent).toBe("Alex Doe");
    expect(line?.querySelector("time")?.getAttribute("datetime")).toBe(
      "2026-11-16T03:00:00.000Z"
    );
    expect(document.querySelector("textarea")).toBeNull();
    expect(thread()?.textContent).toContain("It ran out of disk.");
    expect(thread()?.textContent).toContain("2 attachments");
  });

  it("offers no retry, edit, rating, draft or approval, with a denied and a draft call", async () => {
    seedCopy([question, answer]);
    await open();
    const inThread = [...(thread()?.querySelectorAll("button, a") ?? [])].map(
      (b) => b.getAttribute("aria-label") ?? b.textContent
    );
    expect(inThread).toEqual([
      t.copyQuestion,
      "View shot.png",
      `1 step${t.showSteps}`,
      "Download report.pdf",
      t.copyAnswer,
    ]);
    expect(document.querySelector("[data-draft-chip]")).toBeNull();
    expect(labels()).not.toContain(t.openDraft);
  });

  it("reads its files from the share", async () => {
    seedCopy([question, answer]);
    await open();
    expect(thread()?.querySelector("img")?.getAttribute("src")).toBe(
      "/api/assistant/shared-files/f1"
    );
    expect(thread()?.querySelector("a[download]")?.getAttribute("href")).toBe(
      "/api/assistant/shared-files/f2"
    );
    await click(document.querySelector('[aria-label="View shot.png"]'));
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.querySelector("img")?.getAttribute("src")).toBe(
      "/api/assistant/shared-files/f1"
    );
    expect(dialog?.querySelector("a[download]")?.getAttribute("href")).toBe(
      "/api/assistant/shared-files/f1"
    );
  });

  it("says that a failed answer did not finish, a stopped one that it was stopped", async () => {
    seedCopy([
      question,
      message({ id: "a1", status: "failed" }),
      message({ id: "a2", status: "failed", stopped: true }),
    ]);
    await open();
    const answers = [
      ...document.querySelectorAll('[data-message-role="assistant"]'),
    ].map((a) => a.textContent);
    expect(answers).toEqual([
      t.answerUnfinished,
      enMessages.assistantErrors.stopped,
    ]);
  });

  it("names the environment asked about beside another version's source", async () => {
    const source = {
      componentKey: "backend",
      repoFullName: "acme/backend",
      ciConnectionId: null,
      commitSha: "a".repeat(40),
      ref: "main",
      deployed: true,
      deployedAt: "2026-11-15T01:00:00Z",
    };
    seedCopy([
      question,
      message({
        id: "a1",
        content: "Both.",
        sources: [
          source,
          { ...source, version: { kind: "branch", name: "release/a" } },
        ],
      }),
    ]);
    await open();
    await click(byText("button", t.sources));
    expect(thread()?.textContent).toContain("UAT · deployed");
  });
});

describe("a copy that is no longer open", () => {
  it("is replaced by the 404 when a refetch finds it gone, and the shell stays", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    seedCopy([question, answer]);
    serve("get-shared", GONE);
    await open();
    expect(document.querySelector("[data-not-found]")).toBeNull();
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: getSharedChatQuery(SHARE).queryKey,
      });
    });
    await settle();
    expect(document.querySelector("[data-not-found]")).not.toBeNull();
    expect(document.querySelector("[data-shell]")).not.toBeNull();
    expect(document.body.textContent).not.toContain("It ran out of disk.");
  });

  it("stays on screen when a refetch fails for another reason", async () => {
    seedCopy([question, answer]);
    serve("get-shared", json({ error: "No" }, 400));
    await open();
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: getSharedChatQuery(SHARE).queryKey,
      });
    });
    await settle();
    expect(thread()?.textContent).toContain("It ran out of disk.");
  });
});

describe("the chat list beside it", () => {
  beforeEach(() => seedCopy([question, answer]));

  it("marks the open chat and opens the caller's own on the Assistant page", async () => {
    const router = await open();
    const current = [...document.querySelectorAll("nav [aria-current]")];
    expect(current.map((el) => el.textContent)).toEqual([
      "Why did the export stop?",
    ]);
    await click(byText("nav button", "My own chat"));
    expect(router.state.location.href).toBe(`/en/assistant?c=${CHAT}`);
  });

  it("New chat goes to the Assistant page", async () => {
    const router = await open();
    await click(byText("nav button", t.newChat));
    expect(router.state.location.href).toBe("/en/assistant");
  });

  it("opens another shared chat", async () => {
    const router = await open();
    queryClient.setQueryData(getSharedChatQuery(OTHER).queryKey, {
      ...copy([answer]),
      id: OTHER,
      title: "Release notes",
    } as never);
    await click(byText("nav a", "Release notes"));
    expect(router.state.location.href).toBe(`/en/assistant/shared/${OTHER}`);
    expect(document.querySelector("h1")?.textContent).toBe("Release notes");
  });

  it("removing the open chat says access is given up, then goes to the Assistant page", async () => {
    const router = await open();
    await remove("Why did the export stop?");
    expect(
      document.querySelector('[role="alertdialog"]')?.textContent
    ).toContain("You give up your access to “Why did the export stop?”.");
    expect(requests).not.toContain("POST /api/assistant/leave-share");
    serve("leave-share", json({ id: SHARE }));
    serve("list-shared", json({ items: [] }));
    serve("get-shared", GONE);
    await confirmRemove();
    expect(requests).toContain("POST /api/assistant/leave-share");
    expect(router.state.location.href).toBe("/en/assistant");
    expect(document.querySelector("[data-not-found]")).toBeNull();
    // Opened again, it is asked for again.
    expect(
      queryClient.getQueryState(getSharedChatQuery(SHARE).queryKey)
        ?.isInvalidated ?? true
    ).toBe(true);
  });

  it("removing another chat drops its row and keeps the open one", async () => {
    const router = await open();
    await remove("Release notes");
    serve("leave-share", json({ id: OTHER }));
    serve(
      "list-shared",
      json({
        items: [
          {
            id: SHARE,
            title: "Why did the export stop?",
            owner: "Alex Doe",
            sharedAt: "2026-11-16T03:00:00Z",
          },
        ],
      })
    );
    await confirmRemove();
    expect(sharedRow("Release notes")).toBeUndefined();
    expect(sharedRow("Why did the export stop?")).toBeDefined();
    expect(router.state.location.href).toBe(`/en/assistant/shared/${SHARE}`);
  });

  it("reads the list again when it goes to a shared chat that is not in it", async () => {
    const router = await open();
    const reads = () =>
      requests.filter((r) => r === "GET /api/assistant/list-shared").length;
    const go = async (id: string) => {
      queryClient.setQueryData(getSharedChatQuery(id).queryKey, {
        ...copy([answer]),
        id,
        title: "Fresh",
      } as never);
      await act(async () => {
        await router.navigate({ href: `/en/assistant/shared/${id}` });
      });
      await settle();
    };
    expect(reads()).toBe(1);
    await go(OTHER);
    expect(reads()).toBe(1);
    serve(
      "list-shared",
      json({
        items: [
          {
            id: CHAT,
            title: "Just shared",
            owner: "Sam Roe",
            sharedAt: "2026-11-16T04:00:00Z",
          },
        ],
      })
    );
    await go(CHAT);
    expect(reads()).toBe(2);
    expect(sharedRow("Just shared")).toBeDefined();
  });

  it("a removal of what was taken back meanwhile shows the open page's 404", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await open();
    serve("leave-share", GONE);
    serve("get-shared", GONE);
    serve("list-shared", json({ items: [] }));
    await remove("Why did the export stop?");
    await confirmRemove();
    expect(document.querySelector("[data-not-found]")).not.toBeNull();
  });

  it("deleting the caller's own chat shows its open copy as gone", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await open();
    serve("delete-conversation", json({ id: CHAT }));
    serve("get-shared", GONE);
    await click(
      sharedRow("My own chat")?.querySelector(`[aria-label="${t.chatActions}"]`)
    );
    await click(byText('[role="menuitem"]', t.deleteChat));
    await click(byText('[role="alertdialog"] button', t.deleteChat));
    expect(requests).toContain("POST /api/assistant/delete-conversation");
    expect(document.querySelector("[data-not-found]")).not.toBeNull();
  });

  it("a refused removal keeps the chat open", async () => {
    const router = await open();
    serve("leave-share", json({ error: "No" }, 500));
    await remove("Why did the export stop?");
    await confirmRemove();
    expect(router.state.location.href).toBe(`/en/assistant/shared/${SHARE}`);
    expect(sharedRow("Why did the export stop?")).toBeDefined();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      enMessages.common.errorGeneric
    );
  });
});

describe("where the assistant is not available", () => {
  it.each([
    ["it is switched off", { enabled: false }, t.notEnabledTitle],
    ["no project is visible", { projects: [] }, t.noProjectsTitle],
  ])("says so when %s, as /assistant does", async (_, state, title) => {
    seed(state);
    await open();
    expect(document.body.textContent).toContain(title);
    expect(document.querySelector("nav")).toBeNull();
    expect(requests).not.toContain("GET /api/assistant/get-shared");
  });
});

describe("the route's loader", () => {
  const load = () =>
    (
      SharedRoute.options.loader as unknown as (context: {
        params: { shareId: string };
        context: { queryClient: typeof queryClient };
      }) => Promise<void>
    )({ params: { shareId: SHARE }, context: { queryClient } });

  it("answers a share that is not open to the caller with the 404", async () => {
    serve("get-shared", GONE);
    const error = await load().catch((e) => e);
    expect(isNotFound(error)).toBe(true);
  });

  const PROJECTS = "project-catalog/list-projects";

  it("asks for no share while the assistant is off", async () => {
    seed({ enabled: false });
    serve("allowance", json({ enabled: false }));
    serve(PROJECTS, json([{ id: "p1" }]));
    await load();
    expect(requests).not.toContain("GET /api/assistant/get-shared");
  });

  it.each([
    ["switched off", { enabled: false }],
    ["without a project", { projects: [] }],
  ])(
    "asks for the share when the assistant only was %s at the last read",
    async (_, state) => {
      seed(state);
      serve("allowance", json({ enabled: true }));
      serve(PROJECTS, json([{ id: "p1" }]));
      serve("get-shared", GONE);
      const error = await load().catch((e) => e);
      expect(isNotFound(error)).toBe(true);
    }
  );

  it.each([
    ["the assistant is off", 503, "assistant.not_configured", false, 1],
    ["no project is visible", 403, undefined, true, 0],
  ])(
    "does not fail when, since they were read, %s",
    async (_, status, code, enabled, projects) => {
      serve("get-shared", json({ error: "Refused", code }, status));
      serve("allowance", json({ enabled }));
      serve(
        "project-catalog/list-projects",
        json(Array.from({ length: projects }, () => ({ id: "p1" })))
      );
      await load();
      expect(
        queryClient.getQueryData(getAllowanceQuery().queryKey)?.enabled
      ).toBe(enabled);
      expect(
        queryClient.getQueryData(listProjectsQuery().queryKey)
      ).toHaveLength(projects);
    }
  );

  it("fails on any other error", async () => {
    serve("get-shared", json({ error: "No" }, 400));
    await expect(load()).rejects.toThrow("No");
  });
});
