import { eq } from "drizzle-orm";
import type { AccessScope } from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import {
  deletableBackupFolder,
  deleteBackupsCommand,
  parseBackupListing,
} from "@/lib/backup-listing";
import { db } from "@/lib/db";
import {
  type DatabasePreviousCopy,
  type EnvironmentWithServers,
  users,
} from "@/lib/db/schema";
import {
  type DbLocation,
  dbLocationOf,
  deletePreviousCopyById,
  getPreviousCopy,
  previousCopySource,
  setPreviousCopy,
  strandedPreviousCopy,
} from "@/lib/db-restore/copies";
import { withDatabaseLocationLock } from "@/lib/db-restore/lock";
import {
  exchangeTempName,
  previousName,
  retiringName,
} from "@/lib/db-restore/names";
import { loadEnvironmentWithServers } from "@/lib/environments";
import { CodedRunFailure } from "@/lib/jobs/coded-run-failure";
import { dbBackupExtensionPattern, dbOsUser } from "@/lib/jobs/commands";
import { enqueue } from "@/lib/queue";
import {
  buildDbShellCommand,
  buildSqlcmdCommand,
  dbAdminUser,
  dbConfig,
} from "@/lib/services";
import { shq } from "@/lib/sh";
import { executeRemoteCommand } from "@/lib/ssh";
import { sshTarget } from "@/lib/ssh-connect";
import { databaseNameSchema, uuidSchema } from "@/lib/validation";
import { CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";
import {
  type DatabaseActor,
  scopeActor,
  sessionActor,
} from "@/server/services/database-actor";
import {
  requireAllowedBackup,
  requireAllowedDatabaseNames,
} from "@/server/services/database-hosts";
import { probeServerDatabases } from "@/server/services/databases";
import { asHttpRefusal } from "@/server/services/previous-copy-guards";
import { createRunOrRefuse } from "@/server/services/teardown-runs";

// The previous copy a restore kept of one database (lib/db-restore/copies):
// what the Databases page shows next to the database, Undo, Delete, and
// recording a copy Menara found but did not record (adopt). The copy is
// keyed by the database's location, so every environment pointing at the
// same database sees the same copy.
//
// Undo and Delete of a swap copy run as jobs (lib/jobs/previous-copy); the
// Undo of a safety dump is an ordinary restore of the recorded file
// (db/restore.requested with the worker-only sourceFolder). Deleting a
// safety dump and adopting run here, under the same location lock.

export type PreviousCopyView = {
  database: string;
  mechanism: "swap" | "dump";
  /** The previous copy's database name (swap) or file name (dump). */
  copyName: string;
  createdAt: string | null;
  sizeBytes: number | null;
  /** The backup restored over it; "undo" when an Undo made the copy. */
  sourceBackup: string | null;
  restoredBy: { id: string; name: string } | null;
  /** Whether the database itself is on the server (else: restore as D). */
  liveExists: boolean;
  /**
   * A D__previous on the server that Menara has no record of (a failed
   * bookkeeping, or one a restore refuses): record it with adopt first.
   */
  adoptable: boolean;
  /**
   * Recorded on the server the database lived on before it moved: it can
   * only be forgotten (Delete), not undone.
   */
  serverMismatch: boolean;
  /**
   * False when the server could not be asked whether the copy is there, or
   * another restore, undo or delete of the database holds its lock.
   */
  verified: boolean;
  /**
   * needsReview: a swap stopped half way left D__retiring or D__swapping of
   * the database (`artifacts`); the record is kept and nothing is offered
   * until someone looks at the server.
   */
  state: "ok" | "needsReview";
  artifacts: string[];
};

type DbService = ReturnType<
  typeof dbConfig<EnvironmentWithServers["services"][number]>
>;

type Target = {
  environment: EnvironmentWithServers;
  dbSvc: DbService;
  loc: DbLocation;
  database: string;
  grantRole: string | null | undefined;
};

/** The engines whose previous copy is a database next to D. */
function swapEngine(dbSvc: DbService): "postgres" | "mssql" | null {
  if (dbSvc.dbType === "mssql") return "mssql";
  if (dbSvc.dbType === "postgres" && dbSvc.dbKind !== "shared") {
    return "postgres";
  }
  return null;
}

const normFor = (engine: string) =>
  engine === "postgres" ? (s: string) => s : (s: string) => s.toLowerCase();

async function refuse(
  status: 404 | 409,
  code: string,
  params: Record<string, string>
): Promise<never> {
  const t = await getServerTranslator("actionErrors");
  throw new CodedHTTPException(status, code, t(code, params), params);
}

/** Coded run failures of the location (unknown, busy) as HTTP refusals. */
async function mapCoded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (
      error instanceof CodedRunFailure &&
      (error.code === "restoreLocationUnknown" ||
        error.code === "restoreLocationBusy")
    ) {
      throw await asHttpRefusal(error, 409);
    }
    throw error;
  }
}

