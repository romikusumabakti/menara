import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { type AccessScope, accessScopeFromSession } from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { db } from "@/lib/db";
import {
  type SshKeyJob,
  type SshKeyJobResult,
  servers,
  sshKeyJobs,
  sshKeys,
} from "@/lib/db/schema";
import type { OrgPermissions } from "@/lib/permissions";
import { enqueue, type JobName, jobExists } from "@/lib/queue";
import {
  authorizedKeysLine,
  beginRotation,
  ensureCurrentKey,
  installCommand,
  isValidFrom,
  keyJobLock,
  keyJobLockHeld,
  keyMarker,
  retireKey,
} from "@/lib/ssh-keys";
import { CodedHTTPException } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";
import { requireStrongOrgPermissionIn } from "@/server/services/database-actor";
import {
  type KeyMoveResult,
  moveServerToKey,
  refuse,
  rotateServerKey,
} from "@/server/services/server-keys";

// --- Key jobs: move all, rotate ----------------------------------------------
//
// One job at a time across both kinds (a move-all during a rotation could
// install the old key), made durable twice: ssh_key_jobs allows one open row
// (a unique index), and the worker holds the key-job advisory lock for the
// whole run. Servers are handled one at a time: each holds a pooled
// connection for its lock over the whole SSH exchange, and the pool is small.

export type KeyJobKind = SshKeyJob["kind"];

const KEY_JOB_NAMES = {
  moveAll: "server-key-move-all",
  rotate: "server-key-rotate",
} as const satisfies Record<KeyJobKind, JobName>;

/** Why a key job stopped before it ran out (Menara restarted, or a bug). */
const JOB_INTERRUPTED = "keyJobInterrupted";

async function finishKeyJob(keyJobId: string, errorCode: string | null) {
  await db
    .update(sshKeyJobs)
    .set({ finishedAt: new Date(), errorCode })
    .where(and(eq(sshKeyJobs.id, keyJobId), isNull(sshKeyJobs.finishedAt)));
}

/**
 * Close the open job when nothing runs it any more: started but its worker no
 * longer holds the lock (the process died), or never started and gone from
 * the queue. The lock is checked after the row is read, and a worker sets
 * started_at only while holding it, so a live job is never closed.
 */
async function closeAbandonedKeyJob() {
  const [open] = await db
    .select({ id: sshKeyJobs.id, startedAt: sshKeyJobs.startedAt })
    .from(sshKeyJobs)
    .where(isNull(sshKeyJobs.finishedAt))
    .limit(1);
  if (!open) return;
  if (await keyJobLockHeld()) return;
  if (open.startedAt === null && (await jobExists(open.id))) return;
  console.error(`ssh key job ${open.id} was abandoned; closing it`);
  await finishKeyJob(open.id, JOB_INTERRUPTED);
}

const SERVER_MANAGE: OrgPermissions = { server: ["manage"] };

/** A queued key job: GET /api/instance/ssh-key shows its progress. */
export type KeyJobQueued = { queued: true; jobId: string };

/**
 * Queues a key job for a scope (org server:manage, strong): the row and
 * the queue entry, as the page's buttons do, and the request on the
 * activity feed (the job records each server's change as it goes).
 */
export async function requestKeyJobFor(
  scope: AccessScope,
  kind: KeyJobKind,
  via?: WriteVia
): Promise<KeyJobQueued> {
  await requireStrongOrgPermissionIn(scope, SERVER_MANAGE, via, "write");
  await closeAbandonedKeyJob();
  const [job] = await db
    .insert(sshKeyJobs)
    .values({ kind, actorId: scope.userId })
    .onConflictDoNothing()
    .returning({ id: sshKeyJobs.id });
  if (!job) return refuse("keyJobRunning");
  try {
    await enqueue(KEY_JOB_NAMES[kind], { keyJobId: job.id }, { jobId: job.id });
  } catch (error) {
    await finishKeyJob(job.id, JOB_INTERRUPTED);
    throw error;
  }
  await recordActivity({
    actorId: scope.userId,
    action: "instance.sshKeyJobRequested",
    entityType: "instance",
    entityId: job.id,
    data: { kind, ...viaActivityData(via) },
  });
  return { queued: true, jobId: job.id };
}

/** Queue "Move all servers to the SSH key" (org server:manage). */
export async function requestMoveAll(): Promise<KeyJobQueued> {
  return requestKeyJobFor(await accessScopeFromSession(), "moveAll");
}

/** Queue "Rotate the SSH key" (org server:manage). */
export async function requestRotate(): Promise<KeyJobQueued> {
  return requestKeyJobFor(await accessScopeFromSession(), "rotate");
}

type Report = (result: SshKeyJobResult) => Promise<void>;

async function moveAll(actorId: string, job: string, report: Report) {
  const rows = await db
    .select({ id: servers.id, name: servers.name })
    .from(servers)
    .where(eq(servers.auth, "password"))
    .orderBy(asc(servers.name));
  for (const server of rows) {
    let result: KeyMoveResult;
    try {
      result = await moveServerToKey(server.id, actorId, { job });
    } catch (error) {
      // Deleted meanwhile, or a database error: this server only.
      console.error(
        `move all: server ${server.id} failed:`,
        (error as Error).message
      );
      result = { ok: false, code: "keyInstallFailed" };
    }
    await report({
      serverId: server.id,
      name: server.name,
      ok: result.ok,
      code: result.ok ? null : result.code,
    });
  }
}

/**
 * Every key server, including those already on the new key: a server's row
 * says which key it signs in with, not that the old key's line is gone from
 * its file (a failed removal, or a reinstall), so each is checked. The old key
 * is retired only when every server ended clean in this run and no row still
 * names it.
 */
