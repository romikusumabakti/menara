// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import enMessages from "../messages/en.json";

const messages = applyBranding(enMessages, {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
});

// The sidebar's own logic (which rows, for which role), not the shadcn
// sidebar primitives: those are stubbed to plain elements.

const nav = vi.hoisted(() => ({ pathname: "/" }));

// Its scroll position needs layout: e2e/sidebar.spec.ts.
const router = vi.hoisted(() => ({ subscribe: () => () => {} }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => router,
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
vi.mock("@/components/active-runs-provider", () => ({
  useActiveRunCount: () => 0,
  useActiveRuns: () => [],
}));
vi.mock("@/components/motif-provider", () => ({
  useMotif: () => ({ motif: null }),
}));
vi.mock("@/components/brand-mark", () => ({ BrandLogo: () => null }));
vi.mock("@/components/user-menu", () => ({ UserMenu: () => null }));
vi.mock("@/components/ui/sidebar", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  );
  return {
    Sidebar: Pass,
    SidebarContent: Pass,
    SidebarFooter: Pass,
    SidebarGroup: Pass,
    SidebarGroupContent: Pass,
    SidebarGroupLabel: ({ children }: { children?: React.ReactNode }) => (
      <h2>{children}</h2>
    ),
    SidebarHeader: Pass,
    SidebarMenu: ({ children }: { children?: React.ReactNode }) => (
      <ul>{children}</ul>
    ),
    SidebarMenuBadge: ({ children }: { children?: React.ReactNode }) => (
      <span>{children}</span>
    ),
    SidebarMenuItem: ({ children }: { children?: React.ReactNode }) => (
      <li>{children}</li>
    ),
    SidebarMenuAction: ({
      children,
      onClick,
      "aria-label": label,
    }: {
      children?: React.ReactNode;
      onClick?: () => void;
      "aria-label"?: string;
    }) => (
      <button type="button" aria-label={label} onClick={onClick}>
        {children}
      </button>
    ),
    SidebarMenuButton: ({
      render,
      children,
      isActive,
    }: {
      render: React.ReactElement;
      children?: React.ReactNode;
      isActive?: boolean;
    }) =>
      React.cloneElement(
        render,
        { "data-active": isActive ? "true" : undefined } as object,
        children
      ),
  };
});

import { AppSidebar } from "@/components/app-sidebar";
import type { ChatConversationSummary } from "@/lib/chat/types";
import { ORG_ROLES, type OrgRole } from "@/lib/permissions";

import { favorite, WithFavorites } from "./support/favorites-client";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function renderSidebar(
  orgRole: OrgRole,
  pathname: string,
  scope: {
    environments?: unknown[];
    projects?: unknown[];
    projectRoles?: Record<string, string>;
    assistantEnabled?: boolean;
    favorites?: ReturnType<typeof favorite>[];
    issueCounts?: { total: number; byProject: Record<string, number> };
    conversations?: ChatConversationSummary[];
  } = {}
) {
  nav.pathname = pathname;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages}>
        <WithFavorites
          favorites={scope.favorites}
          conversations={scope.conversations}
        >
          <AppSidebar
            environments={(scope.environments ?? []) as never}
            projects={(scope.projects ?? []) as never}
            orgRole={orgRole}
            projectRoles={(scope.projectRoles ?? {}) as never}
            issueCounts={
              (scope.issueCounts ?? { total: 0, byProject: {} }) as never
            }
            user={
              {
                id: "u",
                name: "U",
                email: "u@example.com",
                image: null,
              } as never
            }
            assistantEnabled={scope.assistantEnabled}
          />
        </WithFavorites>
      </IntlProvider>
    );
  });
}

const hrefs = () =>
  [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));