/**
 * The environment, its database service and the database's location, once
 * the caller may act on `database` there (a confined caller on a shared
 * host only on their own binding's databases).
 */
async function target(
  environmentId: string,
  database: string,
  grantRole: string | null | undefined
): Promise<Target> {
  if (!uuidSchema.safeParse(environmentId).success) {
    throw new Error("Invalid environment id");
  }
  const environment = await loadEnvironmentWithServers(environmentId);
  if (!environment) throw new Error("Environment not found");
  const dbSvc = dbConfig(environment);
  // The configured database is operator config; any other name is held to
  // the identifier rule before it reaches a command.
  if (
    database !== dbSvc.dbName &&
    !databaseNameSchema.safeParse(database).success
  ) {
    throw new Error("Invalid database name");
  }
  await requireAllowedDatabaseNames(environment, grantRole, [database]);
  const loc = await mapCoded(async () => dbLocationOf(dbSvc));
  return { environment, dbSvc, loc, database, grantRole };
}

/** A command in the database's backup folders, as its OS user. */
function inFolder(t: Target, inner: string): Promise<string> {
  const { dbSvc } = t;
  return executeRemoteCommand(
    sshTarget(dbSvc.server),
    buildDbShellCommand(dbSvc.serviceType, dbSvc.serviceName, inner, {
      runAsUser: dbOsUser(dbSvc.dbType),
      server: dbSvc.server,
    }),
    60_000
  );
}

async function fileExists(
  t: Target,
  folder: string,
  file: string
): Promise<boolean> {
  const out = await inFolder(
    t,
    `if [ -e ${shq(`${folder}/${file}`)} ]; then echo present; else echo absent; fi`
  );
  if (/\bpresent\b/.test(out)) return true;
  if (/\babsent\b/.test(out)) return false;
  throw new Error(`Could not check whether ${file} exists`);
}

async function restoredByOf(
  row: DatabasePreviousCopy
): Promise<PreviousCopyView["restoredBy"]> {
  if (!row.restoredBy) return null;
  const [user] = await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(eq(users.id, row.restoredBy))
    .limit(1);
  return user ?? null;
}

async function viewOf(
  row: DatabasePreviousCopy,
  extra: Pick<PreviousCopyView, "liveExists" | "serverMismatch" | "verified"> &
    Partial<Pick<PreviousCopyView, "state" | "artifacts">>
): Promise<PreviousCopyView> {
  return {
    database: row.database,
    mechanism: row.mechanism,
    copyName: row.copyName,
    createdAt: row.createdAt.toISOString(),
    sizeBytes: row.sizeBytes,
    sourceBackup: row.sourceBackup,
    restoredBy: await restoredByOf(row),
    adoptable: false,
    state: "ok",
    artifacts: [],
    ...extra,
  };
}

// --- read ----------------------------------------------------------------------

type Listed = {
  name: string;
  sizeBytes: number | null;
  createdAt: string | null;
};

/**
 * Every database on the server as the worker sees it (templates included,
 * Ruling 23: a previous copy keeps D's IS_TEMPLATE flag), by
 * engine-normalised name, with its size and — on SQL Server — when it was
 * created. PostgreSQL keeps no creation time.
 */
