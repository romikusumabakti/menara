import { useQuery } from "@tanstack/react-query";
import { defaultFilter } from "cmdk";
import {
  Activity,
  Ban,
  BookOpen,
  Bot,
  Boxes,
  Cable,
  CalendarDays,
  CircleDot,
  CloudCog,
  Cog,
  Cpu,
  FolderKanban,
  House,
  KeyRound,
  Languages,
  Layers,
  LogOut,
  MessageSquare,
  MessagesSquare,
  Monitor,
  Moon,
  Plus,
  Search,
  Server,
  Shapes,
  Star,
  Sun,
  UserRound,
  Users,
  UsersRound,
  Workflow,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { AccentDot } from "@/components/accent-dot";
import { useAccent } from "@/components/accent-provider";
import { useMotif } from "@/components/motif-provider";
import { EnvironmentHost, urlHost } from "@/components/nav/environment-host";
import { EnvironmentKindBadge } from "@/components/nav/environment-kind-badge";
import { useTheme } from "@/components/theme-provider";
import { Button } from "@/components/ui/button";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@/components/ui/command";
import { useFavoriteEnvironments } from "@/hooks/use-environment-favorites";
import { useModKey } from "@/hooks/use-is-mac";
import { persistLocale } from "@/i18n/locale-preference";
import { type Locale, locales } from "@/i18n/locales";
import { usePathname, useRouter } from "@/i18n/navigation";
import { ACCENTS } from "@/lib/accents";
import { parseIssueKey } from "@/lib/issue-key";
import { MOTIFS } from "@/lib/motifs";
import {
  chatHref,
  groupEnvironmentsByProject,
  type NavProject,
  parseNavPath,
  SECTION_PERMS,
} from "@/lib/nav-path";
import {
  canOrg,
  canOrgAccess,
  canProject,
  hasProjects,
  type OrgRole,
  type ProjectRole,
  SETUP_PERMISSIONS,
} from "@/lib/permissions";
import { listConversationsQuery } from "@/web/api/assistant";
import { chatConversationsQuery } from "@/web/api/chat";
import type { EnvironmentListItem } from "@/web/api/environments";
import { resetSession } from "@/web/api/session";
import { useAssistantPanel } from "@/web/components/assistant/assistant-panel-provider";
import { assistantShortcutLabel } from "@/web/components/assistant/assistant-shortcut";
import {
  sortConversations,
  useConversationName,
} from "@/web/components/chat/conversation-names";
import { signOut } from "@/web/sign-out";

// Chats shown before anything is typed; a search matches every chat.
const IDLE_CHATS = 5;

/** A chat entry's cmdk value: unique, never what is matched. */
const CHAT_PREFIX = "chat:";
const chatValue = (id: string) => `${CHAT_PREFIX}${id}`;

/** The same for a conversation of the team chat. */
const CHANNEL_PREFIX = "channel:";

/** The entry that looks for what was typed in the messages of the team chat. */
const SEARCH_CHAT = "search-chat";

/**
 * What is open on the chat page, as chatHref takes it: it stays where what is
 * found has room beside it. Elsewhere, and where it would cover that, nothing.
 */
function openInChat(pathname: string) {
  const sidebar = document.querySelector('[data-slot="chat-search"]');
  const isBeside = pathname === "/chat" && sidebar?.checkVisibility();
  const query = new URLSearchParams(isBeside ? window.location.search : "");
  return {
    conversationId: query.get("c"),
    place: { threadId: query.get("t"), messageId: query.get("m") },
  };
}

/** The "Open <KEY>" entry's cmdk value: it answers the typed key, so it always shows. */
const ISSUE_KEY_PREFIX = "issue-key:";

/**
 * cmdk's own score, except that the "Open <KEY>" entry and the search of the
 * team chat always match, and a chat or a channel matches by its title (its
 * keywords) alone: its value only keeps entries apart, so typing "chat" or
 * part of an id finds nothing.
 */
export function paletteFilter(
  value: string,
  search: string,
  keywords?: string[]
): number {
  if (value.startsWith(ISSUE_KEY_PREFIX) || value === SEARCH_CHAT) return 1;
  if (value.startsWith(CHAT_PREFIX) || value.startsWith(CHANNEL_PREFIX)) {
    return defaultFilter((keywords ?? []).join(" "), search);
  }
  return defaultFilter(value, search, keywords);
}

/**
 * The caller's own chats (the list is per user; temporary ones never come)
 * by title: pinned first, then the newest. Until something is typed only
 * the first few show; then every chat is there for the palette's filter.
 */
function ChatEntries({
  searching,
  onOpen,
}: {
  searching: boolean;
  onOpen: (id: string) => void;
}) {
  const t = useTranslations("commandPalette");
  const tAssistant = useTranslations("assistant");
  const list = useQuery(listConversationsQuery()).data;
  if (!list) return null;
  const all = [...list.pinned, ...list.recent];
  const shown = searching ? all : all.slice(0, IDLE_CHATS);
  if (shown.length === 0) return null;
  return (
    <>
      <CommandSeparator />
      <CommandGroup heading={t("chats")}>
        {shown.map((c) => (
          <CommandItem
            key={c.id}
            // Unique (titles may repeat); the title is what is matched
            // (paletteFilter).
            value={chatValue(c.id)}
            keywords={[c.title || tAssistant("untitled")]}
            onSelect={() => onOpen(c.id)}
          >
            <MessageSquare />
            <span className="truncate">
              {c.title || tAssistant("untitled")}
            </span>
          </CommandItem>
        ))}
      </CommandGroup>
    </>
  );
}

/**
 * The conversations of the team chat, unread ones first. Until something is
 * typed only the first few show, as with the Assistant's chats.
 */
function ChannelEntries({
  searching,
  onOpen,
}: {
  searching: boolean;
  onOpen: (id: string) => void;
}) {
  const t = useTranslations("commandPalette");
  const nameOf = useConversationName();
  const all = sortConversations(useQuery(chatConversationsQuery()).data ?? []);
  const shown = searching ? all : all.slice(0, IDLE_CHATS);
  if (shown.length === 0) return null;
  return (
    <>
      <CommandSeparator />
      <CommandGroup heading={t("conversations")}>
        {shown.map((conversation) => (
          <CommandItem
            key={conversation.id}
            value={`${CHANNEL_PREFIX}${conversation.id}`}
            keywords={[nameOf(conversation), conversation.project?.key ?? ""]}
            onSelect={() => onOpen(conversation.id)}
          >
            <MessagesSquare />
            <span className="truncate">{nameOf(conversation)}</span>
            {conversation.project && (
              <CommandShortcut className="font-mono text-sm">
                {conversation.project.key}
              </CommandShortcut>
            )}
          </CommandItem>
        ))}
      </CommandGroup>
    </>
  );
}

export function CommandPalette({
  environments,
  projects,
  orgRole,
  projectRoles,
  assistantEnabled = false,
}: {
  environments: EnvironmentListItem[];
  projects: readonly NavProject[];
  orgRole: OrgRole;
  projectRoles: Record<string, ProjectRole>;
  /** The code assistant is on (and has a key): offer "Ask the assistant". */
  assistantEnabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const router = useRouter();
  const pathname = usePathname();
  const locale = useLocale();
  const t = useTranslations("commandPalette");
  const tNav = useTranslations("nav");
  const tUserMenu = useTranslations("userMenu");
  const tTheme = useTranslations("themeSwitcher");
  const tAccent = useTranslations("accentSwitcher");
  const { setAccent } = useAccent();
  const tMotif = useTranslations("motifs");
  const { setPreference } = useMotif();
  const tHeader = useTranslations("header");
  const modKey = useModKey();
  // The same rule as the sidebar: staff gets no project, issue or people entry.
  const seesProjects = hasProjects(orgRole);
  const { setTheme } = useTheme();
  // The palette has no project context: offer "create environment" when any
  // project the caller can see lets them. The create dialog re-checks per project.
  const canCreateEnvironment = Object.values(projectRoles).some((role) =>
    canProject(role, SETUP_PERMISSIONS)
  );
  // Inside an environment the palette offers its Variables settings tab, behind
  // the same permission as the tab.
  const here = parseNavPath(pathname);
  const hereProject =
    here.scope === "env"
      ? projects.find((project) => project.key === here.projectKey)
      : undefined;
  const canOpenVariables =
    hereProject !== undefined &&
    canProject(projectRoles[hereProject.id] ?? null, SECTION_PERMS.variables);
  const { openPanel } = useAssistantPanel();
  const favorites = useFavoriteEnvironments();
  const environmentGroups = useMemo(
    () => groupEnvironmentsByProject(projects, environments),
    [projects, environments]
  );

  // Closing forgets what was typed: the next open starts afresh.
  function close() {
    setOpen(false);
    setSearch("");
  }

  // The shortcut toggles; closing forgets the search, as close() does.
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.key === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        if (open) {
          setOpen(false);
          setSearch("");
        } else {
          setOpen(true);
        }
      }
    };
    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  }, [open]);

  function run(fn: () => void) {
    close();
    fn();
  }
  const typed = search.trim();
  // A typed issue key (Menara's or Jira's) can be opened directly.
  const typedKey = seesProjects ? parseIssueKey(search) : null;
  const showChats =
    open && seesProjects && assistantEnabled && projects.length > 0;

  async function onSignOut() {
    close();
    await signOut();
    // Forget the old session's data before the gate sees the next page.
    await resetSession();
    router.push("/sign-in");
  }

  function switchLocale(target: Locale) {
    close();
    if (target === locale) return;
    // Server-rendered text in the cached reads is in the old locale: refetch
    // once the URL (and so `X-Locale`) has switched.
    persistLocale(target);
    void router
      .replace(pathname, { locale: target })
      .then(() => router.refresh());
  }

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        onClick={() => setOpen(true)}
        className="text-muted-foreground bg-muted/40 hover:bg-muted/60 gap-2 px-2.5 md:w-56 lg:w-64 md:justify-between font-normal"
        aria-label={t("triggerLabel")}
      >
        <span className="flex items-center gap-2 min-w-0">
          <Search className="size-4 shrink-0" />
          <span className="hidden md:inline text-sm truncate">
            {t("triggerLabel")}
          </span>
        </span>
        <kbd className="hidden md:inline-flex pointer-events-none h-5 select-none items-center gap-0.5 rounded border bg-background px-1.5 font-mono text-sm font-medium shrink-0">
          <span className={modKey === "⌘" ? "text-xs" : ""}>{modKey}</span>K
        </kbd>
      </Button>

      <CommandDialog
        open={open}
        onOpenChange={(next) => (next ? setOpen(true) : close())}
        filter={paletteFilter}
        title={t("title")}
        description={t("description")}
      >
        <CommandInput
          placeholder={t("placeholder")}
          value={search}
          onValueChange={setSearch}
        />
        <CommandList
          // Else a click on an entry takes the focus along, and it stays there
          // when the palette opens again before it has faded out.
          onMouseDown={(event) => {
            const { target } = event;
            if (target instanceof Element && target.closest("[cmdk-item]")) {
              event.preventDefault();
            }
          }}
        >
          <CommandEmpty>{t("noResults")}</CommandEmpty>

          {favorites.length > 0 && (
            <>
              <CommandGroup heading={t("favorites")}>
                {favorites.map((fav) => (
                  <CommandItem
                    key={fav.environmentId}
                    // Qualified like the environment entries below, so
                    // same-named environments stay distinct.
                    value={`favorite ${fav.projectName} ${fav.projectKey} ${fav.name}`}
                    onSelect={() =>
                      run(() => router.push(`/${fav.projectKey}/${fav.slug}`))
                    }
                  >
                    <Star />
                    <span className="flex-1 min-w-0 truncate">{fav.name}</span>
                    <CommandShortcut className="font-mono text-sm">
                      {fav.projectKey}
                    </CommandShortcut>
                    <EnvironmentKindBadge kind={fav.kind} />
                  </CommandItem>
                ))}
              </CommandGroup>
              <CommandSeparator />
            </>
          )}

          {typedKey && (
            <CommandGroup>
              <CommandItem
                value={`${ISSUE_KEY_PREFIX}${typedKey.key}`}
                onSelect={() =>
                  run(() => router.push(`/issues/key/${typedKey.key}`))
                }
              >
                <CircleDot />
                {t("openIssueKey", { key: typedKey.key })}
              </CommandItem>
            </CommandGroup>
          )}

          <CommandGroup heading={t("navigation")}>
            <CommandItem
              value="dashboard home"
              onSelect={() => run(() => router.push("/"))}
            >
              <House />
              {tNav("home")}
            </CommandItem>
            {seesProjects && (
              <CommandItem
                value="projects environments"
                onSelect={() => run(() => router.push("/projects"))}
              >
                <FolderKanban />
                {tNav("projects")}
              </CommandItem>
            )}
            {seesProjects && (
              <CommandItem
                value="issues bugs tasks"
                onSelect={() => run(() => router.push("/issues"))}
              >
                <CircleDot />
                {tNav("allIssues")}
              </CommandItem>
            )}
            <CommandItem
              value="team chat messages channels direct"
              onSelect={() => run(() => router.push(chatHref(null)))}
            >
              <MessagesSquare />
              {tNav("chat")}
            </CommandItem>
            {seesProjects && assistantEnabled && projects.length > 0 && (
              <CommandItem
                value="ask assistant ai chat code question"
                onSelect={() => run(() => openPanel())}
              >
                <Bot />
                {t("askAssistant")}
                <CommandShortcut>
                  {assistantShortcutLabel(modKey)}
                </CommandShortcut>
              </CommandItem>
            )}
            <CommandItem
              value="knowledge base docs wiki"
              onSelect={() => run(() => router.push("/knowledge"))}
            >
              <BookOpen />
              {tNav("knowledge")}
            </CommandItem>
            {seesProjects && (
              <CommandItem
                value="people team directory profiles"
                onSelect={() => run(() => router.push("/people"))}
              >
                <UsersRound />
                {tNav("people")}
              </CommandItem>
            )}
            {canOrgAccess(orgRole, {
              server: ["read"],
            }) && (
              <CommandItem
                value="servers"
                onSelect={() => run(() => router.push("/servers"))}
              >
                <Server />
                {tUserMenu("servers")}
              </CommandItem>
            )}
            {/* The admin pages, in the sidebar's order and behind the same
                permissions. */}
            {canOrg(orgRole, { audit: ["read"] }) && (
              <CommandItem
                value="activity audit feed events"
                onSelect={() => run(() => router.push("/admin/activity"))}
              >
                <Activity />
                {tNav("activity")}
              </CommandItem>
            )}
            {canOrg(orgRole, { user: ["list"] }) && (
              <CommandItem
                value="users"
                onSelect={() => run(() => router.push("/admin/users"))}
              >
                <Users />
                {tUserMenu("users")}
              </CommandItem>
            )}
            {canOrg(orgRole, { integration: ["manage"] }) && (
              <CommandItem
                value="services repositories repos apps pipelines builds"
                onSelect={() => run(() => router.push("/admin/services"))}
              >
                <Boxes />
                {tNav("serviceCatalog")}
              </CommandItem>
            )}
            {canOrg(orgRole, { instance: ["manage"] }) && (
              <CommandItem
                value="instance menara backups updates"
                onSelect={() => run(() => router.push("/admin/instance"))}
              >
                <Cog />
                {tNav("instance")}
              </CommandItem>
            )}
            {canOrg(orgRole, { integration: ["manage"] }) && (
              <>
                <CommandItem
                  value="jira integration connections"
                  onSelect={() => run(() => router.push("/admin/jira"))}
                >
                  <Cable />
                  {tNav("jira")}
                </CommandItem>
                <CommandItem
                  value="ci woodpecker bitbucket builds"
                  onSelect={() => run(() => router.push("/admin/ci"))}
                >
                  <Workflow />
                  {tNav("ci")}
                </CommandItem>
              </>
            )}
            {canOrg(orgRole, { server: ["manage"] }) && (
              <CommandItem
                value="cloudflare dns zones tunnels"
                onSelect={() => run(() => router.push("/admin/cloudflare"))}
              >
                <CloudCog />
                {tNav("cloudflare")}
              </CommandItem>
            )}
            {canOrg(orgRole, { server: ["manage"] }) && (
              <CommandItem
                value="proxmox virtual machines guests discovery"
                onSelect={() => run(() => router.push("/admin/proxmox"))}
              >
                <Cpu />
                {tNav("proxmox")}
              </CommandItem>
            )}
            {here.scope === "env" && canOpenVariables && (
              <CommandItem
                value="variables env secrets"
                onSelect={() =>
                  run(() =>
                    router.push(
                      `/${here.projectKey}/${here.envSlug}/settings?tab=variables`
                    )
                  )
                }
              >
                <KeyRound />
                {tNav("variables")}
              </CommandItem>
            )}
          </CommandGroup>

          {open && (
            <ChannelEntries
              searching={search.trim() !== ""}
              onOpen={(id) => run(() => router.push(chatHref(id)))}
            />
          )}

          {showChats && (
            <ChatEntries
              searching={search.trim() !== ""}
              onOpen={(id) => run(() => router.push(`/assistant?c=${id}`))}
            />
          )}

          {projects.length > 0 && (
            <>
              <CommandSeparator />
              <CommandGroup heading={t("projects")}>
                {projects.map((project) => (
                  <CommandItem
                    key={project.id}
                    value={`project ${project.name} ${project.key}`}
                    onSelect={() => run(() => router.push(`/${project.key}`))}
                  >
                    <FolderKanban />
                    <span className="truncate">{project.name}</span>
                    <CommandShortcut className="font-mono text-sm">
                      {project.key}
                    </CommandShortcut>
                  </CommandItem>
                ))}
                {canCreateEnvironment && (
                  // An environment needs a parent project, so the palette (which
                  // has no project context) sends the user to the list, which
                  // says to pick the project.
                  <CommandItem
                    value="new environment create"
                    onSelect={() =>
                      run(() => router.push("/projects?newEnvironment=1"))
                    }
                  >
                    <Plus />
                    {tHeader("createEnvironment")}
                  </CommandItem>
                )}
              </CommandGroup>
            </>
          )}

          {environmentGroups.map(({ project, environments: envs }) => (
            <Fragment key={project.id}>
              <CommandSeparator />
              <CommandGroup heading={project.name}>
                {envs.map((env) => (
                  <CommandItem
                    key={env.id}
                    // Project-qualified so same-named environments in two
                    // projects stay distinct and searchable by project.
                    value={`environment ${project.name} ${project.key} ${env.name} ${urlHost(env.url) ?? ""}`}
                    onSelect={() =>
                      run(() => router.push(`/${env.key}/${env.slug}`))
                    }
                  >
                    <Layers />
                    <span className="flex-1 min-w-0 truncate">{env.name}</span>
                    <EnvironmentHost url={env.url} className="max-w-[40%]" />
                    <EnvironmentKindBadge kind={env.kind} />
                  </CommandItem>
                ))}
              </CommandGroup>
            </Fragment>
          ))}

          <CommandSeparator />
          <CommandGroup heading={t("account")}>
            <CommandItem
              value="account profile"
              onSelect={() => run(() => router.push("/account"))}
            >
              <UserRound />
              {tUserMenu("account")}
            </CommandItem>
            <CommandItem
              value="change password security"
              onSelect={() => run(() => router.push("/account?tab=security"))}
            >
              <KeyRound />
              {tUserMenu("changePassword")}
            </CommandItem>
            <CommandItem
              value="sessions devices"
              onSelect={() => run(() => router.push("/account?tab=sessions"))}
            >
              <Monitor />
              {tUserMenu("sessions")}
            </CommandItem>
            <CommandItem value="sign out logout" onSelect={onSignOut}>
              <LogOut />
              {tUserMenu("signOut")}
            </CommandItem>
          </CommandGroup>

          <CommandSeparator />
          <CommandGroup heading={t("theme")}>
            <CommandItem
              value="theme light"
              onSelect={() => run(() => setTheme("light"))}
            >
              <Sun />
              {tTheme("light")}
            </CommandItem>
            <CommandItem
              value="theme dark"
              onSelect={() => run(() => setTheme("dark"))}
            >
              <Moon />
              {tTheme("dark")}
            </CommandItem>
            <CommandItem
              value="theme system"
              onSelect={() => run(() => setTheme("system"))}
            >
              <Monitor />
              {tTheme("system")}
            </CommandItem>
          </CommandGroup>

          <CommandSeparator />
          <CommandGroup heading={tAccent("ariaLabel")}>
            {ACCENTS.map((a) => (
              <CommandItem
                key={a}
                value={`accent ${a}`}
                onSelect={() => run(() => setAccent(a))}
              >
                <AccentDot accent={a} />
                {tAccent(a)}
              </CommandItem>
            ))}
          </CommandGroup>

          <CommandSeparator />
          <CommandGroup heading={tMotif("label")}>
            <CommandItem
              value="motif daily"
              onSelect={() => run(() => setPreference("daily"))}
            >
              <CalendarDays />
              {tMotif("daily")}
            </CommandItem>
            <CommandItem
              value="motif none"
              onSelect={() => run(() => setPreference("none"))}
            >
              <Ban />
              {tMotif("none")}
            </CommandItem>
            {MOTIFS.map((m) => (
              <CommandItem
                key={m.slug}
                value={`motif ${m.name} ${tMotif(`items.${m.slug}.region`)}`}
                onSelect={() => run(() => setPreference(m.slug))}
              >
                <Shapes />
                {m.name}
                <span className="ms-auto text-xs text-muted-foreground">
                  {tMotif(`items.${m.slug}.region`)}
                </span>
              </CommandItem>
            ))}
          </CommandGroup>

          <CommandSeparator />
          <CommandGroup heading={t("language")}>
            {locales.map((loc) => (
              <CommandItem
                key={loc}
                value={`language ${loc}`}
                onSelect={() => switchLocale(loc)}
              >
                <Languages />
                {t(`locale.${loc}`)}
                {loc === locale && (
                  <CommandShortcut>{t("current")}</CommandShortcut>
                )}
              </CommandItem>
            ))}
          </CommandGroup>

          {typed && (
            // Last: it always shows, and Enter opens the first entry there is.
            <CommandGroup>
              <CommandItem
                value={SEARCH_CHAT}
                onSelect={() =>
                  run(() => {
                    const { conversationId, place } = openInChat(pathname);
                    const search = {
                      q: typed,
                      conversationId: null,
                      authorId: null,
                    };
                    router.push(chatHref(conversationId, { ...place, search }));
                  })
                }
              >
                <MessagesSquare />
                <span className="truncate">
                  {t("searchChat", { query: typed })}
                </span>
              </CommandItem>
            </CommandGroup>
          )}
        </CommandList>
      </CommandDialog>
    </>
  );
}
