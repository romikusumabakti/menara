import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FaceSlightlySmilingPlus } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useFormatter, useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { TooltipHint } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  addCommentReaction,
  type IssueDetail,
  removeCommentReaction,
} from "@/web/api/issues";
import type { getMe } from "@/web/api/session";
import { ME_QUERY_KEY } from "@/web/query-client";

type Reaction = IssueDetail["comments"][number]["reactions"][number];

// frimousse and its picker load on the first open only.
const ReactionPicker = React.lazy(() => import("./reaction-picker"));

/** The issue detail entries' cache key prefix (getIssueDetailQuery). */
const DETAIL_KEY = ["issues", "getIssueDetail"] as const;

/** The reactions after the viewer adds or takes back `emoji`, as the server will answer. */
export function toggledReactions(
  reactions: readonly Reaction[],
  emoji: string,
  add: boolean,
  viewerName: string
): Reaction[] {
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
 * A comment's reaction pills (emoji and count, pressed when the viewer
 * reacted, the reactors' names on hover) and the add-reaction button that
 * opens the emoji picker. Clicking a pill adds or takes back the viewer's
 * reaction. Anyone who reads the issue may react. Updates are optimistic:
 * the issue's cached detail changes at once and takes the server's answer
 * when it comes, or rolls back with a toast.
 */
export function CommentReactions({
  issueId,
  commentId,
  reactions,
}: {
  issueId: string;
  commentId: string;
  reactions: Reaction[];
}) {
  const t = useTranslations("issues");
  const format = useFormatter();
  const queryClient = useQueryClient();
  const [open, setOpen] = React.useState(false);

  const writeReactions = React.useCallback(
    (next: (current: Reaction[]) => Reaction[]) =>
      queryClient.setQueriesData<IssueDetail | null>(
        { queryKey: DETAIL_KEY },
        (detail) =>
          detail?.id === issueId
            ? {
                ...detail,
                comments: detail.comments.map((c) =>
                  c.id === commentId
                    ? { ...c, reactions: next(c.reactions) }
                    : c
                ),
              }
            : detail
      ),
    [queryClient, issueId, commentId]
  );

  const toggle = useMutation({
    // One comment's toggles run one after another, in click order: a quick
    // second click on a pill must not reach the server before the first.
    scope: { id: `reactions-${commentId}` },
    mutationFn: ({ emoji, add }: { emoji: string; add: boolean }) =>
      (add ? addCommentReaction : removeCommentReaction)({ commentId, emoji }),
    onMutate: async ({ emoji, add }) => {
      await queryClient.cancelQueries({ queryKey: DETAIL_KEY });
      const before = queryClient.getQueriesData<IssueDetail | null>({
        queryKey: DETAIL_KEY,
      });
      // The signed-in user, as the app shell cached it (never suspends here).
      const me =
        queryClient.getQueryData<Awaited<ReturnType<typeof getMe>>>(
          ME_QUERY_KEY
        );
      writeReactions((current) =>
        toggledReactions(current, emoji, add, me?.user.name ?? "")
      );
      return { before };
    },
    onError: (_error, _vars, result) => {
      for (const [key, data] of result?.before ?? []) {
        queryClient.setQueryData(key, data);
      }
      toast.error(t("reactionFailed"));
    },
    onSuccess: (answer) => writeReactions(() => answer.reactions),
  });

  function pick(emoji: string) {
    setOpen(false);
    const mine = reactions.some((r) => r.emoji === emoji && r.mine);
    if (!mine) toggle.mutate({ emoji, add: true });
  }

  return (
    <div
      role="group"
      aria-label={t("reactions")}
      data-slot="comment-reactions"
      className="mt-2 flex flex-wrap items-center gap-1"
    >
      {reactions.map((r) => {
        const label =
          r.names.length > 0
            ? t("reactedBy", {
                names: format.list(r.names, { type: "conjunction" }),
                emoji: r.emoji,
                count: r.names.length,
              })
            : r.emoji;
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
              onClick={() => toggle.mutate({ emoji: r.emoji, add: !r.mine })}
            >
              <span aria-hidden className="text-sm leading-none">
                {r.emoji}
              </span>
              {r.count}
            </Button>
          </TooltipHint>
        );
      })}
      <Popover open={open} onOpenChange={setOpen}>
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
        <PopoverContent align="start" className="w-fit gap-0 p-0">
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
            <ReactionPicker onSelect={pick} />
          </React.Suspense>
        </PopoverContent>
      </Popover>
    </div>
  );
}
