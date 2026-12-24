import { redactSecretLines } from "./secret-filter";

/**
 * The names of a workbook's sheets as the model sees and gives them, the same
 * for reading (upload-reader.ts) and for copying (workbook-build.ts). Without
 * server imports: the workbook worker's bundle has it too.
 */

const MAX_SHEET_LIST_CHARS = 5000;
const MAX_LABEL_CHARS = 100;

/** The credential filter leaves the text as it is. */
export const isClean = (text: string) => redactSecretLines(text).redacted === 0;

/** Names are the same whatever their case and the spaces around them. */
export const sameName = (name: string) => name.trim().toLowerCase();

/**
 * The sheets' names, or `[sheet 2]` (brackets are not allowed in a real name)
 * for one that holds a credential, could break the text or is there twice.
 */
export function sheetLabels(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((name, i) => {
    const usable =
      name.trim() !== "" &&
      name.length <= MAX_LABEL_CHARS &&
      !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name) &&
      !used.has(sameName(name)) &&
      // As it stands in a part: alone, before a row number, and in quotes.
      isClean(`${name}\n${name} 100, 200\n"${name}" (100 rows), "`);
    const label = usable ? name : `[sheet ${i + 1}]`;
    used.add(sameName(label));
    return label;
  });
}

export function sheetList(
  sheets: { label: string; rowCount: number }[]
): string {
  const names = sheets.map(
    ({ label, rowCount }) =>
      `"${label}" (${rowCount} ${rowCount === 1 ? "row" : "rows"})`
  );
  return `Sheets: ${bounded(names)}`;
}

/** The names as a list, as many as fit, and how many more there are. */
export function bounded(names: string[]): string {
  let length = 0;
  let fit = 0;
  for (const name of names) {
    length += name.length + 2;
    if (length > MAX_SHEET_LIST_CHARS) break;
    fit++;
  }
  const more = names.length - fit;
  return `${names.slice(0, fit).join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}
