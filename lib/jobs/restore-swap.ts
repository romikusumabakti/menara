import {
  mssqlDropAssistantDbUserSql,
  mssqlDropOrphanedMenaraUsersSql,
} from "@/lib/assistant-db/provision";
import {
  type DbLocation,
  getPreviousCopy,
  setPreviousCopy,
} from "@/lib/db-restore/copies";
import {
  restoreDumpUnsupported,
  restoreNameReserved,
  restoreNeedsReview,
  restoreSwapBusy,
  restoreSwapFailed,
  restoreTargetExists,
  type SwapFailureState,
} from "@/lib/db-restore/errors";
import {
  parseRestoreArtifact,
  previousName,
  retiringName,
  scratchName,
} from "@/lib/db-restore/names";
import {
  type MssqlDatabaseState,
  mssqlDropScratchQuery,
  mssqlRenameStateQuery,
  mssqlRenameStep,
  mssqlSwapRecovery,
  mssqlSwapSteps,
  parseMssqlRenameState,
  pgCopyDatabaseSettingsSql,
  pgCreateScratchSql,
  pgDropDatabaseIfExistsSql,
  pgFinalizeDatabaseSql,
  pgSwapSql,
} from "@/lib/db-restore/sql";
import type { CodedRunFailure } from "@/lib/jobs/coded-run-failure";
import {
  buildMssqlMoveClauses,
  MSSQL_FILE_LIST_FLAGS,
  mssqlFileListQuery,
  mssqlRestoreQuery,
  mssqlTargetDirsQuery,
  parseMssqlFileList,
  parseMssqlTargetDirs,
  pgCreateDatabaseQuery,
  pgPsqlPipeline,
  pgQuoteLiteral,
  pgRenameDatabaseQuery,
  pgRestorePipeline,
  sqlQuoteString,
} from "@/lib/jobs/commands";
import { RemoteCommandError } from "@/lib/remote-command-error";
import { shq } from "@/lib/sh";

// The swap mechanism of a database restore (dedicated PostgreSQL, SQL
// Server). The backup is loaded into a scratch database next to the live
// database D; only a complete load is swapped in (D → D__previous, scratch →
// D), and the previous copy recorded before (if any) is retired in the same
// swap (D__previous → D__retiring) and dropped once the new copy is
// recorded. A failure before the swap drops the scratch and leaves D alone.
//
// It only ever drops names this run created (its scratch), leftover scratch
// databases of D, and the previous copy the bookkeeping recorded
// (lib/db-restore/copies) — never a database found by its name alone. The
// caller holds the location lock (withDatabaseLocationLock) around it, so
// no other restore, undo or delete of D runs meanwhile and every scratch of
// D found here is a leftover.

export type SwapEngine = "postgres" | "mssql";

/**
 * A command on the database host: an inner shell for PostgreSQL (run as the
 * postgres OS user), a query for sqlcmd (as the configured admin login).
 */
export type SwapCommand =
  | { kind: "pg"; inner: string }
  | { kind: "sqlcmd"; query: string; flags?: string[] };

export type SwapContext = {
  runId: string;
  /** Where the database lives, the bookkeeping key. */
  loc: DbLocation;
  /** The user who asked for the restore, for the bookkeeping. */
  restoredBy: string | null;
  /** Runs a command; `long` for steps whose duration grows with the data. */
  exec: (cmd: SwapCommand, opts?: { long?: boolean }) => Promise<string>;
  log: (line: string) => Promise<void>;
  /** Logs `label`, runs `fn`, logs the failure and rethrows. */
  step: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
  now?: () => Date;
  /** Pauses between swap attempts (tests pass a recorder). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Throws restoreLocationLockLost when the location lock's session is gone;
   * called right before every destructive step.
   */
  assertLockHeld: () => void;
  /**
   * SQL Server: the Assistant's read-only login of the environment, when it
   * has one. D's database user for it goes along to D__previous in the
   * swap; it is dropped there, so the login reaches no previous copy.
   */
  assistantLogin?: string | null;
  /**
   * SQL Server: the DB client's full login of the environment, when it has
   * one; its db_owner user goes along to D__previous like the Assistant's
   * and is dropped there too (D gets its rights again on the next open).
   */
  dbClientLogin?: string | null;
  /** SQL Server: the DB client's data login, its user dropped likewise. */
  dbClientDataLogin?: string | null;
};

