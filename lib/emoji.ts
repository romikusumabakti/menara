// What a comment reaction may be: exactly one emoji, as people see one. That
// is one grapheme cluster (Intl.Segmenter) holding a pictograph (with its
// skin tone, variation selector or ZWJ parts), a flag (a pair of regional
// indicators) or a keycap (`1️⃣`). Plain letters, digits and two emoji in a
// row are refused.

/** Longest accepted value, in UTF-16 units: ZWJ families stay well below. */
export const MAX_EMOJI_LENGTH = 64;

const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
const FLAG = /^\p{Regional_Indicator}{2}$/u;
const KEYCAP = /^[0-9#*]️?⃣$/u;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function isSingleEmoji(value: string): boolean {
  if (!value || value.length > MAX_EMOJI_LENGTH) return false;
  const [first, second] = graphemes.segment(value);
  if (!first || second) return false;
  return PICTOGRAPHIC.test(value) || FLAG.test(value) || KEYCAP.test(value);
}
