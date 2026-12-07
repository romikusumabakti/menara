import {
  deletePreviousCopy,
  getPreviousCopy,
  renamePreviousCopyDatabase,
  setPreviousCopy,
} from "@/lib/db-restore/copies";
import {
  databaseRenameFailed,
  previousCopyExists,
  previousCopyNotFound,
  previousCopyStale,
  restoreNameReserved,
  restoreNeedsReview,
  restoreUndoFailed,
  type SwapFailureState,
} from "@/lib/db-restore/errors";
import {
  exchangeTempName,
  previousName,
  retiringName,
} from "@/lib/db-restore/names";
import {
  type MssqlDatabaseState,
  type MssqlRecovery,
  mssqlExchangeRecovery,
  mssqlExchangeSteps,
  mssqlRenameStateQuery,
  mssqlRenameStep,
  parseMssqlRenameState,
  pgExchangeSql,
} from "@/lib/db-restore/sql";
import type { CodedRunFailure } from "@/lib/jobs/coded-run-failure";
import {
  MSSQL_FILE_LIST_FLAGS,
  pgQuoteId,
  pgQuoteLiteral,
  sqlBracketId,
} from "@/lib/jobs/commands";
import {
  databaseSize,
  dropAssistantUser,
  dropCommand,
  dropDbClientUser,
  listDatabases,
  lockStillHeld,
  type Present,
  pgRenamesWithRetries,
  pgShell,
  type SwapContext,
  type SwapEngine,
} from "@/lib/jobs/restore-swap";

// What a person does with the previous copy a swap restore kept
// (lib/jobs/restore-swap): undo the restore, delete the copy, and carry it
// along when the database is renamed. The caller holds the location lock of
// the database (withDatabaseLocationLock) around each, and every function
// checks it right before each destructive step; a lock lost after a step
// completed never fails the run.
//
// Only the copy the bookkeeping records is ever touched (`D__previous`, and
// the `D__retiring` a crashed swap left of the copy it replaced) — never a
// database found by its name alone.

/** The engine-level context: the swap restore's, without the clock. */
export type CopyContext = Omit<SwapContext, "now">;

const message = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

function normFor(engine: SwapEngine): (s: string) => string {
  return engine === "postgres" ? (s) => s : (s) => s.toLowerCase();
}

/** The swap copy recorded for D, or previousCopyNotFound. */
async function recordedSwapCopy(
  ctx: CopyContext,
  engine: SwapEngine,
  d: string
) {
  const norm = normFor(engine);
  const copy = await getPreviousCopy(ctx.loc, d);
  if (
    copy?.mechanism !== "swap" ||
    norm(copy.copyName) !== norm(previousName(engine, d))
  ) {
    throw previousCopyNotFound(d);
  }
  return copy;
}

/** Retried once; a second failure is logged and reported as false. */
async function bookkeep(
  ctx: CopyContext,
  what: string,
  fn: () => Promise<unknown>
): Promise<boolean> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await fn();
      return true;
    } catch (err) {
      await ctx.log(
        `⚠ ${what} could not be recorded (attempt ${attempt} of 2): ${message(err)}`
      );
    }
  }
  return false;
}

// --- reading PostgreSQL oids ----------------------------------------------------

/** The oid of each of `names` that exists. */
async function pgOids(
  ctx: CopyContext,
  names: string[]
): Promise<Map<string, number>> {
  const list = names.map(pgQuoteLiteral).join(", ");
  const out = await ctx.exec({
    kind: "pg",
    inner: pgShell(
      `SELECT encode(convert_to(datname, 'UTF8'), 'hex') || ' ' || oid FROM pg_database WHERE datname IN (${list})`
    ),
  });
  const oids = new Map<string, number>();
  for (const line of out.split("\n")) {
    const m = /^((?:[0-9a-f]{2})+) (\d+)$/.exec(line.trim());
    if (!m?.[1] || !m[2]) continue;
    oids.set(Buffer.from(m[1], "hex").toString("utf8"), Number(m[2]));
  }
  return oids;
}

// --- SQL Server rename steps -------------------------------------------------------

/**
 * Run SQL Server rename steps under the state-based contract of
 * lib/db-restore/sql: after them — failed or not — the names that exist
 * decide (`recover`): done, nothing done, or half way, when the original
 * names are put back and checked. The lock is checked once, before the
 * first step: the steps must never stop half way for it.
 */
