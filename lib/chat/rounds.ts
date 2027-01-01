/** So much may wait: about what 100 people send in ten seconds of a storm. */
const MAX_WAITING = 1_000;
/** A round reads a few small queries; a database that hangs must not hold all. */
const ROUND_LIMIT_MS = 10_000;

/**
 * Work that follows a stored change, in order and behind the caller's back:
 * the function returns at once and never throws. One worker takes all that
 * waits as a round, so a burst shares the queries of a round. A round that
 * fails or takes too long (`limit` is aborted then) loses its own items only,
 * and one too many is not taken; `lost` hears of both, with the error of a
 * failed round.
 */
export function createRounds<T>(
  run: (round: T[], limit: AbortSignal) => Promise<void>,
  lost: (error?: unknown) => void
): (item: T) => void {
  let waiting: T[] = [];
  let working = false;

  async function work(): Promise<void> {
    working = true;
    while (waiting.length > 0) {
      const round = waiting;
      waiting = [];
      await withinLimit((limit) => run(round, limit)).catch(lost);
    }
    working = false;
  }

  return (item) => {
    if (waiting.length >= MAX_WAITING) {
      lost();
      return;
    }
    waiting.push(item);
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
