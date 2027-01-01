import {
  type AccessScope,
  accessScopesOfActiveUsers,
} from "@/lib/access-scope";
import type { ChatMessageRow } from "@/lib/db/schema";
import { audienceIn, type OpenConversation } from "./access";
import { publishChatEvent } from "./bus";
import { chatEventsLost } from "./lost-events";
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

/** So much may wait: about what 100 people send in ten seconds of a storm. */
const MAX_WAITING = 1_000;
/** A round reads a few small queries; a database that hangs must not hold all. */
const ROUND_LIMIT_MS = 10_000;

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
 * Turns stored changes into live events, in order and behind the caller's
 * back: `announce` returns at once and never throws. One worker takes all
 * that waits as a round and reads once per round who may see what, so a
 * burst of messages costs a few queries and not a few each. It reads after
 * the round was queued, so an audience is never older than the change. A
 * round that fails or takes too long loses its own events only, and one too
 * many is not taken; `lost` hears of both.
 */
export function createChatAnnouncer(deps: {
  scopes: () => Promise<Map<string, AccessScope>>;
  followers: (rootIds: string[]) => Promise<Map<string, Set<string>>>;
  publish: (userIds: string[], event: ChatEvent) => Promise<void>;
  /** Events were dropped. What `publish` loses it reports itself. */
  lost: () => void;
}) {
  let waiting: ChatAnnouncement[] = [];
  let working = false;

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

  async function work(): Promise<void> {
    working = true;
    while (waiting.length > 0) {
      const round = waiting;
      waiting = [];
      await withinLimit((limit) => announceRound(round, limit)).catch(
        (error: unknown) => {
          logFailure(error);
          deps.lost();
        }
      );
    }
    working = false;
  }

  return (item: ChatAnnouncement): void => {
    if (waiting.length >= MAX_WAITING) {
      deps.lost();
      return;
    }
    waiting.push(slim(item));
    if (!working) void work();
  };
}

/** Rejects when `run` takes too long, and tells it to stop. */
async function withinLimit(
  run: (limit: AbortSignal) => Promise<void>
): Promise<void> {
  const limit = new AbortController();
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    limit.abort();
    expired.reject(new Error(`gave up after ${ROUND_LIMIT_MS} ms`));
  }, ROUND_LIMIT_MS);
  try {
    await Promise.race([run(limit.signal), expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

function logFailure(error: unknown): void {
  console.error("Chat events failed:", error);
}

/** The process's announcer. Call it once the change is committed. */
export const announceChat = createChatAnnouncer({
  scopes: accessScopesOfActiveUsers,
  followers: threadFollowers,
  publish: publishChatEvent,
  lost: chatEventsLost,
});
