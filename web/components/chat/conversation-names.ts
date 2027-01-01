import { useTranslations } from "use-intl";
import type { ChatConversationSummary } from "@/lib/chat/types";
import { UNREAD_CAP } from "@/lib/chat/unread-cap";

/**
 * General in the reader's language; a channel has its project's name, a
 * direct conversation those of its other members. Also for the bell.
 */
export function useConversationName() {
  const t = useTranslations("chat");
  const tPeople = useTranslations("people");
  return ({
    kind,
    project,
    people,
    deletedCount,
  }: Pick<
    ChatConversationSummary,
    "kind" | "project" | "people" | "deletedCount"
  >): string => {
    if (kind !== "direct") return project?.name ?? t("general");
    const names = [
      ...people.map((person) => person.name),
      ...Array.from({ length: deletedCount }, () => tPeople("deletedUser")),
    ];
    // One that is not listed does not tell who is not active any more.
    return names.join(", ") || t("directUnnamed");
  };
}

const hasUnread = ({ unread, count }: ChatConversationSummary) =>
  unread || count > 0;

const KINDS = { direct: 0, general: 1, project: 2 };

/**
 * Unread ones first; then direct ones by their newest message, General, and
 * the channels by name. `open` stays among the unread ones if it was when it
 * was opened: reading it must not move it away from under the pointer.
 */
export function sortConversations(
  conversations: readonly ChatConversationSummary[],
  open: { id: string | null; unread: boolean } = { id: null, unread: false }
): ChatConversationSummary[] {
  const rank = (c: ChatConversationSummary) =>
    (c.id === open.id ? open.unread : hasUnread(c)) ? 0 : 1;
  const name = (c: ChatConversationSummary) => c.project?.name ?? "";
  const newest = (c: ChatConversationSummary) =>
    c.kind === "direct" && c.lastMessageAt ? Date.parse(c.lastMessageAt) : 0;
  return [...conversations].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      KINDS[a.kind] - KINDS[b.kind] ||
      newest(b) - newest(a) ||
      name(a).localeCompare(name(b))
  );
}

/**
 * The sum of unread numbers. One that stopped at the cap may stand for more,
 * and so may the sum then: it is more than `count` less one.
 */
export function sumUnread(numbers: readonly number[]): {
  count: number;
  isCapped: boolean;
} {
  return {
    count: numbers.reduce((sum, n) => sum + n, 0),
    isCapped: numbers.some((n) => n >= UNREAD_CAP),
  };
}

/** What waits in all of them: a number to answer to, else just something new. */
export function unreadOf(conversations: readonly ChatConversationSummary[]): {
  count: number;
  isCapped: boolean;
  unread: boolean;
} {
  return {
    ...sumUnread(conversations.map((c) => c.count)),
    unread: conversations.some(hasUnread),
  };
}