export type SwapRestore = {
  engine: SwapEngine;
  /** The database being restored. */
  d: string;
  /** The backup file's name (bookkeeping, `.gz` detection). */
  filename: string;
  /** The backup file's path as the database service sees it. */
  source: string;
  /** D must not exist (a restore into a new database): never replace it. */
  expectAbsent?: boolean;
};

/**
 * Attempts of the PostgreSQL swap when a session reconnects (55006), with a
 * pause of 1 s, 2 s, 4 s, 8 s between them.
 */
export const PG_SWAP_ATTEMPTS = 5;
const PG_SWAP_BACKOFF_MS = 1000;

/** How long a rename may wait for a lock before the attempt fails. */
const PG_SWAP_LOCK_TIMEOUT = "30s";

/**
 * After the connection dropped mid-script, how long to wait before reading
 * the server back: past PG_SWAP_LOCK_TIMEOUT plus a margin, so a rename still
 * waiting for a lock has committed or given up by then. A session still
 * running the script after it counts as "unknown", never "unchanged".
 */
export const PG_SWAP_DROPPED_WAIT_MS = 45_000;

/** The application_name a run's rename scripts carry, to find their session. */
export function pgSwapSessionName(runId: string): string {
  return `menara_swap_${runId}`;
}

const message = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

// --- reading the server -------------------------------------------------------

export type Present = Map<string, { name: string; state: string }>;

export function pgShell(sql: string): string {
  return `psql -X -At -v ON_ERROR_STOP=on -U postgres -d postgres -c ${shq(sql)}`;
}

/** Every database on the server, keyed by the name as the engine compares it. */
export async function listDatabases(
  ctx: Pick<SwapContext, "exec">,
  engine: SwapEngine
): Promise<Present> {
  const present: Present = new Map();
  if (engine === "postgres") {
    // Hex, so no database name can break the line-per-row output.
    const out = await ctx.exec({
      kind: "pg",
      inner: pgShell(
        "SELECT encode(convert_to(datname, 'UTF8'), 'hex') FROM pg_database"
      ),
    });
    for (const line of out.split("\n")) {
      const hex = line.trim();
      if (!/^(?:[0-9a-f]{2})+$/.test(hex)) continue;
      const name = Buffer.from(hex, "hex").toString("utf8");
      present.set(name, { name, state: "ONLINE" });
    }
    return present;
  }
  const out = await ctx.exec({
    kind: "sqlcmd",
    query:
      "SET NOCOUNT ON;\nSELECT name, database_id, state_desc, user_access_desc FROM sys.databases;",
    flags: MSSQL_FILE_LIST_FLAGS,
  });
  for (const row of parseMssqlRenameState(out)) {
    present.set(row.name.toLowerCase(), { name: row.name, state: row.state });
  }
  return present;
}

/** Size of `name` in bytes as the server reports it, or null. */
export async function databaseSize(
  ctx: Pick<SwapContext, "exec">,
  engine: SwapEngine,
  name: string
): Promise<number | null> {
  try {
    const out =
      engine === "postgres"
        ? await ctx.exec({
            kind: "pg",
            inner: pgShell(`SELECT pg_database_size(${pgQuoteLiteral(name)})`),
          })
        : await ctx.exec({
            kind: "sqlcmd",
            // Allocated size of every file (data and log), in 8 KB pages.
            query:
              "SET NOCOUNT ON;\nSELECT CAST(SUM(CAST(size AS BIGINT)) * 8192 AS VARCHAR(32)) " +
              `FROM sys.master_files WHERE database_id = DB_ID(N'${sqlQuoteString(name)}');`,
            flags: ["-h", "-1", "-W"],
          });
    const line = out
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^\d+$/.test(l))
      .at(-1);
    const n = line === undefined ? Number.NaN : Number(line);
    return Number.isSafeInteger(n) ? n : null;
  } catch {
    return null;
  }
}

// --- changing the server ------------------------------------------------------

export function dropCommand(engine: SwapEngine, name: string): SwapCommand {
  return engine === "postgres"
    ? { kind: "pg", inner: pgPsqlPipeline(pgDropDatabaseIfExistsSql(name)) }
    : { kind: "sqlcmd", query: mssqlDropScratchQuery(name) };
}

