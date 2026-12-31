import { useTranslations } from "use-intl";
import type { ChatConversationSummary } from "@/lib/chat/types";

/** General in the reader's language; a channel has its project's name. */
export function useConversationName() {
  const t = useTranslations("chat");
  return ({ project }: Pick<ChatConversationSummary, "project">): string =>
    project?.name ?? t("general");
}

const hasUnread = ({ unread, count }: ChatConversationSummary) =>
  unread || count > 0;

/**
 * Unread ones first, then General, then the channels by name. `open` keeps
 * the place it had when it was opened: reading it must not move it away from
 * under the pointer.
 */
export function sortConversations(
  conversations: readonly ChatConversationSummary[],
  open: { id: string | null; unread: boolean } = { id: null, unread: false }
): ChatConversationSummary[] {
  const rank = (c: ChatConversationSummary) =>
    (c.id === open.id ? open.unread : hasUnread(c)) ? 0 : 1;
  const name = (c: ChatConversationSummary) => c.project?.name ?? "";
  return [...conversations].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      Number(a.kind !== "general") - Number(b.kind !== "general") ||
      name(a).localeCompare(name(b))
  );
}

/** What waits in all of them: a number to answer to, else just something new. */
export function unreadOf(conversations: readonly ChatConversationSummary[]): {
  count: number;
  unread: boolean;
} {
  return {
    count: conversations.reduce((sum, c) => sum + c.count, 0),
    unread: conversations.some(hasUnread),
  };
}
