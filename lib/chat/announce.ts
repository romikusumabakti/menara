import {
  type AccessScope,
  accessScopesOfActiveUsers,
} from "@/lib/access-scope";
import type { ChatConversation, ChatMessageRow } from "@/lib/db/schema";
import { audienceIn } from "./access";
import { publishChatEvent } from "./bus";
import { threadFollowers } from "./store";
import type { ChatEvent } from "./types";

/** A stored change to a message, for everybody who may open it. */
type MessageChange = {
  conversation: Pick<ChatConversation, "id" | "kind" | "projectId">;
  message: Pick<ChatMessageRow, "id" | "rootId">;
  change: "message" | "removed";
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

/**
 * Turns stored changes into live events, in order and behind the caller's
 * back: `announce` returns at once and never throws. One worker takes all
 * that waits as a round and reads once per round who may see what, so a
 * burst of messages costs a few queries and not a few each. It reads after
 * the round was queued, so an audience is never older than the change. A
 * round that fails loses its own events only.
 */
export function createChatAnnouncer(deps: {
  scopes: () => Promise<Map<string, AccessScope>>;
  followers: (rootIds: string[]) => Promise<Map<string, Set<string>>>;
  publish: (userIds: string[], event: ChatEvent) => Promise<void>;
}) {
  let waiting: ChatAnnouncement[] = [];
  let working = false;

  async function announceRound(round: ChatAnnouncement[]): Promise<void> {
    const changes = round.filter((item) => "message" in item);
    const scopes = changes.length > 0 ? await deps.scopes() : new Map();
    const rootIds = new Set(
      changes.flatMap(({ message, affects }) =>
        message.rootId && affects !== "nobody" ? [message.rootId] : []
      )
    );
    const followers =
      rootIds.size > 0 ? await deps.followers([...rootIds]) : new Map();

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
        });
      }
    }
  }

  async function work(): Promise<void> {
    working = true;
    while (waiting.length > 0) {
      const round = waiting;
      waiting = [];
      await announceRound(round).catch(logFailure);
    }
    working = false;
  }

  return (item: ChatAnnouncement): void => {
    waiting.push(item);
    if (!working) void work();
  };
}

function logFailure(error: unknown): void {
  console.error("Chat events failed:", error);
}

/** The process's announcer. Call it once the change is committed. */
export const announceChat = createChatAnnouncer({
  scopes: accessScopesOfActiveUsers,
  followers: threadFollowers,
  publish: publishChatEvent,
});
