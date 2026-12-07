import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { servers } from "@/lib/db/schema";
import {
  DiskFullError,
  type DiskFullParams,
  isDiskFullOutput,
} from "@/lib/disk/errors";
import type { CodedRunError } from "@/lib/disk/types";
import { CodedRunFailure } from "@/lib/jobs/coded-run-failure";
import { RemoteCommandError } from "@/lib/remote-command-error";
import { failRun } from "@/lib/run-progress";

type FailTarget = { serverId: string | null; host: string };
type FailOptions = Parameters<typeof failRun>[2];

/** The server's display name, or its host when the row is gone. */
export async function serverLabel(target: FailTarget): Promise<string> {
  if (!target.serverId) return target.host;
  try {
    const [row] = await db
      .select({ name: servers.name })
      .from(servers)
      .where(eq(servers.id, target.serverId))
      .limit(1);
    return row?.name ?? target.host;
  } catch {
    return target.host;
  }
}

/**
 * What to store for a failed run: a coded `diskFull` failure when the error is
 * a DiskFullError or a remote command whose output says the disk is full, the
 * code of a CodedRunFailure, otherwise the plain message. Output is checked in full, before any caller
 * shortens it to one line.
 */
export async function runFailureFrom(
  err: unknown,
  target?: FailTarget
): Promise<string | CodedRunError> {
  if (err instanceof DiskFullError) {
    return { message: err.message, code: err.code, params: { ...err.params } };
  }
  if (err instanceof CodedRunFailure) {
    return { message: err.message, code: err.code, params: { ...err.params } };
  }
  const message = err instanceof Error ? err.message : String(err);
  if (
    target &&
    err instanceof RemoteCommandError &&
    isDiskFullOutput(`${err.stdout}\n${err.stderr}`)
  ) {
    const params = { server: await serverLabel(target), host: target.host };
    return {
      message: new DiskFullError(params).message,
      code: "diskFull",
      params,
    };
  }
  return message;
}

/** Fails the run with the error, coded when it is a full disk. */
export async function failRunFrom(
  runId: string,
  err: unknown,
  target?: FailTarget,
  opts: FailOptions = {}
): Promise<boolean> {
  return failRun(runId, await runFailureFrom(err, target), opts);
}

/**
 * The error to throw from a step that talks to `target`: a DiskFullError
 * naming that server when the command failed on a full disk, else `err`
 * unchanged. Lets a step on another host than the job's own keep its server.
 */
export async function diskFullFrom(
  err: unknown,
  target: FailTarget
): Promise<unknown> {
  const failure = await runFailureFrom(err, target);
  return typeof failure !== "string" && failure.code === "diskFull"
    ? new DiskFullError(failure.params as DiskFullParams)
    : err;
}
