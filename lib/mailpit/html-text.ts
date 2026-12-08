// Reduces a message's HTML to plain text for an agent: scripts, styles and
// images (inline ones included) are dropped, links keep their address next to
// their label (a reset mail's action is the link), block ends become line
// breaks. Not a sanitizer: the result is text only and passes the secret-line
// filter before an agent reads it.

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (whole, body: string) => {
      if (body.startsWith("#")) {
        const code =
          body[1] === "x" || body[1] === "X"
            ? Number.parseInt(body.slice(2), 16)
            : Number.parseInt(body.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : whole;
      }
      return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
    }
  );
}

const BLOCK_END = /<\/(?:p|div|tr|h[1-6]|table|ul|ol|blockquote|pre)>/gi;

export function htmlToText(html: string): string {
  const withLinks = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(head|script|style|title)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<img\b[^>]*>/gi, "")
    .replace(
      /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a\s*>/gi,
      (
        _whole,
        double: string | undefined,
        single: string | undefined,
        label: string
      ) => {
        const href = decodeEntities(double ?? single ?? "").trim();
        const shown = label.replace(/<[^>]*>/g, "").trim();
        if (!href || href.startsWith("#")) return shown;
        return !shown || shown === href ? href : `${shown} (${href})`;
      }
    );
  const text = decodeEntities(
    withLinks
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<li\b[^>]*>/gi, "\n- ")
      .replace(BLOCK_END, "\n")
      .replace(/<[^>]*>/g, "")
  );
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t ]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
