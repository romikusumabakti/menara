import {
  CircleCheck,
  CircleDashed,
  CircleExclamationPoint,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import { TooltipHint } from "@/components/ui/tooltip";
import type { TargetStatus } from "@/lib/deploy/target-status";

/**
 * A deploy target's status (lib/deploy/target-status): Live, Failed,
 * Deploying or Not deployed. A failure while an older version still runs
 * names that version in a tooltip.
 */
export function TargetStatusBadge({ status }: { status: TargetStatus }) {
  const t = useTranslations("deploys");
  switch (status.kind) {
    case "live":
      return (
        <Badge className="border-transparent bg-success/15 text-success">
          <CircleCheck data-icon="inline-start" />
          {t("row.live")}
        </Badge>
      );
    case "deploying":
      return (
        <Badge variant="secondary">
          <Spinner data-icon="inline-start" aria-hidden />
          {t("row.deployingNoTime")}
        </Badge>
      );
    case "failed": {
      const label = t("row.failed");
      if (!status.liveTag) {
        return (
          <Badge variant="destructive">
            <CircleExclamationPoint data-icon="inline-start" />
            {label}
          </Badge>
        );
      }
      const note = t("liveNote", { tag: status.liveTag });
      return (
        <TooltipHint label={note}>
          <Badge
            variant="destructive"
            tabIndex={0}
            aria-label={`${label}, ${note}`}
          >
            <CircleExclamationPoint data-icon="inline-start" />
            {label}
          </Badge>
        </TooltipHint>
      );
    }
    default:
      return (
        <Badge variant="outline" className="text-muted-foreground">
          <CircleDashed data-icon="inline-start" />
          {t("row.never")}
        </Badge>
      );
  }
}
