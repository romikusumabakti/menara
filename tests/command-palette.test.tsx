// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

const push = vi.hoisted(() => vi.fn());
const nav = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => nav.pathname,
}));
vi.mock("@/components/theme-provider", () => ({
  useTheme: () => ({ setTheme: vi.fn() }),
}));
vi.mock("@/components/accent-provider", () => ({
  useAccent: () => ({ setAccent: vi.fn() }),
}));
vi.mock("@/components/motif-provider", () => ({
  useMotif: () => ({ setPreference: vi.fn() }),
}));
vi.mock("@/lib/auth-client", () => ({ authClient: { signOut: vi.fn() } }));
vi.mock("@/web/api/session", () => ({ resetSession: vi.fn() }));
const openPanel = vi.hoisted(() => vi.fn());
vi.mock("@/web/components/assistant/assistant-panel-provider", () => ({
  useAssistantPanel: () => ({ openPanel }),
}));
// The caller's chats (own only: the list endpoint is per user).
const chats = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@/web/api/assistant", () => ({
  listConversationsQuery: () => ({
    queryKey: ["assistant", "listConversations"],
    queryFn: chats.fetch,
  }),
}));

// The caller's favorites (none unless a test sets some).
const favorites = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("@/web/api/environments", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  favoriteEnvironmentsQuery: () => ({
    queryKey: ["environments", "favorites"],
    queryFn: async () => favorites.list,
  }),
}));

// The conversations of the team chat (none unless a test sets some).
const channels = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("@/web/api/chat", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  chatConversationsQuery: () => ({
    queryKey: ["chat", "listConversations"],
    queryFn: async () => channels.list,
  }),
}));

import { CommandPalette } from "@/components/command-palette";
import type { OrgRole, ProjectRole } from "@/lib/permissions";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT = "0197f3a0-1b2c-7def-8000-0123456789f1";
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function openPalette(
  orgRole: OrgRole,
  projectRole: ProjectRole,
  assistantEnabled = false
) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages}>
          <CommandPalette
            environments={[]}
            projects={[{ id: PROJECT, key: "KMEM", name: "KMEM" }]}
            orgRole={orgRole}
            projectRoles={{ [PROJECT]: projectRole }}
            assistantEnabled={assistantEnabled}
          />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>(
        `button[aria-label="${messages.commandPalette.triggerLabel}"]`
      )
      ?.click()
  );
}

/** The palette items' labels. */
const labels = () =>
  [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].map(
    (el) => el.textContent ?? ""
  );

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  push.mockClear();
  chats.fetch.mockReset();
  favorites.list = [];
  channels.list = [];
  nav.pathname = "/";
});

const chat = (id: string, title: string) => ({
  id,
  title,
  updatedAt: "2026-11-16T01:00:00Z",
  pinnedAt: null,
  lastContextLabel: null,
  lastContextDeleted: false,
});