function renameCommand(
  engine: SwapEngine,
  from: string,
  to: string
): SwapCommand {
  return engine === "postgres"
    ? { kind: "pg", inner: pgPsqlPipeline(pgRenameDatabaseQuery(from, to)) }
    : { kind: "sqlcmd", query: mssqlRenameStep(from, to) };
}

/** Drop a database this run created; a failure is logged, never thrown. */
async function dropOwn(
  ctx: SwapContext,
  engine: SwapEngine,
  name: string
): Promise<void> {
  await ctx.log(`Removing ${name}`);
  try {
    await ctx.exec(dropCommand(engine, name), { long: true });
  } catch (err) {
    await ctx.log(`⚠ ${name} could not be removed: ${message(err)}`);
  }
}

// --- the restore --------------------------------------------------------------

/**
 * Restore `source` into D by loading it next to D and swapping it in. Returns
 * the previous copy's name (null when D did not exist, so nothing was kept)
 * and the older copy this restore replaced (null when there was none).
 */
export async function restoreBySwap(
  ctx: SwapContext,
  r: SwapRestore
): Promise<{ previous: string | null; replacedCopy: string | null }> {
  const { engine, d } = r;
  const norm =
    engine === "postgres" ? (s: string) => s : (s: string) => s.toLowerCase();
  const scratch = scratchName(engine, d, ctx.now?.() ?? new Date());
  const previous = previousName(engine, d);
  const retiring = retiringName(engine, d);

  const copy = await getPreviousCopy(ctx.loc, d);
  // This very run recorded the copy: it ran before (redelivered after the
  // worker stopped) and D__previous holds D as it was — a second run would
  // retire and drop it.
  if (copy && copy.runId === ctx.runId) {
    throw restoreNeedsReview(d, [copy.copyName], "rerun");
  }
  const present = await listDatabases(ctx, engine);
  const has = (name: string) => present.has(norm(name));
  const dExists = has(d);
  if (r.expectAbsent && dExists) throw restoreTargetExists(d);
  // The bookkeeping says D__previous is the copy Menara keeps for D.
  const recorded =
    copy?.mechanism === "swap" && norm(copy.copyName) === norm(previous);

  const scratches = scratchesOf(engine, d, present, norm);

  if (!dExists) {
    // A dropped D whose copy was kept, or a swap that stopped half way: a
    // fresh D would bury them.
    const artifacts = [
      ...(has(previous) ? [present.get(norm(previous))?.name ?? previous] : []),
      ...(has(retiring) ? [present.get(norm(retiring))?.name ?? retiring] : []),
      ...scratches,
    ];
    if (artifacts.length > 0) throw restoreNeedsReview(d, artifacts);
  } else {
    await cleanUpLeftovers(ctx, engine, d, scratches, {
      present,
      norm,
      recorded,
    });
  }

  if (has(scratch)) throw restoreNameReserved(scratch);
  if (has(retiring)) throw restoreNameReserved(retiring);
  let useRetiring = false;
  if (dExists && has(previous)) {
    if (!recorded) throw restoreNameReserved(previous);
    useRetiring = true;
  }

  await ctx.step(`Restoring into ${scratch}`, () =>
    loadScratch(ctx, r, scratch, dExists)
  );

  await ctx.step(`Swapping ${scratch} into ${d}`, async () => {
    try {
      await (engine === "postgres" ? pgSwap : mssqlSwap)(
        ctx,
        d,
        scratch,
        previous,
        dExists,
        useRetiring ? retiring : null
      );
    } catch (err) {
      // The lock is checked before any rename of the swap, so nothing was
      // renamed: the scratch is still this run's own, safe to drop without
      // the lock.
      if (isLockLost(err)) await dropOwn(ctx, engine, scratch);
      throw err;
    }
  });

  if (engine === "mssql") await dropOrphanedMenaraUsers(ctx, d);

  // D did not exist: there is no previous version to keep.
  if (!dExists) return { previous: null, replacedCopy: null };

  if (engine === "mssql" && ctx.assistantLogin) {
    await dropAssistantUser(ctx, previous, ctx.assistantLogin);
  }
  for (const login of [ctx.dbClientLogin, ctx.dbClientDataLogin]) {
    if (engine === "mssql" && login) {
      await dropDbClientUser(ctx, previous, login);
    }
  }

  const sizeBytes = await databaseSize(ctx, engine, previous);
  const input = {
    mechanism: "swap" as const,
    copyName: previous,
    copyFolder: null,
    sizeBytes,
    sourceBackup: r.filename,
    runId: ctx.runId,
    restoredBy: ctx.restoredBy,
  };
  let bookkept = false;
  for (let attempt = 1; attempt <= 2 && !bookkept; attempt++) {
    try {
      await setPreviousCopy(ctx.loc, d, input);
      bookkept = true;
    } catch (err) {
      await ctx.log(
        `⚠ The previous copy ${previous} could not be recorded (attempt ${attempt} of 2): ${message(err)}`
      );
    }
  }
  if (!bookkept) {
    // The restore itself succeeded.
    if (useRetiring) {
      // The record still describes the older copy, under the same name.
      await ctx.log(
        `⚠ ${d} was restored, but the record of its previous copy could not be updated: it keeps the details (time, backup, size) of the older run while ${previous} now holds the database as it was before this restore. The older copy ${retiring} was left in place; the next restore of ${d} removes it.`
      );
      return { previous, replacedCopy: retiring };
    }
    // Without a record Menara cannot tell its copy from a stranger's, so
    // the next restore stops at it.
    await ctx.log(
      `⚠ ${d} was restored, but its previous copy ${previous} is not recorded. The next restore of ${d} will be refused until the previous copy is resolved.`
    );
    return { previous, replacedCopy: null };
  }

  if (!useRetiring) return { previous, replacedCopy: null };
  if (!lockStillHeld(ctx)) {
    // D is restored and the record points to the new copy: the run has
    // succeeded. Without the lock another run may be at work, so the older
    // copy is left for the next restore of D, which removes it.
    await ctx.log(
      `⚠ The lock was lost; ${retiring} left in place for the next restore to remove`
    );
    return { previous, replacedCopy: retiring };
  }
  await ctx.step("Removing older previous copy", async () => {
    try {
      await ctx.exec(dropCommand(engine, retiring), { long: true });
    } catch (err) {
      // The restore itself succeeded and the bookkeeping already points to
      // the new copy; the old one only costs disk until removed.
      await ctx.log(
        `⚠ The older previous copy ${retiring} could not be removed: ${message(err)}`
      );
    }
  });
  return { previous, replacedCopy: retiring };
}

