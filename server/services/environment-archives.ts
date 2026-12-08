import { createReadStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { type AccessScope, accessScopeFromSession } from "@/lib/access-scope";
import type { WriteVia } from "@/lib/activity";
import type { EnvironmentArchive } from "@/lib/db/schema";
import { LOCAL_BACKUP_ROOT } from "@/lib/instance-backup/archive";
import { legacy } from "@/lib/legacy";
import {
  ENV_ARCHIVE_PREFIX,
  ENV_ARCHIVE_RETENTION_DAYS,
  legacyArchivePrefix,
} from "@/lib/teardown/archive";
import { loadArchiveStore } from "@/lib/teardown/archive-store";
import {
  deleteArchiveRow,
  getArchive,
  listArchives,
  listPrunableArchives,
} from "@/lib/teardown/repository";
import { normalizeKeyPrefix } from "@/lib/validation";
import { CodedHTTPException, notFound } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";
import {
  requireInstanceManage,
  requireInstanceManageIn,
} from "@/server/services/instance-backups";

// Admin → Instance → Backups, "Deleted environments": what a teardown kept
// (lib/teardown/archive), listed and downloaded by org instance:manage, and
// deleted by the daily prune after ENV_ARCHIVE_RETENTION_DAYS.
//
// A file is read only by a name the archive row lists, under the row's own
// prefix, and only once that prefix has the shape the archive step writes
// (`<root>/<instance>/env-archives/<id>/`, or
// `[<destination key prefix>]menara-env-archives/<instance>/<id>/`): nothing
// from the request becomes a path or an S3 key. An S3 archive is read where
// lib/teardown/archive-store finds it: the backup destination it was written
// to while that still points at its bucket, or the S3 connection an older
// archive names.

const DAY_MS = 86_400_000;

// The names lib/teardown/archive writes: `<kind>-<slug>-<hash>.<ext>`.
const FILE_NAME_RE = /^[a-z0-9][a-z0-9_.-]*$/;

export type EnvironmentArchiveListItem = Pick<
  EnvironmentArchive,
  | "id"
  | "projectName"
  | "environmentName"
  | "createdAt"
  | "expiresAt"
  | "completedAt"
  | "files"
>;

export async function listEnvironmentArchives(): Promise<
  EnvironmentArchiveListItem[]
> {
  return listEnvironmentArchivesFor(await accessScopeFromSession());
}

/** The archive list (names and sizes; the files stay UI-only), for a scope. */
export async function listEnvironmentArchivesFor(
  scope: AccessScope,
  via?: WriteVia
): Promise<EnvironmentArchiveListItem[]> {
  await requireInstanceManageIn(scope, via, "read");
  return (await listArchives()).map((archive) => ({
    id: archive.id,
    projectName: archive.projectName,
    environmentName: archive.environmentName,
    createdAt: archive.createdAt,
    expiresAt: archive.expiresAt,
    // null while the teardown has not deleted the environment yet.
    completedAt: archive.completedAt,
    files: archive.files,
  }));
}

/**
 * The local dir of an archive, or null unless its prefix is
 * `<LOCAL_BACKUP_ROOT>/<instance>/env-archives/<id>/` with no `..`.
 */
function localDir(archive: EnvironmentArchive): string | null {
  const prefix = archive.keyPrefix;
  if (!prefix.endsWith("/") || prefix.split("/").includes("..")) return null;
  const dir = resolve(prefix);
  const root = resolve(LOCAL_BACKUP_ROOT);
  const instanceDir = dirname(dirname(dir));
  const ok =
    basename(dir) === archive.id &&
    basename(dirname(dir)) === "env-archives" &&
    dirname(instanceDir) === root &&
    basename(instanceDir) !== "";
  return ok ? dir : null;
}

/**
 * Whether an S3 prefix is `menara-env-archives/<instance>/<id>/` (or the legacy
 * equivalent, on a migrated install), after the
 * backup destination's own key prefix (a normalised one) for an archive
 * written there; an older archive has none.
 */
function s3PrefixOk(archive: EnvironmentArchive): boolean {
  const parts = archive.keyPrefix.split("/");
  if (parts.length < 4) return false;
  const [root, instance, id, end] = parts.slice(-4);
  const lead = parts.slice(0, -4);
  const leadPrefix = `${lead.join("/")}/`;
  const normalised = normalizeKeyPrefix(leadPrefix);
  const leadOk =
    lead.length === 0 ||
    (archive.inBackupDestination &&
      normalised.ok &&
      normalised.prefix === leadPrefix);
  const l = legacy();
  const rootOk =
    `${root}/` === ENV_ARCHIVE_PREFIX ||
    // A migrated install's older archives: its previous root and instance.
    (l !== null && `${root}/${instance}/` === legacyArchivePrefix(l));
  return (
    leadOk &&
    rootOk &&
    instance !== undefined &&
    instance !== "" &&
    instance !== ".." &&
    id === archive.id &&
    end === ""
  );
}

async function connectionGone(): Promise<never> {
  const t = await getServerTranslator("instanceBackups.errors");
  throw new CodedHTTPException(
    404,
    "backupDestinationNotFound",
    t("backupDestinationNotFound")
  );
}

/**
 * One listed file of an archive as a stream (local file, or the object in
 * the S3 connection the archive was written to), read as the response
 * consumes it, with its size. 404 when the archive, the name in its list,
 * or the file is not there; 404 `backupDestinationNotFound` when the
 * archive's S3 location is gone (its connection deleted, or the backup
 * destination moved to another bucket or removed).
 */
export async function openArchiveFile(
  id: string,
  name: string
): Promise<{ name: string; size: number; stream: Readable }> {
  await requireInstanceManage();
  const archive = (await getArchive(id)) ?? notFound();
  const file = archive.files.find((f) => f.name === name);
  if (!file || !FILE_NAME_RE.test(file.name)) notFound();

  if (archive.location === "local") {
    const dir = localDir(archive) ?? notFound();
    const path = `${dir}${sep}${file.name}`;
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) notFound();
    return { name: file.name, size: info.size, stream: createReadStream(path) };
  }
  if (!s3PrefixOk(archive)) notFound();
  const store = (await loadArchiveStore(archive)) ?? (await connectionGone());
  try {
    return {
      name: file.name,
      // The size the archive step uploaded.
      size: file.size,
      stream: await store.read(`${archive.keyPrefix}${file.name}`),
    };
  } catch (error) {
    console.error(`Failed to read environment archive ${id}:`, error);
    notFound();
  }
}

