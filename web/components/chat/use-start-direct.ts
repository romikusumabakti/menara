import { useMutation, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { useTranslations } from "use-intl";
import { useRouter } from "@/i18n/navigation";
import { chatHref } from "@/lib/nav-path";
import { startDirect } from "@/web/api/chat";
import { currentUser } from "./chat-live";
import { refusalText } from "./chat-text";

/** Counts what was asked for, anywhere in the page: the last one is answered. */
let asked = 0;

/**
 * Finds or starts the direct conversation with these others and opens it, by
 * default at its address. `onError` gets the reason in words. Neither happens
 * once the person went on: `cancel` was called, something else was asked for,
 * or the page's address is another one. Whoever asked may be gone by then, as
 * a message with its author's menu is when it is deleted.
 */
export function useStartDirect({
  onOpen,
  onError,
}: {
  onOpen?: (conversationId: string) => void;
  onError: (words: string) => void;
}): {
  start: (userIds: string[]) => void;
  cancel: () => void;
  isPending: boolean;
} {
  const t = useTranslations("chat");
  const router = useRouter();
  const client = useQueryClient();
  const { mutateAsync, reset, isPending } = useMutation({
    mutationFn: async (userIds: string[]) => {
      const user = currentUser(client)?.id;
      const direct = await startDirect(userIds);
      // Signed out meanwhile: it is not for who may be signed in by now.
      if (currentUser(client)?.id !== user) throw new Error("Signed out");
      return direct;
    },
  });
  /** The last one that was asked for here, until it is canceled. */
  const own = React.useRef(0);
  const start = (userIds: string[]) => {
    const { href } = window.location;
    const turn = ++asked;
    own.current = turn;
    const isWanted = () =>
      asked === turn && own.current === turn && window.location.href === href;
    mutateAsync(userIds).then(
      ({ id }) => {
        if (!isWanted()) return;
        if (onOpen) onOpen(id);
        else router.push(chatHref(id));
      },
      (error) => {
        if (isWanted()) onError(refusalText(error) ?? t("startFailed"));
      }
    );
  };
  const cancel = React.useCallback(() => {
    own.current = 0;
    reset();
  }, [reset]);
  return { start, cancel, isPending };
}
