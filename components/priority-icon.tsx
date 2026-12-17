import { SquareExclamationPoint } from "lucide-react";
import { useTranslations } from "use-intl";
import type { Priority } from "@/components/issues-board";
import { cn } from "@/lib/utils";

/** Filled bars out of three; urgent has its own glyph instead. */
const BARS: Record<Exclude<Priority, "urgent">, number> = {
  low: 1,
  medium: 2,
  high: 3,
};

/**
 * A priority as the issue trackers draw it: ascending bars for low / medium /
 * high and an exclamation square for urgent. The shape carries the level (not
 * only a color), and the icon is named by the priority (`role="img"`). Pass
 * `decorative` where the priority's name is printed right beside it.
 */
export function PriorityIcon({
  priority,
  decorative = false,
  className,
}: {
  priority: Priority;
  decorative?: boolean;
  className?: string;
}) {
  const t = useTranslations("issues");
  const a11y = decorative
    ? ({ "aria-hidden": true } as const)
    : ({ role: "img", "aria-label": t(`priority.${priority}`) } as const);
  if (priority === "urgent") {
    return (
      <span
        {...a11y}
        data-slot="priority-icon"
        data-priority="urgent"
        className={cn(
          "inline-flex size-4 shrink-0 items-center justify-center text-destructive",
          className
        )}
      >
        <SquareExclamationPoint className="size-4" aria-hidden />
      </span>
    );
  }
  const filled = BARS[priority];
  return (
    <span
      {...a11y}
      data-slot="priority-icon"
      data-priority={priority}
      className={cn(
        "inline-flex size-4 shrink-0 items-end justify-center gap-px pb-0.5 text-foreground",
        className
      )}
    >
      {[1, 2, 3].map((bar) => (
        <span
          key={bar}
          data-filled={bar <= filled}
          style={{ height: `${bar * 4}px` }}
          className={cn(
            "w-1 rounded-[1px]",
            bar <= filled ? "bg-current" : "bg-current opacity-25"
          )}
        />
      ))}
    </span>
  );
}
