// A search can keep the database busy for seconds, and the pool (lib/db) has ten
// connections for everything. So a person has one search running and the
// process a few. Further ones wait in line, without a connection.

const MAX_AT_ONCE = 3;
const MAX_WAIT_MS = 2000;
// The quota of a minute holds only while Valkey is up. This does always.
const MAX_WAITING = 50;

type Waiting = { userId: string; start: () => void };

/** The people whose search runs. */
const running = new Set<string>();
const line = new Set<Waiting>();

/** Starts the first ones in line that may, past those with one running. */
function startNext() {
  for (const waiting of line) {
    if (running.size >= MAX_AT_ONCE) return;
    if (running.has(waiting.userId)) continue;
    running.add(waiting.userId);
    line.delete(waiting);
    waiting.start();
  }
}

/**
 * Whether their turn came: before too long, before `signal` gave up, and not
 * behind too many others.
 */
function turnOf(userId: string, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const end = (hasTurn: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", giveUp);
      line.delete(waiting);
      resolve(hasTurn);
    };
    const giveUp = () => end(false);
    const waiting = { userId, start: () => end(true) };
    const timer = setTimeout(giveUp, MAX_WAIT_MS);
    signal?.addEventListener("abort", giveUp);
    line.add(waiting);
    startNext();
    if (line.size > MAX_WAITING && line.has(waiting)) giveUp();
  });
}

/** Runs the person's search in its turn; null when that never came. */
export async function searchInTurn<T>(
  userId: string,
  search: () => Promise<T>,
  signal?: AbortSignal
): Promise<T | null> {
  if (!(await turnOf(userId, signal))) return null;
  try {
    return await search();
  } finally {
    running.delete(userId);
    startNext();
  }
}