describe("command palette chats", () => {
  const chatItems = () =>
    [...document.querySelectorAll<HTMLElement>("[cmdk-group]")]
      .find(
        (g) =>
          g.querySelector("[cmdk-group-heading]")?.textContent ===
          messages.commandPalette.chats
      )
      ?.querySelectorAll<HTMLElement>("[cmdk-item]");
  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

  it("lists starred environments under Favorites and opens one", async () => {
    favorites.list = [
      {
        environmentId: "e1",
        name: "ACME Dev",
        slug: "dev",
        projectKey: "ACME",
        projectName: "ACME",
        kind: "dev",
        favoritedAt: "2026-12-01T10:00:00.000Z",
      },
    ];
    await openPalette("engineer", "engineer");
    await settle();
    const group = [
      ...document.querySelectorAll<HTMLElement>("[cmdk-group]"),
    ].find(
      (g) =>
        g.querySelector("[cmdk-group-heading]")?.textContent ===
        messages.commandPalette.favorites
    );
    const items = group?.querySelectorAll<HTMLElement>("[cmdk-item]");
    expect([...(items ?? [])].map((el) => el.textContent)).toEqual([
      "ACME DevACMEDev",
    ]);
    await act(async () => items?.[0]?.click());
    expect(push).toHaveBeenCalledWith("/ACME/dev");
  });

  it("has no Favorites group while nothing is starred", async () => {
    await openPalette("engineer", "engineer");
    await settle();
    expect(document.body.textContent).not.toContain(
      messages.commandPalette.favorites
    );
  });

  it("lists the caller's chats by title, pinned first, and opens one", async () => {
    chats.fetch.mockResolvedValue({
      pinned: [chat("c2", "Deploy checklist")],
      recent: [chat("c1", "Login flow")],
    });
    await openPalette("engineer", "engineer", true);
    await settle();
    expect([...(chatItems() ?? [])].map((el) => el.textContent)).toEqual([
      "Deploy checklist",
      "Login flow",
    ]);
    await act(async () => chatItems()?.[1]?.click());
    expect(push).toHaveBeenCalledWith("/assistant?c=c1");
  });

  it("shows a few recent chats until a search, then every match by title", async () => {
    chats.fetch.mockResolvedValue({
      pinned: [],
      recent: Array.from({ length: 12 }, (_, i) => chat(`c${i}`, `Chat ${i}`)),
    });
    await openPalette("engineer", "engineer", true);
    await settle();
    expect(chatItems()?.length).toBe(5);
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]");
    if (!input) throw new Error("no input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set?.call(input, "Chat 11");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    const visible = [...(chatItems() ?? [])].map((el) => el.textContent);
    expect(visible).toContain("Chat 11");
  });

  const type = async (value: string) => {
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]");
    if (!input) throw new Error("no input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
  };

  it("matches chats by title only, never by their id or the word chat", async () => {
    chats.fetch.mockResolvedValue({
      pinned: [],
      recent: [
        chat("0197f3a0-1b2c-7def-8000-0123456789c1", "Deploy checklist"),
        chat("0197f3a0-1b2c-7def-8000-0123456789c2", "Login flow"),
      ],
    });
    await openPalette("engineer", "engineer", true);
    await settle();
    await type("0197f3a0");
    expect(chatItems()?.length ?? 0).toBe(0);
    await type("chat");
    expect(chatItems()?.length ?? 0).toBe(0);
    await type("login");
    expect([...(chatItems() ?? [])].map((el) => el.textContent)).toEqual([
      "Login flow",
    ]);
  });

  it("finds every channel by name or key, unread ones first, and opens it", async () => {
    const channel = (n: number, unread = false) => ({
      id: `c${n}`,
      kind: "project",
      project: { id: `p${n}`, key: `KEY${n}`, name: `Portal ${n}` },
      muted: false,
      unread,
      count: 0,
    });
    channels.list = Array.from({ length: 8 }, (_, n) => channel(n, n === 7));
    const items = () =>
      [
        ...document.querySelectorAll<HTMLElement>(
          `[cmdk-item][data-value^="channel:"]`
        ),
      ].map((el) => el.textContent);
    await openPalette("engineer", "engineer");
    await settle();
    expect(items()).toHaveLength(5);
    expect(items()[0]).toBe("Portal 7KEY7");
    await type("key6");
    expect(items()).toEqual(["Portal 6KEY6"]);
    await act(async () =>
      document
        .querySelector<HTMLElement>('[cmdk-item][data-value^="channel:"]')
        ?.click()
    );
    expect(push).toHaveBeenCalledWith("/chat?c=c6");
  });

  it("opens the search of the chat with what was typed, after all else", async () => {
    await openPalette("staff", "engineer");
    await settle();
    const entry = () =>
      document.querySelector<HTMLElement>(
        '[cmdk-item][data-value^="search-chat"]'
      );
    expect(entry()).toBeNull();
    await type("theme");
    expect(labels().length).toBeGreaterThan(1);
    expect(labels().at(-1)).toBe('Search messages for "theme"');
    expect(
      document.querySelector('[cmdk-item][aria-selected="true"]')
    ).not.toBe(entry());
    await type(" zq & 部 ");
    expect(labels()).toEqual(['Search messages for "zq & 部"']);
    await act(async () => entry()?.click());
    expect(push).toHaveBeenCalledWith("/chat?q=zq+%26+%E9%83%A8");
  });

  it.each([
    ["beside what is open in the chat", true, "/chat?c=c1&t=t1&m=m1&q=deploy"],
    // One at a time: the results, not what is open over them.
    ["in place of it where only one fits", false, "/chat?q=deploy"],
  ])("searches the messages %s", async (_, isBeside, href) => {
    nav.pathname = "/chat";
    window.history.replaceState(
      null,
      "",
      "/en/chat?c=c1&t=t1&m=m1&q=old&in=c2"
    );
    const sidebar = document.createElement("div");
    sidebar.dataset.slot = "chat-search";
    sidebar.checkVisibility = () => isBeside;
    document.body.append(sidebar);
    try {
      await openPalette("staff", "engineer");
      await settle();
      await type("deploy");
      await act(async () =>
        document
          .querySelector<HTMLElement>('[cmdk-item][data-value^="search-chat"]')
          ?.click()
      );
      expect(push).toHaveBeenCalledWith(href);
    } finally {
      sidebar.remove();
      window.history.replaceState(null, "", "/");
    }
  });

  it("finds a direct conversation by the names of its people", async () => {
    const person = (name: string) => ({ id: name, name });
    channels.list = [
      {
        id: "d1",
        kind: "direct",
        project: null,
        people: [person("Dana Roe"), person("Eli Poe")],
        deletedCount: 1,
        unread: false,
        count: 0,
      },
    ];
    await openPalette("staff", "engineer");
    await settle();
    await type("eli");
    const item = document.querySelector<HTMLElement>(
      '[cmdk-item][data-value="channel:d1"]'
    );
    expect(item?.textContent).toBe("Dana Roe, Eli Poe, Deleted user");
    await act(async () => item?.click());
    expect(push).toHaveBeenCalledWith("/chat?c=d1");
  });

  it("Ctrl+K closes it and forgets the search, like every other close", async () => {
    chats.fetch.mockResolvedValue({ pinned: [], recent: [] });
    await openPalette("engineer", "engineer", true);
    await type("deploy");
    const toggle = () =>
      act(async () => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "k",
            ctrlKey: true,
            bubbles: true,
          })
        );
      });
    await toggle();
    await settle();
    expect(document.querySelector("[cmdk-input]")).toBeNull();
    await toggle();
    await settle();
    expect(
      document.querySelector<HTMLInputElement>("[cmdk-input]")?.value
    ).toBe("");
  });

  it("loads no chats while the assistant is off", async () => {
    await openPalette("engineer", "engineer", false);
    await settle();
    expect(chats.fetch).not.toHaveBeenCalled();
    expect(chatItems()).toBeUndefined();
  });
});

