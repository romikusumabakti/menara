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

/** A click, and who made it. */
type Toggle = { emoji: string; add: boolean; userId: string | undefined };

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

  /** The signed-in user, as the app shell cached it (never suspends here). */
  const me = () =>
    queryClient.getQueryData<Awaited<ReturnType<typeof getMe>>>(ME_QUERY_KEY)
      ?.user;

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
    mutationFn: async ({ emoji, add, userId }: Toggle) => {
      // Signed out while it waited: not sent in another session.
      if (me()?.id !== userId) throw new Error("Signed out");
      return (add ? addCommentReaction : removeCommentReaction)({
        commentId,
        emoji,
      });
    },
    onMutate: async ({ emoji, add }) => {
      await queryClient.cancelQueries({ queryKey: DETAIL_KEY });
      const before = queryClient.getQueriesData<IssueDetail | null>({
        queryKey: DETAIL_KEY,
      });
      writeReactions((current) =>
        toggledReactions(current, emoji, add, me()?.name ?? "")
      );
      return { before };
    },
    // Whoever signed in since sees nothing of it.
    onError: (_error, { userId }, result) => {
      if (me()?.id !== userId) return;
      for (const [key, data] of result?.before ?? []) {
        queryClient.setQueryData(key, data);
      }
      toast.error(t("reactionFailed"));
    },
    onSuccess: (answer, { userId }) => {
      if (me()?.id === userId) writeReactions(() => answer.reactions);
    },
  });
  const react = (emoji: string, add: boolean) =>
    toggle.mutate({ emoji, add, userId: me()?.id });

  function pick(emoji: string) {
    setOpen(false);
    const mine = reactions.some((r) => r.emoji === emoji && r.mine);
    if (!mine) react(emoji, true);
  }

  return (
    <div
      role="group"
      aria-label={t("reactions")}
      data-slot="comment-reactions"
      className="mt-2 flex flex-wrap items-center gap-1"
    >
      <ReactionPills reactions={reactions} onToggle={react} />
      <AddReaction open={open} onOpenChange={setOpen} onPick={pick} />
    </div>
  );
}
