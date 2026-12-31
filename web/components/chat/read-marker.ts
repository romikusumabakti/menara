const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Where somebody without a read marker is: the last 7 days are unread, as the
 * server counts. The smallest message id of that time.
 */
export function weekAgoMarker(): string {
  const time = (Date.now() - WEEK_MS).toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-000000000000`;
}