/**
 * Drop the Assistant login's user from the previous copy (SQL Server). A
 * failure never fails the restore, which has already happened: it is logged
 * for someone to remove by hand.
 */
export async function dropAssistantUser(
  ctx: Pick<SwapContext, "exec" | "log" | "step">,
  previous: string,
  login: string
): Promise<void> {
  await ctx.step(
    `Removing the Assistant's database user from ${previous}`,
    async () => {
      try {
        await ctx.exec({
          kind: "sqlcmd",
          query: mssqlDropAssistantDbUserSql({ database: previous, login }),
        });
      } catch (err) {
        await ctx.log(
          `⚠ The Assistant's database user for ${login} could not be removed from ${previous}: ${message(err)}`
        );
      }
    }
  );
}

/**
 * Drop the restored database's orphaned Menara users (SQL Server): users
 * named like Menara's logins whose SID matches no login here, brought along
 * from the backup's server. A failure is logged, never fails the restore
 * (the grant remaps such a user anyway).
 */
export async function dropOrphanedMenaraUsers(
  ctx: Pick<SwapContext, "exec" | "log" | "step">,
  database: string
): Promise<void> {
  await ctx.step(
    `Removing orphaned Menara users from ${database}`,
    async () => {
      try {
        await ctx.exec({
          kind: "sqlcmd",
          query: mssqlDropOrphanedMenaraUsersSql({ database }),
        });
      } catch (err) {
        await ctx.log(
          `⚠ Orphaned Menara database users could not be removed from ${database}: ${message(err)}`
        );
      }
    }
  );
}

/**
 * Drop a DB client login's user (full or data) from the previous copy (SQL
 * Server), as dropAssistantUser does: the login reaches no previous copy. A failure is
 * logged, never fails the restore.
 */
export async function dropDbClientUser(
  ctx: Pick<SwapContext, "exec" | "log" | "step">,
  previous: string,
  login: string
): Promise<void> {
  await ctx.step(
    `Removing the DB client's database user from ${previous}`,
    async () => {
      try {
        await ctx.exec({
          kind: "sqlcmd",
          query: mssqlDropAssistantDbUserSql({ database: previous, login }),
        });
      } catch (err) {
        await ctx.log(
          `⚠ The DB client's database user for ${login} could not be removed from ${previous}: ${message(err)}`
        );
      }
    }
  );
}

