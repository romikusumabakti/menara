import { ZodError } from "zod";
import { JiraError } from "./client";

/**
 * What the one-off walks over a project's mirrored data share
 * (changelog-backfill.ts, attachment-copy.ts): their request pace, and which
 * failures cost one item instead of the run.
 */

/** Minimum time between two Jira requests: two per second. */
export const BACKFILL_MIN_INTERVAL_MS = 500;

/** A wait that resolves at most once per `minIntervalMs`. */
export function pacer(minIntervalMs: number): () => Promise<void> {
  let last = 0;
  return async () => {
    const wait = last + minIntervalMs - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    last = Date.now();
  };
}

/**
 * A failure that belongs to one item (an issue, a file), which the walk
 * skips: a Jira 4xx (gone, no permission, bad request) other than 429 and
 * 401, or an answer that does not parse. Rate limits, 5xx, network errors and
 * bad credentials (401: every item would fail) throw, so the job retries.
 */
export function skipsItem(error: unknown): boolean {
  if (error instanceof JiraError) {
    return (
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 429 &&
      error.status !== 401
    );
  }
  return error instanceof ZodError || error instanceof SyntaxError;
}
