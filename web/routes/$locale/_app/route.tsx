import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { CatchNotFound, createFileRoute, Outlet } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import { AccentProvider } from "@/components/accent-provider";
import { ActiveRunsIndicator } from "@/components/active-runs-indicator";
import { ActiveRunsProvider } from "@/components/active-runs-provider";
import { AppSidebar } from "@/components/app-sidebar";
import { CommandPalette } from "@/components/command-palette";
import { HeaderBreadcrumb } from "@/components/header-breadcrumb";
import { IssueKeyPrefixesProvider } from "@/components/issue-key-prefixes";
import { KeyboardShortcuts } from "@/components/keyboard-shortcuts";
import { MotifProvider } from "@/components/motif-provider";
import { NotificationBell } from "@/components/notification-bell";
import { NotificationsLive } from "@/components/notifications-live";
import { PageContainer } from "@/components/page-container";
import { RunToastsProvider } from "@/components/run-toasts";
import { ServerTime } from "@/components/server-time";
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { TimezoneHint } from "@/components/user/timezone-hint";
import { isRtlLocale } from "@/i18n/locales";
import { effectiveAccent } from "@/lib/accents";
import { dailyMotif, effectiveMotifPreference } from "@/lib/motifs";
import { activeStatus } from "@/lib/user-display";
import { getAllowanceQuery } from "@/web/api/assistant";
import { chatConversationsQuery } from "@/web/api/chat";
import {
  favoriteEnvironmentsQuery,
  listEnvironmentsQuery,
} from "@/web/api/environments";
import { getAssignedIssueCountsQuery } from "@/web/api/issues";
import {
  getUnreadNotificationCountQuery,
  listNotificationsQuery,
} from "@/web/api/notifications";
import {
  getMyProjectAccessQuery,
  listProjectsQuery,
} from "@/web/api/project-catalog";
import { meQuery, useBootstrap, useMe } from "@/web/api/session";
import {
  AssistantPanel,
  AssistantPanelToggle,
} from "@/web/components/assistant/assistant-panel";
import {
  AssistantPanelProvider,
  docksOnLoad,
} from "@/web/components/assistant/assistant-panel-provider";
import { AssistantShortcut } from "@/web/components/assistant/assistant-shortcut";
import { DevicePushSync } from "@/web/components/device-push-sync";
import { LocaleNotFoundContent } from "@/web/components/locale-fallbacks";
import { useStoredLocaleSync } from "@/web/locale-sync";
import { loaderQuery } from "@/web/query-client";
import { StrongSignInBanner } from "./-components/strong-sign-in-banner";

/** The longest the first draw waits to know whether the assistant is on. */
const ASSISTANT_WAIT_MS = 1_000;

// The signed-in app shell (the port of the signed-in branch of
// app/[locale]/layout.tsx). Pathless: every authenticated page is a child,
// and the $locale gate has already sent signed-out visitors to sign-in.
export const Route = createFileRoute("/$locale/_app")({
  // What the shell reads on every page: the sidebar, the breadcrumb and
  // palette pickers, and the notification bell. Loaded together: serially
  // they would stack eight round-trips in front of every first paint. Only the
  // first load waits: after that this runs on every navigation, and cached
  // data is served at once while a stale entry refetches behind it.
  loader: async ({ context: { queryClient }, params, location }) => {
    // The $locale gate has just read it.
    const me = queryClient.getQueryData(meQuery().queryKey);
    const pathname = location.pathname.slice(`/${params.locale}`.length);
    await Promise.all([
      loaderQuery(queryClient, listEnvironmentsQuery()),
      // Favorites only decorate the shell; a failure must not block it.
      loaderQuery(queryClient, favoriteEnvironmentsQuery()).catch(() => {}),
      // The same for chat. Later it would push the sidebar's rows down.
      loaderQuery(queryClient, chatConversationsQuery()).catch(() => {}),
      loaderQuery(queryClient, listProjectsQuery()),
      loaderQuery(queryClient, listNotificationsQuery()),
      loaderQuery(queryClient, getUnreadNotificationCountQuery()),
      loaderQuery(queryClient, getAssignedIssueCountsQuery()),
      loaderQuery(queryClient, getMyProjectAccessQuery()),
      // With the assistant docked beside the page (a reload), the page must
      // not be drawn at its full width first and narrowed a moment later. That
      // is not worth a long wait: past it, the assistant docks when it can.
      me && docksOnLoad(me.user.id, pathname)
        ? Promise.race([
            loaderQuery(queryClient, getAllowanceQuery()).catch(() => {}),
            new Promise((resolve) => setTimeout(resolve, ASSISTANT_WAIT_MS)),
          ])
        : null,
    ]);
  },
  component: AppShell,
  // A `throw notFound()` in a page's beforeLoad or loader lands here — the
  // nearest route with a notFoundComponent — and TanStack renders this in
  // place of the shell, so it brings the shell back around the 404. One
  // thrown while a page renders does not (see Page). Pages need no opt-in.
  notFoundComponent: () => (
    <AppShell>
      <LocaleNotFoundContent />
    </AppShell>
  ),
});

function AppShell({ children }: { children?: ReactNode }) {
  const me = useMe();
  // Signing out refetches `/api/me` in place (resetSession) before navigating
  // away, so the shell re-renders with null for a moment: render nothing
  // then rather than a shell with no user.
  if (!me) return null;
  return <SignedInShell me={me}>{children ?? <Page />}</SignedInShell>;
}

// The page. One that throws `notFound()` while rendering, because a refetch
// found its object deleted, is replaced here by the 404, and the shell stays
// as it is, with a question being typed beside the page. Without this the
// shell would go too: the router hands such an error to the page's own route
// only (no notFoundComponent of a parent, nor defaultNotFoundComponent, takes
// it) and ends at its bare error screen.
function Page() {
  return (
    <CatchNotFound fallback={() => <LocaleNotFoundContent />}>
      <Outlet />
    </CatchNotFound>
  );
}

