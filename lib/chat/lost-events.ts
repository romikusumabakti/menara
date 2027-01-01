// Live events of team chat that reached nobody: Valkey did not take them, or
// the announcer could not keep up. The open streams of this process are then
// told to have their tabs read again (lib/notifications/hub), which needs no
// Valkey, so chat goes on through an outage, only slower.

const SETTLE_MS = 1_000;
// What an outage may cost: every visible tab reads what it shows once.
const MIN_GAP_MS = 10_000;

/**
 * Joins losses: the listeners are told soon after the first one, then at most
 * once per gap. Every loss is followed by a call.
 */
export function createLostEvents() {
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = Number.NEGATIVE_INFINITY;
  return {
    lost(): void {
      if (timer) return;
      const now = performance.now();
      timer = setTimeout(
        () => {
          timer = undefined;
          last = performance.now();
          for (const listener of [...listeners]) listener();
        },
        Math.max(SETTLE_MS, last + MIN_GAP_MS - now)
      );
      // Nothing to wait for when the process ends.
      timer.unref?.();
    },
    onLost(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const events = createLostEvents();
/** Call it when an event will not arrive. */
export const chatEventsLost = events.lost;
export const onChatEventsLost = events.onLost;
