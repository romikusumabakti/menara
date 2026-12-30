import { ChevronRight } from "lucide-react";
import { useFormatter, useTranslations } from "use-intl";
import { EnvironmentFavoriteButton } from "@/components/environment-favorite-button";
import { EnvironmentRunning } from "@/components/environment-running";
import {
  EnvironmentHostLink,
  urlHost,
} from "@/components/nav/environment-host";
import { EnvironmentOwner } from "@/components/nav/environment-owner";
import { EnvironmentStatusDot } from "@/components/nav/environment-status-dot";
import { RelativeTime } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { TooltipHint } from "@/components/ui/tooltip";
import { useFavoriteEnvironments } from "@/hooks/use-environment-favorites";
import { Link } from "@/i18n/navigation";
import type { EnvironmentSummaryWithOwner } from "@/lib/db/schema";
import { DATE_TIME } from "@/lib/format-date";
import { latestStop } from "@/lib/health/status";
import { compareEnvironments } from "@/lib/nav-path";
import { cn } from "@/lib/utils";
import type { EnvironmentRunningItem } from "@/web/api/environments";
import type { EnvironmentActivity } from "@/web/api/runs";

/** getProjectRunningQuery's result: what each environment runs, by its id. */
type RunningResult = {
  isPending: boolean;
  data?: Record<string, EnvironmentRunningItem[]>;
};

/** One project's environments as aligned rows, in kind order unless `presorted`. */
export function EnvironmentRowList({
  environments,
  projectKey,
  lastActivity,
  presorted = false,
  running,
}: {
  environments: readonly EnvironmentSummaryWithOwner[];
  projectKey: string;
  lastActivity: Record<string, EnvironmentActivity | null>;
  /** Render in the given order instead of kind order. */
  presorted?: boolean;
  /** With it, each row shows the version its environment runs. */
  running?: RunningResult;
}) {
  return (
    <ul className="flex flex-col divide-y">
      {(presorted
        ? environments
        : [...environments].sort(compareEnvironments)
      ).map((env) => (
        <li key={env.id}>
          <EnvironmentRow
            env={env}
            projectKey={projectKey}
            activity={lastActivity[env.id] ?? null}
            running={running}
          />
        </li>
      ))}
    </ul>
  );
}

/**
 * The environment row's grid from @5xl/page (dot, name, DB type, DB name,
 * owner, activity). Shared with the Projects page skeleton so the rows do not
 * jump.
 */
export const ENV_ROW_GRID =
  "@5xl/page:grid @5xl/page:grid-cols-[0.875rem_minmax(0,1fr)_5.5rem_10rem_10rem_9rem]";

/** The grid with the running version in place of the DB type. */
export const ENV_ROW_RUNNING_GRID =
  "@5xl/page:grid @5xl/page:grid-cols-[0.875rem_minmax(0,1fr)_7.5rem_10rem_10rem_9rem]";

