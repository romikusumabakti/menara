import { useMutation, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import {
  AddReaction,
  ReactionPills,
  toggledReactions,
} from "@/components/reactions";
import {
  addCommentReaction,
  type IssueDetail,
  removeCommentReaction,
} from "@/web/api/issues";
import type { getMe } from "@/web/api/session";
import { ME_QUERY_KEY } from "@/web/query-client";

type Reaction = IssueDetail["comments"][number]["reactions"][number];

/** The issue detail entries' cache key prefix (getIssueDetailQuery). */
const DETAIL_KEY = ["issues", "getIssueDetail"] as const;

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
      <ReactionPills
        reactions={reactions}
        onToggle={(emoji, add) => toggle.mutate({ emoji, add })}
      />
      <AddReaction open={open} onOpenChange={setOpen} onPick={pick} />
    </div>
  );
}
