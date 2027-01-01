import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  Bell,
  ChartNoAxesColumn,
  KeyRound,
  Monitor,
  Plug,
  UserRound,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { PageHeader } from "@/components/page-header";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useActiveTabInView } from "@/hooks/use-active-tab-in-view";
import { useRouter } from "@/i18n/navigation";
import { useSession } from "@/lib/auth-client";
import type { WorkingHours } from "@/lib/user-display";
import { getAllowanceQuery } from "@/web/api/assistant";
import { getAccountQuery } from "@/web/api/profile";
import { useBootstrap, useMe } from "@/web/api/session";
import { loaderQuery } from "@/web/query-client";
import { ChangePasswordForm } from "./-components/account/change-password-form";
import { ConnectedApps } from "./-components/account/connected-apps";
import { NotificationsTab } from "./-components/account/notifications-tab";
import { PasskeysList } from "./-components/account/passkeys-list";
import { ProfileForm } from "./-components/account/profile-form";
import { SessionsList } from "./-components/account/sessions-list";
import { TwoFactorCard } from "./-components/account/two-factor-card";
import { UsageCard } from "./-components/account/usage-card";

type AccountTab =
  | "profile"
  | "security"
  | "sessions"
  | "notifications"
  | "connected-apps"
  | "usage";

export const Route = createFileRoute("/$locale/_app/account/")({
  validateSearch: (search: Record<string, unknown>): { tab?: AccountTab } => ({
    tab:
      search.tab === "security" ||
      search.tab === "sessions" ||
      search.tab === "notifications" ||
      search.tab === "connected-apps" ||
      search.tab === "usage"
        ? search.tab
        : undefined,
  }),
  loader: async ({ context: { queryClient } }) => {
    // The allowance only decides whether the Usage tab shows: warm it without
    // waiting, so a slow or failing call cannot hold up or break the page.
    void queryClient.prefetchQuery(getAllowanceQuery());
    await loaderQuery(queryClient, getAccountQuery());
  },
  component: AccountPage,
});

function AccountPage() {
  const { tab } = Route.useSearch();
  const t = useTranslations("account");
  const tPasskeys = useTranslations("account.passkeys");
  const router = useRouter();
  const me = useMe();
  const { appTimeZone } = useBootstrap();
  const account = useSuspenseQuery(getAccountQuery()).data;
  // The sessions list marks the row for this browser; its token is
  // better-auth's, and it changes when the password change revokes the others.
  const { data: authSession } = useSession();

  // The Usage tab exists only while the Assistant is on for the instance.
  const allowance = useQuery(getAllowanceQuery());
  const assistantEnabled = allowance.data?.enabled ?? false;
  // ?tab=usage waits for the allowance; once it is known to be off (or failed)
  // the page shows Profile.
  const value =
    tab === "usage" && !allowance.isPending && !assistantEnabled
      ? "profile"
      : (tab ?? "profile");
  const stripRef = useActiveTabInView<HTMLDivElement>(value);
  if (!me) return null;
  const { user } = me;
  // The server refuses an impersonation every sign-in method and session of
  // the person (lib/auth-impersonation).
  const impersonationNotice = me.session.impersonated ? (
    <p className="text-sm text-muted-foreground">{t("impersonated")}</p>
  ) : null;

  return (
    <>
      <PageHeader title={t("title")} subtitle={t("subtitle")} />

      <Tabs
        value={value}
        onValueChange={(next) =>
          router.replace(
            next === "profile" ? "/account" : `/account?tab=${next}`
          )
        }
        className="gap-6 max-w-3xl w-full"
      >
        {/* On a narrow page the strip scrolls, not the page. The padding keeps
            the active tab's line inside the scroll box; the margin takes it
            back, so the gap below stays the same. */}
        <div ref={stripRef} className="-mb-1.5 overflow-x-auto pb-1.5">
          <TabsList variant="line">
            <TabsTrigger value="profile">
              <UserRound className="size-4" />
              {t("tabs.profile")}
            </TabsTrigger>
            <TabsTrigger value="security">
              <KeyRound className="size-4" />
              {t("tabs.security")}
            </TabsTrigger>
            <TabsTrigger value="sessions">
              <Monitor className="size-4" />
              {t("tabs.sessions")}
            </TabsTrigger>
            <TabsTrigger value="notifications">
              <Bell className="size-4" />
              {t("tabs.notifications")}
            </TabsTrigger>
            <TabsTrigger value="connected-apps">
              <Plug className="size-4" />
              {t("tabs.connectedApps")}
            </TabsTrigger>
            {assistantEnabled && (
              <TabsTrigger value="usage">
                <ChartNoAxesColumn className="size-4" />
                {t("tabs.usage")}
              </TabsTrigger>
            )}
          </TabsList>
        </div>

        <TabsContent value="profile" className="flex flex-col gap-6">
          <Card>
            <CardHeader>
              <CardTitle>{t("profile.title")}</CardTitle>
              <CardDescription>{t("profile.description")}</CardDescription>
            </CardHeader>
            <CardContent>
              <ProfileForm
                user={{
                  id: user.id,
                  name: user.name,
                  preferredName: user.preferredName ?? null,
                  email: user.email,
                  image: user.image ?? null,
                  title: user.title ?? null,
                  bio: user.bio ?? null,
                  timezone: user.timezone ?? null,
                  workingHours: (user.workingHours ??
                    null) as WorkingHours | null,
                }}
                appTimeZone={appTimeZone}
                hasMicrosoft={account.hasMicrosoftAccount}
              />
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="security" className="flex flex-col gap-6">
          {impersonationNotice ?? (
            <>
              <TwoFactorCard hasPassword={account.hasPassword} />
              <Card>
                <CardHeader>
                  <CardTitle>{tPasskeys("title")}</CardTitle>
                  <CardDescription>{tPasskeys("description")}</CardDescription>
                </CardHeader>
                <CardContent>
                  <PasskeysList />
                </CardContent>
              </Card>
              <Card>
                <CardHeader>
                  <CardTitle>{t("security.title")}</CardTitle>
                  <CardDescription>{t("security.description")}</CardDescription>
                </CardHeader>
                <CardContent>
                  <ChangePasswordForm />
                </CardContent>
              </Card>
            </>
          )}
        </TabsContent>

        <TabsContent value="sessions">
          {impersonationNotice ?? (
            <Card>
              <CardHeader>
                <CardTitle>{t("sessions.title")}</CardTitle>
                <CardDescription>{t("sessions.description")}</CardDescription>
              </CardHeader>
              <CardContent>
                {authSession ? (
                  <SessionsList currentToken={authSession.session.token} />
                ) : (
                  <div className="flex items-center justify-center py-10 text-muted-foreground">
                    <Spinner className="size-5" />
                  </div>
                )}
              </CardContent>
            </Card>
          )}
        </TabsContent>

        <TabsContent value="notifications">
          <NotificationsTab
            userId={me.user.id}
            impersonated={me.session.impersonated}
          />
        </TabsContent>

        <TabsContent value="connected-apps" className="flex flex-col gap-6">
          <ConnectedApps />
        </TabsContent>

        {assistantEnabled && (
          <TabsContent value="usage">
            <UsageCard />
          </TabsContent>
        )}
      </Tabs>
    </>
  );
}