async function mssqlRenames(
  ctx: CopyContext,
  r: {
    d: string;
    steps: string[];
    names: string[];
    what: string;
    recover: (states: MssqlDatabaseState[]) => MssqlRecovery | null;
    failed: (state: SwapFailureState, cause: unknown) => CodedRunFailure;
  }
): Promise<void> {
  ctx.assertLockHeld();
  let failure: unknown = null;
  for (const query of r.steps) {
    try {
      await ctx.exec({ kind: "sqlcmd", query }, { long: true });
    } catch (err) {
      failure = err;
      break;
    }
  }
  const readStates = async (): Promise<MssqlDatabaseState[] | null> => {
    try {
      return parseMssqlRenameState(
        await ctx.exec({
          kind: "sqlcmd",
          query: mssqlRenameStateQuery(r.names),
          flags: MSSQL_FILE_LIST_FLAGS,
        })
      );
    } catch {
      return null;
    }
  };
  const unknown = async (cause: unknown) => {
    await ctx.log(
      `✗ The ${r.what} failed and its outcome is unknown; check the databases ${r.names.join(", ")} on the server before retrying anything`
    );
    return r.failed("unknown", cause);
  };
  const tidy = async (script: string) => {
    if (!script) return;
    try {
      await ctx.exec({ kind: "sqlcmd", query: script }, { long: true });
    } catch (err) {
      await ctx.log(`⚠ Could not reset user access: ${message(err)}`);
    }
  };

  const states = await readStates();
  if (states === null) {
    // Every step exited 0: the renames happened.
    if (failure === null) return;
    throw await unknown(failure);
  }
  const recovery = r.recover(states);
  if (recovery === null) throw await unknown(failure ?? "unexpected names");
  if (recovery.state === "after") {
    await tidy(recovery.script);
    return;
  }
  if (recovery.state === "before") {
    await tidy(recovery.script);
    await ctx.log(`✗ The ${r.what} failed; ${r.d} is unchanged`);
    throw r.failed("unchanged", failure);
  }
  await ctx.log(
    `✗ The ${r.what} stopped half way; renaming the databases back (${r.names.join(", ")})`
  );
  try {
    await ctx.exec({ kind: "sqlcmd", query: recovery.script }, { long: true });
  } catch (err) {
    await ctx.log(`✗ Renaming back failed: ${message(err)}`);
    throw await unknown(failure);
  }
  const again = await readStates();
  const settled = again && r.recover(again);
  if (settled?.state !== "before") throw await unknown(failure);
  await tidy(settled.script);
  await ctx.log(`The databases were renamed back`);
  throw r.failed("restored", failure);
}

/** The recovery of a single rename `from` → `to`. */
function singleRenameRecovery(
  from: string,
  to: string,
  states: MssqlDatabaseState[]
): MssqlRecovery | null {
  const has = (n: string) =>
    states.some((s) => s.name.toLowerCase() === n.toLowerCase());
  const fixes = states
    .filter((s) => s.userAccess.toUpperCase() === "SINGLE_USER")
    .map((s) => `ALTER DATABASE [${sqlBracketId(s.name)}] SET MULTI_USER;`)
    .join("\n");
  if (has(from) && !has(to)) return { state: "before", script: fixes };
  if (!has(from) && has(to)) return { state: "after", script: fixes };
  return null;
}

// --- undo ------------------------------------------------------------------------

export type UndoResult = {
  /**
   * exchange: D and its previous copy traded names, so the version that was
   * live is now the previous copy. restoreAs: D did not exist and the copy
   * became D; nothing is kept.
   */
  mode: "exchange" | "restoreAs";
};

/**
 * Undo the restore of D for the swap mechanism. With D on the server: an
 * exchange D ↔ D__previous through D__swapping (PostgreSQL in one
 * transaction with the swap's retries; SQL Server step-wise with
 * state-based recovery), then the record describes the database that is now
 * the copy (the undo itself can be undone). Without D: a single rename
 * D__previous → D ("restore previous version as D"), then the record goes.
 */
