import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import { useRouter } from "@/i18n/navigation";
import { chatHref } from "@/lib/nav-path";
import { startDirect } from "@/web/api/chat";
import { currentUser } from "./chat-live";
import { refusalText } from "./chat-text";

/**
 * Finds or starts the direct conversation with these others and opens it, by
 * default at its address. `onError` gets the reason in words. Neither happens
 * once the person went on: whoever asked is gone, `cancel` was called, or the
 * page's address is another one.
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
  const { mutate, reset, isPending } = useMutation({
    mutationFn: async (userIds: string[]) => {
      const user = currentUser(client)?.id;
      const direct = await startDirect(userIds);
      // Signed out meanwhile: it is not for who may be signed in by now.
      if (currentUser(client)?.id !== user) throw new Error("Signed out");
      return direct;
    },
  });
  const start = (userIds: string[]) => {
    const { href } = window.location;
    const isHere = () => window.location.href === href;
    // Given here and not above: these are not called after unmounting.
    mutate(userIds, {
      onSuccess: ({ id }) => {
        if (!isHere()) return;
        if (onOpen) onOpen(id);
        else router.push(chatHref(id));
      },
      onError: (error) => {
        if (isHere()) onError(refusalText(error) ?? t("startFailed"));
      },
    });
  };
  return { start, cancel: reset, isPending };
}