class ConnectionGone extends Error {}

/** Deletes an archive's files: the S3 objects under its prefix, or its dir. */
async function deleteArchiveFiles(archive: EnvironmentArchive): Promise<void> {
  if (archive.location === "local") {
    const dir = localDir(archive);
    if (!dir) throw new Error("the archive's local path is not an archive dir");
    await rm(dir, { recursive: true, force: true });
    return;
  }
  if (!s3PrefixOk(archive)) {
    throw new Error("the archive's S3 prefix is not an archive prefix");
  }
  const store = await loadArchiveStore(archive);
  if (!store) throw new ConnectionGone();
  const objects = await store.list(archive.keyPrefix);
  if (objects.length > 0) await store.delete(objects.map((o) => o.key));
}

/**
 * The daily prune (job `environment/archives.prune`): for each archive
 * listPrunableArchives selects, deletes its files, then its row. An archive
 * whose files cannot be deleted keeps its row, so the next prune tries
 * again; so does an S3 archive whose location is gone (connection deleted,
 * backup destination moved or removed: its objects may still exist, and the
 * row is the only record of them), reported in one log line per run.
 */
export async function pruneEnvironmentArchives(
  now: Date = new Date()
): Promise<{ deleted: number; failed: number }> {
  const incompleteBefore = new Date(
    now.getTime() - ENV_ARCHIVE_RETENTION_DAYS * DAY_MS
  );
  let deleted = 0;
  let failed = 0;
  const orphaned: string[] = [];
  for (const archive of await listPrunableArchives(now, incompleteBefore)) {
    try {
      await deleteArchiveFiles(archive);
      await deleteArchiveRow(archive.id);
      deleted++;
    } catch (error) {
      failed++;
      if (error instanceof ConnectionGone) {
        orphaned.push(archive.id);
        continue;
      }
      console.error(
        `Failed to prune environment archive ${archive.id}:`,
        error instanceof Error ? error.message : error
      );
    }
  }
  if (orphaned.length > 0) {
    console.error(
      `${orphaned.length} expired environment archives kept: their S3 connection no longer exists or the backup destination no longer points at their bucket (${orphaned.join(", ")})`
    );
  }
  return { deleted, failed };
}