export function isLockLost(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "restoreLocationLockLost"
  );
}

export function lockStillHeld(
  ctx: Pick<SwapContext, "assertLockHeld">
): boolean {
  try {
    ctx.assertLockHeld();
    return true;
  } catch (err) {
    if (isLockLost(err)) return false;
    throw err;
  }
}

/** Scratch databases of D on the server (shortened names included). */
function scratchesOf(
  engine: SwapEngine,
  d: string,
  present: Present,
  norm: (n: string) => string
): string[] {
  // The part before the stamp depends on D only.
  const base = parseRestoreArtifact(scratchName(engine, d, new Date(0)))?.base;
  return [...present.values()]
    .map((e) => e.name)
    .filter((name) => {
      const artifact = parseRestoreArtifact(name);
      return (
        artifact?.kind === "restoring" &&
        base !== undefined &&
        norm(artifact.base) === norm(base)
      );
    });
}

/**
 * Before a new attempt on an existing D: drop the scratch databases of D a
 * crashed run left (the location lock rules out a running one), and resolve
 * a D__retiring a crashed swap left — only when the bookkeeping records
 * D__previous as D's copy: renamed back when D__previous is gone, dropped
 * when it is there. Otherwise it is left in place (the caller then refuses).
 */
async function cleanUpLeftovers(
  ctx: SwapContext,
  engine: SwapEngine,
  d: string,
  scratches: string[],
  s: {
    present: Present;
    norm: (n: string) => string;
    recorded: boolean;
  }
): Promise<void> {
  const { present, norm } = s;
  const has = (name: string) => present.has(norm(name));
  const previous = previousName(engine, d);
  const retiring = retiringName(engine, d);

  for (const name of scratches) {
    ctx.assertLockHeld();
    await ctx.step(`Removing leftover ${name}`, () =>
      ctx.exec(dropCommand(engine, name), { long: true })
    );
    present.delete(norm(name));
  }

  if (!has(retiring)) return;
  if (!s.recorded) {
    await ctx.log(`⚠ ${retiring} is not a copy Menara recorded; left in place`);
    return;
  }
  ctx.assertLockHeld();
  if (!has(previous)) {
    await ctx.step(`Renaming leftover ${retiring} back to ${previous}`, () =>
      ctx.exec(renameCommand(engine, retiring, previous), { long: true })
    );
    const entry = present.get(norm(retiring));
    present.delete(norm(retiring));
    present.set(norm(previous), {
      name: previous,
      state: entry?.state ?? "ONLINE",
    });
  } else {
    await ctx.step(`Removing leftover ${retiring}`, () =>
      ctx.exec(dropCommand(engine, retiring), { long: true })
    );
    present.delete(norm(retiring));
  }
}

/**
 * Create the scratch (like D when D exists) and load the backup into it,
 * then give it D's database-level settings. Any failure after the scratch
 * exists drops it and rethrows.
 */