async function probeCopyListing(t: Target): Promise<Map<string, Listed>> {
  const { dbSvc } = t;
  const norm = normFor(dbSvc.dbType);
  const rows: Listed[] = [];
  if (dbSvc.dbType === "mysql") {
    for (const e of await probeServerDatabases(t.environment)) {
      rows.push({
        name: e.name,
        sizeBytes: e.sizeBytes ?? null,
        createdAt: null,
      });
    }
  } else if (dbSvc.dbType === "mssql") {
    if (!dbSvc.dbPassword) throw new Error("dbPassword is required");
    const out = await executeRemoteCommand(
      sshTarget(dbSvc.server),
      buildSqlcmdCommand(
        "SET NOCOUNT ON; SELECT name + '|' + COALESCE(CAST(CAST((SELECT SUM(mf.size) FROM sys.master_files mf WHERE mf.database_id = d.database_id) AS BIGINT) * 8192 AS VARCHAR(32)), '') + '|' + CONVERT(VARCHAR(33), d.create_date, 126) FROM sys.databases d;",
        dbAdminUser(dbSvc.dbType, dbSvc.dbUser),
        dbSvc.dbPassword,
        dbSvc.serviceType,
        dbSvc.serviceName,
        ["-h", "-1", "-W"]
      )
    );
    for (const line of out.split("\n").map((l) => l.trim())) {
      const parts = line.split("|");
      if (parts.length < 3) continue;
      const created = parts.pop() ?? "";
      const size = parts.pop() ?? "";
      const name = parts.join("|");
      if (!name) continue;
      // create_date is the server's local time without a zone.
      rows.push({
        name,
        sizeBytes: /^\d+$/.test(size) ? Number(size) : null,
        createdAt: /^\d{4}-\d{2}-\d{2}T/.test(created) ? created : null,
      });
    }
  } else {
    // Hex, so no database name can break the line-per-row output.
    const query =
      "SELECT encode(convert_to(datname, 'UTF8'), 'hex') || '|' || pg_database_size(oid) FROM pg_database";
    const out = await executeRemoteCommand(
      sshTarget(dbSvc.server),
      buildDbShellCommand(
        dbSvc.serviceType,
        dbSvc.serviceName,
        `psql -X -U postgres -tAc ${shq(query)}`,
        { runAsUser: "postgres", server: dbSvc.server }
      )
    );
    for (const line of out.split("\n")) {
      const m = /^((?:[0-9a-f]{2})+)\|(\d*)$/.exec(line.trim());
      if (!m?.[1]) continue;
      rows.push({
        name: Buffer.from(m[1], "hex").toString("utf8"),
        sizeBytes: m[2] ? Number(m[2]) : null,
        createdAt: null,
      });
    }
  }
  return new Map(rows.map((r) => [norm(r.name), r]));
}

/** D__retiring / D__swapping of `database` on the server (a swap that stopped half way). */
function halfSwapArtifacts(
  engine: "postgres" | "mssql",
  database: string,
  listed: Map<string, Listed>
): string[] {
  const norm = normFor(engine);
  return [retiringName(engine, database), exchangeTempName(engine, database)]
    .map((n) => listed.get(norm(n))?.name)
    .filter((n): n is string => n !== undefined);
}

/**
 * The previous copy of `database` as the Databases page shows it, checked
 * against the server without the location lock (Ruling 24). A recorded
 * copy that is gone (dropped or removed outside Menara) loses its record —
 * under a try of the lock, after checking again, by the record's id — and
 * null comes back; with the lock busy the record is shown as it is,
 * unverified. A half-finished swap (D__retiring / D__swapping on the
 * server) keeps the record and the view says needsReview. An unrecorded D__previous is
 * offered for adopting (with its size and, on SQL Server, its age), never
 * adopted here; a copy recorded on the server the database moved away from
 * is offered for forgetting.
 */
