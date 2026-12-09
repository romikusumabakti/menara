import { useSuspenseQuery } from "@tanstack/react-query";
import {
  ArrowDownRight,
  ArrowUpRight,
  CircleCheck,
  CircleExclamationPoint,
  Clock,
  Database,
  DatabaseBackup,
  Minus,
  TrendingUp,
} from "lucide-react";
import { useFormatter, useNow, useTranslations } from "use-intl";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Sparkline } from "@/components/ui/sparkline";
import { Spinner } from "@/components/ui/spinner";
import { TooltipHint } from "@/components/ui/tooltip";
import { useRunErrorText } from "@/hooks/use-run-error-text";
import type { Run } from "@/lib/db/schema";
import { DATE_TIME } from "@/lib/format-date";
import { cn } from "@/lib/utils";
import { getEnvironmentKpisQuery, type KpiEntry } from "@/web/api/runs";

/**
 * The environment's KPIs as one compact strip: last backup, last restore and
 * last mock time (relative time and a status dot; the exact time and a
 * failure's coded error in a tooltip), then the 7-day activity.
 */
export function DashboardKpis({ environmentId }: { environmentId: string }) {
  const kpis = useSuspenseQuery(getEnvironmentKpisQuery(environmentId)).data;
  const t = useTranslations("dashboard.kpis");

  return (
    <KpiStrip>
      <RunKpi
        icon={Database}
        label={t("lastBackup")}
        entry={kpis.lastBackup}
        emptyText={t("never")}
      />
      <RunKpi
        icon={DatabaseBackup}
        label={t("lastRestore")}
        entry={kpis.lastRestore}
        emptyText={t("never")}
      />
      <RunKpi
        icon={Clock}
        label={t("lastMock")}
        entry={kpis.lastMock}
        emptyText={t("never")}
      />
      <ActivityKpi
        label={t("activity7d")}
        total={kpis.totalRuns7d}
        prevTotal={kpis.prevTotalRuns7d}
        daily={kpis.dailyRuns}
        runsLabel={t("runs")}
        successRate7d={kpis.successRate7d}
        successRateLabel={(pct) => t("successRate", { pct })}
        noCompletedLabel={t("noCompleted")}
        deltaUpLabel={t("deltaUp")}
        deltaDownLabel={t("deltaDown")}
        deltaFlatLabel={t("deltaFlat")}
        sparklineLabel={t("sparklineLabel")}
      />
    </KpiStrip>
  );
}

// One card, four items in a row (two by two on narrow screens), each item a
// fixed height so the skeleton and the data line up.
const ITEM =
  "flex h-20 min-w-0 flex-col justify-center gap-1 px-4 border-border/60 even:border-s nth-[n+3]:border-t lg:nth-[n+3]:border-t-0 lg:not-first:border-s";

function KpiStrip({ children }: { children: React.ReactNode }) {
  return (
    <Card>
      <CardContent className="p-0">
        <dl className="grid grid-cols-2 lg:grid-cols-4">{children}</dl>
      </CardContent>
    </Card>
  );
}

function KpiItem({
  icon: Icon,
  label,
  stacked = false,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  // Two value lines instead of one (the activity item).
  stacked?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div data-slot="kpi-item" className={ITEM}>
      <dt className="text-xs text-muted-foreground inline-flex items-center gap-1.5 truncate">
        <Icon className="size-3 shrink-0" />
        {label}
      </dt>
      <dd
        className={cn(
          "flex min-w-0",
          stacked ? "flex-col gap-0.5" : "items-center gap-2"
        )}
      >
        {children}
      </dd>
    </div>
  );
}

function RunKpi({
  icon,
  label,
  entry,
  emptyText,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  entry: KpiEntry;
  emptyText: string;
}) {
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  const runErrorText = useRunErrorText();
  if (!entry) {
    return (
      <KpiItem icon={icon} label={label}>
        <span className="text-sm text-muted-foreground italic">
          {emptyText}
        </span>
      </KpiItem>
    );
  }
  const runAt = new Date(entry.runAt);
  const exact = format.dateTime(runAt, DATE_TIME);
  const errorText = entry.status === "failed" ? runErrorText(entry) : "";
  return (
    <KpiItem icon={icon} label={label}>
      <TooltipHint
        label={
          <span className="flex flex-col gap-0.5">
            <span className="tabular-nums">{exact}</span>
            {errorText && <span>{errorText}</span>}
          </span>
        }
      >
        <button
          type="button"
          className="inline-flex min-w-0 items-center gap-2 rounded-sm text-start text-sm font-medium outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <StatusDot status={entry.status} />
          <time dateTime={runAt.toISOString()} className="truncate">
            {format.relativeTime(runAt, now)}
          </time>
        </button>
      </TooltipHint>
    </KpiItem>
  );
}

