import { useTranslations } from "use-intl";
import { STATUS_DOT, type Status } from "@/components/issues-board";
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Link } from "@/i18n/navigation";
import { issueKey } from "@/lib/issue-key";
import { cn } from "@/lib/utils";
import type { getPerson } from "@/web/api/users";

type Person = Awaited<ReturnType<typeof getPerson>>;

// Both side-by-side lists show this many rows (projects collapse behind
// "Show all", issues link to the filtered list) so the two cards stay level.
const LIST_ROWS = 8;

// Same look as Home's "View all (N)": a quiet header action, not body text.
const MORE_LINK =
  "text-xs font-normal text-muted-foreground hover:text-foreground";

/** A person's projects, the first rows shown and the rest behind Show all. */
export function ProfileProjectsCard({
  projects,
}: {
  projects: Person["projects"];
}) {
  const t = useTranslations("people");
  const shown = projects.slice(0, LIST_ROWS);
  const more = projects.slice(LIST_ROWS);
  const item = (p: Person["projects"][number]) => (
    <li key={p.id} className="flex items-center justify-between gap-2">
      <Link href={`/${p.key}`} className="truncate hover:underline">
        {p.name}
      </Link>
    </li>
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("projects")}</CardTitle>
      </CardHeader>
      <CardContent>
        {projects.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t("noSharedProjects")}
          </p>
        ) : (
          <>
            <ul className="flex flex-col gap-2 text-sm">{shown.map(item)}</ul>
            {more.length > 0 && (
              <details className="group mt-2">
                <summary
                  className={cn(
                    "cursor-pointer list-none group-open:hidden",
                    MORE_LINK
                  )}
                >
                  {t("showAllProjects", { count: projects.length })}
                </summary>
                <ul className="flex flex-col gap-2 text-sm">
                  {more.map(item)}
                </ul>
              </details>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** A person's open issues, with status as dot + label like Home and Issues. */
export function ProfileOpenIssuesCard({
  userId,
  openIssues,
}: {
  userId: string;
  openIssues: Person["openIssues"];
}) {
  const t = useTranslations("people");
  const tIssues = useTranslations("issues");

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("openIssues", { count: openIssues.total })}</CardTitle>
        {openIssues.total > openIssues.items.length && (
          <CardAction>
            <Link href={`/issues?assignee=${userId}`} className={MORE_LINK}>
              {t("viewAllIssues")}
            </Link>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {openIssues.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("noOpenIssues")}</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {openIssues.items.map((i) => (
              <li key={i.id} className="flex items-center gap-2 text-sm">
                <Link
                  href={`/${i.projectKey}/issues/${i.number}`}
                  className="font-mono text-muted-foreground hover:underline"
                >
                  {issueKey(i)}
                </Link>
                <span className="truncate">{i.title}</span>
                <span className="ms-auto flex shrink-0 items-center gap-2 text-muted-foreground">
                  <span
                    className={cn(
                      "size-2 rounded-full",
                      STATUS_DOT[i.status as Status]
                    )}
                  />
                  {tIssues(`status.${i.status as Status}`)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