function SignedInShell({
  me,
  children,
}: {
  me: NonNullable<ReturnType<typeof useMe>>;
  children: ReactNode;
}) {
  const { locale } = Route.useParams();
  const t = useTranslations("header");
  const bootstrap = useBootstrap();
  const environments = useSuspenseQuery(listEnvironmentsQuery()).data;
  const projects = useSuspenseQuery(listProjectsQuery()).data;
  const notifications = useSuspenseQuery(listNotificationsQuery()).data;
  const unreadCount = useSuspenseQuery(getUnreadNotificationCountQuery()).data;
  const issueCounts = useSuspenseQuery(getAssignedIssueCountsQuery()).data;
  const projectRoles = useSuspenseQuery(getMyProjectAccessQuery()).data.roles;
  // The loader waits for it only when the assistant docks beside the page:
  // else the Assistant entry appears once this is in.
  const assistantEnabled = useQuery(getAllowanceQuery()).data?.enabled ?? false;
  // The assistant takes questions from users who see a project.
  const assistantOpen = assistantEnabled && projects.length > 0;

  const { user, orgRole, timeZone } = me;
  // Pushes are written in the stored language: keep it the app's (not while
  // an admin impersonates the user).
  useStoredLocaleSync(locale, user.locale, me.session.impersonated);
  const rtl = isRtlLocale(locale);
  // Slim projection for the client-side pickers (header switchers, palette).
  const navProjects = projects.map(({ id, key, name }) => ({ id, key, name }));
  const status = activeStatus(user);
  // Same for everyone on the same day in the app's zone.
  const todayMotif = dailyMotif(new Date(), bootstrap.appTimeZone);

  return (
    // One run stream for the whole shell — the header indicator and the
    // sidebar History badge both read it.
    <AccentProvider
      initial={effectiveAccent(user, bootstrap.accent)}
      icon={bootstrap.icon}
    >
      <MotifProvider
        initial={effectiveMotifPreference(user)}
        today={todayMotif}
      >
        <ActiveRunsProvider>
          {/* Started runs' toasts follow them through the same stream. */}
          <RunToastsProvider>
            <NotificationsLive />
            <DevicePushSync
              userId={user.id}
              impersonated={me.session.impersonated}
            />
            <IssueKeyPrefixesProvider>
              {/* The Assistant beside any page: its state outlives both. */}
              <AssistantPanelProvider
                key={user.id}
                userId={user.id}
                available={assistantOpen}
              >
                <SidebarProvider>
                  <a
                    href="#main-content"
                    className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:shadow-md focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
                  >
                    {t("skipToContent")}
                  </a>
                  <AppSidebar
                    environments={environments}
                    projects={navProjects}
                    orgRole={orgRole}
                    projectRoles={projectRoles}
                    issueCounts={issueCounts}
                    side={rtl ? "right" : "left"}
                    assistantEnabled={assistantEnabled}
                    user={{
                      id: user.id,
                      name: user.name,
                      email: user.email,
                      image: user.image ?? null,
                      status: status && {
                        ...status,
                        expiresAt: status.expiresAt?.toISOString() ?? null,
                      },
                      timeZone,
                    }}
                  />
                  <SidebarInset data-app-shell className="min-w-0">
                    <header
                      data-app-header
                      className="relative z-20 flex h-14 shrink-0 items-center gap-2 bg-background px-4"
                    >
                      <SidebarTrigger className="-ms-1" />
                      <HeaderBreadcrumb
                        environments={environments}
                        projects={navProjects}
                        orgRole={orgRole}
                        projectRoles={projectRoles}
                      />
                      <div className="ms-auto flex shrink-0 items-center gap-2">
                        <ActiveRunsIndicator />
                        <div className="hidden md:flex items-center gap-2 pe-1">
                          <ServerTime timeZone={bootstrap.appTimeZone} />
                        </div>
                        <CommandPalette
                          environments={environments}
                          projects={navProjects}
                          orgRole={orgRole}
                          projectRoles={projectRoles}
                          assistantEnabled={assistantEnabled}
                        />
                        <AssistantPanelToggle />
                        <NotificationBell
                          initialNotifications={notifications}
                          initialUnread={unreadCount}
                          userId={user.id}
                          impersonated={me.session.impersonated}
                        />
                      </div>
                    </header>
                    <div className="flex min-h-0 flex-1">
                      <PageContainer>
                        {/* `main`, not the document, is the scroller: the router resets
                    it on navigation and restores it on back/forward
                    (web/router.tsx). scroll-pt-6 matches py-6 so a
                    scrolled-to anchor keeps the top padding. */}
                        <main
                          id="main-content"
                          tabIndex={-1}
                          data-app-main
                          data-scroll-restoration-id="main-content"
                          className="flex-1 min-h-0 overflow-y-auto scroll-pt-6 flex flex-col gap-6 px-4 sm:px-6 @3xl/page:px-8 py-6 focus:outline-none"
                        >
                          <StrongSignInBanner />
                          {!user.timezone && (
                            <TimezoneHint appTimeZone={bootstrap.appTimeZone} />
                          )}
                          {children}
                        </main>
                      </PageContainer>
                      <AssistantPanel />
                    </div>
                  </SidebarInset>
                  <KeyboardShortcuts assistant={assistantOpen} />
                  <AssistantShortcut />
                </SidebarProvider>
              </AssistantPanelProvider>
            </IssueKeyPrefixesProvider>
          </RunToastsProvider>
        </ActiveRunsProvider>
      </MotifProvider>
    </AccentProvider>
  );
}