export async function getPreviousCopyFor(
  environmentId: string,
  database: string
): Promise<PreviousCopyView | null> {
  return previousCopyView(sessionActor, environmentId, database);
}

/** getPreviousCopyFor for a scope (an agent's); never a strong sign-in. */
export async function previousCopyViewFor(
  scope: AccessScope,
  environmentId: string,
  database: string
): Promise<PreviousCopyView | null> {
  return previousCopyView(scopeActor(scope), environmentId, database);
}

async function previousCopyView(
  actor: DatabaseActor,
  environmentId: string,
  database: string
): Promise<PreviousCopyView | null> {
  const { grantRole } = await actor.requireAny({ environmentId }, [
    { database: ["restore"] },
    { database: ["backup"] },
    { database: ["drop"] },
  ]);
  const t = await target(environmentId, database, grantRole);
  const row = await getPreviousCopy(t.loc, database);
  const engine = swapEngine(t.dbSvc);
  const norm = normFor(t.dbSvc.dbType);

  const listing = async (): Promise<Map<string, Listed> | null> => {
    try {
      return await probeCopyListing(t);
    } catch (error) {
      console.error(
        `Failed to list the databases of environment ${environmentId}:`,
        error
      );
      return null;
    }
  };

  if (!row) {
    const stranded = await strandedPreviousCopy(
      t.loc,
      database,
      t.environment.projectId
    );
    if (stranded) {
      return await viewOf(stranded, {
        liveExists: (await listing())?.has(norm(database)) ?? true,
        serverMismatch: true,
        verified: false,
      });
    }
    if (!engine) return null;
    const listed = await listing();
    const copy = listed?.get(norm(previousName(engine, database)));
    if (!listed || !copy) return null;
    return {
      database,
      mechanism: "swap",
      copyName: copy.name,
      createdAt: copy.createdAt,
      sizeBytes: copy.sizeBytes,
      sourceBackup: null,
      restoredBy: null,
      liveExists: listed.has(norm(database)),
      adoptable: true,
      serverMismatch: false,
      verified: true,
      state: "ok",
      artifacts: [],
    };
  }

  const unverified = async () =>
    await viewOf(row, {
      liveExists: true,
      serverMismatch: false,
      verified: false,
    });
  // Checked without the lock (a page read must never make a restore, undo
  // or delete of this database wait); the lock is taken only to remove a
  // record that is gone.
  const first = await assess(t, row, await listing());
  if (first.kind === "view") return first.view;
  try {
    return await withDatabaseLocationLock(
      t.loc,
      t.dbSvc.dbType,
      database,
      async () => {
        // The record may have changed before the lock was ours: only this
        // very record, checked again, is removed.
        const current = await getPreviousCopy(t.loc, database);
        if (!current) return null;
        if (current.id !== row.id) {
          return await viewOf(current, {
            liveExists: true,
            serverMismatch: false,
            verified: false,
          });
        }
        const again = await assess(t, current, await listing());
        if (again.kind === "view") return again.view;
        await deletePreviousCopyById(current.id);
        return null;
      }
    );
  } catch (error) {
    // Someone is changing this very copy: show the record as it is.
    if (
      error instanceof CodedRunFailure &&
      error.code === "restoreLocationBusy"
    ) {
      return await unverified();
    }
    throw error;
  }
}

/**
 * A recorded copy against the server's listing: its view, or "gone" when
 * the copy is no longer there and nothing half-finished explains it (the
 * caller removes the record under the lock).
 */
