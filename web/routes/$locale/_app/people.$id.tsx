import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import {
  Mail,
  MessageSquare,
  Pencil,
  Settings,
  SquareArrowUpRightExit,
} from "lucide-react";
import { useFormatter, useTranslations } from "use-intl";
import { CopyButton } from "@/components/copy-button";
import { RelativeTime, useRelativeTimeText } from "@/components/relative-time";
import { PageHeaderSkeleton } from "@/components/skeletons/page-header-skeleton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { LocalTime } from "@/components/user/local-time";
import { UserAvatar } from "@/components/user/user-avatar";
import { Link } from "@/i18n/navigation";
import { DATE_ONLY, DATE_TIME } from "@/lib/format-date";
import { qualifiedEnvName } from "@/lib/nav-path";
import { teamsChatUrl } from "@/lib/people/links";
import { canOrg, normalizeOrgRole } from "@/lib/permissions";
import { uuidSchema } from "@/lib/validation";
import { useMe } from "@/web/api/session";
import { getPersonQuery } from "@/web/api/users";
import { orNotFound } from "@/web/project-guard";
import {
  ProfileOpenIssuesCard,
  ProfileProjectsCard,
} from "./-components/people/profile-lists";

const RUN_STATUS_KEYS = {
  started: "statusRunning",
  success: "statusSuccess",
  failed: "statusFailed",
} as const;

export const Route = createFileRoute("/$locale/_app/people/$id")({
  beforeLoad: ({ params: { id } }) => {
    if (!uuidSchema.safeParse(id).success) throw notFound();
  },
  // The endpoint answers 404 for an unknown user and for one the caller may
  // not see (a deactivated account), as the page did.
  loader: async ({ params: { id }, context: { queryClient } }) => {
    await orNotFound(queryClient.query(getPersonQuery(id)));
  },
  pendingComponent: PersonPending,
  component: PersonPage,
});

function PersonPending() {
  return (
    <div className="flex max-w-4xl flex-col gap-6">
      <PageHeaderSkeleton withAction={false} />
      <div className="flex gap-4 rounded-xl border p-4">
        <Skeleton className="size-32 shrink-0 rounded-full" />
        <div className="flex flex-1 flex-col gap-2">
          <Skeleton className="h-5 w-24" />
          <Skeleton className="h-5 w-56" />
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-4 w-full max-w-md" />
        </div>
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <Skeleton className="h-40 rounded-xl" />
        <Skeleton className="h-40 rounded-xl" />
      </div>
      <Skeleton className="h-48 rounded-xl" />
    </div>
  );
}

