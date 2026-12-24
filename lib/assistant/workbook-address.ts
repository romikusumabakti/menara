/** Cell addresses of a workbook: `A1`, `B2:C3` and column letters. */

/** Rows and columns from 1, all included. */
export type Range = {
  top: number;
  left: number;
  bottom: number;
  right: number;
};

/** `A` to `ZZZ` in any case, also with spaces around it. */
export const isColumn = (text: string) => /^\s*[A-Z]{1,3}\s*$/i.test(text);

/** `A` is 0, `AB` is 27. */
export function columnIndex(letters: string): number {
  let index = 0;
  for (const letter of letters.toUpperCase()) {
    index = index * 26 + letter.charCodeAt(0) - 64;
  }
  return index - 1;
}

/** The other way around, with columns counted from 1: 28 is `AB`. */
export function columnLetters(column: number): string {
  let letters = "";
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  }
  return letters;
}

export function cellAt(
  address: string
): { row: number; column: number } | null {
  const match = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/.exec(address);
  return match?.[1]
    ? { row: Number(match[2]), column: columnIndex(match[1]) + 1 }
    : null;
}

export function rangeOf(ref: string): Range | null {
  const [a, b] = ref.split(":").map(cellAt);
  if (!a || !b) return null;
  return {
    top: Math.min(a.row, b.row),
    left: Math.min(a.column, b.column),
    bottom: Math.max(a.row, b.row),
    right: Math.max(a.column, b.column),
  };
}
