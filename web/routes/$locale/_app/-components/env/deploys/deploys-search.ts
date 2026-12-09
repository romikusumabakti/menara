import { z } from "zod";

// Invalid values are dropped, not errors: a hand-edited URL still opens.
const searchSchema = z.object({
  /** The service tab to open. */
  service: z.string().min(1).optional().catch(undefined),
  /** The open CI pipeline: `<targetId>:<number>` (the pipeline sheet). */
  ci: z
    .string()
    .regex(/^[0-9a-f-]{36}:[1-9]\d{0,15}$/i)
    .optional()
    .catch(undefined),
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

/** The target and pipeline number a `ci` search value names. */
export function parseCiSearch(
  ci: string | undefined
): { targetId: string; number: number } | null {
  if (!ci) return null;
  const at = ci.lastIndexOf(":");
  return { targetId: ci.slice(0, at), number: Number(ci.slice(at + 1)) };
}
