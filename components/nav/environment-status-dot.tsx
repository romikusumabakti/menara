import { CheckCircle2, CircleAlert, Loader2 } from "lucide-react";
import type * as React from "react";
import { useTranslations } from "use-intl";
import { useRelativeTimeText } from "@/components/relative-time";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { EnvironmentActivity } from "@/web/api/runs";

/**
 * An environment's last-run status (running, failed, succeeded, never run)
 * as an icon with a tooltip. The tooltip trigger sits above a stretched row
 * or card link (z-10) so it stays hoverable.
 */
export function EnvironmentStatusDot({
  activity,
}: {
  activity: EnvironmentActivity | null;
}) {
  const t = useTranslations("home");
  const relativeText = useRelativeTimeText();
  const status = activity?.status ?? null;

  let icon: React.ReactNode;
  let label: string | null = null;
  if (activity && status === "started") {
    icon = <Loader2 className="size-3.5 text-primary animate-spin shrink-0" />;
    label = t("statusRunning");
  } else if (activity && status === "failed") {
    icon = <CircleAlert className="size-3.5 text-destructive shrink-0" />;
    label = t("statusFailed", { relative: relativeText(activity.runAt) });
  } else if (activity && status === "success") {
    icon = <CheckCircle2 className="size-3.5 text-success shrink-0" />;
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
          <span
            role="img"
            aria-label={label}
            className="relative z-10 shrink-0 flex"
          >
            {icon}
          </span>
        }
      />
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
