import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import {
  Activity,
  BookOpen,
  Bot,
  Boxes,
  Cable,
  CircleDot,
  Clock,
  CloudCog,
  Cog,
  Cpu,
  DatabaseZap,
  FolderKanban,
  HardDrive,
  House,
  Layers,
  LayoutDashboard,
  type LucideIcon,
  Mail,
  MessagesSquare,
  PackageCheck,
  Rocket,
  RotateCcwClock,
  Server,
  Settings,
  ShieldUser,
  Star,
  Users,
  UsersRound,
  Workflow,
  X,
} from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import {
  useActiveRunCount,
  useActiveRuns,
} from "@/components/active-runs-provider";
import { BrandLogo } from "@/components/brand-mark";
import { useMotif } from "@/components/motif-provider";
import { MotifWatermark } from "@/components/motif-watermark";
import {
  SidebarCountBadge,
  SidebarUnreadDot,
} from "@/components/sidebar-count-badge";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";
import { UserMenu, type UserSummary } from "@/components/user-menu";
import {
  useFavoriteEnvironments,
  useSetEnvironmentFavorite,
} from "@/hooks/use-environment-favorites";
import { Link, usePathname } from "@/i18n/navigation";
import type { ChatConversationSummary } from "@/lib/chat/types";
import { type EnvSection, visibleEnvSections } from "@/lib/env-sections";
import {
  isProjectReleasable,
  type NavProject,
  type ProjectNavKey,
  parseNavPath,
  projectNavItems,
  SECTION_PERMS,
} from "@/lib/nav-path";
import {
  canOrg,
  canOrgAccess,
  canProject,
  hasProjects,
  type OrgPermissions,
  type OrgRole,
  type ProjectPermissions,
  type ProjectRole,
} from "@/lib/permissions";
import { chatConversationsQuery } from "@/web/api/chat";
import type { EnvironmentListItem } from "@/web/api/environments";
import type { AssignedIssueCounts } from "@/web/api/issues";
import { unreadOf } from "@/web/components/chat/conversation-names";

// Sidebar items that exist only when the environment has a matching service.
const SERVICE_SECTION: Partial<Record<string, EnvSection>> = {
  databases: "databases",
  mockTime: "mockTime",
};

type EnvironmentItem = {
  key: string;
  url: string;
  icon: LucideIcon;
  perm?: ProjectPermissions;
};

export const PROJECT_ICONS: Record<ProjectNavKey, LucideIcon> = {
  environments: Layers,
  issues: CircleDot,
  chat: MessagesSquare,
  releases: PackageCheck,
  settings: Settings,
};

export const environmentItems: EnvironmentItem[] = [
  { key: "dashboard", url: "", icon: LayoutDashboard },
  { key: "deploys", url: "/deploys", icon: Rocket },
  { key: "databases", url: "/databases", icon: DatabaseZap },
  {
    key: "mockTime",
    url: "/mock-time",
    icon: Clock,
    perm: SECTION_PERMS["mock-time"],
  },
  { key: "mail", url: "/mail", icon: Mail, perm: SECTION_PERMS.mail },
  {
    key: "storage",
    url: "/storage",
    icon: HardDrive,
    perm: SECTION_PERMS.storage,
  },
  { key: "history", url: "/history", icon: RotateCcwClock },
  {
    key: "settings",
    url: "/settings",
    icon: Settings,
    perm: SECTION_PERMS.settings,
  },
];

// Sections of the /admin area, shown as their own sidebar groups while the
// user is inside it: the admin pages, then the integrations under their own
// label. Each page enforces the same permission server-side.
type AdminItem = {
  key: string;
  url: string;
  icon: LucideIcon;
  perm: OrgPermissions;
};

const adminItems: AdminItem[] = [
  { key: "users", url: "/admin/users", icon: Users, perm: { user: ["list"] } },
  {
    key: "activity",
    url: "/admin/activity",
    icon: Activity,
    perm: { audit: ["read"] },
  },
  {
    key: "serviceCatalog",
    url: "/admin/services",
    icon: Boxes,
    perm: { integration: ["manage"] },
  },
  {
    key: "instance",
    url: "/admin/instance",
    icon: Cog,
    perm: { instance: ["manage"] },
  },
];

