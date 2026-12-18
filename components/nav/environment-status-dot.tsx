import { CircleCheck, CircleX } from "lucide-react";
import type * as React from "react";
import { useTranslations } from "use-intl";
import {
  failingChecksText,
  problemChecks,
} from "@/components/health-check-label";
import { useRelativeTimeText } from "@/components/relative-time";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Link } from "@/i18n/navigation";
import { latestStop } from "@/lib/health/status";
import type { EnvironmentHealth } from "@/lib/health/types";
import type { EnvironmentActivity } from "@/web/api/runs";

/**
 * An environment's health as an icon with a tooltip: green check = up, red
 * cross = down, neutral dot = unknown, stopped on purpose or not monitored.
 * A run in progress shows the spinner whatever the health. The tooltip
 * trigger sits above a stretched row or card link (z-10) so it stays
 * hoverable; with `href` (the row's target) it is itself a link there, so a
 * click on it still opens the row. It stays out of the tab order: the row's
 * own link is the one keyboard stop.
 *
 * `stoppedBy` is the display name of whoever made the most recent stop on
 * purpose (`latestStop`), when the caller can resolve it.
 */
export function EnvironmentStatusDot({
  health,
  activity,
  href,
  stoppedBy,
}: {
  health: EnvironmentHealth | null;
  activity: EnvironmentActivity | null;
  href?: string;
  stoppedBy?: string;
}) {
  const t = useTranslations();
  const relativeText = useRelativeTimeText();

  let icon: React.ReactNode;
  let label: string | null = null;
  if (activity?.status === "started") {
    icon = <Spinner className="size-3.5 text-primary shrink-0" aria-hidden />;
    label = t("home.statusRunning");
  } else if (health?.status === "up") {
    icon = <CircleCheck className="size-3.5 text-success shrink-0" />;
    label = healthLabel(health);
  } else if (health?.status === "down") {
    icon = <CircleX className="size-3.5 text-destructive shrink-0" />;
    label = healthLabel(health);
  } else {
    icon = (
      <span className="size-3.5 shrink-0 flex items-center justify-center">
        <span className="size-1.5 rounded-full bg-muted-foreground/40" />
      </span>
    );
    if (health) label = healthLabel(health);
  }

  function healthLabel(h: EnvironmentHealth): string {
    const stop = h.status === "stopped" ? latestStop(h) : null;
    if (stop) {
      return [
        stoppedBy
          ? t("health.status.stoppedBy", { name: stoppedBy })
          : t("health.status.stoppedOnPurpose"),
        relativeText(stop.at),
      ].join(" · ");
    }
    const problems = failingChecksText(
      problemChecks(h.latest.checks),
      (key, values) => t(key as never, values as never)
    );
    return [
      t(`health.status.${h.status === "stopped" ? "unknown" : h.status}`),
      problems,
      t("health.checked", { relative: relativeText(h.checkedAt) }),
    ]
      .filter(Boolean)
      .join(" · ");
  }
  // Not monitored: nothing to explain, so no tooltip.
  if (!label) return icon;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          href ? (
            <Link
              href={href}
              tabIndex={-1}
              aria-label={label}
              className="relative z-10 shrink-0 flex"
            >
              {icon}
            </Link>
          ) : (
            <span
              role="img"
              aria-label={label}
              className="relative z-10 shrink-0 flex"
            >
              {icon}
            </span>
          )
        }
      />
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