export async function undoBySwap(
  ctx: CopyContext,
  r: { engine: SwapEngine; d: string }
): Promise<UndoResult> {
  const { engine, d } = r;
  const norm = normFor(engine);
  const previous = previousName(engine, d);
  const tmp = exchangeTempName(engine, d);

  const copy = await recordedSwapCopy(ctx, engine, d);
  // This very run rewrote the record: the exchange already happened (the
  // run was redelivered after the worker stopped); exchanging again would
  // undo the undo.
  if (copy.runId === ctx.runId) {
    throw restoreNeedsReview(d, [copy.copyName], "rerun");
  }
  const present = await listDatabases(ctx, engine);
  const has = (name: string) => present.has(norm(name));
  // A swap or exchange that stopped half way: which database holds what is
  // for a person to decide, and the record stays (Ruling 24).
  const halfway = [retiringName(engine, d), tmp]
    .filter(has)
    .map((n) => nameIn(present, norm, n));
  if (halfway.length > 0) throw restoreNeedsReview(d, halfway);
  if (!has(previous)) {
    await bookkeep(ctx, `The removal of the missing ${previous}`, () =>
      deletePreviousCopy(ctx.loc, d)
    );
    throw previousCopyStale(d, previous);
  }

  if (!has(d)) {
    await ctx.step(`Restoring ${previous} as ${d}`, () =>
      renameOne(ctx, engine, d, previous, d)
    );
    await bookkeep(ctx, `The end of the previous version of ${d}`, () =>
      deletePreviousCopy(ctx.loc, d)
    );
    return { mode: "restoreAs" };
  }

  await ctx.step(`Swapping ${d} and ${previous}`, () =>
    engine === "postgres"
      ? pgExchange(ctx, d, previous, tmp)
      : mssqlExchange(ctx, d, previous, tmp)
  );
  // SQL Server: the live database's Assistant user went along to the copy
  // (as in the restore's swap); the login reaches no previous copy.
  if (engine === "mssql" && ctx.assistantLogin) {
    await dropAssistantUser(ctx, previous, ctx.assistantLogin);
  }
  for (const login of [ctx.dbClientLogin, ctx.dbClientDataLogin]) {
    if (engine === "mssql" && login) {
      await dropDbClientUser(ctx, previous, login);
    }
  }
  const sizeBytes = await databaseSize(ctx, engine, previous);
  const recorded = await bookkeep(ctx, `The previous copy ${previous}`, () =>
    setPreviousCopy(ctx.loc, d, {
      mechanism: "swap",
      copyName: previous,
      copyFolder: null,
      sizeBytes,
      sourceBackup: "undo",
      runId: ctx.runId,
      restoredBy: ctx.restoredBy,
    })
  );
  if (!recorded) {
    await ctx.log(
      `⚠ The restore of ${d} was undone, but the record of its previous version still has the details (time, backup, size) of the version that is live again; Undo still swaps the two back.`
    );
  }
  return { mode: "exchange" };
}

function nameIn(
  present: Present,
  norm: (s: string) => string,
  name: string
): string {
  return present.get(norm(name))?.name ?? name;
}

async function pgExchange(
  ctx: CopyContext,
  d: string,
  previous: string,
  tmp: string
): Promise<void> {
  const before = await pgOids(ctx, [d]);
  const dOid = before.get(d);
  if (dOid === undefined) throw new Error(`Could not read the oid of ${d}`);
  await pgRenamesWithRetries(ctx, {
    d,
    script: pgExchangeSql(d, previous, tmp),
    what: "undo",
    names: [d, previous, tmp],
    // One transaction: the names are the same before and after, the oids
    // tell which database holds which.
    outcome: async () => {
      const oids = await pgOids(ctx, [d, previous, tmp]);
      if (oids.has(tmp)) return null;
      if (oids.get(d) === dOid && oids.has(previous)) return "before";
      if (oids.get(previous) === dOid && oids.has(d)) return "after";
      return null;
    },
    failed: (state, cause) => restoreUndoFailed(state, d, cause),
  });
}