function ActivityKpi({
  label,
  total,
  prevTotal,
  daily,
  runsLabel,
  successRate7d,
  successRateLabel,
  noCompletedLabel,
  deltaUpLabel,
  deltaDownLabel,
  deltaFlatLabel,
  sparklineLabel,
}: {
  label: string;
  total: number;
  prevTotal: number;
  daily: number[];
  runsLabel: string;
  successRate7d: number | null;
  successRateLabel: (pct: number) => string;
  noCompletedLabel: string;
  deltaUpLabel: string;
  deltaDownLabel: string;
  deltaFlatLabel: string;
  sparklineLabel: string;
}) {
  // Delta direction: up when there's more activity this week than last,
  // down when less. When the prior window had zero runs we can't compute
  // a percentage — treat any new activity as "up" and silence the badge
  // otherwise (avoids "+Infinity%" or a misleading 0%).
  const diff = total - prevTotal;
  const direction = diff > 0 ? "up" : diff < 0 ? "down" : "flat";
  const showDelta = !(direction === "flat" && total === 0);
  const pct =
    prevTotal === 0
      ? total > 0
        ? null
        : 0
      : Math.round((diff / prevTotal) * 100);
  const successText =
    successRate7d === null ? noCompletedLabel : successRateLabel(successRate7d);
  return (
    <KpiItem icon={TrendingUp} label={label} stacked>
      <div
        data-slot="activity-line"
        className="flex min-w-0 items-center gap-2"
      >
        <span className="text-sm font-semibold tabular-nums">{total}</span>
        <span className="truncate text-xs text-muted-foreground">
          {runsLabel}
        </span>
        {showDelta && (
          <DeltaBadge
            direction={direction}
            diff={diff}
            pct={pct}
            upLabel={deltaUpLabel}
            downLabel={deltaDownLabel}
            flatLabel={deltaFlatLabel}
          />
        )}
      </div>
      <div
        data-slot="activity-line"
        className="flex min-w-0 items-center gap-2"
      >
        {total > 0 && (
          <Sparkline
            data={daily}
            width={48}
            height={16}
            className="shrink-0 text-primary"
            ariaLabel={sparklineLabel}
          />
        )}
        <span
          className="truncate text-xs text-muted-foreground tabular-nums"
          title={successText}
        >
          {successText}
        </span>
      </div>
    </KpiItem>
  );
}

function DeltaBadge({
  direction,
  diff,
  pct,
  upLabel,
  downLabel,
  flatLabel,
}: {
  direction: "up" | "down" | "flat";
  diff: number;
  pct: number | null;
  upLabel: string;
  downLabel: string;
  flatLabel: string;
}) {
  const Icon =
    direction === "up"
      ? ArrowUpRight
      : direction === "down"
        ? ArrowDownRight
        : Minus;
  const colorClass =
    direction === "up"
      ? "text-success"
      : direction === "down"
        ? "text-destructive"
        : "text-muted-foreground";
  const ariaLabel =
    direction === "up" ? upLabel : direction === "down" ? downLabel : flatLabel;
  // When the prior window was empty we can't render a percentage. Fall back
  // to the raw delta (e.g. "+3") so the number is still informative. The
  // text stays short ("0%" when flat); the sentence is the accessible name
  // and the hover title.
  const text =
    pct === null
      ? `${diff > 0 ? "+" : ""}${diff}`
      : `${pct > 0 ? "+" : ""}${pct}%`;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-0.5 text-xs tabular-nums",
        colorClass
      )}
      role="img"
      aria-label={ariaLabel}
      title={ariaLabel}
    >
      <Icon className="size-3" aria-hidden="true" />
      {text}
    </span>
  );
}

function StatusDot({ status }: { status: Run["status"] }) {
  if (status === "started") {
    return <Spinner className="size-3 text-primary shrink-0" aria-hidden />;
  }
  if (status === "failed") {
    return (
      <CircleExclamationPoint className="size-3 text-destructive shrink-0" />
    );
  }
  return <CircleCheck className="size-3 text-success shrink-0" />;
}

export function DashboardKpisSkeleton() {
  return (
    <KpiStrip>
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} data-slot="kpi-item" className={cn(ITEM, "gap-1.5")}>
          <Skeleton className="h-3 w-20" />
          <Skeleton className="h-4 w-28" />
        </div>
      ))}
    </KpiStrip>
  );
}