const integrationItems: AdminItem[] = [
  {
    key: "jira",
    url: "/admin/jira",
    icon: Cable,
    perm: { integration: ["manage"] },
  },
  {
    key: "ci",
    url: "/admin/ci",
    icon: Workflow,
    perm: { integration: ["manage"] },
  },
  {
    key: "cloudflare",
    url: "/admin/cloudflare",
    icon: CloudCog,
    perm: { server: ["manage"] },
  },
  {
    key: "proxmox",
    url: "/admin/proxmox",
    icon: Cpu,
    perm: { server: ["manage"] },
  },
  {
    key: "assistant",
    url: "/admin/assistant",
    icon: Bot,
    perm: { assistant: ["manage"] },
  },
];

/**
 * Tooltip for a row that may carry a count badge. Rows without a count keep
 * the default behavior (the name, shown only when collapsed to icons); with a
 * count the tooltip also explains the number, and shows in expanded mode too,
 * since the badge itself must stay click-through to the link.
 */
function rowTooltip(name: string, count: number, label: string) {
  if (count <= 0) return name;
  return { children: `${name} · ${label}`, hidden: false };
}

/**
 * What waits in these conversations, for the badge of a Chat row: a number of
 * direct messages, mentions and replies, else a dot for new messages, else nothing.
 */
function useChatMark(conversations: readonly ChatConversationSummary[]) {
  const t = useTranslations("nav");
  const { count, isCapped, unread } = unreadOf(conversations);
  const hasDirect = conversations.some(
    (c) => c.kind === "direct" && c.count > 0
  );
  const label =
    count > 0
      ? isCapped
        ? t(hasDirect ? "badgeChatWaitingDirectMore" : "badgeChatWaitingMore", {
            count: count - 1,
          })
        : t(hasDirect ? "badgeChatWaitingDirect" : "badgeChatWaiting", {
            count,
          })
      : unread
        ? t("badgeChatUnread")
        : "";
  return {
    tooltip: (name: string) =>
      label ? { children: `${name} · ${label}`, hidden: false } : name,
    badge:
      count > 0 ? (
        <SidebarCountBadge count={count} label={label} />
      ) : unread ? (
        <SidebarUnreadDot label={label} />
      ) : null,
  };
}

/**
 * The motif in the bottom corner of the sidebar. The sidebar sits at the
 * screen's start edge, so the ornament hugs the bottom-start corner, which is
 * the screen corner. The art's own corner is bottom-right, so it is mirrored in
 * LTR; in RTL the sidebar is on the right and the art needs no mirroring. It
 * reaches the very bottom, behind the user menu, and sits behind the menu items
 * (-z-10 inside an isolated wrapper; a positioned layer would otherwise paint
 * over them). It is hidden when the sidebar collapses to icons. It has the same
 * size as on the sign-in page (MotifWatermark owns it), so it is wider than
 * the sidebar and gets clipped.
 *
 * The mirror sits on a layer exactly the sidebar's size that does its own
 * clipping, not on the oversized ornament: Firefox applied the sidebar's clip
 * to a mirrored, oversized box in its unmirrored coordinates and drew only a
 * strip of it on screen. Mirroring a box that matches the clip maps the clip
 * onto itself, so the result is the same either way.
 */
function SidebarMotif() {
  const { motif } = useMotif();
  if (!motif) return null;
  return (
    <div className="absolute inset-0 -z-10 overflow-hidden -scale-x-100 rtl:scale-x-100 group-data-[collapsible=icon]:hidden">
      <MotifWatermark slug={motif} className="absolute right-0 bottom-0" />
    </div>
  );
}

/**
 * The scrolling nav groups. On a short window the groups of the open project
 * or environment start below the fold, so whenever the open page changes
 * (`openKey`) its group is brought into view, then its item (a group can be
 * taller than the sidebar). What is already in view stays where it is. A page
 * can mark more than one item (a favorite and its section): the last one is
 * the deepest. Mounted with the content, so the narrow-screen sheet does the
 * same each time it opens.
 */
