import { version } from "emojibase-data/package.json";

// The emoji picker's data (Emojibase, as frimousse reads it:
// `<base>/<locale>/data.json` and `messages.json`). Menara serves it itself
// under /assets (vite.config.ts copies it into the build), so the picker
// needs no public CDN and works on a LAN without internet access. The path
// carries the data's version, which makes the files immutable.
export const EMOJIBASE_BASE_PATH = `/assets/emojibase/${version}`;

/** The Emojibase locales shipped: the app's own that Emojibase has. */
export const EMOJIBASE_LOCALES = ["en", "es", "zh"] as const;

export type EmojibaseLocale = (typeof EMOJIBASE_LOCALES)[number];

/** The picker's data locale for an app locale; English when Emojibase has none. */
export function emojibaseLocale(appLocale: string): EmojibaseLocale {
  return (EMOJIBASE_LOCALES as readonly string[]).includes(appLocale)
    ? (appLocale as EmojibaseLocale)
    : "en";
}