async function loadScratch(
  ctx: SwapContext,
  r: SwapRestore,
  scratch: string,
  dExists: boolean
): Promise<void> {
  const { engine, d, source } = r;
  let created = false;
  try {
    if (engine === "postgres") {
      const pg = (sql: string): SwapCommand => ({
        kind: "pg",
        inner: pgPsqlPipeline(sql),
      });
      await ctx.exec(
        pg(
          dExists
            ? pgCreateScratchSql(d, scratch)
            : pgCreateDatabaseQuery(scratch)
        ),
        { long: true }
      );
      created = true;
      await ctx.exec(
        {
          kind: "pg",
          inner: pgRestorePipeline(scratch, source, r.filename.endsWith(".gz")),
        },
        { long: true }
      );
      if (dExists) {
        await ctx.exec(pg(pgCopyDatabaseSettingsSql(d, scratch)), {
          long: true,
        });
        await ctx.exec(pg(pgFinalizeDatabaseSql(d, scratch)), { long: true });
      }
      return;
    }
    const files = parseMssqlFileList(
      await ctx.exec({
        kind: "sqlcmd",
        query: mssqlFileListQuery(source),
        flags: MSSQL_FILE_LIST_FLAGS,
      })
    );
    if (files.length === 0) {
      throw new Error(`Could not read file list from backup: ${source}`);
    }
    // The scratch's files go where D's live files are (or the instance
    // defaults when D does not exist), never into the backup's own directory:
    // that may not exist here, or be a Windows path on a Linux server.
    const dirs = parseMssqlTargetDirs(
      await ctx.exec({
        kind: "sqlcmd",
        query: mssqlTargetDirsQuery(d),
        flags: MSSQL_FILE_LIST_FLAGS,
      })
    );
    if (!dirs) {
      throw new Error(
        `Could not determine the target data directory for ${d} on the SQL Server instance`
      );
    }
    // A failed RESTORE can leave the scratch behind (RESTORING).
    created = true;
    await ctx.exec(
      {
        kind: "sqlcmd",
        // Physical files named after the scratch never collide with D's.
        query: mssqlRestoreQuery(
          scratch,
          source,
          buildMssqlMoveClauses(files, scratch, dirs)
        ),
      },
      { long: true }
    );
  } catch (err) {
    if (created) await dropOwn(ctx, engine, scratch);
    // The dump guard in pgRestorePipeline names what it refused.
    const refused =
      err instanceof RemoteCommandError
        ? /restoreDumpUnsupported: (\\connect|CREATE DATABASE|DROP DATABASE)/.exec(
            err.stderr
          )?.[1]
        : undefined;
    if (refused) throw restoreDumpUnsupported(refused);
    throw err;
  }
}

/** Which of the swap's names exist, as booleans in a fixed order. */
type NameState = {
  d: boolean;
  scratch: boolean;
  previous: boolean;
  retiring: boolean;
};

function swapOutcome(
  s: NameState,
  dExists: boolean,
  retiring: string | null
): "before" | "after" | null {
  if (!dExists) {
    if (!s.d && s.scratch) return "before";
    if (s.d && !s.scratch) return "after";
    return null;
  }
  if (retiring === null) {
    if (s.d && s.scratch && !s.previous) return "before";
    if (s.d && !s.scratch && s.previous) return "after";
    return null;
  }
  if (s.d && s.scratch && s.previous && !s.retiring) return "before";
  if (s.d && !s.scratch && s.previous && s.retiring) return "after";
  return null;
}

/**
 * The PostgreSQL swap: one psql session that ends the sessions on the names
 * and runs the renames in one transaction right after (pgSwapSql), so a
 * client has as little time as possible to get back in; a rename waits at
 * most PG_SWAP_LOCK_TIMEOUT for a lock. When a session still got in (55006)
 * it is retried with a growing pause, at most PG_SWAP_ATTEMPTS times, then
 * fails with restoreSwapBusy. Any other failure is decided by reading
 * pg_database back (pgRenamesWithRetries: after a lost connection, only once
 * the script's session is gone). D's connection settings are never changed:
 * a crash at any point must not leave D refusing its application.
 */
async function pgSwap(
  ctx: SwapContext,
  d: string,
  scratch: string,
  previous: string,
  dExists: boolean,
  retiring: string | null
): Promise<void> {
  const renames = !dExists
    ? `BEGIN;\n${pgRenameDatabaseQuery(scratch, d)}\nCOMMIT;`
    : retiring === null
      ? pgSwapSql(d, scratch, previous)
      : pgSwapSql(d, scratch, previous, retiring);
  await pgRenamesWithRetries(ctx, {
    d,
    script: renames,
    what: "swap",
    names: [d, scratch, previous, ...(retiring ? [retiring] : [])],
    outcome: async () => {
      const present = await listDatabases(ctx, "postgres");
      return swapOutcome(
        {
          d: present.has(d),
          scratch: present.has(scratch),
          previous: present.has(previous),
          retiring: retiring !== null && present.has(retiring),
        },
        dExists,
        retiring
      );
    },
    onUnchanged: () => dropOwn(ctx, "postgres", scratch),
    failed: (state, cause) => restoreSwapFailed(state, d, cause),
  });
}

/**
 * Run a PostgreSQL rename script (it ends the sessions on the names, then
 * renames them in one transaction) the way every swap-like step does: one
 * psql session, so a client has as little time as possible to get back in,
 * and a rename waits at most PG_SWAP_LOCK_TIMEOUT for a lock. When a session
 * still got in (55006) it is retried with a growing pause, at most
 * PG_SWAP_ATTEMPTS times, then fails with restoreSwapBusy. Any other failure
 * is decided by `outcome`, which reads the server back: "after" counts as
 * done, "before" runs `onUnchanged` and fails with `failed("unchanged")`,
 * anything else fails with `failed("unknown")`. After a lost connection the
 * script may still be running on the server (COMMIT may or may not come):
 * the read-back waits PG_SWAP_DROPPED_WAIT_MS, and "before" counts only
 * once no session runs the script (by its application_name), else it is
 * "unknown". The lock is checked before every attempt.
 */
