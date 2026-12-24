/**
 * Number formats and dates of a workbook's XML, where exceljs changes them:
 * it drops the backslashes of a format, has no code for some built-in ones
 * and reads an ISO date as a number, its year.
 */

/** Built-in formats that exceljs has no code for. */
const BUILT_IN: Record<number, string> = {
  5: '"$"#,##0_);\\("$"#,##0\\)',
  6: '"$"#,##0_);[Red]\\("$"#,##0\\)',
  7: '"$"#,##0.00_);\\("$"#,##0.00\\)',
  8: '"$"#,##0.00_);[Red]\\("$"#,##0.00\\)',
  41: '_(* #,##0_);_(* \\(#,##0\\);_(* "-"_);_(@_)',
  42: '_("$"* #,##0_);_("$"* \\(#,##0\\);_("$"* "-"_);_(@_)',
  43: '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)',
  44: '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)',
};

/** The codes by id: the built-in ones above, and the file's own. */
export function numberFormats(stylesXml: string): Map<number, string> {
  const formats = new Map(
    Object.entries(BUILT_IN).map(([id, code]) => [Number(id), code])
  );
  // Only this list: conditional formats have a numFmt too.
  const [list] = /<numFmts\b[\s\S]*?<\/numFmts>/.exec(stylesXml) ?? [""];
  // A code can hold the > that would end a tag.
  for (const [tag] of list.matchAll(/<numFmt\s(?:[^"'>]|"[^"]*"|'[^']*')*>/g)) {
    const id = attribute(tag, "numFmtId");
    const code = attribute(tag, "formatCode");
    if (!id || !code) continue;
    // exceljs would write this code as format 14, the reader's own short date.
    formats.set(Number(id), code === "mm-dd-yy" ? "mm\\-dd\\-yy" : code);
  }
  return formats;
}

function attribute(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(
    tag
  );
  return (match?.[1] ?? match?.[2])?.replace(
    /&(?:#x([\dA-Fa-f]{1,6})|#(\d{1,7})|(\w+));/g,
    (entity, hex, decimal, name: string) => {
      if (name) return ENTITIES[name] ?? entity;
      const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
  );
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/**
 * What a number format shows: a date (with a year, month or day), a time (of
 * the day or elapsed), or neither (null).
 */
export function formatKind(format: string | undefined): "date" | "time" | null {
  const bare = (format ?? "")
    .replace(/"[^"]*"|\\.|[_*]./g, "")
    .replace(/am\/pm|a\/p/gi, "");
  if (/\[(?:h+|m+|s+)\]/i.test(bare)) return "time";
  const sections = bare.replace(/\[[^\]]*\]/g, "").split(";");
  let kind: "time" | null = null;
  for (const section of sections) {
    const parts = section.toLowerCase().match(/y+|m+|d+|h+|s+/g) ?? [];
    for (const [i, part] of parts.entries()) {
      // One or two m next to hours or seconds are minutes.
      const minutes =
        part.length <= 2 &&
        (parts[i - 1]?.startsWith("h") || parts[i + 1]?.startsWith("s"));
      if (/[yd]/.test(part) || (part.startsWith("m") && !minutes)) {
        return "date";
      }
      kind = "time";
    }
  }
  return kind;
}

const ISO =
  /^(?:(\d{4})-(\d\d)-(\d\d))?(?:(?:^|T)(\d\d):(\d\d)(?::(\d\d(?:\.\d+)?))?Z?)?$/;
export const DAY_MS = 86_400_000;
/** 1970-01-01 as Excel counts days. */
export const EPOCH_DAY = 25_569;
/** 1900-03-01. Before it Excel counts a day that never was. */
const FIRST_DAY = 61;

/**
 * An ISO date, a time or both as Excel's number for it, with a format to show
 * it. Null when it is none, or has an offset from UTC.
 */
export function isoDate(
  text: string
): { serial: number; format: string } | null {
  const match = ISO.exec(text.trim());
  if (!match?.[0]) return null;
  const [, year, month, day, hours, minutes, seconds] = match;
  const time =
    Number(hours ?? 0) * 3600 +
    Number(minutes ?? 0) * 60 +
    Number(seconds ?? 0);
  if (
    Number(hours ?? 0) > 23 ||
    Number(minutes ?? 0) > 59 ||
    Number(seconds ?? 0) >= 60
  ) {
    return null;
  }
  if (!year) return { serial: time / 86_400, format: "hh:mm:ss" };
  const ms = Date.UTC(Number(year), Number(month) - 1, Number(day));
  // Date takes February 30 for March 2.
  if (new Date(ms).toISOString().slice(0, 10) !== `${year}-${month}-${day}`) {
    return null;
  }
  const days = ms / DAY_MS + EPOCH_DAY;
  if (days < FIRST_DAY) return null;
  return {
    serial: days + time / 86_400,
    format: hours ? "yyyy-mm-dd hh:mm:ss" : "yyyy-mm-dd",
  };
}