async function assess(
  t: Target,
  row: DatabasePreviousCopy,
  listed: Map<string, Listed> | null
): Promise<{ kind: "view"; view: PreviousCopyView } | { kind: "gone" }> {
  const { database } = t;
  const norm = normFor(t.dbSvc.dbType);
  const view = async (
    extra: Parameters<typeof viewOf>[1]
  ): Promise<{ kind: "view"; view: PreviousCopyView }> => ({
    kind: "view",
    view: await viewOf(row, extra),
  });
  const liveExists = listed?.has(norm(database)) ?? true;
  if (!listed) {
    return await view({ liveExists, serverMismatch: false, verified: false });
  }
  if (row.mechanism === "swap") {
    const engine = swapEngine(t.dbSvc);
    const artifacts = engine ? halfSwapArtifacts(engine, database, listed) : [];
    if (artifacts.length > 0) {
      return await view({
        liveExists,
        serverMismatch: false,
        verified: true,
        state: "needsReview",
        artifacts,
      });
    }
    if (!listed.has(norm(row.copyName))) return { kind: "gone" };
    return await view({ liveExists, serverMismatch: false, verified: true });
  }
  const source = previousCopySource(row);
  const folder = source ? deletableBackupFolder(source.folder) : null;
  if (!source || !folder) {
    return await view({ liveExists, serverMismatch: false, verified: false });
  }
  let exists: boolean | null = null;
  try {
    exists = await fileExists(t, folder, source.filename);
  } catch (error) {
    console.error(`Failed to check the previous copy of ${database}:`, error);
  }
  if (exists === false) return { kind: "gone" };
  return await view({
    liveExists,
    serverMismatch: false,
    verified: exists === true,
  });
}

// --- undo ----------------------------------------------------------------------

/**
 * Undo the restore of `database` (permission database:restore). A swap copy:
 * a job that exchanges D and its previous copy, or renames the copy to D
 * when D is gone. A safety dump: an ordinary restore of the recorded file
 * from the recorded folder, which first saves the current state as the new
 * safety dump, so the undo can be undone.
 */
export async function undoRestore(
  environmentId: string,
  database: string
): Promise<{ runId: string }> {
  return requestUndo(sessionActor, environmentId, database);
}

/** undoRestore for a scope (an agent's); never a strong sign-in. */
export async function undoRestoreFor(
  scope: AccessScope,
  environmentId: string,
  database: string,
  via?: WriteVia
): Promise<{ runId: string }> {
  return requestUndo(scopeActor(scope, via), environmentId, database);
}

async function requestUndo(
  actor: DatabaseActor,
  environmentId: string,
  database: string
): Promise<{ runId: string }> {
  const { userId, grantRole } = await actor.require(
    { environmentId },
    { database: ["restore"] }
  );
  const t = await target(environmentId, database, grantRole);
  const row = await getPreviousCopy(t.loc, database);
  if (!row) await refuse(404, "previousCopyNotFound", { database });
  const copy = row as DatabasePreviousCopy;
  const engine = swapEngine(t.dbSvc);

  let runId: string;
  if (copy.mechanism === "swap") {
    if (!engine) await refuse(404, "previousCopyNotFound", { database });
    runId = await createRunOrRefuse({
      environmentId: t.environment.id,
      userId,
      description: `Undo restore of ${database}`,
      kind: "restore",
    });
    await enqueue("db/previous-copy.undo.requested", {
      environmentId: t.environment.id,
      database,
      runId,
    });
  } else {
    const source = previousCopySource(copy);
    const folder = source ? deletableBackupFolder(source.folder) : null;
    if (!source || !folder || engine) {
      await refuse(404, "previousCopyNotFound", { database });
    }
    const file = (source as { filename: string }).filename;
    // A confined caller restores only their own binding's files.
    await requireAllowedBackup(t.environment, t.grantRole, file);
    runId = await createRunOrRefuse({
      environmentId: t.environment.id,
      userId,
      description: `Undo restore of ${database} (from ${file})`,
      kind: "restore",
    });
    await enqueue("db/restore.requested", {
      environmentId: t.environment.id,
      filename: file,
      // Only a non-default target is forwarded, as for any restore.
      database: database === t.dbSvc.dbName ? undefined : database,
      restartBackend: false,
      sourceFolder: folder as string,
      runId,
    });
  }
  await recordActivity({
    actorId: userId,
    action: "database.restoreUndone",
    entityType: "environment",
    entityId: t.environment.id,
    data: {
      environment: t.environment.name,
      database,
      mechanism: copy.mechanism,
      copy: copy.copyName,
      runId,
      ...viaActivityData(actor.via),
    },
  });
  return { runId };
}