async function mssqlExchange(
  ctx: CopyContext,
  d: string,
  previous: string,
  tmp: string
): Promise<void> {
  const names = [d, previous, tmp];
  const states = parseMssqlRenameState(
    await ctx.exec({
      kind: "sqlcmd",
      query: mssqlRenameStateQuery(names),
      flags: MSSQL_FILE_LIST_FLAGS,
    })
  );
  const dIdBefore = states.find(
    (s) => s.name.toLowerCase() === d.toLowerCase()
  )?.databaseId;
  if (dIdBefore === undefined) {
    throw new Error(`Could not read the database id of ${d}`);
  }
  await mssqlRenames(ctx, {
    d,
    steps: mssqlExchangeSteps(d, previous, tmp),
    names,
    what: "undo",
    recover: (s) => mssqlExchangeRecovery(d, previous, tmp, s, dIdBefore),
    failed: (state, cause) => restoreUndoFailed(state, d, cause),
  });
}

/** One rename `from` → `to`, decided by the names that exist afterwards. */
async function renameOne(
  ctx: CopyContext,
  engine: SwapEngine,
  d: string,
  from: string,
  to: string
): Promise<void> {
  if (engine === "postgres") {
    const terminate =
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity " +
      `WHERE datname = ${pgQuoteLiteral(from)} AND pid <> pg_backend_pid();`;
    await pgRenamesWithRetries(ctx, {
      d,
      script: `${terminate}\nBEGIN;\nALTER DATABASE ${pgQuoteId(from)} RENAME TO ${pgQuoteId(to)};\nCOMMIT;`,
      what: "undo",
      names: [from, to],
      outcome: async () => {
        const present = await listDatabases(ctx, "postgres");
        if (present.has(from) && !present.has(to)) return "before";
        if (!present.has(from) && present.has(to)) return "after";
        return null;
      },
      failed: (state, cause) => restoreUndoFailed(state, d, cause),
    });
    return;
  }
  await mssqlRenames(ctx, {
    d,
    steps: [mssqlRenameStep(from, to)],
    names: [from, to],
    what: "undo",
    recover: (s) => singleRenameRecovery(from, to, s),
    failed: (state, cause) => restoreUndoFailed(state, d, cause),
  });
}

// --- delete ------------------------------------------------------------------------

/**
 * Drop D's recorded previous copy and, when a crashed swap left it, the
 * D__retiring of the copy that one replaced (the record of D__previous
 * proves it, Ruling 8); then remove the record. A copy already gone only
 * loses its record.
 */
export async function deleteSwapCopy(
  ctx: CopyContext,
  r: { engine: SwapEngine; d: string }
): Promise<{ dropped: string[] }> {
  const { engine, d } = r;
  const norm = normFor(engine);
  const previous = previousName(engine, d);
  const retiring = retiringName(engine, d);
  await recordedSwapCopy(ctx, engine, d);
  const present = await listDatabases(ctx, engine);
  const has = (name: string) => present.has(norm(name));
  const dropped: string[] = [];

  if (has(previous)) {
    ctx.assertLockHeld();
    await ctx.step(`Removing ${previous}`, () =>
      ctx.exec(dropCommand(engine, previous), { long: true })
    );
    dropped.push(previous);
  } else {
    await ctx.log(
      `${previous} is no longer on the server; removing its record`
    );
  }
  if (has(retiring)) {
    if (dropped.length > 0 && !lockStillHeld(ctx)) {
      await ctx.log(
        `⚠ The lock was lost; ${retiring} left in place for the next restore to remove`
      );
    } else {
      ctx.assertLockHeld();
      await ctx.step(`Removing leftover ${retiring}`, async () => {
        try {
          await ctx.exec(dropCommand(engine, retiring), { long: true });
          dropped.push(retiring);
        } catch (err) {
          // The copy itself is gone; this one only costs disk until the
          // next restore of D removes it.
          await ctx.log(`⚠ ${retiring} could not be removed: ${message(err)}`);
        }
      });
    }
  }
  const forgotten = await bookkeep(
    ctx,
    `The removal of the previous version of ${d}`,
    () => deletePreviousCopy(ctx.loc, d)
  );
  if (!forgotten) {
    await ctx.log(
      `⚠ ${previous} was removed, but its record stays until the Databases page finds it gone`
    );
  }
  return { dropped };
}

// --- rename ------------------------------------------------------------------------

export type RenameWithCopy = {
  engine: SwapEngine;
  from: string;
  to: string;
  /** The ordinary rename of the database alone (no copy to carry). */
  renameLive: () => Promise<void>;
};