function SidebarNav({
  openKey,
  children,
}: {
  openKey: string;
  children: React.ReactNode;
}) {
  const ref = React.useRef<HTMLDivElement>(null);
  const router = useRouter();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the open page is the trigger
  React.useLayoutEffect(() => {
    const reveal = () => {
      const item = [
        ...(ref.current?.querySelectorAll("[data-active]") ?? []),
      ].at(-1);
      item
        ?.closest("[data-sidebar=group]")
        ?.scrollIntoView({ block: "nearest" });
      item?.scrollIntoView({ block: "nearest" });
    };
    reveal();
    // The router's scroll restoration covers every scrolled element, so after
    // a navigation it puts the sidebar back where it was: reveal after it.
    return router.subscribe("onRendered", (event) => {
      if (event.pathChanged) reveal();
    });
  }, [router, openKey]);
  // The scrollbar is hidden, so faded edges say there is more; the scroll
  // padding keeps the item brought into view clear of them. The top fade's
  // range ends just past the scroll end: a scroll animation that has finished
  // keeps its last value once nothing scrolls anymore, so the fade would stay
  // over Home after leaving an environment.
  return (
    <SidebarContent
      ref={ref}
      className="scroll-fade-y scroll-py-10 [animation-range:0_calc(100%+1px),calc(100%-(--spacing(24)))_100%]"
    >
      {children}
    </SidebarContent>
  );
}