describe("command palette pages", () => {
  it("lists every gated page to an admin", async () => {
    // Admins are engineer on every project.
    await openPalette("admin", "engineer");
    expect(labels()).toEqual(
      expect.arrayContaining([
        messages.nav.serviceCatalog,
        messages.nav.ci,
        messages.nav.cloudflare,
        messages.header.createEnvironment,
      ])
    );
  });

  it("opens each gated page at its path", async () => {
    await openPalette("admin", "engineer");
    // Choosing an item closes the palette, so each pick (re)opens it.
    const open = async (label: string) => {
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(
            `button[aria-label="${messages.commandPalette.triggerLabel}"]`
          )
          ?.click()
      );
      const el = [
        ...document.querySelectorAll<HTMLElement>("[cmdk-item]"),
      ].find((item) => item.textContent === label);
      await act(async () => el?.click());
    };
    await open(messages.nav.serviceCatalog);
    await open(messages.nav.ci);
    await open(messages.nav.cloudflare);
    expect(push.mock.calls.map(([path]) => path)).toEqual([
      "/admin/services",
      "/admin/ci",
      "/admin/cloudflare",
    ]);
  });

  it("offers no Admin › Storage entry, even to an admin", async () => {
    await openPalette("admin", "engineer");
    expect(labels()).not.toContain(messages.nav.storage);
  });

  it("lists Servers, and no Storage page, to an engineer", async () => {
    await openPalette("engineer", "engineer");
    expect(labels()).toContain(messages.userMenu.servers);
    expect(labels()).not.toContain(messages.nav.storage);
  });

  it("hides Servers from a QA member", async () => {
    await openPalette("qa", "qa");
    expect(labels()).not.toContain(messages.userMenu.servers);
  });

  it("hides Repositories, CI and Cloudflare from a QA member", async () => {
    await openPalette("qa", "qa");
    const shown = labels();
    for (const label of [
      messages.nav.serviceCatalog,
      messages.nav.ci,
      messages.nav.cloudflare,
      messages.nav.storage,
      messages.header.createEnvironment,
    ]) {
      expect(shown).not.toContain(label);
    }
  });
});

