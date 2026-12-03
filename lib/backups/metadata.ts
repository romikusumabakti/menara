import { and, eq, inArray, sql } from "drizzle-orm";
import { recordActivity } from "@/lib/activity";
import { db } from "@/lib/db";
import { databaseBackups, environments, users } from "@/lib/db/schema";
import type { UserRef } from "@/lib/types";
import { BACKUP_NOTE_ACTIVITY_MAX, BACKUP_NOTE_MAX } from "@/lib/validation";

export type BackupRecord = {
  fileName: string;
  note: string | null;
  createdBy: UserRef | null;
};

/**
 * Record a finished backup. Upserts on (environment, file name): a re-run
 * refreshes size/run/creator and keeps the note that is already there (a new
 * note, when given, replaces it).
 */
export async function upsertBackupRecord(input: {
  environmentId: string;
  fileName: string;
  databaseName: string;
  sizeBytes: number | null;
  createdById: string | null;
  runId: string | null;
  note?: string | null;
}): Promise<void> {
  const note = input.note?.trim() ? input.note : null;
  await db
    .insert(databaseBackups)
    .values({
      environmentId: input.environmentId,
      fileName: input.fileName,
      databaseName: input.databaseName,
      sizeBytes: input.sizeBytes,
      note,
      createdById: input.createdById,
      runId: input.runId,
    })
    .onConflictDoUpdate({
      target: [databaseBackups.environmentId, databaseBackups.fileName],
      set: {
        databaseName: input.databaseName,
        sizeBytes: input.sizeBytes,
        createdById: input.createdById,
        runId: input.runId,
        note: sql`coalesce(excluded.note, ${databaseBackups.note})`,
        updatedAt: new Date(),
      },
    });
}

/** The rows of one environment (optionally only some files), with creators. */
export async function listBackupRecords(
  environmentId: string,
  fileNames?: string[]
): Promise<BackupRecord[]> {
  if (fileNames && fileNames.length === 0) return [];
  const rows = await db
    .select({
      fileName: databaseBackups.fileName,
      note: databaseBackups.note,
      userId: users.id,
      userName: users.name,
      userImage: users.image,
    })
    .from(databaseBackups)
    .leftJoin(users, eq(users.id, databaseBackups.createdById))
    .where(
      and(
        eq(databaseBackups.environmentId, environmentId),
        fileNames ? inArray(databaseBackups.fileName, fileNames) : undefined
      )
    );
  return rows.map((r) => ({
    fileName: r.fileName,
    note: r.note,
    createdBy: r.userId
      ? { id: r.userId, name: r.userName ?? "", image: r.userImage }
      : null,
  }));
}

// "<database>_<ISO timestamp>.sql.gz" -> "<database>"; "" when unrecognised.
export function databaseOf(fileName: string): string {
  return /^(.+?)_\d{4}-\d{2}-\d{2}T/.exec(fileName)?.[1] ?? "";
}

/** Remove the rows of deleted files (only those named, in one environment). */
export async function deleteBackupRecords(
  environmentId: string,
  fileNames: string[]
): Promise<void> {
  if (fileNames.length === 0) return;
  await db
    .delete(databaseBackups)
    .where(
      and(
        eq(databaseBackups.environmentId, environmentId),
        inArray(databaseBackups.fileName, fileNames)
      )
    );
}

/**
 * Set (or clear, with an empty note) the note of a backup file. A file made
 * outside Menara gets a row on its first note, without size or creator.
 * Records `database.backupNoteChanged` with the first 200 characters.
 */
export async function setBackupNote(
  environmentId: string,
  fileName: string,
  note: string,
  actor: { id: string }
): Promise<void> {
  const value = note.trim() === "" ? null : note;
  if (value && value.length > BACKUP_NOTE_MAX) {
    throw new Error(`Note must be at most ${BACKUP_NOTE_MAX} characters`);
  }
  const [environment] = await db
    .select({ name: environments.name })
    .from(environments)
    .where(eq(environments.id, environmentId));
  if (!environment) throw new Error("Environment not found");
  await db
    .insert(databaseBackups)
    .values({
      environmentId,
      fileName,
      databaseName: databaseOf(fileName),
      note: value,
    })
    .onConflictDoUpdate({
      target: [databaseBackups.environmentId, databaseBackups.fileName],
      set: { note: value, updatedAt: new Date() },
    });
  await recordActivity({
    actorId: actor.id,
    action: "database.backupNoteChanged",
    entityType: "environment",
    entityId: environmentId,
    data: {
      environment: environment.name,
      database: databaseOf(fileName),
      file: fileName,
      note: (value ?? "").slice(0, BACKUP_NOTE_ACTIVITY_MAX),
    },
  });
}
