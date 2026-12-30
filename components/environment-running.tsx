import { useTranslations } from "use-intl";
import { Skeleton } from "@/components/ui/skeleton";
import { TooltipHint } from "@/components/ui/tooltip";
import { Link } from "@/i18n/navigation";
import type { TargetStatusKind } from "@/lib/deploy/target-status";
import { cn } from "@/lib/utils";
import type { EnvironmentRunningItem } from "@/web/api/environments";

// What needs attention comes first.
const SERIOUSNESS: Record<TargetStatusKind, number> = {
  failed: 0,
  deploying: 1,
  never: 2,
  live: 3,
};
const DOT: Record<TargetStatusKind, string> = {
  failed: "bg-destructive",
  deploying: "bg-primary motion-safe:animate-pulse",
  never: "bg-muted-foreground/40",
  live: "bg-success",
};
const LABEL = {
  failed: "failed",
  deploying: "deployingNoTime",
  never: "never",
  live: "live",
} as const satisfies Record<TargetStatusKind, string>;

/**
 * The version an environment runs, on its row: the most serious deploy
 * target's status and live tag, `+N` for the other versions, and every target
 * in the tooltip. Empty without targets or when the read failed. It links to
 * the row's target, as the row's other raised cells do, and stays out of the
 * tab order.
 */
export function EnvironmentRunning({
  items,
  href,
}: {
  items: readonly EnvironmentRunningItem[] | "loading" | undefined;
  href: string;
}) {
  const t = useTranslations("deploys.row");
  if (items === "loading") return <Skeleton className="h-4 w-20" />;
  const sorted = [...(items ?? [])].sort(
    (a, b) => SERIOUSNESS[a.status.kind] - SERIOUSNESS[b.status.kind]
  );
  const [first] = sorted;
  if (!first) return <span className="hidden @5xl/page:block" />;

  const { kind, liveTag } = first.status;
  const others = new Set(sorted.map((i) => i.status.liveTag)).size - 1;
  return (
    <TooltipHint
      label={
        <ul>
          {sorted.map((item) => (
            <li key={`${item.componentKey}:${item.serverId}`}>
              {[
                item.componentKey,
                item.status.liveTag,
                t(LABEL[item.status.kind]),
              ]
                .filter(Boolean)
                .join(" · ")}
            </li>
          ))}
        </ul>
      }
    >
      <Link
        href={href}
        tabIndex={-1}
        data-slot="running"
        data-status={kind}
        className="relative z-10 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
      >
        <span
          role="img"
          aria-label={t(LABEL[kind])}
          className={cn("size-1.5 shrink-0 rounded-full", DOT[kind])}
        />
        <span className={cn("truncate", liveTag && "font-mono")}>
          {liveTag ?? t(LABEL[kind])}
        </span>
        {others > 0 && <span className="shrink-0">+{others}</span>}
      </Link>
    </TooltipHint>
  );
}
