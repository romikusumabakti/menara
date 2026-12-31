import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import type { ChatConversationSummary } from "@/lib/chat/types";
import { ApiError } from "@/web/api/client";
import { setChatMuted } from "./chat-actions";

/**
 * Mutes the conversation or ends that: no bold name, number, bell or push for
 * its messages and replies, while a mention still comes through.
 */
export function useMute({
  id,
  muted,
}: Pick<ChatConversationSummary, "id" | "muted">): () => void {
  const t = useTranslations("chat");
  const client = useQueryClient();
  const { mutate, isPending } = useMutation({
    mutationFn: () => setChatMuted(client, id, !muted),
    onError: (error) => {
      toast.error(error instanceof ApiError ? error.message : t("muteFailed"));
    },
  });
  return () => {
    if (!isPending) mutate();
  };
}