export async function pgRenamesWithRetries(
  ctx: Pick<SwapContext, "runId" | "exec" | "log" | "sleep" | "assertLockHeld">,
  r: {
    d: string;
    script: string;
    /** "swap", "undo", "rename": the word the run log uses. */
    what: string;
    /** Every name involved, for the "check the server" line. */
    names: string[];
    outcome: () => Promise<"before" | "after" | null>;
    onUnchanged?: () => Promise<void>;
    failed: (state: SwapFailureState, cause: unknown) => CodedRunFailure;
  }
): Promise<void> {
  const { d, what } = r;
  // Verbose errors carry the SQLSTATE in psql's stderr.
  const session = pgSwapSessionName(ctx.runId);
  const inner = pgPsqlPipeline(
    [
      "\\set VERBOSITY verbose",
      `SET lock_timeout = ${pgQuoteLiteral(PG_SWAP_LOCK_TIMEOUT)};`,
      `SET application_name = ${pgQuoteLiteral(session)};`,
      r.script,
    ].join("\n")
  );
  const sleep =
    ctx.sleep ??
    ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  for (let attempt = 1; ; attempt++) {
    ctx.assertLockHeld();
    try {
      await ctx.exec({ kind: "pg", inner }, { long: true });
      return;
    } catch (err) {
      const inUse =
        err instanceof RemoteCommandError &&
        /\b55006\b|is being accessed by other users/.test(
          `${err.stderr}\n${err.stdout}`
        );
      if (inUse && attempt < PG_SWAP_ATTEMPTS) {
        const pause = PG_SWAP_BACKOFF_MS * 2 ** (attempt - 1);
        await ctx.log(
          `${d} is in use again; retrying in ${pause / 1000} s (attempt ${attempt + 1} of ${PG_SWAP_ATTEMPTS})`
        );
        await sleep(pause);
        continue;
      }
      // A failure with an exit status ended the psql session, so its
      // transaction is over. A lost connection (no exit status) may have
      // left it running on the server: wait past the lock timeout, and only
      // trust the names once no session runs the script any more.
      const dropped = !(err instanceof RemoteCommandError) || err.code === null;
      let settled = true;
      if (dropped) {
        await ctx.log(
          `The connection was lost during the ${what}; reading the server back in ${PG_SWAP_DROPPED_WAIT_MS / 1000} s`
        );
        await sleep(PG_SWAP_DROPPED_WAIT_MS);
        settled = (await pgSessionsRunning(ctx, session)) === 0;
      }
      let outcome: "before" | "after" | null = null;
      try {
        outcome = await r.outcome();
      } catch {
        outcome = null;
      }
      // The script may still commit: the names before it are no proof.
      if (outcome === "before" && !settled) outcome = null;
      if (outcome === "after") {
        await ctx.log(`The ${what} completed (read back from the server)`);
        return;
      }
      if (outcome === "before") {
        await r.onUnchanged?.();
        if (inUse) {
          await ctx.log(
            `✗ ${d} stayed busy through ${attempt} attempts; ${d} is unchanged`
          );
          throw restoreSwapBusy(d, attempt);
        }
        await ctx.log(`✗ The ${what} failed; ${d} is unchanged`);
        throw r.failed("unchanged", err);
      }
      await ctx.log(
        `✗ The ${what} failed and its outcome is unknown; check the databases ${r.names.join(", ")} on the server before retrying anything`
      );
      throw r.failed("unknown", err);
    }
  }
}

/** Sessions whose application_name is `name`, or null when unreadable. */
async function pgSessionsRunning(
  ctx: Pick<SwapContext, "exec">,
  name: string
): Promise<number | null> {
  try {
    const out = await ctx.exec({
      kind: "pg",
      inner: pgShell(
        `SELECT count(*) FROM pg_stat_activity WHERE application_name = ${pgQuoteLiteral(name)}`
      ),
    });
    const line = out
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^\d+$/.test(l))
      .at(-1);
    return line === undefined ? null : Number(line);
  } catch {
    return null;
  }
}