// --- delete --------------------------------------------------------------------

/**
 * The kind of the previous copy of `database` a delete would act on (the
 * recorded one, else one stranded on the server the database moved from),
 * for the agent runner's permission pre-check before it asks for an
 * approval: a swap copy is deleted with database:drop, a safety dump with
 * database:backup (deletePreviousCopy checks the same). The caller has
 * resolved an environment it sees; only the kind is revealed.
 * previousCopyNotFound (404) when there is none.
 */
export async function previousCopyMechanism(
  environmentId: string,
  database: string
): Promise<"swap" | "dump"> {
  const t = await target(environmentId, database, null);
  const copy =
    (await getPreviousCopy(t.loc, database)) ??
    (await strandedPreviousCopy(t.loc, database, t.environment.projectId));
  if (!copy) return await refuse(404, "previousCopyNotFound", { database });
  return copy.mechanism;
}

/**
 * Delete the previous copy of `database`; Undo is no longer possible. A
 * swap copy is dropped by a job (database:drop); a safety dump's file is
 * removed from its recorded folder here (database:backup) — a file already
 * gone only loses its record. A copy stranded on another server is only
 * forgotten (its record removed): Menara no longer knows how to reach it.
 * Returns the job's run, or null when nothing had to run.
 */
export async function deletePreviousCopy(
  environmentId: string,
  database: string
): Promise<{ runId: string | null }> {
  return removePreviousCopy(sessionActor, environmentId, database);
}

/** deletePreviousCopy for a scope (an agent's); never a strong sign-in. */
export async function deletePreviousCopyFor(
  scope: AccessScope,
  environmentId: string,
  database: string,
  via?: WriteVia
): Promise<{ runId: string | null }> {
  return removePreviousCopy(scopeActor(scope, via), environmentId, database);
}

async function removePreviousCopy(
  actor: DatabaseActor,
  environmentId: string,
  database: string
): Promise<{ runId: string | null }> {
  const { userId, grantRole } = await actor.requireAny({ environmentId }, [
    { database: ["drop"] },
    { database: ["backup"] },
  ]);
  const t = await target(environmentId, database, grantRole);
  const row = await getPreviousCopy(t.loc, database);
  const stranded = row
    ? null
    : await strandedPreviousCopy(t.loc, database, t.environment.projectId);
  const copy = row ?? stranded;
  if (!copy) return await refuse(404, "previousCopyNotFound", { database });
  // Dropping a database is engineers' work; removing a file is a backup
  // deletion.
  await actor.require(
    { environmentId },
    copy.mechanism === "swap"
      ? { database: ["drop"] }
      : { database: ["backup"] }
  );
  if (copy.mechanism === "dump") {
    await requireAllowedBackup(t.environment, t.grantRole, copy.copyName);
  }

  let runId: string | null = null;
  let forgotten = false;
  if (stranded) {
    await deletePreviousCopyById(stranded.id);
    forgotten = true;
  } else if (copy.mechanism === "swap") {
    if (!swapEngine(t.dbSvc)) {
      return await refuse(404, "previousCopyNotFound", { database });
    }
    runId = await createRunOrRefuse({
      environmentId: t.environment.id,
      userId,
      description: `Delete previous version of ${database}`,
    });
    await enqueue("db/previous-copy.delete.requested", {
      environmentId: t.environment.id,
      database,
      runId,
    });
  } else {
    forgotten = await deleteSafetyDump(t, copy);
  }
  await recordActivity({
    actorId: userId,
    action: "database.previousCopyDeleted",
    entityType: "environment",
    entityId: t.environment.id,
    data: {
      environment: t.environment.name,
      database,
      mechanism: copy.mechanism,
      copy: copy.copyName,
      ...(forgotten && { forgotten: "true" }),
      ...(runId && { runId }),
      ...viaActivityData(actor.via),
    },
  });
  return { runId };
}