export function EnvironmentRow({
  env,
  projectKey,
  activity,
  running,
}: {
  env: EnvironmentSummaryWithOwner;
  projectKey: string;
  activity: EnvironmentActivity | null;
  running?: RunningResult;
}) {
  const t = useTranslations("home");
  const tDash = useTranslations("dashboard");
  const tKinds = useTranslations("environmentKinds");
  const format = useFormatter();
  const favorite = useFavoriteEnvironments().some(
    (f) => f.environmentId === env.id
  );

  // Whoever stopped it on purpose most recently, by name when it is the owner
  // the row has.
  const stoppedById = latestStop(env.health)?.byUserId;
  const stoppedBy =
    stoppedById && env.owner?.id === stoppedById ? env.owner.name : undefined;

  // The name link stretches over the whole row (after:inset-0), so the row is
  // one click target; the host link, the status dot and the activity text sit above it
  // (z-10) and keep their own hover/click (the dot links to the same place); decorative
  // icons are pointer-events-none so a hover transform can't lift them over it.
  //
  // Below @5xl/page the row is a flex line with a stacked detail line. From
  // @5xl/page it is a grid: the two wrappers become `contents` so the name
  // line, DB type, DB name, owner and activity are direct cells of fixed
  // tracks, aligned across every row (a missing value renders an empty cell to
  // keep the columns).
  const dbType = env.dbType ? tDash(`dbTypes.${env.dbType}`) : null;
  return (
    <div
      className={`group relative flex items-center gap-3 px-4 py-2.5 hover:bg-accent/50 transition-colors ${running ? ENV_ROW_RUNNING_GRID : ENV_ROW_GRID}`}
    >
      <EnvironmentStatusDot
        health={env.health ?? null}
        activity={activity ?? null}
        stoppedBy={stoppedBy}
        href={`/${projectKey}/${env.slug}`}
      />
      <span className="flex flex-col min-w-0 flex-1 gap-0.5 @5xl/page:contents">
        <span className="flex items-center gap-2 min-w-0">
          <Link
            href={`/${projectKey}/${env.slug}`}
            // With a host beside it the name keeps up to 60% and the host
            // takes the rest; alone it may use the whole cell.
            className={cn(
              urlHost(env.url) ? "max-w-[60%] shrink-0" : "min-w-0",
              "text-sm truncate after:absolute after:inset-0 focus:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
            )}
          >
            {env.name}
          </Link>
          <EnvironmentHostLink url={env.url} />
          {env.kind ? (
            <Badge variant="outline" className="text-[10px] uppercase shrink-0">
              {tKinds(env.kind)}
            </Badge>
          ) : null}
        </span>
        <span className="flex items-center gap-2 text-xs text-muted-foreground min-w-0 @5xl/page:contents">
          {running && (
            <EnvironmentRunning
              items={running.isPending ? "loading" : running.data?.[env.id]}
              href={`/${projectKey}/${env.slug}`}
            />
          )}
          {dbType ? (
            // Beside a running version it moves into the DB name's title.
            <span
              className={cn(
                "shrink-0 @5xl/page:truncate",
                running && "@5xl/page:hidden"
              )}
            >
              {dbType}
            </span>
          ) : (
            !running && <span className="hidden @5xl/page:block" />
          )}
          {env.dbName ? (
            <code
              title={
                running && dbType ? `${dbType} · ${env.dbName}` : env.dbName
              }
              className="font-mono truncate"
            >
              {env.dbName}
            </code>
          ) : (
            <span className="hidden @5xl/page:block" />
          )}
          {env.owner ? (
            <span
              title={env.owner.name}
              className="hidden min-w-0 items-center gap-1 sm:flex"
            >
              <span aria-hidden className="@5xl/page:hidden">
                ·
              </span>
              <EnvironmentOwner owner={env.owner} />
            </span>
          ) : (
            <span className="hidden @5xl/page:block" />
          )}
        </span>
      </span>
      {/* The star follows the activity text, whose width varies per row, so it
          lines up across rows (next to the chevron) at every width. */}
      <span className="contents @5xl/page:flex @5xl/page:items-center @5xl/page:justify-end @5xl/page:gap-3">
        <TooltipHint
          label={
            activity
              ? t("lastRun", {
                  time: format.dateTime(new Date(activity.runAt), DATE_TIME),
                })
              : t("noRuns")
          }
        >
          {/* Above the stretched row link so it is hoverable; it links to the
              same place, so a click still opens the row (as the status dot). */}
          <Link
            href={`/${projectKey}/${env.slug}`}
            tabIndex={-1}
            className={cn(
              "relative z-10 text-xs shrink-0 hidden sm:inline @5xl/page:min-w-0 @5xl/page:shrink @5xl/page:truncate",
              activity?.status === "failed"
                ? "text-destructive"
                : "text-muted-foreground"
            )}
          >
            {activity?.status === "failed" &&
              `${t("runFailed", { kind: activity.kind ?? "other" })} · `}
            {activity ? <RelativeTime date={activity.runAt} /> : t("noRuns")}
          </Link>
        </TooltipHint>
        <EnvironmentFavoriteButton environmentId={env.id} favorite={favorite} />
        <ChevronRight className="pointer-events-none size-4 text-muted-foreground shrink-0 transition-transform group-hover:translate-x-0.5" />
      </span>
    </div>
  );
}