export function AppSidebar({
  environments,
  projects,
  orgRole,
  projectRoles,
  issueCounts,
  user,
  side = "left",
  assistantEnabled = false,
}: {
  environments: EnvironmentListItem[];
  projects: NavProject[];
  orgRole: OrgRole;
  projectRoles: Record<string, ProjectRole>;
  issueCounts: AssignedIssueCounts;
  user: UserSummary;
  side?: "left" | "right";
  /**
   * The code assistant is on (and has a key): show the top-level Assistant
   * entry, to a user who sees a project.
   */
  assistantEnabled?: boolean;
}) {
  const tApp = useTranslations("app");
  const tNav = useTranslations("nav");
  const tEnv = useTranslations("environments");
  const favorites = useFavoriteEnvironments();
  const { mutate: setFavorite } = useSetEnvironmentFavorite();
  const pathname = usePathname();

  const canSeeServers = canOrgAccess(orgRole, { server: ["read"] });
  const canSeeAdmin = canOrg(orgRole, { audit: ["read"] });
  // staff sees no project, so nothing that lists or works on projects.
  const seesProjects = hasProjects(orgRole);
  const inAdmin =
    canSeeAdmin && (pathname === "/admin" || pathname.startsWith("/admin/"));

  const nav = parseNavPath(pathname);
  const activeEnv =
    nav.scope === "env"
      ? (environments.find(
          (e) => e.key === nav.projectKey && e.slug === nav.envSlug
        ) ?? null)
      : null;

  // The project group belongs to the active environment's project, or to the
  // project named in the URL on a project-level page.
  const activeProject =
    (nav.scope === "env"
      ? projects.find((p) => p.id === activeEnv?.projectId)
      : nav.scope === "project"
        ? projects.find((p) => p.key === nav.projectKey)
        : undefined) ?? null;
  // Loaded with the shell; without it there are no marks and no project entry.
  const conversations = useQuery(chatConversationsQuery()).data ?? [];
  const projectChat = conversations.find(
    (c) => activeProject !== null && c.project?.id === activeProject.id
  );
  const chatMark = useChatMark(conversations);
  const projectChatMark = useChatMark(projectChat ? [projectChat] : []);
  const projectItems = activeProject
    ? projectNavItems(
        activeProject.key,
        projectRoles[activeProject.id] ?? null,
        isProjectReleasable(environments, activeProject.id),
        projectChat?.id
      )
    : [];

  const envSections = activeEnv
    ? visibleEnvSections({
        services: activeEnv.serviceRoles.map((role) => ({ role })),
      })
    : new Set<EnvSection>();

  const envRole = activeEnv
    ? (projectRoles[activeEnv.projectId] ?? null)
    : null;

  // Same meaning as the global Issues badge: the caller's open issues, here
  // within the active project.
  const projectIssueCount = activeProject
    ? (issueCounts.byProject[activeProject.id] ?? 0)
    : 0;
  // Live from the shared run stream: the RotateCcwClock badge is "something is
  // happening right now", not a stored count.
  const envRunCount = useActiveRunCount(activeEnv?.id ?? null);
  const anyRunActive = useActiveRuns().length > 0;
  const assignedLabel = tNav("badgeAssignedOpen", {
    count: issueCounts.total,
  });

  return (
    <Sidebar collapsible="icon" side={side}>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              render={<Link href="/" />}
              size="lg"
              tooltip={tApp("name")}
            >
              <BrandLogo active={anyRunActive} />
              <span className="font-semibold truncate">{tApp("name")}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      {/* Header and footer stay fixed; every nav group, the global one first,
          scrolls inside the one SidebarNav. This wrapper only isolates the
          motif behind them (-z-10): it is not a scroll box, the motif clips
          itself. */}
      <div className="relative isolate flex min-h-0 flex-1 flex-col">
        <SidebarMotif />
        <SidebarNav
          openKey={[pathname, activeProject?.id, activeEnv?.id].join()}
        >
          <SidebarGroup>
            <SidebarGroupContent>
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    render={<Link href="/" />}
                    isActive={pathname === "/"}
                    tooltip={tNav("home")}
                  >
                    <House />
                    <span>{tNav("home")}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                {seesProjects && (
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      render={<Link href="/projects" />}
                      isActive={pathname === "/projects"}
                      tooltip={tNav("projects")}
                    >
                      <FolderKanban />
                      <span>{tNav("projects")}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                )}
                {seesProjects && (
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      render={<Link href="/issues" />}
                      isActive={pathname.startsWith("/issues")}
                      tooltip={rowTooltip(
                        tNav("allIssues"),
                        issueCounts.total,
                        assignedLabel
                      )}
                    >
                      <CircleDot />
                      <span>{tNav("allIssues")}</span>
                    </SidebarMenuButton>
                    <SidebarCountBadge
                      count={issueCounts.total}
                      label={assignedLabel}
                    />
                  </SidebarMenuItem>
                )}
                <SidebarMenuItem>
                  <SidebarMenuButton
                    render={<Link href="/chat" />}
                    isActive={pathname === "/chat"}
                    tooltip={chatMark.tooltip(tNav("chat"))}
                  >
                    <MessagesSquare />
                    <span>{tNav("chat")}</span>
                  </SidebarMenuButton>
                  {chatMark.badge}
                </SidebarMenuItem>
                {seesProjects && assistantEnabled && projects.length > 0 && (
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      render={<Link href="/assistant" />}
                      isActive={pathname.startsWith("/assistant")}
                      tooltip={tNav("assistant")}
                    >
                      <Bot />
                      <span>{tNav("assistant")}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                )}
                <SidebarMenuItem>
                  <SidebarMenuButton
                    render={<Link href="/knowledge" />}
                    isActive={pathname.startsWith("/knowledge")}
                    tooltip={tNav("knowledge")}
                  >
                    <BookOpen />
                    <span>{tNav("knowledge")}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                {seesProjects && (
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      render={<Link href="/people" />}
                      isActive={pathname.startsWith("/people")}
                      tooltip={tNav("people")}
                    >
                      <UsersRound />
                      <span>{tNav("people")}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                )}
                {canSeeServers && (
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      render={<Link href="/servers" />}
                      isActive={pathname.startsWith("/servers")}
                      tooltip={tNav("servers")}
                    >
                      <Server />
                      <span>{tNav("servers")}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                )}
                {canSeeAdmin && (
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      render={<Link href="/admin" />}
                      isActive={inAdmin}
                      tooltip={tNav("admin")}
                    >
                      <ShieldUser />
                      <span>{tNav("admin")}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                )}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>

          {favorites.length > 0 && (
            <SidebarGroup>
              <SidebarGroupLabel>{tNav("favorites")}</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  {favorites.map((fav) => {
                    const href = `/${fav.projectKey}/${fav.slug}`;
                    return (
                      <SidebarMenuItem key={fav.environmentId}>
                        <SidebarMenuButton
                          render={<Link href={href} />}
                          isActive={
                            pathname === href || pathname.startsWith(`${href}/`)
                          }
                          tooltip={`${fav.name} · ${fav.projectKey}`}
                        >
                          <Star />
                          <span className="truncate">{fav.name}</span>
                          <span className="ms-auto shrink-0 font-mono text-xs text-muted-foreground group-hover/menu-item:opacity-0 group-focus-within/menu-item:opacity-0">
                            {fav.projectKey}
                          </span>
                        </SidebarMenuButton>
                        <SidebarMenuAction
                          showOnHover
                          aria-label={tEnv("removeFavorite")}
                          title={tEnv("removeFavorite")}
                          onClick={() =>
                            setFavorite({
                              environmentId: fav.environmentId,
                              favorite: false,
                            })
                          }
                        >
                          <X />
                        </SidebarMenuAction>
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          )}

          {/* The admin sections only appear once you're inside /admin, the same
            way the environment sections appear inside an environment. */}
          {inAdmin &&
            (
              [
                { label: "admin", items: adminItems },
                { label: "integrations", items: integrationItems },
              ] as const
            ).map(({ label, items }) => {
              const visible = items.filter((item) =>
                canOrg(orgRole, item.perm)
              );
              if (visible.length === 0) return null;
              return (
                <SidebarGroup key={label}>
                  <SidebarGroupLabel>{tNav(label)}</SidebarGroupLabel>
                  <SidebarGroupContent>
                    <SidebarMenu>
                      {visible.map((item) => (
                        <SidebarMenuItem key={item.key}>
                          <SidebarMenuButton
                            render={<Link href={item.url} />}
                            isActive={pathname.startsWith(item.url)}
                            tooltip={tNav(item.key)}
                          >
                            <item.icon />
                            <span>{tNav(item.key)}</span>
                          </SidebarMenuButton>
                        </SidebarMenuItem>
                      ))}
                    </SidebarMenu>
                  </SidebarGroupContent>
                </SidebarGroup>
              );
            })}

          {activeProject && projectItems.length > 0 && (
            <SidebarGroup>
              <SidebarGroupLabel
                className="truncate"
                title={activeProject.name}
              >
                {activeProject.name}
              </SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  {projectItems.map((item) => {
                    const Icon = PROJECT_ICONS[item.key];
                    const isActive =
                      item.key === "environments"
                        ? pathname === item.href
                        : pathname === item.href ||
                          pathname.startsWith(`${item.href}/`);
                    const badge =
                      item.key === "issues"
                        ? {
                            count: projectIssueCount,
                            label: tNav("badgeAssignedOpen", {
                              count: projectIssueCount,
                            }),
                          }
                        : null;
                    const name = tNav(item.key);
                    return (
                      <SidebarMenuItem key={item.key}>
                        <SidebarMenuButton
                          render={<Link href={item.href} />}
                          isActive={isActive}
                          tooltip={
                            badge
                              ? rowTooltip(name, badge.count, badge.label)
                              : item.key === "chat"
                                ? projectChatMark.tooltip(name)
                                : item.key === "settings"
                                  ? tNav("projectSettings")
                                  : name
                          }
                        >
                          <Icon />
                          <span>{name}</span>
                        </SidebarMenuButton>
                        {badge && <SidebarCountBadge {...badge} />}
                        {item.key === "chat" && projectChatMark.badge}
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          )}

          {activeEnv && (
            <SidebarGroup>
              <SidebarGroupLabel className="truncate" title={activeEnv.name}>
                {activeEnv.name}
              </SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  {environmentItems
                    .filter(
                      (item) => !item.perm || canProject(envRole, item.perm)
                    )
                    // Databases / Mock time need a db / backend service.
                    .filter((item) => {
                      const section = SERVICE_SECTION[item.key];
                      return !section || envSections.has(section);
                    })
                    // Mail only exists once a Mailpit is connected.
                    .filter(
                      (item) => item.key !== "mail" || activeEnv.hasMailpit
                    )
                    // Storage only exists once the environment has one.
                    .filter(
                      (item) => item.key !== "storage" || activeEnv.hasStorage
                    )
                    .map((item) => {
                      const itemPath = `/${activeEnv.key}/${activeEnv.slug}${item.url}`;
                      const isActive =
                        item.url === ""
                          ? pathname === itemPath
                          : pathname.startsWith(itemPath);
                      const badge =
                        item.key === "history"
                          ? {
                              count: envRunCount,
                              label: tNav("badgeActiveRuns", {
                                count: envRunCount,
                              }),
                            }
                          : null;
                      return (
                        <SidebarMenuItem key={item.key}>
                          <SidebarMenuButton
                            render={<Link href={itemPath} />}
                            isActive={isActive}
                            tooltip={
                              badge
                                ? rowTooltip(
                                    tNav(item.key),
                                    badge.count,
                                    badge.label
                                  )
                                : item.key === "settings"
                                  ? tNav("environmentSettings")
                                  : tNav(item.key)
                            }
                          >
                            <item.icon />
                            <span>{tNav(item.key)}</span>
                          </SidebarMenuButton>
                          {badge && (
                            <SidebarCountBadge
                              {...badge}
                              variant={
                                item.key === "history" ? "active" : "default"
                              }
                            />
                          )}
                        </SidebarMenuItem>
                      );
                    })}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          )}
        </SidebarNav>
        <SidebarFooter>
          <SidebarMenu>
            <SidebarMenuItem>
              <UserMenu user={user} variant="sidebar" />
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarFooter>
      </div>
    </Sidebar>
  );
}