/**
 * The SQL Server swap: MODIFY NAME cannot run in a transaction, so it is a
 * series of rename steps. After them — failed or not — the names that
 * actually exist decide (mssqlSwapRecovery): done, nothing done, or half way,
 * in which case the original names are put back.
 */
async function mssqlSwap(
  ctx: SwapContext,
  d: string,
  scratch: string,
  previous: string,
  dExists: boolean,
  retiring: string | null
): Promise<void> {
  const steps = dExists
    ? retiring === null
      ? mssqlSwapSteps(d, scratch, previous)
      : mssqlSwapSteps(d, scratch, previous, retiring)
    : [mssqlRenameStep(scratch, d)];
  // Checked once: the steps must never stop half way for it (compensation
  // below runs whatever happens).
  ctx.assertLockHeld();
  let failure: unknown = null;
  for (const query of steps) {
    try {
      await ctx.exec({ kind: "sqlcmd", query }, { long: true });
    } catch (err) {
      failure = err;
      break;
    }
  }

  const names = [d, scratch, previous, ...(retiring ? [retiring] : [])];
  const readStates = async (): Promise<MssqlDatabaseState[] | null> => {
    try {
      return parseMssqlRenameState(
        await ctx.exec({
          kind: "sqlcmd",
          query: mssqlRenameStateQuery(names),
          flags: MSSQL_FILE_LIST_FLAGS,
        })
      );
    } catch {
      return null;
    }
  };
  const unknown = async (cause: unknown) => {
    await ctx.log(
      `✗ The swap failed and its outcome is unknown; check the databases ${names.join(", ")} on the server before retrying anything`
    );
    return restoreSwapFailed("unknown", d, cause);
  };
  /** Best effort: MULTI_USER fixes on an otherwise settled state. */
  const tidy = async (script: string) => {
    if (!script) return;
    try {
      await ctx.exec({ kind: "sqlcmd", query: script }, { long: true });
    } catch (err) {
      await ctx.log(`⚠ Could not reset user access: ${message(err)}`);
    }
  };

  const states = await readStates();
  if (!dExists) {
    if (states === null) {
      if (failure === null) return;
      throw await unknown(failure);
    }
    const lookup = (n: string) =>
      states.some((s) => s.name.toLowerCase() === n.toLowerCase());
    const outcome = swapOutcome(
      {
        d: lookup(d),
        scratch: lookup(scratch),
        previous: false,
        retiring: false,
      },
      false,
      null
    );
    if (outcome === "after") return;
    if (outcome === "before") {
      await ctx.log(`✗ The rename failed; ${d} was not created`);
      await dropOwn(ctx, "mssql", scratch);
      throw restoreSwapFailed("unchanged", d, failure);
    }
    throw await unknown(failure);
  }

  if (states === null) {
    // Every step exited 0: the renames happened.
    if (failure === null) return;
    throw await unknown(failure);
  }
  const recovery = mssqlSwapRecovery(
    d,
    scratch,
    previous,
    states,
    retiring ?? undefined
  );
  if (recovery === null) throw await unknown(failure ?? "unexpected names");
  if (recovery.state === "after") {
    await tidy(recovery.script);
    return;
  }
  if (recovery.state === "before") {
    await tidy(recovery.script);
    await ctx.log(`✗ The swap failed; ${d} is unchanged`);
    await dropOwn(ctx, "mssql", scratch);
    throw restoreSwapFailed("unchanged", d, failure);
  }
  // Half way: put the original names back, then check that they are.
  await ctx.log(
    `✗ The swap stopped half way; renaming the databases back (${names.join(", ")})`
  );
  try {
    await ctx.exec({ kind: "sqlcmd", query: recovery.script }, { long: true });
  } catch (err) {
    await ctx.log(`✗ Renaming back failed: ${message(err)}`);
    throw await unknown(failure);
  }
  const again = await readStates();
  const settled =
    again &&
    mssqlSwapRecovery(d, scratch, previous, again, retiring ?? undefined);
  if (settled?.state !== "before") throw await unknown(failure);
  await tidy(settled.script);
  await ctx.log(
    `The databases were renamed back: ${d} is the original database again`
  );
  await dropOwn(ctx, "mssql", scratch);
  throw restoreSwapFailed("restored", d, failure);
}
