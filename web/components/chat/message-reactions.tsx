import { useMutation, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import {
  AddReaction,
  ReactionPills,
  toggledReactions,
} from "@/components/reactions";
import type { ChatMessage } from "@/lib/chat/types";
import { cn } from "@/lib/utils";
import { useMe } from "@/web/api/session";
import { reactToChatMessage } from "./chat-actions";
import { currentUser } from "./chat-live";
import { refusalText } from "./chat-text";
import { MessageActionsContext } from "./message-actions";

/** What the user asked for and the message does not show yet. */
type Wanted = {
  emoji: string;
  add: boolean;
  run: number;
  userId: string | undefined;
};

/**
 * A message's reactions, with the button that adds one once there are any;
 * the first comes from the message's menu, which sets `isPicking`. A click
 * shows at once and goes back, with a toast, when it cannot be saved.
 */
export function MessageReactions({
  message,
  isPicking,
  onPicking,
  menuButton,
}: {
  message: ChatMessage;
  isPicking: boolean;
  onPicking: (open: boolean) => void;
  /** Where the picker opens without a button of its own. */
  menuButton: React.RefObject<HTMLButtonElement | null>;
}) {
  const t = useTranslations("issues");
  const client = useQueryClient();
  const myName = useMe()?.user.name ?? "";
  const { canWrite } = React.use(MessageActionsContext);
  const [wanted, setWanted] = React.useState<Wanted[]>([]);
  const runs = React.useRef(0);
  const toggle = useMutation({
    // In click order: a quick second click must not overtake the first.
    scope: { id: `chat-reactions-${message.id}` },
    mutationFn: ({ emoji, add, userId }: Wanted) =>
      reactToChatMessage(client, message, emoji, add, userId),
    onError: (error, { userId }) => {
      // Not for whoever signed in since.
      if (currentUser(client)?.id !== userId) return;
      toast.error(refusalText(error) ?? t("reactionFailed"));
    },
    // By now the message shows it.
    onSettled: (_data, _error, { run }) =>
      setWanted((all) => all.filter((w) => w.run !== run)),
  });
  const react = (emoji: string, add: boolean) => {
    const userId = currentUser(client)?.id;
    const next = { emoji, add, run: runs.current++, userId };
    setWanted((all) => [...all, next]);
    toggle.mutate(next);
  };

  const reactions = wanted.reduce(
    (all, { emoji, add }) => toggledReactions(all, emoji, add, myName),
    message.reactions
  );
  const hasAny = reactions.length > 0;
  // The picker stays where it opened until it has closed: its own button
  // comes with the first reaction, and goes with the last.
  const [picker, setPicker] = React.useState({ isOpen: false, atMenu: false });
  if (picker.isOpen !== isPicking) {
    setPicker({
      isOpen: isPicking,
      atMenu: isPicking ? !hasAny : picker.atMenu,
    });
  }
  if (!(hasAny || picker.isOpen || picker.atMenu)) return null;
  return (
    <div
      role="group"
      aria-label={t("reactions")}
      data-slot="message-reactions"
      className={cn(
        "mt-0.5 mb-1 flex flex-wrap items-center gap-1",
        !hasAny && "hidden"
      )}
    >
      <ReactionPills
        reactions={reactions}
        onToggle={
          canWrite
            ? (emoji, add) => {
                // The pill goes with its last reaction, and the focus with it.
                const current = reactions.find((r) => r.emoji === emoji);
                if (!add && current?.count === 1) {
                  menuButton.current?.focus({ preventScroll: true });
                }
                react(emoji, add);
              }
            : undefined
        }
      />
      {canWrite && (
        <AddReaction
          open={isPicking}
          onOpenChange={onPicking}
          onPick={(emoji) => {
            onPicking(false);
            if (!reactions.some((r) => r.emoji === emoji && r.mine)) {
              react(emoji, true);
            }
          }}
          anchor={picker.atMenu ? menuButton : undefined}
          // Its own button may not be there yet, or not any more.
          finalFocus={menuButton}
        />
      )}
    </div>
  );
}
