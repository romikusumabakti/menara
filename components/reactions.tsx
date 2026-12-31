import { FaceSlightlySmilingPlus } from "lucide-react";
import * as React from "react";
import { useFormatter, useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { TooltipHint } from "@/components/ui/tooltip";
import type { ReactionSummary } from "@/lib/chat/types";
import { cn } from "@/lib/utils";

// The reactions of a comment or a chat message, without how they are saved.

// frimousse and its picker load on the first open only.
const ReactionPicker = React.lazy(() => import("./reaction-picker"));

/** The reactions after the viewer adds or takes back `emoji`, as the server will answer. */
export function toggledReactions(
  reactions: readonly ReactionSummary[],
  emoji: string,
  add: boolean,
  viewerName: string
): ReactionSummary[] {
  const current = reactions.find((r) => r.emoji === emoji);
  if (add) {
    if (current?.mine) return [...reactions];
    if (!current) {
      return [
        ...reactions,
        { emoji, count: 1, mine: true, names: [viewerName] },
      ];
    }
    return reactions.map((r) =>
      r === current
        ? {
            ...r,
            count: r.count + 1,
            mine: true,
            names: [...r.names, viewerName],
          }
        : r
    );
  }
  if (!current?.mine) return [...reactions];
  if (current.count <= 1) return reactions.filter((r) => r !== current);
  const at = current.names.lastIndexOf(viewerName);
  return reactions.map((r) =>
    r === current
      ? {
          ...r,
          count: r.count - 1,
          mine: false,
          names: r.names.filter((_, i) => i !== at),
        }
      : r
  );
}

/**
 * The pills: emoji and count, pressed when the viewer reacted, the reactors'
 * names on hover. Clicking one adds or takes back the viewer's reaction;
 * without `onToggle` they only show.
 */
export function ReactionPills({
  reactions,
  onToggle,
}: {
  reactions: readonly ReactionSummary[];
  onToggle?: (emoji: string, add: boolean) => void;
}) {
  const t = useTranslations("issues");
  const format = useFormatter();
  return reactions.map((r) => {
    const label =
      r.names.length > 0
        ? t("reactedBy", {
            names: format.list(r.names, { type: "conjunction" }),
            emoji: r.emoji,
            count: r.names.length,
          })
        : r.emoji;
    const content = (
      <>
        <span aria-hidden className="text-sm leading-none">
          {r.emoji}
        </span>
        {r.count}
      </>
    );
    if (!onToggle) {
      return (
        <span
          key={r.emoji}
          role="img"
          aria-label={label}
          title={label}
          className="inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs font-medium tabular-nums"
        >
          {content}
        </span>
      );
    }
    return (
      <TooltipHint key={r.emoji} label={label}>
        <Button
          size="xs"
          variant="outline"
          aria-pressed={r.mine}
          aria-label={label}
          data-slot="reaction-pill"
          className={cn(
            "rounded-full px-2 tabular-nums",
            r.mine &&
              "border-primary/40 bg-primary/10 text-primary hover:bg-primary/15"
          )}
          onClick={() => onToggle(r.emoji, !r.mine)}
        >
          {content}
        </Button>
      </TooltipHint>
    );
  });
}

/** The add-reaction button and the emoji picker it opens. */
export function AddReaction({
  open,
  onOpenChange,
  onPick,
  anchor,
  finalFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (emoji: string) => void;
  /** Where the picker opens when it is not at the button. */
  anchor?: React.ComponentProps<typeof PopoverContent>["anchor"];
  finalFocus?: React.ComponentProps<typeof PopoverContent>["finalFocus"];
}) {
  const t = useTranslations("issues");
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <TooltipHint label={t("addReaction")}>
        <PopoverTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t("addReaction")}
              className="rounded-full text-muted-foreground"
            />
          }
        >
          <FaceSlightlySmilingPlus />
        </PopoverTrigger>
      </TooltipHint>
      <PopoverContent
        align="start"
        anchor={anchor}
        finalFocus={finalFocus}
        className="w-fit gap-0 p-0"
      >
        <React.Suspense
          fallback={
            // The picker's own size, so the popover does not shrink when it
            // lands: its 8 columns of size-8 emoji plus the rows' px-1
            // (16.5rem) and, in a scroller like its list, the scrollbar's
            // gutter (none with overlay scrollbars).
            <div className="h-80 overflow-y-auto [scrollbar-gutter:stable]">
              <div className="flex h-full w-66 items-center justify-center">
                <Spinner />
              </div>
            </div>
          }
        >
          <ReactionPicker onSelect={onPick} />
        </React.Suspense>
      </PopoverContent>
    </Popover>
  );
}
