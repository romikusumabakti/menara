import { eq } from "drizzle-orm";
import { type AccessScope, ForbiddenError } from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { redactSecretLines } from "@/lib/assistant/secret-filter";
import { db } from "@/lib/db";
import { servers } from "@/lib/db/schema";
import { canOrgAccess, type OrgPermissions } from "@/lib/permissions";
import { maskSecretValues } from "@/lib/secret-values";
import { decryptNullable } from "@/lib/secrets";
import { shq } from "@/lib/sh";
import { runRemoteCommandCapped } from "@/lib/ssh";
import { HostKeyMismatchError, sshTarget } from "@/lib/ssh-connect";
import { resolveTerminalCwd } from "@/lib/terminal/authorize";
import { CodedHTTPException } from "@/server/errors";
import { requireStrongTargetIn } from "./database-actor";

// A non-interactive command on a server, for agents (batch 12b `run_command`):
// the terminal's rights (org `server:terminal`, an infra-only server only to
// the org role's own; lib/terminal), on the strong approval the call
// consumed. The command runs as the server's SSH user through
// `sh -c`, bounded on the server (`timeout`, which signals the command's
// whole process group, then kills it 5 s later) and here (10 s after that).
// What it prints, stdout and stderr together, is capped at 64 KiB and every
// line that holds a credential is replaced; the command shows on its
// approval and its activity row with only its secret values masked. A
// command whose connection breaks after it started is still recorded, its
// outcome unknown.

const TERMINAL: OrgPermissions = { server: ["terminal"] };

export const SERVER_COMMAND_MAX_LENGTH = 4000;
export const SERVER_COMMAND_DEFAULT_TIMEOUT_SECONDS = 60;
export const SERVER_COMMAND_MAX_TIMEOUT_SECONDS = 600;
export const SERVER_COMMAND_MAX_OUTPUT_BYTES = 64 * 1024;
/** How long `timeout` waits after its TERM before it sends KILL. */
const KILL_AFTER_SECONDS = 5;
/** The local bound's margin over the remote one (past its KILL). */
const LOCAL_MARGIN_SECONDS = 10;
/** The exit codes of `timeout` when it stopped the command (TERM, KILL). */
const TIMEOUT_EXIT_CODES = new Set([124, 137]);

export type ServerCommandInput = {
  serverId: string;
  command: string;
  /** The working directory, confined to the server's sftpRoot as the terminal's. */
  cwd?: string;
  timeoutSeconds?: number;
};

export type ServerCommandResult = {
  /** The command's exit code; null when it was cut off here. */
  exitCode: number | null;
  output: string;
  truncated: boolean;
  timedOut: boolean;
};

/**
 * The command line sent over SSH: the command (after a `cd` into `cwd`)
 * as one single-quoted `sh -c` script under `timeout`. Single quotes in it
 * are escaped (lib/sh#shq), so no byte of it reaches the outer shell.
 */
export function remoteCommandLine(
  command: string,
  cwd: string,
  timeoutSeconds: number
): string {
  const script = cwd ? `cd ${shq(cwd)} && ${command}` : command;
  return `timeout --kill-after=${KILL_AFTER_SECONDS}s ${timeoutSeconds}s sh -c ${shq(script)}`;
}

/**
 * A command as approvals, activity rows and the Assistant's saved calls show
 * it: whole, with only its secret values masked in place
 * (lib/secret-values), so a credential never hides what runs.
 */
export function commandForDisplay(command: string): string {
  return maskSecretValues(command);
}

/** How an approval names a server: its name and host; null when gone. */
export async function serverForDisplay(
  serverId: string
): Promise<string | null> {
  const [row] = await db
    .select({ name: servers.name, host: servers.host })
    .from(servers)
    .where(eq(servers.id, serverId))
    .limit(1);
  return row ? `${row.name} (${row.host})` : null;
}

const refuse = (status: 400 | 404 | 409 | 502, code: string) =>
  new CodedHTTPException(status, code, code);

export async function runServerCommandFor(
  scope: AccessScope,
  input: ServerCommandInput,
  via?: WriteVia
): Promise<ServerCommandResult> {
  // The right before the lookup, so a server's existence is not revealed.
  if (!canOrgAccess(scope.orgRole, TERMINAL)) throw new ForbiddenError();
  const timeoutSeconds =
    input.timeoutSeconds ?? SERVER_COMMAND_DEFAULT_TIMEOUT_SECONDS;
  if (
    !input.command.trim() ||
    input.command.length > SERVER_COMMAND_MAX_LENGTH ||
    input.command.includes("\0") ||
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > SERVER_COMMAND_MAX_TIMEOUT_SECONDS
  ) {
    throw refuse(400, "invalidInput");
  }
  const [server] = await db
    .select()
    .from(servers)
    .where(eq(servers.id, input.serverId))
    .limit(1);
  if (!server) throw refuse(404, "serverNotFound");
  await requireStrongTargetIn(scope, TERMINAL, server.infraOnly, via, "write");
  const cwd = resolveTerminalCwd(server.sftpRoot, input.cwd);
  if (!cwd.ok) throw refuse(400, "invalidPath");

  let result: Awaited<ReturnType<typeof runRemoteCommandCapped>>;
  try {
    result = await runRemoteCommandCapped(
      sshTarget({ ...server, password: decryptNullable(server.password) }),
      remoteCommandLine(input.command, cwd.cwd, timeoutSeconds),
      {
        timeoutMs: (timeoutSeconds + LOCAL_MARGIN_SECONDS) * 1000,
        maxBytes: SERVER_COMMAND_MAX_OUTPUT_BYTES,
        connect: { actor: scope.userId, via },
      }
    );
  } catch (error) {
    if (error instanceof HostKeyMismatchError) {
      throw refuse(409, "hostKeyMismatch");
    }
    // The connection failed before the command started: nothing ran,
    // nothing is recorded.
    console.error("Server command could not connect:", error);
    throw refuse(502, "unreachable");
  }
  // `timeout`'s own codes only count once its bound has passed: a command
  // may exit 124 by itself.
  const timedOut =
    result.timedOut ||
    (result.code !== null &&
      TIMEOUT_EXIT_CODES.has(result.code) &&
      result.elapsedMs >= timeoutSeconds * 1000);
  const outcome = result.lost ? "unknown" : timedOut ? "timedOut" : "done";

  await recordActivity({
    actorId: scope.userId,
    action: "server.command",
    entityType: "server",
    entityId: server.id,
    data: {
      server: server.name,
      command: commandForDisplay(input.command),
      ...(cwd.cwd && { cwd: cwd.cwd }),
      ...(result.code !== null && { exitCode: result.code }),
      outcome,
      ...viaActivityData(via),
    },
  });
  // The command started, then the connection broke: it may have run.
  if (result.lost) {
    throw new CodedHTTPException(
      502,
      "commandOutcomeUnknown",
      "The connection to the server was lost while the command ran: it may have run, in whole or in part.",
      { server: server.name }
    );
  }
  return {
    exitCode: result.code,
    output: redactSecretLines(result.output).text,
    truncated: result.truncated,
    timedOut,
  };
}
