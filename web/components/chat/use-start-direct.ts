import {
  type UseMutationResult,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import { useRouter } from "@/i18n/navigation";
import { chatHref } from "@/lib/nav-path";
import { startDirect } from "@/web/api/chat";
import { currentUser } from "./chat-live";
import { refusalText } from "./chat-text";

/**
 * Finds or starts the direct conversation with these others and opens it, by
 * default at its address. `onError` gets the reason in words.
 */
export function useStartDirect({
  onOpen,
  onError,
}: {
  onOpen?: (conversationId: string) => void;
  onError: (words: string) => void;
}): UseMutationResult<{ id: string }, Error, string[]> {
  const t = useTranslations("chat");
  const router = useRouter();
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (userIds: string[]) => {
      const user = currentUser(client)?.id;
      const direct = await startDirect(userIds);
      // Signed out meanwhile: it is not for who may be signed in by now.
      if (currentUser(client)?.id !== user) throw new Error("Signed out");
      return direct;
    },
    onSuccess: ({ id }) => (onOpen ?? ((id) => router.push(chatHref(id))))(id),
    onError: (error) => onError(refusalText(error) ?? t("startFailed")),
  });
}