/**
 * Remove a safety dump from the folder recorded for it, then its record,
 * under the location lock. Returns true when only the record went (the file
 * was gone, or its folder is not recorded).
 */
async function deleteSafetyDump(
  t: Target,
  copy: DatabasePreviousCopy
): Promise<boolean> {
  const source = previousCopySource(copy);
  const folder = source ? deletableBackupFolder(source.folder) : null;
  return await mapCoded(() =>
    withDatabaseLocationLock(
      t.loc,
      t.dbSvc.dbType,
      t.database,
      async (lock) => {
        const current = await getPreviousCopy(t.loc, t.database);
        if (current?.id !== copy.id) {
          return await refuse(404, "previousCopyNotFound", {
            database: t.database,
          });
        }
        if (!source || !folder) {
          // Where the file is was never recorded: only the record goes, and
          // the file shows in the backup list again.
          await deletePreviousCopyById(copy.id);
          return true;
        }
        if (!(await fileExists(t, folder, source.filename))) {
          await deletePreviousCopyById(copy.id);
          return true;
        }
        lock.assertHeld();
        let out: string;
        try {
          out = await inFolder(
            t,
            deleteBackupsCommand(folder, [source.filename])
          );
        } catch (error) {
          console.error(
            `Failed to delete the previous copy of ${t.database}:`,
            error
          );
          return await refuse(409, "backupDeleteFailed", {});
        }
        const left = parseBackupListing(
          out,
          dbBackupExtensionPattern(t.dbSvc.dbType)
        ).some((f) => f.name === source.filename);
        if (left) return await refuse(409, "backupDeleteFailed", {});
        await deletePreviousCopyById(copy.id);
        return false;
      }
    )
  );
}

// --- adopt ---------------------------------------------------------------------

/**
 * Record the D__previous Menara found on the server but has no record of,
 * so a restore it blocks (restoreNameReserved, restoreNeedsReview) can go
 * ahead, and the copy can be undone or deleted. Permission database:drop:
 * a recorded copy is dropped by the next restore of D (Ruling 22). Only for
 * the engines that keep a database copy.
 */
export async function adoptPreviousCopy(
  environmentId: string,
  database: string
): Promise<{ copyName: string }> {
  return recordFoundCopy(sessionActor, environmentId, database);
}

/** adoptPreviousCopy for a scope (an agent's); never a strong sign-in. */
export async function adoptPreviousCopyFor(
  scope: AccessScope,
  environmentId: string,
  database: string,
  via?: WriteVia
): Promise<{ copyName: string }> {
  return recordFoundCopy(scopeActor(scope, via), environmentId, database);
}

async function recordFoundCopy(
  actor: DatabaseActor,
  environmentId: string,
  database: string
): Promise<{ copyName: string }> {
  const { userId, grantRole } = await actor.require(
    { environmentId },
    { database: ["drop"] }
  );
  const t = await target(environmentId, database, grantRole);
  const engine = swapEngine(t.dbSvc);
  if (!engine) {
    return await refuse(409, "previousCopyNotAdoptable", { database });
  }
  const copyName = previousName(engine, database);
  const norm = normFor(engine);
  await mapCoded(() =>
    withDatabaseLocationLock(t.loc, engine, database, async () => {
      if (await getPreviousCopy(t.loc, database)) {
        await refuse(409, "previousCopyExists", { database });
      }
      const listed = (await probeCopyListing(t)).get(norm(copyName));
      if (!listed) await refuse(404, "previousCopyNotFound", { database });
      await setPreviousCopy(t.loc, database, {
        mechanism: "swap",
        copyName,
        copyFolder: null,
        sizeBytes: listed?.sizeBytes ?? null,
        sourceBackup: "adopted",
        runId: null,
        restoredBy: userId,
      });
    })
  );
  await recordActivity({
    actorId: userId,
    action: "database.previousCopyAdopted",
    entityType: "environment",
    entityId: t.environment.id,
    data: {
      environment: t.environment.name,
      database,
      copy: copyName,
      ...viaActivityData(actor.via),
    },
  });
  return { copyName };
}