function PersonPage() {
  const { id } = Route.useParams();
  const { card, projects, openIssues, runs, meta } = useSuspenseQuery(
    getPersonQuery(id)
  ).data;
  const me = useMe();
  const t = useTranslations("people");
  const tRole = useTranslations("users.role");
  const tHistory = useTranslations("history");
  const format = useFormatter();
  const relativeTimeText = useRelativeTimeText();
  const isMe = me?.user.id === id;
  const canManage = canOrg(me?.orgRole, { user: ["update"] });

  return (
    <div className="flex max-w-4xl flex-col gap-6">
      <Card>
        <CardContent className="flex flex-col gap-4 sm:flex-row sm:items-start">
          <UserAvatar user={card} size="xl" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className="flex flex-col gap-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-2xl font-semibold tracking-tight">
                  {card.name}
                </h1>
                <Badge variant="outline">
                  {tRole(normalizeOrgRole(card.role))}
                </Badge>
                {card.deactivated && (
                  <Badge variant="secondary">{t("deactivated")}</Badge>
                )}
              </div>
              {card.title && (
                <p className="text-muted-foreground">{card.title}</p>
              )}
            </div>
            {card.status && (
              <p>
                {card.status.emoji} {card.status.text}
                {card.status.expiresAt && (
                  <span className="text-muted-foreground">
                    {" · "}
                    {t("until", {
                      date: format.dateTime(
                        new Date(card.status.expiresAt),
                        DATE_TIME
                      ),
                    })}
                  </span>
                )}
              </p>
            )}
            <div className="text-sm">
              <LocalTime
                timeZone={card.timeZone}
                workingHours={card.workingHours}
              />
            </div>
            {card.bio && (
              <p className="whitespace-pre-line text-sm">{card.bio}</p>
            )}
            {isMe && (!card.bio || !card.workingHours) && (
              <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                {!card.bio && (
                  <Link
                    href="/account?tab=profile"
                    className="text-primary underline-offset-2 hover:underline"
                  >
                    {t("addBio")}
                  </Link>
                )}
                {!card.workingHours && (
                  <Link
                    href="/account?tab=profile"
                    className="text-primary underline-offset-2 hover:underline"
                  >
                    {t("setWorkingHours")}
                  </Link>
                )}
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              {t("memberSince", {
                date: format.dateTime(new Date(meta.createdAt), DATE_ONLY),
              })}
              {" · "}
              {meta.lastActiveAt ? (
                <span
                  title={format.dateTime(
                    new Date(meta.lastActiveAt),
                    DATE_TIME
                  )}
                >
                  {t("lastActive", {
                    ago: relativeTimeText(meta.lastActiveAt),
                  })}
                </span>
              ) : (
                t("neverActive")
              )}
            </p>
            <p className="flex items-center gap-1 text-sm text-muted-foreground">
              <span className="truncate">{card.email}</span>
              <CopyButton value={card.email} label={t("copyEmail")} />
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                nativeButton={false}
                render={<a href={`mailto:${card.email}`} />}
              >
                <Mail />
                {t("email")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                nativeButton={false}
                render={
                  <a
                    href={teamsChatUrl(card.email)}
                    target="_blank"
                    rel="noreferrer"
                  />
                }
              >
                <MessageSquare />
                {t("teams")}
              </Button>
              {card.jiraUrl && (
                <Button
                  size="sm"
                  variant="outline"
                  nativeButton={false}
                  render={
                    <a href={card.jiraUrl} target="_blank" rel="noreferrer" />
                  }
                >
                  <SquareArrowUpRightExit />
                  {t("jira")}
                </Button>
              )}
              {isMe && (
                <Button
                  size="sm"
                  nativeButton={false}
                  render={<Link href="/account?tab=profile" />}
                >
                  <Pencil />
                  {t("editProfile")}
                </Button>
              )}
              {canManage && !isMe && (
                <Button
                  size="sm"
                  variant="ghost"
                  nativeButton={false}
                  render={<Link href="/admin/users" />}
                >
                  <Settings />
                  {t("manage")}
                </Button>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <ProfileProjectsCard projects={projects} />
        <ProfileOpenIssuesCard userId={id} openIssues={openIssues} />
      </div>
      <Card>
        <CardHeader>
          <CardTitle>{t("recentRuns")}</CardTitle>
        </CardHeader>
        <CardContent>
          {runs.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("noRuns")}</p>
          ) : (
            <ul className="flex flex-col gap-2 text-sm">
              {runs.map((r) => (
                <li key={r.id} className="flex items-center gap-2">
                  <Badge
                    variant={
                      r.status === "failed" ? "destructive" : "secondary"
                    }
                  >
                    {tHistory(
                      RUN_STATUS_KEYS[
                        r.status as keyof typeof RUN_STATUS_KEYS
                      ] ?? "statusRunning"
                    )}
                  </Badge>
                  <Link
                    href={`/${r.environment.project.key}/${r.environment.slug}/history`}
                    className="truncate hover:underline"
                  >
                    {qualifiedEnvName(
                      r.environment.name,
                      r.environment.project.name
                    )}{" "}
                    · {r.description}
                  </Link>
                  <span className="ms-auto shrink-0 text-muted-foreground">
                    <RelativeTime date={r.runAt} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
