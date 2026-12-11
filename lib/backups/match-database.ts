/**
 * The database a backup file was taken from, read from its name
 * ("<database>_..."): the longest of `names` the file name starts with,
 * followed by "_"; null without a match. Pure, so the server and the restore
 * dialog share it.
 */
export function matchBackupDatabase(
  fileName: string,
  names: readonly string[]
): string | null {
  let best: string | null = null;
  for (const name of names) {
    if (
      name !== "" &&
      fileName.startsWith(`${name}_`) &&
      (best === null || name.length > best.length)
    ) {
      best = name;
    }
  }
  return best;
}
