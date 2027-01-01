const UNREAD_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Where somebody without a read marker is: the last 7 days are unread. The
 * smallest message id (uuidv7) of that moment; it names no message. The server
 * counts from it and the browser draws the "New" line at it.
 */
export function defaultReadMarker(now = Date.now()): string {
  const ms = (now - UNREAD_WINDOW_MS).toString(16).padStart(12, "0");
  return `${ms.slice(0, 8)}-${ms.slice(8)}-7000-8000-000000000000`;
}
