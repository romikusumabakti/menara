import type { ChatConversationKind } from "./types";

const UNREAD_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Where somebody without a read marker is in a channel: the last 7 days are unread. The
 * smallest message id (uuidv7) of that moment; it names no message. The server
 * counts from it and the browser draws the "New" line at it.
 */
export function defaultReadMarker(now = Date.now()): string {
  const ms = (now - UNREAD_WINDOW_MS).toString(16).padStart(12, "0");
  return `${ms.slice(0, 8)}-${ms.slice(8)}-7000-8000-000000000000`;
}

/** The marker before every message. */
export const NOTHING_READ = "00000000-0000-0000-0000-000000000000";

/**
 * Where somebody without a read marker is in a conversation of this kind. A
 * direct one has no old history that is new to them: all of it is unread.
 */
export function unreadSince(kind: ChatConversationKind): string {
  return kind === "direct" ? NOTHING_READ : defaultReadMarker();
}
