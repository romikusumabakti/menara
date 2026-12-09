/** How a DB client run ended. Stored in history and in activity rows. */
export type RunOutcome = "ok" | "error" | "canceled";

/**
 * The read boundary for a stored outcome. Rows written before the American
 * spelling hold "cancelled", and an older build that is rolled back keeps
 * writing it, so every reader of a stored outcome (history, activity)
 * goes through here. A future release may contract and drop the legacy value.
 */
export function toRunOutcome(stored: string): RunOutcome {
  if (stored === "ok" || stored === "error") return stored;
  // Anything else is a cancel: "canceled", or the legacy "cancelled".
  return "canceled";
}
