import { z } from "zod";
import {
  BACKUP_DELETE_MAX,
  backupFilenameSchema,
  backupNoteSchema,
  uuidSchema,
} from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import {
  createDatabaseBackup,
  deleteBackups,
  getBackupList,
  restoreDatabaseBackup,
  setBackupNote,
} from "@/server/services/backups";
import { json, query } from "@/server/validation";

// A target database other than the environment's configured one is validated
// by the service (databaseNameSchema), which lets the configured name through
// unchecked — so the router only bounds it.
const targetDatabase = z.string().max(255).optional();

export const backupsRouter = sessionRouter()
  // A synchronous SSH probe of the backup directory: slow, so the client caches
  // it (staleTime 30s) rather than refetching on every navigation.
  .get(
    "/get-backup-list",
    query(z.object({ environmentId: uuidSchema })),
    async (c) => c.json(await getBackupList(c.req.valid("query").environmentId))
  )
  .post(
    "/create-database-backup",
    json(
      z.object({
        environmentId: uuidSchema,
        options: z
          .object({
            compress: z.boolean().optional(),
            database: targetDatabase,
            note: backupNoteSchema.optional(),
          })
          .optional(),
      })
    ),
    async (c) => {
      const { environmentId, options } = c.req.valid("json");
      return c.json(await createDatabaseBackup(environmentId, options));
    }
  )
  .post(
    "/set-backup-note",
    json(
      z.object({
        environmentId: uuidSchema,
        filename: backupFilenameSchema,
        note: backupNoteSchema,
      })
    ),
    async (c) => {
      const { environmentId, filename, note } = c.req.valid("json");
      await setBackupNote(environmentId, filename, note);
      return c.json({ success: true as const });
    }
  )
  .post(
    "/delete-backups",
    json(
      z.object({
        environmentId: uuidSchema,
        // Bounded loosely: the service refuses bad names, an empty list and
        // more than BACKUP_DELETE_MAX with coded, translated errors.
        filenames: z.array(z.string().max(1024)).max(BACKUP_DELETE_MAX * 5),
      })
    ),
    async (c) => {
      const { environmentId, filenames } = c.req.valid("json");
      return c.json(await deleteBackups(environmentId, filenames));
    }
  )
  .post(
    "/restore-database-backup",
    json(
      z.object({
        environmentId: uuidSchema,
        options: z.object({
          filename: backupFilenameSchema,
          restartBackend: z.boolean().optional(),
          database: targetDatabase,
          sourceEnvironmentId: uuidSchema.optional(),
        }),
      })
    ),
    async (c) => {
      const { environmentId, options } = c.req.valid("json");
      return c.json(await restoreDatabaseBackup(environmentId, options));
    }
  );
