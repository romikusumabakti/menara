import {
  useIsMutating,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { MessageSquareText, ThumbsDown, ThumbsUp } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { TooltipHint } from "@/components/ui/tooltip";
import {
  type Conversation,
  type ConversationMessage,
  rateAnswer,
} from "@/web/api/assistant";

type Rating = ConversationMessage["rating"];

// Mirrors the API's limit (server/services/assistant.ts).
const MAX_COMMENT_CHARS = 1000;

/** The cached chats' key prefix (getConversationQuery). */
const CONVERSATION_KEY = ["assistant", "getConversation"] as const;

const BUTTON_CLASS =
  "text-muted-foreground hover:text-foreground aria-pressed:text-foreground aria-pressed:[&_svg]:fill-current";

/**
 * Thumbs up and down under an answer. Pressing one stores it at once; pressing
 * it again clears the rating with its comment. Down also opens an optional
 * comment, which its own button reopens without touching the rating. One
 * request at a time: presses while it runs are ignored, so the cached chat
 * never gets ahead of the server by more than that request, and a failed one
 * is rolled back.
 */
export function AnswerRating({
  messageId,
  rating,
}: {
  messageId: string;
  rating: Rating;
}) {
  const t = useTranslations("assistant");
  const queryClient = useQueryClient();
  const [open, setOpen] = React.useState(false);
  // The button that opened the comment, which gets the focus back.
  const opener = React.useRef<HTMLElement | null>(null);
  const field = React.useRef<HTMLTextAreaElement>(null);
  const mutationKey = ["assistant", "rateAnswer", messageId];
  const busy = useIsMutating({ mutationKey }) > 0;

  const write = (next: Rating) =>
    queryClient.setQueriesData<Conversation>(
      { queryKey: CONVERSATION_KEY },
      (chat) =>
        chat && {
          ...chat,
          messages: chat.messages.map((m) =>
            m.id === messageId ? { ...m, rating: next } : m
          ),
        }
    );

  const rate = useMutation({
    mutationKey,
    mutationFn: (next: Rating) =>
      rateAnswer({
        messageId,
        rating: next?.rating ?? null,
        ...(next?.comment ? { comment: next.comment } : {}),
      }),
    onMutate: async (next) => {
      await queryClient.cancelQueries({ queryKey: CONVERSATION_KEY });
      write(next);
      return { previous: rating };
    },
    onError: (_error, _next, result) => {
      if (result) write(result.previous);
      toast.error(t("rateFailed"));
      // The refusal may mean the answer changed: read it again.
      void queryClient.invalidateQueries({ queryKey: CONVERSATION_KEY });
    },
  });

  // Asked of the cache, not of `busy`: two presses can precede a render.
  const save = (next: Rating, onSuccess?: () => void) => {
    if (queryClient.isMutating({ mutationKey }) > 0) return false;
    rate.mutate(next, { onSuccess });
    return true;
  };

  const press = (value: "up" | "down", button: HTMLElement) => {
    const next =
      rating?.rating === value ? null : { rating: value, comment: null };
    if (!save(next) || next?.rating !== "down") return;
    opener.current = button;
    setOpen(true);
  };

  const thumb = (value: "up" | "down") => {
    const label = t(value === "up" ? "rateUp" : "rateDown");
    const Icon = value === "up" ? ThumbsUp : ThumbsDown;
    return (
      <TooltipHint label={label}>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          aria-pressed={rating?.rating === value}
          disabled={busy}
          focusableWhenDisabled
          onClick={(e) => press(value, e.currentTarget)}
          className={BUTTON_CLASS}
        >
          <Icon className="size-3.5" />
        </Button>
      </TooltipHint>
    );
  };

  return (
    <>
      {thumb("up")}
      {thumb("down")}
      <Popover
        open={open}
        onOpenChange={(next, details) => {
          if (next && details.trigger instanceof HTMLElement) {
            opener.current = details.trigger;
          }
          setOpen(next);
        }}
      >
        {(rating?.rating === "down" || open) && (
          <TooltipHint label={t("rateCommentOpen")}>
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("rateCommentOpen")}
                  className="text-muted-foreground hover:text-foreground"
                />
              }
            >
              <MessageSquareText className="size-3.5" />
            </PopoverTrigger>
          </TooltipHint>
        )}
        <PopoverContent
          align="start"
          className="w-80 gap-2"
          aria-labelledby={`rate-label-${messageId}`}
          initialFocus={field}
          finalFocus={opener}
        >
          <CommentForm
            messageId={messageId}
            initial={rating?.comment ?? ""}
            field={field}
            busy={busy}
            onSend={(comment) =>
              save({ rating: "down", comment: comment || null }, () =>
                setOpen(false)
              )
            }
          />
        </PopoverContent>
      </Popover>
    </>
  );
}

/** Mounted with the popover, so it starts from the stored comment each time. */
function CommentForm({
  messageId,
  initial,
  field,
  busy,
  onSend,
}: {
  messageId: string;
  initial: string;
  field: React.Ref<HTMLTextAreaElement>;
  busy: boolean;
  onSend: (comment: string) => void;
}) {
  const t = useTranslations("assistant");
  const [value, setValue] = React.useState(initial);
  const id = `rate-comment-${messageId}`;
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        onSend(value.trim());
      }}
    >
      <Field className="gap-2">
        <FieldLabel id={`rate-label-${messageId}`} htmlFor={id}>
          {t("rateCommentLabel")}
        </FieldLabel>
        <Textarea
          ref={field}
          id={id}
          value={value}
          maxLength={MAX_COMMENT_CHARS}
          aria-describedby={`${id}-hint`}
          onChange={(e) => setValue(e.target.value)}
          className="max-h-40"
        />
        <FieldDescription id={`${id}-hint`} className="text-xs">
          {t("rateCommentHint")}
        </FieldDescription>
      </Field>
      <Button
        type="submit"
        size="sm"
        disabled={busy}
        focusableWhenDisabled
        className="self-end"
      >
        {t("rateSave")}
      </Button>
    </form>
  );
}