/** A sidebar group's rows, in order (the list under its label). */
function groupRows(heading: string): string[] {
  const label = [...container.querySelectorAll("h2")].find(
    (h) => h.textContent === heading
  );
  const list = label?.parentElement?.querySelector("ul");
  return [...(list?.querySelectorAll("a") ?? [])].map(
    (a) => a.textContent ?? ""
  );
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("app sidebar", () => {
  it("shows a Favorites group with the starred environments", async () => {
    await renderSidebar("engineer", "/", {
      favorites: [favorite("e1", { name: "ACME Dev" })],
    });
    expect(groupRows(messages.nav.favorites)).toEqual(["ACME DevACME"]);
    expect(hrefs()).toContain("/ACME/dev");
  });

  it("hides the Favorites group when nothing is starred", async () => {
    await renderSidebar("engineer", "/");
    const headings = [
      ...container.querySelectorAll("h2, [data-slot=sidebar-group-label]"),
    ].map((h) => h.textContent);
    expect(headings).not.toContain(messages.nav.favorites);
  });

  it.each(ORG_ROLES)("has no Apps entry for %s", async (role) => {
    await renderSidebar(role, "/");
    expect(hrefs().some((h) => h === "/apps" || h?.startsWith("/apps/"))).toBe(
      false
    );
  });

  it("admin group: Users, Activity, Repositories, Instance, then Integrations: Jira, CI, Cloudflare, Proxmox, Assistant; no Tunnels", async () => {
    await renderSidebar("admin", "/admin/activity");
    expect(groupRows(messages.nav.admin)).toEqual([
      messages.nav.users,
      messages.nav.activity,
      messages.nav.serviceCatalog,
      messages.nav.instance,
    ]);
    expect(groupRows(messages.nav.integrations)).toEqual([
      messages.nav.jira,
      messages.nav.ci,
      messages.nav.cloudflare,
      messages.nav.proxmox,
      messages.nav.assistant,
    ]);
    const headings = [...container.querySelectorAll("h2")].map(
      (h) => h.textContent
    );
    expect(headings.indexOf(messages.nav.integrations)).toBe(
      headings.indexOf(messages.nav.admin) + 1
    );
    expect(hrefs()).toContain("/admin/services");
    expect(hrefs()).toContain("/admin/instance");
    expect(hrefs().some((h) => h?.startsWith("/admin/tunnels"))).toBe(false);
  });

  it("keeps Servers in the main navigation and has no global Storage entry", async () => {
    await renderSidebar("admin", "/admin/activity");
    expect(hrefs()).toContain("/servers");
    expect(hrefs()).not.toContain("/storage");
  });

  it("shows Servers to an engineer, without a global Storage entry", async () => {
    await renderSidebar("engineer", "/", { projectRoles: { p1: "engineer" } });
    expect(hrefs()).toContain("/servers");
    expect(hrefs()).not.toContain("/storage");
  });

  it("hides Servers from a QA", async () => {
    await renderSidebar("qa", "/", { projectRoles: { p1: "qa" } });
    expect(hrefs()).not.toContain("/servers");
  });

  it("shows Proxmox to an admin and hides it from a QA", async () => {
    await renderSidebar("admin", "/admin/activity");
    expect(hrefs()).toContain("/admin/proxmox");
    act(() => root.unmount());
    container.remove();
    await renderSidebar("qa", "/", { projectRoles: { p1: "qa" } });
    expect(hrefs()).not.toContain("/admin/proxmox");
  });

  it("has no Admin › Storage item for anyone", async () => {
    await renderSidebar("admin", "/admin/activity");
    expect(hrefs()).not.toContain("/admin/storage");
  });

  it("shows an observer only the admin rows its role allows", async () => {
    await renderSidebar("observer", "/admin/activity");
    expect(groupRows(messages.nav.admin)).toEqual([
      messages.nav.users,
      messages.nav.activity,
    ]);
    // No integration it may open, so no empty Integrations label.
    expect(
      [...container.querySelectorAll("h2")].some(
        (h) => h.textContent === messages.nav.integrations
      )
    ).toBe(false);
  });
});

describe("staff sidebar", () => {
  it("shows Home, Chat and Knowledge only", async () => {
    await renderSidebar("staff", "/", { assistantEnabled: true });
    // "/" twice: the logo and Home.
    expect(hrefs()).toEqual(["/", "/", "/chat", "/knowledge"]);
  });

  it("still shows the other roles Projects, Issues and People", async () => {
    await renderSidebar("ba", "/", { projectRoles: { p1: "qa" } });
    expect(hrefs()).toEqual(
      expect.arrayContaining(["/projects", "/issues", "/people", "/knowledge"])
    );
  });
});

describe("project group", () => {
  // Releases exist only for legacy jar/static components (spec 2026-11-11
  // decision 7): a container-only project gets no Releases entry.
  const env = (projectReleasable: boolean) => ({
    id: "e1",
    projectId: "p1",
    key: "HMEM",
    slug: "dev",
    name: "Dev",
    kind: "dev",
    hasMailpit: false,
    hasStorage: true,
    serviceRoles: [],
    projectReleasable,
  });
  const projects = [{ id: "p1", key: "HMEM", name: "Heron Membership" }];
  const scope = (releasable: boolean) => ({
    environments: [env(releasable)],
    projects,
    projectRoles: { p1: "engineer" },
  });
  const linkByHref = (href: string) =>
    [...container.querySelectorAll("a")].find(
      (a) => a.getAttribute("href") === href
    );

  it("project Issues badge counts the caller's open issues in that project", async () => {
    await renderSidebar("engineer", "/HMEM/issues", {
      ...scope(true),
      issueCounts: { total: 9, byProject: { p1: 3 } },
    });
    const row = linkByHref("/HMEM/issues")?.closest("li");
    expect(row?.textContent).toContain("3");
    expect(row?.innerHTML).toContain("3 open issues assigned to you");
  });

  it("shows on a project page with every project item", async () => {
    await renderSidebar("engineer", "/HMEM/issues", scope(true));
    expect(groupRows("Heron Membership")).toEqual([
      "Environments",
      "Issues",
      "Releases",
      "Settings",
    ]);
  });

  it("shows above the environment group inside an environment", async () => {
    await renderSidebar("engineer", "/HMEM/dev/deploys", scope(true));
    const headings = [...container.querySelectorAll("h2")].map(
      (h) => h.textContent
    );
    expect(headings.indexOf("Heron Membership")).toBeGreaterThanOrEqual(0);
    expect(headings.indexOf("Heron Membership")).toBeLessThan(
      headings.indexOf("Dev")
    );
  });

  it("gives the environment group a Storage entry to a role with variable read", async () => {
    await renderSidebar("engineer", "/HMEM/dev/deploys", scope(true));
    expect(groupRows("Dev")).toContain(messages.nav.storage);
    expect(hrefs()).toContain("/HMEM/dev/storage");
  });

  it("hides Storage while the environment has none configured", async () => {
    await renderSidebar("engineer", "/HMEM/dev/deploys", {
      ...scope(true),
      environments: [{ ...env(true), hasStorage: false }],
    });
    expect(groupRows("Dev")).not.toContain(messages.nav.storage);
    expect(hrefs()).not.toContain("/HMEM/dev/storage");
  });

  it.each(["qa", "ba"] as const)(
    "hides Storage from %s even when configured (no variable read)",
    async (role) => {
      await renderSidebar(role, "/HMEM/dev/deploys", {
        ...scope(true),
        projectRoles: { p1: "qa" },
      });
      expect(groupRows("Dev")).not.toContain(messages.nav.storage);
      expect(hrefs()).not.toContain("/HMEM/dev/storage");
    }
  );

  it("marks Storage active on its sub-pages", async () => {
    await renderSidebar("engineer", "/HMEM/dev/storage/files", scope(true));
    expect(linkByHref("/HMEM/dev/storage")?.getAttribute("data-active")).toBe(
      "true"
    );
  });

  it("the environment group has no Services entry", async () => {
    await renderSidebar("engineer", "/HMEM/dev/deploys", scope(true));
    expect(groupRows("Dev")).not.toContain("Services");
    expect(hrefs().filter((h) => h?.endsWith("/services"))).toEqual([]);
  });

  it("keeps Releases and Issues out of the environment group", async () => {
    await renderSidebar("engineer", "/HMEM/dev/deploys", scope(true));
    expect(groupRows("Dev")).not.toContain("Releases");
    expect(groupRows("Dev")).not.toContain("Issues");
  });

  it("the environment group has no Variables entry", async () => {
    await renderSidebar("engineer", "/HMEM/dev/deploys", scope(true));
    expect(groupRows("Dev")).not.toContain("Variables");
    expect(hrefs().some((h) => h?.endsWith("/variables"))).toBe(false);
  });

  it("has no Releases entry for a container-only project", async () => {
    await renderSidebar("engineer", "/HMEM/dev/deploys", scope(false));
    expect(groupRows("Heron Membership")).not.toContain("Releases");
    expect(hrefs()).not.toContain("/HMEM/releases");
  });

  it("renders for a project without environments", async () => {
    await renderSidebar("engineer", "/HMEM", {
      environments: [],
      projects,
      projectRoles: { p1: "engineer" },
    });
    expect(groupRows("Heron Membership")).toContain("Environments");
    expect(groupRows("Heron Membership")).not.toContain("Releases");
  });

  it("has no Overview entry", async () => {
    await renderSidebar("engineer", "/HMEM/issues", scope(true));
    expect(groupRows("Heron Membership")).not.toContain("Overview");
  });

  it("renders no group for an unknown project key", async () => {
    await renderSidebar("engineer", "/NOPE/issues", scope(true));
    expect(groupRows("Heron Membership")).toEqual([]);
  });

  it("marks Issues active on an issue page, not Environments", async () => {
    await renderSidebar("engineer", "/HMEM/issues/42", scope(true));
    expect(linkByHref("/HMEM/issues")?.getAttribute("data-active")).toBe(
      "true"
    );
    expect(linkByHref("/HMEM")?.getAttribute("data-active")).toBeNull();
  });

  it("does not mark Issues active on an environment slugged issues-old", async () => {
    await renderSidebar("engineer", "/HMEM/issues-old/deploys", {
      ...scope(true),
      environments: [{ ...env(true), slug: "issues-old" }],
    });
    expect(linkByHref("/HMEM/issues")?.getAttribute("data-active")).toBeNull();
  });

  it("marks Environments active on the project page", async () => {
    await renderSidebar("engineer", "/HMEM", scope(true));
    expect(linkByHref("/HMEM")?.getAttribute("data-active")).toBe("true");
  });

  it("keeps Assistant out of the project and environment groups", async () => {
    await renderSidebar("engineer", "/HMEM/dev/deploys", {
      ...scope(true),
      assistantEnabled: true,
    });
    expect(groupRows("Heron Membership")).toEqual([
      "Environments",
      "Issues",
      "Releases",
      "Settings",
    ]);
    expect(groupRows("Dev")).not.toContain("Assistant");
    expect(hrefs()).not.toContain("/HMEM/assistant");
    expect(hrefs()).not.toContain("/HMEM/dev/assistant");
  });
});

describe("top-level Assistant entry", () => {
  const projects = [{ id: "p1", key: "HMEM", name: "Heron Membership" }];
  const linkByHref = (href: string) =>
    [...container.querySelectorAll("a")].find(
      (a) => a.getAttribute("href") === href
    );

  it("follows Issues and Chat in the main navigation once enabled", async () => {
    await renderSidebar("qa", "/", {
      projects,
      projectRoles: { p1: "qa" },
      assistantEnabled: true,
    });
    const main = hrefs();
    expect(main.indexOf("/assistant")).toBe(main.indexOf("/chat") + 1);
  });

  it("is hidden while the assistant is off", async () => {
    await renderSidebar("engineer", "/", {
      projects,
      projectRoles: { p1: "engineer" },
    });
    expect(hrefs()).not.toContain("/assistant");
  });

  it("is hidden from a user who sees no project", async () => {
    await renderSidebar("engineer", "/", { assistantEnabled: true });
    expect(hrefs()).not.toContain("/assistant");
  });

  it("is active on the assistant page", async () => {
    await renderSidebar("engineer", "/assistant", {
      projects,
      projectRoles: { p1: "engineer" },
      assistantEnabled: true,
    });
    expect(linkByHref("/assistant")?.getAttribute("data-active")).toBe("true");
  });
});

describe("chat entries", () => {
  const conversation = (
    over: Partial<ChatConversationSummary> = {}
  ): ChatConversationSummary => ({
    id: "general",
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
  const acme = { id: "p1", key: "ACME", name: "ACME" };
  const channel = (over: Partial<ChatConversationSummary> = {}) =>
    conversation({ id: "c1", kind: "project", project: acme, ...over });
  const mark = (href: string) => {
    const row = container.querySelector(`a[href="${href}"]`)?.closest("li");
    return {
      text: [...(row?.children ?? [])]
        .slice(1)
        .map((e) => e.textContent)
        .join("|"),
      dot: row?.querySelector('[role="img"]')?.getAttribute("aria-label"),
    };
  };

  it("adds up what waits in every conversation", async () => {
    await renderSidebar("engineer", "/", {
      conversations: [
        conversation({ unread: true, count: 2 }),
        channel({ unread: true, count: 3 }),
      ],
    });
    expect(mark("/chat").text).toContain("5 mentions and replies waiting");
  });

  it("says that direct messages are among what waits, if they are", async () => {
    const direct = conversation({ id: "d1", kind: "direct", unread: true });
    await renderSidebar("engineer", "/", {
      conversations: [conversation({ count: 2 }), { ...direct, count: 3 }],
    });
    expect(mark("/chat").text).toContain(
      "5 direct messages, mentions and replies waiting"
    );
  });

  it("shows a named dot for new messages alone, and nothing without any", async () => {
    await renderSidebar("engineer", "/", {
      conversations: [conversation({ unread: true })],
    });
    expect(mark("/chat")).toEqual({ text: "", dot: "New messages" });
    act(() => root.unmount());
    container.remove();
    await renderSidebar("engineer", "/", { conversations: [conversation()] });
    expect(mark("/chat")).toEqual({ text: "", dot: undefined });
  });

  it("writes more than 99 as 99+", async () => {
    await renderSidebar("engineer", "/", {
      conversations: [conversation({ count: 100 })],
    });
    expect(mark("/chat").text).toContain("99+");
  });

  it.each([
    [[100], "More than 99 mentions and replies waiting"],
    [[100, 5], "More than 104 mentions and replies waiting"],
    [[60, 45], "105 mentions and replies waiting"],
  ])("says how far %j is known", async (counts, words) => {
    await renderSidebar("engineer", "/", {
      conversations: counts.map((count, i) =>
        i === 0 ? conversation({ count }) : channel({ count })
      ),
    });
    expect(mark("/chat")).toEqual({ text: `99+${words}|`, dot: words });
  });

  it("leads from a project to its own channel, with that channel's mark", async () => {
    await renderSidebar("engineer", "/ACME", {
      projects: [acme],
      projectRoles: { p1: "engineer" },
      conversations: [conversation({ count: 7 }), channel({ count: 1 })],
    });
    expect(groupRows("ACME")).toContain("Chat");
    expect(mark("/chat?c=c1").text).toContain("1 mention or reply waiting");
  });

  it("is active on the chat page only", async () => {
    await renderSidebar("engineer", "/chat", { conversations: [] });
    expect(
      container.querySelector('a[href="/chat"]')?.getAttribute("data-active")
    ).toBe("true");
  });
});
