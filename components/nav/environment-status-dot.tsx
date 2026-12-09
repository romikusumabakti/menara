import { CircleCheck, CircleExclamationPoint } from "lucide-react";
import type * as React from "react";
import { useTranslations } from "use-intl";
import { useRelativeTimeText } from "@/components/relative-time";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Link } from "@/i18n/navigation";
import type { EnvironmentActivity } from "@/web/api/runs";

/**
 * An environment's last-run status (running, failed, succeeded, never run)
 * as an icon with a tooltip. The tooltip trigger sits above a stretched row
 * or card link (z-10) so it stays hoverable; with `href` (the row's target)
 * it is itself a link there, so a click on it still opens the row. It stays
 * out of the tab order: the row's own link is the one keyboard stop.
 */
export function EnvironmentStatusDot({
  activity,
  href,
}: {
  activity: EnvironmentActivity | null;
  href?: string;
}) {
  const t = useTranslations("home");
  const relativeText = useRelativeTimeText();
  const status = activity?.status ?? null;

  let icon: React.ReactNode;
  let label: string | null = null;
  if (activity && status === "started") {
    icon = <Spinner className="size-3.5 text-primary shrink-0" aria-hidden />;
    label = t("statusRunning");
  } else if (activity && status === "failed") {
    icon = (
      <CircleExclamationPoint className="size-3.5 text-destructive shrink-0" />
    );
    label = t("statusFailed", { relative: relativeText(activity.runAt) });
  } else if (activity && status === "success") {
    icon = <CircleCheck className="size-3.5 text-success shrink-0" />;
    label = t("statusSucceeded", { relative: relativeText(activity.runAt) });
  } else {
    icon = (
      <span className="size-3.5 shrink-0 flex items-center justify-center">
        <span className="size-1.5 rounded-full bg-muted-foreground/40" />
      </span>
    );
  }
  // No run yet: nothing to explain, so no tooltip.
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