async function rotate(actorId: string, job: string, report: Report) {
  const { current, previous } = await beginRotation();
  const rows = await db
    .select({ id: servers.id, name: servers.name })
    .from(servers)
    .where(eq(servers.auth, "key"))
    .orderBy(asc(servers.name));
  let allClean = true;
  for (const server of rows) {
    let result: KeyMoveResult | null;
    try {
      result = await rotateServerKey(
        server.id,
        actorId,
        current,
        previous.id,
        job
      );
    } catch (error) {
      console.error(
        `rotate: server ${server.id} failed:`,
        (error as Error).message
      );
      result = { ok: false, code: "keyInstallFailed" };
    }
    if (result === null) continue;
    if (!result.ok) allClean = false;
    await report({
      serverId: server.id,
      name: server.name,
      ok: result.ok,
      code: result.ok ? null : result.code,
    });
  }
  if (allClean) await retireKey(previous.id);
}

/**
 * The worker side of a key job. Results are written after every server, so
 * GET /api/instance/ssh-key shows progress and, after a restart, the last
 * outcome. A job already closed (abandoned, then picked up late) is skipped.
 * A redelivery (its worker died) keeps the results recorded so far; one that
 * finds the job lock taken (the first delivery still runs) leaves the row to
 * it.
 */
export async function runKeyJob(
  kind: KeyJobKind,
  keyJobId: string
): Promise<{ status: "done" | "skipped" | "keyJobRunning" }> {
  const [job] = await db
    .select()
    .from(sshKeyJobs)
    .where(eq(sshKeyJobs.id, keyJobId))
    .limit(1);
  if (!job || job.finishedAt !== null || job.kind !== kind) {
    return { status: "skipped" };
  }
  const release = await keyJobLock();
  if (!release) return { status: "keyJobRunning" };
  try {
    const started = await db
      .update(sshKeyJobs)
      .set({ startedAt: job.startedAt ?? new Date() })
      .where(and(eq(sshKeyJobs.id, keyJobId), isNull(sshKeyJobs.finishedAt)))
      .returning({ results: sshKeyJobs.results });
    if (started.length === 0) return { status: "skipped" };

    // One entry per server: a server handled again replaces its entry.
    const results: SshKeyJobResult[] = [...(started[0]?.results ?? [])];
    const report: Report = async (result) => {
      const at = results.findIndex((r) => r.serverId === result.serverId);
      if (at === -1) results.push(result);
      else results[at] = result;
      await db
        .update(sshKeyJobs)
        .set({ results: [...results] })
        .where(eq(sshKeyJobs.id, keyJobId));
    };
    const actorId = job.actorId ?? "system";
    let errorCode: string | null = null;
    try {
      await (kind === "moveAll" ? moveAll : rotate)(actorId, keyJobId, report);
    } catch (error) {
      console.error(
        `ssh key job ${keyJobId} failed:`,
        (error as Error).message
      );
      errorCode = JOB_INTERRUPTED;
    }
    await finishKeyJob(keyJobId, errorCode);
    return { status: "done" };
  } finally {
    await release().catch(() =>
      console.error("ssh key job lock release failed")
    );
  }
}

export type InstanceSshKey = {
  publicKey: string;
  fingerprint: string;
  previous?: { fingerprint: string };
  lastJob: {
    kind: KeyJobKind;
    requestedAt: Date;
    startedAt: Date | null;
    finishedAt: Date | null;
    results: SshKeyJobResult[];
    errorCode: string | null;
  } | null;
};

/** The instance key, a rotation left unfinished, and the last key job. */
export async function getInstanceSshKey(): Promise<InstanceSshKey> {
  return getInstanceSshKeyFor(await accessScopeFromSession());
}

export async function getInstanceSshKeyFor(
  scope: AccessScope,
  via?: WriteVia
): Promise<InstanceSshKey> {
  await requireStrongOrgPermissionIn(scope, SERVER_MANAGE, via, "read");
  // The page polls this: a job nothing runs any more must not show as running.
  await closeAbandonedKeyJob();
  const current = await ensureCurrentKey();
  const [previous] = await db
    .select({ fingerprint: sshKeys.fingerprint })
    .from(sshKeys)
    .where(eq(sshKeys.status, "previous"))
    .limit(1);
  const [job] = await db
    .select()
    .from(sshKeyJobs)
    .orderBy(desc(sshKeyJobs.requestedAt))
    .limit(1);
  return {
    publicKey: current.publicKey,
    fingerprint: current.fingerprint,
    ...(previous ? { previous: { fingerprint: previous.fingerprint } } : {}),
    lastJob: job
      ? {
          kind: job.kind,
          requestedAt: job.requestedAt,
          startedAt: job.startedAt,
          finishedAt: job.finishedAt,
          results: job.results,
          errorCode: job.errorCode,
        }
      : null,
  };
}

/**
 * The current key's authorized_keys line restricted to `from`, and the
 * command that installs it (installCommand), for a server not saved yet.
 */
export async function getAuthorizedKeysLine(
  from: string
): Promise<{ line: string; command: string }> {
  return getAuthorizedKeysLineFor(await accessScopeFromSession(), from);
}

export async function getAuthorizedKeysLineFor(
  scope: AccessScope,
  from: string,
  via?: WriteVia
): Promise<{ line: string; command: string }> {
  await requireStrongOrgPermissionIn(scope, SERVER_MANAGE, via, "read");
  if (!isValidFrom(from)) {
    const t = await getServerTranslator("actionErrors");
    throw new CodedHTTPException(400, "invalidFrom", t("invalidFrom"));
  }
  const key = await ensureCurrentKey();
  const line = authorizedKeysLine(key.publicKey, from, keyMarker(key.id));
  return { line, command: installCommand(line) };
}