/**
 * Rename D → E and carry D's recorded previous copy along: D__previous →
 * E__previous (PostgreSQL in the same transaction as D → E; SQL Server copy
 * first, then D, renamed back when the second step fails), and the record
 * follows. Refuses a rename onto a name that has a previous copy recorded
 * (previousCopyExists) or whose previous-copy name is taken on the server
 * (restoreNameReserved). Without a recorded copy it is the ordinary rename.
 */
export async function renameWithSwapCopy(
  ctx: CopyContext,
  r: RenameWithCopy
): Promise<{ carried: string | null }> {
  const { engine, from, to } = r;
  const norm = normFor(engine);
  if (await getPreviousCopy(ctx.loc, to)) throw previousCopyExists(to);
  const copy = await getPreviousCopy(ctx.loc, from);
  const prevFrom = previousName(engine, from);
  const prevTo = previousName(engine, to);
  if (copy?.mechanism !== "swap" || norm(copy.copyName) !== norm(prevFrom)) {
    ctx.assertLockHeld();
    await r.renameLive();
    return { carried: null };
  }
  const present = await listDatabases(ctx, engine);
  const has = (name: string) => present.has(norm(name));
  if (!has(prevFrom)) {
    // The copy is gone: an ordinary rename, and the stale record goes.
    ctx.assertLockHeld();
    await r.renameLive();
    await bookkeep(ctx, `The removal of the missing ${prevFrom}`, () =>
      deletePreviousCopy(ctx.loc, from)
    );
    return { carried: null };
  }
  if (has(prevTo)) throw restoreNameReserved(nameIn(present, norm, prevTo));

  if (engine === "postgres") {
    const terminate =
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity " +
      `WHERE datname IN (${pgQuoteLiteral(from)}, ${pgQuoteLiteral(prevFrom)}) AND pid <> pg_backend_pid();`;
    await pgRenamesWithRetries(ctx, {
      d: from,
      script: [
        terminate,
        "BEGIN;",
        `ALTER DATABASE ${pgQuoteId(from)} RENAME TO ${pgQuoteId(to)};`,
        `ALTER DATABASE ${pgQuoteId(prevFrom)} RENAME TO ${pgQuoteId(prevTo)};`,
        "COMMIT;",
      ].join("\n"),
      what: "rename",
      names: [from, prevFrom, to, prevTo],
      outcome: async () => {
        const now = await listDatabases(ctx, "postgres");
        const [f, pf, t, pt] = [from, prevFrom, to, prevTo].map((n) =>
          now.has(n)
        );
        if (f && pf && !t && !pt) return "before";
        if (!f && !pf && t && pt) return "after";
        return null;
      },
      failed: (state, cause) => databaseRenameFailed(state, from, to, cause),
    });
  } else {
    await mssqlRenames(ctx, {
      d: from,
      steps: [mssqlRenameStep(prevFrom, prevTo), mssqlRenameStep(from, to)],
      names: [from, prevFrom, to, prevTo],
      what: "rename",
      recover: (states) => {
        const exists = (n: string) =>
          states.some((s) => s.name.toLowerCase() === n.toLowerCase());
        const fixes = singleRenameRecovery(from, to, states);
        const script = fixes?.script ?? "";
        const [f, pf, t, pt] = [from, prevFrom, to, prevTo].map(exists);
        if (f && pf && !t && !pt) return { state: "before", script };
        if (!f && !pf && t && pt) return { state: "after", script };
        if (f && !pf && !t && pt) {
          return {
            state: "partial",
            script: [script, mssqlRenameStep(prevTo, prevFrom)]
              .filter(Boolean)
              .join("\n"),
          };
        }
        return null;
      },
      failed: (state, cause) => databaseRenameFailed(state, from, to, cause),
    });
  }
  const recorded = await bookkeep(ctx, `The previous copy ${prevTo}`, () =>
    renamePreviousCopyDatabase(ctx.loc, from, to, prevTo)
  );
  if (!recorded) {
    await ctx.log(
      `⚠ ${from} was renamed to ${to} with its previous version ${prevTo}, but the record still names ${from}; the Databases page offers ${prevTo} to be recorded again`
    );
  }
  return { carried: prevTo };
}
