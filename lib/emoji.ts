// What a comment reaction may be: exactly one emoji, as Unicode recommends
// it for general interchange (RGI: a pictograph with its skin tone, a ZWJ
// sequence, a flag, a tag flag, a keycap). Anything else, such as letters,
// two emoji in a row, a ZWJ glued between two emoji or stacked combining
// marks, is refused.
//
// Presentation selectors are normalized, so one emoji is one pill: a trailing
// U+FE0E/U+FE0F is dropped, then the bare form is kept if it is RGI, else the
// emoji-presentation form (`❤` → `❤️`, `👍️` → `👍`).

/** Longest stored value, in UTF-16 units: RGI sequences stay well below. */
export const MAX_EMOJI_LENGTH = 64;

/**
 * The transport cap on an emoji field (route and agent input). Looser than
 * MAX_EMOJI_LENGTH on purpose, so an overlong value still reaches the
 * service and gets its coded `invalidEmoji` refusal.
 */
export const MAX_EMOJI_INPUT_LENGTH = 256;

// The `v` flag (Unicode sets, for \p{RGI_Emoji}) as a constructor: the
// tsconfig target (ES2022) rejects the literal form; Bun runs it natively.
// biome-ignore lint/complexity/useRegexLiterals: the literal fails typecheck (see above)
const RGI_EMOJI = new RegExp("^\\p{RGI_Emoji}$", "v");
const TRAILING_SELECTORS = /[\uFE0E\uFE0F]+$/u;

/** The stored form of one emoji, or null when `value` is not exactly one. */
export function normalizeEmoji(value: string): string | null {
  if (!value || value.length > MAX_EMOJI_LENGTH) return null;
  const bare = value.replace(TRAILING_SELECTORS, "");
  for (const candidate of [bare, `${bare}\uFE0F`]) {
    if (RGI_EMOJI.test(candidate)) return candidate;
  }
  return null;
}

export function isSingleEmoji(value: string): boolean {
  return normalizeEmoji(value) !== null;
}
