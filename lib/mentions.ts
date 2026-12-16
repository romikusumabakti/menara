// A mention is stored as a person link, `[@Display Name](/people/<user id>)`,
// so the id survives renames and notifications need no name matching. Older
// comments and Jira text carry plain `@Display Name`: the comment box inserted
// exact display names, so `resolveMentions` still resolves those by name
// without a username scheme. Names are unique among active users, but
// one can contain another ("Ana" and "Ana (ana2)"), so longer names claim
// their text first and a match must end at a word boundary.

const WORD_CHAR = /[\p{L}\p{N}]/u;

/** The candidates mentioned in `text`, each once, in candidate order. */
export function resolveMentions<T extends { name: string }>(
  text: string,
  candidates: readonly T[]
): T[] {
  const claimed: [number, number][] = [];
  const overlaps = (start: number, end: number) =>
    claimed.some(([s, e]) => start < e && s < end);
  const found = new Set<T>();

  const longestFirst = [...candidates]
    .filter((c) => c.name.length > 0)
    .sort((a, b) => b.name.length - a.name.length);
  for (const candidate of longestFirst) {
    const needle = `@${candidate.name}`;
    for (
      let start = text.indexOf(needle);
      start !== -1;
      start = text.indexOf(needle, start + 1)
    ) {
      const end = start + needle.length;
      if (overlaps(start, end) || WORD_CHAR.test(text.charAt(end))) continue;
      claimed.push([start, end]);
      found.add(candidate);
    }
  }
  return candidates.filter((c) => found.has(c));
}

const UUID_SOURCE =
  "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/**
 * Source of one mention link: the label allows backslash escapes and the id
 * is a UUID, as the renderer's person links require (compile with `i`).
 */
export const MENTION_LINK_SOURCE = String.raw`\[@((?:\\.|[^\]\\])*)\]\(/people/(${UUID_SOURCE})\)`;

/** A fresh global regex over mention links: group 1 label, group 2 user id. */
export function mentionLinkPattern(flags = "g"): RegExp {
  return new RegExp(
    MENTION_LINK_SOURCE,
    flags.includes("i") ? flags : `${flags}i`
  );
}

/** Escapes what would end a link label early. */
export function escapeMentionLabel(label: string): string {
  return label.replace(/[\\[\]]/g, "\\$&");
}

export function unescapeMentionLabel(label: string): string {
  return label.replace(/\\(.)/g, "$1");
}

/** `[@Name](/people/<id>)`, the stored form of a mention. */
export function mentionLink(id: string, name: string): string {
  return `[@${escapeMentionLabel(name)}](/people/${id})`;
}

/** The user ids mentioned by person links in `markdown`, each once, in order. */
export function mentionedUserIds(markdown: string): string[] {
  const ids = new Set<string>();
  for (const m of markdown.matchAll(mentionLinkPattern())) {
    if (m[2]) ids.add(m[2]);
  }
  return [...ids];
}

/**
 * The candidates `markdown` mentions: those a person link names by id, plus
 * those a legacy plain `@Name` resolves to. Links are removed before the name
 * pass, so a renamed user's old label never notifies whoever holds that name
 * now. Each candidate once, in candidate order.
 */
export function mentionedUsers<T extends { id: string; name: string }>(
  markdown: string,
  candidates: readonly T[]
): T[] {
  const ids = new Set(mentionedUserIds(markdown));
  const legacy = new Set(
    resolveMentions(markdown.replace(mentionLinkPattern(), ""), candidates)
  );
  return candidates.filter((c) => ids.has(c.id) || legacy.has(c));
}
