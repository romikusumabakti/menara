import type { BackupEntry } from "@/lib/types";

type Candidate = Pick<BackupEntry, "name" | "database" | "modifiedAt">;

const newer = (a: Candidate, b: Candidate) => {
  const diff = Date.parse(a.modifiedAt) - Date.parse(b.modifiedAt);
  return diff !== 0 ? diff > 0 : a.name > b.name;
};

/**
 * The backups that "Select older backups" picks: every file of a known
 * database except that database's newest (latest modifiedAt, ties broken by
 * the greater name), in input order. Files whose database is unknown are
 * never picked, so each database keeps at least one restore point.
 */
export function olderBackupNames(backups: readonly Candidate[]): string[] {
  const newest = new Map<string, Candidate>();
  for (const backup of backups) {
    if (!backup.database) continue;
    const current = newest.get(backup.database);
    if (!current || newer(backup, current)) newest.set(backup.database, backup);
  }
  return backups
    .filter((b) => b.database && newest.get(b.database) !== b)
    .map((b) => b.name);
}
