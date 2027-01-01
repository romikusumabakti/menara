import type { AccessScope } from "@/lib/access-scope";
import type { ChatMessageRow } from "@/lib/db/schema";
import {
  accessScopesAskedTogether,
  audienceIn,
  type OpenConversation,
} from "./access";
import { publishChatEvent } from "./bus";
import { chatEventsLost } from "./lost-events";
import { createRounds } from "./rounds";
import { threadFollowers } from "./store";
import type { ChatEvent } from "./types";

/** A stored change to a message, for everybody who may open it. */
type MessageChange = {
  conversation: Pick<
    OpenConversation,
    "id" | "kind" | "projectId" | "memberIds"
  >;
  message: Pick<ChatMessageRow, "id" | "rootId">;
  change: "created" | "message" | "removed";
  /**
   * Whose unread state it may touch: `nobody`'s, or that of everybody who
   * follows the thread (in the channel: everybody) but this person. Null
   * leaves nobody out.
   */
  affects: "nobody" | { exceptAuthor: string | null };
};

/** An event for one person's own tabs. */
type OwnChange = { userId: string; event: ChatEvent };

export type ChatAnnouncement = MessageChange | OwnChange;

/** What is kept while it waits: ids, not the rows with their texts. */
function slim(item: ChatAnnouncement): ChatAnnouncement {
  if (!("message" in item)) return item;
  const { conversation, message, change, affects } = item;
  const { id, kind, projectId, memberIds } = conversation;
  return {
    conversation: { id, kind, projectId, memberIds },
    message: { id: message.id, rootId: message.rootId },
    change,
    affects,
  };
}

/**
 * Turns stored changes into live events, in rounds (./rounds). Who may see
 * what is read once per round, so a burst of messages costs a few queries and
 * not a few each. It is read after the round was queued, so an audience is
 * never older than the change. `lost` hears of events that are dropped.
 */
export function createChatAnnouncer(deps: {
  scopes: () => Promise<Map<string, AccessScope>>;
  followers: (rootIds: string[]) => Promise<Map<string, Set<string>>>;
  publish: (userIds: string[], event: ChatEvent) => Promise<void>;
  /** Events were dropped. What `publish` loses it reports itself. */
  lost: () => void;
}) {
  async function announceRound(
    round: ChatAnnouncement[],
    limit: AbortSignal
  ): Promise<void> {
    const changes = round.filter((item) => "message" in item);
    const scopes = changes.length > 0 ? await deps.scopes() : new Map();
    const rootIds = new Set(
      changes.flatMap(({ message, affects }) =>
        message.rootId && affects !== "nobody" ? [message.rootId] : []
      )
    );
    const followers =
      rootIds.size > 0 ? await deps.followers([...rootIds]) : new Map();
    // Given up on meanwhile, and who may see what may have changed since.
    if (limit.aborted) return;

    // Not awaited: Valkey keeps the order they are given in, and a slow one
    // must not hold the next round.
    const publish = (userIds: string[], event: ChatEvent) => {
      Promise.try(deps.publish, userIds, event).catch(logFailure);
    };
    for (const item of round) {
      if (!("message" in item)) {
        publish([item.userId], item.event);
        continue;
      }
      const { conversation, message, change, affects } = item;
      const { id: messageId, rootId } = message;
      const isAffected = (userId: string) =>
        affects !== "nobody" &&
        userId !== affects.exceptAuthor &&
        (!rootId || followers.get(rootId)?.has(userId) === true);
      const groups = Map.groupBy(audienceIn(scopes, conversation), isAffected);
      for (const [affectsUnread, userIds] of groups) {
        publish(userIds, {
          conversationId: conversation.id,
          rootId,
          messageId,
          change,
          affectsUnread,
          ...(conversation.kind === "direct" && { direct: true }),
        });
      }
    }
  }

  const add = createRounds(announceRound, (error) => {
    if (error) logFailure(error);
    deps.lost();
  });
  return (item: ChatAnnouncement): void => add(slim(item));
}

function logFailure(error: unknown): void {
  console.error("Chat events failed:", error);
}

/** The process's announcer. Call it once the change is committed. */
export const announceChat = createChatAnnouncer({
  scopes: accessScopesAskedTogether,
  followers: threadFollowers,
  publish: publishChatEvent,
  lost: chatEventsLost,
});