describe("command palette Variables entry", () => {
  it("offers Variables inside an environment to an engineer", async () => {
    nav.pathname = "/KMEM/dev-1/deploys";
    await openPalette("engineer", "engineer");
    const el = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find(
      (item) => item.textContent === messages.nav.variables
    );
    await act(async () => el?.click());
    expect(push).toHaveBeenCalledWith("/KMEM/dev-1/settings?tab=variables");
  });

  it("hides Variables from QA inside an environment", async () => {
    nav.pathname = "/KMEM/dev-1/deploys";
    await openPalette("qa", "qa");
    expect(labels()).not.toContain(messages.nav.variables);
  });

  it("hides Variables outside an environment", async () => {
    await openPalette("engineer", "engineer");
    expect(labels()).not.toContain(messages.nav.variables);
  });
});

describe("command palette Ask the assistant entry", () => {
  const askItem = () =>
    [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((item) =>
      item.textContent?.startsWith(messages.commandPalette.askAssistant)
    );

  it("opens the assistant beside the page once it is enabled", async () => {
    await openPalette("qa", "qa", true);
    // The same label format as the Ctrl K hint.
    expect(askItem()?.textContent).toBe(
      `${messages.commandPalette.askAssistant}Ctrl J`
    );
    push.mockClear();
    await act(async () => askItem()?.click());
    expect(openPanel).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  it("is hidden while the assistant is off", async () => {
    await openPalette("engineer", "engineer");
    expect(askItem()).toBeUndefined();
  });
});

describe("command palette for staff", () => {
  it("offers Home and Knowledge but no project, issue or people entry", async () => {
    await openPalette("staff", "viewer", true);
    const items = labels();
    expect(items).toContain(messages.nav.home);
    expect(items).toContain(messages.nav.knowledge);
    for (const hidden of [
      messages.nav.projects,
      messages.nav.allIssues,
      messages.nav.people,
      messages.commandPalette.askAssistant,
    ]) {
      expect(items.some((l) => l.startsWith(hidden))).toBe(false);
    }
  });

  it("keeps them for a BA (control)", async () => {
    await openPalette("ba", "qa", true);
    const items = labels();
    for (const shown of [
      messages.nav.projects,
      messages.nav.allIssues,
      messages.nav.people,
    ]) {
      expect(items.some((l) => l.startsWith(shown))).toBe(true);
    }
  });
});

describe("command palette issue keys", () => {
  const type = async (value: string) => {
    const input = document.querySelector<HTMLInputElement>("[cmdk-input]");
    if (!input) throw new Error("no input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const openItem = () =>
    [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((item) =>
      item.textContent?.startsWith("Open ")
    );

  it("offers Open <KEY> for a typed key", async () => {
    await openPalette("engineer", "engineer");
    await type(" beta-7 ");
    expect(openItem()?.textContent).toBe("Open BETA-7");
    await act(async () => openItem()?.click());
    expect(push).toHaveBeenCalledWith("/issues/key/BETA-7");
  });

  it("offers nothing extra for plain text", async () => {
    await openPalette("engineer", "engineer");
    await type("deploy");
    expect(openItem()).toBeUndefined();
  });
});
