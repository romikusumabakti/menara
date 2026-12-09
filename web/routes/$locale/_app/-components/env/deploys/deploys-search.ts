import { z } from "zod";

// `<targetId>:<number>`: a uuid, then a pipeline number of up to 15 digits
// (Number.MAX_SAFE_INTEGER has 16; no CI gets near it).
const CI_PATTERN = /^([0-9a-f-]{36}):([1-9]\d{0,14})$/i;

// Invalid values are dropped, not errors: a hand-edited URL still opens.
const searchSchema = z.object({
  /** The service tab to open. */
  service: z.string().min(1).optional().catch(undefined),
  /** The open CI pipeline: `<targetId>:<number>` (the pipeline sheet). */
  ci: z.string().regex(CI_PATTERN).optional().catch(undefined),
});

export type DeploysSearch = z.infer<typeof searchSchema>;

/** The Deploys page's search params. */
export function deploysSearch(search: Record<string, unknown>): DeploysSearch {
  return searchSchema.parse(search);
}

/** The `ci` search value for a target's pipeline. */
export function ciSearchValue(targetId: string, number: number): string {
  return `${targetId}:${number}`;
}

/** The target and pipeline number a `ci` search value names; null if none. */
export function parseCiSearch(
  ci: string | undefined
): { targetId: string; number: number } | null {
  const match = ci ? CI_PATTERN.exec(ci) : null;
  if (!match?.[1] || !match[2]) return null;
  return { targetId: match[1], number: Number(match[2]) };
}
